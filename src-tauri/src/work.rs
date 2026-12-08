//! Comandos Tauri de proyectos y tareas (docs/PLAN-PROYECTOS.md §5).
//!
//! Son `async` para no ocupar el hilo principal de la ventana. Las reglas de estado viven en
//! `model.rs` y `db.rs` las aplica; aquí no se decide nada.

use tauri::State;

use crate::{
    db::{Db, NewTask, Project, ProjectPatch, Task, TaskFilter, TaskPatch},
    model::TaskStatus,
};

#[tauri::command]
pub async fn projects_list(db: State<'_, Db>, include_archived: Option<bool>) -> Result<Vec<Project>, String> {
    db.projects_list(include_archived.unwrap_or(false))
}

#[tauri::command]
pub async fn project_create(
    db: State<'_, Db>,
    name: String,
    goal: Option<String>,
    folder: Option<String>,
) -> Result<Project, String> {
    db.project_create(&name, goal.as_deref().unwrap_or(""), folder.as_deref())
}

#[tauri::command]
pub async fn project_get(db: State<'_, Db>, id: String) -> Result<Option<Project>, String> {
    db.project_get(&id)
}

#[tauri::command]
pub async fn project_update(db: State<'_, Db>, id: String, patch: ProjectPatch) -> Result<Project, String> {
    db.project_update(&id, &patch)
}

#[tauri::command]
pub async fn project_archive(db: State<'_, Db>, id: String, archived: bool) -> Result<Project, String> {
    db.project_archive(&id, archived)
}

#[tauri::command]
pub async fn tasks_list(db: State<'_, Db>, filter: Option<TaskFilter>) -> Result<Vec<Task>, String> {
    db.tasks_list(&filter.unwrap_or_default())
}

#[tauri::command]
pub async fn task_get(db: State<'_, Db>, id: String) -> Result<Option<Task>, String> {
    db.task_get(&id)
}

#[tauri::command]
pub async fn task_create(db: State<'_, Db>, task: NewTask) -> Result<Task, String> {
    db.task_create(&task)
}

#[tauri::command]
pub async fn task_update(db: State<'_, Db>, id: String, patch: TaskPatch) -> Result<Task, String> {
    db.task_update(&id, &patch)
}

/// Mover a mano entre columnas (con las reglas de `model.rs`) o reordenar en la misma.
#[tauri::command]
pub async fn task_move(db: State<'_, Db>, id: String, to: TaskStatus, position: Option<f64>) -> Result<Task, String> {
    db.task_move(&id, to, position)
}
