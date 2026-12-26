//! Programador de rutinas (F3.1, F3.5). Cada rutina corre a su hora (cron en hora local,
//! schedule.rs) como una ejecución sin supervisión en la misma cola que tus tareas, con prioridad baja
//! (admission.rs: tú primero). Vive en Rust: corre con la ventana cerrada (Pilas en la bandeja).
//!
//! - Corridas perdidas (la PC estaba apagada o dormida, o Pilas cerrada): «una vez al abrir»
//!   (`missed = once`, aunque se hayan perdido varias) o «saltar» (`skip`).
//! - Pausa global (bandeja › Pausar rutinas): las horas pasan sin correr; al reanudar no se ponen al día.
//! - Una corrida a la vez por rutina: si la anterior sigue, esa hora se salta.
//! - Cada corrida = una tarea que no se lista (`source = routine`) + su ejecución; al terminar deja
//!   el aviso de la rutina (pool.rs › `routine_finished`).

use std::{sync::Arc, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::State;
use tokio::sync::Notify;

use crate::{
    db::{now_ms, Db, NewRun, NewTask, Routine, RoutineInput, Run, Task, R},
    model::TaskStatus,
    pool::Pool,
    schedule::{self, next_after_ms, short_date_ms},
};

/// Ajuste: «1» = rutinas en pausa (bandeja › Pausar rutinas).
pub const PAUSED_KEY: &str = "routines.paused";
/// Más tarde que esto = corrida perdida (la PC dormía o Pilas estaba cerrada).
const LATE_MS: i64 = 10 * 60_000;
/// Despierta al menos así de seguido: el reloj puede cambiar y la PC dormirse.
const MAX_SLEEP: Duration = Duration::from_secs(60);
/// Al abrir Pilas, un momento antes de ponerse al día (que el arranque termine primero).
const START_DELAY: Duration = Duration::from_secs(8);

/// Qué hacer ahora con una rutina.
#[derive(Debug, PartialEq, Eq)]
pub enum Due {
    Wait,
    /// Correr (`missed`: tocaba hace rato y la rutina pide correr una vez al abrir).
    Fire { missed: bool },
    /// Saltar esta hora (pausa global o corrida perdida con «saltar»).
    Skip,
}

/// Decisión pura (con pruebas): rutina activa con su próxima hora ya pasada → correr o saltar.
pub fn decide(r: &Routine, now: i64, paused: bool) -> Due {
    if !r.enabled || r.deleted_at.is_some() {
        return Due::Wait;
    }
    let Some(next) = r.next_run_at else { return Due::Wait };
    if next > now {
        return Due::Wait;
    }
    if paused {
        return Due::Skip;
    }
    let late = now - next > LATE_MS;
    if late && r.missed == "skip" {
        return Due::Skip;
    }
    Due::Fire { missed: late }
}

/// Por qué corre (va en el mensaje y en el título de la corrida).
#[derive(Debug, Clone, Copy)]
pub enum Why {
    Scheduled(i64),
    Missed(i64),
    /// *Probar ahora*.
    Manual,
    /// «Permitir y repetir».
    Retry,
}

pub struct Scheduler {
    db: Arc<Db>,
    pool: Arc<Pool>,
    wake: Notify,
}

/// Sin su ciclo: para probar lo que cambia rutinas (operate.rs).
#[cfg(test)]
impl Scheduler {
    pub fn idle(db: Arc<Db>, pool: Arc<Pool>) -> Arc<Scheduler> {
        Arc::new(Scheduler { db, pool, wake: Notify::new() })
    }
}

impl Scheduler {
    /// Arranca el ciclo: corre lo que toca, duerme hasta la próxima hora (máx. 1 min) o hasta que
    /// cambie una rutina (`poke`).
    pub fn start(db: Arc<Db>, pool: Arc<Pool>) -> Arc<Scheduler> {
        let s = Arc::new(Scheduler { db, pool, wake: Notify::new() });
        let me = s.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(START_DELAY).await;
            loop {
                let wait = me.tick(now_ms());
                tokio::select! {
                    _ = tokio::time::sleep(wait) => {}
                    _ = me.wake.notified() => {}
                }
            }
        });
        s
    }

    /// Una rutina cambió: recalcular ya.
    pub fn poke(&self) {
        self.wake.notify_one();
    }

    pub fn paused(&self) -> bool {
        self.db.setting_get(PAUSED_KEY).ok().flatten().as_deref() == Some("1")
    }

    pub fn set_paused(&self, paused: bool) -> R<()> {
        self.db.setting_set(PAUSED_KEY, if paused { "1" } else { "0" })?;
        self.poke();
        Ok(())
    }

    /// Corre lo que toca y dice cuánto dormir.
    fn tick(&self, now: i64) -> Duration {
        let paused = self.paused();
        let routines = match self.db.routines_list(None) {
            Ok(r) => r,
            Err(e) => {
                eprintln!("[rutinas] {e}");
                return MAX_SLEEP;
            }
        };
        let mut soonest: Option<i64> = None;
        for mut r in routines.into_iter().filter(|r| r.enabled) {
            if r.next_run_at.is_none() {
                r.next_run_at = next_after_ms(&r.schedule, now);
                let _ = self.db.routine_times(&r.id, None, r.next_run_at);
            }
            match decide(&r, now, paused) {
                Due::Wait => {}
                Due::Skip => {
                    if !paused {
                        eprintln!("[rutinas] «{}»: tocaba {} y se salta", r.title, r.next_run_at.map(short_date_ms).unwrap_or_default());
                    }
                    r.next_run_at = next_after_ms(&r.schedule, now);
                    let _ = self.db.routine_times(&r.id, None, r.next_run_at);
                }
                Due::Fire { missed } => {
                    let at = r.next_run_at.unwrap_or(now);
                    // Anotar antes de lanzar: si no arranca, no se reintenta en cada vuelta.
                    let fired = r.clone();
                    r.next_run_at = next_after_ms(&r.schedule, now);
                    let _ = self.db.routine_times(&r.id, Some(now), r.next_run_at);
                    let why = if missed { Why::Missed(at) } else { Why::Scheduled(at) };
                    match self.fire(&fired, why) {
                        Ok(run) => eprintln!("[rutinas] «{}» corre ({}{})", fired.title, run.id, if missed { ", perdida" } else { "" }),
                        Err(Busy(e)) => eprintln!("[rutinas] «{}»: {e}; esta hora se salta", fired.title),
                        Err(Failed(e)) => self.pool.routine_failed_to_start(&fired, &e),
                    }
                }
            }
            if let Some(n) = r.next_run_at {
                soonest = Some(soonest.map_or(n, |s| s.min(n)));
            }
        }
        let wait = soonest.map(|n| Duration::from_millis((n - now).max(500) as u64)).unwrap_or(MAX_SLEEP);
        wait.min(MAX_SLEEP)
    }

    /// Crea la corrida: una tarea que no se lista + su ejecución sin supervisión, en la cola.
    fn fire(&self, r: &Routine, why: Why) -> Result<Run, FireError> {
        if let Some(active) = self.db.routine_active_run(&r.id).map_err(Failed)? {
            return Err(Busy(format!("la corrida anterior sigue ({})", active.id)));
        }
        let at = match why {
            Why::Scheduled(t) | Why::Missed(t) => t,
            Why::Manual | Why::Retry => now_ms(),
        };
        // La revisión semanal (F4.4) lleva la semana de cada proyecto y su ruta con ids; su tarea es de
        // tipo `review` (el pool le da `plan_propose`).
        let review = r.kind == "review";
        let message = if review {
            let agent = crate::pi::agent_dir().ok();
            crate::roadmap::review_message(&self.db, agent.as_deref(), r, why, now_ms()).map_err(Failed)?
        } else {
            routine_message(r, why)
        };
        let task = self
            .db
            .task_create(&NewTask {
                project_id: Some(r.project_id.clone()),
                title: format!("{} · {}", r.title, short_date_ms(at)),
                notes: r.prompt.clone(),
                source: Some("routine".into()),
                kind: review.then(|| "review".to_string()),
                ..Default::default()
            })
            .map_err(Failed)?;
        let run = self
            .pool
            .start(
                NewRun {
                    task_id: task.id.clone(),
                    model: r.model.clone(),
                    thinking: r.thinking.clone(),
                    permission_mode: Some(r.permission.clone()),
                    origin: Some("routine".into()),
                    routine_id: Some(r.id.clone()),
                    unattended: true,
                    ..Default::default()
                },
                &message,
                false,
            )
            .map_err(Failed)?;
        Ok(run)
    }

    /// Guardar (crear o cambiar), desde la ventana o desde el chat (operate.rs).
    pub fn save(&self, input: RoutineSave) -> R<RoutineView> {
        let db = &self.db;
        let s = schedule::interpret(&input.when)?;
        let title = if input.title.trim().is_empty() { default_title(&input.prompt) } else { input.title.trim().to_string() };
        let enabled = match &input.id {
            Some(id) => input.enabled.unwrap_or_else(|| db.routine_get(id).ok().flatten().is_some_and(|r| r.enabled)),
            None => input.enabled.unwrap_or(true),
        };
        let next = if enabled { next_after_ms(&s.cron, now_ms()) } else { None };
        let r = db.routine_save(
            &RoutineInput {
                id: input.id,
                project_id: input.project_id,
                title,
                prompt: input.prompt,
                schedule: s.cron,
                schedule_text: input.when.trim().to_string(),
                enabled: Some(enabled),
                permission: input.permission,
                output: input.output,
                missed: input.missed,
                model: input.model,
                kind: None,
                thinking: input.thinking,
            },
            next,
        )?;
        self.poke();
        view(db, r)
    }

    pub fn set_enabled(&self, id: &str, enabled: bool) -> R<RoutineView> {
        let r = self.db.routine_get(id)?.ok_or("la rutina no existe")?;
        let next = if enabled { next_after_ms(&r.schedule, now_ms()) } else { None };
        let r = self.db.routine_set_enabled(id, enabled, next)?;
        self.poke();
        view(&self.db, r)
    }

    pub fn delete(&self, id: &str) -> R<()> {
        self.db.routine_delete(id)?;
        self.pool.resolve_routine_notices(id, "rutina borrada");
        self.poke();
        Ok(())
    }

    /// *Probar ahora* o «Permitir y repetir»: corre ya, sin mover su próxima hora.
    pub fn run_now(&self, id: &str, why: Why) -> R<Run> {
        let r = self.db.routine_get(id)?.ok_or("la rutina no existe")?;
        if r.deleted_at.is_some() {
            return Err("la rutina se borró".into());
        }
        let run = self.fire(&r, why).map_err(|e| match e {
            Busy(_) => "la rutina ya está corriendo: espera a que termine".to_string(),
            Failed(e) => e,
        })?;
        self.db.routine_times(&r.id, Some(now_ms()), r.next_run_at)?;
        Ok(run)
    }
}

