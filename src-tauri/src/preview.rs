//! Vista previa de lo que crea una tarea (docs/UX-VISTA-PREVIA.md, fase 1).
//!
//! Protocolo propio `pilas-vista`: en Windows (WebView2) la ventana lo pide como
//! `http://pilas-vista.localhost/<ejecución>/<ruta dentro de su carpeta>` y en macOS (WKWebView) como
//! `pilas-vista://localhost/…` (creations.ts › vistaOrigin). Solo entrega archivos que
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

/// `canonicalize` en Windows da rutas `\\?\C:\…`, que Office (y otros programas) no abren.
fn plain(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p.to_path_buf()
    }
}

pub(crate) fn mime(p: &Path) -> &'static str {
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

/// El archivo de `rel` y la carpeta desde la que se trabaja con él: dentro de la carpeta de la tarea,
/// o uno de fuera ya aprobado para esa ejecución (`__ver/…`, visor.rs).
fn file_of(db: &crate::db::Db, run: &str, rel: &str) -> Result<(PathBuf, PathBuf), String> {
    if let Some(rest) = rel.strip_prefix(crate::visor::PREFIX) {
        let p = crate::visor::locate(run, rest).ok_or("ese archivo ya no existe o no apareció en esta conversación")?;
        let dir = p.parent().map(Path::to_path_buf).unwrap_or_default();
        return Ok((dir, p));
    }
    let root = root_of(db, run).ok_or("no conozco esa tarea")?;
    let p = resolve(&root, rel).ok_or("ese archivo ya no existe o queda fuera de la carpeta de la tarea")?;
    Ok((root, p))
}

fn serve(db: &crate::db::Db, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let Some((run, rel)) = split(req.uri().path()) else {
        return reply(StatusCode::BAD_REQUEST, "text/plain", b"ruta incompleta".to_vec());
    };
    // Un archivo de fuera de la carpeta que apareció en la conversación (visor.rs: permiso por ejecución).
    if let Some(rest) = rel.strip_prefix(crate::visor::PREFIX) {
        let raw = req.uri().query().is_some_and(|q| q.split('&').any(|p| p == "raw=1"));
        let origin = req.headers().get("Origin").and_then(|o| o.to_str().ok());
        return crate::visor::respond(&run, rest, raw, origin);
    }
    // Las páginas que dibujó Office (preview_office) viven en la caché, no en la carpeta de la tarea.
    if let Some(rest) = rel.strip_prefix(RENDER_PREFIX) {
        return match resolve(&render_root().join(safe_seg(&run)), rest) {
            Some(p) => match std::fs::read(&p) {
                // La vista de Quick Look (macOS) trae ancho fijo (diapositivas de 960 px): se ajusta al panel.
                Ok(b) if rest.ends_with("/ql/Preview.html") => reply(StatusCode::OK, mime(&p), [b.as_slice(), QL_FIT.as_bytes()].concat()),
                Ok(b) => reply(StatusCode::OK, mime(&p), b),
                Err(e) => reply(StatusCode::NOT_FOUND, "text/plain", e.to_string().into_bytes()),
            },
            None => reply(StatusCode::NOT_FOUND, "text/plain", b"no hay esa pagina".to_vec()),
        };
    }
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

// ── Archivos de Office (docs/UX-VISTA-PREVIA.md §11) ────────────────────────────────────────────
// PowerPoint, Word y Excel no se ven en un navegador: el Office instalado (Windows: COM; Mac: Office
// para Mac por AppleScript, docs/OFFICE.md) los exporta a páginas PNG
// con el mismo lanzador que usa el modelo (engine/skills/office/run.mjs office_render). Caché por
// archivo + fecha + tamaño en <datos>/vista/<ejecución>/<huella>/; una conversión a la vez (PowerPoint
// solo admite una instancia y Office es pesado); el proceso queda atado al Job de Pilas.

const RENDER_PREFIX: &str = "__office/";
/// Encoge la vista de Quick Look al ancho del panel (nunca la agranda).
const QL_FIT: &str = "<script>(function(){function f(){var b=document.body;if(!b)return;b.style.zoom='';var w=b.scrollWidth;if(w>innerWidth)b.style.zoom=String(innerWidth/w);}addEventListener('load',f);addEventListener('resize',f);})();</script>";
static RENDERING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// `~/.pilas/vista` (o junto a `PILAS_DB` en una Pilas de prueba).
fn render_root() -> PathBuf {
    let base = std::env::var_os("PILAS_DB")
        .and_then(|db| Path::new(&db).parent().map(Path::to_path_buf))
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_default().join(".pilas"));
    base.join("vista")
}

