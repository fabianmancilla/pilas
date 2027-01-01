//! Pilas para macOS. Los procesos hijos y el PATH son de Unix (`unix.rs`); aquí, lo que es solo de Mac.

use std::path::Path;

pub use super::unix::*;

pub const NAME: &str = "macOS";

/// Plugins que solo usa macOS.
pub fn with_plugins<R: tauri::Runtime>(b: tauri::Builder<R>) -> tauri::Builder<R> {
    b.plugin(tauri_plugin_notification::init())
}

/// Un aviso del sistema (Centro de notificaciones). El clic trae Pilas al frente.
pub fn notify<R: tauri::Runtime>(app: &tauri::AppHandle<R>, title: &str, body: &str) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification().builder().title(title).body(body).show().map_err(|e| e.to_string())
}

/// Un cuadro del sistema con un botón, para lo que no deja abrir Pilas cuando todavía no hay ventana que lo diga. Espera a que
/// lo cierren. Lo pinta macOS por su cuenta: no necesita la ventana ni el ciclo de eventos.
pub fn alert(title: &str, text: &str) {
    use objc2_foundation::NSString;
    use std::{ffi::c_void, ptr::null};
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFUserNotificationDisplayAlert(
            timeout: f64,
            flags: usize,
            icon: *const c_void,
            sound: *const c_void,
            localization: *const c_void,
            header: *const NSString,
            message: *const NSString,
            ok: *const c_void,
            alternate: *const c_void,
            other: *const c_void,
            response: *mut usize,
        ) -> i32;
    }
    let (title, text, mut response) = (NSString::from_str(title), NSString::from_str(text), 0);
    // SAFETY: NSString y CFString son el mismo objeto; los dos textos y `response` viven hasta que regresa. Sin límite de
    // tiempo (0), con el ícono de alto (kCFUserNotificationStopAlertLevel = 0) y el botón «OK» del sistema.
    unsafe { CFUserNotificationDisplayAlert(0.0, 0, null(), null(), null(), &*title, &*text, null(), null(), null(), &mut response) };
}

/// «Mostrar en carpeta»: Finder con el archivo marcado.
pub fn reveal(p: &Path) -> Result<(), String> {
    std::process::Command::new("open").arg("-R").arg(p).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Clic en el ícono del Dock con la ventana oculta (cerrar la oculta: las tareas siguen).
pub fn reopened(event: &tauri::RunEvent) -> bool {
    matches!(event, tauri::RunEvent::Reopen { .. })
}

/// Cuánto hace que nadie toca el teclado, el ratón ni el trackpad, en cualquier app (y con la pantalla bloqueada). Cuenta
/// solo lo que viene del hardware: los clics que hace un agente con el escritorio no parecen que estés. No pide permisos.
pub fn idle() -> Option<std::time::Duration> {
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event: u32) -> f64;
    }
    // kCGEventSourceStateHIDSystemState = 1; kCGAnyInputEventType = ~0.
    // SAFETY: función de consulta de CoreGraphics, sin punteros; se puede llamar desde cualquier hilo.
    let secs = unsafe { CGEventSourceSecondsSinceLastEventType(1, u32::MAX) };
    std::time::Duration::try_from_secs_f64(secs).ok()
}

// ── Datos del sistema y de los procesos ────────────────────────────────────────────────────────────────

/// Un valor de texto de `sysctl` (`kern.osproductversion` → «27.2.1»); vacío si no existe.
pub(super) fn sysctl_text(name: &str) -> String {
    let read = std::process::Command::new("/usr/sbin/sysctl").args(["-n", name]).output();
    read.ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
}

/// El ejecutable de un proceso, si todavía existe.
pub(super) fn exe_of(pid: libc::pid_t) -> Option<String> {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: proc_pidpath escribe como mucho `buf.len()` bytes.
    let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    (n > 0).then(|| String::from_utf8_lossy(&buf[..n as usize]).into_owned())
}

/// La app responsable de un proceso (a quien macOS le atribuye lo que hace), o `None` si no se sabe.
/// `responsibility_get_pid_responsible_for_pid` es privada (la usan las herramientas del sistema): se busca
/// en tiempo de ejecución.
pub(super) fn responsible(pid: libc::pid_t) -> Option<libc::pid_t> {
    type Responsible = unsafe extern "C" fn(libc::pid_t) -> libc::pid_t;
    // SAFETY: dlsym con un nombre fijo; si existe, la firma es pid_t → pid_t (libquarantine, usada así por
    // los clientes de TCC).
    unsafe {
        let sym = libc::dlsym(libc::RTLD_DEFAULT, c"responsibility_get_pid_responsible_for_pid".as_ptr());
        if sym.is_null() {
            return None;
        }
        let f: Responsible = std::mem::transmute::<*mut libc::c_void, Responsible>(sym);
        Some(f(pid)).filter(|p| *p > 0)
    }
}

