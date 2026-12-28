//! Lo que el núcleo le pide al sistema operativo. Cada plataforma tiene su archivo y solo se compila el
//! de la plataforma donde se construye: la interfaz, el núcleo y `engine/` son comunes, y una función
//! nueva llega sola a las dos apps (docs/PLAN-MACOS.md, «Estructura»).
//!
//! Interfaz común (cada archivo la implementa): `prepare`/`prepare_std` antes de lanzar un proceso, `Tree`
//! (el árbol de un proceso que se apaga por su cuenta), `tie`/`tie_std` (que muera con Pilas),
//! `shutdown_children`, `prepare_env` (al arrancar), `reveal` («mostrar en carpeta»), `reopened` e `idle` (cuánto hace que nadie usa la computadora).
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

/// ¿Contesta el marco de un prototipo de la vista previa? (`vista::pulse`)
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Pulse {
    Alive,
    /// Hay un marco que no contesta.
    Silent,
    /// Aquí no se puede saber.
    Unknown,
}

/// ¿La ventana atiende al ratón? (`vista::mouse`)
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Mouse {
    Ok,
    /// Un marco se quedó con el último evento: ningún clic llega a la ventana.
    Blocked,
    /// Aquí no se puede saber.
    Unknown,
}

#[cfg(target_os = "macos")]
#[path = "ventana_macos.rs"]
pub mod ventana;

/// Fuera de macOS el sistema no le cambia el tamaño a la ventana al volver del reposo.
#[cfg(not(target_os = "macos"))]
pub mod ventana {
    pub fn guard<R: tauri::Runtime>(_window: &tauri::WebviewWindow<R>) {}
    pub fn moved() {}
}

#[cfg(target_os = "macos")]
#[path = "vista_macos.rs"]
pub mod vista;

/// Fuera de macOS no hace falta: el webview ya corre cada sitio en su proceso y termina solo los que se quitan.
#[cfg(not(target_os = "macos"))]
pub mod vista {
    use tauri::{AppHandle, Manager, Runtime, WebviewWindow, WebviewWindowBuilder};

    pub fn isolate<'a, R: Runtime, M: Manager<R>>(b: WebviewWindowBuilder<'a, R, M>) -> WebviewWindowBuilder<'a, R, M> {
        b
    }

    /// En Windows, crear una ventana desde el hilo principal lo bloquea: aquí se crea donde se pida.
    pub async fn on_main<R: Runtime, T: Send + 'static>(app: &AppHandle<R>, f: impl FnOnce(&AppHandle<R>) -> T + Send + 'static) -> Result<T, String> {
        Ok(f(app))
    }

    pub fn pulse<R: Runtime>(_window: &WebviewWindow<R>, _key: &str, _prefix: &str) -> super::Pulse {
        super::Pulse::Unknown
    }

    pub fn end<R: Runtime>(_app: &AppHandle<R>, _key: &str, _stuck: bool) -> bool {
        false
    }

    pub fn mouse<R: Runtime>(_window: &WebviewWindow<R>) -> super::Mouse {
        super::Mouse::Unknown
    }

    pub fn rescue<R: Runtime>(_window: &WebviewWindow<R>) -> bool {
        false
    }

    pub fn end_window(_label: Option<&str>) {}
}

/// Lo de la ventana guardado con un identificador anterior de la app: solo Windows lo guarda por
/// identificador en `%LOCALAPPDATA%` (windows.rs › adopt_webview_data).
#[cfg(not(windows))]
pub fn adopt_webview_data(_identifier: &str) {}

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

/// Los permisos de macOS que necesita el control del escritorio (Ajustes › Control del escritorio). Se leen
/// sin mostrar diálogos. En Windows no aplican (`applies: false`, los dos en `true`) y nada cambia ahí.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPermissions {
    pub applies: bool,
    pub accessibility: bool,
    pub screen_recording: bool,
    /// A qué app se los da macOS («Pilas», o la terminal desde la que se abrió en desarrollo), si se sabe.
    pub grantee: Option<String>,
    pub dev_build: bool,
}

#[tauri::command]
pub fn desktop_permissions() -> DesktopPermissions {
    let grants = desktop_grants();
    DesktopPermissions {
        applies: grants.is_some(),
        accessibility: grants.is_none_or(|g| g.0),
        screen_recording: grants.is_none_or(|g| g.1),
        grantee: grants.and_then(|_| desktop_grantee()),
        dev_build: cfg!(debug_assertions),
    }
}

/// El panel exacto de Ajustes del Sistema para cada permiso (los mismos que usa cua-driver).
pub fn settings_pane_url(which: &str) -> Option<&'static str> {
    match which {
        "accessibility" => Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"),
        "screenRecording" => Some("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"),
        _ => None,
    }
}

/// Abre ese panel con el opener de Tauri. Solo en macOS.
#[tauri::command]
pub fn desktop_open_settings(app: tauri::AppHandle, which: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    if desktop_grants().is_none() {
        return Err("Esto solo aplica en macOS.".into());
    }
    let url = settings_pane_url(&which).ok_or_else(|| format!("no conozco el permiso «{which}»"))?;
    app.opener().open_url(url, None::<&str>).map_err(|e| format!("no pude abrir Ajustes del Sistema: {e}"))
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

    /// Leerlos no muestra diálogos (AXIsProcessTrusted sin opciones y CGPreflightScreenCaptureAccess).
    #[test]
    fn permisos_del_escritorio_solo_en_macos() {
        let p = super::desktop_permissions();
        assert_eq!(p.applies, cfg!(target_os = "macos"));
        if !p.applies {
            assert!(p.accessibility && p.screen_recording && p.grantee.is_none(), "fuera de macOS no hay nada que dar");
        }
        let json = serde_json::to_value(&p).unwrap();
        eprintln!("desktop_permissions = {json}");
        for k in ["applies", "accessibility", "screenRecording", "grantee", "devBuild"] {
            assert!(json.get(k).is_some(), "falta {k} en {json}");
        }
    }

    #[test]
    fn paneles_de_ajustes_del_sistema() {
        assert_eq!(super::settings_pane_url("accessibility"), Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"));
        assert_eq!(super::settings_pane_url("screenRecording"), Some("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"));
        assert_eq!(super::settings_pane_url("camara"), None);
    }
}
