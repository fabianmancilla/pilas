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

/// «Mostrar en carpeta»: Finder con el archivo marcado.
pub fn reveal(p: &Path) -> Result<(), String> {
    std::process::Command::new("open").arg("-R").arg(p).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// Clic en el ícono del Dock con la ventana oculta (cerrar la oculta: las tareas siguen).
pub fn reopened(event: &tauri::RunEvent) -> bool {
    matches!(event, tauri::RunEvent::Reopen { .. })
}

// ── Motor local ────────────────────────────────────────────────────────────────────────────────────────

/// Lo que dice al terminar bien.
pub const ENGINE_READY: &str = "Motor listo: llama.cpp oficial con Metal y huella SHA-256 correcta.";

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
/// la barra en modo claro y oscuro. Sacado de `icons/icon.png` (lo claro del logo → negro, el azul →
/// transparente); si cambia el logo, hay que volver a generarlo.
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

#[cfg(test)]
mod tests {
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSPasteboard, NSPasteboardWriting};
    use objc2_foundation::{NSArray, NSString, NSURL};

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
