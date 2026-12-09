//! Pilas en Windows (F3.5, F3.6): arrancar con Windows (oculta, en la bandeja, para que las rutinas
//! corran a su hora) y el atajo global de la captura rápida, que funciona aunque la ventana esté
//! oculta. Las dos cosas se ajustan en Ajustes › Pilas.
//!
//! - Arrancar con Windows usa `HKCU\…\CurrentVersion\Run` (tauri-plugin-autostart) con el argumento
//!   `--bandeja`. La instancia de prueba usa otro nombre en el registro: nunca toca el de tu Pilas.
//! - El atajo (Ctrl+Alt+Espacio por defecto; vacío = sin atajo) muestra la ventana y abre la captura
//!   rápida (evento `quickCapture`). Si otra app ya lo usa, Windows no lo deja registrar: Ajustes lo dice.

use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{plugin::TauriPlugin, AppHandle, Manager, Runtime, State};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::{
    db::Db,
    pool::{AppEvent, Pool},
    tray,
};

/// Arrancó con Windows: la ventana queda oculta (Pilas en la bandeja).
pub const TRAY_ARG: &str = "--bandeja";
/// Ajuste con el atajo de la captura rápida (`""` = sin atajo).
pub const SHORTCUT_KEY: &str = "shortcut.capture";
pub const DEFAULT_SHORTCUT: &str = "Ctrl+Alt+Space";

/// Por qué el atajo guardado no está activo (otra app lo usa, no se entiende…).
static SHORTCUT_ERROR: Mutex<Option<String>> = Mutex::new(None);

/// Nombre en `HKCU\…\Run`: la instancia de prueba nunca toca el de tu Pilas.
pub fn autostart_name(test: bool) -> &'static str {
    if test {
        "Pilas (prueba)"
    } else {
        "Pilas"
    }
}

pub fn autostart_plugin<R: Runtime>(test: bool) -> TauriPlugin<R> {
    tauri_plugin_autostart::Builder::new().app_name(autostart_name(test)).arg(TRAY_ARG).build()
}

pub fn shortcut_plugin<R: Runtime>() -> TauriPlugin<R> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                quick_capture(app);
            }
        })
        .build()
}

/// `pilas --bandeja` (arranque con Windows): no mostrar la ventana.
pub fn started_in_tray() -> bool {
    std::env::args().any(|a| a == TRAY_ARG)
}

/// Al arrancar: muestra la ventana (salvo con `--bandeja`) y registra el atajo guardado.
pub fn start<R: Runtime>(app: &AppHandle<R>, db: &Db) {
    if started_in_tray() {
        // Nadie la está viendo: al abrirla, «Mientras no estabas» cuenta lo que hicieron las rutinas.
        crate::presence::went_away(app);
    } else {
        tray::show_main(app);
    }
    let accel = saved_shortcut(db);
    if let Err(e) = apply_shortcut(app, &accel) {
        eprintln!("[pilas] atajo global: {e}");
    }
}

/// Atajo → ventana al frente con la captura rápida abierta.
fn quick_capture<R: Runtime>(app: &AppHandle<R>) {
    tray::open_by_user(app);
    if let Some(pool) = app.try_state::<Arc<Pool>>() {
        pool.announce(AppEvent::QuickCapture);
    }
}

fn saved_shortcut(db: &Db) -> String {
    db.setting_get(SHORTCUT_KEY).ok().flatten().unwrap_or_else(|| DEFAULT_SHORTCUT.to_string())
}

/// Lo que se escribe («ctrl + alt + espacio», «Ctrl+Shift+K») → el atajo como lo entiende Windows.
pub fn parse_shortcut(text: &str) -> Result<Option<Shortcut>, String> {
    let t = text.trim();
    if t.is_empty() {
        return Ok(None);
    }
    let norm: Vec<String> = t
        .split('+')
        .map(|p| match p.trim().to_lowercase().as_str() {
            "espacio" => "Space".to_string(),
            "mayús" | "mayus" | "shift" => "Shift".to_string(),
            "ctrl" | "control" => "Ctrl".to_string(),
            "alt" => "Alt".to_string(),
            "win" | "windows" | "super" => "Super".to_string(),
            other => other.to_string(),
        })
        .collect();
    let has_modifier = norm.iter().any(|p| matches!(p.as_str(), "Ctrl" | "Alt" | "Shift" | "Super"));
    if !has_modifier {
        return Err("el atajo necesita Ctrl, Alt, Mayús o Win (si no, quitaría esa tecla a las demás apps)".into());
    }
    norm.join("+").parse::<Shortcut>().map(Some).map_err(|e| format!("no entiendo el atajo «{t}»: {e}"))
}