/// Un id de ejecución como nombre de carpeta (sin separadores ni `..`).
fn safe_seg(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

#[derive(serde::Serialize)]
pub struct OfficePages {
    /// Ruta para `previewUrl` (`__office/<huella>/page-N.png`), una por página.
    pages: Vec<String>,
    /// Solo macOS sin Office: la vista de Quick Look con todo el documento (`__office/<huella>/ql/Preview.html`).
    html: Option<String>,
    /// El aviso cuando lo dibujó Quick Look y no Office («Vista simplificada de macOS…»).
    note: Option<String>,
}

fn pages_in(dir: &Path, key: &str) -> Vec<String> {
    let mut n: Vec<(u32, String)> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .filter_map(|e| {
                    let f = e.file_name().to_string_lossy().to_string();
                    let i = f.strip_prefix("page-")?.strip_suffix(".png")?.parse().ok()?;
                    Some((i, format!("{RENDER_PREFIX}{key}/{f}")))
                })
                .collect()
        })
        .unwrap_or_default();
    n.sort();
    n.into_iter().map(|(_, s)| s).collect()
}

/// Lo que hay en la caché de un archivo: las páginas de Office o lo que dejó Quick Look.
fn shown(dir: &Path, key: &str) -> OfficePages {
    OfficePages {
        pages: pages_in(dir, key),
        html: dir.join("ql").join("Preview.html").is_file().then(|| format!("{RENDER_PREFIX}{key}/ql/Preview.html")),
        note: std::fs::read_to_string(dir.join("nota.txt")).ok().filter(|n| !n.is_empty()),
    }
}

/// Borra lo que lleva más de 7 días en la caché (se llama antes de cada conversión).
fn prune_renders() {
    let week = std::time::Duration::from_secs(7 * 24 * 3600);
    for run in std::fs::read_dir(render_root()).into_iter().flatten().flatten() {
        for entry in std::fs::read_dir(run.path()).into_iter().flatten().flatten() {
            let old = entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|e| e > week);
            if old {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
        let _ = std::fs::remove_dir(run.path()); // solo si quedó vacía
    }
}

#[tauri::command]
pub async fn preview_office(db: tauri::State<'_, Arc<crate::db::Db>>, run_id: String, rel: String) -> Result<OfficePages, String> {
    use std::hash::{Hash, Hasher};
    let (root, path) = file_of(&db, &run_id, &rel)?;
    let path = plain(&path);
    let meta = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    (rel.to_lowercase(), meta.len(), meta.modified().ok()).hash(&mut h);
    let key = format!("{:016x}", h.finish());
    let dir = render_root().join(safe_seg(&run_id)).join(&key);
    let apps = office_apps();
    if fresh(&dir, &path, &apps) {
        return Ok(shown(&dir, &key));
    }
    let _turn = RENDERING.lock().await;
    if fresh(&dir, &path, &apps) {
        return Ok(shown(&dir, &key));
    }
    prune_renders();
    render(&root, &path, &dir, &key, &apps).await
}

/// ¿Sirve lo que ya está en la caché? Lo de Office, siempre. Lo de Quick Look (macOS) mientras siga
/// faltando la app, o unos minutos si fue Office el que falló (para reintentar tras dar el permiso).
fn fresh(dir: &Path, path: &Path, apps: &[PathBuf]) -> bool {
    if !dir.join("listo").is_file() {
        return false;
    }
    match std::fs::read_to_string(dir.join("quicklook")).as_deref() {
        Err(_) => true,
        Ok("falta") => missing_app(path, apps).is_some(),
        Ok(_) => dir.join("quicklook").metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|e| e.as_secs() < 600),
    }
}

