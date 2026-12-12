//! Vista previa de lo que crea una tarea (docs/UX-VISTA-PREVIA.md, fase 1).
//!
//! Protocolo propio `pilas-vista`: en Windows (WebView2) la ventana lo pide como
//! `http://pilas-vista.localhost/<ejecución>/<ruta dentro de su carpeta>`. Solo entrega archivos que
//! estén DENTRO de la carpeta de trabajo de esa ejecución (rutas resueltas en disco: nada de `..` ni
//! enlaces hacia fuera). Así una página con sus CSS, imágenes y `.js` relativos se ve tal cual.
//!
//! La página corre en un `<iframe sandbox="allow-scripts …">` SIN `allow-same-origin` (Preview.tsx):
//! su origen es opaco, no llega a Pilas ni a sus comandos. A las páginas HTML se les antepone un script
//! mínimo que avisa al panel de sus errores de consola por `postMessage` (sin darle acceso a nada).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::http::{Request, Response, StatusCode};
use tauri::Manager;

pub const SCHEME: &str = "pilas-vista";

/// Lo que se antepone a cada página: sus errores llegan al panel (Preview.tsx los cuenta).
const SPY: &str = r#"<script>(function(){var s=function(m,l){try{parent.postMessage({pilasVista:1,msg:String(m),line:l||0},"*")}catch(e){}};addEventListener("error",function(e){s(e.message,e.lineno)});addEventListener("unhandledrejection",function(e){s("Promesa rechazada: "+(e.reason&&e.reason.message||e.reason))});var ce=console.error;console.error=function(){s([].slice.call(arguments).join(" "));return ce.apply(console,arguments)}})()</script>"#;

/// `%20` y compañía → texto (las rutas llegan codificadas por segmento).
fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `/<run>/<a>/<b.html>` → (run, ruta relativa). La consulta (`?v=…`) se ignora.
fn split(path: &str) -> Option<(String, String)> {
    let path = path.split(['?', '#']).next().unwrap_or("");
    let mut it = path.trim_start_matches('/').splitn(2, '/');
    let run = decode(it.next()?);
    let rel = decode(it.next().unwrap_or(""));
    (!run.is_empty() && !rel.is_empty()).then_some((run, rel))
}

/// La ruta pedida, si existe y queda dentro de `root` (resueltas en disco las dos).
pub fn resolve(root: &Path, rel: &str) -> Option<PathBuf> {
    let rel = rel.replace('\\', "/");
    if rel.split('/').any(|s| s == "..") || Path::new(&rel).is_absolute() || rel.contains(':') {
        return None;
    }
    let root = std::fs::canonicalize(root).ok()?;
    let target = std::fs::canonicalize(root.join(&rel)).ok()?;
    (target.starts_with(&root) && target.is_file()).then_some(target)
}