/// Los procesos que hay ahora.
pub(super) fn all_pids() -> Vec<libc::pid_t> {
    let mut buf = vec![0 as libc::pid_t; 16_384];
    // SAFETY: escribe como mucho el tamaño que se le da y devuelve cuántos puso.
    let n = unsafe { libc::proc_listallpids(buf.as_mut_ptr().cast(), std::mem::size_of_val(buf.as_slice()) as i32) };
    buf.truncate(n.max(0) as usize);
    buf
}

// ── Motor local ────────────────────────────────────────────────────────────────────────────────────────

/// Lo que dice al terminar bien.
pub const ENGINE_READY: &str = "Motor listo, con su huella SHA-256 correcta.";

/// Splash pide un M3 o posterior y macOS 26.4 o posterior.
pub fn splash_ok() -> bool {
    cfg!(target_arch = "aarch64") && runs_splash(&sysctl_text("machdep.cpu.brand_string"), &sysctl_text("kern.osproductversion"))
}

/// «Apple M4 Pro» y «27.2.1».
fn runs_splash(chip: &str, os: &str) -> bool {
    let m = chip.strip_prefix("Apple M").and_then(|r| r.split(' ').next()?.parse::<u32>().ok()).unwrap_or(0);
    let mut v = os.split('.').map(|n| n.parse::<u32>().unwrap_or(0));
    m >= 3 && (v.next().unwrap_or(0), v.next().unwrap_or(0)) >= (26, 4)
}

#[cfg(test)]
mod splash_tests {
    #[test]
    fn que_mac_corre_splash() {
        use super::runs_splash;
        assert!(runs_splash("Apple M4 Pro", "27.2.1") && runs_splash("Apple M3", "26.4"));
        assert!(!runs_splash("Apple M2 Max", "27.2.1"), "M2 no");
        assert!(!runs_splash("Apple M4", "26.3.1") && !runs_splash("Apple M4", "15.7"), "macOS anterior no");
        assert!(!runs_splash("Intel(R) Core(TM) i9-9880H", "26.4") && !runs_splash("", ""));
    }
}

/// Ya con las dos huellas comprobadas: le quita la cuarentena (si la tiene) a esa carpeta y nada más, para
/// que Gatekeeper no lo bloquee. La firma (`codesign -v`, ad hoc en los builds de ggml-org) solo se anota.
pub fn engine_trust(dir: &Path, exe: &Path) {
    let quiet = |cmd: &mut std::process::Command| cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped()).output();
    match quiet(std::process::Command::new("/usr/bin/xattr").args(["-dr", "com.apple.quarantine"]).arg(dir)) {
        Ok(o) if o.status.success() => {}
        Ok(o) => eprintln!("[motor local] xattr: {}", String::from_utf8_lossy(&o.stderr).trim()),
        Err(e) => eprintln!("[motor local] xattr: {e}"),
    }
    match quiet(std::process::Command::new("/usr/bin/codesign").arg("-v").arg(exe)) {
        Ok(o) if o.status.success() => eprintln!("[motor local] codesign -v: firma válida (ad hoc) en {}", exe.display()),
        Ok(o) => eprintln!("[motor local] codesign -v (solo informativo): {}", String::from_utf8_lossy(&o.stderr).trim()),
        Err(e) => eprintln!("[motor local] codesign -v (solo informativo): {e}"),
    }
}

// ── Barra de menús ─────────────────────────────────────────────────────────────────────────────────────

/// Ícono de la barra de menús: la silueta del logo en negro con transparencia (`icons/tray-template.png`,
/// 44 px = 22 pt en Retina, el alto de la barra). Se dibuja como *template*: macOS lo pinta del color de
/// la barra en modo claro y oscuro. Es la figura del logo sin su
/// placa; si cambia el logo, hay que volver a generarlo.
pub fn tray_template() -> tauri::image::Image<'static> {
    tauri::include_image!("icons/tray-template.png")
}

