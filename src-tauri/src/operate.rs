//! Operar Pilas desde el chat: rutinas, tareas, proyectos y mandarte algo por Telegram (docs/DESARROLLO.md › «Operar Pilas»).
//!
//! El modelo pide con `routine_manage`, `task_manage` o `project_manage` (engine/lib/operar.ts, igual con los
//! tres motores) y aquí se decide, con las mismas funciones que usa la ventana:
//! - **Alcance**: lo pone el proyecto de la conversación, que sale de la base y no del modelo. Desde un
//!   proyecto, solo lo suyo. Desde General, todo: lo de otro proyecto, nombrándolo. Nunca se leen sus
//!   conversaciones ni su memoria.
//! - **Confirmar** (`always`): crear, cambiar o borrar una rutina (luego corre sin ti) y borrar una tarea
//!   preguntan en cualquier modo de permisos, con lo que se va a hacer a la vista. Lo demás se hace directo,
//!   salvo en «estricto» y «mirar» (lo decide el motor).
//! - **Telegram** (`telegram_send`): solo a los chats que emparejaste. Un archivo con pinta de llaves se confirma siempre.
//!
//! Dos vueltas: la primera revisa y contesta `{ask, always}` (o `{text}` si solo era ver); con `go` se hace.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Weak},
};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::{
    db::{clean_line, now_ms, Db, NewTask, Project, ProjectPatch, Routine, Run, Task, TaskFilter, TaskPatch, GENERAL, R},
    model::{RunState, TaskStatus},
    pool::{AppEvent, Pool},
    schedule::{self, next_after_ms, short_date_ms},
    scheduler::{default_title, RoutineSave, RoutineView, Scheduler, Why},
    telegram::Telegram,
    work::{self, TaskRun, Trash},
};

/// Lo que se enseña al confirmar no se recorta: más largo que esto, no se acepta.
const MAX_PROMPT: usize = 4000;
const MAX_LIST: usize = 80;
/// `identifier` de src-tauri/tauri.conf.json: así se reconoce el código de Pilas (engine/lib/propio.ts).
const PILAS_ID: &str = "com.efeemece.pilas";

pub struct Operator {
    db: Arc<Db>,
    pool: Weak<Pool>,
    sched: Weak<Scheduler>,
    sessions_root: PathBuf,
    trash: Arc<Trash>,
    /// Débil: Telegram guarda el pool y el pool, a este.
    telegram: Weak<Telegram>,
}

/// Desde dónde se pide.
struct Here {
    run: Run,
    task: Task,
    project: Project,
    /// Modo de permisos de la conversación.
    mode: String,
}

impl Here {
    fn general(&self) -> bool {
        self.project.id == GENERAL
    }
    /// Nadie está mirando (una rutina) o la empezó otra conversación: que una cosa no lance otras sola.
    fn alone(&self) -> bool {
        self.run.unattended || self.run.origin == "chat"
    }
    fn outside(&self) -> String {
        format!(
            "Desde esta conversación solo se maneja lo del proyecto «{}». Lo de otros proyectos se pide desde su propia conversación o desde General: díselo al usuario.",
            self.project.name
        )
    }
}

type Act<'a> = Box<dyn FnOnce() -> R<String> + 'a>;

/// Algo que cambia: qué se enseña antes y qué se hace.
struct Plan<'a> {
    key: String,
    reason: String,
    detail: String,
    always: bool,
    act: Act<'a>,
}

enum Step<'a> {
    Say(String),
    Do(Plan<'a>),
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct RoutineArgs {
    action: String,
    routine: Option<String>,
    project: Option<String>,
    title: Option<String>,
    prompt: Option<String>,
    when: Option<String>,
    permission: Option<String>,
    output: Option<String>,
    missed: Option<String>,
    model: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct TaskArgs {
    action: String,
    task: Option<String>,
    project: Option<String>,
    title: Option<String>,
    notes: Option<String>,
    done_when: Option<String>,
    due: Option<String>,
    status: Option<String>,
    query: Option<String>,
    start: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ProjectArgs {
    action: String,
    project: Option<String>,
    name: Option<String>,
    goal: Option<String>,
    folder: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SendArgs {
    text: Option<String>,
    files: Option<Vec<String>>,
}

fn args<T: serde::de::DeserializeOwned>(v: &Value) -> R<T> {
    serde_json::from_value(v.clone()).map_err(|e| format!("parámetros inválidos: {e}"))
}

/// Un texto con algo escrito.
fn some(s: &Option<String>) -> Option<&str> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

/// Para comparar nombres: sin mayúsculas, acentos, espacios ni signos.
pub(crate) fn fold(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| match c {
            'á' | 'à' | 'ä' => 'a',
            'é' | 'è' | 'ë' => 'e',
            'í' | 'ì' | 'ï' => 'i',
            'ó' | 'ò' | 'ö' => 'o',
            'ú' | 'ù' | 'ü' => 'u',
            'ñ' => 'n',
            c => c,
        })
        .filter(|c| c.is_alphanumeric())
        .collect()
}

/// Un enlace que la ventana sabe abrir (src/components/Markdown.tsx).
fn link(kind: &str, id: &str, title: &str) -> String {
    format!("[{}](pilas://{kind}/{id})", title.replace(['[', ']'], ""))
}

fn can(permission: &str) -> &'static str {
    if permission == "seguro" {
        "cambiar archivos del proyecto; lo delicado queda pendiente para ti"
    } else {
        "solo mirar; si necesita más, queda pendiente para ti"
    }
}
fn leaves(output: &str) -> &'static str {
    if output == "file" {
        "aviso en Inicio y un archivo en la carpeta del proyecto"
    } else {
        "aviso en Inicio"
    }
}
fn if_missed(missed: &str) -> &'static str {
    if missed == "skip" {
        "se salta"
    } else {
        "corre una vez al abrir Pilas"
    }
}

