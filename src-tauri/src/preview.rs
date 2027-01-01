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
//!
//! Cada marco tiene su propia dirección (`pilas-vista://<marco>.localhost/…`, SafeFrame.tsx) y así su propio
//! proceso: si una página se traba, no arrastra a la ventana ni a las demás (platform/vista_macos.rs).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::http::{Request, Response, StatusCode};
use tauri::Manager;

pub const SCHEME: &str = "pilas-vista";

/// Lo que se antepone a cada página: sus errores llegan al panel (Preview.tsx los cuenta) y, cuando el
/// panel lo pide (`{pilasSenalar:true}`), «Señalar»: marca el elemento bajo el ratón y al hacer clic manda
/// su selector y su texto (`picked`), sin que la página reciba ese clic; Esc lo cancela (`pickEnd`).
/// Contesta los latidos del panel (`{pilasPulso:1}` → `pulso`): si deja de hacerlo, se trabó. Un `alert`
/// también la detiene, pero espera a la persona (`espera`).
/// Solo habla con `parent` por `postMessage`: no le da a la página acceso a nada.
const SPY: &str = r##"<script>(function(){var P=function(o){try{o.pilasVista=1;parent.postMessage(o,"*")}catch(e){}};var s=function(m,l){P({msg:String(m),line:l||0})};addEventListener("error",function(e){s(e.message,e.lineno)});addEventListener("unhandledrejection",function(e){s("Promesa rechazada: "+(e.reason&&e.reason.message||e.reason))});var ce=console.error;console.error=function(){s([].slice.call(arguments).join(" "));return ce.apply(console,arguments)};var on=0,box=null,cur=null,R=document.documentElement;function sel(el){var p=[];while(el&&el.nodeType===1&&el!==R&&p.length<5){if(el.id&&/^[A-Za-z][\w-]*$/.test(el.id)){p.unshift("#"+el.id);break}var t=el.tagName.toLowerCase(),c=[].slice.call(el.classList||[]).filter(function(x){return/^[A-Za-z_][\w-]*$/.test(x)}).slice(0,2),q=t+(c.length?"."+c.join("."):""),par=el.parentElement;if(par&&t!=="body"){var same=[].filter.call(par.children,function(x){return x.tagName===el.tagName});if(same.length>1)q+=":nth-of-type("+(same.indexOf(el)+1)+")"}p.unshift(q);if(t==="body")break;el=par}return p.join(" > ")}function mv(e){var el=document.elementFromPoint(e.clientX,e.clientY);if(!el||el===box||el===R)return;cur=el;var r=el.getBoundingClientRect();box.style.cssText="position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;border:2px solid #2448c8;background:rgba(36,72,200,.10);border-radius:3px;left:"+r.left+"px;top:"+r.top+"px;width:"+r.width+"px;height:"+r.height+"px"}function blk(e){e.preventDefault();e.stopPropagation()}function ck(e){blk(e);if(!cur)return;var t=(cur.innerText||cur.getAttribute("alt")||cur.getAttribute("aria-label")||cur.getAttribute("placeholder")||"").replace(/\s+/g," ").trim().slice(0,80);P({picked:{sel:sel(cur),tag:cur.tagName.toLowerCase(),text:t}});stop()}function key(e){if(e.key==="Escape"){blk(e);stop();P({pickEnd:1})}}var EV=["pointerdown","mousedown","pointerup","mouseup","auxclick","dblclick","contextmenu"];function start(){if(on)return;on=1;box=document.createElement("div");R.appendChild(box);R.style.cursor="crosshair";addEventListener("mousemove",mv,true);addEventListener("click",ck,true);addEventListener("keydown",key,true);EV.forEach(function(n){addEventListener(n,blk,true)})}function stop(){if(!on)return;on=0;box&&box.remove();box=cur=null;R.style.cursor="";removeEventListener("mousemove",mv,true);removeEventListener("click",ck,true);removeEventListener("keydown",key,true);EV.forEach(function(n){removeEventListener(n,blk,true)})}["alert","confirm","prompt"].forEach(function(n){var f=window[n];window[n]=function(){P({espera:1});try{return f.apply(window,arguments)}finally{P({espera:0})}}});addEventListener("message",function(e){if(e.source!==parent||!e.data)return;if(e.data.pilasPulso)return P({pulso:1});if(e.data.pilasSenalar===undefined)return;e.data.pilasSenalar?start():stop()})})()</script>"##;