// ── Soltar archivos y carpetas de Finder sobre la ventana ──────────────────────────────────────────────
//
// `dragDropEnabled` sigue apagado (tauri.conf.json), igual que en Windows. La documentación de Tauri dice
// que solo hace falta apagarlo en Windows, pero encendido en macOS wry se queda con TODO arrastre que entra
// a la vista (contesta «copiar» sin pasárselo a WebKit: wry 0.58, wkwebview/drag_drop.rs, y
// tauri-apps/tauri#14373), y la página dejaría de recibir el arrastre de tareas con HTML5.
//
// En su lugar se envuelve `performDragOperation:` de la vista de la ventana principal: lee las rutas que
// trae el arrastre (como hace wry) y sigue como siempre, así que WebKit le entrega el `drop` a la página.

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    OnceLock,
};

use objc2::{
    msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool, Imp, Sel},
    sel, ClassType,
};
use objc2_app_kit::NSPasteboard;
use objc2_foundation::{NSArray, NSURL};

type PerformDrag = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> Bool;

/// La vista (WKWebView) de la ventana principal: solo lo que se suelta ahí cuenta.
static DROP_VIEW: AtomicUsize = AtomicUsize::new(0);
static ON_DROP: OnceLock<Box<dyn Fn(Vec<String>) + Send + Sync>> = OnceLock::new();
/// `performDragOperation:` de wry, que se llama siempre después.
static ORIGINAL: OnceLock<PerformDrag> = OnceLock::new();

/// Al soltar archivos o carpetas de Finder sobre `window`, `f` recibe sus rutas. Una sola ventana.
pub fn on_file_drop<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>, f: impl Fn(Vec<String>) + Send + Sync + 'static) {
    if ON_DROP.set(Box::new(f)).is_err() {
        return;
    }
    let installed = window.with_webview(|wv| {
        let view = wv.inner() as *mut AnyObject;
        if view.is_null() {
            return;
        }
        DROP_VIEW.store(view as usize, Ordering::SeqCst);
        // SAFETY: en el hilo principal (with_webview), antes de que haya un arrastre. `performDragOperation:`
        // recibe (self, _cmd, id<NSDraggingInfo>) y devuelve BOOL, la misma firma que `PerformDrag`.
        unsafe {
            let class = (*view).class();
            let Some(method) = class.instance_method(sel!(performDragOperation:)) else {
                eprintln!("[pilas] soltar carpetas: la vista no tiene performDragOperation:");
                return;
            };
            let original = method.set_implementation(std::mem::transmute::<PerformDrag, Imp>(perform_drag));
            let _ = ORIGINAL.set(std::mem::transmute::<Imp, PerformDrag>(original));
        }
    });
    if let Err(e) = installed {
        eprintln!("[pilas] soltar carpetas: {e}");
    }
}

unsafe extern "C-unwind" fn perform_drag(this: *mut AnyObject, cmd: Sel, info: *mut AnyObject) -> Bool {
    let ours = this as usize == DROP_VIEW.load(Ordering::SeqCst) && !info.is_null();
    // SAFETY: `info` es el NSDraggingInfo que AppKit le pasa a la vista.
    let paths = if ours { unsafe { dragged_paths(&*info) } } else { vec![] };
    let done = match ORIGINAL.get() {
        // SAFETY: la implementación que había, con los mismos argumentos.
        Some(original) => unsafe { original(this, cmd, info) },
        None => Bool::NO,
    };
    if !paths.is_empty() {
        if let Some(f) = ON_DROP.get() {
            f(paths);
        }
    }
    done
}

/// SAFETY: `info` debe ser un `id<NSDraggingInfo>`.
unsafe fn dragged_paths(info: &AnyObject) -> Vec<String> {
    let pb: Option<Retained<NSPasteboard>> = unsafe { msg_send![info, draggingPasteboard] };
    pb.map(|pb| file_paths(&pb)).unwrap_or_default()
}

/// Las rutas de los archivos y carpetas que trae un portapapeles: solo las URL `file://`.
fn file_paths(pb: &NSPasteboard) -> Vec<String> {
    let classes = NSArray::from_slice(&[NSURL::class()]);
    // SAFETY: se piden objetos NSURL y sin opciones.
    let Some(items) = (unsafe { pb.readObjectsForClasses_options(&classes, None) }) else { return vec![] };
    items
        .iter()
        .filter_map(|item| {
            let url = item.downcast_ref::<NSURL>()?;
            if !url.isFileURL() {
                return None;
            }
            // `filePathURL` resuelve las referencias (`file:///.file/id=…`) a una ruta.
            url.filePathURL()?.path().map(|p| p.to_string())
        })
        .collect()
}