/// La carpeta es el código de Pilas (o está dentro).
fn is_pilas_code(folder: &str) -> bool {
    let dir = Path::new(folder);
    let root = crate::sessions::git_root(dir).unwrap_or_else(|| dir.to_path_buf());
    std::fs::read_to_string(root.join("src-tauri").join("tauri.conf.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .is_some_and(|v| v["identifier"] == PILAS_ID)
}

impl Operator {
    pub fn new(db: Arc<Db>, pool: &Arc<Pool>, sched: &Arc<Scheduler>, sessions_root: PathBuf, trash: Arc<Trash>) -> Self {
        Operator { db, pool: Arc::downgrade(pool), sched: Arc::downgrade(sched), sessions_root, trash, telegram: Weak::new() }
    }

    pub fn with_telegram(mut self, tg: &Arc<Telegram>) -> Self {
        self.telegram = Arc::downgrade(tg);
        self
    }

    /// `{tool, args, mode, go?}` → `{text}` · `{ask: {key, reason, detail}, always}` · `{error}`.
    pub fn answer(&self, run_id: &str, q: &Value) -> Value {
        let go = q["go"] == true;
        let step = self.here(run_id, q["mode"].as_str().unwrap_or("seguro")).and_then(|here| {
            let here = Arc::new(here);
            let a = &q["args"];
            match q["tool"].as_str().unwrap_or_default() {
                "routine_manage" => self.routine(here, args(a)?),
                "task_manage" => self.task(here, args(a)?),
                "project_manage" => self.project(here, args(a)?),
                "telegram_send" => self.telegram(&here, args(a)?),
                other => Err(format!("no existe la herramienta «{other}»")),
            }
        });
        let said = match step {
            Ok(Step::Say(text)) => Ok(text),
            Ok(Step::Do(p)) if !go => return json!({"ask": {"key": p.key, "reason": p.reason, "detail": p.detail}, "always": p.always}),
            Ok(Step::Do(p)) => (p.act)(),
            Err(e) => Err(e),
        };
        match said {
            Ok(text) => json!({ "text": text }),
            Err(e) => json!({ "error": e }),
        }
    }

    fn here(&self, run_id: &str, mode: &str) -> R<Here> {
        let run = self.db.run_get(run_id)?.ok_or("esta conversación ya no existe")?;
        let task = self.db.task_get(&run.task_id)?.ok_or("esta conversación ya no existe")?;
        let project = self.db.project_get(&task.project_id)?.ok_or("el proyecto de esta conversación ya no existe")?;
        Ok(Here { run, task, project, mode: mode.to_string() })
    }

    fn pool(&self) -> R<Arc<Pool>> {
        self.pool.upgrade().ok_or_else(|| "Pilas se está cerrando".into())
    }
    fn sched(&self) -> R<Arc<Scheduler>> {
        self.sched.upgrade().ok_or_else(|| "Pilas se está cerrando".into())
    }

    // ─────────────────────── De qué se habla ───────────────────────

    /// El proyecto nombrado (por nombre o id); `None` si no se nombró. Fuera del alcance: error, sin decir si existe.
    fn named(&self, here: &Here, name: Option<&str>) -> R<Option<Project>> {
        let Some(name) = name else { return Ok(None) };
        let all = self.db.projects_list(true)?;
        let wanted = fold(name);
        let hits: Vec<&Project> = match all.iter().find(|p| p.id == name) {
            Some(p) => vec![p],
            None => all.iter().filter(|p| fold(&p.name) == wanted).collect(),
        };
        if !here.general() {
            return match hits.iter().find(|p| p.id == here.project.id) {
                Some(p) => Ok(Some((*p).clone())),
                None => Err(here.outside()),
            };
        }
        match hits[..] {
            [p] => Ok(Some(p.clone())),
            [] => {
                let names: Vec<&str> = all.iter().filter(|p| p.archived_at.is_none()).map(|p| p.name.as_str()).collect();
                Err(format!("No hay un proyecto «{}». Los que hay: {}.", clean_line(name), names.join(", ")))
            }
            _ => Err(format!("Hay varios proyectos «{}»: usa su id ({}).", clean_line(name), hits.iter().map(|p| p.id.as_str()).collect::<Vec<_>>().join(", "))),
        }
    }

    /// Dónde va algo nuevo: el proyecto nombrado o el de la conversación. Tiene que estar activo.
    fn target(&self, here: &Here, name: Option<&str>) -> R<Project> {
        let p = self.named(here, name)?.unwrap_or_else(|| here.project.clone());
        if p.archived_at.is_some() {
            return Err(format!("El proyecto «{}» está archivado: primero hay que reactivarlo (project_manage, unarchive).", p.name));
        }
        Ok(p)
    }

    /// Una tarea por id o por título exacto, dentro del alcance.
    fn find_task(&self, here: &Here, wanted: Option<&str>) -> R<Task> {
        let wanted = wanted.ok_or("falta `task`: su id o su título")?;
        if let Some(t) = self.db.task_get(wanted)? {
            return if here.general() || t.project_id == here.project.id { Ok(t) } else { Err(here.outside()) };
        }
        let scope = (!here.general()).then(|| here.project.id.clone());
        let all = self.db.tasks_list(&TaskFilter { project_id: scope, include_archived: true, ..Default::default() })?;
        one(all.into_iter().filter(|t| fold(&t.title) == fold(wanted)).collect(), "tarea", wanted, |t| (&t.id, &t.title))
    }

    fn find_routine(&self, here: &Here, wanted: Option<&str>) -> R<Routine> {
        let wanted = wanted.ok_or("falta `routine`: su id o su nombre")?;
        if let Some(r) = self.db.routine_get(wanted)?.filter(|r| r.deleted_at.is_none()) {
            return if here.general() || r.project_id == here.project.id { Ok(r) } else { Err(here.outside()) };
        }
        let all = self.db.routines_list((!here.general()).then_some(here.project.id.as_str()))?;
        one(all.into_iter().filter(|r| fold(&r.title) == fold(wanted)).collect(), "rutina", wanted, |r| (&r.id, &r.title))
    }

    fn names(&self) -> R<HashMap<String, String>> {
        Ok(self.db.projects_list(true)?.into_iter().map(|p| (p.id, p.name)).collect())
    }

    // ─────────────────────── Telegram ───────────────────────

    fn telegram(&self, here: &Here, a: SendArgs) -> R<Step<'_>> {
        let tg = self.telegram.upgrade().ok_or("Telegram no está disponible en esta Pilas")?;
        let p = tg.parcel(&here.run, a.text.as_deref().unwrap_or(""), &a.files.unwrap_or_default())?;
        let what = match p.files.len() {
            0 => "un mensaje".to_string(),
            1 => format!("«{}»", p.files[0].file_name().unwrap_or_default().to_string_lossy()),
            n => format!("{n} archivos"),
        };
        let mut detail: Vec<String> = p.delicate.iter().map(|n| format!("OJO: «{n}» parece traer llaves o contraseñas, y quedaría en los servidores de Telegram.")).collect();
        detail.extend(p.files.iter().map(|f| f.to_string_lossy().into_owned()));
        detail.extend(some(&Some(p.text.clone())).map(str::to_string));
        Ok(Step::Do(Plan {
            // Permitir una vez un archivo delicado en una rutina no permite los demás.
            key: p.delicate.as_ref().map_or("telegram:mandar".into(), |n| format!("telegram:delicado:{n}")),
            reason: format!("mandarte {what} por Telegram"),
            detail: detail.join("\n"),
            always: p.delicate.is_some(),
            // Ya corre fuera del hilo de los eventos (pool.rs › answer_query): puede esperar la subida.
            act: Box::new(move || tauri::async_runtime::block_on(tg.send_parcel(&p))),
        }))
    }

    // ─────────────────────── Rutinas ───────────────────────

    fn routine(&self, here: Arc<Here>, a: RoutineArgs) -> R<Step<'_>> {
        match a.action.as_str() {
            "list" => self.routines_say(&here, &a).map(Step::Say),
            "create" => self.routine_create(&here, a),
            "update" => self.routine_update(&here, a),
            "pause" | "resume" => {
                let r = self.find_routine(&here, some(&a.routine))?;
                let on = a.action == "resume";
                if r.enabled == on {
                    return Ok(Step::Say(format!("«{}» ya estaba {}.", r.title, if on { "activa" } else { "en pausa" })));
                }
                Ok(Step::Do(Plan {
                    key: "rutina:pausar".into(),
                    reason: format!("{} la rutina «{}»", if on { "reanudar" } else { "pausar" }, r.title),
                    detail: when_of(&r),
                    always: false,
                    act: Box::new(move || {
                        let v = self.sched()?.set_enabled(&r.id, on)?;
                        self.routines_changed()?;
                        Ok(format!("{} {}", if on { "Reanudada:" } else { "En pausa:" }, self.routine_line(&v)?))
                    }),
                }))
            }
            "run" => {
                let r = self.find_routine(&here, some(&a.routine))?;
                Ok(Step::Do(Plan {
                    key: "rutina:probar".into(),
                    reason: format!("correr ahora la rutina «{}»", r.title),
                    detail: r.prompt.clone(),
                    always: here.alone(),
                    act: Box::new(move || {
                        self.sched()?.run_now(&r.id, Why::Manual)?;
                        self.routines_changed()?;
                        Ok(format!("Corriendo ahora: {}. El resultado llega a Inicio, no a esta conversación.", link("rutina", &r.id, &r.title)))
                    }),
                }))
            }
            "delete" => {
                let r = self.find_routine(&here, some(&a.routine))?;
                Ok(Step::Do(Plan {
                    key: "rutina:borrar".into(),
                    reason: format!("borrar la rutina «{}»", r.title),
                    detail: format!("{}\nDeja de correr. Lo que ya hizo sigue en sus tareas.", when_of(&r)),
                    always: true,
                    act: Box::new(move || {
                        self.sched()?.delete(&r.id)?;
                        self.routines_changed()?;
                        Ok(format!("Se borró la rutina «{}».", r.title))
                    }),
                }))
            }
            other => Err(unknown(other, "list, create, update, pause, resume, run o delete")),
        }
    }

    fn routine_create(&self, here: &Here, a: RoutineArgs) -> R<Step<'_>> {
        let prompt = some(&a.prompt).ok_or("falta `prompt`: qué debe hacer la rutina, completo (corre sin ver esta conversación)")?.to_string();
        let when = some(&a.when).ok_or("falta `when`: cuándo corre («cada lunes a las 9»)")?.to_string();
        let project = self.target(here, some(&a.project))?;
        let input = RoutineSave {
            title: some(&a.title).map(clean_line).unwrap_or_else(|| default_title(&prompt)),
            project_id: Some(project.id.clone()),
            permission: a.permission,
            output: a.output,
            missed: a.missed,
            model: self.model(some(&a.model))?,
            prompt,
            when,
            ..Default::default()
        };
        let detail = self.routine_detail(&input, &project)?;
        Ok(Step::Do(Plan {
            key: "rutina:crear".into(),
            reason: format!("crear la rutina «{}»", input.title),
            detail,
            always: true,
            act: Box::new(move || {
                let v = self.sched()?.save(input)?;
                self.routines_changed()?;
                Ok(format!("Rutina creada: {}", self.routine_line(&v)?))
            }),
        }))
    }

    fn routine_update(&self, here: &Here, a: RoutineArgs) -> R<Step<'_>> {
        let r = self.find_routine(here, some(&a.routine))?;
        let project = match some(&a.project) {
            Some(p) => self.target(here, Some(p))?,
            None => self.db.project_get(&r.project_id)?.ok_or("el proyecto de la rutina ya no existe")?,
        };
        // Un cron escrito a mano se guarda dicho («según el cron …»): eso ya no es una frase (como en Routines.tsx).
        let when = if r.schedule_text.is_empty() || r.schedule_text.starts_with("según el cron") { r.schedule.clone() } else { r.schedule_text.clone() };
        let keep = |new: Option<String>, old: &str| new.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| old.to_string());
        let input = RoutineSave {
            id: Some(r.id.clone()),
            project_id: Some(project.id.clone()),
            title: clean_line(&keep(a.title, &r.title)),
            prompt: keep(a.prompt, &r.prompt),
            when: keep(a.when, &when),
            enabled: None,
            permission: Some(keep(a.permission, &r.permission)),
            output: Some(keep(a.output, &r.output)),
            missed: Some(keep(a.missed, &r.missed)),
            model: self.model(some(&a.model))?.or(r.model.clone()),
            thinking: if some(&a.model).is_some() { None } else { r.thinking.clone() },
        };
        self.routine_detail(&input, &project)?; // lo mismo que al crearla: horario, largo, valores
        let old = self.names()?.get(&r.project_id).cloned().unwrap_or_default();
        let s = |v: &Option<String>| v.clone().unwrap_or_default();
        let shown = |cron: &str| schedule::interpret(cron).map(|x| x.text).unwrap_or_else(|_| cron.to_string());
        let mut diff = Vec::new();
        let mut field = |label: &str, from: String, to: String| {
            if from != to {
                diff.push(format!("{label}: {from} → {to}"));
            }
        };
        field("Nombre", r.title.clone(), input.title.clone());
        field("Cuándo", shown(&when), shown(&input.when));
        field("Proyecto", old, project.name.clone());
        field("Puede", can(&r.permission).into(), can(&s(&input.permission)).into());
        field("Al terminar", leaves(&r.output).into(), leaves(&s(&input.output)).into());
        field("Si la computadora estaba apagada", if_missed(&r.missed).into(), if_missed(&s(&input.missed)).into());
        field("Quién la hace", r.model.clone().unwrap_or_else(|| "el del proyecto".into()), input.model.clone().unwrap_or_else(|| "el del proyecto".into()));
        if r.prompt.trim() != input.prompt.trim() {
            diff.push(format!("Qué hace ahora:\n{}\n\nAntes:\n{}", input.prompt.trim(), r.prompt.trim()));
        }
        if diff.is_empty() {
            return Err(format!("Eso no cambia nada de «{}».", r.title));
        }
        Ok(Step::Do(Plan {
            key: "rutina:cambiar".into(),
            reason: format!("cambiar la rutina «{}»", r.title),
            detail: diff.join("\n"),
            always: true,
            act: Box::new(move || {
                let v = self.sched()?.save(input)?;
                self.routines_changed()?;
                Ok(format!("Rutina cambiada: {}", self.routine_line(&v)?))
            }),
        }))
    }

    /// Lo que se confirma: todo lo que decide qué hará sola. También valida.
    fn routine_detail(&self, i: &RoutineSave, project: &Project) -> R<String> {
        let n = i.prompt.trim().chars().count();
        if n > MAX_PROMPT {
            return Err(format!("`prompt` es muy largo ({n} letras, máximo {MAX_PROMPT}): deja los detalles en un archivo del proyecto y que la rutina lo lea."));
        }
        let pick = |v: &Option<String>, ok: [&'static str; 2], what: &str| match some(v) {
            None => Ok(ok[0]),
            Some(x) => ok.into_iter().find(|o| *o == x).ok_or_else(|| format!("`{what}` puede ser {} o {}, no «{x}».", ok[0], ok[1])),
        };
        let permission = pick(&i.permission, ["mirar", "seguro"], "permission")?;
        let output = pick(&i.output, ["inbox", "file"], "output")?;
        let missed = pick(&i.missed, ["once", "skip"], "missed")?;
        let s = schedule::interpret(&i.when)?;
        let next = next_after_ms(&s.cron, now_ms()).map(|t| format!(" (la próxima, {})", short_date_ms(t))).unwrap_or_default();
        let mut out = vec![
            format!("Cuándo: {}{next}", s.text),
            format!("Proyecto: {}", project.name),
            format!("Puede: {}", can(permission)),
            format!("Al terminar: {}", leaves(output)),
        ];
        if missed == "skip" {
            out.push(format!("Si la computadora estaba apagada: {}", if_missed(missed)));
        }
        if let Some(m) = &i.model {
            out.push(format!("Quién la hace: {m}"));
        }
        out.extend(s.hint);
        out.push(format!("Qué hace:\n{}", i.prompt.trim()));
        Ok(out.join("\n"))
    }

    /// «Quién la hace»: uno que ya usaste en Pilas, por su nombre completo o parte de él.
    fn model(&self, wanted: Option<&str>) -> R<Option<String>> {
        let Some(wanted) = wanted else { return Ok(None) };
        let used: Vec<String> = self.db.model_usage(0)?.into_iter().map(|u| u.model).filter(|m| !m.is_empty()).collect();
        if let Some(m) = used.iter().find(|m| *m == wanted) {
            return Ok(Some(m.clone()));
        }
        let hits: Vec<&String> = used.iter().filter(|m| fold(m).contains(&fold(wanted))).collect();
        match hits[..] {
            [m] => Ok(Some(m.clone())),
            _ => Err(format!("No sé cuál modelo es «{wanted}». Los que ya usaste: {}. Otro se elige en Rutinas.", used.join(", "))),
        }
    }

    fn routines_changed(&self) -> R<()> {
        let paused = self.sched()?.paused();
        self.pool()?.announce(AppEvent::RoutinesChanged { paused });
        Ok(())
    }

    fn routine_line(&self, v: &RoutineView) -> R<String> {
        let r = &v.routine;
        let project = self.names()?.get(&r.project_id).cloned().unwrap_or_default();
        let next = match v.next.first() {
            _ if !r.enabled => "en pausa".to_string(),
            Some(t) => format!("próxima: {}", short_date_ms(*t)),
            None => "sin próxima fecha".into(),
        };
        let paused = if r.enabled && self.sched()?.paused() { " · OJO: todas las rutinas están en pausa (Rutinas › Reanudar todas)" } else { "" };
        let when = when_of(r);
        Ok(format!("{} · {when} · {next} · {} · proyecto {project} · id {}{paused}", link("rutina", &r.id, &r.title), if r.permission == "seguro" { "cambia archivos" } else { "solo mirar" }, r.id))
    }

    fn routines_say(&self, here: &Here, a: &RoutineArgs) -> R<String> {
        if some(&a.routine).is_some() {
            let r = self.find_routine(here, some(&a.routine))?;
            let v = crate::scheduler::view(&self.db, r)?;
            return Ok(format!("{}{}\nQué hace:\n{}", self.routine_line(&v)?, last_of(&v), v.routine.prompt));
        }
        let scope = match self.named(here, some(&a.project))? {
            Some(p) => Some(p.id),
            None => (!here.general()).then(|| here.project.id.clone()),
        };
        let list = self.db.routines_list(scope.as_deref())?;
        if list.is_empty() {
            return Ok("No hay rutinas.".into());
        }
        let mut out = Vec::new();
        for r in list {
            let v = crate::scheduler::view(&self.db, r)?;
            out.push(format!("- {}{}", self.routine_line(&v)?, last_of(&v)));
        }
        Ok(out.join("\n"))
    }

    // ─────────────────────── Tareas ───────────────────────

    fn task(&self, here: Arc<Here>, a: TaskArgs) -> R<Step<'_>> {
        match a.action.as_str() {
            "list" => self.tasks_say(&here, &a).map(Step::Say),
            "create" => self.task_create(here, a),
            "update" => self.task_update(&here, a),
            "move" => {
                let t = self.find_task(&here, some(&a.task))?;
                mine(&here, &t)?;
                let to = status(some(&a.status).ok_or("falta `status`: a dónde va")?)?;
                Ok(Step::Do(Plan {
                    key: "tarea:mover".into(),
                    reason: format!("pasar la tarea «{}» a {}", t.title, to.label()),
                    detail: String::new(),
                    always: false,
                    act: Box::new(move || {
                        let pool = self.pool()?;
                        let t = work::move_task(&self.db, &pool, &t.id, to, None)?;
                        pool.announce(AppEvent::TaskChanged { task: t.clone() });
                        Ok(format!("{} quedó en {}.", link("tarea", &t.id, &t.title), t.status.label()))
                    }),
                }))
            }
            "start" => {
                let t = self.find_task(&here, some(&a.task))?;
                mine(&here, &t)?;
                let p = self.db.project_get(&t.project_id)?.ok_or("el proyecto de la tarea ya no existe")?;
                Ok(Step::Do(Plan {
                    key: "tarea:empezar".into(),
                    reason: format!("empezar la tarea «{}» en «{}»", t.title, p.name),
                    detail: t.notes.clone(),
                    always: self.starts_guarded(&here, &p),
                    act: Box::new(move || self.start(&here, &t.id)),
                }))
            }
            "delete" => {
                let t = self.find_task(&here, some(&a.task))?;
                mine(&here, &t)?;
                let project = self.names()?.get(&t.project_id).cloned().unwrap_or_default();
                Ok(Step::Do(Plan {
                    key: "tarea:borrar".into(),
                    reason: format!("eliminar la tarea «{}»", t.title),
                    detail: format!("Proyecto: {project} · {}\nSe va con su conversación. Los archivos que cambió se quedan.", t.status.label()),
                    always: true,
                    act: Box::new(move || {
                        let pool = self.pool()?;
                        let deleted = work::trash_task(&pool, &self.sessions_root, &self.trash, &t.id)?;
                        pool.announce(AppEvent::TaskTrashed { deleted });
                        Ok(format!("Se eliminó la tarea «{}». El usuario puede deshacerlo en el aviso que acaba de salir.", t.title))
                    }),
                }))
            }
            other => Err(unknown(other, "list, create, update, move, start o delete")),
        }
    }

    /// Empezar una tarea lanza otro agente: se confirma si nadie lo está mirando, o si con eso se cambiaría
    /// el código de Pilas desde otro proyecto.
    fn starts_guarded(&self, here: &Here, p: &Project) -> bool {
        here.alone() || (p.id != here.project.id && is_pilas_code(&p.folder))
    }

    fn start(&self, here: &Here, task_id: &str) -> R<String> {
        let pool = self.pool()?;
        let t = self.db.task_get(task_id)?.ok_or("la tarea no existe")?;
        let p = self.db.project_get(&t.project_id)?.ok_or("el proyecto de la tarea ya no existe")?;
        // Nunca con más permisos que esta conversación.
        let own = p.permission_mode.clone().filter(|m| !m.is_empty()).or_else(global_mode).unwrap_or_else(|| "seguro".into());
        let permission_mode = (own == "auto" && here.mode != "auto").then(|| if here.mode == "estricto" { "estricto" } else { "seguro" }.to_string());
        let r = work::run_task(
            &self.db,
            &pool,
            TaskRun { task_id: task_id.to_string(), permission_mode, attach: Some(false), ..Default::default() },
            Some("chat".into()),
        )?;
        pool.announce(AppEvent::TaskChanged { task: r.task.clone() });
        Ok(format!(
            "Empezó {} en «{}» ({}). Trabaja en su propia conversación y avisa en Inicio al terminar: no la esperes ni repitas su trabajo aquí.",
            link("tarea", &r.task.id, &r.task.title),
            p.name,
            r.run.state.label()
        ))
    }

    fn task_create(&self, here: Arc<Here>, a: TaskArgs) -> R<Step<'_>> {
        let title = clean_line(some(&a.title).ok_or("falta `title`")?);
        let p = self.target(&here, some(&a.project))?;
        let start = a.start == Some(true);
        let status = match some(&a.status).map(status).transpose()? {
            None | Some(TaskStatus::Backlog) => TaskStatus::Backlog,
            Some(TaskStatus::Next) => TaskStatus::Next,
            Some(_) => return Err("Una tarea nueva va a backlog o a next; para que empiece ya, `start`: true.".into()),
        };
        let task = NewTask {
            project_id: Some(p.id.clone()),
            title: title.clone(),
            notes: a.notes.unwrap_or_default(),
            done_when: a.done_when.unwrap_or_default(),
            due_date: a.due,
            status: Some(status),
            ..Default::default()
        };
        due_ahead(task.due_date.as_deref())?;
        let mut detail = vec![format!("Proyecto: {}", p.name)];
        detail.extend(some(&Some(task.done_when.clone())).map(|d| format!("Hecha cuando: {d}")));
        detail.extend(some(&Some(task.notes.clone())).map(str::to_string));
        let always = start && self.starts_guarded(&here, &p);
        Ok(Step::Do(Plan {
            key: if start { "tarea:empezar" } else { "tarea:crear" }.into(),
            reason: format!("crear{} la tarea «{title}»", if start { " y empezar" } else { "" }),
            detail: detail.join("\n"),
            always,
            act: Box::new(move || {
                let t = self.db.task_create(&task)?;
                self.pool()?.announce(AppEvent::TaskChanged { task: t.clone() });
                if !start {
                    // Lo que hace la ventana con la fecha (Home.tsx › «Para hoy»): sin esto, el modelo no sabía decirlo.
                    let due = t.due_date.as_ref().map(|d| format!(" · desde el {d} sale en «Para hoy», en Inicio; no hay otro aviso")).unwrap_or_default();
                    return Ok(format!("Tarea creada: {} · {} · proyecto {}{due} · id {}", link("tarea", &t.id, &t.title), t.status.label(), p.name, t.id));
                }
                self.start(&here, &t.id).map_err(|e| format!("La tarea «{}» quedó creada (id {}), pero no pudo empezar: {e}", t.title, t.id))
            }),
        }))
    }

    fn task_update(&self, here: &Here, a: TaskArgs) -> R<Step<'_>> {
        let t = self.find_task(here, some(&a.task))?;
        let to = some(&a.project).map(|p| self.target(here, Some(p))).transpose()?.filter(|p| p.id != t.project_id);
        let mut diff = Vec::new();
        diff.extend(some(&a.title).map(|x| format!("Título: {x}")));
        diff.extend(to.as_ref().map(|p| format!("Proyecto: {}", p.name)));
        diff.extend(a.due.as_deref().map(|d| format!("Fecha: {}", if d.is_empty() { "sin fecha" } else { d })));
        diff.extend(a.done_when.as_deref().map(|x| format!("Hecha cuando: {x}")));
        diff.extend(a.notes.as_deref().map(|x| format!("Notas:\n{x}")));
        if diff.is_empty() {
            return Err("No dijiste qué cambia: title, notes, done_when, due o project (para el estado, `move`).".into());
        }
        due_ahead(a.due.as_deref())?;
        let patch = TaskPatch {
            title: some(&a.title).map(clean_line),
            notes: a.notes,
            done_when: a.done_when,
            due_date: a.due,
            project_id: to.map(|p| p.id),
            ..Default::default()
        };
        Ok(Step::Do(Plan {
            key: "tarea:cambiar".into(),
            reason: format!("cambiar la tarea «{}»", t.title),
            detail: diff.join("\n"),
            always: false,
            act: Box::new(move || {
                let t = self.db.task_update(&t.id, &patch)?;
                self.pool()?.announce(AppEvent::TaskChanged { task: t.clone() });
                Ok(format!("Tarea cambiada: {}", link("tarea", &t.id, &t.title)))
            }),
        }))
    }

    fn tasks_say(&self, here: &Here, a: &TaskArgs) -> R<String> {
        let names = self.names()?;
        let live: HashMap<String, RunState> = self
            .db
            .runs_in_states(&[RunState::Queued, RunState::Starting, RunState::Working, RunState::Waiting, RunState::NeedsYou, RunState::Failed])?
            .into_iter()
            .map(|r| (r.task_id, r.state))
            .collect();
        let line = |t: &Task| {
            let mut s = format!("{} · {}", link("tarea", &t.id, &t.title), t.status.label());
            if let Some(st) = live.get(&t.id) {
                s += &format!(" ({})", st.label());
            }
            if let Some(d) = &t.due_date {
                s += &format!(" · para el {d}");
            }
            s += &format!(" · id {}", t.id);
            if t.id == here.task.id {
                s += " · es esta conversación";
            }
            s
        };
        if some(&a.task).is_some() {
            let t = self.find_task(here, some(&a.task))?;
            let mut out = vec![format!("{} · proyecto {}", line(&t), names.get(&t.project_id).cloned().unwrap_or_default())];
            out.extend(some(&Some(t.done_when.clone())).map(|d| format!("Hecha cuando: {d}")));
            out.extend(some(&Some(t.notes.clone())).map(|n| format!("Notas:\n{n}")));
            return Ok(out.join("\n"));
        }
        let scope = match self.named(here, some(&a.project))? {
            Some(p) => Some(p.id),
            None => (!here.general()).then(|| here.project.id.clone()),
        };
        let statuses = match some(&a.status) {
            Some(s) => vec![status(s)?],
            None if some(&a.query).is_some() => vec![],
            None => vec![TaskStatus::Doing, TaskStatus::Review, TaskStatus::Next, TaskStatus::Backlog],
        };
        let mut list = self.db.tasks_list(&TaskFilter {
            project_id: scope.clone(),
            statuses: Some(statuses),
            query: some(&a.query).map(str::to_string),
            limit: Some(MAX_LIST as i64 + 1),
            ..Default::default()
        })?;
        // Lo de un proyecto archivado no está pendiente, salvo que se pida ese proyecto.
        if scope.is_none() {
            let on: Vec<String> = self.db.projects_list(false)?.into_iter().map(|p| p.id).collect();
            list.retain(|t| on.contains(&t.project_id));
        }
        if list.is_empty() {
            return Ok("No hay tareas así.".into());
        }
        let more = list.len() > MAX_LIST;
        list.truncate(MAX_LIST);
        let mut groups: Vec<(String, Vec<String>)> = Vec::new();
        for t in &list {
            let name = names.get(&t.project_id).cloned().unwrap_or_default();
            match groups.iter_mut().find(|(n, _)| *n == name) {
                Some((_, l)) => l.push(format!("- {}", line(t))),
                None => groups.push((name, vec![format!("- {}", line(t))])),
            }
        }
        let mut out: Vec<String> = groups.into_iter().map(|(n, l)| format!("{n}:\n{}", l.join("\n"))).collect();
        if more {
            out.push(format!("Hay más de {MAX_LIST}: pide un proyecto, un estado o busca con `query`."));
        }
        Ok(out.join("\n\n"))
    }

    // ─────────────────────── Proyectos ───────────────────────

    fn project(&self, here: Arc<Here>, a: ProjectArgs) -> R<Step<'_>> {
        match a.action.as_str() {
            "list" => self.projects_say(&here, &a).map(Step::Say),
            "create" => {
                if !here.general() {
                    return Err("Un proyecto nuevo se crea desde General: díselo al usuario.".into());
                }
                let name = clean_line(some(&a.name).ok_or("falta `name`")?);
                if self.db.projects_list(true)?.iter().any(|p| fold(&p.name) == fold(&name)) {
                    return Err(format!("Ya hay un proyecto «{name}»."));
                }
                let folder = some(&a.folder).map(home_path);
                let shown = match &folder {
                    Some(f) => f.clone(),
                    None => self.db.project_folder_preview(&name, None)?.path.unwrap_or_default(),
                };
                let always = folder.as_deref().is_some_and(is_pilas_code);
                let goal = a.goal.unwrap_or_default();
                Ok(Step::Do(Plan {
                    key: "proyecto:crear".into(),
                    reason: format!("crear el proyecto «{name}»"),
                    detail: [format!("Carpeta: {shown}"), goal.clone()].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n"),
                    always,
                    act: Box::new(move || {
                        let p = self.db.project_create(&name, &goal, folder.as_deref())?;
                        self.pool()?.announce(AppEvent::ProjectsChanged);
                        Ok(format!("Proyecto creado: {} · carpeta {} · id {}", link("proyecto", &p.id, &p.name), p.folder, p.id))
                    }),
                }))
            }
            "update" => {
                let p = self.target(&here, some(&a.project))?;
                let patch = ProjectPatch { name: some(&a.name).map(clean_line), goal: a.goal.clone(), ..Default::default() };
                let mut diff = Vec::new();
                diff.extend(patch.name.as_ref().map(|n| format!("Nombre: {} → {n}", p.name)));
                diff.extend(patch.goal.as_ref().map(|g| format!("Objetivo: {g}")));
                if diff.is_empty() {
                    return Err("No dijiste qué cambia: name o goal. La carpeta, el modelo y los permisos se cambian en la página del proyecto.".into());
                }
                if p.id == GENERAL && patch.name.is_some() {
                    return Err("General no cambia de nombre.".into());
                }
                Ok(Step::Do(Plan {
                    key: "proyecto:cambiar".into(),
                    reason: format!("cambiar el proyecto «{}»", p.name),
                    detail: diff.join("\n"),
                    always: false,
                    act: Box::new(move || {
                        let p = self.db.project_update(&p.id, &patch)?;
                        self.pool()?.announce(AppEvent::ProjectsChanged);
                        Ok(format!("Proyecto cambiado: {}", link("proyecto", &p.id, &p.name)))
                    }),
                }))
            }
            "archive" | "unarchive" => {
                let archive = a.action == "archive";
                let p = self.named(&here, some(&a.project))?.unwrap_or_else(|| here.project.clone());
                if p.id == here.project.id {
                    return Err("Es el proyecto de esta conversación: se archiva desde General o en la barra lateral.".into());
                }
                if p.archived_at.is_some() == archive {
                    return Ok(Step::Say(format!("«{}» ya estaba {}.", p.name, if archive { "archivado" } else { "activo" })));
                }
                Ok(Step::Do(Plan {
                    key: "proyecto:archivar".into(),
                    reason: format!("{} el proyecto «{}»", if archive { "archivar" } else { "reactivar" }, p.name),
                    detail: if archive { "Sale de la barra lateral. No se borra nada.".into() } else { format!("Carpeta: {}", p.folder) },
                    always: !archive && is_pilas_code(&p.folder),
                    act: Box::new(move || {
                        let p = self.db.project_archive(&p.id, archive)?;
                        self.pool()?.announce(AppEvent::ProjectsChanged);
                        Ok(format!("{} quedó {}.", link("proyecto", &p.id, &p.name), if archive { "archivado" } else { "activo" }))
                    }),
                }))
            }
            other => Err(unknown(other, "list, create, update, archive o unarchive")),
        }
    }

    fn projects_say(&self, here: &Here, a: &ProjectArgs) -> R<String> {
        let list = match self.named(here, some(&a.project))? {
            Some(p) => vec![p],
            None if here.general() => self.db.projects_list(true)?,
            None => vec![here.project.clone()],
        };
        let open = self.db.tasks_list(&TaskFilter {
            statuses: Some(vec![TaskStatus::Doing, TaskStatus::Review, TaskStatus::Next, TaskStatus::Backlog]),
            ..Default::default()
        })?;
        let routines = self.db.routines_list(None)?;
        let mut out = list
            .iter()
            .map(|p| {
                let mut s = format!("- {} · {}", link("proyecto", &p.id, &p.name), if p.archived_at.is_some() { "archivado" } else { "activo" });
                s += &format!(
                    " · {} tareas abiertas · {} rutinas · carpeta {} · id {}",
                    open.iter().filter(|t| t.project_id == p.id).count(),
                    routines.iter().filter(|r| r.project_id == p.id).count(),
                    p.folder,
                    p.id
                );
                if !p.goal.trim().is_empty() {
                    s += &format!("\n  Objetivo: {}", clean_line(&p.goal));
                }
                s
            })
            .collect::<Vec<_>>()
            .join("\n");
        // Sin esto, con la lista de uno solo un modelo dijo que el otro proyecto no existía.
        if !here.general() {
            out += "\nEs el de esta conversación. Puede haber otros: desde aquí no se ven; desde General, sí.";
        }
        Ok(out)
    }
}

