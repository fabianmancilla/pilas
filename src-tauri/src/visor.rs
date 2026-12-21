//! Visor (docs/UX-VISTA-PREVIA.md §12): los archivos que la conversación entrega o menciona se abren
//! de un clic en el panel de vista previa, aunque estén FUERA de la carpeta de la tarea (p. ej.
//! `~/Desktop/outputs/<proyecto>/boceto.png`).
//!
//! Servir algo de fuera de la carpeta abre una puerta, así que el permiso es estrecho:
//! - La ventana pide un archivo por cómo apareció en la conversación (`visor_file(run, mención)`), y
//!   Rust comprueba que esa mención esté en la sesión de ESA ejecución: tu texto (con los adjuntos),
//!   el texto del agente o los argumentos de sus herramientas. Lo que solo sale en la SALIDA de un
//!   comando (un `find ~` que lista todo) no cuenta.
//! - Se resuelve a ruta canónica (los enlaces simbólicos se siguen y se juzga el destino), debe
//!   existir, ser un archivo con extensión de la lista que se ve (`VISIBLE`) y pesar a lo más
//!   `MAX_FILE`.
//! - Aprobado, queda un permiso en memoria (`__ver/<id>/<nombre>`) atado a esa ejecución. El
//!   protocolo `pilas-vista` (preview.rs) solo entrega por ahí ese archivo y, si es una página o un
//!   Markdown, sus recursos de SU carpeta (CSS, JS, imágenes, fuentes: `ASSETS`), nunca fuera de ella.
//!   Nada de rutas arbitrarias que pida la página.
//! - Lo que está dentro de la carpeta de la tarea sigue por la ruta de siempre (sin cambios).

use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::hash::{BuildHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;
use serde_json::Value;
use tauri::http::{Response, StatusCode};

/// Prefijo de las rutas del protocolo que sirven un archivo aprobado.
pub const PREFIX: &str = "__ver/";
/// Tope del archivo que se abre en el visor.
pub const MAX_FILE: u64 = 50 * 1024 * 1024;
/// Un video se entrega por partes (`preview::ranged`): puede pesar más.
pub const MAX_VIDEO: u64 = 4 * 1024 * 1024 * 1024;

/// El tope de lo que se abre en el visor según su tipo.
fn max_for(kind: &str) -> u64 {
    if kind == "video" { MAX_VIDEO } else { MAX_FILE }
}
/// Tope de cada recurso de una página (CSS, imagen…).
pub const MAX_ASSET: u64 = 25 * 1024 * 1024;

/// Lo que se ve en el visor, por extensión (la misma lista que src/ui/work/mentions.ts).
pub fn kind_of(p: &Path) -> Option<&'static str> {
    match p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("html" | "htm") => Some("page"),
        Some("svg" | "png" | "jpg" | "jpeg" | "gif" | "webp") => Some("image"),
        Some("md" | "markdown") => Some("doc"),
        Some("pptx" | "docx" | "xlsx") => Some("office"),
        Some("pdf") => Some("pdf"),
        Some("mp4" | "webm") => Some("video"),
        _ => None,
    }
}

/// Recursos que una página o un Markdown de fuera puede cargar de su carpeta.
fn is_asset(p: &Path) -> bool {
    matches!(
        p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref(),
        Some("css" | "js" | "mjs" | "svg" | "png" | "jpg" | "jpeg" | "gif" | "webp" | "ico" | "woff" | "woff2" | "ttf" | "otf" | "mp4" | "webm" | "mp3" | "wav")
    )
}

/// Tipos que una página aislada (origen `null`) puede pedir con CORS: los módulos JS y las fuentes lo
/// exigen. Imágenes, Markdown y lo demás no: así la página no puede LEER su contenido con `fetch`.
fn cors_for_sandbox(p: &Path) -> bool {
    matches!(
        p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref(),
        Some("css" | "js" | "mjs" | "woff" | "woff2" | "ttf" | "otf")
    )
}