enum FireError {
    /// La corrida anterior sigue.
    Busy(String),
    Failed(String),
}
use FireError::{Busy, Failed};

/// El mensaje de la corrida: lo que escribiste + una línea de contexto (sin supervisión, cuándo).
pub fn routine_message(r: &Routine, why: Why) -> String {
    format!("{}\n\n{}", r.prompt.trim(), routine_context(r, why))
}

/// La línea de contexto de una corrida (también al final de la revisión semanal).
pub fn routine_context(r: &Routine, why: Why) -> String {
    let when = match why {
        Why::Scheduled(_) => "corrida programada".to_string(),
        Why::Missed(t) => format!("corrida que tocaba el {} y no se hizo porque la PC estaba apagada", short_date_ms(t)),
        Why::Manual => "prueba que pediste ahora".to_string(),
        Why::Retry => "repetición con los permisos que faltaban".to_string(),
    };
    // Sin mencionar el modo (p. ej. «solo mirar»): con eso el modelo ni lo intenta, no se niega nada
    // y no queda qué ofrecer en «Permitir y repetir» (visto con GLM). El guard niega y explica.
    format!(
        "(Rutina «{}», {when}. Corre sin supervisión: nadie puede responderte. Haz la tarea normalmente: si algo necesita permiso, Pilas lo deja pendiente para el usuario. Termina con un resumen breve de lo que encontraste o hiciste; si algo no se pudo, dilo.)",
        r.title
    )
}

