mod db;
mod ids;
mod model;
mod pi;
mod work;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(pi::PiState::default())
        .setup(|app| {
            // Base de trabajo (~/.pilas/pilas.db). Sin ella no hay proyectos ni tareas: error claro.
            let db = db::Db::open_default().map_err(|e| format!("pilas.db: {e}"))?;
            app.manage(db);
            // Respaldo del día en segundo plano (VACUUM INTO tarda en bases grandes).
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                if let Err(e) = handle.state::<db::Db>().backup_daily() {
                    eprintln!("[pilas] {e}");
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pi::pi_start,
            pi::pi_request,
            pi::pi_stop,
            pi::pi_send,
            pi::pi_enabled_models,
            work::projects_list,
            work::project_create,
            work::project_get,
            work::project_update,
            work::project_archive,
            work::tasks_list,
            work::task_get,
            work::task_create,
            work::task_update,
            work::task_move,
        ])
        .run(tauri::generate_context!())
        .expect("error al iniciar Pilas");
}