// ── Qué dijo la conversación ──────────────────────────────────────────────────────────────────

fn strings_into(v: &Value, out: &mut String) {
    match v {
        Value::String(s) => {
            out.push_str(s);
            out.push('\n');
        }
        Value::Array(a) => a.iter().for_each(|x| strings_into(x, out)),
        Value::Object(o) => o.values().for_each(|x| strings_into(x, out)),
        _ => {}
    }
}

/// El texto de una sesión (JSONL de Pi, el mismo formato con los tres trabajadores) en el que puede
/// aparecer un archivo: mensajes tuyos y del agente (texto y argumentos de herramientas). Las salidas
/// de las herramientas (`toolResult`) y el razonamiento no cuentan.
pub fn said(session_jsonl: &str) -> String {
    let mut out = String::new();
    for line in session_jsonl.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(e) = serde_json::from_str::<Value>(line) else { continue };
        if e.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let Some(m) = e.get("message") else { continue };
        match m.get("role").and_then(Value::as_str) {
            Some("user") => match m.get("content") {
                Some(Value::String(s)) => {
                    out.push_str(s);
                    out.push('\n');
                }
                Some(Value::Array(blocks)) => {
                    for b in blocks.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("text")) {
                        strings_into(b.get("text").unwrap_or(&Value::Null), &mut out);
                    }
                }
                _ => {}
            },
            Some("assistant") => {
                for b in m.get("content").and_then(Value::as_array).into_iter().flatten() {
                    match b.get("type").and_then(Value::as_str) {
                        Some("text") => strings_into(b.get("text").unwrap_or(&Value::Null), &mut out),
                        Some("toolCall") => strings_into(b.get("arguments").unwrap_or(&Value::Null), &mut out),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// ¿La mención aparece tal cual en lo que se dijo, como ruta completa? (o con los espacios como `%20`,
/// como en un enlace). Completa: `/a/notas.md` no vale por aparecer `/a/notas.md.bak` ni `x/a/notas.md`.
pub fn mentioned(said: &str, mention: &str) -> bool {
    let m = mention.trim();
    !m.is_empty() && (whole(said, m) || (m.contains(' ') && whole(said, &m.replace(' ', "%20"))))
}

fn whole(hay: &str, m: &str) -> bool {
    let path_char = |c: char| c.is_alphanumeric() || "/\\_-~".contains(c);
    hay.match_indices(m).any(|(i, _)| {
        let before = hay[..i].chars().next_back();
        let mut after = hay[i + m.len()..].chars();
        let next = after.next();
        let ok_before = before.is_none_or(|c| !path_char(c) && c != '.');
        // Un punto final de oración sí; `.bak` no.
        let ok_after = match next {
            None => true,
            Some('.') => after.next().is_none_or(|c| !c.is_alphanumeric()),
            Some(c) => !path_char(c),
        };
        ok_before && ok_after
    })
}

/// La ruta de una mención: `~/…` desde tu carpeta personal, absoluta tal cual, relativa a la carpeta
/// de la tarea. En Windows, `C:\…` y `~\…` también.
pub fn expand(mention: &str, cwd: &Path, home: &Path) -> PathBuf {
    let m = mention.trim();
    if m == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = m.strip_prefix("~/").or_else(|| m.strip_prefix("~\\")) {
        return home.join(rest);
    }
    let p = Path::new(m);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        cwd.join(p)
    }
}

// ── Permisos ──────────────────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug)]
struct Grant {
    run: String,
    file: PathBuf,
    /// Carpeta de la que puede cargar recursos (páginas y Markdown); `None` = solo el archivo.
    assets: Option<PathBuf>,
}

fn grants() -> &'static Mutex<HashMap<String, Grant>> {
    static G: OnceLock<Mutex<HashMap<String, Grant>>> = OnceLock::new();
    G.get_or_init(|| Mutex::new(HashMap::new()))
}

/// El id de un permiso: el mismo para la misma ejecución y archivo mientras Pilas siga abierta
/// (las miniaturas no cambian de dirección), imposible de adivinar entre ejecuciones.
fn grant_id(run: &str, file: &Path) -> String {
    static SALT: OnceLock<RandomState> = OnceLock::new();
    let mut h = SALT.get_or_init(RandomState::new).build_hasher();
    (run, file).hash(&mut h);
    format!("{:016x}", h.finish())
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisorFile {
    /// Ruta para el protocolo (`previewUrl(run, rel)`): dentro de la carpeta, la de siempre; fuera,
    /// `__ver/<id>/<nombre>`.
    pub rel: String,
    /// La ruta como la lee una persona.
    pub path: String,
    pub name: String,
    pub kind: &'static str,
    pub bytes: u64,
    /// Está dentro de la carpeta de la tarea.
    pub inside: bool,
}

/// `canonicalize` en Windows da `\\?\C:\…`: para mostrar y para otros programas, la ruta normal.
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

/// Una mención que es solo un nombre o una ruta relativa y no está en la carpeta de la tarea: el archivo
/// cuya ruta completa SÍ se dijo (`/a/b/x.png` para `x.png`), o el de una carpeta que se dijo completa
/// (`~/Desktop/outputs/proyecto/` y luego `x.png`, como entregan los agentes). Solo si hay exactamente uno.
pub fn by_name(said: &str, mention: &str, home: &Path) -> Option<String> {
    let m = mention.trim().trim_start_matches("./");
    if m.is_empty() || m.starts_with('~') || Path::new(m).is_absolute() || m.split(['/', '\\']).any(|s| s == "..") {
        return None;
    }
    let tail = |t: &str| t.ends_with(&format!("/{m}")) || t.ends_with(&format!("\\{m}"));
    let mut found: Vec<String> = Vec::new();
    for tok in path_tokens(said) {
        let full = if tok.ends_with(['/', '\\']) {
            format!("{tok}{m}")
        } else if tail(tok) {
            tok.to_string()
        } else {
            continue;
        };
        if !found.contains(&full) && expand(&full, Path::new("/"), home).is_file() {
            found.push(full);
        }
    }
    (found.len() == 1).then(|| found.remove(0))
}

/// Las rutas completas (absolutas, `~/…`, `C:\…` o de red `\\servidor\…`) que aparecen en un texto.
fn path_tokens(said: &str) -> impl Iterator<Item = &str> {
    said.split(|c: char| c.is_whitespace() || "`\"'()<>[]{},;|*=".contains(c)).map(|t| t.trim_end_matches(['.', ':'])).filter(|t| {
        let b = t.as_bytes();
        t.starts_with('/') || t.starts_with("~/") || t.starts_with("~\\") || t.starts_with("\\\\") || (b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
    })
}

/// Decide si la ejecución `run` puede ver la mención y, si sí, deja el permiso. `said` = lo que dijo
/// la conversación (`None` si aún no hay sesión: solo lo de la carpeta de la tarea).
pub fn grant(run: &str, cwd: &Path, home: &Path, said: Option<&str>, mention: &str) -> Result<VisorFile, String> {
    let mut asked = expand(mention, cwd, home);
    // Solo el nombre (y no está en la carpeta de la tarea): el que la conversación dijo completo.
    let mut vouched = false;
    if !asked.exists() {
        if let Some(full) = said.and_then(|s| by_name(s, mention, home)) {
            asked = expand(&full, cwd, home);
            vouched = true;
        }
    }
    let real = std::fs::canonicalize(&asked).map_err(|_| "ese archivo no existe".to_string())?;
    let meta = std::fs::metadata(&real).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("no es un archivo".into());
    }
    // Se juzga el destino real (un enlace `x.png` hacia una llave no pasa).
    let kind = kind_of(&real).ok_or("ese tipo de archivo no se ve en el visor")?;
    if meta.len() > max_for(kind) {
        return Err(format!("pesa más de {} MB", max_for(kind) / (1024 * 1024)));
    }
    let name = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let root = std::fs::canonicalize(cwd).ok();
    if let Some(rel) = root.as_ref().and_then(|r| real.strip_prefix(r).ok()) {
        let rel = rel.to_string_lossy().replace('\\', "/");
        return Ok(VisorFile { rel, path: plain(&real).to_string_lossy().into_owned(), name, kind, bytes: meta.len(), inside: true });
    }
    if !vouched && !said.is_some_and(|s| mentioned(s, mention)) {
        return Err("esa ruta no apareció en esta conversación".into());
    }
    let dir = real.parent().map(Path::to_path_buf);
    // Los recursos de una página o un Markdown, de su carpeta; nunca de la raíz ni de tu carpeta personal entera.
    let home_real = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let assets = dir.filter(|d| matches!(kind, "page" | "doc") && d.parent().is_some() && *d != home_real);
    let id = grant_id(run, &real);
    grants().lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), Grant { run: run.to_string(), file: real.clone(), assets });
    Ok(VisorFile { rel: format!("{PREFIX}{id}/{name}"), path: plain(&real).to_string_lossy().into_owned(), name, kind, bytes: meta.len(), inside: false })
}

/// `<id>/<resto>` → el permiso de esa ejecución y el resto.
fn lookup(run: &str, rest: &str) -> Option<(Grant, String)> {
    let (id, sub) = rest.split_once('/')?;
    let g = grants().lock().unwrap_or_else(|e| e.into_inner()).get(id).cloned()?;
    (g.run == run).then(|| (g, sub.to_string()))
}

/// El archivo aprobado (sin recursos): para «Abrir con…», «Mostrar en la carpeta» y Office.
/// `rest` va sin el prefijo `__ver/`.
pub fn locate(run: &str, rest: &str) -> Option<PathBuf> {
    let (g, sub) = lookup(run, rest)?;
    let leaf = g.file.file_name()?.to_string_lossy().into_owned();
    (sub == leaf && g.file.is_file()).then_some(g.file)
}

/// Lo que entrega el protocolo bajo `__ver/`: el archivo o un recurso de su carpeta.
pub fn asset(run: &str, rest: &str) -> Option<PathBuf> {
    if let Some(p) = locate(run, rest) {
        return (std::fs::metadata(&p).map(|m| m.len()).unwrap_or(u64::MAX) <= kind_of(&p).map_or(MAX_FILE, max_for)).then_some(p);
    }
    let (g, sub) = lookup(run, rest)?;
    let dir = g.assets?;
    let p = crate::preview::resolve(&dir, &sub)?; // canónica y dentro de su carpeta (un enlace hacia fuera no pasa)
    (is_asset(&p) && std::fs::metadata(&p).map(|m| m.len()).unwrap_or(u64::MAX) <= MAX_ASSET).then_some(p)
}

/// La respuesta del protocolo para `__ver/<rest>`. `origin`: el encabezado Origin (`"null"` = la página aislada).
pub fn respond(run: &str, rest: &str, raw: bool, origin: Option<&str>, range: Option<&str>) -> Response<Vec<u8>> {
    let not_found = |msg: &str| {
        Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header("Content-Type", "text/plain; charset=utf-8")
            .header("Cache-Control", "no-store")
            .body(msg.as_bytes().to_vec())
            .unwrap_or_else(|_| Response::new(Vec::new()))
    };
    let Some(path) = asset(run, rest) else {
        return not_found("no apareció en esta conversación o ya no existe");
    };
    // Video y audio por partes (el reproductor pide trozos).
    if let Some(r) = crate::preview::ranged(&path, range, origin != Some("null")) {
        return r;
    }
    let Ok(bytes) = std::fs::read(&path) else {
        return not_found("no pude leerlo");
    };
    let mime = crate::preview::mime(&path);
    let body = if mime.starts_with("text/html") && !raw { crate::preview::with_spy(&String::from_utf8_lossy(&bytes)).into_bytes() } else { bytes };
    let mut b = Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", mime)
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff");
    // La ventana (otro origen) lee el texto de un Markdown o el código de una página con fetch; la
    // página aislada, solo lo que no puede leer de otra forma (módulos, fuentes).
    if origin != Some("null") || cors_for_sandbox(&path) {
        b = b.header("Access-Control-Allow-Origin", "*");
    }
    b.body(body).unwrap_or_else(|_| Response::new(Vec::new()))
}

// ── Caché del texto de la sesión (muchas miniaturas piden contra el mismo archivo) ─────────────

type SaidKey = (PathBuf, u64, Option<std::time::SystemTime>);
fn said_of(session: &Path) -> Option<Arc<String>> {
    static CACHE: OnceLock<Mutex<Vec<(SaidKey, Arc<String>)>>> = OnceLock::new();
    let meta = std::fs::metadata(session).ok()?;
    let key: SaidKey = (session.to_path_buf(), meta.len(), meta.modified().ok());
    let cache = CACHE.get_or_init(|| Mutex::new(Vec::new()));
    if let Some((_, s)) = cache.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(k, _)| *k == key) {
        return Some(s.clone());
    }
    let text = Arc::new(said(&std::fs::read_to_string(session).ok()?));
    let mut c = cache.lock().unwrap_or_else(|e| e.into_inner());
    c.retain(|(k, _)| k.0 != key.0);
    c.push((key, text.clone()));
    if c.len() > 4 {
        c.remove(0);
    }
    Some(text)
}

