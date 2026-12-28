//! Que la ventana conserve su tamaño y su lugar al volver del reposo o del bloqueo, en macOS.
//!
//! Con un monitor externo y la tapa cerrada, el monitor se desconecta al dormir y vuelve al despertar. En ese
//! ir y venir macOS acomoda la ventana a la pantalla que haya en ese instante, y a veces se queda así: Pilas
//! aparecía ocupando todo. Aquí se recuerda cómo estaba con cada arreglo de pantallas y, cuando todo se
//! asienta, se deja igual. Un cambio tuyo (moverla, agrandarla) cuenta un segundo después de hacerlo.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use block2::RcBlock;
use objc2::{
    class, msg_send,
    rc::Retained,
    runtime::AnyObject,
};
use objc2_foundation::{NSArray, NSRect, NSString};
use tauri::{Runtime, WebviewWindow};

/// Cuánto debe durar un tamaño para darlo por tuyo.
const KEEP: Duration = Duration::from_millis(1000);
/// Cuánto se espera, ya sin cambios, para devolver la ventana a como estaba.
const SETTLE: Duration = Duration::from_millis(1200);
/// Después de despertar, cualquier aviso de las pantallas es del reposo (llegan en varias tandas).
const WAKING: Duration = Duration::from_secs(10);

/// x, y, ancho y alto, en puntos.
type Frame = [f64; 4];

#[derive(Debug, Clone, Copy, PartialEq)]
enum Job {
    Save,
    Restore,
}

/// Un trabajo para dentro de un rato; si `turn` ya no es el último, no se hace.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Later {
    job: Job,
    turn: u64,
}

/// La decisión, sin AppKit.
#[derive(Default)]
struct Guard {
    locked: bool,
    asleep: bool,
    /// Algo le pasó a las pantallas y todavía no se asienta: lo que haga la ventana no es tuyo.
    unsettled: bool,
    woke: Option<Instant>,
    turn: u64,
    screens: String,
    kept: HashMap<String, Frame>,
}

impl Guard {
    fn later(&mut self, job: Job) -> Option<Later> {
        self.turn += 1;
        Some(Later { job, turn: self.turn })
    }

    /// La ventana cambió de tamaño o de lugar.
    fn moved(&mut self) -> Option<Later> {
        if self.locked || self.asleep || self.unsettled {
            return None;
        }
        self.later(Job::Save)
    }

    /// Se bloqueó o se apagó la pantalla (`on`), o volvió.
    fn away(&mut self, set: fn(&mut Guard, bool), on: bool, now: Instant) -> Option<Later> {
        set(self, on);
        self.unsettled = true;
        self.woke = Some(now);
        let next = self.later(Job::Restore); // también cancela lo que estuviera por guardarse
        if self.locked || self.asleep { None } else { next }
    }

    /// Cambió algo de las pantallas (también lo dice al mover el Dock).
    fn screens(&mut self, screens: &str, now: Instant) -> Option<Later> {
        let waking = self.woke.is_some_and(|t| now.duration_since(t) < WAKING);
        if screens == self.screens && !self.unsettled && !waking {
            return None;
        }
        self.unsettled = true;
        let next = self.later(Job::Restore);
        if self.locked || self.asleep { None } else { next }
    }

    /// Llegó la hora de un trabajo. Devuelve cómo hay que dejar la ventana, si no está así.
    fn run(&mut self, l: Later, screens: &str, frame: Frame) -> Option<Frame> {
        if l.turn != self.turn {
            return None;
        }
        self.unsettled = false;
        self.screens = screens.to_string();
        let before = self.kept.get(screens).copied();
        if let (Job::Restore, Some(was)) = (l.job, before) {
            return was.iter().zip(frame).any(|(a, b)| (a - b).abs() > 1.0).then_some(was);
        }
        self.kept.insert(screens.to_string(), frame);
        None
    }
}

// ── Con AppKit ─────────────────────────────────────────────────────────────────────────────────────────

static GUARD: Mutex<Option<Guard>> = Mutex::new(None);
/// Hace un trabajo en el hilo principal, con la ventana.
static RUN: OnceLock<Box<dyn Fn(Later) + Send + Sync>> = OnceLock::new();