/// Por qué Office no lo dibujó.
enum NoOffice {
    /// Falta la app (el «reason» del lanzador, p. ej. «Microsoft Word is not installed»).
    Missing(Option<String>),
    /// Office lo intentó y falló, o tardó demasiado (el mensaje para el panel).
    Failed(String),
}

impl NoOffice {
    fn message(&self) -> String {
        match self {
            NoOffice::Missing(r) => missing_office(r.as_deref()),
            NoOffice::Failed(m) => m.clone(),
        }
    }
}

/// Dibuja el archivo en `dir` (la caché): con Office y, en macOS, si no se puede, con Quick Look.
async fn render(root: &Path, path: &Path, dir: &Path, key: &str, apps: &[PathBuf]) -> Result<OfficePages, String> {
    let tmp = dir.with_extension(format!("tmp{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    // Sin la app (solo macOS lo sabe de antemano) ni se lanza Office: directo a Quick Look.
    let office = match missing_app(path, apps) {
        Some(app) => Err(NoOffice::Missing(Some(format!("{app} is not installed")))),
        None => office_render(root, path, &tmp).await,
    };
    if let Err(why) = office {
        #[cfg(target_os = "macos")]
        if let Some(note) = quicklook::fallback(path, &tmp, &why).await {
            let mark = if matches!(why, NoOffice::Missing(_)) { "falta" } else { "fallo" };
            let _ = std::fs::write(tmp.join("nota.txt"), note);
            let _ = std::fs::write(tmp.join("quicklook"), mark);
            return publish(&tmp, dir, key);
        }
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(why.message());
    }
    // El PDF intermedio sobra.
    for e in std::fs::read_dir(&tmp).into_iter().flatten().flatten() {
        if e.path().extension().is_some_and(|x| x == "pdf") {
            let _ = std::fs::remove_file(e.path());
        }
    }
    publish(&tmp, dir, key)
}

/// La carpeta temporal pasa a ser la de la caché.
fn publish(tmp: &Path, dir: &Path, key: &str) -> Result<OfficePages, String> {
    std::fs::write(tmp.join("listo"), b"").map_err(|e| e.to_string())?;
    let _ = std::fs::remove_dir_all(dir);
    std::fs::rename(tmp, dir).map_err(|e| e.to_string())?;
    Ok(shown(dir, key))
}

/// Office exporta las páginas a `tmp` con el lanzador del modelo (run.mjs office_render).
async fn office_render(root: &Path, path: &Path, tmp: &Path) -> Result<(), NoOffice> {
    let runner = crate::pi::engine_dir().join("skills").join("office").join("run.mjs");
    let node = std::env::var("PILAS_NODE").unwrap_or_else(|_| "node".into());
    let mut cmd = tokio::process::Command::new(node);
    cmd.arg(&runner)
        .args(["office_render"])
        .arg(path)
        .arg("--out")
        .arg(tmp)
        .args(["--width", "1280"])
        .current_dir(root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    crate::platform::prepare(&mut cmd);
    let child = cmd.spawn().map_err(|e| NoOffice::Failed(format!("no pude lanzar Node: {e}")))?;
    crate::platform::tie(&child);
    let out = tokio::time::timeout(std::time::Duration::from_secs(300), child.wait_with_output())
        .await
        .map_err(|_| NoOffice::Failed("Office tardó más de 5 minutos en abrirlo".to_string()))?
        .map_err(|e| NoOffice::Failed(e.to_string()))?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let line = stdout.lines().rev().find(|l| l.trim_start().starts_with('{')).unwrap_or("");
    let v: serde_json::Value = serde_json::from_str(line.trim()).unwrap_or_default();
    if v.get("rendered").and_then(|r| r.as_bool()) == Some(false) {
        return Err(NoOffice::Missing(v.get("reason").and_then(|r| r.as_str()).map(str::to_string)));
    }
    if !out.status.success() || v.get("ok").and_then(|r| r.as_bool()) != Some(true) {
        let err = String::from_utf8_lossy(&out.stderr);
        let msg = serde_json::from_str::<serde_json::Value>(err.lines().rev().find(|l| l.starts_with('{')).unwrap_or(""))
            .ok()
            .and_then(|e| e.get("error").and_then(|m| m.as_str()).map(str::to_string))
            .unwrap_or_else(|| err.trim().chars().rev().take(300).collect::<String>().chars().rev().collect());
        return Err(NoOffice::Failed(format!("Office no pudo abrirlo: {msg}")));
    }
    Ok(())
}

/// Sin Office para este archivo. En Mac, office_render dice qué app falta («Microsoft PowerPoint is not
/// installed»); en Windows dice «Microsoft Office…» y el mensaje queda como siempre.
fn missing_office(reason: Option<&str>) -> String {
    match reason.and_then(|r| r.strip_suffix(" is not installed")) {
        Some(app) if app != "Microsoft Office" && app.starts_with("Microsoft ") => format!("para ver este archivo hace falta {app} instalado"),
        _ => "para ver archivos de Office hace falta Microsoft Office instalado".into(),
    }
}

/// La app de Office para Mac que abre este archivo (la misma tabla que office_mac.py › KIND_BY_EXT).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn mac_app_for(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "xlsx" | "xlsm" | "xls" | "csv" => Some("Microsoft Excel"),
        "docx" | "docm" | "doc" | "rtf" | "odt" => Some("Microsoft Word"),
        "pptx" | "pptm" | "ppt" | "odp" => Some("Microsoft PowerPoint"),
        _ => None,
    }
}

/// Dónde buscar las apps de Office para Mac (como office_mac.py: PILAS_OFFICE=0 hace como si no hubiera;
/// PILAS_OFFICE_MAC_APPS cambia las carpetas, para pruebas). En Windows no se mira: lo decide el lanzador.
#[cfg(target_os = "macos")]
fn office_apps() -> Vec<PathBuf> {
    if std::env::var("PILAS_OFFICE").as_deref() == Ok("0") {
        return Vec::new();
    }
    if let Some(v) = std::env::var_os("PILAS_OFFICE_MAC_APPS") {
        return std::env::split_paths(&v).filter(|p| !p.as_os_str().is_empty()).collect();
    }
    vec![PathBuf::from("/Applications"), dirs::home_dir().unwrap_or_default().join("Applications")]
}

#[cfg(not(target_os = "macos"))]
fn office_apps() -> Vec<PathBuf> {
    Vec::new()
}

/// macOS: la app de Office que falta para este archivo (solo mira la carpeta: no abre nada ni pide permisos).
#[cfg(target_os = "macos")]
fn missing_app(path: &Path, apps: &[PathBuf]) -> Option<&'static str> {
    let app = mac_app_for(path)?;
    (!apps.iter().any(|d| d.join(format!("{app}.app")).join("Contents").join("Info.plist").is_file())).then_some(app)
}