fn unknown(action: &str, ok: &str) -> String {
    format!("`action` puede ser {ok}; no «{action}».")
}

/// Uno solo con ese nombre, o qué hay que aclarar.
fn one<T>(mut hits: Vec<T>, what: &str, wanted: &str, show: impl Fn(&T) -> (&String, &String)) -> R<T> {
    match hits.len() {
        1 => Ok(hits.remove(0)),
        0 => Err(format!("No hay una {what} «{}» aquí. Busca su id con action list.", clean_line(wanted))),
        _ => Err(format!("Hay varias con ese nombre: usa su id ({}).", hits.iter().map(|h| show(h).0.as_str()).collect::<Vec<_>>().join(", "))),
    }
}

/// La tarea de esta conversación está trabajando: moverla, empezarla o borrarla le toca al usuario.
fn mine(here: &Here, t: &Task) -> R<()> {
    if t.id == here.task.id {
        return Err("Esa tarea es esta conversación: al terminar tu turno queda en revisión, y el usuario la marca hecha o la elimina.".into());
    }
    Ok(())
}

fn status(s: &str) -> R<TaskStatus> {
    TaskStatus::parse(s).ok_or_else(|| format!("`status` puede ser backlog, next, doing, review, done o archived; no «{s}»."))
}

/// Una fecha que sirve: bien escrita y que no haya pasado. Al pedir «el 15 de enero» en diciembre, un modelo guardó el
/// de este año, y la tarea habría salido vencida desde ese momento.
fn due_ahead(due: Option<&str>) -> R<()> {
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    match crate::db::check_date(due)? {
        Some(d) if d < today => Err(format!("`due` {d} ya pasó: hoy es {today}. Si es la próxima vez que toca esa fecha, revisa el año; no se hizo.")),
        _ => Ok(()),
    }
}

