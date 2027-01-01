//! Comandos Tauri (docs/PLAN-PROYECTOS.md §5): proyectos, tareas, ejecuciones, avisos y sesiones.
//!
//! Son `async` para no ocupar el hilo principal de la ventana. Las reglas de estado viven en
//! `model.rs` (db.rs y pool.rs las aplican); aquí no se decide nada.

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{ipc::Channel, State};

use crate::{
    attachments::{Attachment, Outgoing},
    changes,
    db::{folder_key, AwaySummary, Db, InboxItem, NewFolder, NewRun, NewTask, Project, ProjectCost, ProjectPatch, Run, Task, TaskFilter, TaskPatch, GENERAL},
    model::{RunState, TaskStatus},
    pool::{AppEvent, Pool, PromptMode},
    sessions::{self, ImportReport, SessionView},
    titles,
};

/// Canal de la ventana para `AppEvent` (uno a la vez: el de la última suscripción).
#[derive(Clone, Default)]
pub struct Subscribers(pub Arc<StdMutex<Option<Channel<AppEvent>>>>);

impl Subscribers {
    /// Hay una ventana suscrita (React cargó) que puede preguntar cosas.
    pub fn has_window(&self) -> bool {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).is_some()
    }

    pub fn send(&self, e: AppEvent) {
        if let Some(ch) = self.0.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
            let _ = ch.send(e);
        }
    }
}

/// Dónde están las sesiones de Pi (para importar).
pub struct SessionsRoot(pub PathBuf);

/// Tareas eliminadas en esta sesión de Pilas, para «Deshacer» (`task_restore`). Sus archivos de sesión
/// esperan en `papelera/` (junto a la carpeta de sesiones, fuera de ella: no se importan otra vez);
/// al abrir Pilas se vacía.
#[derive(Default)]
pub struct Trash(pub StdMutex<std::collections::HashMap<String, (crate::db::TaskTrash, Vec<(PathBuf, PathBuf)>)>>);

/// La papelera: junto a la carpeta de sesiones.
pub fn trash_dir(sessions_root: &Path) -> PathBuf {
    sessions_root.parent().unwrap_or(sessions_root).join("papelera")
}

/// Mover un archivo (otra unidad: copiar y borrar).
fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(p) = to.parent() {
        std::fs::create_dir_all(p)?;
    }
    std::fs::rename(from, to).or_else(|_| std::fs::copy(from, to).and_then(|_| std::fs::remove_file(from)))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Deleted {
    /// Para «Deshacer».
    pub token: String,
    pub title: String,
    /// Archivos que sus intentos cambiaron: esos cambios se quedan en la carpeta.
    pub changed_files: usize,
}

/// Eliminar una tarea (no mientras trabaja). Se puede deshacer mientras Pilas siga abierta.
#[tauri::command]
pub async fn task_delete(pool: PoolState<'_>, root: State<'_, SessionsRoot>, trash: State<'_, Arc<Trash>>, id: String) -> Result<Deleted, String> {
    trash_task(&pool, &root.0, &trash, &id)
}

/// Lo que hace `task_delete`; también desde el chat (operate.rs).
pub fn trash_task(pool: &Pool, sessions_root: &Path, trash: &Trash, id: &str) -> Result<Deleted, String> {
    let t = pool.delete_task(id)?;
    let token = crate::ids::new_id("x");
    let dir = trash_dir(sessions_root).join(&token);
    let mut moved = Vec::new();
    for (i, f) in t.session_files.iter().enumerate() {
        if !f.exists() {
            continue;
        }
        let to = dir.join(format!("{i}-{}", f.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()));
        match move_file(f, &to) {
            Ok(()) => moved.push((f.clone(), to)),
            Err(e) => eprintln!("[papelera] {}: {e}", f.display()),
        }
    }
    let out = Deleted { token: token.clone(), title: t.title.clone(), changed_files: t.changed_files };
    trash.0.lock().map_err(|_| "papelera bloqueada")?.insert(token, (t, moved));
    Ok(out)
}

/// «Deshacer» de `task_delete`.
#[tauri::command]
pub async fn task_restore(db: DbState<'_>, pool: PoolState<'_>, root: State<'_, SessionsRoot>, trash: State<'_, Arc<Trash>>, token: String) -> Result<Task, String> {
    let (t, moved) = trash.0.lock().map_err(|_| "papelera bloqueada")?.remove(&token).ok_or("ya no se puede deshacer")?;
    for (orig, now) in &moved {
        if let Err(e) = move_file(now, orig) {
            eprintln!("[papelera] {}: {e}", orig.display());
        }
    }
    let _ = std::fs::remove_dir(trash_dir(&root.0).join(&token)); // solo si quedó vacía
    let task = pool.restore_task(&t)?;
    let db = db.inner().clone();
    let id = task.id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = crate::sessions::index_conversations(&db, Some(&id)) {
            eprintln!("[buscar] {id}: {e}");
        }
    });
    Ok(task)
}

type DbState<'a> = State<'a, Arc<Db>>;
type PoolState<'a> = State<'a, Arc<Pool>>;

/// Salir de Pilas (diálogo de la ventana o Ajustes). `force`: sin preguntar aunque algo trabaje.
#[tauri::command]
pub fn app_quit(app: tauri::AppHandle, force: Option<bool>) {
    if force.unwrap_or(false) {
        crate::tray::quit_now(&app);
    } else {
        crate::tray::request_quit(&app);
    }
}

// ─────────────────────── Proyectos ───────────────────────