// ─────────────────────────── Comandos ───────────────────────────

type DbState<'a> = State<'a, Arc<Db>>;
type PoolState<'a> = State<'a, Arc<Pool>>;
type SchedState<'a> = State<'a, Arc<Scheduler>>;

/// Una rutina con lo que la lista necesita: su última corrida, si está corriendo y las próximas horas.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutineView {
    #[serde(flatten)]
    pub routine: Routine,
    pub last: Option<Run>,
    pub running: bool,
    pub next: Vec<i64>,
}

pub fn view(db: &Db, routine: Routine) -> R<RoutineView> {
    let last = db.routine_runs(&routine.id, 1)?.into_iter().next();
    let running = db.routine_active_run(&routine.id)?.is_some();
    let next = if routine.enabled { upcoming(&routine.schedule, 3) } else { Vec::new() };
    Ok(RoutineView { routine, last, running, next })
}

fn upcoming(cron: &str, n: usize) -> Vec<i64> {
    schedule::next_times(cron, chrono::Local::now(), n).map(|v| v.iter().map(|t| t.timestamp_millis()).collect()).unwrap_or_default()
}

/// Rutinas (de un proyecto o todas) y si están en pausa desde la bandeja.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutinesList {
    pub routines: Vec<RoutineView>,
    pub paused: bool,
}

