//! Lo que el núcleo le pide al sistema operativo. Cada plataforma tiene su archivo y solo se compila el
//! de la plataforma donde se construye: la interfaz, el núcleo y `engine/` son comunes, y una función
//! nueva llega sola a las dos apps (docs/PLAN-MACOS.md, «Estructura»).
//!
//! Interfaz común (cada archivo la implementa): `prepare`/`prepare_std` antes de lanzar un proceso, `Tree`
//! (el árbol de un proceso que se apaga por su cuenta), `tie`/`tie_std` (que muera con Pilas),
//! `shutdown_children`, `prepare_env` (al arrancar), `reveal` («mostrar en carpeta») y `reopened`.
//! Motor local (local.rs): `CURL`, `ENGINE_EXE`, `ENGINE_READY`, `engine_scan` (Defender en Windows; en
//! macOS basta la huella), `engine_extract` y `engine_trust` (en macOS, quitar la cuarentena de lo verificado).
//! La tabla de builds (URL y SHA-256 por plataforma) sigue en local.rs, junta para auditarla.
//! Solo macOS: `tray_template` (ícono de la barra de menús) y `on_file_drop` (soltar de Finder); en Windows
//! eso sigue en tray.rs y folders.rs.
//!
//! Lo que todavía sigue regado en `#[cfg(windows)]` (avisos, GPU, bandeja…) se irá moviendo
//! aquí sin cambiar su comportamiento.

#[cfg(unix)]
mod unix;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use self::windows::*;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
pub use self::macos::*;

#[cfg(not(any(windows, target_os = "macos")))]
mod otra;
#[cfg(not(any(windows, target_os = "macos")))]
pub use self::otra::*;

/// Para qué sistema se compiló esta app.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub name: &'static str,
    pub arch: &'static str,
}

#[tauri::command]
pub fn platform_info() -> PlatformInfo {
    PlatformInfo { name: NAME, arch: std::env::consts::ARCH }
}

#[cfg(test)]
mod tests {
    #[test]
    fn cada_app_sabe_para_que_sistema_es() {
        let info = super::platform_info();
        let esperado = if cfg!(windows) { "Windows" } else if cfg!(target_os = "macos") { "macOS" } else { "otra" };
        assert_eq!(info.name, esperado);
        assert!(!info.arch.is_empty());
    }
}