#[tauri::command]
pub async fn projects_list(db: DbState<'_>, include_archived: Option<bool>) -> Result<Vec<Project>, String> {
    db.projects_list(include_archived.unwrap_or(false))
}

/// «Nuevo proyecto»: en una carpeta que ya tienes (`folder`) o en una que Pilas le hace con su nombre,
/// dentro de `parent` («otra ubicación») o de `~/Pilas`.
#[tauri::command]
pub async fn project_create(db: DbState<'_>, name: String, goal: Option<String>, folder: Option<String>, parent: Option<String>) -> Result<Project, String> {
    db.project_create_in(&name, goal.as_deref().unwrap_or(""), folder.as_deref(), parent.as_deref())
}

/// «Nuevo proyecto» › la carpeta que Pilas le haría, mientras escribes el nombre.
#[tauri::command]
pub async fn project_folder_for(db: DbState<'_>, name: String, parent: Option<String>) -> Result<NewFolder, String> {
    db.project_folder_preview(&name, parent.as_deref())
}

/// Deshacer «proyecto nuevo» o «abrir carpeta»: lo quita mientras no tenga nada. Con `remove_folder` (la
/// carpeta la hizo Pilas para él) también la borra, solo si sigue vacía. Devuelve si la borró.
#[tauri::command]
pub async fn project_discard(db: DbState<'_>, id: String, remove_folder: bool) -> Result<bool, String> {
    let p = db.project_discard(&id)?;
    Ok(remove_folder && std::fs::remove_dir(&p.folder).is_ok())
}

/// Inicio › «Mientras no estabas»: lo que terminó desde `since` (ms) y lo que espera respuesta. F2.9.
#[tauri::command]
pub async fn away_summary(db: DbState<'_>, since: i64) -> Result<AwaySummary, String> {
    let billing = crate::billing::Billing::load(&crate::pi::agent_dir()?);
    db.away_summary(since, &|m| billing.model_pays(m))
}

/// Uso de cada modelo desde `since` (ms): Equipo › Modelos.
#[tauri::command]
pub async fn models_usage(db: DbState<'_>, since: i64) -> Result<Vec<crate::db::ModelUsage>, String> {
    db.model_usage(since)
}

/// Gasto por proyecto (solo lo que se paga por uso; billing.rs): total y desde `since` (ms; p. ej. el inicio del mes). F2.9.
#[tauri::command]
pub async fn costs_by_project(db: DbState<'_>, since: i64) -> Result<Vec<ProjectCost>, String> {
    let billing = crate::billing::Billing::load(&crate::pi::agent_dir()?);
    db.costs_by_project(since, &|m| billing.model_pays(m))
}

#[tauri::command]
pub async fn project_get(db: DbState<'_>, id: String) -> Result<Option<Project>, String> {
    db.project_get(&id)
}

#[tauri::command]
pub async fn project_update(db: DbState<'_>, pool: PoolState<'_>, id: String, patch: ProjectPatch) -> Result<Project, String> {
    let before = if patch.folder.is_some() { db.project_get(&id)? } else { None };
    let project = db.project_update(&id, &patch)?;
    if patch.max_parallel.is_some() {
        pool.reconsider(); // «a la vez» cambió: lo que esperaba por este proyecto puede entrar ya
    }
    // Otra carpeta: las notas del proyecto (la memoria las guarda por carpeta o repositorio) y sus skills se van con él.
    if let Some(before) = before.filter(|b| folder_key(&b.folder) != folder_key(&project.folder)) {
        let others: Vec<String> = db.projects_list(true)?.into_iter().filter(|p| p.id != id).map(|p| p.folder).collect();
        let moved = crate::memory::move_project_notes(Path::new(&before.folder), Path::new(&project.folder), &others).await;
        if let Err(e) = moved {
            eprintln!("[pilas] notas de «{}» al cambiar de carpeta: {e}", project.name);
        }
        if let Err(e) = crate::skills::move_project(Path::new(&before.folder), Path::new(&project.folder), &others).await {
            eprintln!("[pilas] skills de «{}» al cambiar de carpeta: {e}", project.name);
        }
    }
    Ok(project)
}

#[tauri::command]
pub async fn project_archive(db: DbState<'_>, id: String, archived: bool) -> Result<Project, String> {
    db.project_archive(&id, archived)
}

// ─────────────────────── Tareas ───────────────────────

#[tauri::command]
pub async fn tasks_list(db: DbState<'_>, filter: Option<TaskFilter>) -> Result<Vec<Task>, String> {
    db.tasks_list(&filter.unwrap_or_default())
}

/// Ctrl+K › En conversaciones: tareas cuyo chat dice lo buscado (`limit` tareas, 6 por defecto).
#[tauri::command]
pub async fn conversations_search(db: DbState<'_>, query: String, limit: Option<usize>) -> Result<Vec<crate::db::ConversationHit>, String> {
    db.search_conversations(&query, limit.unwrap_or(6).clamp(1, 20))
}

#[tauri::command]
pub async fn task_get(db: DbState<'_>, id: String) -> Result<Option<Task>, String> {
    db.task_get(&id)
}