#[tauri::command]
pub async fn routines_list(db: DbState<'_>, sched: SchedState<'_>, project_id: Option<String>) -> Result<RoutinesList, String> {
    let mut out = Vec::new();
    for r in db.routines_list(project_id.as_deref())? {
        out.push(view(&db, r)?);
    }
    Ok(RoutinesList { routines: out, paused: sched.paused() })
}

#[tauri::command]
pub async fn routine_get(db: DbState<'_>, id: String) -> Result<RoutineView, String> {
    let r = db.routine_get(&id)?.ok_or("la rutina no existe")?;
    view(&db, r)
}

/// Cómo entiende Pilas una frase de horario (el editor la muestra mientras escribes).
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SchedulePreview {
    pub cron: Option<String>,
    pub text: Option<String>,
    pub hint: Option<String>,
    pub error: Option<String>,
    pub next: Vec<i64>,
}

#[tauri::command]
pub async fn routine_preview(text: String) -> Result<SchedulePreview, String> {
    Ok(match schedule::interpret(&text) {
        Ok(s) => SchedulePreview { next: upcoming(&s.cron, 3), cron: Some(s.cron), text: Some(s.text), hint: s.hint, error: None },
        Err(e) => SchedulePreview { error: Some(e), ..Default::default() },
    })
}

/// Guardar (crear o cambiar). `when`: la frase («cada lunes a las 9») o un cron.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RoutineSave {
    pub id: Option<String>,
    pub project_id: Option<String>,
    pub title: String,
    pub prompt: String,
    pub when: String,
    pub enabled: Option<bool>,
    pub permission: Option<String>,
    pub output: Option<String>,
    pub missed: Option<String>,
    pub model: Option<String>,
    /// Razonamiento de su modelo; `""` = el del modelo.
    pub thinking: Option<String>,
}

#[tauri::command]
pub async fn routine_save(sched: SchedState<'_>, input: RoutineSave) -> Result<RoutineView, String> {
    sched.save(input)
}

/// Nombre por defecto: el principio de lo que debe hacer.
pub fn default_title(prompt: &str) -> String {
    let first = prompt.trim().lines().next().unwrap_or("").trim();
    let cut: String = first.chars().take(48).collect();
    let cut = if first.chars().count() > 48 { cut.rsplit_once(' ').map(|(a, _)| a.to_string()).unwrap_or(cut) + "…" } else { cut };
    if cut.is_empty() {
        "Rutina".into()
    } else {
        cut
    }
}

// ─────────────────────────── Revisión semanal (F4.4) ───────────────────────────

/// Una rutina global (vive en General) que Pilas sugiere en la Ruta y en Rutinas.
pub const REVIEW_TITLE: &str = "Revisión semanal";
pub const REVIEW_WHEN: &str = "cada viernes a las 17:00";
pub const REVIEW_PROMPT: &str =
    "Revisa cómo fue la semana en mis proyectos: qué se logró, qué se atoró y qué sigue. Propón qué subir a Ahora y qué archivar.";
/// Ajuste: «1» = dijiste «Ahora no» a la sugerencia.
const REVIEW_HINT_OFF: &str = "review.hint_off";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewState {
    /// La de la revisión semanal, activa o en pausa (`None`: no existe o se borró).
    pub routine: Option<RoutineView>,
    pub dismissed: bool,
}

fn review_routine(db: &Db) -> R<Option<Routine>> {
    Ok(db.routines_list(None)?.into_iter().find(|r| r.kind == "review"))
}

