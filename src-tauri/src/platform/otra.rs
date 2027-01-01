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

/// Sin cuadro del sistema: el motivo sale por la terminal (lib.rs).
pub fn alert(_title: &str, _text: &str) {}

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

/// Control del escritorio: sin permisos de macOS que dar (el escritorio está apagado aquí).
pub fn desktop_grants() -> Option<(bool, bool)> {
    None
}

pub fn desktop_grantee() -> Option<String> {
    None
}

/// Memoria de la GPU: sin medir aquí (como antes en todo lo que no era Windows).
pub mod mem {
    use crate::gpumem::Gpu;

    pub fn children(_pid: u32) -> Vec<u32> {
        vec![]
    }

    pub fn usage_mb(_pids: &[u32]) -> Option<(u64, u64)> {
        None
    }

    pub fn main_gpu() -> Option<Gpu> {
        None
    }

    pub fn gpu_usage_mb(_gpu: &Gpu) -> Option<(u64, u64)> {
        None
    }

    pub fn dedicated_total_mb() -> Option<u64> {
        None
    }
}

/// Cuánto hace que nadie usa la computadora: aquí no se sabe.
pub fn idle() -> Option<std::time::Duration> {
    None
}

/// Splash solo corre en Mac.
pub fn splash_ok() -> bool {
    false
}
