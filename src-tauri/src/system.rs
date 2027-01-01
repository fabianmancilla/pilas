//! Pilas en Windows (F3.5, F3.6): arrancar con Windows (oculta, en la bandeja, para que las rutinas
//! corran a su hora) y el atajo global de la captura rápida, que funciona aunque la ventana esté
//! oculta. Las dos cosas se ajustan en Ajustes › Pilas.
//!
//! - Arrancar con Windows usa `HKCU\…\CurrentVersion\Run` (tauri-plugin-autostart) con el argumento
//!   `--bandeja`. La instancia de prueba usa otro nombre en el registro: nunca toca el de tu Pilas.
//! - El atajo (Ctrl+Alt+Espacio por defecto; vacío = sin atajo) muestra la ventana y abre la captura
//!   rápida (evento `quickCapture`). Si otra app ya lo usa, Windows no lo deja registrar: Ajustes lo dice.
//!
//! En macOS, lo mismo con un LaunchAgent (`~/Library/LaunchAgents/<autostart_name>.plist`, que launchd
//! abre al iniciar sesión con `--bandeja`) y el atajo ⌘⇧Espacio por defecto: ⌃⌥Espacio ya es de macOS
//! (cambiar de fuente de entrada).

use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{plugin::TauriPlugin, window::Color, AppHandle, Manager, Runtime, State, Theme};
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
#[cfg(not(target_os = "macos"))]
pub const DEFAULT_SHORTCUT: &str = "Ctrl+Alt+Space";
/// macOS: ⌘⇧Espacio. ⌃⌥Espacio es «siguiente fuente de entrada» y ⌘⌥Espacio, la búsqueda de Finder.
#[cfg(target_os = "macos")]
pub const DEFAULT_SHORTCUT: &str = "Super+Shift+Space";

const MAC: bool = cfg!(target_os = "macos");

/// El tema que elegiste (`day`, `night` o `system`): lo guarda la ventana (src/ui/look.ts).
const THEME_KEY: &str = "look:theme";
/// El color de en medio del escritorio de cada tema (src/ui/tokens.css › `--desk`).
const DAY: Color = Color(0xd8, 0xdb, 0xee, 255);
const NIGHT: Color = Color(0x29, 0x2a, 0x43, 255);

/// Por qué el atajo guardado no está activo (otra app lo usa, no se entiende…).
static SHORTCUT_ERROR: Mutex<Option<String>> = Mutex::new(None);

/// Nombre en `HKCU\…\Run`: la instancia de prueba nunca toca el de tu Pilas.
#[cfg(not(target_os = "macos"))]
pub fn autostart_name(test: bool) -> &'static str {
    if test {
        "Pilas (prueba)"
    } else {
        "Pilas"
    }
}

/// macOS: la etiqueta del LaunchAgent y el nombre de su archivo en `~/Library/LaunchAgents`. Para launchd,
/// un nombre DNS inverso como el identificador de la app (tauri.conf.json).
#[cfg(target_os = "macos")]
pub fn autostart_name(test: bool) -> &'static str {
    if test {
        "com.efeemece.pilas.prueba"
    } else {
        "com.efeemece.pilas"
    }
}

pub fn autostart_plugin<R: Runtime>(test: bool) -> TauriPlugin<R> {
    let builder = tauri_plugin_autostart::Builder::new().app_name(autostart_name(test)).arg(TRAY_ARG);
    // macOS: LaunchAgent (el de siempre del plugin; con AppleScript pediría permiso sobre System Events).
    #[cfg(target_os = "macos")]
    let builder = builder.macos_launcher(tauri_plugin_autostart::MacosLauncher::LaunchAgent);
    builder.build()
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
    // También si arranca oculta: al abrirla después, a veces asomaba el blanco.
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_background_color(Some(desk(app, db)));
    }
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

/// De qué color es una ventana mientras su página pinta el primer cuadro: el de tu tema. Sin él es blanca (con el sistema en
/// claro) y Pilas abría con un destello.
pub fn desk<R: Runtime>(app: &AppHandle<R>, db: &Db) -> Color {
    let theme = db.setting_get(THEME_KEY).ok().flatten();
    desk_of(theme.as_deref(), || app.get_webview_window("main").and_then(|w| w.theme().ok()))
}

