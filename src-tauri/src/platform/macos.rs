//! Pilas para macOS. Los procesos hijos y el PATH son de Unix (`unix.rs`); aquí, lo que es solo de Mac.

use std::path::Path;

pub use super::unix::*;

pub const NAME: &str = "macOS";

/// Plugins que solo usa macOS.
pub fn with_plugins<R: tauri::Runtime>(b: tauri::Builder<R>) -> tauri::Builder<R> {
    b.plugin(tauri_plugin_notification::init())
}

/// Un aviso del sistema (Centro de notificaciones). El clic trae Pilas al frente.
pub fn notify<R: tauri::Runtime>(app: &tauri::AppHandle<R>, title: &str, body: &str) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification().builder().title(title).body(body).show().map_err(|e| e.to_string())
}

/// «Mostrar en carpeta»: Finder con el archivo marcado.
pub fn reveal(p: &Path) -> Result<(), String> {
    std::process::Command::new("open").arg("-R").arg(p).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Clic en el ícono del Dock con la ventana oculta (cerrar la oculta: las tareas siguen).
pub fn reopened(event: &tauri::RunEvent) -> bool {
    matches!(event, tauri::RunEvent::Reopen { .. })
}