/// La ventana pide ver un archivo que apareció en la conversación de una ejecución.
#[tauri::command]
pub async fn visor_file(db: tauri::State<'_, Arc<crate::db::Db>>, run_id: String, mention: String) -> Result<VisorFile, String> {
    let run = db.run_get(&run_id)?.ok_or("no conozco esa ejecución")?;
    tauri::async_runtime::spawn_blocking(move || {
        let home = dirs::home_dir().unwrap_or_default();
        let said = run.session_file.as_deref().map(Path::new).and_then(said_of);
        grant(&run.id, Path::new(&run.cwd), &home, said.as_deref().map(String::as_str), &mention)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pilas-visor-{tag}-{}", crate::ids::new_id("t")));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::canonicalize(&d).unwrap()
    }
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDRfalso";

    fn line(v: Value) -> String {
        format!("{}\n", v)
    }
    /// Una sesión con: tu mensaje (con un adjunto), la respuesta del agente que menciona archivos, un
    /// comando que crea uno y la salida de un comando que lista otros.
    fn session(home: &Path) -> String {
        let mut s = line(json!({"type": "session", "version": 3, "id": "s1", "cwd": "/x"}));
        s += &line(json!({"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": format!("Mira esto\n\n[Adjuntos: Pilas los guardó en estas rutas; ábrelos desde ahí]\n- {}", home.join("adj").join("foto.png").display())}]}}));
        s += &line(json!({"type": "message", "message": {"role": "assistant", "content": [
            {"type": "thinking", "thinking": "quizá ~/pensado.png"},
            {"type": "toolCall", "id": "c1", "name": "bash", "arguments": {"command": "cp a.png ~/Desktop/outputs/pilas/hecho.png"}},
        ]}}));
        s += &line(json!({"type": "message", "message": {"role": "toolResult", "toolCallId": "c1", "toolName": "bash", "content": [{"type": "text", "text": "~/otro.png\n~/Desktop/outputs/pilas/listado.png"}]}}));
        s += &line(json!({"type": "message", "message": {"role": "assistant", "content": [{"type": "text", "text":
            "Listo: `~/Desktop/outputs/pilas/x.png`, el [informe](informe.md), la [página](~/Desktop/outputs/pilas/sitio/index.html), \
             /etc/passwd, ~/.ssh/id_rsa, ~/Desktop/outputs/pilas/llave.png, ~/Desktop/outputs/pilas/grande.png y C:\\Users\\yo\\a b.png"}]}}));
        s
    }

    #[test]
    fn lo_que_cuenta_como_dicho_en_la_conversacion() {
        let home = PathBuf::from("/h");
        let s = said(&session(&home));
        assert!(mentioned(&s, "~/Desktop/outputs/pilas/x.png"));
        assert!(mentioned(&s, "informe.md"));
        assert!(mentioned(&s, "~/Desktop/outputs/pilas/hecho.png"), "argumentos de una herramienta");
        assert!(mentioned(&s, &home.join("adj").join("foto.png").to_string_lossy()), "un adjunto tuyo");
        assert!(mentioned(&s, "C:\\Users\\yo\\a b.png"), "ruta de Windows (en el JSON va escapada)");
        assert!(!mentioned(&s, "~/otro.png"), "lo que solo sale en la salida de un comando no cuenta");
        assert!(!mentioned(&s, "~/Desktop/outputs/pilas/listado.png"));
        assert!(!mentioned(&s, "~/pensado.png"), "el razonamiento no cuenta");
        assert!(!mentioned(&s, ""));
        assert!(mentioned("ver /a%20b/c.png", "/a b/c.png"), "un enlace con %20");
        assert!(mentioned("quedó en /a/notas.md.", "/a/notas.md"), "punto final de oración");
        assert!(!mentioned("quedó en /a/notas.md.bak", "/a/notas.md"), "ruta completa, no un pedazo");
        assert!(!mentioned("quedó en /x/a/notas.md", "/a/notas.md"));
        assert!(!mentioned("~/Desktop/outputs/pilas/x.png", "x.png"));
        let cwd = Path::new("/tarea");
        assert_eq!(expand("~/Desktop/a.png", cwd, &home), home.join("Desktop/a.png"));
        assert_eq!(expand(" informe.md ", cwd, &home), cwd.join("informe.md"));
        assert_eq!(expand("/etc/passwd", cwd, &home), PathBuf::from("/etc/passwd"));
    }

    #[test]
    fn solo_el_nombre_vale_si_la_conversacion_dijo_su_ruta_o_su_carpeta() {
        let base = tmp("nombre");
        let home = base.join("home");
        let cwd = base.join("tarea");
        let out = home.join("Desktop").join("outputs").join("proyecto");
        let otra = home.join("otra");
        for d in [&out, &cwd, &otra] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(out.join("boceto.png"), PNG).unwrap();
        std::fs::write(out.join("notas.md"), "# n").unwrap();
        std::fs::write(otra.join("boceto.png"), PNG).unwrap();
        std::fs::write(home.join("secreto.png"), PNG).unwrap();
        // Como entregan los agentes: la carpeta completa y luego los nombres.
        let s = "Entregables en `~/Desktop/outputs/proyecto/`:\n- `boceto.png`\n- `notas.md`";
        let ok = grant("r1", &cwd, &home, Some(s), "boceto.png").unwrap();
        assert_eq!(ok.path, plain(&std::fs::canonicalize(out.join("boceto.png")).unwrap()).to_string_lossy());
        assert!(grant("r1", &cwd, &home, Some(s), "notas.md").is_ok());
        // La ruta completa dicha en otra parte (p. ej. al leerla) también vale; también con `\\?\` o de red en Windows.
        let leida = format!("read {}", out.join("boceto.png").display());
        assert!(grant("r1", &cwd, &home, Some(&leida), "boceto.png").is_ok(), "{leida}");
        assert_eq!(path_tokens(r"en \\?\C:\a\b.png y \\srv\share\c.png").collect::<Vec<_>>(), [r"\\?\C:\a\b.png", r"\\srv\share\c.png"]);
        // Lo que NO: un nombre sin ruta ni carpeta dichas, uno ambiguo (dos carpetas) y `..`.
        assert!(grant("r1", &cwd, &home, Some("mira `secreto.png`"), "secreto.png").is_err());
        let dos = format!("{}/ y {}/", out.display(), otra.display());
        assert!(grant("r1", &cwd, &home, Some(&dos), "boceto.png").is_err(), "ambiguo: no adivina");
        assert!(grant("r1", &cwd, &home, Some(s), "../secreto.png").is_err());
        // Lo que sí está en la carpeta de la tarea gana (no se busca fuera).
        std::fs::write(cwd.join("boceto.png"), PNG).unwrap();
        assert!(grant("r1", &cwd, &home, Some(s), "boceto.png").unwrap().inside);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn permiso_de_lectura_solo_para_lo_mencionado() {
        let base = tmp("permiso");
        let home = base.join("home");
        let cwd = base.join("tarea");
        let out = home.join("Desktop").join("outputs").join("pilas");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::write(out.join("x.png"), PNG).unwrap();
        std::fs::write(home.join("otro.png"), PNG).unwrap();
        std::fs::write(home.join(".ssh").join("id_rsa"), "LLAVE").unwrap();
        std::fs::write(cwd.join("informe.md"), "# Informe").unwrap();
        let s = said(&session(&home));
        let ok = grant("r1", &cwd, &home, Some(&s), "~/Desktop/outputs/pilas/x.png").unwrap();
        assert!(!ok.inside && ok.kind == "image" && ok.name == "x.png" && ok.bytes == PNG.len() as u64);
        assert!(ok.rel.starts_with(PREFIX) && ok.rel.ends_with("/x.png"), "{}", ok.rel);
        let rest = &ok.rel[PREFIX.len()..];
        assert_eq!(locate("r1", rest), Some(out.join("x.png")));
        assert_eq!(locate("r2", rest), None, "el permiso es de esa ejecución");
        // Dentro de la carpeta de la tarea: la ruta de siempre.
        let inside = grant("r1", &cwd, &home, Some(&s), "informe.md").unwrap();
        assert_eq!((inside.rel.as_str(), inside.inside, inside.kind), ("informe.md", true, "doc"));
        // Lo que DEBE fallar.
        assert!(grant("r1", &cwd, &home, Some(&s), "~/otro.png").unwrap_err().contains("no apareció"), "existe, pero no se mencionó");
        assert!(grant("r1", &cwd, &home, None, "~/Desktop/outputs/pilas/x.png").unwrap_err().contains("no apareció"), "sin sesión");
        // Mencionado, pero no se ve (en Windows /etc/passwd ni existe: falla antes).
        let passwd = grant("r1", &cwd, &home, Some(&s), "/etc/passwd").unwrap_err();
        assert!(passwd.contains(if cfg!(unix) { "tipo" } else { "no existe" }), "{passwd}");
        assert!(grant("r1", &cwd, &home, Some(&s), "~/.ssh/id_rsa").unwrap_err().contains("tipo"));
        assert!(grant("r1", &cwd, &home, Some(&s), "~/Desktop/outputs/pilas/nada.png").is_err(), "no existe");
        #[cfg(unix)]
        {
            // Un enlace con nombre de imagen hacia la llave: se juzga el destino.
            std::os::unix::fs::symlink(home.join(".ssh").join("id_rsa"), out.join("llave.png")).unwrap();
            assert!(grant("r1", &cwd, &home, Some(&s), "~/Desktop/outputs/pilas/llave.png").unwrap_err().contains("tipo"));
        }
        // Tope de tamaño (archivo disperso: no ocupa disco).
        let f = std::fs::File::create(out.join("grande.png")).unwrap();
        f.set_len(MAX_FILE + 1).unwrap();
        assert!(grant("r1", &cwd, &home, Some(&s), "~/Desktop/outputs/pilas/grande.png").unwrap_err().contains("pesa más"));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn sirve_imagen_md_y_pagina_de_fuera_con_sus_recursos() {
        let base = tmp("sirve");
        let home = base.join("home");
        let cwd = base.join("tarea");
        let sitio = home.join("Desktop").join("outputs").join("pilas").join("sitio");
        std::fs::create_dir_all(sitio.join("img")).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::write(sitio.join("index.html"), "<html><head><link rel=stylesheet href=s.css></head><body><img src=img/a.png></body></html>").unwrap();
        std::fs::write(sitio.join("s.css"), "body{color:red}").unwrap();
        std::fs::write(sitio.join("img").join("a.png"), PNG).unwrap();
        std::fs::write(sitio.join("notas.txt"), "privado").unwrap();
        std::fs::write(sitio.parent().unwrap().join("x.png"), PNG).unwrap();
        std::fs::write(home.join("secreto.css"), "fuera").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(home.join("secreto.css"), sitio.join("escapa.css")).unwrap();
        std::fs::write(cwd.join("informe.md"), "# Informe\n![a](img/a.png)").unwrap();
        let s = said(&session(&home));
        let page = grant("r1", &cwd, &home, Some(&s), "~/Desktop/outputs/pilas/sitio/index.html").unwrap();
        let rest = page.rel[PREFIX.len()..].to_string();
        let id = rest.split('/').next().unwrap().to_string();
        let r = respond("r1", &rest, false, None, None);
        assert_eq!(r.status(), StatusCode::OK);
        assert!(r.headers()["Content-Type"].to_str().unwrap().starts_with("text/html"));
        assert!(String::from_utf8_lossy(r.body()).contains("pilasVista"), "lleva el espía de errores");
        assert!(!String::from_utf8_lossy(respond("r1", &rest, true, None, None).body()).contains("pilasVista"), "raw: tal cual");
        // Sus recursos relativos, de SU carpeta.
        let css = respond("r1", &format!("{id}/s.css"), false, Some("null"), None);
        assert_eq!((css.status(), css.body().as_slice()), (StatusCode::OK, b"body{color:red}".as_slice()));
        assert_eq!(css.headers()["Access-Control-Allow-Origin"], "*", "la página aislada puede cargar su CSS");
        let img = respond("r1", &format!("{id}/img/a.png"), false, Some("null"), None);
        assert_eq!(img.status(), StatusCode::OK);
        assert!(img.headers().get("Access-Control-Allow-Origin").is_none(), "pero no leer imágenes con fetch");
        assert_eq!(img.headers()["X-Content-Type-Options"], "nosniff");
        // Lo que DEBE fallar.
        assert_eq!(respond("r1", &format!("{id}/notas.txt"), false, None, None).status(), StatusCode::NOT_FOUND, "no es un recurso");
        assert_eq!(respond("r1", &format!("{id}/../x.png"), false, None, None).status(), StatusCode::NOT_FOUND, "fuera de su carpeta");
        #[cfg(unix)]
        assert_eq!(respond("r1", &format!("{id}/escapa.css"), false, None, None).status(), StatusCode::NOT_FOUND, "enlace que escapa");
        assert_eq!(respond("r2", &rest, false, None, None).status(), StatusCode::NOT_FOUND, "otra ejecución");
        assert_eq!(respond("r1", "0000000000000000/index.html", false, None, None).status(), StatusCode::NOT_FOUND, "permiso inventado");
        assert_eq!(respond("r1", &format!("{id}//etc/passwd"), false, None, None).status(), StatusCode::NOT_FOUND);
        // Una imagen sola: sin recursos.
        let x = grant("r1", &cwd, &home, Some(&s), "~/Desktop/outputs/pilas/x.png").unwrap();
        let xrest = &x.rel[PREFIX.len()..];
        let r = respond("r1", xrest, false, None, None);
        assert_eq!((r.status(), r.body().as_slice()), (StatusCode::OK, PNG));
        assert_eq!(r.headers()["Content-Type"], "image/png");
        let xid = xrest.split('/').next().unwrap();
        assert_eq!(respond("r1", &format!("{xid}/sitio/s.css"), false, None, None).status(), StatusCode::NOT_FOUND);
        let _ = std::fs::remove_dir_all(&base);
    }
}
