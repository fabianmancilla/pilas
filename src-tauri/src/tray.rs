//! Bandeja de Windows (F1.11). Cerrar la ventana la oculta: las tareas siguen y Pilas queda junto al
//! reloj con *Abrir Pilas* / *Salir*. Una sola instancia: abrir Pilas otra vez muestra la ventana que ya
//! está; `pilas --salir` pide salir a la que está corriendo (lo mismo que *Salir* en la bandeja).

use std::{
    hash::{Hash, Hasher},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Context, Manager, Runtime,
};

use crate::{
    db::Db,
    model::RunState,
    pool::{AppEvent, Pool},
    work::Subscribers,
};

const TRAY_ID: &str = "pilas";
pub const QUIT_ARG: &str = "--salir";

/// Verdadero solo cuando salimos de verdad: entonces cerrar la ventana ya no la oculta.
static QUITTING: AtomicBool = AtomicBool::new(false);
/// Instancia de prueba (`PILAS_DB`): se marca en el título, la bandeja y la barra superior.
static TEST_INSTANCE: AtomicBool = AtomicBool::new(false);

pub fn is_test_instance() -> bool {
    TEST_INSTANCE.load(Ordering::SeqCst)
}
/// Ya hay una actualización del tooltip pendiente en el hilo principal (se juntan las ráfagas).
static TOOLTIP_PENDING: AtomicBool = AtomicBool::new(false);

pub fn quitting() -> bool {
    QUITTING.load(Ordering::SeqCst)
}

/// Instancias de prueba (`PILAS_DB`): identificador propio, para que su «una sola instancia» no
/// choque con la Pilas real (ni con otra prueba que use otra base), y se ven distintas: una ventana
/// de prueba idéntica a la real se confunde con ella.
pub fn mark_test_instance<R: Runtime>(ctx: &mut Context<R>) {
    let Some(db) = std::env::var_os("PILAS_DB") else { return };
    TEST_INSTANCE.store(true, Ordering::SeqCst);
    let mut h = std::collections::hash_map::DefaultHasher::new();
    db.to_string_lossy().to_lowercase().hash(&mut h);
    let id = format!("{}.prueba{:08x}", ctx.config().identifier, h.finish() as u32);
    let config = ctx.config_mut();
    config.identifier = id;
    for w in config.app.windows.iter_mut() {
        w.title = "Pilas · PRUEBA (datos aparte)".into();
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    /// Instancia de prueba: la barra superior lo dice.
    pub test: bool,
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo { test: is_test_instance() }
}

/// Muestra la ventana (aunque esté oculta o minimizada) y le da el foco.
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Abrir Pilas a mano (bandeja u otro `pilas`): si hubo avisos de Windows sin ver, a Inicio.
pub fn open_by_user<R: Runtime>(app: &AppHandle<R>) {
    show_main(app);
    if let Some(n) = app.try_state::<std::sync::Arc<crate::inbox::Notifier>>() {
        n.window_shown();
    }
    // Con el foco bloqueado por Windows no llega `Focused(true)`: abrirla ya es volver.
    crate::presence::came_back(app);
}

/// Ejecuciones que se interrumpirían al salir (trabajando, en cola, esperando o que te necesitan).
fn active_runs<R: Runtime>(app: &AppHandle<R>) -> usize {
    let states: Vec<RunState> = RunState::ALL.into_iter().filter(|s| s.is_active()).collect();
    app.try_state::<Arc<Db>>()
        .and_then(|db| db.runs_in_states(&states).ok())
        .map(|runs| runs.len())
        .unwrap_or(0)
}

/// *Salir* (bandeja, `--salir`, Ajustes). Si algo está trabajando, primero lo pregunta en la ventana.
pub fn request_quit<R: Runtime>(app: &AppHandle<R>) {
    let active = active_runs(app);
    let window_listening = app.try_state::<Subscribers>().is_some_and(|s| s.has_window());
    if active > 0 && window_listening {
        show_main(app);
        if let Some(subs) = app.try_state::<Subscribers>() {
            subs.send(AppEvent::QuitRequested { active });
        }
    } else {
        quit_now(app);
    }
}

/// Sale ya: apaga los procesos Pi (el Job Object de cada uno se lleva su árbol) y cierra.
/// Lo que estaba trabajando queda «detenido» con un aviso para continuarlo la próxima vez.
pub fn quit_now<R: Runtime>(app: &AppHandle<R>) {
    QUITTING.store(true, Ordering::SeqCst);
    if let Some(pool) = app.try_state::<Arc<Pool>>() {
        pool.shutdown();
    }
    app.exit(0);
}

/// La opción de pausar las rutinas (su texto cambia con el estado).
struct PauseItem<R: Runtime>(MenuItem<R>);

fn pause_label(paused: bool) -> &'static str {
    if paused {
        "Reanudar rutinas"
    } else {
        "Pausar rutinas"
    }
}