#[tauri::command]
pub async fn review_get(db: DbState<'_>) -> Result<ReviewState, String> {
    let routine = review_routine(&db)?.map(|r| view(&db, r)).transpose()?;
    Ok(ReviewState { routine, dismissed: db.setting_get(REVIEW_HINT_OFF)?.as_deref() == Some("1") })
}

/// «Activar»: la crea con lo de siempre (viernes 17:00, solo mirar, aviso en Inicio, si la PC estaba
/// apagada corre al abrir) o reanuda la que estaba en pausa.
#[tauri::command]
pub async fn review_enable(db: DbState<'_>, sched: SchedState<'_>) -> Result<RoutineView, String> {
    let r = match review_routine(&db)? {
        Some(r) if r.enabled => r,
        Some(r) => db.routine_set_enabled(&r.id, true, next_after_ms(&r.schedule, now_ms()))?,
        None => {
            let s = schedule::interpret(REVIEW_WHEN)?;
            let next = next_after_ms(&s.cron, now_ms());
            db.routine_save(
                &RoutineInput {
                    title: REVIEW_TITLE.into(),
                    prompt: REVIEW_PROMPT.into(),
                    schedule: s.cron,
                    schedule_text: REVIEW_WHEN.into(),
                    kind: Some("review".into()),
                    ..Default::default()
                },
                next,
            )?
        }
    };
    sched.poke();
    view(&db, r)
}

/// «Ahora no»: la Ruta deja de sugerirla (Rutinas la sigue ofreciendo).
#[tauri::command]
pub async fn review_dismiss(db: DbState<'_>) -> Result<(), String> {
    db.setting_set(REVIEW_HINT_OFF, "1")
}

#[tauri::command]
pub async fn routine_set_enabled(sched: SchedState<'_>, id: String, enabled: bool) -> Result<RoutineView, String> {
    sched.set_enabled(&id, enabled)
}

#[tauri::command]
pub async fn routine_delete(sched: SchedState<'_>, id: String) -> Result<(), String> {
    sched.delete(&id)
}

/// *Probar ahora*.
#[tauri::command]
pub async fn routine_run_now(sched: SchedState<'_>, id: String) -> Result<Run, String> {
    sched.run_now(&id, Why::Manual)
}

/// «Permitir y repetir»: lo que se negó en esa corrida (o solo `keys`) queda permitido para la rutina
/// y corre otra vez.
#[tauri::command]
pub async fn routine_allow_retry(db: DbState<'_>, pool: PoolState<'_>, sched: SchedState<'_>, run_id: String, keys: Option<Vec<String>>) -> Result<Run, String> {
    let run = db.run_get(&run_id)?.ok_or("la ejecución no existe")?;
    let routine_id = run.routine_id.clone().ok_or("esa ejecución no es de una rutina")?;
    let keys: Vec<String> = keys
        .unwrap_or_else(|| run.denied.iter().map(|d| d.key.clone()).collect())
        .into_iter()
        .filter(|k| !["pregunta", "permiso"].contains(&k.as_str()))
        .collect();
    db.routine_allow(&routine_id, &keys)?;
    pool.resolve_routine_notices(&routine_id, "permitido");
    sched.run_now(&routine_id, Why::Retry)
}

/// Quitar un permiso que se dio con «Permitir y repetir».
#[tauri::command]
pub async fn routine_disallow(db: DbState<'_>, id: String, keys: Vec<String>) -> Result<RoutineView, String> {
    let r = db.routine_disallow(&id, &keys)?;
    view(&db, r)
}

/// Historial de corridas (las más recientes primero).
#[tauri::command]
pub async fn routine_runs(db: DbState<'_>, id: String, limit: Option<i64>) -> Result<Vec<Run>, String> {
    db.routine_runs(&id, limit.unwrap_or(20).clamp(1, 200))
}

/// «Crear tarea»: la corrida pasa a Siguiente en su proyecto, con su conversación.
#[tauri::command]
pub async fn routine_promote(db: DbState<'_>, pool: PoolState<'_>, run_id: String) -> Result<Task, String> {
    let run = db.run_get(&run_id)?.ok_or("la ejecución no existe")?;
    pool.promote_routine_task(&run.task_id, Some(TaskStatus::Next), "convertida en tarea")
}