// ── Permisos del control del escritorio (cua-driver) ───────────────────────────────────────────────────
//
// macOS atribuye Accesibilidad y Grabación de pantalla al *proceso responsable*: la app al principio de la
// cadena de lanzamiento. cua-driver corre como hijo de Pi, que es hijo de Pilas (desktop.ts: `mcp --direct`
// embebido, sin `open` ni «disclaim»), así que hereda lo que tenga Pilas: la app Pilas si se abrió desde
// Finder, o la terminal si se abrió con `npm run tauri dev`. Lo que lee Pilas aquí es lo mismo que ve el driver.

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    /// Sin opciones: solo responde, nunca muestra el diálogo (eso es `AXIsProcessTrustedWithOptions` con
    /// `kAXTrustedCheckOptionPrompt`). HIServices/AXUIElement.h. Devuelve `Boolean` (unsigned char).
    fn AXIsProcessTrusted() -> u8;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    /// «Returns whether the current process already has permission to capture the contents of the screen,
    /// without prompting the user» (CGWindow.h). La que pide es `CGRequestScreenCaptureAccess`, que no se usa.
    fn CGPreflightScreenCaptureAccess() -> bool;
}

/// `(accesibilidad, grabación de pantalla)` sin mostrar ningún diálogo. La grabación de pantalla se queda
/// como estaba al abrir Pilas hasta que se reabre (macOS lo pide así: «Salir y volver a abrir»).
pub fn desktop_grants() -> Option<(bool, bool)> {
    // SAFETY: funciones de C sin argumentos, solo consultan TCC.
    Some(unsafe { (AXIsProcessTrusted() != 0, CGPreflightScreenCaptureAccess()) })
}

/// A quién le da macOS los permisos: el nombre de la app responsable de Pilas («Pilas», «Terminal»,
/// «iTerm»…).
pub fn desktop_grantee() -> Option<String> {
    // SAFETY: getpid no falla.
    app_name_of(&exe_of(responsible(unsafe { libc::getpid() })?)?)
}

/// «/Applications/iTerm.app/Contents/MacOS/iTerm2» → «iTerm»; sin `.app`, el nombre del ejecutable.
pub(crate) fn app_name_of(exe: &str) -> Option<String> {
    let app = exe.split('/').find_map(|part| part.strip_suffix(".app")).filter(|s| !s.is_empty());
    app.map(str::to_string).or_else(|| exe.rsplit('/').next().filter(|s| !s.is_empty()).map(str::to_string))
}

// ── Memoria de la GPU (memoria unificada) ──────────────────────────────────────────────────────────────

/// Lo que en Windows sale de los contadores de la GPU (`gpumem.rs`), en Mac. Con memoria unificada no hay
/// memoria «dedicada» ni «compartida»: la GPU usa la misma RAM que todo lo demás, hasta el tope que macOS
/// le pone (`recommendedMaxWorkingSetSize` de Metal, el mismo que llama.cpp toma como total). Todo va en
/// `dedicated_mb` y la parte «compartida» es 0.
pub mod mem {
    use std::ffi::c_int;
    use std::sync::OnceLock;

    use objc2::{msg_send, rc::Retained, runtime::AnyObject};

    use crate::gpumem::Gpu;

    #[link(name = "Metal", kind = "framework")]
    unsafe extern "C" {
        /// Devuelve el dispositivo ya retenido (NS_RETURNS_RETAINED) o nil (sin GPU, p. ej. una VM).
        fn MTLCreateSystemDefaultDevice() -> *mut AnyObject;
    }

    /// Lo que la GPU puede usar, en MB. Se lee una vez: si cambias `iogpu.wired_limit_mb`, reabre Pilas.
    fn budget_mb() -> Option<u64> {
        static BUDGET: OnceLock<Option<u64>> = OnceLock::new();
        *BUDGET.get_or_init(|| metal_budget_mb().or_else(|| budget_from_sysctl(sysctl_u64("hw.memsize")?, sysctl_u64("iogpu.wired_limit_mb").unwrap_or(0))))
    }

    /// El tope que Metal recomienda para la GPU (en esta M4 Pro de 48 GB: 38 338 MB, el 78 %).
    pub(super) fn metal_budget_mb() -> Option<u64> {
        // SAFETY: función de Metal sin argumentos; lo que devuelve ya viene retenido y `Retained` lo suelta.
        let device: Retained<AnyObject> = unsafe { Retained::from_raw(MTLCreateSystemDefaultDevice()) }?;
        // SAFETY: `recommendedMaxWorkingSetSize` es una propiedad `uint64_t` de MTLDevice.
        let bytes: u64 = unsafe { msg_send![&*device, recommendedMaxWorkingSetSize] };
        (bytes > 0).then_some(bytes >> 20)
    }

