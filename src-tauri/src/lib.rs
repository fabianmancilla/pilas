mod admission;
mod agents;
mod attachments;
mod billing;
mod claude;
mod claude_models;
mod claude_update;
mod codex;
mod worker;
mod broker;
mod changes;
mod connectors;
mod db;
mod devserver;
mod dictado;
mod embed;
mod files;
mod folders;
mod gguf;
mod git;
mod gpumem;
mod helpers;
mod home;
mod ids;
mod inbox;
mod knowledge;
mod local;
mod local_adjust;
mod local_bench;
mod local_found;
mod local_get;
mod local_strata;
mod memory;
mod model;
mod motores;
mod operate;
mod pi;
mod pi_update;
mod platform;
mod pool;
#[cfg(test)]
mod pool_real_test;
#[cfg(test)]
mod pool_test;
mod presence;
mod preview;
mod proc;
mod retro;
mod review;
mod roadmap;
mod runs;
mod schedule;
mod scheduler;
mod sessions;
mod skills;
// Solo lo usa Windows (platform/windows.rs); sus pruebas son puras y corren en las dos.
#[cfg_attr(not(windows), allow(dead_code))]
mod shellenv;
mod system;
mod tend;
mod telegram;
mod telegram_api;
mod telegram_render;
mod titles;
mod tray;
mod visor;
mod work;