/// Mientras no elijas otra cosa, de noche.
fn desk_of(theme: Option<&str>, system: impl FnOnce() -> Option<Theme>) -> Color {
    let day = match theme {
        Some("day") => true,
        Some("system") => system() == Some(Theme::Light),
        _ => false,
    };
    if day { DAY } else { NIGHT }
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
            // macOS: como se llaman sus teclas.
            "cmd" | "command" | "comando" | "⌘" if MAC => "Super".to_string(),
            "opción" | "opcion" | "option" | "⌥" if MAC => "Alt".to_string(),
            "⌃" if MAC => "Ctrl".to_string(),
            "⇧" if MAC => "Shift".to_string(),
            other => other.to_string(),
        })
        .collect();
    let has_modifier = norm.iter().any(|p| matches!(p.as_str(), "Ctrl" | "Alt" | "Shift" | "Super"));
    if !has_modifier {
        return Err(if MAC {
            "el atajo necesita ⌘, ⌥, ⌃ o Mayús (si no, quitaría esa tecla a las demás apps)".into()
        } else {
            "el atajo necesita Ctrl, Alt, Mayús o Win (si no, quitaría esa tecla a las demás apps)".into()
        });
    }
    norm.join("+").parse::<Shortcut>().map(Some).map_err(|e| format!("no entiendo el atajo «{t}»: {e}"))
}

