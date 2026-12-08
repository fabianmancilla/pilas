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
    db::{Db, InboxItem, NewRun, NewTask, Project, ProjectPatch, Run, Task, TaskFilter, TaskPatch, GENERAL},
    model::{RunState, TaskStatus},
    pool::{AppEvent, Pool, PromptMode},
    runs::clip,
    sessions::{self, ImportReport, SessionView},
};

/// Canal de la ventana para `AppEvent` (uno a la vez: el de la última suscripción).
#[derive(Clone, Default)]
pub struct Subscribers(pub Arc<StdMutex<Option<Channel<AppEvent>>>>);

impl Subscribers {
    pub fn send(&self, e: AppEvent) {
        if let Some(ch) = self.0.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
            let _ = ch.send(e);
        }
    }
}

/// Dónde están las sesiones de Pi (para importar).
pub struct SessionsRoot(pub PathBuf);

type DbState<'a> = State<'a, Arc<Db>>;
type PoolState<'a> = State<'a, Arc<Pool>>;

// ─────────────────────── Proyectos ───────────────────────

#[tauri::command]
pub async fn projects_list(db: DbState<'_>, include_archived: Option<bool>) -> Result<Vec<Project>, String> {
    db.projects_list(include_archived.unwrap_or(false))
}

#[tauri::command]
pub async fn project_create(db: DbState<'_>, name: String, goal: Option<String>, folder: Option<String>) -> Result<Project, String> {
    db.project_create(&name, goal.as_deref().unwrap_or(""), folder.as_deref())
}

#[tauri::command]
pub async fn project_get(db: DbState<'_>, id: String) -> Result<Option<Project>, String> {
    db.project_get(&id)
}