#[tauri::command]
pub async fn task_create(db: DbState<'_>, pool: PoolState<'_>, subs: State<'_, Subscribers>, task: NewTask, attachments: Option<Vec<Attachment>>) -> Result<Task, String> {
    let mut task = task;
    // Captura rápida con texto largo (Ctrl+K «Al backlog»): el texto completo va a las notas (y de ahí
    // al primer mensaje cuando se ejecute) y el título lo pone el modelo barato (F1.12).
    let long_text = (task.source.as_deref() == Some("quick") && titles::needs_title(&task.title)).then(|| task.title.trim().to_string());
    if let Some(text) = &long_text {
        task.title = titles::provisional(text);
        if task.notes.trim().is_empty() {
            task.notes = text.clone();
        }
    }
    let mut created = db.task_create(&task)?;
    // Adjuntos de una tarea que no se ejecuta todavía (Al backlog): se guardan con ella y sus rutas van a
    // las notas, que viajan en el primer mensaje cuando se ejecute (compose_first_message).
    if let Some(items) = attachments.filter(|a| !a.is_empty()) {
        let saved = crate::attachments::save(&pool.attachments_dir(), &created.id, &items)?;
        let notes = crate::attachments::compose(&created.notes, &saved).text;
        created = db.task_update(&created.id, &TaskPatch { notes: Some(notes), ..Default::default() })?;
    }
    if let Some(text) = long_text {
        titles::spawn(db.inner().clone(), pool.helper_ctx(), subs.inner().clone(), created.id.clone(), created.title.clone(), text);
    }
    Ok(created)
}

#[tauri::command]
pub async fn task_update(db: DbState<'_>, pool: PoolState<'_>, id: String, patch: TaskPatch) -> Result<Task, String> {
    let before = db.task_get(&id)?.ok_or("la tarea no existe")?;
    let task = db.task_update(&id, &patch)?;
    // Sin memoria / con memoria: también en la conversación que ya está abierta.
    if task.memory_off != before.memory_off {
        pool.memory_mode(&id, task.memory_off).await?;
    }
    Ok(task)
}

/// Mover a mano entre columnas (con las reglas de `model.rs`) o reordenar en la misma. Si cambia
/// de columna, sus ejecuciones terminadas se cierran (a Hecha = aceptar; a Siguiente = descartar).
#[tauri::command]
pub async fn task_move(db: DbState<'_>, pool: PoolState<'_>, id: String, to: TaskStatus, position: Option<f64>) -> Result<Task, String> {
    move_task(&db, &pool, &id, to, position)
}

/// Lo que hace `task_move`; también desde el chat (operate.rs).
pub fn move_task(db: &Db, pool: &Pool, id: &str, to: TaskStatus, position: Option<f64>) -> Result<Task, String> {
    let before = db.task_get(id)?.ok_or("la tarea no existe")?;
    let task = db.task_move(id, to, position)?;
    if task.status != before.status {
        pool.close_finished_of_task(id, "tarea movida")?;
    }
    Ok(task)
}

// ─────────────────────── Ejecuciones ───────────────────────

/// La ventana se suscribe a todos los eventos (resúmenes + crudos de las ejecuciones adjuntas).
#[tauri::command]
pub async fn app_subscribe(subs: State<'_, Subscribers>, on_event: Channel<AppEvent>) -> Result<(), String> {
    *subs.0.lock().unwrap_or_else(|p| p.into_inner()) = Some(on_event);
    Ok(())
}

#[tauri::command]
pub async fn run_start(pool: PoolState<'_>, run: NewRun, message: String, attach: Option<bool>) -> Result<Run, String> {
    pool.start(run, &message, attach.unwrap_or(false))
}