fn state() -> MutexGuard<'static, Option<Guard>> {
    GUARD.lock().unwrap_or_else(|e| e.into_inner())
}

fn with(f: impl FnOnce(&mut Guard) -> Option<Later>) {
    let Some(l) = state().as_mut().and_then(f) else { return };
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(if l.job == Job::Save { KEEP } else { SETTLE }).await;
        if let Some(run) = RUN.get() {
            run(l);
        }
    });
}

/// La ventana principal cambió de tamaño o de lugar (lib.rs › on_window_event).
pub fn moved() {
    with(Guard::moved);
}

/// Cuida la ventana principal. En el hilo principal, una vez.
pub fn guard<R: Runtime>(window: &WebviewWindow<R>) {
    let w = window.clone();
    let run = move |l: Later| {
        let win = w.clone();
        let _ = w.run_on_main_thread(move || {
            let Ok(ptr) = win.ns_window() else { return };
            // SAFETY: en el hilo principal, con la NSWindow viva (la tiene `win`).
            unsafe {
                let Some(ns) = (ptr as *mut AnyObject).as_ref() else { return };
                // NSWindowStyleMaskFullScreen: en pantalla completa el tamaño no es suyo.
                let style: usize = msg_send![ns, styleMask];
                if style & (1 << 14) != 0 {
                    return;
                }
                let r: NSRect = msg_send![ns, frame];
                let now = [r.origin.x, r.origin.y, r.size.width, r.size.height];
                let back = state().as_mut().and_then(|g| g.run(l, &screens(), now)); // suelta el candado antes de mover
                if let Some([x, y, width, height]) = back {
                    eprintln!("[pilas] macOS dejó la ventana en {now:?} al cambiar la pantalla; vuelve a {:?}", [x, y, width, height]);
                    let mut r = r;
                    (r.origin.x, r.origin.y, r.size.width, r.size.height) = (x, y, width, height);
                    let _: () = msg_send![ns, setFrame: r, display: true];
                }
            }
        });
    };
    if RUN.set(Box::new(run)).is_err() {
        return;
    }
    // SAFETY: en el hilo principal (setup de Tauri).
    *state() = Some(Guard { screens: unsafe { screens() }, ..Guard::default() });
    // SAFETY: centros de avisos del sistema; los nombres son constantes públicas o conocidas y estables.
    unsafe {
        let ws: Retained<AnyObject> = msg_send![class!(NSWorkspace), sharedWorkspace];
        let power: Retained<AnyObject> = msg_send![&ws, notificationCenter];
        observe(&power, "NSWorkspaceScreensDidSleepNotification", || with(|g| g.away(|g, on| g.asleep = on, true, Instant::now())));
        observe(&power, "NSWorkspaceScreensDidWakeNotification", || with(|g| g.away(|g, on| g.asleep = on, false, Instant::now())));
        let all: Retained<AnyObject> = msg_send![class!(NSDistributedNotificationCenter), defaultCenter];
        observe(&all, "com.apple.screenIsLocked", || with(|g| g.away(|g, on| g.locked = on, true, Instant::now())));
        observe(&all, "com.apple.screenIsUnlocked", || with(|g| g.away(|g, on| g.locked = on, false, Instant::now())));
        let own: Retained<AnyObject> = msg_send![class!(NSNotificationCenter), defaultCenter];
        observe(&own, "NSApplicationDidChangeScreenParametersNotification", || {
            let now = screens();
            with(|g| g.screens(&now, Instant::now()))
        });
    }
    moved();
}

/// SAFETY: `center` debe ser un NSNotificationCenter. El aviso llega en el hilo principal.
unsafe fn observe(center: &AnyObject, name: &str, f: impl Fn() + 'static) {
    unsafe {
        let block = RcBlock::new(move |_: *mut AnyObject| f());
        let queue: Retained<AnyObject> = msg_send![class!(NSOperationQueue), mainQueue];
        let none: *const AnyObject = std::ptr::null();
        let token: Retained<AnyObject> = msg_send![center, addObserverForName: &*NSString::from_str(name), object: none, queue: &*queue, usingBlock: &*block];
        std::mem::forget(token); // vive lo que Pilas
    }
}