/// Cuándo corre, dicho siempre igual (no como se escribió).
fn when_of(r: &Routine) -> String {
    schedule::interpret(&r.schedule_text).or_else(|_| schedule::interpret(&r.schedule)).map(|s| s.text).unwrap_or_else(|_| r.schedule.clone())
}

fn last_of(v: &RoutineView) -> String {
    let Some(r) = &v.last else { return String::new() };
    let how = if v.running {
        "corriendo"
    } else if r.error.is_some() {
        "falló"
    } else if !r.denied.is_empty() {
        "le faltó un permiso"
    } else {
        "terminó"
    };
    format!(" · última: {} ({how})", short_date_ms(r.created_at))
}

/// `~/…` → la carpeta personal.
pub(crate) fn home_path(p: &str) -> String {
    match (p.strip_prefix("~/"), dirs::home_dir()) {
        (Some(rest), Some(home)) => home.join(rest).to_string_lossy().into_owned(),
        _ => p.to_string(),
    }
}

/// El modo de permisos de Ajustes (`permissions.json`, el que lee el guardián).
fn global_mode() -> Option<String> {
    let text = std::fs::read_to_string(crate::pi::agent_dir().ok()?.join("permissions.json")).ok()?;
    serde_json::from_str::<Value>(&text).ok()?["mode"].as_str().map(String::from)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        db::{NewRun, Paths},
        ids::new_id,
        pool::PoolConfig,
    };
    use std::sync::Mutex;

    struct Bench {
        dir: PathBuf,
        db: Arc<Db>,
        pool: Arc<Pool>,
        _sched: Arc<Scheduler>,
        op: Operator,
        seen: Arc<Mutex<Vec<AppEvent>>>,
    }
    impl Drop for Bench {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    impl Bench {
        fn new() -> Bench {
            let dir = std::env::temp_dir().join(format!("pilas-operar-{}", new_id("d")));
            std::fs::create_dir_all(&dir).unwrap();
            let db = Arc::new(Db::open_in_memory(Paths { projects_dir: dir.join("Pilas"), backups_dir: None }).unwrap());
            let seen = Arc::new(Mutex::new(Vec::new()));
            let log = seen.clone();
            let mut cfg = PoolConfig::new(dir.join("engine"), dir.join("agent"));
            cfg.shared_embeddings = false;
            let pool = Pool::new(db.clone(), cfg, Arc::new(move |e| log.lock().unwrap().push(e)));
            let sched = Scheduler::idle(db.clone(), pool.clone());
            let op = Operator::new(db.clone(), &pool, &sched, dir.join("sessions"), Arc::new(Trash::default()));
            Bench { dir, db, pool, _sched: sched, op, seen }
        }
        /// Una conversación en ese proyecto (sin proceso).
        fn talk(&self, project: &str, edit: impl FnOnce(&mut NewRun)) -> String {
            let t = self.db.task_create(&NewTask { project_id: Some(project.into()), title: format!("Charla {}", new_id("x")), ..Default::default() }).unwrap();
            let mut r = NewRun { task_id: t.id, ..Default::default() };
            edit(&mut r);
            self.db.run_create(&r).unwrap().0.id
        }
        fn project(&self, name: &str) -> Project {
            self.db.project_create(name, "", None).unwrap()
        }
        fn first(&self, run: &str, tool: &str, args: Value) -> Value {
            self.op.answer(run, &json!({"tool": tool, "args": args, "mode": "auto"}))
        }
        fn go(&self, run: &str, tool: &str, args: Value) -> String {
            let v = self.op.answer(run, &json!({"tool": tool, "args": args, "mode": "auto", "go": true}));
            v["text"].as_str().unwrap_or_else(|| panic!("{v}")).to_string()
        }
        fn error(&self, run: &str, tool: &str, args: Value) -> String {
            let v = self.op.answer(run, &json!({"tool": tool, "args": args, "mode": "auto", "go": true}));
            v["error"].as_str().unwrap_or_else(|| panic!("debía negarse: {v}")).to_string()
        }
    }

    /// Dentro del tiempo de Tokio: el pool arranca sus ciclos al crearse.
    fn with(f: impl FnOnce(Bench)) {
        tauri::async_runtime::block_on(async { f(Bench::new()) });
    }

    #[test]
    fn una_rutina_se_confirma_antes_de_existir() {
        with(|b| {
            let p = b.project("Tienda");
            let run = b.talk(&p.id, |_| ());
            let a = json!({"action": "create", "title": "Pendientes", "prompt": "Revisa PENDIENTES.md y resume.", "when": "cada lunes a las 9"});
            let v = b.first(&run, "routine_manage", a.clone());
            assert_eq!(v["always"], true, "también en «sin preguntar»: {v}");
            assert_eq!(v["ask"]["reason"], "crear la rutina «Pendientes»");
            let detail = v["ask"]["detail"].as_str().unwrap();
            for s in ["cada lunes a las 9:00 (la próxima, ", "Proyecto: Tienda", "Puede: solo mirar", "Revisa PENDIENTES.md y resume."] {
                assert!(detail.contains(s), "falta «{s}»: {detail}");
            }
            assert!(b.db.routines_list(None).unwrap().is_empty(), "todavía no existe");

            let text = b.go(&run, "routine_manage", a);
            let r = b.db.routines_list(None).unwrap().remove(0);
            assert_eq!((r.project_id.as_str(), r.schedule.as_str(), r.permission.as_str(), r.enabled), (p.id.as_str(), "0 9 * * 1", "mirar", true));
            assert!(r.next_run_at.is_some());
            assert!(text.contains(&format!("(pilas://rutina/{})", r.id)), "{text}");
            assert!(b.seen.lock().unwrap().iter().any(|e| matches!(e, AppEvent::RoutinesChanged { .. })), "la ventana se entera");
        });
    }

    #[test]
    fn cambiar_pausar_y_borrar_una_rutina() {
        with(|b| {
            let run = b.talk(GENERAL, |_| ());
            b.go(&run, "routine_manage", json!({"action": "create", "title": "Precios", "prompt": "Mira los precios", "when": "diario a las 8", "permission": "seguro"}));
            let v = b.first(&run, "routine_manage", json!({"action": "update", "routine": "precios", "when": "cada viernes a las 17:00"}));
            assert_eq!((v["always"].clone(), v["ask"]["detail"].as_str().unwrap()), (json!(true), "Cuándo: todos los días a las 8:00 → cada viernes a las 17:00"), "solo lo que cambia: {v}");
            b.go(&run, "routine_manage", json!({"action": "update", "routine": "precios", "when": "cada viernes a las 17:00"}));
            let r = b.db.routines_list(None).unwrap().remove(0);
            assert_eq!((r.schedule.as_str(), r.prompt.as_str(), r.permission.as_str()), ("0 17 * * 5", "Mira los precios", "seguro"), "lo demás se queda");
            assert!(b.error(&run, "routine_manage", json!({"action": "update", "routine": "Precios"})).contains("no cambia nada"));
            // Una con cron escrito a mano también se puede cambiar.
            b.go(&run, "routine_manage", json!({"action": "update", "routine": "Precios", "when": "0 6 * * 1"}));
            b.go(&run, "routine_manage", json!({"action": "update", "routine": "Precios", "title": "Precios del lunes"}));
            assert_eq!(b.db.routine_get(&r.id).unwrap().unwrap().schedule, "0 6 * * 1");

            assert_eq!(b.first(&run, "routine_manage", json!({"action": "pause", "routine": r.id}))["always"], false, "pausar no pregunta");
            b.go(&run, "routine_manage", json!({"action": "pause", "routine": r.id}));
            assert!(!b.db.routine_get(&r.id).unwrap().unwrap().enabled);
            b.go(&run, "routine_manage", json!({"action": "resume", "routine": r.id}));
            assert!(b.db.routine_get(&r.id).unwrap().unwrap().next_run_at.is_some());
            assert_eq!(b.first(&run, "routine_manage", json!({"action": "delete", "routine": r.id}))["always"], true);
            b.go(&run, "routine_manage", json!({"action": "delete", "routine": r.id}));
            assert_eq!(b.go(&run, "routine_manage", json!({"action": "list"})), "No hay rutinas.");
        });
    }

    #[test]
    fn lo_que_no_se_entiende_se_dice() {
        with(|b| {
            let run = b.talk(GENERAL, |_| ());
            let e = |a: Value| b.error(&run, "routine_manage", a);
            assert!(e(json!({"action": "create", "prompt": "x", "when": "mañana a las 9"})).contains("crea una tarea con fecha"));
            assert!(e(json!({"action": "create", "when": "diario a las 9"})).contains("falta `prompt`"));
            assert!(e(json!({"action": "create", "prompt": "x", "when": "diario a las 9", "permission": "auto"})).contains("mirar o seguro"), "sin supervisión nunca «sin preguntar»");
            assert!(e(json!({"action": "create", "prompt": "x".repeat(MAX_PROMPT + 1), "when": "diario a las 9"})).contains("muy largo"), "lo que se confirma se ve completo");
            assert!(e(json!({"action": "create", "prompt": "x", "when": "diario a las 9", "model": "uno-que-no-hay"})).contains("No sé cuál modelo"));
            assert!(e(json!({"action": "volar"})).contains("`action` puede ser"));
            assert!(b.error(&run, "task_manage", json!({"action": "create", "title": "x", "due": "mañana"})).contains("AAAA-MM-DD"));
            assert!(b.error(&run, "task_manage", json!({"action": "create", "title": 7})).contains("parámetros inválidos"));
            // GLM, en diciembre: «el 15 de enero» → el de este año.
            let today = chrono::Local::now().format("%Y-%m-%d").to_string();
            assert!(b.error(&run, "task_manage", json!({"action": "create", "title": "Fotos", "due": "2026-01-15"})).contains(&format!("ya pasó: hoy es {today}")));
            b.go(&run, "task_manage", json!({"action": "create", "title": "Fotos", "due": today}));
            assert!(b.error(&run, "task_manage", json!({"action": "update", "task": "Fotos", "due": "2026-01-15"})).contains("ya pasó"));
            assert!(b.op.answer("r-no-existe", &json!({"tool": "task_manage", "args": {"action": "list"}}))["error"].is_string());
        });
    }

    #[test]
    fn desde_un_proyecto_solo_lo_suyo() {
        with(|b| {
            let (tienda, blog) = (b.project("Tienda"), b.project("Blog"));
            let (en_tienda, en_general) = (b.talk(&tienda.id, |_| ()), b.talk(GENERAL, |_| ()));
            b.go(&en_general, "task_manage", json!({"action": "create", "title": "Secreto del blog", "project": "blog"}));
            b.go(&en_general, "routine_manage", json!({"action": "create", "title": "Rutina del blog", "prompt": "x", "when": "diario a las 9", "project": "BLOG"}));
            let t = b.db.tasks_list(&TaskFilter { project_id: Some(blog.id.clone()), ..Default::default() }).unwrap().remove(0);
            let r = b.db.routines_list(Some(&blog.id)).unwrap().remove(0);
            assert_eq!((t.title.as_str(), r.title.as_str()), ("Secreto del blog", "Rutina del blog"), "General sí, nombrándolo");

            // Ni nombrando el proyecto, ni con el id, ni en las listas.
            for (tool, a) in [
                ("task_manage", json!({"action": "create", "title": "x", "project": "Blog"})),
                ("task_manage", json!({"action": "list", "project": "Blog"})),
                ("task_manage", json!({"action": "list", "task": t.id})),
                ("task_manage", json!({"action": "update", "task": t.id, "title": "x"})),
                ("task_manage", json!({"action": "move", "task": t.id, "status": "done"})),
                ("task_manage", json!({"action": "start", "task": t.id})),
                ("task_manage", json!({"action": "delete", "task": t.id})),
                ("routine_manage", json!({"action": "create", "prompt": "x", "when": "diario a las 9", "project": "General"})),
                ("routine_manage", json!({"action": "pause", "routine": r.id})),
                ("routine_manage", json!({"action": "run", "routine": r.id})),
                ("routine_manage", json!({"action": "delete", "routine": r.id})),
                ("project_manage", json!({"action": "update", "project": blog.id, "goal": "x"})),
                ("project_manage", json!({"action": "archive", "project": "Blog"})),
            ] {
                let e = b.error(&en_tienda, tool, a.clone());
                assert!(e.contains("solo se maneja lo del proyecto «Tienda»") && !e.contains("ecreto"), "{tool} {a}: {e}");
            }
            assert!(b.error(&en_tienda, "project_manage", json!({"action": "create", "name": "Otro"})).contains("desde General"));
            assert!(b.go(&en_tienda, "project_manage", json!({"action": "list"})).contains("Puede haber otros"), "que no crea que es el único");
            for tool in ["task_manage", "routine_manage", "project_manage"] {
                let s = b.go(&en_tienda, tool, json!({"action": "list"}));
                assert!(!s.contains("log"), "{tool} deja ver otro proyecto: {s}");
            }
            // Por título: el de otro proyecto no se encuentra, y no se dice que existe.
            assert!(b.error(&en_tienda, "task_manage", json!({"action": "update", "task": "Secreto del blog", "notes": "x"})).contains("No hay una tarea"));
            assert_eq!(b.db.task_get(&t.id).unwrap().unwrap(), t, "nada cambió");

            // General ve las de todos, por proyecto; las de uno archivado, solo si se pide.
            let all = b.go(&en_general, "task_manage", json!({"action": "list"}));
            assert!(all.contains("Tienda:\n") && all.contains("Blog:\n") && all.contains("es esta conversación"), "{all}");
            b.go(&en_general, "project_manage", json!({"action": "archive", "project": "blog"}));
            assert!(!b.go(&en_general, "task_manage", json!({"action": "list"})).contains("Secreto"));
            assert!(b.error(&en_general, "task_manage", json!({"action": "create", "title": "x", "project": "blog"})).contains("archivado"));
            assert!(b.error(&en_general, "task_manage", json!({"action": "create", "title": "x", "project": "nadie"})).contains("Los que hay: General, Tienda."));
        });
    }

    #[test]
    fn tareas_de_principio_a_fin() {
        with(|b| {
            let p = b.project("Tienda");
            let run = b.talk(&p.id, |_| ());
            let me = b.db.run_get(&run).unwrap().unwrap().task_id;
            assert_eq!(b.first(&run, "task_manage", json!({"action": "create", "title": "Fotos"}))["always"], false, "crear una tarea no pregunta");
            let text = b.go(&run, "task_manage", json!({"action": "create", "title": "Fotos", "notes": "Las de cuadernos", "done_when": "se ven", "due": "2030-01-15", "status": "next"}));
            let t = b.db.tasks_list(&TaskFilter { query: Some("Fotos".into()), ..Default::default() }).unwrap().remove(0);
            assert_eq!((t.status, t.due_date.as_deref(), t.notes.as_str()), (TaskStatus::Next, Some("2030-01-15"), "Las de cuadernos"));
            assert!(text.contains(&format!("pilas://tarea/{}", t.id)) && text.contains("desde el 2030-01-15 sale en «Para hoy»"), "{text}");
            b.go(&run, "task_manage", json!({"action": "update", "task": "fotos", "title": "Fotos nuevas", "due": ""}));
            b.go(&run, "task_manage", json!({"action": "move", "task": t.id, "status": "done"}));
            let t = b.db.task_get(&t.id).unwrap().unwrap();
            assert_eq!((t.title.as_str(), t.status, t.due_date), ("Fotos nuevas", TaskStatus::Done, None));

            // La de esta conversación no se mueve, empieza ni borra a sí misma.
            for a in [json!({"action": "move", "task": me, "status": "done"}), json!({"action": "start", "task": me}), json!({"action": "delete", "task": me})] {
                assert!(b.error(&run, "task_manage", a).contains("es esta conversación"));
            }
            assert_eq!(b.first(&run, "task_manage", json!({"action": "delete", "task": t.id}))["always"], true, "borrar siempre se confirma");
            assert!(b.db.task_get(&t.id).unwrap().is_some());
            b.go(&run, "task_manage", json!({"action": "delete", "task": t.id}));
            assert!(b.db.task_get(&t.id).unwrap().is_none());
            assert!(b.seen.lock().unwrap().iter().any(|e| matches!(e, AppEvent::TaskTrashed { deleted } if deleted.title == "Fotos nuevas")), "con «Deshacer» en la ventana");
        });
    }

    #[test]
    fn empezar_otra_tarea() {
        with(|b| {
            let p = b.project("Tienda");
            b.db.project_update(&p.id, &ProjectPatch { permission_mode: Some("auto".into()), ..Default::default() }).unwrap();
            let run = b.talk(GENERAL, |_| ());
            let a = json!({"action": "create", "title": "Arregla el carrito", "project": "tienda", "start": true});
            assert_eq!(b.first(&run, "task_manage", a.clone())["always"], false);
            // Desde una conversación que pregunta, la nueva no corre «sin preguntar».
            let v = b.op.answer(&run, &json!({"tool": "task_manage", "args": a, "mode": "seguro", "go": true}));
            assert!(v["text"].as_str().is_some_and(|t| t.starts_with("Empezó [Arregla el carrito]")), "{v}");
            let t = b.db.tasks_list(&TaskFilter { query: Some("carrito".into()), ..Default::default() }).unwrap().remove(0);
            let started = b.db.runs_for_task(&t.id).unwrap().remove(0);
            assert_eq!((started.origin.as_str(), started.permission_mode.as_deref(), started.unattended), ("chat", Some("seguro"), false));

            // Una que empezó otra conversación, o una rutina, no lanza más sola.
            let start = json!({"action": "create", "title": "Otra", "start": true});
            for edit in [|r: &mut NewRun| r.origin = Some("chat".into()), |r: &mut NewRun| r.unattended = true] {
                assert_eq!(b.first(&b.talk(GENERAL, edit), "task_manage", start.clone())["always"], true);
            }
            b.pool.shutdown();
        });
    }

    #[test]
    fn el_codigo_de_pilas_no_se_abre_solo() {
        with(|b| {
            let code = b.dir.join("copia");
            std::fs::create_dir_all(code.join(".git")).unwrap();
            std::fs::create_dir_all(code.join("src-tauri")).unwrap();
            std::fs::write(code.join("src-tauri/tauri.conf.json"), format!("{{\"identifier\": \"{PILAS_ID}\"}}")).unwrap();
            let folder = code.to_string_lossy().to_string();
            let run = b.talk(GENERAL, |_| ());
            assert_eq!(b.first(&run, "project_manage", json!({"action": "create", "name": "Notas"}))["always"], false);
            assert_eq!(b.first(&run, "project_manage", json!({"action": "create", "name": "Pilas", "folder": folder}))["always"], true);
            let p = b.db.project_create("Pilas", "", Some(&folder)).unwrap();
            let start = json!({"action": "create", "title": "Telegram", "project": "Pilas", "start": true});
            assert_eq!(b.first(&run, "task_manage", start.clone())["always"], true, "desde otro proyecto se confirma");
            assert_eq!(b.first(&b.talk(&p.id, |_| ()), "task_manage", start)["always"], false, "desde el suyo no");
            b.db.project_archive(&p.id, true).unwrap_err(); // tiene una conversación abierta
        });
    }

    #[test]
    fn proyectos_desde_general() {
        with(|b| {
            let run = b.talk(GENERAL, |_| ());
            let text = b.go(&run, "project_manage", json!({"action": "create", "name": "Viaje a Oaxaca", "goal": "Ir en diciembre"}));
            let p = b.db.projects_list(false).unwrap().into_iter().find(|p| p.name == "Viaje a Oaxaca").unwrap();
            assert!(text.contains(&format!("pilas://proyecto/{}", p.id)) && Path::new(&p.folder).is_dir());
            assert!(b.error(&run, "project_manage", json!({"action": "create", "name": "viaje a oaxaca"})).contains("Ya hay"));
            b.go(&run, "project_manage", json!({"action": "update", "project": "viaje a oaxaca", "name": "Oaxaca"}));
            b.go(&run, "project_manage", json!({"action": "archive", "project": "Oaxaca"}));
            assert!(b.db.project_get(&p.id).unwrap().unwrap().archived_at.is_some());
            b.go(&run, "project_manage", json!({"action": "unarchive", "project": "oaxaca"}));
            assert!(b.db.project_get(&p.id).unwrap().unwrap().archived_at.is_none());
            assert!(b.error(&run, "project_manage", json!({"action": "archive"})).contains("proyecto de esta conversación"));
            assert!(b.seen.lock().unwrap().iter().any(|e| matches!(e, AppEvent::ProjectsChanged)));
        });
    }
}
