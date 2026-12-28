//! Que un prototipo trabado no congele la ventana (docs/UX-VISTA-PREVIA.md §15), en macOS.
//!
//! WKWebView corre todos los marcos de una ventana en el mismo proceso: un `while(true)` en una página de
//! la vista previa detenía Pilas entera. WebKit ya sabe darle a cada sitio su proceso («site isolation»),
//! pero lo trae apagado y sin API pública. Aquí se enciende al crear la ventana (`isolate`) y se lleva la
//! cuenta de qué proceso es de cada marco, para terminarlo: al quitar un marco trabado, WebKit deja su
//! proceso al 100 % de CPU.
//!
//! Todo lo privado se busca en tiempo de ejecución: si un macOS no lo tiene, la vista previa queda como
//! antes. `PILAS_VISTA_JUNTA=1` lo apaga a mano (para comparar, o si un macOS nuevo lo rompe).
//! Windows no lo necesita: WebView2 ya separa los marcos y termina solo los que se quitan.

use std::collections::HashMap;
use std::sync::{mpsc, Mutex, MutexGuard};
use std::time::Duration;

use block2::RcBlock;
use objc2::{
    class, msg_send,
    rc::Retained,
    runtime::{AnyObject, Sel},
    sel, MainThreadMarker,
};
use objc2_foundation::{NSArray, NSString, NSURL};
use objc2_web_kit::WKWebViewConfiguration;
use tauri::{Manager, Runtime, WebviewWindow, WebviewWindowBuilder};

use super::{Mouse, Pulse};

/// El nombre de la opción en WebKit (`WKPreferences._features`).
const FEATURE: &str = "SiteIsolationEnabled";
/// Desde qué macOS se enciende: antes, la función está a medias y no se ha probado.
const SINCE: u32 = 27;
/// Cuánto se espera a que WebKit diga qué marcos hay: con uno trabado no contesta.
const WAIT: Duration = Duration::from_millis(2500);

/// El proceso de un marco. `start` evita terminar a otro que haya heredado su número.
#[derive(Debug, Clone, PartialEq)]
struct Proc {
    pid: i32,
    start: u64,
    window: String,
}

static FRAMES: Mutex<Option<HashMap<String, Proc>>> = Mutex::new(None);

fn frames() -> MutexGuard<'static, Option<HashMap<String, Proc>>> {
    FRAMES.lock().unwrap_or_else(|e| e.into_inner())
}

// ── Al crear la ventana ────────────────────────────────────────────────────────────────────────────────

/// La ventana, con cada sitio en su proceso. Hay que llamarla en el hilo principal (`on_main`).
pub fn isolate<'a, R: Runtime, M: Manager<R>>(b: WebviewWindowBuilder<'a, R, M>) -> WebviewWindowBuilder<'a, R, M> {
    match MainThreadMarker::new().and_then(configuration) {
        Some(c) => b.with_webview_configuration(c),
        None => b,
    }
}

/// Crea una ventana en el hilo principal (WebKit lo exige para su configuración).
pub async fn on_main<R: Runtime, T: Send + 'static>(app: &tauri::AppHandle<R>, f: impl FnOnce(&tauri::AppHandle<R>) -> T + Send + 'static) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(f(&handle));
    })
    .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())
}

fn configuration(mtm: MainThreadMarker) -> Option<Retained<WKWebViewConfiguration>> {
    if std::env::var_os("PILAS_VISTA_JUNTA").is_some() || macos_major()? < SINCE {
        return None;
    }
    // SAFETY: en el hilo principal; los dos métodos privados se comprueban antes de llamarlos y tienen la
    // firma `+(NSArray *)_features` y `-(void)_setEnabled:(BOOL) forFeature:(_WKFeature *)`.
    unsafe {
        let config = WKWebViewConfiguration::new(mtm);
        let prefs: Retained<AnyObject> = msg_send![&config, preferences];
        let class = class!(WKPreferences);
        let knows: bool = msg_send![class, respondsToSelector: sel!(_features)];
        if !knows || !responds(&prefs, sel!(_setEnabled:forFeature:)) {
            return None;
        }
        let all: Option<Retained<NSArray<AnyObject>>> = msg_send![class, _features];
        let ours = all?.iter().find(|f| {
            let key: Option<Retained<NSString>> = msg_send![&**f, key];
            key.is_some_and(|k| k.to_string() == FEATURE)
        })?;
        let _: () = msg_send![&prefs, _setEnabled: true, forFeature: &*ours];
        Some(config)
    }
}

fn macos_major() -> Option<u32> {
    super::macos::sysctl_text("kern.osproductversion").split('.').next()?.parse().ok()
}