/// Windows: el lanzador decide (Office por COM, como siempre).
#[cfg(not(target_os = "macos"))]
fn missing_app(_path: &Path, _apps: &[PathBuf]) -> Option<&'static str> {
    None
}

/// Respaldo de macOS cuando Office no puede: Quick Look (`qlmanage`, viene con el sistema; no es
/// AppleScript ni pide permisos). `qlmanage -p` deja la vista completa en HTML (todas las páginas, hojas
/// o diapositivas, con formato simplificado); si no sale, `-t` da la miniatura de la primera página.
#[cfg(target_os = "macos")]
mod quicklook {
    use super::{mac_app_for, NoOffice};
    use std::path::{Path, PathBuf};
    use std::time::Duration;

    const QLMANAGE: &str = "/usr/bin/qlmanage";
    const LIMIT: Duration = Duration::from_secs(30);
    /// La miniatura casi nunca sale si la vista no salió (mismo lector de Office) y entonces `qlmanage -t`
    /// se queda colgado: se espera menos.
    const THUMB_LIMIT: Duration = Duration::from_secs(10);

    /// Quick Look a `out` y el aviso para el panel; None si tampoco pudo (queda el error de Office).
    pub(super) async fn fallback(src: &Path, out: &Path, why: &NoOffice) -> Option<String> {
        match render(src, out).await {
            Ok(whole) => Some(note(mac_app_for(src).unwrap_or("Microsoft Office"), why, whole)),
            Err(e) => {
                eprintln!("[pilas] Quick Look no pudo con {}: {e}", src.display());
                None
            }
        }
    }