/// Con lo que arranca cada marco: una página vacía en su misma dirección. Así su proceso ya existe y se
/// anota (`preview_pulse`) ANTES de que cargue el prototipo, que puede trabarse desde su primera línea.
const START: &str = "/__inicio";

/// Lo que el modelo lleva escrito de una página, por marco (`?borrador=<marco>`). Solo en memoria.
static DRAFTS: std::sync::Mutex<Vec<(String, String)>> = std::sync::Mutex::new(Vec::new());

fn drafts() -> std::sync::MutexGuard<'static, Vec<(String, String)>> {
    DRAFTS.lock().unwrap_or_else(|e| e.into_inner())
}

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

/// Trozo máximo de un video o audio por petición (el reproductor pide por partes con `Range`).
const RANGE_MAX: u64 = 8 * 1024 * 1024;

/// `bytes=500-999`, `bytes=500-` o `bytes=-500` (los últimos 500) → (desde, hasta) dentro de `total`.
fn parse_range(h: &str, total: u64) -> Option<(u64, u64)> {
    let spec = h.trim().strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = spec.split_once('-')?;
    let last = total.checked_sub(1)?;
    if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        return (n > 0).then(|| (total.saturating_sub(n), last));
    }
    let start: u64 = a.parse().ok()?;
    let end = if b.is_empty() { last } else { b.parse::<u64>().ok()?.min(last) };
    (start <= end).then_some((start, end))
}

/// Video y audio con `Range`: solo el trozo pedido (sin leer el archivo entero), 206 con `Content-Range`.
/// `None` = no es video/audio o no pidió un trozo (se entrega entero, como siempre).
pub(crate) fn ranged(path: &Path, range: Option<&str>, cors: bool) -> Option<Response<Vec<u8>>> {
    use std::io::{Read, Seek, SeekFrom};
    let m = mime(path);
    if !(m.starts_with("video/") || m.starts_with("audio/")) {
        return None;
    }
    let range = range?;
    let total = std::fs::metadata(path).ok()?.len();
    let mut b = Response::builder().header("Content-Type", m).header("Accept-Ranges", "bytes").header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff");
    if cors {
        b = b.header("Access-Control-Allow-Origin", "*");
    }
    let Some((start, end)) = parse_range(range, total) else {
        return b.status(StatusCode::RANGE_NOT_SATISFIABLE).header("Content-Range", format!("bytes */{total}")).body(Vec::new()).ok();
    };
    let end = end.min(start + RANGE_MAX - 1);
    let mut f = std::fs::File::open(path).ok()?;
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = vec![0u8; (end - start + 1) as usize];
    f.read_exact(&mut buf).ok()?;
    b.status(StatusCode::PARTIAL_CONTENT).header("Content-Range", format!("bytes {start}-{end}/{total}")).body(buf).ok()
}

fn query_param<'a>(req: &'a Request<Vec<u8>>, name: &str) -> Option<&'a str> {
    req.uri().query()?.split('&').find_map(|p| p.strip_prefix(name)?.strip_prefix('='))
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