/// Quita el atajo anterior y registra este (vacío = ninguno). El error queda para Ajustes.
pub fn apply_shortcut<R: Runtime>(app: &AppHandle<R>, text: &str) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let result = match parse_shortcut(text) {
        Ok(None) => Ok(()),
        Ok(Some(sc)) => gs.register(sc).map_err(|e| format!("Windows no dejó usar {text}: {e} (¿otra app ya lo usa?)")),
        Err(e) => Err(e),
    };
    *SHORTCUT_ERROR.lock().unwrap() = result.as_ref().err().cloned();
    result
}

// ─────────────────────────── Comandos ───────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemSettings {
    /// Arranca con Windows (oculta, en la bandeja).
    pub autostart: bool,
    /// Pilas de desarrollo (`target/debug`): su ventana necesita Vite; las rutinas corren igual.
    pub dev_build: bool,
    /// El atajo guardado (`""` = sin atajo).
    pub shortcut: String,
    pub shortcut_default: String,
    /// Por qué no está activo.
    pub shortcut_error: Option<String>,
}

fn settings<R: Runtime>(app: &AppHandle<R>, db: &Db) -> SystemSettings {
    SystemSettings {
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
        dev_build: cfg!(debug_assertions),
        shortcut: saved_shortcut(db),
        shortcut_default: DEFAULT_SHORTCUT.into(),
        shortcut_error: SHORTCUT_ERROR.lock().unwrap().clone(),
    }
}

#[tauri::command]
pub fn system_settings(app: AppHandle, db: State<'_, Arc<Db>>) -> SystemSettings {
    settings(&app, &db)
}

#[tauri::command]
pub fn autostart_set(app: AppHandle, db: State<'_, Arc<Db>>, enabled: bool) -> Result<SystemSettings, String> {
    let al = app.autolaunch();
    if enabled { al.enable() } else { al.disable() }.map_err(|e| format!("no pude cambiar el arranque con Windows: {e}"))?;
    if !enabled {
        forget_startup_approval(autostart_name(tray::is_test_instance()));
    }
    Ok(settings(&app, &db))
}

/// Al activar, auto-launch también escribe `…\Explorer\StartupApproved\Run\<nombre>` (lo que marca el
/// Administrador de tareas), y al desactivar solo borra la entrada de `Run`. Sin ella, la otra no hace
/// nada, pero se quedaba en el registro.
fn forget_startup_approval(name: &str) {
    #[cfg(windows)]
    {
        use winreg::{enums::{HKEY_CURRENT_USER, KEY_SET_VALUE}, RegKey};
        const KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
        if let Ok(key) = RegKey::predef(HKEY_CURRENT_USER).open_subkey_with_flags(KEY, KEY_SET_VALUE) {
            let _ = key.delete_value(name);
        }
    }
    #[cfg(not(windows))]
    let _ = name;
}

/// Guarda y aplica el atajo. Si Windows no lo deja usar, queda guardado con su error (y el anterior
/// ya no está): así Ajustes muestra qué pasó y puedes elegir otro.
#[tauri::command]
pub fn shortcut_set(app: AppHandle, db: State<'_, Arc<Db>>, text: String) -> Result<SystemSettings, String> {
    let text = match parse_shortcut(&text)? {
        Some(sc) => sc.into_string(),
        None => String::new(),
    };
    db.setting_set(SHORTCUT_KEY, &text)?;
    let _ = apply_shortcut(&app, &text);
    Ok(settings(&app, &db))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atajos() {
        assert!(parse_shortcut(DEFAULT_SHORTCUT).unwrap().is_some());
        assert_eq!(parse_shortcut("ctrl + alt + espacio").unwrap(), parse_shortcut("Ctrl+Alt+Space").unwrap());
        assert_eq!(parse_shortcut("Mayús+Win+K").unwrap(), parse_shortcut("Shift+Super+K").unwrap());
        assert_eq!(parse_shortcut("  ").unwrap(), None);
        assert!(parse_shortcut("K").unwrap_err().contains("necesita Ctrl"));
        assert!(parse_shortcut("Ctrl+Patata").is_err());
        // Lo que se guarda se vuelve a entender igual.
        let sc = parse_shortcut("ctrl+alt+space").unwrap().unwrap();
        assert_eq!(parse_shortcut(&sc.into_string()).unwrap(), Some(sc));
        assert_ne!(autostart_name(true), autostart_name(false));
    }
}