    pub(super) fn note(app: &str, why: &NoOffice, whole: bool) -> String {
        let what = if whole { "Vista simplificada de macOS: el formato puede no ser exacto." } else { "Vista simplificada de macOS (solo la primera página)." };
        match why {
            NoOffice::Missing(_) => format!("{what} Para verlo tal cual hace falta {app}."),
            NoOffice::Failed(m) => {
                let m: String = m.chars().take(160).collect();
                format!("{what} Para verlo tal cual, ábrelo con la app ({m}).")
            }
        }
    }

    /// `out/ql/Preview.html` (+ adjuntos) → Ok(true); `out/page-1.png` → Ok(false).
    pub(super) async fn render(src: &Path, out: &Path) -> Result<bool, String> {
        let work = out.join("ql-tmp");
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).map_err(|e| e.to_string())?;
        let r = render_in(src, out, &work).await;
        let _ = std::fs::remove_dir_all(&work);
        r
    }

    async fn render_in(src: &Path, out: &Path, work: &Path) -> Result<bool, String> {
        if let Some(bundle) = preview(src, &work.join("p")).await? {
            std::fs::rename(bundle, out.join("ql")).map_err(|e| e.to_string())?;
            return Ok(true);
        }
        // Quick Look no abre las presentaciones con notas del orador que hace python-pptx (OfficeImport
        // da -1); sin las notas sí, con todas las diapositivas.
        if is_pptx(src) {
            if let Some(copy) = without_notes(src, &work.join("sin-notas")).await {
                if let Some(bundle) = preview(&copy, &work.join("p2")).await? {
                    std::fs::rename(bundle, out.join("ql")).map_err(|e| e.to_string())?;
                    return Ok(true);
                }
            }
        }
        let t = work.join("t");
        std::fs::create_dir_all(&t).map_err(|e| e.to_string())?;
        qlmanage(&["-t".as_ref(), "-s".as_ref(), "1400".as_ref(), "-o".as_ref(), t.as_os_str(), src.as_os_str()], THUMB_LIMIT).await?;
        let png = std::fs::read_dir(&t).into_iter().flatten().flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|x| x == "png"));
        match png {
            Some(p) => std::fs::rename(p, out.join("page-1.png")).map(|_| false).map_err(|e| e.to_string()),
            None => Err("Quick Look no produjo vista ni miniatura".into()),
        }
    }

    fn is_pptx(p: &Path) -> bool {
        p.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("pptx") || e.eq_ignore_ascii_case("pptm"))
    }

    /// `qlmanage -p -o dir`: la carpeta `<nombre>.qlpreview` si trae Preview.html.
    async fn preview(src: &Path, dir: &Path) -> Result<Option<PathBuf>, String> {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        qlmanage(&["-p".as_ref(), "-o".as_ref(), dir.as_os_str(), src.as_os_str()], LIMIT).await?;
        let found = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).find(|p| p.join("Preview.html").is_file());
        Ok(found)
    }

    /// Una copia (mismo nombre, en `dir`) sin `ppt/notesSlides/*`, con el `zip` del sistema.
    async fn without_notes(src: &Path, dir: &Path) -> Option<PathBuf> {
        std::fs::create_dir_all(dir).ok()?;
        let copy = dir.join(src.file_name()?);
        std::fs::copy(src, &copy).ok()?;
        let mut cmd = tokio::process::Command::new("/usr/bin/zip");
        cmd.args(["-q", "-d"]).arg(&copy).arg("ppt/notesSlides/*");
        run(cmd, LIMIT).await.ok().map(|_| copy)
    }

    /// `qlmanage` sale con 0 aunque no produzca nada: lo que cuenta es lo que deja en la carpeta.
    async fn qlmanage(args: &[&std::ffi::OsStr], limit: Duration) -> Result<(), String> {
        let mut cmd = tokio::process::Command::new(QLMANAGE);
        cmd.args(args);
        run(cmd, limit).await
    }

    /// Sin consola, atado a Pilas y con tiempo máximo (al pasarse se mata: no quedan procesos).
    async fn run(mut cmd: tokio::process::Command, limit: Duration) -> Result<(), String> {
        cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true);
        crate::platform::prepare(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        crate::platform::tie(&child);
        match tokio::time::timeout(limit, child.wait()).await {
            Ok(Ok(st)) if st.success() => Ok(()),
            Ok(Ok(st)) => Err(format!("terminó con {st}")),
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => {
                let _ = child.kill().await;
                Err(format!("tardó más de {} s", limit.as_secs()))
            }
        }
    }
}