/// Pausa global de rutinas (bandeja o Rutinas): el texto del menú y la vista Rutinas se enteran.
pub fn routines_paused_changed<R: Runtime>(app: &AppHandle<R>, paused: bool) {
    if let Some(item) = app.try_state::<PauseItem<R>>() {
        let _ = item.0.set_text(pause_label(paused));
    }
    if let Some(pool) = app.try_state::<Arc<Pool>>() {
        pool.announce(AppEvent::RoutinesChanged { paused });
    }
}

fn toggle_routines<R: Runtime>(app: &AppHandle<R>) {
    let Some(sched) = app.try_state::<Arc<crate::scheduler::Scheduler>>() else { return };
    let paused = !sched.paused();
    if let Err(e) = sched.set_paused(paused) {
        eprintln!("[rutinas] pausa: {e}");
        return;
    }
    routines_paused_changed(app, paused);
}

pub fn create<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "abrir", "Abrir Pilas", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let paused = app.try_state::<Arc<Db>>().and_then(|db| db.setting_get(crate::scheduler::PAUSED_KEY).ok().flatten()).as_deref() == Some("1");
    let pause = MenuItem::with_id(app, "rutinas", pause_label(paused), true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "salir", "Salir", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &sep, &pause, &sep2, &quit])?;
    app.manage(PauseItem(pause));
    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(if is_test_instance() { "Pilas (prueba)" } else { "Pilas" })
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, e| match e.id().as_ref() {
            "abrir" => open_by_user(app),
            "rutinas" => toggle_routines(app),
            "salir" => request_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, e| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                open_by_user(tray.app_handle());
            }
        });
    // macOS: ícono *template* (platform/macos.rs), que el sistema pinta según la barra clara u oscura.
    #[cfg(target_os = "macos")]
    {
        tray = tray.icon_templated(crate::platform::tray_template());
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(icon) = tray_icon().or_else(|| app.default_window_icon().cloned()) {
        tray = tray.icon(icon);
    }
    tray.build(app)?;
    schedule_tooltip(app);
    Ok(())
}

/// Ícono de la bandeja al tamaño de ícono chico del sistema (16 px al 100 %, 24 px al 150 %…), tomado del
/// `icon.ico` del ejecutable, que trae un dibujo propio para 16, 24, 32 y 48 px. El de la ventana es el grande
/// (32 px escalado) y Windows lo achicaba en la bandeja: se veía borroso.
#[cfg(windows)]
fn tray_icon() -> Option<tauri::image::Image<'static>> {
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSMICON};
    let size = match unsafe { GetSystemMetrics(SM_CXSMICON) } {
        n if n > 0 => n as u32,
        _ => 16,
    };
    tauri::image::Image::from_app_icon_resource(size).ok()
}

#[cfg(not(any(windows, target_os = "macos")))]
fn tray_icon() -> Option<tauri::image::Image<'static>> {
    None
}

/// Texto del tooltip: «Pilas · 1 trabajando · 2 te necesitan».
pub fn tooltip_text(working: usize, attention: usize) -> String {
    let mut parts = vec!["Pilas".to_string()];
    if working > 0 {
        parts.push(format!("{working} trabajando"));
    }
    match attention {
        0 => {}
        1 => parts.push("1 te necesita".into()),
        n => parts.push(format!("{n} te necesitan")),
    }
    if parts.len() == 1 {
        parts.push("nada trabajando".into());
    }
    parts.join(" · ")
}

/// Pide actualizar el tooltip en el hilo principal (sin bloquear a quien emite el evento).
pub fn schedule_tooltip<R: Runtime>(app: &AppHandle<R>) {
    if TOOLTIP_PENDING.swap(true, Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    let posted = app.run_on_main_thread(move || {
        TOOLTIP_PENDING.store(false, Ordering::SeqCst);
        let Some(db) = handle.try_state::<Arc<Db>>() else { return };
        let busy = [RunState::Queued, RunState::Starting, RunState::Working, RunState::Waiting];
        let working = db.runs_in_states(&busy).map(|r| r.len()).unwrap_or(0);
        let attention = db.inbox_list(true, None).map(|i| i.len()).unwrap_or(0);
        if let Some(tray) = handle.tray_by_id(TRAY_ID) {
            let text = tooltip_text(working, attention);
            let text = if is_test_instance() { text.replacen("Pilas", "Pilas (prueba)", 1) } else { text };
            let _ = tray.set_tooltip(Some(text));
        }
    });
    if posted.is_err() {
        TOOLTIP_PENDING.store(false, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::tooltip_text;

    #[test]
    fn tooltip_dice_lo_que_pasa() {
        assert_eq!(tooltip_text(0, 0), "Pilas · nada trabajando");
        assert_eq!(tooltip_text(2, 0), "Pilas · 2 trabajando");
        assert_eq!(tooltip_text(1, 1), "Pilas · 1 trabajando · 1 te necesita");
        assert_eq!(tooltip_text(0, 3), "Pilas · 3 te necesitan");
    }
}