/// SAFETY: `o` debe ser un NSObject vivo.
unsafe fn responds(o: &AnyObject, s: Sel) -> bool {
    unsafe { msg_send![o, respondsToSelector: s] }
}

// ── Qué proceso es de cada marco ───────────────────────────────────────────────────────────────────────

struct Tree {
    main: i32,
    list: Vec<(String, i32)>,
}

enum Answer {
    Tree(Tree),
    /// Pasó el tiempo: hay un marco que no contesta.
    Silent,
    /// Este WebKit no lo sabe decir, o la ventana se está cerrando.
    Unknown,
}

/// SAFETY: `node` debe ser un `_WKFrameTreeNode`.
unsafe fn walk(node: &AnyObject, out: &mut Vec<(String, i32)>) {
    unsafe {
        if !responds(node, sel!(info)) || !responds(node, sel!(childFrames)) {
            return;
        }
        let info: Option<Retained<AnyObject>> = msg_send![node, info];
        if let Some(info) = info.filter(|i| responds(i, sel!(_processIdentifier)) && responds(i, sel!(request))) {
            let pid: i32 = msg_send![&info, _processIdentifier];
            let request: Option<Retained<AnyObject>> = msg_send![&info, request];
            let url: Option<Retained<NSURL>> = request.and_then(|r| msg_send![&r, URL]);
            out.push((url.and_then(|u| u.absoluteString()).map(|s| s.to_string()).unwrap_or_default(), pid));
        }
        let children: Option<Retained<NSArray<AnyObject>>> = msg_send![node, childFrames];
        for c in children.iter().flat_map(|c| c.iter()) {
            walk(&c, out);
        }
    }
}

fn tree<R: Runtime>(window: &WebviewWindow<R>) -> Answer {
    let (tx, rx) = mpsc::channel::<Option<Tree>>();
    let asked = window.with_webview(move |wv| {
        // SAFETY: en el hilo principal, con la WKWebView viva; `_frames:` recibe un bloque
        // `void (^)(_WKFrameTreeNode *)` y se comprueba que exista.
        unsafe {
            let Some(view) = (wv.inner() as *mut AnyObject).as_ref() else { return };
            if !responds(view, sel!(_frames:)) || !responds(view, sel!(_webProcessIdentifier)) {
                return;
            }
            let main: i32 = msg_send![view, _webProcessIdentifier];
            let done = RcBlock::new(move |root: *mut AnyObject| {
                let mut list = vec![];
                if let Some(root) = root.as_ref() {
                    walk(root, &mut list);
                }
                let _ = tx.send(Some(Tree { main, list }));
            });
            let _: () = msg_send![view, _frames: &*done];
        }
    });
    if asked.is_err() {
        return Answer::Unknown;
    }
    match rx.recv_timeout(WAIT) {
        Ok(Some(t)) => Answer::Tree(t),
        Err(mpsc::RecvTimeoutError::Timeout) => Answer::Silent,
        _ => Answer::Unknown,
    }
}

/// El proceso del marco cuya dirección empieza con `prefix`. Nunca el de la ventana.
fn pid_of(t: &Tree, prefix: &str) -> Option<i32> {
    t.list.iter().find(|(url, pid)| url.starts_with(prefix) && *pid > 1 && *pid != t.main).map(|(_, pid)| *pid)
}

/// ¿Contesta el marco `key` (su dirección empieza con `prefix`)? De paso anota su proceso. Bloquea hasta
/// `WAIT`: fuera del hilo principal.
pub fn pulse<R: Runtime>(window: &WebviewWindow<R>, key: &str, prefix: &str) -> Pulse {
    match tree(window) {
        Answer::Silent => Pulse::Silent,
        Answer::Unknown => Pulse::Unknown,
        Answer::Tree(t) => {
            if let Some((pid, start)) = pid_of(&t, prefix).and_then(|pid| Some((pid, started(pid)?))) {
                frames().get_or_insert_default().insert(key.into(), Proc { pid, start, window: window.label().into() });
            }
            Pulse::Alive
        }
    }
}

// ── El ratón de la ventana ─────────────────────────────────────────────────────────────────────────────

/// Cuánto se espera a que la ventana atienda lo que el ratón ya hizo. Lo normal son milisegundos.
const MOUSE_WAIT: Duration = Duration::from_millis(1200);