use std::sync::Arc;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // `PILAS_HOME` (carpeta de estado aparte, home.rs): antes que todo, para que lo demás ya lo vea.
    home::apply_env();
    // Antes de crear hilos: el entorno que heredan Pi y bash (rutas /tmp en Windows; en macOS, el PATH del
    // shell del usuario si se abrió desde Finder).
    platform::prepare_env();
    pi::offer_node();
    let mut context = tauri::generate_context!();
    tray::mark_test_instance(&mut context);
    // Antes de crear la ventana: si el identificador cambió, lo de la ventana se trae del anterior.
    platform::adopt_webview_data(&context.config().identifier);
    // La vista previa de lo que crea una tarea (pilas-vista://, preview.rs).
    platform::with_plugins(preview::register(tauri::Builder::default()))
        // Primero: si ya hay una Pilas abierta, esta le pasa sus argumentos y termina (F1.11).
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if args.iter().any(|a| a == tray::QUIT_ARG) {
                tray::request_quit(app);
            } else if args.iter().any(|a| a == system::TRAY_ARG) {
                // Arranque con Windows con Pilas ya abierta: nada que hacer.
            } else {
                tray::open_by_user(app);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        // Arrancar con Windows y el atajo global de la captura rápida (F3.5, F3.6).
        .plugin(system::autostart_plugin(tray::is_test_instance()))
        .plugin(system::shortcut_plugin())
        .manage(pi::ModelsCache::default())
        .setup(|app| {
            // `pilas --salir` sin otra Pilas abierta: no hay nada que cerrar.
            if std::env::args().any(|a| a == tray::QUIT_ARG) {
                std::process::exit(0);
            }
            // La ventana principal (tauri.conf.json, `create: false`): se crea aquí para darle a cada prototipo
            // de la vista previa su propio proceso (platform/vista_macos.rs).
            let main = app.config().app.windows.first().cloned().ok_or("tauri.conf.json no trae la ventana principal")?;
            platform::vista::isolate(tauri::WebviewWindowBuilder::from_config(app.handle(), &main)?).build()?;
            // Build de desarrollo: la interfaz viene de Vite. Si no corría (p. ej. tras reiniciar la PC),
            // arrancarlo y volver a cargar la ventana antes de mostrarla (devserver.rs).
            devserver::ensure_for(app);
            // Base de trabajo (~/.pilas/pilas.db). Sin ella no hay proyectos ni tareas: se dice por qué y Pilas se cierra.
            // Devolver el error no basta: Tauri tumba la app y quien la abrió solo ve que no abre.
            let db = match db::Db::open_default() {
                Ok(db) => Arc::new(db),
                Err(e) => {
                    eprintln!("[pilas] pilas.db: {e}");
                    // A una instancia de prueba la espera un programa: no hay quien cierre el cuadro.
                    if !tray::is_test_instance() {
                        platform::alert("Pilas no pudo abrir tus datos", &e);
                    }
                    std::process::exit(1);
                }
            };
            app.manage(db.clone());

            // Pool de procesos Pi: sus eventos van al canal de la ventana (si hay una suscrita).
            let subs = work::Subscribers::default();
            let sink_subs = subs.clone();
            let subs_tg = subs.clone();
            let handle = app.handle().clone();
            // Telegram (telegram.rs) ve los mismos eventos por su canal: los atiende en su propio ciclo.
            let (tg_tx, tg_rx) = tokio::sync::mpsc::unbounded_channel();
            // Avisos de Windows (F2.5): ven los mismos eventos que la ventana.
            let notifier_cell: Arc<std::sync::OnceLock<Arc<inbox::Notifier>>> = Arc::default();
            let cell = notifier_cell.clone();
            let sink: pool::Sink = Arc::new(move |e| {
                // El tooltip de la bandeja dice cuántas trabajan y cuántas te necesitan.
                if matches!(e, pool::AppEvent::PoolChanged { .. } | pool::AppEvent::InboxChanged { .. } | pool::AppEvent::RunChanged { .. }) {
                    tray::schedule_tooltip(&handle);
                }
                if let Some(n) = cell.get() {
                    n.observe(&e);
                }
                // Telegram (telegram.rs) solo hace caso de avisos y cambios de corrida; los registros crudos
                // de Pi (deltas de texto) no se le copian.
                if matches!(e, pool::AppEvent::InboxChanged { .. } | pool::AppEvent::RunChanged { .. }) {
                    let _ = tg_tx.send(e.clone());
                }
                sink_subs.send(e)
            });
            let notifier = inbox::Notifier::new(db.clone(), app.handle().clone(), sink.clone());
            let _ = notifier_cell.set(notifier.clone());
            app.manage(notifier);
            app.manage(Arc::new(presence::Presence::new()));
            let mut cfg = pool::PoolConfig::new(pi::engine_dir(), pi::agent_dir()?);
            titles::keep_old_cheap(&db, &cfg.agent_dir);
            // Modelos locales (Equipo, fase 3): registro → models.json y presets del router, antes de
            // que arranque cualquier proceso de Pi.
            local::set_global(local::prepare(&cfg.agent_dir));
            // Cupos del repartidor de turnos (Ajustes › Modelos); sin ajuste, los de broker.rs.
            if let Ok(Some(caps)) = db.setting_get(broker::CAPS_KEY) {
                cfg.limits = broker::Limits::from_json(&caps);
            }
            // Tareas trabajando a la vez (Ajustes; 4 por defecto).
            if let Some(n) = db.setting_get(work::MAX_ACTIVE_KEY).ok().flatten().and_then(|v| v.parse::<usize>().ok()) {
                cfg.max_active = n.clamp(1, 8);
            }
            // Pruebas aisladas: sesiones en otra carpeta (junto con PILAS_DB y PILAS_PROJECTS_DIR).
            if let Some(dir) = std::env::var_os("PILAS_SESSIONS_DIR") {
                cfg.sessions_root = dir.into();
            }
            let sessions_root = cfg.sessions_root.clone();
            let changes_dir = cfg.changes_dir.clone();
            app.manage(subs);
            // Versiones de Pi: borrar las viejas (ningún proceso corre aún) y buscar una nueva una vez al día.
            pi_update::prune();
            let pool = pool::Pool::new(db.clone(), cfg, sink);
            app.manage(pool.clone());
            // Telegram (docs/UX-TELEGRAM.md): lee el bot si hay token guardado; si no, espera a Ajustes.
            let tg_file = pi::agent_dir()?.join("telegram.json");
            let tg = telegram::Telegram::start(db.clone(), pool.clone(), subs_tg, tg_file, tg_rx);
            app.manage(tg.clone());
            app.manage(pi_update::PiUpdate::default());
            app.manage(Arc::new(agents::AgentTests::default()));
            pi_update::start(db.clone(), pool.clone());
            claude_models::start(pool.clone());
            // Rutinas (F3): corren a su hora aunque la ventana esté cerrada (Pilas en la bandeja).
            let sched = scheduler::Scheduler::start(db.clone(), pool.clone());
            let trash = Arc::new(work::Trash::default());
            pool.set_operator(operate::Operator::new(db.clone(), &pool, &sched, sessions_root.clone(), trash.clone()).with_telegram(&tg));
            app.manage(sched);
            app.manage(work::SessionsRoot(sessions_root.clone()));
            app.manage(trash);
            // Lo eliminado en la sesión anterior ya no se puede deshacer: se vacía la papelera.
            let _ = std::fs::remove_dir_all(work::trash_dir(&sessions_root));

            // Con Pilas abierta varios días (también en la bandeja): cada hora se ve si ya toca el respaldo de hoy.
            let daily = db.clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(3600));
                if let Err(e) = daily.backup_daily() {
                    eprintln!("[pilas] {e}");
                }
            });
            // En segundo plano: respaldo del día e importar sesiones nuevas que no tengan tarea.
            std::thread::spawn(move || {
                if let Err(e) = db.backup_daily() {
                    eprintln!("[pilas] {e}");
                }
                // Copias de archivos (cola de cambios) que nadie tocó en 30 días.
                let n = changes::gc_blobs(&changes_dir, std::time::Duration::from_secs(30 * 86_400));
                if n > 0 {
                    eprintln!("[pilas] cambios: borré {n} copias viejas");
                }
                // Corridas de rutina de más de 30 días que no pasaste a tarea (con su conversación) y
                // propuestas ya resueltas de esa edad.
                match sessions::cleanup_old(&db, &sessions_root, 30) {
                    Ok((runs, proposals)) if runs + proposals > 0 => {
                        eprintln!("[pilas] limpieza: {runs} corridas de rutina y {proposals} propuestas viejas")
                    }
                    Ok(_) => {}
                    Err(e) => eprintln!("[pilas] limpieza: {e}"),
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
                // Buscar dentro de las conversaciones (Ctrl+K): lo nuevo o cambiado desde la última vez.
                match sessions::index_conversations(&db, None) {
                    Ok(n) if n > 0 => eprintln!("[pilas] buscar: {n} conversaciones al índice"),
                    Ok(_) => {}
                    Err(e) => eprintln!("[pilas] buscar: {e}"),
                }
            });
            tray::create(app.handle())?;
            // Soltar una carpeta del Explorador o de Finder sobre la ventana abre «Nuevo proyecto» con ella (F5).
            #[cfg(any(windows, target_os = "macos"))]
            if let Some(window) = app.get_webview_window("main") {
                folders::install_drop(&window);
            }
            // macOS: conserva su tamaño y lugar cuando la pantalla se apaga, se bloquea o se reconecta.
            if let Some(window) = app.get_webview_window("main") {
                platform::ventana::guard(&window);
            }
            // La ventana nace oculta (tauri.conf.json): se muestra salvo al arrancar con Windows.
            let db = app.state::<Arc<db::Db>>().inner().clone();
            system::start(app.handle(), &db);
            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                // Solo cuenta si se ve: oculta (arranque con Windows) WebView2 también le da el foco al
                // crearla, y eso borraba «te fuiste» antes de que la abrieras.
                tauri::WindowEvent::Focused(true) if window.is_visible().unwrap_or(true) => {
                    if let Some(n) = window.app_handle().try_state::<Arc<inbox::Notifier>>() {
                        n.window_focused();
                    }
                    presence::came_back(window.app_handle());
                }
                tauri::WindowEvent::Focused(false) => presence::went_away(window.app_handle()),
                // Cerrar = ocultar: las tareas siguen y Pilas queda en la bandeja (Salir está ahí). Solo la
                // ventana principal: las de la vista previa («Ventana aparte») se cierran de verdad.
                tauri::WindowEvent::CloseRequested { api, .. } if !tray::quitting() && window.label() == "main" => {
                    api.prevent_close();
                    let _ = window.hide();
                    presence::went_away(window.app_handle());
                }
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) if window.label() == "main" => platform::ventana::moved(),
                // Una ventana aparte que se cierra con su prototipo trabado: su proceso no se queda corriendo.
                tauri::WindowEvent::Destroyed => platform::vista::end_window(Some(window.label())),
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            preview::preview_open,
            preview::preview_office,
            preview::preview_reveal,
            preview::preview_versions,
            preview::preview_stat,
            preview::preview_window,
            preview::preview_probe,
            preview::preview_to_main,
            preview::preview_draft,
            preview::preview_pulse,
            preview::preview_end,
            preview::preview_mouse,
            preview::preview_rescue,
            visor::visor_file,
            pi::models_list,
            local::local_overview,
            local::local_models,
            local::local_live,
            local::local_unload,
            local::local_remove,
            local::local_add,
            local::local_reveal,
            local::local_found,
            local::local_engine_download,
            local::local_adjust,
            local::local_adjust_reset,
            local::local_engine_status,
            local::local_engines_check,
            local::local_engine_update,
            local::local_engine_rollback,
            local_bench::local_enroll,
            local_bench::local_enroll_status,
            local_bench::local_enroll_answer,
            local_bench::local_enroll_stop,
            local_bench::local_enroll_accept,
            local::local_reload,
            local_get::local_recommended,
            local_get::local_recommended_download,
            local_get::local_recommended_stop,
            dictado::dictado_estado,
            dictado::dictado_descargar,
            dictado::dictado_cancelar,
            dictado::dictado_transcribir,
            work::projects_list,
            work::project_create,
            work::project_folder_for,
            work::project_discard,
            work::project_get,
            work::project_update,
            work::project_archive,
            work::task_delete,
            pi_update::pi_status,
            pi::models_set_enabled,
            pi::models_set_thinking,
            codex::codex_status,
            claude::claude_status,
            claude_models::claude_models_refresh,
            claude_update::claude_update_check,
            claude_update::claude_update,
            pi::provider_key,
            pi::provider_forget,
            pi::providers_with_key,
            pi::provider_oauth,
            pi::provider_oauth_answer,
            pi::provider_oauth_cancel,
            pi::providers_signed_in,
            work::models_usage,
            agents::agents_list,
            agents::agent_save,
            agents::agent_delete,
            agents::agent_restore,
            agents::agent_draft,
            agents::agent_test,
            agents::agent_test_status,
            agents::agent_test_active,
            agents::agent_tests,
            pi_update::pi_check,
            pi_update::pi_try,
            pi_update::pi_use,
            work::task_restore,
            files::project_files,
            connectors::connectors,
            connectors::connector_login,
            connectors::connector_login_cancel,
            telegram::telegram_status,
            telegram::telegram_set_token,
            telegram::telegram_clear_token,
            telegram::telegram_pair,
            telegram::telegram_forget,
            telegram::telegram_test,
            git::git_state,
            git::git_github,
            git::git_commit,
            git::git_push,
            git::git_pr_create,
            folders::folders_list,
            folders::folders_suggested,
            folders::folder_info,
            work::tasks_list,
            work::conversations_search,
            work::task_get,
            work::task_create,
            work::task_update,
            work::task_move,
            work::app_subscribe,
            work::run_start,
            work::task_quick_start,
            work::run_set_options,
            work::runs_open,
            work::costs_by_project,
            work::away_summary,
            work::task_run,
            work::permissions_global,
            work::project_open_folder,
            work::run_prompt,
            work::attachment_preview,
            work::attachment_open,
            work::run_stop,
            work::run_force,
            work::background_list,
            work::background_stop,
            work::run_rpc,
            work::run_dialog_reply,
            inbox::notify_test,
            work::run_attach,
            work::run_detach,
            work::run_accept,
            work::run_reopen,
            work::run_discard,
            work::run_new_attempt,
            work::run_fork,
            work::runs_list,
            work::run_get,
            work::inbox_list,
            work::inbox_resolve,
            work::inbox_reopen,
            work::session_read,
            work::sessions_import,
            work::settings_get,
            work::settings_set,
            work::app_quit,
            work::turns_set_caps,
            work::pool_set_max_active,
            work::run_changes,
            work::project_artifacts,
            work::retro_now,
            work::retro_jobs,
            work::run_file_review,
            work::run_revert,
            work::run_keep_attempt,
            tray::app_info,
            work::permissions_set_global,
            pi::models_set_default,
            knowledge::project_history,
            knowledge::retro_of_run,
            memory::memory,
            memory::memory_stamp,
            memory::memory_review_count,
            memory::memory_reveal,
            tend::memory_tend_now,
            skills::skills,
            skills::skills_care_now,
            skills::skills_review_count,
            scheduler::routines_list,
            scheduler::routine_get,
            scheduler::routine_preview,
            scheduler::routine_save,
            scheduler::routine_set_enabled,
            scheduler::review_get,
            scheduler::review_enable,
            scheduler::review_dismiss,
            scheduler::routine_delete,
            scheduler::routine_run_now,
            scheduler::routine_allow_retry,
            scheduler::routine_disallow,
            scheduler::routine_runs,
            scheduler::routine_promote,
            scheduler::routines_set_paused,
            scheduler::routine_open_output,
            system::system_settings,
            platform::platform_info,
            platform::desktop_permissions,
            platform::desktop_open_settings,
            system::autostart_set,
            system::shortcut_set,
            roadmap::milestones_list,
            roadmap::milestone_create,
            roadmap::milestone_update,
            roadmap::milestone_delete,
            roadmap::roadmap_export,
            roadmap::plan_start,
            roadmap::proposals_list,
            roadmap::proposal_apply,
            roadmap::proposal_dismiss,
        ])
        .build(context)
        .expect("error al iniciar Pilas")
        .run(|app, event| {
            // Al salir: apagar los procesos Pi y, después, lo que quede (en Windows lo hacen los Job Objects;
            // en macOS, matar sus grupos de procesos).
            if let tauri::RunEvent::Exit = event {
                if let Some(pool) = app.try_state::<Arc<pool::Pool>>() {
                    pool.shutdown();
                }
                platform::shutdown_children();
                platform::vista::end_window(None);
            }
            // macOS: clic en el Dock con la ventana oculta.
            if platform::reopened(&event) {
                tray::open_by_user(app);
            }
        });
}
