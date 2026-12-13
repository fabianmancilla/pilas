//! Cualquier otro sistema (Linux): compila, pero Pilas no está probada ahí.

use std::path::Path;

pub use super::unix::*;

pub const NAME: &str = "otra";

pub fn with_plugins<R: tauri::Runtime>(b: tauri::Builder<R>) -> tauri::Builder<R> {
    b
}

/// Sin avisos del sistema por ahora (se ven en Inicio).
pub fn notify<R: tauri::Runtime>(_app: &tauri::AppHandle<R>, _title: &str, _body: &str) -> Result<(), String> {
    Ok(())
}

/// «Mostrar en carpeta»: abre la carpeta (sin marcar el archivo).
pub fn reveal(p: &Path) -> Result<(), String> {
    let dir = if p.is_dir() { p } else { p.parent().unwrap_or(p) };
    std::process::Command::new("xdg-open").arg(dir).spawn().map(|_| ()).map_err(|e| e.to_string())
}

pub fn reopened(_event: &tauri::RunEvent) -> bool {
    false
}

/// No hay motor para este sistema (`ENGINE` vacío): nunca se llega a descargar.
pub const ENGINE_READY: &str = "Motor listo.";

pub fn engine_trust(_dir: &Path, _exe: &Path) {}