/// El proyecto de una carpeta: el que la tiene como carpeta, o el de la carpeta más cercana hacia
/// arriba (`~/dev/pilas/engine` → proyecto de `~/dev/pilas`).
pub fn project_for_dir(db: &Db, dir: &Path) -> Result<Option<Project>, String> {
    for d in dir.ancestors() {
        if let Some(p) = db.project_by_folder(d)? {
            return Ok(Some(p));
        }
    }
    Ok(None)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct QuickStart {
    /// Sin proyecto: el de `cwd` si hay uno; si no, General.
    pub project_id: Option<String>,
    /// Carpeta de trabajo; por defecto, la del proyecto.
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub message: String,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    /// Razonamiento (docs/UX-RAZONAMIENTO.md); sin él, el del modelo.
    pub thinking: Option<String>,
    /// La UI la abre en cuanto se crea (por defecto, sí).
    pub attach: Option<bool>,
    /// Lo que pegaste o adjuntaste (attachments.rs).
    pub attachments: Option<Vec<Attachment>>,
    /// Una nota al final del mensaje, que no entra al título (telegram.rs: desde dónde escribes).
    #[serde(skip)]
    pub note: Option<&'static str>,
}

/// Tarea nueva y su primera ejecución en un paso (el chat; Ctrl+K «Hazlo ahora» en el punto C).
#[tauri::command]
pub async fn task_quick_start(db: DbState<'_>, pool: PoolState<'_>, subs: State<'_, Subscribers>, input: QuickStart) -> Result<RunAndTask, String> {
    let attach = input.attach.unwrap_or(true);
    quick_start(db.inner(), pool.inner(), &subs, input, attach)
}

/// Lo que hace `task_quick_start`, sin Tauri: lo llama también Telegram (telegram.rs). `attach`: la UI la
/// tiene abierta (recibe sus eventos crudos desde el primero).
pub(crate) fn quick_start(db: &Arc<Db>, pool: &Arc<Pool>, subs: &Subscribers, input: QuickStart, attach: bool) -> Result<RunAndTask, String> {
    let message = input.message.trim();
    let files = input.attachments.unwrap_or_default();
    if message.is_empty() && files.is_empty() {
        return Err("escribe qué hay que hacer".into());
    }
    let cwd = input.cwd.map(|c| c.trim().to_string()).filter(|c| !c.is_empty());
    if let Some(c) = &cwd {
        if !Path::new(c).is_dir() {
            return Err(format!("la carpeta de trabajo no existe: {c}"));
        }
    }
    let project_id = match input.project_id {
        Some(id) => id,
        None => match cwd.as_deref() {
            Some(c) => project_for_dir(&db, Path::new(c))?.map(|p| p.id).unwrap_or_else(|| GENERAL.to_string()),
            None => GENERAL.to_string(),
        },
    };
    let given = input.title.filter(|t| !t.trim().is_empty());
    let auto_title = given.is_none() && titles::needs_title(message);
    // Solo adjuntos, sin texto: el título son sus nombres.
    let names = files.iter().map(|a| crate::attachments::safe_name(&a.name)).collect::<Vec<_>>().join(", ");
    let title = given.unwrap_or_else(|| titles::provisional(if message.is_empty() { &names } else { message }));
    let project = db.project_get(&project_id)?.ok_or("el proyecto no existe")?;
    let task = db.task_create(&NewTask { project_id: Some(project_id), title, source: Some("quick".into()), ..Default::default() })?;
    if auto_title {
        // El mensaje completo es el primero de la conversación; el título llega en ~3 s.
        titles::spawn(db.clone(), pool.helper_ctx(), subs.clone(), task.id.clone(), task.title.clone(), message.to_string());
    }
    let whole = with_goal(&project, message);
    let whole = match input.note {
        Some(n) => format!("{whole}\n\n{n}").trim().to_string(),
        None => whole,
    };
    let message = crate::attachments::prepare_first(&pool.attachments_dir(), &task.id, &whole, message, Some(&files))?;
    let new_run = NewRun { task_id: task.id.clone(), cwd, model: input.model, thinking: input.thinking, permission_mode: input.permission_mode, ..Default::default() };
    let run = pool.start_with(new_run, message, attach)?;
    let task = db.task_get(&task.id)?.unwrap_or(task);
    Ok(RunAndTask { run, task, reverted: None })
}

/// Modelo y permisos de una ejecución (se aplican ya si su proceso vive; si no, al reanudar).
#[tauri::command]
pub async fn run_set_options(pool: PoolState<'_>, run_id: String, model: Option<String>, permission_mode: Option<String>, thinking: Option<String>) -> Result<Run, String> {
    pool.set_options(&run_id, model, permission_mode, thinking).await
}

/// "Proyecto: Nombre — objetivo" (nada para General).
fn project_line(project: &Project) -> Option<String> {
    if project.id == GENERAL {
        return None;
    }
    let goal = project.goal.trim();
    Some(if goal.is_empty() { format!("Proyecto: {}", project.name) } else { format!("Proyecto: {} — {goal}", project.name) })
}

/// El primero de una tarea que salió de lo que escribiste: su título ya es eso; solo se antepone el objetivo del proyecto (si tiene).
fn with_goal(project: &Project, message: &str) -> String {
    match project_line(project) {
        Some(line) if !project.goal.trim().is_empty() => format!("{line}\n\n{message}"),
        _ => message.to_string(),
    }
}

/// Lo primero que lee una ejecución que no arrancó o que detuviste antes: lo que llevaba la primera vez, con lo que digas ahora.
pub(crate) fn first_again(db: &Db, pool: &Pool, run: &Run, typed: Option<&str>) -> Result<String, String> {
    let task = db.task_get(&run.task_id)?.ok_or("la tarea no existe")?;
    let project = db.project_get(&task.project_id)?.ok_or("el proyecto de la tarea no existe")?;
    match typed {
        Some(text) if task.source == "quick" => Ok(with_goal(&project, text)),
        _ => crate::roadmap::first_message(db, pool, &project, &task, typed),
    }
}

/// Primer mensaje de una tarea planeada: su contexto viaja aquí, no en el prompt del sistema
/// (PLAN §2, regla 5), más lo que el usuario agregue.
pub fn compose_first_message(project: &Project, task: &Task, user: Option<&str>) -> String {
    let mut lines: Vec<String> = project_line(project).into_iter().collect();
    lines.push(format!("Tarea: {}", task.title.trim()));
    if !task.done_when.trim().is_empty() {
        lines.push(format!("Hecho cuando: {}", task.done_when.trim()));
    }
    if !task.notes.trim().is_empty() {
        lines.push(format!("Notas:\n{}", task.notes.trim()));
    }
    let ask = match user.map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) => u.to_string(),
        None if !task.done_when.trim().is_empty() => "Trabaja en esta tarea hasta que se cumpla «Hecho cuando».".into(),
        None => "Trabaja en esta tarea.".into(),
    };
    format!("{}\n\n{ask}", lines.join("\n"))
}

/// Lo que se agrega al primer mensaje de un intento que hace Claude Code (`via = claude_code`):
/// el modelo de la ejecución solo le pasa el trabajo y revisa su reporte, para que el intento sea de
/// Claude Code y se pueda comparar con los demás.
pub const CLAUDE_CODE_NOTE: &str = "Este intento lo hace Claude Code: pásale la tarea completa con la herramienta claude_code \
(mode edit), con todo el contexto de arriba y cómo verificarla. Tú no edites archivos. Cuando termine, revisa su reporte \
y resume qué hizo, cómo lo verificó y qué falta.";

fn with_via(message: String, via: Option<&str>) -> String {
    match via {
        Some("claude_code") => format!("{message}\n\n{CLAUDE_CODE_NOTE}"),
        _ => message,
    }
}