/// «Abrir archivo» con el resultado de una corrida: solo `<carpeta de un proyecto>/Rutinas/…/*.md`.
#[tauri::command]
pub async fn routine_open_output(app: tauri::AppHandle, db: DbState<'_>, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let p = std::path::Path::new(&path);
    let ok = p.extension().is_some_and(|e| e == "md")
        && p.is_file()
        && p.components().any(|c| c.as_os_str() == "Rutinas")
        && db.projects_list(true)?.iter().any(|pr| p.starts_with(&pr.folder));
    if !ok {
        return Err("ese archivo no es el resultado de una rutina".into());
    }
    app.opener().open_path(&path, None::<&str>).map_err(|e| format!("no pude abrir {path}: {e}"))
}

#[tauri::command]
pub async fn routines_set_paused(sched: SchedState<'_>, app: tauri::AppHandle, paused: bool) -> Result<(), String> {
    sched.set_paused(paused)?;
    crate::tray::routines_paused_changed(&app, paused);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn routine(next: Option<i64>, missed: &str) -> Routine {
        Routine {
            id: "rt".into(),
            project_id: "general".into(),
            title: "Precios".into(),
            prompt: "Revisa precios".into(),
            schedule: "0 9 * * 1".into(),
            schedule_text: "cada lunes a las 9".into(),
            enabled: true,
            permission: "mirar".into(),
            output: "inbox".into(),
            missed: missed.into(),
            model: None,
            allowed: vec![],
            last_run_at: None,
            next_run_at: next,
            created_at: 0,
            updated_at: 0,
            deleted_at: None,
            kind: "prompt".into(),
            thinking: None,
        }
    }

    /// F4.4: la revisión semanal que se sugiere llega los viernes a las 17:00 (hora local).
    #[test]
    fn revision_semanal_los_viernes() {
        use chrono::{Datelike, Timelike};
        let s = schedule::interpret(REVIEW_WHEN).unwrap();
        assert_eq!(s.cron, "0 17 * * 5");
        let next = next_after_ms(&s.cron, now_ms()).unwrap();
        let t = chrono::DateTime::from_timestamp_millis(next).unwrap().with_timezone(&chrono::Local);
        assert_eq!((t.weekday(), t.hour(), t.minute()), (chrono::Weekday::Fri, 17, 0));
        assert!(next - now_ms() <= 7 * 24 * 3600 * 1000, "a lo más en una semana");
    }

    #[test]
    fn que_hacer_a_cada_hora() {
        let now = 1_000_000_000;
        // Todavía no toca.
        assert_eq!(decide(&routine(Some(now + 1), "once"), now, false), Due::Wait);
        // Toca (a tiempo o con unos minutos de retraso): corre.
        assert_eq!(decide(&routine(Some(now), "once"), now, false), Due::Fire { missed: false });
        assert_eq!(decide(&routine(Some(now - 5 * 60_000), "skip"), now, false), Due::Fire { missed: false });
        // La PC estaba apagada: una vez al abrir, o se salta.
        assert_eq!(decide(&routine(Some(now - 3 * 3_600_000), "once"), now, false), Due::Fire { missed: true });
        assert_eq!(decide(&routine(Some(now - 3 * 3_600_000), "skip"), now, false), Due::Skip);
        // En pausa: se salta sin correr.
        assert_eq!(decide(&routine(Some(now - 1), "once"), now, true), Due::Skip);
        // Desactivada o borrada: nada.
        let mut r = routine(Some(now - 1), "once");
        r.enabled = false;
        assert_eq!(decide(&r, now, false), Due::Wait);
        let mut r = routine(Some(now - 1), "once");
        r.deleted_at = Some(now);
        assert_eq!(decide(&r, now, false), Due::Wait);
    }

    #[test]
    fn mensaje_y_nombre() {
        let r = routine(None, "once");
        let m = routine_message(&r, Why::Manual);
        assert!(m.starts_with("Revisa precios\n\n(Rutina «Precios», prueba que pediste ahora."));
        assert!(m.contains("Haz la tarea normalmente"));
        // Decirle «solo puedes mirar» hace que no lo intente: nada se niega y no hay «Permitir y repetir».
        assert!(!m.contains("mirar"));
        assert_eq!(default_title("Revisa los precios de vuelos MEX-OAX\ny avísame"), "Revisa los precios de vuelos MEX-OAX");
        assert_eq!(default_title("Revisa las dependencias de todos los proyectos que tengo en la carpeta dev"), "Revisa las dependencias de todos los proyectos…");
    }
}