/// Las pantallas que hay, como texto: el arreglo al que pertenece un tamaño.
/// SAFETY: en el hilo principal.
unsafe fn screens() -> String {
    unsafe {
        let list: Retained<NSArray<AnyObject>> = msg_send![class!(NSScreen), screens];
        let one = |s: Retained<AnyObject>| {
            let r: NSRect = msg_send![&s, frame];
            format!("{},{},{}x{}", r.origin.x, r.origin.y, r.size.width, r.size.height)
        };
        list.iter().map(one).collect::<Vec<_>>().join(" ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXTERNAL: &str = "0,0,3440x1440";
    const BUILT_IN: &str = "0,0,1728x1117";
    const MINE: Frame = [1819.0, 387.0, 1280.0, 820.0];
    const FULL: Frame = [0.0, 90.0, 3440.0, 1320.0];

    fn asleep(g: &mut Guard, on: bool) {
        g.asleep = on;
    }
    fn locked(g: &mut Guard, on: bool) {
        g.locked = on;
    }
    /// Una ventana que dejaste en `MINE`.
    fn mine() -> Guard {
        let mut g = Guard { screens: EXTERNAL.into(), ..Guard::default() };
        let l = g.moved().unwrap();
        assert_eq!(g.run(l, EXTERNAL, MINE), None);
        g
    }

    #[test]
    fn al_desbloquear_vuelve_a_como_estaba() {
        let mut g = mine();
        let t = Instant::now();
        assert_eq!(g.away(asleep, true, t), None);
        assert_eq!(g.away(locked, true, t), None);
        assert_eq!(g.screens(BUILT_IN, t), None, "el monitor se fue");
        assert_eq!(g.moved(), None, "macOS la agranda: no es tuyo");
        assert_eq!(g.screens(EXTERNAL, t), None);
        assert_eq!(g.away(asleep, false, t), None, "sigue bloqueada");
        let l = g.away(locked, false, t).expect("ya puede volver");
        assert_eq!(g.run(l, EXTERNAL, FULL), Some(MINE));
    }

    #[test]
    fn un_cambio_a_punto_de_guardarse_no_se_cuela_si_fue_del_reposo() {
        let mut g = mine();
        let t = Instant::now();
        let late = g.moved().unwrap(); // macOS la movió justo antes de avisar
        assert_eq!(g.away(asleep, true, t), None);
        assert_eq!(g.run(late, EXTERNAL, FULL), None);
        let l = g.away(asleep, false, t).unwrap();
        assert_eq!(g.run(l, EXTERNAL, FULL), Some(MINE));
    }

    #[test]
    fn las_pantallas_siguen_cambiando_despues_de_despertar() {
        let mut g = mine();
        let t = Instant::now();
        g.away(asleep, true, t);
        let first = g.away(asleep, false, t).unwrap();
        assert_eq!(g.run(first, EXTERNAL, MINE), None, "todo igual");
        let again = g.screens(EXTERNAL, t + Duration::from_secs(4)).expect("otra tanda, con el mismo arreglo");
        assert_eq!(g.moved(), None);
        assert_eq!(g.run(again, EXTERNAL, FULL), Some(MINE));
    }

    #[test]
    fn si_la_agrandas_tu_se_queda_asi() {
        let mut g = mine();
        let l = g.moved().unwrap();
        assert_eq!(g.run(l, EXTERNAL, FULL), None);
        let t = Instant::now();
        g.away(locked, true, t);
        let l = g.away(locked, false, t).unwrap();
        assert_eq!(g.run(l, EXTERNAL, FULL), None);
    }

    #[test]
    fn mover_el_dock_no_la_toca_y_otra_pantalla_tiene_su_propio_lugar() {
        let mut g = mine();
        let t = Instant::now();
        assert_eq!(g.screens(EXTERNAL, t), None, "mismo arreglo, despierta");
        let l = g.screens(BUILT_IN, t).unwrap();
        let small = [100.0, 100.0, 1200.0, 800.0];
        assert_eq!(g.run(l, BUILT_IN, small), None, "primera vez aquí: se queda como la puso macOS");
        let l = g.screens(EXTERNAL, t).unwrap();
        assert_eq!(g.run(l, EXTERNAL, small), Some(MINE));
    }
}
