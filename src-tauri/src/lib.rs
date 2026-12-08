mod db;
mod ids;
mod model;
mod pi;
mod pool;
#[cfg(test)]
mod pool_real_test;
mod proc;
mod runs;
mod sessions;
mod work;

use std::sync::Arc;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(pi::ModelsCache::default())
        .setup(|app| {
            // Base de trabajo (~/.pilas/pilas.db). Sin ella no hay proyectos ni tareas: error claro.
            let db = Arc::new(db::Db::open_default().map_err(|e| format!("pilas.db: {e}"))?);
            app.manage(db.clone());

            // Pool de procesos Pi: sus eventos van al canal de la ventana (si hay una suscrita).
            let subs = work::Subscribers::default();
            let sink_subs = subs.clone();
            let sink: pool::Sink = Arc::new(move |e| sink_subs.send(e));
            let mut cfg = pool::PoolConfig::new(pi::engine_dir(), pi::agent_dir()?);
            // Pruebas aisladas: sesiones en otra carpeta (junto con PILAS_DB y PILAS_PROJECTS_DIR).
            if let Some(dir) = std::env::var_os("PILAS_SESSIONS_DIR") {
                cfg.sessions_root = dir.into();
            }
            let sessions_root = cfg.sessions_root.clone();
            app.manage(subs);
            app.manage(pool::Pool::new(db.clone(), cfg, sink));
            app.manage(work::SessionsRoot(sessions_root.clone()));

            // En segundo plano: respaldo del día e importar sesiones nuevas que no tengan tarea.
            std::thread::spawn(move || {
                if let Err(e) = db.backup_daily() {
                    eprintln!("[pilas] {e}");
                }
                match sessions::import_sessions(&db, &sessions_root) {
                    Ok(r) => {
                        if r.imported > 0 || !r.errors.is_empty() {
                            eprintln!("[pilas] importar sesiones: {r:?}");
                            // La UI lo muestra una vez ("se importaron N conversaciones").
                            let _ = db.setting_set("import:last", &serde_json::to_string(&r).unwrap_or_default());
                        }
                    }
                    Err(e) => eprintln!("[pilas] importar sesiones: {e}"),
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pi::models_list,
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
            work::app_subscribe,
            work::run_start,
            work::task_quick_start,
            work::run_set_options,
            work::runs_open,
            work::task_run,
            work::permissions_global,
            work::project_open_folder,
            work::run_prompt,
            work::run_stop,
            work::run_rpc,
            work::run_dialog_reply,
            work::run_attach,
            work::run_detach,
            work::run_accept,
            work::run_discard,
            work::run_new_attempt,
            work::runs_list,
            work::run_get,
            work::inbox_list,
            work::inbox_resolve,
            work::session_read,
            work::sessions_import,
            work::settings_get,
            work::settings_set,
        ])
        .build(tauri::generate_context!())
        .expect("error al iniciar Pilas")
        .run(|app, event| {
            // Al salir: apagar los procesos Pi (el Job Object de cada uno mata su árbol).
            if let tauri::RunEvent::Exit = event {
                if let Some(pool) = app.try_state::<Arc<pool::Pool>>() {
                    pool.shutdown();
                }
            }
        });
}