/// «Abrir en el navegador»: el archivo de la tarea con el programa de Windows para ese tipo.
#[tauri::command]
pub fn preview_open(app: tauri::AppHandle, db: tauri::State<'_, Arc<crate::db::Db>>, run_id: String, rel: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let path = plain(&file_of(&db, &run_id, &rel)?.1);
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|e| format!("no pude abrirlo: {e}"))
}

/// «Mostrar en Finder / en el Explorador»: la carpeta del archivo, con él seleccionado.
#[tauri::command]
pub fn preview_reveal(app: tauri::AppHandle, db: tauri::State<'_, Arc<crate::db::Db>>, run_id: String, rel: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let path = plain(&file_of(&db, &run_id, &rel)?.1);
    app.opener().reveal_item_in_dir(&path).map_err(|e| format!("no pude mostrarlo: {e}"))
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
        assert_eq!(safe_seg("r-1/../x"), "r-1____x");
        assert_eq!(missing_office(Some("Microsoft Office is not installed")), "para ver archivos de Office hace falta Microsoft Office instalado");
        assert_eq!(missing_office(None), "para ver archivos de Office hace falta Microsoft Office instalado");
        assert_eq!(missing_office(Some("Microsoft PowerPoint is not installed")), "para ver este archivo hace falta Microsoft PowerPoint instalado");
        assert_eq!(plain(Path::new(r"\\?\C:\a\b.pptx")), PathBuf::from(r"C:\a\b.pptx"));
        assert_eq!(plain(Path::new(r"\\?\UNC\srv\c\d.docx")), PathBuf::from(r"\\srv\c\d.docx"));
        assert!(!plain(&resolve(&dir, "docs/a.html").unwrap()).to_string_lossy().starts_with(r"\\?"));
        std::fs::write(dir.join("page-2.png"), b"x").unwrap();
        std::fs::write(dir.join("page-10.png"), b"x").unwrap();
        std::fs::write(dir.join("page-1.png"), b"x").unwrap();
        assert_eq!(pages_in(&dir, "k"), vec!["__office/k/page-1.png", "__office/k/page-2.png", "__office/k/page-10.png"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// macOS sin Word: un .docx real lo dibuja Quick Look (todo el documento en HTML) en la caché, con el
    /// aviso; sin lanzar Office (la falta de la app se inyecta con una carpeta de apps vacía).
    #[cfg(target_os = "macos")]
    #[test]
    fn quick_look_sin_office_docx() {
        let base = std::env::temp_dir().join(format!("pilas-ql-docx-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (apps, cache) = (base.join("apps"), base.join("cache").join("k"));
        std::fs::create_dir_all(&apps).unwrap();
        std::fs::write(base.join("s.html"), "<h1>Informe trimestral</h1><p>Hola <b>Fabian</b></p><p style='page-break-before:always'>Segunda hoja</p>").unwrap();
        let st = std::process::Command::new("/usr/bin/textutil").args(["-convert", "docx", "-output"]).arg(base.join("informe.docx")).arg(base.join("s.html")).status().unwrap();
        assert!(st.success());
        let docx = base.join("informe.docx");
        let rt = tokio::runtime::Runtime::new().unwrap();
        let got = rt.block_on(render(&base, &docx, &cache, "k", &[apps.clone()])).expect("Quick Look debió dibujarlo");
        assert_eq!(got.html.as_deref(), Some("__office/k/ql/Preview.html"));
        let html = std::fs::read_to_string(cache.join("ql").join("Preview.html")).unwrap();
        assert!(html.contains("Informe trimestral") && html.contains("Segunda hoja"), "todo el documento: {html}");
        let note = got.note.unwrap();
        assert!(note.starts_with("Vista simplificada de macOS") && note.contains("Microsoft Word"), "{note}");
        assert!(fresh(&cache, &docx, &[apps.clone()]), "sigue sin Word: vale la caché");
        // Con Word instalado ya no vale: se vuelve a intentar con Office.
        let word = apps.join("Microsoft Word.app").join("Contents");
        std::fs::create_dir_all(&word).unwrap();
        std::fs::write(word.join("Info.plist"), "").unwrap();
        assert!(!fresh(&cache, &docx, &[apps.clone()]));
        assert!(!base.join("cache").read_dir().unwrap().any(|e| e.unwrap().file_name().to_string_lossy().contains("tmp")), "sin carpetas a medias");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Quick Look no abre una presentación con notas del orador hecha con python-pptx (lo que genera el
    /// skill de Office): sin las notas sí, con sus diapositivas.
    #[cfg(target_os = "macos")]
    #[test]
    fn quick_look_pptx_con_notas() {
        let base = std::env::temp_dir().join(format!("pilas-ql-pptx-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let deck = base.join("con-notas.pptx");
        std::fs::write(&deck, include_bytes!("../tests/fixtures/notas-del-orador.pptx")).unwrap();
        let out = base.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let rt = tokio::runtime::Runtime::new().unwrap();
        assert_eq!(rt.block_on(quicklook::render(&deck, &out)), Ok(true));
        let html = std::fs::read_to_string(out.join("ql").join("Preview.html")).unwrap();
        assert!(html.contains("Con notas"), "{html}");
        assert!(!out.join("ql-tmp").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn aviso_de_quick_look() {
        let n = quicklook::note("Microsoft Excel", &NoOffice::Failed("Office no pudo abrirlo: sin permiso".into()), false);
        assert_eq!(n, "Vista simplificada de macOS (solo la primera página). Para verlo tal cual, ábrelo con la app (Office no pudo abrirlo: sin permiso).");
        assert_eq!(mac_app_for(Path::new("a/B.PPTX")), Some("Microsoft PowerPoint"));
        assert_eq!(missing_app(Path::new("x.txt"), &[]), None, "lo que no es de Office lo decide el lanzador");
    }

    #[test]
    fn espia_de_errores() {
        let h = with_spy("<!DOCTYPE html><HTML><Head lang=\"es\"><title>x</title></head></html>");
        assert!(h.starts_with("<!DOCTYPE html><HTML><Head lang=\"es\"><script>"), "{h}");
        assert!(with_spy("<p>sin head</p>").starts_with("<script>"));
    }
}
