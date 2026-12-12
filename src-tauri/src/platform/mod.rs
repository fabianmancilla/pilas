//! Lo que el núcleo le pide al sistema operativo. Cada plataforma tiene su archivo y solo se compila el
//! de la plataforma donde se construye: la interfaz, el núcleo y `engine/` son comunes, y una función
//! nueva llega sola a las dos apps (docs/PLAN-MACOS.md, «Estructura»).
//!
//! Lo que hoy sigue regado en `#[cfg(windows)]` (procesos, avisos, GPU, motor local, PATH, bandeja…) se
//! irá moviendo aquí sin cambiar su comportamiento.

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