#[tauri::command]
pub async fn project_update(db: DbState<'_>, id: String, patch: ProjectPatch) -> Result<Project, String> {
    db.project_update(&id, &patch)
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

#[tauri::command]
pub async fn task_get(db: DbState<'_>, id: String) -> Result<Option<Task>, String> {
    db.task_get(&id)
}

#[tauri::command]
pub async fn task_create(db: DbState<'_>, task: NewTask) -> Result<Task, String> {
    db.task_create(&task)
}

#[tauri::command]
pub async fn task_update(db: DbState<'_>, id: String, patch: TaskPatch) -> Result<Task, String> {
    db.task_update(&id, &patch)
}

/// Mover a mano entre columnas (con las reglas de `model.rs`) o reordenar en la misma.
#[tauri::command]
pub async fn task_move(db: DbState<'_>, id: String, to: TaskStatus, position: Option<f64>) -> Result<Task, String> {
    db.task_move(&id, to, position)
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

/// Título provisional: la primera línea del mensaje (F1.12 lo mejora con el modelo barato).
fn title_from(message: &str) -> String {
    let line = message.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("Tarea");
    clip(line, 80)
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
    /// La UI la abre en cuanto se crea (por defecto, sí).
    pub attach: Option<bool>,
}

/// Tarea nueva y su primera ejecución en un paso (el chat; Ctrl+K «Hazlo ahora» en el punto C).
#[tauri::command]
pub async fn task_quick_start(db: DbState<'_>, pool: PoolState<'_>, input: QuickStart) -> Result<RunAndTask, String> {
    let message = input.message.trim();
    if message.is_empty() {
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
    let title = input.title.filter(|t| !t.trim().is_empty()).unwrap_or_else(|| title_from(message));
    let task = db.task_create(&NewTask { project_id: Some(project_id), title, source: Some("quick".into()), ..Default::default() })?;
    let new_run = NewRun { task_id: task.id.clone(), cwd, model: input.model, permission_mode: input.permission_mode, ..Default::default() };
    let run = pool.start(new_run, message, input.attach.unwrap_or(true))?;
    let task = db.task_get(&task.id)?.unwrap_or(task);
    Ok(RunAndTask { run, task })
}

/// Modelo y permisos de una ejecución (se aplican ya si su proceso vive; si no, al reanudar).
#[tauri::command]
pub async fn run_set_options(pool: PoolState<'_>, run_id: String, model: Option<String>, permission_mode: Option<String>) -> Result<Run, String> {
    pool.set_options(&run_id, model, permission_mode).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatBoot {
    run: Option<Run>,
    task: Option<Task>,
    alive: bool,
    cwd: String,
    /// Modo de permisos global (`~/.pilas/agent/permissions.json`, el que guarda el guardián).
    permission_mode: Option<String>,
}

/// Estado del chat al abrir la app (punto B: el chat es «una tarea»; se reemplaza en el punto C).
#[tauri::command]
pub async fn chat_boot(db: DbState<'_>, pool: PoolState<'_>) -> Result<ChatBoot, String> {
    let cwd = db.setting_get("chat:cwd")?.filter(|c| Path::new(c).is_dir()).unwrap_or_else(crate::pi::default_cwd);
    let run = match db.setting_get("chat:run")? {
        Some(id) if !id.is_empty() => db.run_get(&id)?.filter(|r| r.state != RunState::Closed),
        _ => None,
    };
    let task = match &run {
        Some(r) => db.task_get(&r.task_id)?,
        None => None,
    };
    let alive = run.as_ref().is_some_and(|r| pool.is_alive(&r.id));
    let permission_mode = crate::pi::agent_dir()
        .ok()
        .and_then(|d| std::fs::read_to_string(d.join("permissions.json")).ok())
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.get("mode").and_then(Value::as_str).map(String::from));
    Ok(ChatBoot { run, task, alive, cwd, permission_mode })
}

#[tauri::command]
pub async fn run_prompt(pool: PoolState<'_>, run_id: String, message: String, mode: Option<PromptMode>) -> Result<Run, String> {
    pool.prompt(&run_id, &message, mode.unwrap_or_default()).await
}

#[tauri::command]
pub async fn run_stop(pool: PoolState<'_>, run_id: String) -> Result<Run, String> {
    pool.stop(&run_id).await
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
    run: Run,
    task: Task,
}

/// Revisión → aceptar (tarea hecha).
#[tauri::command]
pub async fn run_accept(pool: PoolState<'_>, run_id: String) -> Result<RunAndTask, String> {
    pool.close(&run_id, true).map(|(run, task)| RunAndTask { run, task })
}

/// Revisión → descartar (tarea a siguiente).
#[tauri::command]
pub async fn run_discard(pool: PoolState<'_>, run_id: String) -> Result<RunAndTask, String> {
    pool.close(&run_id, false).map(|(run, task)| RunAndTask { run, task })
}

/// Otro intento desde cero (otro modelo o Claude Code).
#[tauri::command]
pub async fn run_new_attempt(pool: PoolState<'_>, run: NewRun, message: String) -> Result<Run, String> {
    pool.new_attempt(run, &message)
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

#[tauri::command]
pub async fn inbox_resolve(db: DbState<'_>, id: String, resolution: Option<String>) -> Result<bool, String> {
    db.inbox_resolve(&id, resolution.as_deref().unwrap_or("visto"))
}

#[tauri::command]
pub async fn settings_get(db: DbState<'_>, key: String) -> Result<Option<String>, String> {
    db.setting_get(&key)
}

#[tauri::command]
pub async fn settings_set(db: DbState<'_>, key: String, value: String) -> Result<(), String> {
    db.setting_set(&key, &value)
}

/// Conversación de una sesión sin arrancar Pi.
#[tauri::command]
pub async fn session_read(path: String) -> Result<SessionView, String> {
    sessions::read_session(std::path::Path::new(&path))
}

#[tauri::command]
pub async fn sessions_import(db: DbState<'_>, root: State<'_, SessionsRoot>) -> Result<ImportReport, String> {
    sessions::import_sessions(&db, &root.0)
}