    /// Si Metal no responde: el límite que puso el usuario (`sysctl iogpu.wired_limit_mb`, si es > 0) o la
    /// regla que se observa en las Mac (Apple no la publica): 2/3 de la RAM hasta 32 GB y 3/4 arriba. Se
    /// queda corta a propósito: en esta Mac de 48 GB da 36 864 MB y Metal dice 38 338 (−4 %).
    pub(super) fn budget_from_sysctl(memsize: u64, wired_limit_mb: u64) -> Option<u64> {
        let ram_mb = memsize >> 20;
        if ram_mb == 0 {
            return None;
        }
        if wired_limit_mb > 0 {
            return Some(wired_limit_mb.min(ram_mb));
        }
        Some(if ram_mb > 32 * 1024 { ram_mb * 3 / 4 } else { ram_mb * 2 / 3 })
    }

    /// Un número de `sysctlbyname` (los hay de 4 y de 8 bytes).
    pub(super) fn sysctl_u64(name: &str) -> Option<u64> {
        let name = std::ffi::CString::new(name).ok()?;
        let mut buf = [0u8; 8];
        let mut len = buf.len();
        // SAFETY: búfer de 8 bytes y su largo; sin valor nuevo.
        let r = unsafe { libc::sysctlbyname(name.as_ptr(), buf.as_mut_ptr().cast(), &mut len, std::ptr::null_mut(), 0) };
        match (r, len) {
            (0, 8) => Some(u64::from_ne_bytes(buf)),
            (0, 4) => Some(u32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]) as u64),
            _ => None,
        }
    }

    pub fn main_gpu() -> Option<Gpu> {
        budget_mb().map(|mb| Gpu { luid: "metal".into(), dedicated_mb: mb, shared_mb: 0 })
    }

    pub fn dedicated_total_mb() -> Option<u64> {
        budget_mb()
    }

    /// Lo que usan en la GPU todos los programas: «In use system memory» del acelerador (`ioreg`, ~20 ms).
    /// Cuenta también los pesos que llama.cpp mapea del archivo (`mmap`) una vez que la GPU los usa.
    pub fn gpu_usage_mb(_gpu: &Gpu) -> Option<(u64, u64)> {
        let out = std::process::Command::new("/usr/sbin/ioreg").args(["-r", "-c", "IOAccelerator", "-d", "1", "-w0"]).output().ok()?;
        out.status.success().then_some(())?;
        parse_in_use(&String::from_utf8_lossy(&out.stdout)).map(|b| (b >> 20, 0))
    }

    /// Suma los «In use system memory» de la salida de `ioreg` (uno por acelerador; sin la clave «(driver)»).
    pub(super) fn parse_in_use(text: &str) -> Option<u64> {
        const KEY: &str = "\"In use system memory\"=";
        let mut found = None;
        for (i, _) in text.match_indices(KEY) {
            let digits: String = text[i + KEY.len()..].chars().take_while(char::is_ascii_digit).collect();
            if let Ok(n) = digits.parse::<u64>() {
                found = Some(found.unwrap_or(0) + n);
            }
        }
        found
    }

    /// Los procesos cuyo padre es `pid` (los modelos que lanzó el router).
    pub fn children(pid: u32) -> Vec<u32> {
        let mut cap = 256usize;
        loop {
            let mut buf = vec![0 as libc::pid_t; cap];
            let bytes = (cap * std::mem::size_of::<libc::pid_t>()) as c_int;
            // SAFETY: búfer de `cap` pid_t; el tamaño va en bytes. Lo que devuelve (cuántos o cuántos bytes,
            // según la versión) no se usa: el búfer viene en ceros y ningún hijo tiene pid 0.
            if unsafe { libc::proc_listchildpids(pid as libc::pid_t, buf.as_mut_ptr().cast(), bytes) } < 0 {
                return vec![];
            }
            let got: Vec<u32> = buf.iter().take_while(|p| **p > 0).map(|p| *p as u32).collect();
            if got.len() < cap || cap >= 1 << 16 {
                return got;
            }
            cap *= 4;
        }
    }

    /// Lo que usan esos procesos, en MB: su huella física (`phys_footprint`, la columna «Memoria» del Monitor
    /// de Actividad; incluye lo que reservan en Metal, como la caché de contexto) más los archivos de modelo
    /// (`.gguf`) que tienen mapeados. Esos no entran en la huella: con `mmap` (lo normal en llama.cpp) los
    /// pesos son páginas del archivo, y una vez en la GPU tampoco cuentan como residentes del proceso. La tabla
    /// que llama.cpp lee del disco por renglones está mapeada pero no ocupa: no se suma (`on_disk_bytes`).
    pub fn usage_mb(pids: &[u32]) -> Option<(u64, u64)> {
        if pids.is_empty() {
            return Some((0, 0));
        }
        let mut total = 0u64;
        let mut read = false;
        for &pid in pids {
            if let Some(bytes) = footprint(pid) {
                total += bytes + mapped_models(pid);
                read = true;
            }
        }
        read.then_some((total >> 20, 0))
    }

    /// `ri_phys_footprint` de `proc_pid_rusage` (RUSAGE_INFO_V2); `None` si el proceso ya no existe.
    pub(super) fn footprint(pid: u32) -> Option<u64> {
        // SAFETY: estructura de enteros: en ceros es válida.
        let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
        // SAFETY: la firma de libc pide `*mut rusage_info_t`; se pasa la estructura del sabor pedido (V2).
        let r = unsafe { libc::proc_pid_rusage(pid as c_int, libc::RUSAGE_INFO_V2, (&mut info as *mut libc::rusage_info_v2).cast()) };
        (r == 0).then_some(info.ri_phys_footprint)
    }

    /// `struct proc_regioninfo` + `struct vnode_info_path` de <sys/proc_info.h> (libc no las trae). Del
    /// `vnode_info_path` solo hace falta la ruta: 152 bytes de datos del archivo y luego la ruta.
    #[repr(C)]
    #[allow(dead_code)]
    struct RegionWithPath {
        head: [u32; 4],
        offset: u64,
        counts: [u32; 14],
        address: u64,
        size: u64,
        vnode: [u8; 152],
        path: [u8; 1024],
    }
    const _: () = assert!(std::mem::size_of::<RegionWithPath>() == 1272 && std::mem::offset_of!(RegionWithPath, address) == 80);
    const PROC_PIDREGIONPATHINFO: c_int = 8;

    /// Bytes de archivos de modelo (`.gguf`) que el proceso tiene mapeados, recorriendo sus regiones.
    pub(super) fn mapped_models(pid: u32) -> u64 {
        let size = std::mem::size_of::<RegionWithPath>() as c_int;
        let mut addr = 0u64;
        let mut files: std::collections::BTreeMap<Vec<u8>, u64> = Default::default();
        for _ in 0..200_000 {
            // SAFETY: estructura de enteros y bytes: en ceros es válida.
            let mut r: RegionWithPath = unsafe { std::mem::zeroed() };
            // SAFETY: la región que empieza en `addr` o después, en un búfer del tamaño exacto.
            if unsafe { libc::proc_pidinfo(pid as c_int, PROC_PIDREGIONPATHINFO, addr, (&mut r as *mut RegionWithPath).cast(), size) } < size {
                break;
            }
            let path = &r.path[..r.path.iter().position(|b| *b == 0).unwrap_or(r.path.len())];
            if is_model_file(path) {
                *files.entry(path.to_vec()).or_default() += r.size;
            }
            let next = r.address.saturating_add(r.size);
            if next <= addr {
                break;
            }
            addr = next;
        }
        use std::os::unix::ffi::OsStrExt;
        files.iter().map(|(path, size)| size.saturating_sub(crate::gguf::on_disk_bytes(std::path::Path::new(std::ffi::OsStr::from_bytes(path))))).sum()
    }

    pub(super) fn is_model_file(path: &[u8]) -> bool {
        path.len() > 5 && path[path.len() - 5..].eq_ignore_ascii_case(b".gguf")
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn presupuesto_sin_metal() {
            let gb = |n: u64| n << 30;
            assert_eq!(budget_from_sysctl(gb(16), 0), Some(10922));
            assert_eq!(budget_from_sysctl(gb(32), 0), Some(21845));
            assert_eq!(budget_from_sysctl(gb(36), 0), Some(27648));
            assert_eq!(budget_from_sysctl(gb(48), 0), Some(36864));
            assert_eq!(budget_from_sysctl(gb(96), 0), Some(73728));
            // El límite del usuario manda, pero no pasa de la RAM.
            assert_eq!(budget_from_sysctl(gb(48), 40_000), Some(40_000));
            assert_eq!(budget_from_sysctl(gb(48), 60_000), Some(49152));
            assert_eq!(budget_from_sysctl(0, 0), None);
        }

        #[test]
        fn memoria_en_uso_de_ioreg() {
            let text = r#"+-o AGXAcceleratorG16X  <class AGXAcceleratorG16X>
    {
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=3699064832,"In use system memory"=1054965760}
    }"#;
            assert_eq!(parse_in_use(text), Some(1054965760));
            assert_eq!(parse_in_use(&format!("{text}\n{text}")), Some(2 * 1054965760));
            assert_eq!(parse_in_use("\"In use system memory (driver)\"=5"), None);
            assert_eq!(parse_in_use(""), None);
        }

        #[test]
        fn archivos_de_modelo() {
            assert!(is_model_file(b"/Users/x/modelos/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf"));
            assert!(is_model_file(b"/x/mmproj-F16.GGUF"));
            assert!(!is_model_file(b"/usr/lib/libSystem.B.dylib"));
            assert!(!is_model_file(b".gguf"));
            assert!(!is_model_file(b""));
        }

        /// Lo que dan las funciones en esta Mac, contra `sysctl` y Metal, y la memoria de procesos reales.
        #[test]
        fn memoria_real_en_esta_mac() {
            // Las VM de la CI no tienen GPU de verdad (Metal puede no responder).
            if std::env::var_os("CI").is_some() {
                eprintln!("memoria_real_en_esta_mac: omitida en la CI (sin GPU)");
                return;
            }
            let ram_mb = sysctl_u64("hw.memsize").unwrap() >> 20;
            let wired = sysctl_u64("iogpu.wired_limit_mb");
            let metal = metal_budget_mb();
            let regla = budget_from_sysctl(ram_mb << 20, wired.unwrap_or(0));
            let gpu = main_gpu().expect("presupuesto de la GPU");
            eprintln!("RAM {ram_mb} MB · iogpu.wired_limit_mb {wired:?} · Metal {metal:?} MB · regla {regla:?} MB · main_gpu {gpu:?} · dedicated_total_mb {:?}", dedicated_total_mb());
            assert_eq!(Some(gpu.dedicated_mb), dedicated_total_mb());
            assert!(gpu.dedicated_mb >= ram_mb / 2 && gpu.dedicated_mb <= ram_mb, "{gpu:?} con {ram_mb} MB de RAM");
            let (en_uso, _) = gpu_usage_mb(&gpu).expect("ioreg");
            eprintln!("en la GPU, todos los programas: {en_uso} MB");
            assert!(en_uso <= ram_mb);

            // Un proceso que reserva 256 MB y otro que casi no ocupa nada.
            let me = std::process::id();
            let mut grande = std::process::Command::new("/usr/bin/perl")
                .args(["-e", "$| = 1; $x = 'a' x (256 * 1024 * 1024); print qq(listo\\n); sleep 30"])
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            let mut chico = std::process::Command::new("/bin/sleep").arg("30").spawn().unwrap();
            let mut line = String::new();
            std::io::BufRead::read_line(&mut std::io::BufReader::new(grande.stdout.take().unwrap()), &mut line).unwrap();
            let hijos = children(me);
            let (g, _) = usage_mb(&[grande.id()]).unwrap();
            let (c, _) = usage_mb(&[chico.id()]).unwrap();
            let (ambos, _) = usage_mb(&[grande.id(), chico.id()]).unwrap();
            let _ = (grande.kill(), chico.kill(), grande.wait(), chico.wait());
            eprintln!("perl con 256 MB: {g} MB · sleep: {c} MB · ambos: {ambos} MB · hijos de la prueba: {hijos:?}");
            assert!(hijos.contains(&grande.id()) && hijos.contains(&chico.id()), "{hijos:?}");
            assert!((256..1024).contains(&g), "perl: {g} MB");
            assert!(c < 32, "sleep: {c} MB");
            // Cada cifra viene redondeada a MB: la suma puede diferir en 1.
            assert!(ambos.abs_diff(g + c) <= 1, "{ambos} MB juntos, {g} + {c} por separado");
            assert_eq!(usage_mb(&[]), Some((0, 0)));
            assert_eq!(usage_mb(&[grande.id()]), None, "un proceso que ya no existe");

            // Un archivo de modelo mapeado (como lo hace llama.cpp) cuenta entero.
            let file = std::env::temp_dir().join(format!("pilas-mem-{me}.gguf"));
            let f = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(true).open(&file).unwrap();
            f.set_len(64 << 20).unwrap();
            let antes = mapped_models(me);
            // SAFETY: mapeo de solo lectura de un archivo propio de 64 MB; se suelta abajo.
            let p = unsafe { libc::mmap(std::ptr::null_mut(), 64 << 20, libc::PROT_READ, libc::MAP_PRIVATE, std::os::fd::AsRawFd::as_raw_fd(&f), 0) };
            assert_ne!(p, libc::MAP_FAILED);
            let durante = mapped_models(me);
            // SAFETY: el mismo mapeo.
            unsafe { libc::munmap(p, 64 << 20) };
            let despues = mapped_models(me);
            drop(f);
            let _ = std::fs::remove_file(&file);
            eprintln!("modelo mapeado: antes {antes} · durante {durante} · después {despues} bytes");
            assert_eq!(durante - antes, 64 << 20);
            assert_eq!(despues, antes);
        }
    }
}

