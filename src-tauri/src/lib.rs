mod pi;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(pi::PiState::default())
        .invoke_handler(tauri::generate_handler![
            pi::pi_start,
            pi::pi_request,
            pi::pi_stop,
            pi::pi_send,
            pi::pi_enabled_models
        ])
        .run(tauri::generate_context!())
        .expect("error al iniciar Pilas");
}