/// Modo de permisos global (`~/.pilas/agent/permissions.json`, el que guarda el guardián).
#[tauri::command]
pub async fn permissions_global() -> Result<Option<String>, String> {
    Ok(crate::pi::agent_dir()
        .ok()
        .and_then(|d| std::fs::read_to_string(d.join("permissions.json")).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("mode").and_then(Value::as_str).map(String::from)))
}

/// Modo de permisos global (`permissions.json` que lee el guardián al arrancar cada proceso).
/// Vale para las conversaciones que arranquen desde ahora; las que ya corren conservan el suyo.
#[tauri::command]
pub async fn permissions_set_global(mode: String) -> Result<(), String> {
    if !["seguro", "estricto", "auto", "mirar"].contains(&mode.as_str()) {
        return Err(format!("modo de permisos desconocido: {mode}"));
    }
    let path = crate::pi::agent_dir()?.join("permissions.json");
    let text = serde_json::to_string_pretty(&serde_json::json!({ "mode": mode })).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("no pude escribir {}: {e}", path.display()))
}

/// Ejecuciones abiertas (todo menos cerradas) con su tarea: Inicio › En curso y los puntos de la barra.
#[tauri::command]
pub async fn runs_open(db: DbState<'_>) -> Result<Vec<RunAndTask>, String> {
    use RunState::*;
    let runs = db.runs_in_states(&[Queued, Starting, Working, Waiting, NeedsYou, Review, Failed, Stopped])?;
    let mut out = Vec::with_capacity(runs.len());
    for run in runs {
        if let Some(task) = db.task_get(&run.task_id)? {
            out.push(RunAndTask { run, task, reverted: None });
        }
    }
    Ok(out)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskRun {
    pub task_id: String,
    /// Instrucciones extra (opcional; al continuar, obligatorio).
    pub message: Option<String>,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    /// Razonamiento; sin él, el del modelo (al continuar sin elegir modelo, el de la conversación).
    pub thinking: Option<String>,
    /// Seguir la conversación del último intento (tarea hecha o importada) en vez de empezar otra.
    pub continue_last: bool,
    pub attach: Option<bool>,
    /// Lo que pegaste o adjuntaste (attachments.rs).
    pub attachments: Option<Vec<Attachment>>,
}

/// Ejecutar una tarea que ya existe (▶ Ejecutar) o continuar su última conversación.
#[tauri::command]
pub async fn task_run(db: DbState<'_>, pool: PoolState<'_>, input: TaskRun) -> Result<RunAndTask, String> {
    run_task(&db, &pool, input, None)
}

/// Lo que hace `task_run`; también desde el chat (operate.rs, con `origin = chat`).
pub fn run_task(db: &Db, pool: &Pool, input: TaskRun, origin: Option<String>) -> Result<RunAndTask, String> {
    let task = db.task_get(&input.task_id)?.ok_or("la tarea no existe")?;
    let project = db.project_get(&task.project_id)?.ok_or("el proyecto de la tarea no existe")?;
    let runs = db.runs_for_task(&task.id)?;
    if let Some(open) = runs.iter().rev().find(|r| r.state != RunState::Closed) {
        return Err(format!(
            "la tarea ya tiene una ejecución {}: escríbele a esa o empieza otro intento",
            if open.state.is_active() { "en curso" } else { "abierta" }
        ));
    }
    // Seguir la conversación de una corrida de rutina (o ejecutarla de nuevo) la vuelve una tarea tuya.
    if task.source == "routine" {
        pool.promote_routine_task(&task.id, None, "continuó")?;
    }
    let (session_file, cwd, message, model, thinking) = if input.continue_last {
        let last = runs.iter().rev().find(|r| r.session_file.as_deref().is_some_and(|f| Path::new(f).is_file()));
        let last = last.ok_or("esta tarea no tiene una conversación que continuar")?;
        let has_files = input.attachments.as_ref().is_some_and(|a| !a.is_empty());
        let message = input.message.as_deref().map(str::trim).filter(|m| !m.is_empty() || has_files).ok_or("escribe cómo seguimos")?;
        // Si la carpeta de entonces ya no existe, la del proyecto.
        let cwd = Some(last.cwd.clone()).filter(|c| Path::new(c).is_dir());
        // Sin elegir otro, la conversación sigue con su modelo (p. ej. el barato de una rutina) y su razonamiento.
        let thinking = if input.model.is_none() { input.thinking.or_else(|| last.thinking.clone()) } else { input.thinking };
        let model = input.model.or_else(|| last.model.clone());
        (last.session_file.clone(), cwd, message.to_string(), model, thinking)
    } else {
        (None, None, crate::roadmap::first_message(db, pool, &project, &task, input.message.as_deref())?, input.model, input.thinking)
    };
    let new_run = NewRun {
        task_id: task.id.clone(),
        cwd,
        model,
        thinking,
        permission_mode: input.permission_mode,
        session_file,
        from_scratch: pool.task_is_clean(&task.id),
        origin,
        ..Default::default()
    };
    let typed = input.message.as_deref().unwrap_or_default();
    let message = crate::attachments::prepare_first(&pool.attachments_dir(), &task.id, &message, typed, input.attachments.as_deref())?;
    let run = pool.start_with(new_run, message, input.attach.unwrap_or(true))?;
    let task = db.task_get(&task.id)?.unwrap_or(task);
    Ok(RunAndTask { run, task, reverted: None })
}

/// Abre la carpeta del proyecto en el Explorador.
#[tauri::command]
pub async fn project_open_folder(app: tauri::AppHandle, db: DbState<'_>, id: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let p = db.project_get(&id)?.ok_or("el proyecto no existe")?;
    app.opener().open_path(&p.folder, None::<&str>).map_err(|e| format!("no pude abrir {}: {e}", p.folder))
}

#[tauri::command]
pub async fn run_prompt(db: DbState<'_>, pool: PoolState<'_>, run_id: String, message: String, mode: Option<PromptMode>, attachments: Option<Vec<Attachment>>) -> Result<Run, String> {
    let Some(items) = attachments.filter(|a| !a.is_empty()) else {
        return pool.prompt(&run_id, &message, mode.unwrap_or_default()).await;
    };
    let run = db.run_get(&run_id)?.ok_or("la ejecución no existe")?;
    if run.state == RunState::Closed {
        return Err("esta ejecución ya se cerró; empieza otra".into());
    }
    let message = crate::attachments::prepare(&pool.attachments_dir(), &run.task_id, &message, Some(&items))?;
    pool.prompt_with(&run_id, message, mode.unwrap_or_default()).await
}

/// Miniatura de un adjunto de imagen (`data:` URL), solo de la carpeta de adjuntos.
#[tauri::command]
pub async fn attachment_preview(pool: PoolState<'_>, path: String) -> Result<Option<String>, String> {
    let root = pool.attachments_dir();
    tauri::async_runtime::spawn_blocking(move || crate::attachments::preview(&root, Path::new(&path))).await.map_err(|e| e.to_string())?
}

/// Abre un adjunto con su programa (Vista previa, Excel…), solo de la carpeta de adjuntos.
#[tauri::command]
pub async fn attachment_open(app: tauri::AppHandle, pool: PoolState<'_>, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    crate::attachments::inside(&pool.attachments_dir(), Path::new(&path))?;
    // La ruta tal cual (no la canónica: en Windows lleva `\\?\` y el Explorador no siempre la abre).
    app.opener().open_path(&path, None::<&str>).map_err(|e| format!("no pude abrir {path}: {e}"))
}

/// Detener. `resume`: el botón de la conversación, que sigue de inmediato con lo que no había leído; sin él se detiene de
/// verdad y eso vuelve a la caja (`AppEvent::Unread`).
#[tauri::command]
pub async fn run_stop(pool: PoolState<'_>, run_id: String, resume: Option<bool>) -> Result<Run, String> {
    pool.stop_with(&run_id, resume.unwrap_or(false)).await.map(|(run, _)| run)
}

/// «Forzar»: cierra solo el proceso de esta tarea (con lo que lanzó) y conserva la conversación.
#[tauri::command]
pub async fn run_force(pool: PoolState<'_>, run_id: String) -> Result<Run, String> {
    pool.force(&run_id).await
}

/// Lo que corre de fondo en cada ejecución («En marcha»), al abrir la ventana. También publica el conteo de
/// tareas: solo llegaba al cambiar, y una ventana recién abierta decía «0 de 4» con tareas trabajando.
#[tauri::command]
pub async fn background_list(pool: PoolState<'_>) -> Result<std::collections::HashMap<String, Vec<crate::runs::BackgroundItem>>, String> {
    pool.emit_pool();
    Ok(pool.background_all())
}

/// Detiene un subagente o comando de cualquier tarea. `false`: no contestó y sigue corriendo.
#[tauri::command]
pub async fn background_stop(pool: PoolState<'_>, run_id: String, id: String) -> Result<bool, String> {
    pool.background_stop(&run_id, &id).await
}

#[tauri::command]
pub async fn run_rpc(pool: PoolState<'_>, run_id: String, command: Value, timeout_ms: Option<u64>) -> Result<Value, String> {
    pool.rpc(&run_id, command, Duration::from_millis(timeout_ms.unwrap_or(30_000))).await
}

#[tauri::command]
pub async fn run_dialog_reply(pool: PoolState<'_>, run_id: String, dialog_id: String, reply: Value) -> Result<(), String> {
    pool.reply_dialog(&run_id, &dialog_id, &reply).await
}

#[tauri::command]
pub async fn run_attach(pool: PoolState<'_>, run_id: String) -> Result<(), String> {
    pool.attach(&run_id);
    Ok(())
}

#[tauri::command]
pub async fn run_detach(pool: PoolState<'_>, run_id: String) -> Result<(), String> {
    pool.detach(&run_id);
    Ok(())
}

#[derive(Serialize)]
pub struct RunAndTask {
    pub run: Run,
    pub task: Task,
    /// Si se deshicieron cambios en archivos (Descartar deshaciendo).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reverted: Option<changes::RevertReport>,
}

/// Revisión → aceptar (tarea hecha).
#[tauri::command]
pub async fn run_accept(pool: PoolState<'_>, run_id: String) -> Result<RunAndTask, String> {
    pool.close(&run_id, true).map(|(run, task)| RunAndTask { run, task, reverted: None })
}

/// Deshacer el cierre: la conversación vuelve a como estaba (entregó, falló o la detuviste) y con sus avisos. Una archivada
/// pasa antes por Hecha (`task_move`). Con `position`, su tarea vuelve a ese lugar de su columna (Deshacer).
#[tauri::command]
pub async fn run_reopen(pool: PoolState<'_>, run_id: String, position: Option<f64>) -> Result<RunAndTask, String> {
    pool.reopen(&run_id, position).map(|(run, task)| RunAndTask { run, task, reverted: None })
}

/// Revisión → descartar (tarea a siguiente). Con `undo`, antes deshace los cambios en archivos de
/// todos los intentos de la tarea (F2.7); lo que no se pudo deshacer se informa.
#[tauri::command]
pub async fn run_discard(db: DbState<'_>, pool: PoolState<'_>, run_id: String, undo: Option<bool>) -> Result<RunAndTask, String> {
    let reverted = if undo.unwrap_or(false) {
        let run = db.run_get(&run_id)?.ok_or("la ejecución no existe")?;
        Some(pool.revert_task(&run.task_id).await?)
    } else {
        None
    };
    pool.close(&run_id, false).map(|(run, task)| RunAndTask { run, task, reverted })
}

#[derive(Serialize)]
pub struct NewAttempt {
    pub run: Run,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reverted: Option<changes::RevertReport>,
}

/// Otro intento (otro modelo, o Claude Code con `run.via`): conversación nueva con el contexto de la
/// tarea. Con `undo_previous` empieza desde cero: antes deshace los cambios de los intentos anteriores.
#[tauri::command]
pub async fn run_new_attempt(
    db: DbState<'_>,
    pool: PoolState<'_>,
    mut run: NewRun,
    message: Option<String>,
    undo_previous: Option<bool>,
) -> Result<NewAttempt, String> {
    let task = db.task_get(&run.task_id)?.ok_or("la tarea no existe")?;
    let project = db.project_get(&task.project_id)?.ok_or("el proyecto de la tarea no existe")?;
    let whole = with_via(crate::roadmap::first_message(&db, &pool, &project, &task, message.as_deref())?, run.via.as_deref());
    let reverted = if undo_previous.unwrap_or(false) { Some(pool.revert_task(&task.id).await?) } else { None };
    run.from_scratch = pool.task_is_clean(&task.id);
    let run = pool.new_attempt(run, Outgoing { text: whole, typed: message.filter(|m| !m.trim().is_empty()), ..Default::default() })?;
    Ok(NewAttempt { run, reverted })
}

/// «Otro camino» desde un mensaje tuyo: un intento nuevo que sigue una copia de la conversación hasta justo antes
/// de él, con el mensaje que escribas en su lugar. La anterior queda entera; los archivos, como están.
#[tauri::command]
pub async fn run_fork(
    db: DbState<'_>,
    pool: PoolState<'_>,
    run_id: String,
    nth: usize,
    said: String,
    message: String,
    attachments: Option<Vec<Attachment>>,
) -> Result<RunAndTask, String> {
    let old = db.run_get(&run_id)?.ok_or("la ejecución no existe")?;
    if old.state.is_active() {
        return Err("está trabajando: detenla o espera a que termine".into());
    }
    let file = old.session_file.as_deref().filter(|f| Path::new(f).is_file()).ok_or("esta conversación ya no tiene su archivo")?;
    let message = crate::attachments::prepare(&pool.attachments_dir(), &old.task_id, &message, attachments.as_deref())?;
    let copy = crate::sessions::fork_before(Path::new(file), nth, &said)?;
    let new_run = NewRun {
        task_id: old.task_id.clone(),
        cwd: Some(old.cwd.clone()).filter(|c| Path::new(c).is_dir()),
        model: old.model.clone(),
        thinking: old.thinking.clone(),
        permission_mode: old.permission_mode.clone(),
        session_file: Some(copy.to_string_lossy().into_owned()),
        from_scratch: pool.task_is_clean(&old.task_id),
        ..Default::default()
    };
    // Sin su intento, la copia volvería como una conversación importada.
    let run = pool.new_attempt(new_run, message).inspect_err(|_| drop(std::fs::remove_file(&copy)))?;
    let task = db.task_get(&old.task_id)?.ok_or("la tarea no existe")?;
    Ok(RunAndTask { run, task, reverted: None })
}

/// Lo que cambió una ejecución en un archivo, por tramos, y si sus cambios siguen ahí (Resultados).
#[tauri::command]
pub async fn run_file_review(db: DbState<'_>, pool: PoolState<'_>, run_id: String, key: String) -> Result<changes::FileReview, String> {
    db.file_review(pool.changes_dir(), &run_id, &key)
}

/// Deshace (o vuelve a aplicar, con `redo`) los cambios de un intento en sus archivos (o en `keys`).
#[tauri::command]
pub async fn run_revert(pool: PoolState<'_>, run_id: String, keys: Option<Vec<String>>, redo: Option<bool>) -> Result<changes::RevertReport, String> {
    pool.revert_changes(&run_id, keys.as_deref(), redo.unwrap_or(false)).await
}

/// Quedarme con este intento: la carpeta queda con sus cambios (deshace los de los demás).
#[tauri::command]
pub async fn run_keep_attempt(pool: PoolState<'_>, run_id: String) -> Result<changes::RevertReport, String> {
    pool.keep_attempt(&run_id).await
}

#[tauri::command]
pub async fn runs_list(db: DbState<'_>, task_id: String) -> Result<Vec<Run>, String> {
    db.runs_for_task(&task_id)
}

#[tauri::command]
pub async fn run_get(db: DbState<'_>, run_id: String) -> Result<Option<Run>, String> {
    db.run_get(&run_id)
}

// ─────────────────────── Avisos y sesiones ───────────────────────

#[tauri::command]
pub async fn inbox_list(db: DbState<'_>, open_only: Option<bool>, limit: Option<i64>) -> Result<Vec<InboxItem>, String> {
    db.inbox_list(open_only.unwrap_or(true), limit)
}

/// Quitar un aviso (la «×» de Inicio). La ventana se entera con `InboxChanged`.
#[tauri::command]
pub async fn inbox_resolve(pool: PoolState<'_>, id: String, resolution: Option<String>) -> Result<bool, String> {
    pool.resolve_inbox(&id, resolution.as_deref().unwrap_or("visto"))
}

/// Deshacer la «×»: el aviso vuelve a Inicio.
#[tauri::command]
pub async fn inbox_reopen(pool: PoolState<'_>, id: String) -> Result<bool, String> {
    pool.reopen_inbox(&id)
}

#[tauri::command]
pub async fn settings_get(db: DbState<'_>, key: String) -> Result<Option<String>, String> {
    db.setting_get(&key)
}

#[tauri::command]
pub async fn settings_set(db: DbState<'_>, key: String, value: String) -> Result<(), String> {
    db.setting_set(&key, &value)
}

/// Retrospectiva de una ejecución ahora (Tarea › Memoria › *retrospectiva*): la hace Pilas, una a la vez.
#[tauri::command]
pub async fn retro_now(pool: PoolState<'_>, run_id: String) -> Result<(), String> {
    pool.retro_now(&run_id)
}

/// Retrospectivas en curso y en cola (Proyecto › Historial, Tarea).
#[tauri::command]
pub async fn retro_jobs(pool: PoolState<'_>) -> Result<Vec<crate::retro::RetroJobView>, String> {
    Ok(pool.retro_jobs())
}

/// Archivos que cambió una ejecución, quién más los tocó y si sus cambios siguen ahí (changes.rs).
#[tauri::command]
pub async fn run_changes(db: DbState<'_>, pool: PoolState<'_>, run_id: String) -> Result<Vec<changes::FileChanges>, String> {
    let mut files = db.changes_for_run(&run_id)?;
    db.review_states(pool.changes_dir(), &run_id, &mut files);
    Ok(files)
}

/// Proyecto › Artifacts: lo que dejaron sus tareas y se puede ver (changes.rs).
#[tauri::command]
pub async fn project_artifacts(db: DbState<'_>, project_id: String) -> Result<Vec<changes::Artifact>, String> {
    db.project_artifacts(&project_id)
}

/// Ajuste (pilas.db): cuántas ejecuciones trabajan a la vez (admission.rs).
pub const MAX_ACTIVE_KEY: &str = "pool.max_active";

/// Cuántas tareas trabajan a la vez (1 a 8): se guarda y vale ya.
#[tauri::command]
pub async fn pool_set_max_active(db: DbState<'_>, pool: PoolState<'_>, n: usize) -> Result<(), String> {
    if !(1..=8).contains(&n) {
        return Err("de 1 a 8 tareas a la vez".into());
    }
    db.setting_set(MAX_ACTIVE_KEY, &n.to_string())?;
    pool.set_max_active(n);
    Ok(())
}

/// Cupos del repartidor de turnos (`{"zai/*": 5, "zai/glm-5.4": 4, "*": 8}`): se guardan y valen ya.
#[tauri::command]
pub async fn turns_set_caps(db: DbState<'_>, pool: PoolState<'_>, caps: String) -> Result<(), String> {
    serde_json::from_str::<serde_json::Map<String, Value>>(&caps).map_err(|e| format!("cupos inválidos: {e}"))?;
    db.setting_set(crate::broker::CAPS_KEY, &caps)?;
    pool.set_limits(crate::broker::Limits::from_json(&caps));
    Ok(())
}

/// Conversación de una sesión sin arrancar Pi.
#[tauri::command]
pub async fn session_read(db: DbState<'_>, path: String) -> Result<SessionView, String> {
    read_conversation(&db, path)
}

/// Vacía si nunca contestó: Pi crea su archivo hasta entonces. Si ya había contestado, que falte sí es un error.
pub(crate) fn read_conversation(db: &Db, path: String) -> Result<SessionView, String> {
    if !Path::new(&path).exists() {
        let run = db.run_of_session(&path)?.map(|id| db.run_get(&id)).transpose()?.flatten();
        if run.is_some_and(|r| r.summary.is_none() && r.tokens_in + r.tokens_out == 0) {
            return Ok(SessionView { path, ..Default::default() });
        }
    }
    sessions::read_session(Path::new(&path))
}

#[tauri::command]
pub async fn sessions_import(db: DbState<'_>, root: State<'_, SessionsRoot>) -> Result<ImportReport, String> {
    sessions::import_sessions(&db, &root.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Paths;

    #[test]
    fn primer_mensaje_con_contexto() {
        let dir = std::env::temp_dir().join(format!("pilas-work-{}", crate::ids::new_id("d")));
        let db = Db::open_in_memory(Paths { projects_dir: dir.clone(), backups_dir: None }).unwrap();
        let general = db.project_get(GENERAL).unwrap().unwrap();
        let t = db.task_create(&NewTask { title: "Comparar hoteles".into(), ..Default::default() }).unwrap();
        assert_eq!(compose_first_message(&general, &t, None), "Tarea: Comparar hoteles\n\nTrabaja en esta tarea.");
        let p = db.project_create("Viaje Oaxaca", "Vacaciones de diciembre", None).unwrap();
        let t = db
            .task_create(&NewTask {
                project_id: Some(p.id.clone()),
                title: "Comparar hoteles".into(),
                done_when: "tabla con 3 opciones".into(),
                notes: "Centro histórico".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            compose_first_message(&p, &t, Some("  solo con alberca ")),
            "Proyecto: Viaje Oaxaca — Vacaciones de diciembre\nTarea: Comparar hoteles\nHecho cuando: tabla con 3 opciones\nNotas:\nCentro histórico\n\nsolo con alberca"
        );
        assert!(compose_first_message(&p, &t, None).ends_with("hasta que se cumpla «Hecho cuando»."));
        let _ = std::fs::remove_dir_all(dir);
    }
}