#[cfg(test)]
mod tests {
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSPasteboard, NSPasteboardWriting};
    use objc2_foundation::{NSArray, NSString, NSURL};

    /// A quién le da macOS los permisos, por la ruta del ejecutable responsable.
    #[test]
    fn nombre_de_la_app_que_recibe_los_permisos() {
        assert_eq!(super::app_name_of("/Applications/iTerm.app/Contents/MacOS/iTerm2").as_deref(), Some("iTerm"));
        assert_eq!(super::app_name_of("/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal").as_deref(), Some("Terminal"));
        assert_eq!(
            super::app_name_of("/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper").as_deref(),
            Some("Visual Studio Code")
        );
        assert_eq!(super::app_name_of("/Users/x/Dev/pilas/src-tauri/target/debug/pilas").as_deref(), Some("pilas"));
        assert_eq!(super::app_name_of(""), None);
        // Lo real en esta máquina: alguna app, sin diálogos.
        if let Some(name) = super::desktop_grantee() {
            assert!(!name.is_empty());
        }
    }

    #[test]
    fn se_sabe_cuanto_hace_que_nadie_la_usa() {
        // En la CI puede no haber sesión gráfica; en una Mac con sesión, un dato creíble.
        if std::env::var_os("CI").is_some() {
            return;
        }
        let d = super::idle().expect("CoreGraphics lo dice sin permisos");
        eprintln!("sin usar: {d:?}");
        assert!(d < std::time::Duration::from_secs(30 * 86_400), "{d:?}");
    }

    /// Un portapapeles propio (no el general ni el de arrastre) con lo que pondría Finder: archivos y
    /// carpetas como URL `file://`, más una web que no cuenta.
    #[test]
    fn rutas_de_lo_que_se_suelta() {
        // Los runners de la CI no siempre tienen sesión gráfica (el servidor de portapapeles).
        if std::env::var_os("CI").is_some() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("pilas-soltar-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("Carpeta con espacios")).unwrap();
        std::fs::write(dir.join("notas.txt"), "x").unwrap();
        let carpeta = dir.join("Carpeta con espacios").to_string_lossy().into_owned();
        let archivo = dir.join("notas.txt").to_string_lossy().into_owned();
        let urls = [
            NSURL::fileURLWithPath(&NSString::from_str(&carpeta)),
            NSURL::fileURLWithPath(&NSString::from_str(&archivo)),
            NSURL::URLWithString(&NSString::from_str("https://ejemplo.com/x")).unwrap(),
        ];
        let objects: Vec<_> = urls.into_iter().map(ProtocolObject::<dyn NSPasteboardWriting>::from_retained).collect();
        let pb = NSPasteboard::pasteboardWithUniqueName();
        pb.clearContents();
        assert!(pb.writeObjects(&NSArray::from_retained_slice(&objects)));
        let paths = super::file_paths(&pb);
        // SAFETY: `releaseGlobally` (void, sin argumentos) suelta el portapapeles propio.
        let _: () = unsafe { objc2::msg_send![&*pb, releaseGlobally] };
        let _ = std::fs::remove_dir_all(&dir);
        // macOS puede dar la ruta canónica (/private/var/… en vez de /var/…).
        let norm = |p: &str| p.trim_start_matches("/private").trim_end_matches('/').to_string();
        assert_eq!(paths.iter().map(|p| norm(p)).collect::<Vec<_>>(), [norm(&carpeta), norm(&archivo)]);
    }
}