/// Quita el atajo anterior y registra este (vacío = ninguno). El error queda para Ajustes.
pub fn apply_shortcut<R: Runtime>(app: &AppHandle<R>, text: &str) -> Result<(), String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let result = match parse_shortcut(text) {
        Ok(None) => Ok(()),
        Ok(Some(sc)) => gs.register(sc).map_err(|e| format!("{} no dejó usar {text}: {e} (¿otra app ya lo usa?)", crate::platform::NAME)),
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
    if enabled { al.enable() } else { al.disable() }.map_err(|e| format!("no pude cambiar el arranque con {}: {e}", crate::platform::NAME))?;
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
        assert!(parse_shortcut("K").unwrap_err().contains("el atajo necesita"));
        assert!(parse_shortcut("Ctrl+Patata").is_err());
        // Lo que se guarda se vuelve a entender igual.
        let sc = parse_shortcut("ctrl+alt+space").unwrap().unwrap();
        assert_eq!(parse_shortcut(&sc.into_string()).unwrap(), Some(sc));
        assert_ne!(autostart_name(true), autostart_name(false));
    }

    /// Antes del primer cuadro se ve el escritorio de tu tema, con los colores de la página.
    #[test]
    fn el_color_de_la_ventana_es_el_de_tu_tema() {
        let of = |theme, system| desk_of(theme, || system);
        assert_eq!(of(None, Some(Theme::Light)), NIGHT);
        assert_eq!(of(Some("night"), Some(Theme::Light)), NIGHT);
        assert_eq!(of(Some("day"), Some(Theme::Dark)), DAY);
        assert_eq!(of(Some("system"), Some(Theme::Light)), DAY);
        assert_eq!(of(Some("system"), Some(Theme::Dark)), NIGHT);
        let css = include_str!("../../src/ui/tokens.css");
        let desks: Vec<&str> = css.lines().map(str::trim).filter(|l| l.starts_with("--desk:")).collect();
        for (line, Color(r, g, b, _)) in desks.iter().zip([DAY, NIGHT]) {
            assert!(line.contains(&format!("#{r:02x}{g:02x}{b:02x}")), "{line}");
        }
        assert_eq!(desks.len(), 2);
    }

    /// Windows conserva su atajo y su nombre en el registro.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn atajo_y_arranque_de_windows() {
        assert_eq!(DEFAULT_SHORTCUT, "Ctrl+Alt+Space");
        assert_eq!((autostart_name(false), autostart_name(true)), ("Pilas", "Pilas (prueba)"));
        assert!(parse_shortcut("K").unwrap_err().contains("Ctrl, Alt, Mayús o Win"));
        assert!(parse_shortcut("cmd+K").is_err());
    }

    /// macOS: ⌘⇧Espacio por defecto y las teclas con su nombre de Mac.
    #[cfg(target_os = "macos")]
    #[test]
    fn atajos_en_mac() {
        let default = parse_shortcut(DEFAULT_SHORTCUT).unwrap();
        assert_eq!(parse_shortcut("cmd + mayús + espacio").unwrap(), default);
        assert_eq!(parse_shortcut("⌘+⇧+Space").unwrap(), default);
        assert_eq!(parse_shortcut("Opción+Comando+K").unwrap(), parse_shortcut("Alt+Super+K").unwrap());
        assert_eq!(parse_shortcut("⌃+⌥+K").unwrap(), parse_shortcut("Ctrl+Alt+K").unwrap());
        assert!(parse_shortcut("K").unwrap_err().contains("⌘"));
        // Lo que guarda Rust (y Ajustes muestra) se vuelve a entender igual.
        let sc = default.unwrap();
        assert_eq!(parse_shortcut(&sc.into_string()).unwrap(), Some(sc));
        // Etiquetas de launchd: sin espacios ni paréntesis.
        for name in [autostart_name(false), autostart_name(true)] {
            assert!(name.starts_with("com.efeemece.pilas") && !name.contains([' ', '(', ')']));
        }
    }

    /// macOS: lo que escribe el plugin de autostart al activarlo (un LaunchAgent que abre Pilas con
    /// `--bandeja`), con el mismo `auto-launch` y las mismas opciones que `autostart_plugin`. Corre en un
    /// proceso aparte con HOME en una carpeta temporal: nunca toca `~/Library/LaunchAgents`.
    #[cfg(target_os = "macos")]
    #[test]
    fn arranque_con_macos_escribe_un_launch_agent() {
        const CHILD: &str = "PILAS_PRUEBA_LAUNCH_AGENT";
        let Some(home) = std::env::var_os(CHILD) else {
            let home = std::env::temp_dir().join(format!("pilas-launchagent-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&home);
            // Como en una cuenta real, `~/Library` ya existe (auto-launch solo crea LaunchAgents).
            std::fs::create_dir_all(home.join("Library")).unwrap();
            let out = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "system::tests::arranque_con_macos_escribe_un_launch_agent", "--nocapture"])
                .env(CHILD, &home)
                .env("HOME", &home)
                .output()
                .unwrap();
            let _ = std::fs::remove_dir_all(&home);
            let text = String::from_utf8_lossy(&out.stdout);
            assert!(out.status.success(), "{text}{}", String::from_utf8_lossy(&out.stderr));
            assert!(text.contains("1 passed"), "{text}");
            return;
        };
        // Solo en el proceso hijo (HOME temporal).
        assert_eq!(std::env::var_os("HOME").as_deref(), Some(home.as_os_str()));
        let exe = std::env::current_exe().unwrap().canonicalize().unwrap().display().to_string();
        let al = auto_launch::AutoLaunchBuilder::new()
            .set_app_name(autostart_name(false))
            .set_app_path(&exe)
            .set_args(&[TRAY_ARG])
            .set_macos_launch_mode(auto_launch::MacOSLaunchMode::LaunchAgent)
            .build()
            .unwrap();
        assert!(!al.is_enabled().unwrap());
        al.enable().unwrap();
        assert!(al.is_enabled().unwrap());
        let plist = std::path::Path::new(&home).join("Library/LaunchAgents").join(format!("{}.plist", autostart_name(false)));
        let text = std::fs::read_to_string(&plist).unwrap();
        assert!(text.contains("<key>Label</key>\n  <string>com.efeemece.pilas</string>"), "{text}");
        assert!(text.contains(&format!("<array><string>{exe}</string><string>--bandeja</string></array>")), "{text}");
        assert!(text.contains("<key>RunAtLoad</key>\n  <true/>"), "{text}");
        // `plutil` (de macOS) lo acepta como plist válida.
        assert!(std::process::Command::new("plutil").arg("-lint").arg(&plist).status().unwrap().success());
        al.disable().unwrap();
        assert!(!al.is_enabled().unwrap() && !plist.exists());
    }
}