fn serve(db: &crate::db::Db, changes_dir: Option<&Path>, req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    if req.uri().path() == START {
        return reply(StatusCode::OK, "text/html; charset=utf-8", with_spy("<!DOCTYPE html>").into_bytes());
    }
    if let Some(key) = query_param(req, "borrador") {
        let text = drafts().iter().find(|(k, _)| k == key).map(|(_, html)| with_spy(html));
        return match text {
            Some(html) => reply(StatusCode::OK, "text/html; charset=utf-8", html.into_bytes()),
            None => reply(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", b"ese borrador ya no existe".to_vec()),
        };
    }
    let Some((run, rel)) = split(req.uri().path()) else {
        return reply(StatusCode::BAD_REQUEST, "text/plain", b"ruta incompleta".to_vec());
    };
    let raw = req.uri().query().is_some_and(|q| q.split('&').any(|p| p == "raw=1"));
    // Una versión anterior (`?ver=<hash>`, fase 2): del diario de cambios, si es de ese archivo.
    if let Some(ver) = query_param(req, "ver") {
        return match changes_dir.ok_or("sin diario de cambios".to_string()).and_then(|dir| version_bytes(db, dir, &run, &rel, ver)) {
            Ok((path, bytes)) => {
                let m = mime(&path);
                let body = if m.starts_with("text/html") && !raw { with_spy(&String::from_utf8_lossy(&bytes)).into_bytes() } else { bytes };
                reply(StatusCode::OK, m, body)
            }
            Err(e) => reply(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", e.into_bytes()),
        };
    }
    let range = req.headers().get("Range").and_then(|v| v.to_str().ok());
    // Un archivo de fuera de la carpeta que apareció en la conversación (visor.rs: permiso por ejecución).
    if let Some(rest) = rel.strip_prefix(crate::visor::PREFIX) {
        let origin = req.headers().get("Origin").and_then(|o| o.to_str().ok());
        return crate::visor::respond(&run, rest, raw, origin, range);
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
    if let Some(r) = ranged(&path, range, true) {
        return r;
    }
    match std::fs::read(&path) {
        Ok(bytes) => {
            let m = mime(&path);
            // `?raw=1`: el texto tal cual (pestaña «Código»), sin el espía de errores.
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
        let changes_dir = ctx.app_handle().try_state::<Arc<crate::pool::Pool>>().map(|p| p.changes_dir().to_path_buf());
        std::thread::spawn(move || responder.respond(serve(&db, changes_dir.as_deref(), &req)));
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
    let node = crate::pi::node();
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

// ── Fase 2: versiones, cambios hechos por fuera y ventana aparte (docs/UX-VISTA-PREVIA.md §13) ──────

/// Las claves con las que el diario de cambios pudo guardar este archivo: su ruta tal cual (carpeta de la
/// tarea + ruta) y la resuelta en disco (enlaces y mayúsculas), como la arma el guardián.
fn keys_of(db: &crate::db::Db, run: &str, rel: &str) -> Result<(PathBuf, Vec<String>), String> {
    let (_, path) = file_of(db, run, rel)?;
    let shown = plain(&path);
    let mut keys = vec![crate::changes::path_key(&shown.to_string_lossy())];
    if let Some(root) = root_of(db, run).filter(|_| !rel.starts_with(crate::visor::PREFIX)) {
        let k = crate::changes::path_key(&root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR)).to_string_lossy());
        if !keys.contains(&k) {
            keys.push(k);
        }
    }
    Ok((shown, keys))
}

fn history_of(db: &crate::db::Db, keys: &[String]) -> Result<Vec<crate::changes::Entry>, String> {
    for k in keys {
        let h = db.change_history(k)?;
        if !h.is_empty() {
            return Ok(h);
        }
    }
    Ok(Vec::new())
}

/// El contenido de una versión del archivo, solo si ese hash es de SU diario (antes o después de un cambio).
fn version_bytes(db: &crate::db::Db, dir: &Path, run: &str, rel: &str, ver: &str) -> Result<(PathBuf, Vec<u8>), String> {
    let (path, keys) = keys_of(db, run, rel)?;
    let hist = history_of(db, &keys)?;
    if !hist.iter().any(|e| e.after == ver || e.before.as_deref() == Some(ver)) {
        return Err("esa versión no es de este archivo".into());
    }
    let bytes = crate::changes::blob_read(dir, ver).ok_or("ya no hay copia de esa versión")?;
    Ok((path, bytes))
}

/// Una versión del archivo (la más vieja primero). `current`: la que está ahora en disco.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub hash: String,
    pub at: i64,
    /// Quién la dejó: la tarea (vacío = el archivo antes de que una tarea lo tocara, o un cambio de fuera).
    pub title: String,
    pub run_id: String,
    pub current: bool,
    /// No la hizo una tarea: estaba antes o la cambiaste tú (u otro programa).
    pub outside: bool,
}

/// Las versiones a partir del diario: el archivo antes de la primera tarea (si existía), lo que dejó
/// cada cambio y, si lo que hay en disco no es lo último del diario, «cambió por fuera». Solo las que
/// tienen copia (`has`), sin repetir seguidas, las últimas `max`.
fn versions_from(hist: &[crate::changes::Entry], disk: Option<(&str, i64)>, has: impl Fn(&str) -> bool, max: usize) -> Vec<Version> {
    let mut out: Vec<Version> = Vec::new();
    let mut push = |v: Version| {
        if out.last().map(|l| l.hash == v.hash) != Some(true) && has(&v.hash) {
            out.push(v);
        }
    };
    if let Some((first, b)) = hist.first().and_then(|f| f.before.as_ref().map(|b| (f, b))) {
        push(Version { hash: b.clone(), at: first.at, title: String::new(), run_id: String::new(), current: false, outside: true });
    }
    for e in hist {
        push(Version { hash: e.after.clone(), at: e.at, title: e.title.clone(), run_id: e.run_id.clone(), current: false, outside: false });
    }
    if let Some((hash, at)) = disk {
        if out.last().map(|l| l.hash.as_str()) != Some(hash) {
            out.push(Version { hash: hash.to_string(), at, title: String::new(), run_id: String::new(), current: true, outside: true });
        } else if let Some(l) = out.last_mut() {
            l.current = true;
        }
    }
    let skip = out.len().saturating_sub(max);
    out.into_iter().skip(skip).collect()
}

/// Versiones de un archivo para el panel (‹ ›, comparar con la anterior).
#[tauri::command]
pub async fn preview_versions(db: tauri::State<'_, Arc<crate::db::Db>>, pool: tauri::State<'_, Arc<crate::pool::Pool>>, run_id: String, rel: String) -> Result<Vec<Version>, String> {
    let (db, dir) = (db.inner().clone(), pool.changes_dir().to_path_buf());
    tauri::async_runtime::spawn_blocking(move || {
        let (path, keys) = keys_of(&db, &run_id, &rel)?;
        let hist = history_of(&db, &keys)?;
        if hist.is_empty() {
            return Ok(Vec::new());
        }
        let disk = std::fs::read(&path).ok().map(|b| crate::changes::sha_hex(&b));
        let at = std::fs::metadata(&path).ok().and_then(|m| m.modified().ok()).map(ms).unwrap_or(0);
        Ok(versions_from(&hist, disk.as_deref().map(|h| (h, at)), |h| disk.as_deref() == Some(h) || crate::changes::blob_exists(&dir, h), 30))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn ms(t: std::time::SystemTime) -> i64 {
    t.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Cuándo cambió el archivo y su tamaño (`None` = ya no existe): el panel lo vuelve a cargar si cambió
/// por fuera (un comando, otro programa, tú).
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
pub struct Stat {
    pub at: i64,
    pub size: u64,
}

#[tauri::command]
pub async fn preview_stat(db: tauri::State<'_, Arc<crate::db::Db>>, run_id: String, rel: String) -> Result<Option<Stat>, String> {
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Ok((_, path)) = file_of(&db, &run_id, &rel) else { return Ok(None) };
        Ok(std::fs::metadata(&path).ok().map(|m| Stat { at: m.modified().ok().map(ms).unwrap_or(0), size: m.len() }))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// «Ventana aparte»: el archivo en su propia ventana (otro monitor, al lado del editor). Una por archivo:
/// si ya está abierta, se trae al frente. La ventana es la misma interfaz con `#vista?…` (main.tsx →
/// views/PreviewWindow.tsx); `task` es a qué tarea van sus pedidos (`preview_to_main`).
#[tauri::command]
pub async fn preview_window(app: tauri::AppHandle, run_id: String, rel: String, kind: String, task_id: String, title: String) -> Result<(), String> {
    let label = format!("vista-{}", &crate::changes::sha_hex(format!("{run_id}\n{rel}").as_bytes())[..12]);
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let url = format!("index.html#vista?run={}&rel={}&kind={}&task={}", enc(&run_id), enc(&rel), enc(&kind), enc(&task_id));
    crate::platform::vista::on_main(&app, move |app| {
        let desk = crate::system::desk(app, &app.state::<Arc<crate::db::Db>>());
        crate::platform::vista::isolate(tauri::WebviewWindowBuilder::new(app, &label, tauri::WebviewUrl::App(url.into())))
            .title(format!("{title} · Pilas"))
            .inner_size(1100.0, 820.0)
            .min_inner_size(420.0, 320.0)
            .background_color(desk)
            .build()
            .map(|_| ())
            .map_err(|e| format!("no pude abrir la ventana: {e}"))
    })
    .await?
}

// ── Prototipos que se traban (docs/UX-VISTA-PREVIA.md §15) ─────────────────────────────────────────────

/// Lo que va escrito de la página que se ve en el marco `key`.
#[tauri::command]
pub fn preview_draft(key: String, html: String) {
    let mut all = drafts();
    all.retain(|(k, _)| *k != key);
    all.push((key, html));
}

/// ¿Contesta el marco `key`, cuya dirección empieza con `prefix`? De paso se anota su proceso.
#[tauri::command]
pub async fn preview_pulse(window: tauri::WebviewWindow, key: String, prefix: String) -> crate::platform::Pulse {
    tauri::async_runtime::spawn_blocking(move || crate::platform::vista::pulse(&window, &key, &prefix)).await.unwrap_or(crate::platform::Pulse::Unknown)
}

/// El marco `key` ya se quitó de la ventana: fuera su borrador y su proceso. `stuck`: se había trabado.
#[tauri::command]
pub async fn preview_end(app: tauri::AppHandle, key: String, stuck: bool) -> bool {
    drafts().retain(|(k, _)| *k != key);
    tauri::async_runtime::spawn_blocking(move || crate::platform::vista::end(&app, &key, stuck)).await.unwrap_or(false)
}

/// ¿La ventana atiende al ratón, o un marco se quedó con él?
#[tauri::command]
pub async fn preview_mouse(window: tauri::WebviewWindow) -> crate::platform::Mouse {
    tauri::async_runtime::spawn_blocking(move || crate::platform::vista::mouse(&window)).await.unwrap_or(crate::platform::Mouse::Unknown)
}

/// Vuelve a cargar la ventana para devolverle el ratón. Lo que hay que conservar ya lo guardó ella (rescue.ts).
#[tauri::command]
pub fn preview_rescue(window: tauri::WebviewWindow) -> bool {
    eprintln!("[pilas] la ventana «{}» se vuelve a cargar: no atendía al ratón o le faltó un archivo", window.label());
    crate::platform::vista::rescue(&window)
}

/// Desde una ventana aparte, «Pedir que lo arregle» o «Señalar»: el texto va a tu mensaje en esa tarea
/// (la ventana principal lo recibe como `vista-ask`, abre la tarea y lo suma a lo que escribías).
#[tauri::command]
pub fn preview_to_main(app: tauri::AppHandle, task_id: String, text: String) -> Result<(), String> {
    use tauri::Emitter;
    let w = app.get_webview_window("main").ok_or("no encuentro la ventana de Pilas")?;
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
    app.emit_to("main", "vista-ask", serde_json::json!({ "taskId": task_id, "text": text })).map_err(|e| e.to_string())
}

/// ¿Hay algo escuchando en `localhost:<puerto>`? (las apps con servidor, fase 3). Se prueba IPv4 e IPv6:
/// Vite y Node recientes escuchan solo en `::1`.
#[tauri::command]
pub async fn preview_probe(port: u16) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        let t = std::time::Duration::from_millis(700);
        ["127.0.0.1", "::1"].iter().any(|h| h.parse::<std::net::IpAddr>().is_ok_and(|ip| std::net::TcpStream::connect_timeout(&std::net::SocketAddr::new(ip, port), t).is_ok()))
    })
    .await
    .unwrap_or(false)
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

    #[test]
    fn trozos_de_video() {
        assert_eq!(parse_range("bytes=0-", 100), Some((0, 99)));
        assert_eq!(parse_range("bytes=10-19", 100), Some((10, 19)));
        assert_eq!(parse_range("bytes=90-500", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=100-", 100), None, "fuera del archivo");
        assert_eq!(parse_range("bytes=5-1", 100), None);
        assert_eq!(parse_range("items=0-1", 100), None);
        assert_eq!(parse_range("bytes=0-", 0), None);
        let dir = std::env::temp_dir().join(format!("pilas-vista-video-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("clip.mp4");
        std::fs::write(&f, (0u8..=99).collect::<Vec<_>>()).unwrap();
        let r = ranged(&f, Some("bytes=10-19"), true).unwrap();
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.headers()["Content-Range"], "bytes 10-19/100");
        assert_eq!(r.body(), &(10u8..=19).collect::<Vec<_>>());
        assert_eq!(ranged(&f, Some("bytes=200-"), true).unwrap().status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert!(ranged(&f, None, true).is_none(), "sin Range: entero, como siempre");
        std::fs::write(dir.join("a.html"), "x").unwrap();
        assert!(ranged(&dir.join("a.html"), Some("bytes=0-"), true).is_none(), "solo video y audio");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn entry(run: &str, before: Option<&str>, after: &str, at: i64) -> crate::changes::Entry {
        crate::changes::Entry { run_id: run.into(), title: format!("tarea {run}"), path: "p".into(), tool: "edit".into(), before: before.map(String::from), after: after.into(), at }
    }

    #[test]
    fn versiones_del_diario() {
        let hist = [entry("a", None, "h1", 10), entry("a", Some("h1"), "h2", 20), entry("b", Some("h2"), "h2", 30), entry("b", Some("h2"), "h3", 40)];
        let all = |_: &str| true;
        let v = versions_from(&hist, Some(("h3", 50)), all, 30);
        assert_eq!(v.iter().map(|x| x.hash.as_str()).collect::<Vec<_>>(), ["h1", "h2", "h3"], "sin repetir seguidas");
        assert!(v[2].current && !v[2].outside && v[2].run_id == "b");
        // Lo de disco no es lo último del diario: «cambió por fuera», al final y actual.
        let v = versions_from(&hist, Some(("hx", 60)), all, 30);
        assert_eq!(v.last().map(|x| (x.hash.as_str(), x.current, x.outside)), Some(("hx", true, true)));
        assert!(!v.iter().rev().skip(1).any(|x| x.current));
        // El archivo existía antes de la primera tarea: esa es la primera versión.
        let h2 = [entry("a", Some("h0"), "h1", 10)];
        let v = versions_from(&h2, Some(("h1", 11)), all, 30);
        assert_eq!(v.iter().map(|x| (x.hash.as_str(), x.outside)).collect::<Vec<_>>(), [("h0", true), ("h1", false)]);
        // Sin copia no se puede ver: no se lista. Y solo las últimas `max`.
        let v = versions_from(&hist, Some(("h3", 50)), |h| h != "h2", 30);
        assert_eq!(v.iter().map(|x| x.hash.as_str()).collect::<Vec<_>>(), ["h1", "h3"]);
        assert_eq!(versions_from(&hist, Some(("h3", 50)), all, 2).len(), 2);
        assert_eq!(enc("r-1/docs/a b.html"), "r-1%2Fdocs%2Fa%20b.html");
    }

    #[test]
    fn el_espia_trae_senalar() {
        let html = with_spy("<html><head><title>x</title></head><body></body></html>");
        assert!(html.starts_with("<html><head><script>"));
        assert!(html.contains("pilasSenalar") && html.contains("picked") && html.contains("pickEnd"));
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

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn empty_db(name: &str) -> (crate::db::Db, Tmp) {
        let dir = std::env::temp_dir().join(format!("pilas-vista-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let paths = crate::db::Paths { projects_dir: dir.join("Pilas"), backups_dir: None };
        (crate::db::Db::open(&dir.join("pilas.db"), paths).unwrap(), Tmp(dir))
    }

    /// El espía contesta los latidos y la página de arranque lo trae (sin él, un marco nuevo parecería trabado).
    #[test]
    fn el_espia_contesta_el_latido() {
        assert!(SPY.contains("pilasPulso") && SPY.contains("pulso:1") && SPY.contains("espera:1"));
        let (db, _tmp) = empty_db("latido");
        let get = |uri: &str| serve(&db, None, &Request::builder().uri(uri).body(vec![]).unwrap());
        let start = get("pilas-vista://p1a.localhost/__inicio");
        assert_eq!(start.status(), StatusCode::OK);
        assert!(String::from_utf8_lossy(start.body()).contains("pilasPulso"));
    }

    /// El borrador se sirve en la ruta de su archivo (sus CSS relativos resuelven) y solo mientras exista el marco.
    #[test]
    fn borrador_de_un_marco() {
        let (db, _tmp) = empty_db("borrador");
        let get = |uri: &str| serve(&db, None, &Request::builder().uri(uri).body(vec![]).unwrap());
        preview_draft("pborrador".into(), "<head></head><p>uno".into());
        preview_draft("pborrador".into(), "<head></head><p>dos".into());
        let r = get("pilas-vista://pborrador.localhost/r-1/docs/a.html?borrador=pborrador&n=2");
        let body = String::from_utf8_lossy(r.body()).into_owned();
        assert_eq!(r.status(), StatusCode::OK);
        assert!(body.starts_with("<head><script>") && body.ends_with("<p>dos"), "el último, con el espía: {body}");
        assert_eq!(get("pilas-vista://x.localhost/r-1/a.html?borrador=otro").status(), StatusCode::NOT_FOUND);
        drafts().retain(|(k, _)| k != "pborrador");
        assert_eq!(get("pilas-vista://pborrador.localhost/r-1/docs/a.html?borrador=pborrador").status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn espia_de_errores() {
        let h = with_spy("<!DOCTYPE html><HTML><Head lang=\"es\"><title>x</title></head></html>");
        assert!(h.starts_with("<!DOCTYPE html><HTML><Head lang=\"es\"><script>"), "{h}");
        assert!(with_spy("<p>sin head</p>").starts_with("<script>"));
    }
}