fn mime(p: &Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("json") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("md" | "txt" | "csv") => "text/plain; charset=utf-8",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("pdf") => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// Antepone el espía de errores: justo después de `<head …>` o, si no hay, al principio.
pub fn with_spy(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    if let Some(i) = lower.find("<head") {
        if let Some(j) = lower[i..].find('>') {
            let at = i + j + 1;
            return format!("{}{SPY}{}", &html[..at], &html[at..]);
        }
    }
    format!("{SPY}{html}")
}

fn reply(status: StatusCode, mime: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", mime)
        .header("Cache-Control", "no-store")
        // La ventana lee el texto de un archivo (pestaña «Código») con fetch desde su propio origen.
        .header("Access-Control-Allow-Origin", "*")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// La carpeta de trabajo de una ejecución.
fn root_of(db: &crate::db::Db, run: &str) -> Option<PathBuf> {
    db.run_get(run).ok().flatten().map(|r| PathBuf::from(r.cwd)).filter(|p| !p.as_os_str().is_empty())
}

fn serve(db: &crate::db::Db, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let Some((run, rel)) = split(req.uri().path()) else {
        return reply(StatusCode::BAD_REQUEST, "text/plain", b"ruta incompleta".to_vec());
    };
    let Some(root) = root_of(db, &run) else {
        return reply(StatusCode::NOT_FOUND, "text/plain", b"no conozco esa tarea".to_vec());
    };
    let Some(path) = resolve(&root, &rel) else {
        return reply(StatusCode::NOT_FOUND, "text/plain", "no existe o queda fuera de la carpeta de la tarea".as_bytes().to_vec());
    };
    match std::fs::read(&path) {
        Ok(bytes) => {
            let m = mime(&path);
            // `?raw=1`: el texto tal cual (pestaña «Código»), sin el espía de errores.
            let raw = req.uri().query().is_some_and(|q| q.split('&').any(|p| p == "raw=1"));
            if m.starts_with("text/html") && !raw {
                reply(StatusCode::OK, m, with_spy(&String::from_utf8_lossy(&bytes)).into_bytes())
            } else {
                reply(StatusCode::OK, m, bytes)
            }
        }
        Err(e) => reply(StatusCode::NOT_FOUND, "text/plain", e.to_string().into_bytes()),
    }
}

/// Registra el protocolo en el constructor de Tauri (lib.rs). Lee del disco en otro hilo.
pub fn register<R: tauri::Runtime>(b: tauri::Builder<R>) -> tauri::Builder<R> {
    b.register_asynchronous_uri_scheme_protocol(SCHEME, |ctx, req, responder| {
        let Some(db) = ctx.app_handle().try_state::<Arc<crate::db::Db>>().map(|s| s.inner().clone()) else {
            responder.respond(reply(StatusCode::SERVICE_UNAVAILABLE, "text/plain", b"Pilas no ha terminado de abrir".to_vec()));
            return;
        };
        std::thread::spawn(move || responder.respond(serve(&db, &req)));
    })
}

/// «Abrir en el navegador»: el archivo de la tarea con el programa de Windows para ese tipo.
#[tauri::command]
pub fn preview_open(app: tauri::AppHandle, db: tauri::State<'_, Arc<crate::db::Db>>, run_id: String, rel: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let root = root_of(&db, &run_id).ok_or("no conozco esa tarea")?;
    let path = resolve(&root, &rel).ok_or("ese archivo ya no existe o queda fuera de la carpeta de la tarea")?;
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|e| format!("no pude abrirlo: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rutas_y_limites() {
        assert_eq!(split("/r-1/docs/a%20b.html?v=3"), Some(("r-1".into(), "docs/a b.html".into())));
        assert_eq!(split("/r-1/"), None);
        assert_eq!(decode("%C3%B1"), "ñ");
        let dir = std::env::temp_dir().join(format!("pilas-vista-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("docs")).unwrap();
        std::fs::write(dir.join("docs").join("a.html"), "<html><head><title>x</title></head></html>").unwrap();
        std::fs::write(std::env::temp_dir().join("pilas-vista-fuera.txt"), "secreto").unwrap();
        assert!(resolve(&dir, "docs/a.html").is_some());
        assert!(resolve(&dir, "docs\\a.html").is_some());
        assert!(resolve(&dir, "../pilas-vista-fuera.txt").is_none(), "nada fuera de la carpeta");
        assert!(resolve(&dir, "C:/Windows/win.ini").is_none());
        assert!(resolve(&dir, "docs").is_none(), "una carpeta no es un archivo");
        assert!(resolve(&dir, "docs/no-existe.html").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn espia_de_errores() {
        let h = with_spy("<!DOCTYPE html><HTML><Head lang=\"es\"><title>x</title></head></html>");
        assert!(h.starts_with("<!DOCTYPE html><HTML><Head lang=\"es\"><script>"), "{h}");
        assert!(with_spy("<p>sin head</p>").starts_with("<script>"));
    }
}