/// ¿La ventana atiende al ratón? WebKit manda sus eventos de uno en uno y espera la respuesta: si el marco
/// que recibió el último se trabó o se quitó antes de contestar, la fila se detiene para TODA la ventana.
/// Bloquea hasta `WAIT` + `MOUSE_WAIT`: fuera del hilo principal.
pub fn mouse<R: Runtime>(window: &WebviewWindow<R>) -> Mouse {
    let (tx, rx) = mpsc::channel::<bool>();
    let asked = window.with_webview(move |wv| {
        // SAFETY: en el hilo principal, con la WKWebView viva; el método privado se comprueba y recibe un
        // bloque `void (^)(void)`.
        unsafe {
            let Some(view) = (wv.inner() as *mut AnyObject).as_ref() else { return };
            if !responds(view, sel!(_doAfterProcessingAllPendingMouseEvents:)) || tracking() {
                return;
            }
            let _ = tx.send(false);
            let done = RcBlock::new(move || {
                let _ = tx.send(true);
            });
            let _: () = msg_send![view, _doAfterProcessingAllPendingMouseEvents: &*done];
        }
    });
    // Sin el primer aviso no se llegó a preguntar (un menú abierto, otro WebKit): no se sabe.
    if asked.is_err() || rx.recv_timeout(WAIT).is_err() {
        return Mouse::Unknown;
    }
    match rx.recv_timeout(MOUSE_WAIT) {
        Err(mpsc::RecvTimeoutError::Timeout) => Mouse::Blocked,
        _ => Mouse::Ok,
    }
}

/// ¿Hay un menú abierto o algo arrastrándose? Entonces el clic que lo abrió sigue sin contestar, y es normal.
/// SAFETY: en el hilo principal.
unsafe fn tracking() -> bool {
    unsafe {
        let run_loop: Retained<AnyObject> = msg_send![class!(NSRunLoop), mainRunLoop];
        let mode: Option<Retained<NSString>> = msg_send![&run_loop, currentMode];
        mode.is_some_and(|m| m.to_string() == "NSEventTrackingRunLoopMode")
    }
}

/// Le devuelve el ratón a una ventana que lo perdió (`Mouse::Blocked`). Ni quitar el marco ni terminar su
/// proceso vacían la fila: solo empezar de nuevo el proceso de la página, que vuelve a cargar.
pub fn rescue<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    end_window(Some(window.label()));
    window
        .with_webview(|wv| {
            // SAFETY: como en `mouse`; los dos métodos son `void` y sin argumentos (`reload` devuelve un objeto).
            unsafe {
                let Some(view) = (wv.inner() as *mut AnyObject).as_ref() else { return };
                if responds(view, sel!(_killWebContentProcessAndResetState)) {
                    let _: () = msg_send![view, _killWebContentProcessAndResetState];
                    let _: *mut AnyObject = msg_send![view, reload];
                }
            }
        })
        .is_ok()
}

// ── Terminarlo ─────────────────────────────────────────────────────────────────────────────────────────

/// El marco `key` ya no está en la ventana: se termina su proceso. Si nunca se supo cuál era (una app de
/// localhost que se trabó al cargar), se busca entre los de Pilas el que está al 100 %.
pub fn end<R: Runtime>(app: &tauri::AppHandle<R>, key: &str, stuck: bool) -> bool {
    let known = frames().as_mut().and_then(|m| m.remove(key));
    match known {
        Some(p) => kill(&p),
        None if stuck => stray(app).is_some_and(|p| kill(&p)),
        None => false,
    }
}

/// Se cerró una ventana aparte (o Pilas, con `None`): los marcos que tenía.
pub fn end_window(label: Option<&str>) {
    let gone: Vec<Proc> = match frames().as_mut() {
        Some(m) => {
            let keys: Vec<String> = m.iter().filter(|(_, p)| label.is_none_or(|l| p.window == l)).map(|(k, _)| k.clone()).collect();
            keys.iter().filter_map(|k| m.remove(k)).collect()
        }
        None => return,
    };
    for p in &gone {
        kill(p);
    }
}

fn kill(p: &Proc) -> bool {
    // SAFETY: kill(2) con un pid > 1 que se acaba de comprobar.
    p.pid > 1 && is_web_content(p.pid) && started(p.pid) == Some(p.start) && unsafe { libc::kill(p.pid, libc::SIGKILL) == 0 }
}

fn is_web_content(pid: i32) -> bool {
    super::macos::exe_of(pid).is_some_and(|p| p.ends_with("/com.apple.WebKit.WebContent"))
}

/// Cuándo arrancó un proceso (microsegundos), o `None` si ya no existe.
fn started(pid: i32) -> Option<u64> {
    // SAFETY: proc_pidinfo escribe como mucho el tamaño que se le da; se comprueba que lo llenó.
    unsafe {
        let mut i: libc::proc_bsdinfo = std::mem::zeroed();
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
        let n = libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut i).cast(), size);
        (n == size).then(|| i.pbi_start_tvsec * 1_000_000 + i.pbi_start_tvusec)
    }
}

/// CPU usada por un proceso hasta ahora, en nanosegundos.
#[allow(deprecated)] // `mach_timebase_info`: libc la manda al crate mach2 y esta es la única llamada
fn cpu_ns(pid: i32) -> Option<u64> {
    // SAFETY: como `started`; `mach_timebase_info` solo escribe su estructura.
    unsafe {
        let mut i: libc::proc_taskinfo = std::mem::zeroed();
        let size = std::mem::size_of::<libc::proc_taskinfo>() as i32;
        if libc::proc_pidinfo(pid, libc::PROC_PIDTASKINFO, 0, (&raw mut i).cast(), size) != size {
            return None;
        }
        let mut base = libc::mach_timebase_info { numer: 0, denom: 0 };
        libc::mach_timebase_info(&mut base);
        Some((i.pti_total_user + i.pti_total_system) * u64::from(base.numer) / u64::from(base.denom.max(1)))
    }
}

/// Un proceso web de esta Pilas que no es de una ventana ni de un marco conocido y no suelta la CPU.
fn stray<R: Runtime>(app: &tauri::AppHandle<R>) -> Option<Proc> {
    let mut known: Vec<i32> = frames().iter().flat_map(|m| m.values()).map(|p| p.pid).collect();
    for w in app.webview_windows().values() {
        // Sin saber cuál es el de cada ventana no se toca ninguno.
        known.push(main_pid(w)?);
    }
    let me = std::process::id() as i32;
    let ours: Vec<i32> = super::macos::all_pids().into_iter().filter(|p| !known.contains(p) && is_web_content(*p) && super::macos::responsible(*p) == Some(me)).collect();
    let before: Vec<(i32, u64)> = ours.iter().filter_map(|p| Some((*p, cpu_ns(*p)?))).collect();
    let lap = Duration::from_millis(400);
    std::thread::sleep(lap);
    let busy = |(pid, t0): &(i32, u64)| cpu_ns(*pid).is_some_and(|t| u128::from(t.saturating_sub(*t0)) * 10 > lap.as_nanos() * 8);
    let pid = before.iter().find(|x| busy(x))?.0;
    Some(Proc { pid, start: started(pid)?, window: String::new() })
}

fn main_pid<R: Runtime>(window: &WebviewWindow<R>) -> Option<i32> {
    let (tx, rx) = mpsc::channel();
    window
        .with_webview(move |wv| {
            // SAFETY: como en `tree`.
            unsafe {
                let Some(view) = (wv.inner() as *mut AnyObject).as_ref() else { return };
                if responds(view, sel!(_webProcessIdentifier)) {
                    let pid: i32 = msg_send![view, _webProcessIdentifier];
                    let _ = tx.send(pid);
                }
            }
        })
        .ok()?;
    rx.recv_timeout(WAIT).ok().filter(|p| *p > 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nunca_el_proceso_de_la_ventana() {
        let t = Tree {
            main: 10,
            list: vec![
                ("tauri://localhost/index.html".into(), 10),
                ("pilas-vista://pa.localhost/__inicio".into(), 10), // sin aislar: comparte el de la ventana
                ("pilas-vista://pb.localhost/r/a.html".into(), 22),
                ("http://localhost:5173/".into(), 0),
            ],
        };
        assert_eq!(pid_of(&t, "pilas-vista://pa.localhost/"), None, "terminarlo cerraría la ventana");
        assert_eq!(pid_of(&t, "pilas-vista://pb.localhost/"), Some(22));
        assert_eq!(pid_of(&t, "http://localhost:5173"), None);
        assert_eq!(pid_of(&t, "pilas-vista://pc.localhost/"), None);
    }

    #[test]
    fn solo_termina_procesos_web_y_el_mismo_que_anoto() {
        let mut child = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let pid = child.id() as i32;
        let start = started(pid).expect("está vivo");
        assert!(!is_web_content(pid));
        assert!(!kill(&Proc { pid, start, window: "main".into() }), "no es de WebKit: no se toca");
        assert!(child.try_wait().unwrap().is_none(), "sigue vivo");
        assert!(!kill(&Proc { pid: 1, start: 0, window: "main".into() }));
        assert!(!kill(&Proc { pid: 0, start: 0, window: "main".into() }), "kill(0) sería todo el grupo de Pilas");
        child.kill().unwrap();
        child.wait().unwrap();
        assert_eq!(started(pid), None, "ya no existe");
    }

    #[test]
    fn la_cpu_de_un_proceso_ocupado_se_nota() {
        let me = std::process::id() as i32;
        let a = cpu_ns(me).unwrap();
        let t = std::time::Instant::now();
        while t.elapsed() < Duration::from_millis(200) {
            std::hint::black_box(0);
        }
        let used = cpu_ns(me).unwrap() - a;
        assert!(used > 100_000_000, "200 ms ocupado son al menos 100 ms de CPU: {used} ns");
    }
}
