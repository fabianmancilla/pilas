//! Agentes (Equipo › Agentes, docs/UX-EQUIPO.md): los `.md` de pi-subagents que el usuario crea, edita y
//! prueba desde Pilas.
//!
//! - Dónde: `~/.pilas/agent/agents/<nombre>.md` (todos los proyectos) o `<carpeta>/.pi/agents/<nombre>.md`
//!   (solo ese proyecto). pi-subagents los lee al arrancar cada proceso de Pi: valen desde la siguiente tarea.
//! - Formato: frontmatter de pi-subagents (`name`, `display_name`, `description`, `model`, `thinking`,
//!   `tools`, `max_turns`, `allowed_subagents`, `prompt_mode`) + `pilas_permisos` (lo lee el guardián:
//!   «Solo mirar» se niega sin preguntar), `pilas_figura` (cómo se ve en Pilas) y las instrucciones en el cuerpo.
//! - Probar: `engine/scripts/agent-test.mjs`, uno por modelo, en una copia de la carpeta; resultados en
//!   `<datos>/pruebas-agentes/<nombre>/<prueba>/` (datos = `~/.pilas` o la carpeta de `PILAS_DB`).

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::db::{now_ms, Db};

/// Los de serie (pi-subagents) que se pueden personalizar con un archivo del mismo nombre.
pub const BUILTINS: [&str; 3] = ["general-purpose", "Explore", "Plan"];

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentDef {
    /// El tipo (`subagent_type`): sale del nombre visible, o el de serie que personaliza.
    pub name: String,
    pub label: String,
    /// Cuándo usarlo (lo lee el modelo principal).
    pub description: String,
    pub instructions: String,
    /// `proveedor/id`; vacío = el de la tarea.
    pub model: Option<String>,
    /// `no` | `bajo` | `medio` | `alto`; vacío = el de la tarea.
    pub thinking: Option<String>,
    /// `mirar` | `editar` | `todo`.
    pub caps: String,
    /// Herramientas una por una (vacío = las de `caps`).
    pub tools: Vec<String>,
    /// 0 = sin límite.
    pub max_turns: u32,
    /// Proyecto donde vale; vacío = todos.
    pub project_id: Option<String>,
    /// `general-purpose` | `Explore` | `Plan` si personaliza uno de serie.
    pub builtin: Option<String>,
    /// `prompt_mode: append` (como General) o `replace` (por defecto).
    pub prompt_mode: Option<String>,
    /// `enabled: false` en el archivo: pi-subagents no lo ofrece; Pilas tampoco como «quién lo hace».
    pub disabled: bool,
    /// Silueta y color con que se reconoce (`pila-0`, src/work/figures.ts); vacío = sale del nombre.
    pub figure: Option<String>,
    /// Archivo (al leerlo).
    pub path: Option<String>,
}

const THINKING: [(&str, &str); 4] = [("no", "off"), ("bajo", "low"), ("medio", "medium"), ("alto", "high")];

/// `alto` → `high` (lo que entiende Pi).
pub fn thinking_en(es: &str) -> Option<&'static str> {
    THINKING.iter().find(|(e, _)| *e == es).map(|(_, en)| *en)
}

pub fn caps_tools(caps: &str) -> Vec<String> {
    let t: &[&str] = match caps {
        "mirar" => &["read", "grep", "find", "ls", "bash"],
        "editar" => &["read", "grep", "find", "ls", "bash", "edit", "write"],
        _ => &[],
    };
    t.iter().map(|s| s.to_string()).collect()
}

/// «Revisor de cambios» → `revisor-de-cambios`.
pub fn slug(label: &str) -> String {
    let mut out = String::new();
    for c in label.trim().to_lowercase().chars() {
        let c = match c {
            'á' | 'à' | 'ä' | 'â' => 'a',
            'é' | 'è' | 'ë' | 'ê' => 'e',
            'í' | 'ì' | 'ï' | 'î' => 'i',
            'ó' | 'ò' | 'ö' | 'ô' => 'o',
            'ú' | 'ù' | 'ü' | 'û' => 'u',
            'ñ' => 'n',
            c => c,
        };
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.trim_end_matches('-').chars().take(48).collect()
}

/// `silueta-color`: qué siluetas y colores hay lo sabe la interfaz; aquí solo que sea una línea de YAML segura.
fn is_figure(s: &str) -> bool {
    s.split_once('-').is_some_and(|(shape, hue)| {
        (1..=16).contains(&shape.len()) && shape.bytes().all(|b| b.is_ascii_lowercase()) && (1..=2).contains(&hue.len()) && hue.bytes().all(|b| b.is_ascii_digit())
    })
}

fn q(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// El `.md` de pi-subagents.
#[cfg(test)]
pub fn to_markdown(d: &AgentDef) -> String {
    to_markdown_keeping(d, &[])
}

/// Claves del frontmatter que Pilas entiende y reescribe; las demás se conservan tal cual.
const KNOWN_KEYS: [&str; 11] = ["name", "display_name", "description", "model", "thinking", "tools", "max_turns", "prompt_mode", "pilas_permisos", "pilas_figura", "allowed_subagents"];

/// Las líneas del frontmatter que Pilas no entiende (`enabled`, `skills`, `isolated`, un
/// `allowed_subagents` con lista…): al guardar desde Pilas un agente escrito a mano, no se pierden.
pub fn unknown_lines(text: &str) -> Vec<String> {
    let t = text.trim_start_matches('\u{feff}');
    let Some((fm, _)) = t.strip_prefix("---").and_then(|r| r.split_once("\n---")) else { return vec![] };
    // None = una clave que Pilas reescribe (sus continuaciones se descartan con ella).
    let mut out: Vec<Option<String>> = vec![];
    for line in fm.lines() {
        let l = line.trim_end_matches('\r');
        if l.trim().is_empty() {
            continue;
        }
        // Continuación de un valor de varias líneas (lista YAML): va con la clave anterior.
        if l.starts_with(' ') || l.starts_with('\t') || l.starts_with('-') {
            if let Some(Some(last)) = out.last_mut() {
                last.push('\n');
                last.push_str(l);
            }
            continue;
        }
        let key = l.split_once(':').map(|(k, _)| k.trim()).unwrap_or("");
        let v = l.split_once(':').map(|(_, v)| v.trim()).unwrap_or("");
        let known = KNOWN_KEYS.contains(&key) && !(key == "allowed_subagents" && !matches!(v, "" | "all" | "none" | "true" | "false"));
        out.push(if known { None } else { Some(l.to_string()) });
    }
    out.into_iter().flatten().collect()
}

/// Como `to_markdown`, más las líneas que no entiende Pilas (`unknown_lines` del archivo de antes).
pub fn to_markdown_keeping(d: &AgentDef, extra: &[String]) -> String {
    let mut fm = vec![format!("name: {}", d.name)];
    if !d.label.is_empty() && d.label != d.name {
        fm.push(format!("display_name: {}", q(&d.label)));
    }
    fm.push(format!("description: {}", q(&d.description)));
    if let Some(m) = d.model.as_deref().filter(|m| !m.is_empty()) {
        fm.push(format!("model: {m}"));
    }
    if let Some(t) = d.thinking.as_deref().and_then(|t| THINKING.iter().find(|(es, _)| *es == t)) {
        fm.push(format!("thinking: {}", t.1));
    }
    let tools = if d.tools.is_empty() { caps_tools(&d.caps) } else { d.tools.clone() };
    if !tools.is_empty() {
        fm.push(format!("tools: {}", tools.join(", ")));
    }
    let list_allowed = extra.iter().any(|l| l.starts_with("allowed_subagents"));
    if d.caps == "todo" && !list_allowed {
        fm.push("allowed_subagents: all".into());
    }
    if d.max_turns > 0 {
        fm.push(format!("max_turns: {}", d.max_turns));
    }
    if let Some(p) = d.prompt_mode.as_deref().filter(|p| *p == "append") {
        fm.push(format!("prompt_mode: {p}"));
    }
    fm.push(format!("pilas_permisos: {}", if d.caps.is_empty() { "editar" } else { &d.caps }));
    if let Some(f) = d.figure.as_deref().filter(|f| is_figure(f)) {
        fm.push(format!("pilas_figura: {f}"));
    }
    fm.extend(extra.iter().cloned());
    format!("---\n{}\n---\n\n{}\n", fm.join("\n"), d.instructions.trim())
}

/// Lee un `.md` (de Pilas o escrito a mano: lo que no entiende lo deja en su valor por omisión).
pub fn from_markdown(text: &str, file_stem: &str) -> AgentDef {
    let t = text.trim_start_matches('\u{feff}');
    let mut d = AgentDef { name: file_stem.to_string(), caps: "editar".into(), ..Default::default() };
    let (fm, body) = match t.strip_prefix("---").and_then(|r| r.split_once("\n---")) {
        Some((fm, rest)) => (fm, rest.split_once('\n').map(|(_, b)| b).unwrap_or("")),
        None => ("", t),
    };
    let mut tools_line = None;
    let mut perm = None;
    let mut allowed = false;
    for line in fm.lines() {
        let Some((k, v)) = line.split_once(':') else { continue };
        let k = k.trim();
        let mut v = v.trim().to_string();
        if v.starts_with('"') && v.ends_with('"') && v.len() >= 2 {
            v = serde_json::from_str::<String>(&v).unwrap_or_else(|_| v[1..v.len() - 1].to_string());
        } else if v.starts_with('\'') && v.ends_with('\'') && v.len() >= 2 {
            v = v[1..v.len() - 1].replace("''", "'");
        }
        match k {
            "name" if !v.is_empty() => d.name = v,
            "display_name" => d.label = v,
            "description" => d.description = v,
            "model" => d.model = Some(v).filter(|s| !s.is_empty()),
            "thinking" => d.thinking = THINKING.iter().find(|(_, en)| *en == v).map(|(es, _)| es.to_string()),
            "tools" => tools_line = Some(v),
            "max_turns" => d.max_turns = v.parse().unwrap_or(0),
            "prompt_mode" => d.prompt_mode = Some(v),
            "pilas_permisos" => perm = Some(v),
            "pilas_figura" => d.figure = Some(v).filter(|f| is_figure(f)),
            // `all`/`true` = puede lanzar cualquier subagente; una lista (`[Explore]`) no amplía permisos.
            "allowed_subagents" => allowed = matches!(v.as_str(), "all" | "true"),
            "enabled" => d.disabled = v == "false",
            _ => {}
        }
    }
    let tools: Vec<String> = tools_line
        .map(|l| l.trim_matches(|c| c == '[' || c == ']').split(',').map(|s| s.trim().trim_matches('"').to_lowercase()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    d.caps = match perm.as_deref() {
        Some(p @ ("mirar" | "editar" | "todo")) => p.to_string(),
        _ if allowed || tools.is_empty() => "todo".into(),
        _ if tools.iter().any(|t| t == "edit" || t == "write") => "editar".into(),
        _ => "mirar".into(),
    };
    // Solo se guardan si no son exactamente las de `caps` (se eligieron una por una).
    d.tools = if tools == caps_tools(&d.caps) { vec![] } else { tools };
    if d.label.is_empty() {
        d.label = d.name.clone();
    }
    if BUILTINS.contains(&d.name.as_str()) {
        d.builtin = Some(d.name.clone());
    }
    d.instructions = body.trim().to_string();
    d
}

// ─────────────────────────── Dónde viven ───────────────────────────

fn global_dir() -> Result<PathBuf, String> {
    Ok(crate::pi::agent_dir()?.join("agents"))
}

fn project_dir(folder: &str) -> PathBuf {
    Path::new(folder).join(".pi").join("agents")
}

/// `~/.pilas` (o la carpeta de `PILAS_DB` en una Pilas de prueba).
fn data_dir() -> PathBuf {
    if let Some(db) = std::env::var_os("PILAS_DB") {
        if let Some(p) = Path::new(&db).parent() {
            return p.to_path_buf();
        }
    }
    dirs::home_dir().unwrap_or_default().join(".pilas")
}

fn tests_dir(name: &str) -> PathBuf {
    let s = slug(name);
    data_dir().join("pruebas-agentes").join(if s.is_empty() { "agente".to_string() } else { s })
}

pub fn read_dir_defs(dir: &Path, project_id: Option<&str>) -> Vec<AgentDef> {
    let Ok(rd) = std::fs::read_dir(dir) else { return vec![] };
    let mut out = vec![];
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().is_none_or(|x| x != "md") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&p) else { continue };
        let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        let mut d = from_markdown(&text, &stem);
        d.project_id = project_id.map(String::from);
        d.path = Some(p.to_string_lossy().to_string());
        out.push(d);
    }
    out
}

fn dir_for(db: &Db, project_id: Option<&str>) -> Result<PathBuf, String> {
    match project_id {
        None => global_dir(),
        Some(id) => {
            let p = db.project_get(id)?.ok_or("el proyecto no existe")?;
            Ok(project_dir(&p.folder))
        }
    }
}

// ─────────────────────────── Pruebas ───────────────────────────

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRun {
    pub model: String,
    /// Herramientas que va usando (como las ve la prueba).
    pub tools: Vec<Value>,
    pub denied: Vec<String>,
    pub turns: u32,
    pub phase: String,
    /// El resultado al terminar (`resultado.json`).
    pub result: Option<Value>,
    pub waiting: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestRun {
    pub id: String,
    pub agent: String,
    pub task: String,
    pub where_label: String,
    pub started_at: i64,
    pub runs: Vec<ModelRun>,
    pub done: bool,
    /// Las instrucciones con que se probó (para «pruebas anteriores»).
    pub instructions: String,
}

#[derive(Default)]
pub struct AgentTests(StdMutex<HashMap<String, TestRun>>);

fn script() -> PathBuf {
    crate::pi::engine_dir().join("scripts").join("agent-test.mjs")
}

/// Corre la prueba de un modelo y va anotando lo que pasa.
async fn run_one(tests: Arc<AgentTests>, id: String, i: usize, input: Value) {
    let set = |f: &dyn Fn(&mut ModelRun)| {
        if let Ok(mut m) = tests.0.lock() {
            if let Some(r) = m.get_mut(&id).and_then(|t| t.runs.get_mut(i)) {
                f(r);
            }
        }
    };
    set(&|r| r.waiting = false);
    let mut cmd = tokio::process::Command::new(crate::pi::node());
    cmd.arg(script()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    crate::platform::prepare(&mut cmd);
    let mut child = match cmd.spawn() {
        Ok(c) => {
            // Si Pilas se cierra de golpe, la prueba (y el Pi que lanza) se va con ella.
            crate::platform::tie(&c);
            c
        }
        Err(e) => {
            let msg = format!("no pude lanzar Node: {e}");
            set(&|r| r.result = Some(json!({"done": true, "ok": false, "error": msg})));
            return;
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input.to_string().as_bytes()).await;
    }
    if let Some(out) = child.stdout.take() {
        let mut lines = BufReader::new(out).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            if v["done"] == true {
                set(&|r| {
                    r.phase = "done".into();
                    r.result = Some(v.clone());
                });
                continue;
            }
            match v["phase"].as_str().unwrap_or("") {
                "tool" => set(&|r| r.tools.push(v["tool"].clone())),
                "toolEnd" => set(&|r| {
                    let id = &v["tool"]["id"];
                    if let Some(t) = r.tools.iter_mut().rev().find(|t| &t["id"] == id) {
                        *t = v["tool"].clone();
                    }
                }),
                "denied" => set(&|r| r.denied.push(v["what"].as_str().unwrap_or("").to_string())),
                "turn" => set(&|r| r.turns = v["n"].as_u64().unwrap_or(0) as u32),
                p => set(&|r| r.phase = p.to_string()),
            }
        }
    }
    let _ = child.wait().await;
    set(&|r| {
        if r.result.is_none() {
            r.result = Some(json!({"done": true, "ok": false, "error": "la prueba terminó sin resultado"}));
        }
        r.phase = "done".into();
    });
}

/// Una prueba de agente tiene cargado (o va a cargar) un modelo local: el pool no admite otra tarea
/// local mientras tanto, ni otra prueba usa uno (memoria unificada: dos congelaron Windows).
static LOCAL_TEST: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn local_test_running() -> bool {
    LOCAL_TEST.load(std::sync::atomic::Ordering::SeqCst)
}

/// Toma el turno local de las pruebas; `false` si ya lo tiene otra.
pub(crate) fn take_local_test() -> bool {
    LOCAL_TEST.compare_exchange(false, true, std::sync::atomic::Ordering::SeqCst, std::sync::atomic::Ordering::SeqCst).is_ok()
}

/// Suelta el turno local al soltarse (también si la prueba no llega a arrancar).
struct LocalGuard(Option<Arc<crate::pool::Pool>>);

impl Drop for LocalGuard {
    fn drop(&mut self) {
        if let Some(pool) = self.0.take() {
            release_local_test(&pool);
        }
    }
}

/// Suelta el turno local y deja pasar a las tareas locales que esperaban.
pub(crate) fn release_local_test(pool: &crate::pool::Pool) {
    LOCAL_TEST.store(false, std::sync::atomic::Ordering::SeqCst);
    pool.reconsider();
}

// ─────────────────────────── Comandos ───────────────────────────

type DbState<'a> = State<'a, Arc<Db>>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentItem {
    #[serde(flatten)]
    pub def: AgentDef,
    /// Última prueba: `{ok, of, at}`.
    pub last_test: Option<Value>,
}

fn last_test(name: &str) -> Option<Value> {
    let h = history(name, 1);
    let t = h.first()?;
    let runs = t["runs"].as_array()?;
    let ok = runs.iter().filter(|r| r["ok"] == true).count();
    Some(json!({"ok": ok, "of": runs.len(), "at": t["at"]}))
}

/// Pruebas guardadas de un agente, las más nuevas primero.
fn history(name: &str, limit: usize) -> Vec<Value> {
    let dir = tests_dir(name);
    let Ok(rd) = std::fs::read_dir(&dir) else { return vec![] };
    let mut dirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    dirs.reverse();
    dirs.into_iter()
        .take(limit)
        .filter_map(|d| {
            let meta: Value = serde_json::from_str(&std::fs::read_to_string(d.join("prueba.json")).ok()?).ok()?;
            let mut runs = vec![];
            for i in 0..8 {
                let f = d.join(format!("m{i}")).join("resultado.json");
                if let Ok(t) = std::fs::read_to_string(&f) {
                    if let Ok(mut v) = serde_json::from_str::<Value>(&t) {
                        // Sin el detalle de cada herramienta (pesa): solo el resumen.
                        let n = v["tools"].as_array().map(|a| a.len()).unwrap_or(0);
                        v["toolCount"] = json!(n);
                        v.as_object_mut().map(|o| o.remove("tools"));
                        runs.push(v);
                    }
                }
            }
            Some(json!({"id": d.file_name()?.to_string_lossy(), "at": meta["at"], "task": meta["task"], "instructions": meta["instructions"], "runs": runs}))
        })
        .collect()
}

#[tauri::command]
pub async fn agents_list(db: DbState<'_>) -> Result<Vec<AgentItem>, String> {
    let mut defs = read_dir_defs(&global_dir()?, None);
    for p in db.projects_list(false)? {
        defs.extend(read_dir_defs(&project_dir(&p.folder), Some(&p.id)));
    }
    defs.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
    Ok(defs.into_iter().map(|d| AgentItem { last_test: last_test(&d.name), def: d }).collect())
}

/// Guardar (nuevo o cambiado). `previous`: el archivo que tenía (si cambió de lugar, se borra).
/// El tipo (`name`, lo que guardan tareas, proyectos y rutinas como `agente/<name>`) se fija al
/// crearlo: cambiar el nombre visible no lo cambia.
#[tauri::command]
pub async fn agent_save(db: DbState<'_>, def: AgentDef, previous: Option<String>) -> Result<AgentDef, String> {
    let mut d = def;
    d.label = d.label.trim().to_string();
    d.description = d.description.trim().to_string();
    d.instructions = d.instructions.trim().to_string();
    if d.label.is_empty() {
        return Err("ponle un nombre".into());
    }
    let prev = match previous.filter(|p| !p.is_empty()) {
        Some(p) => Some(agent_file(&db, Path::new(&p))?),
        None => None,
    };
    let old_text = prev.as_ref().and_then(|p| std::fs::read_to_string(p).ok());
    let kept = match (&old_text, &prev) {
        (Some(t), Some(p)) => Some(from_markdown(t, &file_stem(p)).name),
        _ => None,
    };
    d.name = d.builtin.clone().filter(|b| BUILTINS.contains(&b.as_str())).or(kept).unwrap_or_else(|| slug(&d.label));
    if d.name.is_empty() {
        return Err("el nombre necesita al menos una letra o número".into());
    }
    if d.description.is_empty() {
        return Err("falta «Cuándo usarlo»: es lo que lee el modelo principal para llamarlo".into());
    }
    if !["mirar", "editar", "todo"].contains(&d.caps.as_str()) {
        d.caps = "editar".into();
    }
    if d.model.as_deref().is_some_and(not_pi_model) {
        return Err("un agente corre en Pi: elige un modelo (no Claude Code ni otro agente)".into());
    }
    let dir = dir_for(&db, d.project_id.as_deref())?;
    let path = dir.join(format!("{}.md", d.name));
    let same = |a: &Path| norm(a) == norm(&path);
    if path.exists() && !prev.as_deref().is_some_and(same) {
        return Err(format!("ya hay un agente «{}» ahí", d.name));
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
    let extra = old_text.as_deref().map(unknown_lines).unwrap_or_default();
    let text = to_markdown_keeping(&d, &extra);
    crate::pi::write_atomic(&path, &text)?;
    if let Some(p) = prev.filter(|p| !same(p)) {
        let _ = std::fs::remove_file(p);
    }
    // Lo que quedó en el archivo (tal como se leerá después: la vista no ve «Cambios sin guardar»).
    let mut out = from_markdown(&text, &d.name);
    out.project_id = d.project_id.clone();
    out.path = Some(path.to_string_lossy().to_string());
    Ok(out)
}

fn file_stem(p: &Path) -> String {
    p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default()
}

/// Ruta comparable (en Windows, sin distinguir mayúsculas).
fn norm(p: &Path) -> String {
    let c = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = c.to_string_lossy().replace('/', "\\");
    let s = s.strip_prefix(r"\\?\").unwrap_or(&s).trim_end_matches('\\').to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

/// `p` es el `.md` de un agente en una carpeta de agentes de Pilas (la de todos o la `.pi/agents` de
/// un proyecto): lo que llega de la ventana no puede borrar ni escribir otra cosa.
fn agent_file(db: &Db, p: &Path) -> Result<PathBuf, String> {
    let bad = || "eso no es un agente".to_string();
    let stem = file_stem(p);
    if p.extension().is_none_or(|x| !x.eq_ignore_ascii_case("md")) || stem.is_empty() || stem.starts_with('.') || stem.contains(['/', '\\', ':']) {
        return Err(bad());
    }
    let parent = norm(p.parent().ok_or_else(bad)?);
    let mut dirs = vec![global_dir()?];
    dirs.extend(db.projects_list(true)?.iter().map(|p| project_dir(&p.folder)));
    if !dirs.iter().any(|d| norm(d) == parent) {
        return Err(bad());
    }
    Ok(p.to_path_buf())
}

/// Quién usa el agente `name` como «quién lo hace» (proyectos y rutinas).
fn used_by(db: &Db, name: &str) -> Result<Vec<String>, String> {
    let v = format!("{}{name}", crate::worker::AGENT_PREFIX);
    let mut out = vec![];
    for p in db.projects_list(false)? {
        if p.default_model.as_deref() == Some(v.as_str()) {
            out.push(format!("el proyecto «{}»", p.name));
        }
    }
    for r in db.routines_list(None)? {
        if r.model.as_deref() == Some(v.as_str()) {
            out.push(format!("la rutina «{}»", r.title));
        }
    }
    Ok(out)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Removed {
    pub path: String,
    pub content: String,
    /// Proyectos y rutinas que lo tenían como «quién lo hace» (fallarán hasta restaurarlo).
    #[serde(default)]
    pub used_by: Vec<String>,
}

/// Eliminar (devuelve lo necesario para «Deshacer»).
#[tauri::command]
pub async fn agent_delete(db: DbState<'_>, path: String) -> Result<Removed, String> {
    let p = agent_file(&db, Path::new(&path))?;
    let content = std::fs::read_to_string(&p).map_err(|e| format!("no pude leerlo: {e}"))?;
    let used = used_by(&db, &from_markdown(&content, &file_stem(&p)).name)?;
    std::fs::remove_file(&p).map_err(|e| format!("no pude borrarlo: {e}"))?;
    Ok(Removed { path, content, used_by: used })
}

#[tauri::command]
pub async fn agent_restore(db: DbState<'_>, removed: Removed) -> Result<(), String> {
    let p = agent_file(&db, Path::new(&removed.path))?;
    if p.exists() {
        return Err("ya hay otro agente con ese nombre".into());
    }
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    crate::pi::write_atomic(&p, &removed.content)
}

/// Borrador con el modelo predeterminado a partir de una frase (sin predeterminado, el ayudante usa el
/// primero con cuenta).
#[tauri::command]
pub async fn agent_draft(text: String) -> Result<Value, String> {
    let agent = crate::pi::agent_dir()?;
    let model = crate::pi::default_model(&agent).unwrap_or_default();
    crate::helpers::run(&crate::pi::engine_dir(), &agent, "agent-draft", &json!({"text": text, "model": model}), Duration::from_secs(120)).await
}

/// Probar `def` (sin guardar) con hasta 3 modelos. `project_id`: en una copia de su carpeta; vacío =
/// carpeta vacía. Los modelos locales van de uno en uno (y no si una tarea ya usa uno).
#[tauri::command]
pub async fn agent_test(
    db: DbState<'_>,
    pool: State<'_, Arc<crate::pool::Pool>>,
    tests: State<'_, Arc<AgentTests>>,
    def: AgentDef,
    task: String,
    models: Vec<String>,
    project_id: Option<String>,
) -> Result<TestRun, String> {
    if task.trim().is_empty() {
        return Err("escribe una tarea de prueba".into());
    }
    if models.is_empty() || models.len() > 3 {
        return Err("elige de 1 a 3 modelos".into());
    }
    if let Some(m) = models.iter().find(|m| not_pi_model(m)) {
        return Err(format!("{m} no es un modelo de Pi: los agentes corren en Pi"));
    }
    let agent = crate::pi::agent_dir()?;
    crate::pi::ensure_guard_extension(&agent, &crate::pi::engine_dir())?;
    let has_local = models.iter().any(|m| crate::pi::is_local_model(&agent, m));
    // Primero el turno (desde aquí el pool ya no admite otra tarea local), luego ver si ya hay una.
    if has_local && !take_local_test() {
        return Err("otra prueba está usando un modelo local: espera a que termine o prueba con modelos remotos".into());
    }
    let local_guard = LocalGuard(has_local.then(|| pool.inner().clone()));
    if has_local {
        if let Some(m) = pool.local_in_use() {
            return Err(format!("una tarea está usando {m} (local): para no cargar dos modelos locales a la vez, prueba con modelos remotos o espera a que termine"));
        }
        // El router de llama.cpp de Pilas (local.rs): la prueba lo necesita aunque no haya tareas.
        if let Some(l) = crate::local::global() {
            l.ensure();
        }
    }
    let (folder, where_label) = match project_id.as_deref() {
        Some(id) => {
            let p = db.project_get(id)?.ok_or("el proyecto no existe")?;
            (Some(p.folder.clone()), format!("copia de {}", p.name))
        }
        None => (None, "carpeta vacía".to_string()),
    };
    let name = if def.name.is_empty() { slug(&def.label) } else { def.name.clone() };
    let rnd = crate::ids::new_id("p");
    let id = format!("{}-{}", chrono_like(now_ms()), &rnd[rnd.len() - 4..]);
    let root = tests_dir(&name).join(&id);
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let started_at = now_ms();
    let meta = json!({"at": started_at, "task": task, "models": models, "project": project_id, "where": where_label, "instructions": def.instructions, "def": def});
    std::fs::write(root.join("prueba.json"), serde_json::to_string_pretty(&meta).unwrap_or_default()).map_err(|e| e.to_string())?;
    let thinking = def.thinking.as_deref().and_then(|t| THINKING.iter().find(|(es, _)| *es == t)).map(|(_, en)| *en);
    let tools = if def.tools.is_empty() { caps_tools(&def.caps) } else { def.tools.clone() };
    let run = TestRun {
        id: id.clone(),
        agent: name.clone(),
        task: task.clone(),
        where_label,
        started_at,
        runs: models
            .iter()
            .map(|m| ModelRun { model: m.clone(), tools: vec![], denied: vec![], turns: 0, phase: "queued".into(), result: None, waiting: true })
            .collect(),
        done: false,
        instructions: def.instructions.clone(),
    };
    {
        let mut m = tests.0.lock().map_err(|_| "estado bloqueado")?;
        // Las terminadas que nadie volvió a leer (se cambió de vista) no se quedan para siempre.
        let now = now_ms();
        m.retain(|_, t| !(t.done && now - t.started_at > 3_600_000));
        m.insert(id.clone(), run.clone());
    }
    let cli = crate::pi::pi_cli(&crate::pi::engine_dir());
    let inputs: Vec<(usize, bool, Value)> = models
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let input = json!({
                "def": {"name": name, "instructions": def.instructions, "tools": tools, "thinking": thinking, "caps": def.caps, "maxTurns": def.max_turns},
                "model": m, "task": task, "folder": folder, "agentDir": agent, "out": root.join(format!("m{i}")), "cli": cli,
            });
            (i, crate::pi::is_local_model(&agent, m), input)
        })
        .collect();
    let tests = tests.inner().clone();
    tauri::async_runtime::spawn(async move {
        // Remotos a la vez; los locales después, de uno en uno.
        let mut handles = vec![];
        for (i, _, input) in inputs.iter().filter(|x| !x.1).cloned() {
            handles.push(tauri::async_runtime::spawn(run_one(tests.clone(), id.clone(), i, input)));
        }
        for (i, _, input) in inputs.iter().filter(|x| x.1).cloned() {
            run_one(tests.clone(), id.clone(), i, input).await;
        }
        drop(local_guard);
        for h in handles {
            let _ = h.await;
        }
        if let Ok(mut m) = tests.0.lock() {
            if let Some(t) = m.get_mut(&id) {
                t.done = true;
            }
        }
    });
    Ok(run)
}

/// `agente/…`, `claude-code/…` o `codex-cli/…`: valores de «quién lo hace» que no son modelos de Pi (worker.rs).
fn not_pi_model(m: &str) -> bool {
    crate::worker::not_pi_model(m)
}

/// `20261210-1430`: ordena las carpetas de pruebas por fecha.
fn chrono_like(ms: i64) -> String {
    let secs = ms / 1000;
    let days = secs.div_euclid(86_400);
    let (y, mo, d) = civil(days);
    let s = secs.rem_euclid(86_400);
    format!("{y:04}{mo:02}{d:02}-{:02}{:02}{:02}", s / 3600, (s % 3600) / 60, s % 60)
}

/// Días desde 1970 → (año, mes, día) en UTC (algoritmo de Howard Hinnant).
fn civil(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// La prueba en curso de un agente (al volver a su ficha se retoma, y no se lanza otra encima).
#[tauri::command]
pub fn agent_test_active(tests: State<'_, Arc<AgentTests>>, agent: String) -> Result<Option<TestRun>, String> {
    let m = tests.0.lock().map_err(|_| "estado bloqueado")?;
    Ok(m.values().filter(|t| t.agent == agent && !t.done).max_by_key(|t| t.started_at).cloned())
}

#[tauri::command]
pub fn agent_test_status(tests: State<'_, Arc<AgentTests>>, id: String) -> Result<TestRun, String> {
    let mut m = tests.0.lock().map_err(|_| "estado bloqueado")?;
    let t = m.get(&id).cloned().ok_or("esa prueba ya no está")?;
    if t.done {
        // Ya quedó en disco: se suelta de memoria al leerla terminada.
        m.remove(&id);
    }
    Ok(t)
}

#[tauri::command]
pub async fn agent_tests(name: String) -> Result<Vec<Value>, String> {
    Ok(history(&name, 10))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ida_y_vuelta_del_archivo() {
        let d = AgentDef {
            label: "Revisor de cambios".into(),
            name: "revisor-de-cambios".into(),
            description: "Revisa \"lo que cambió\"\nantes de cerrar.".into(),
            instructions: "1. Mira el diff.\n2. Reporta.".into(),
            model: Some("zai/glm-5.4".into()),
            thinking: Some("medio".into()),
            caps: "mirar".into(),
            max_turns: 30,
            ..Default::default()
        };
        let md = to_markdown(&d);
        assert!(md.contains("tools: read, grep, find, ls, bash"));
        assert!(md.contains("thinking: medium") && md.contains("pilas_permisos: mirar"));
        let back = from_markdown(&md, "x");
        assert_eq!(back.name, "revisor-de-cambios");
        assert_eq!(back.label, "Revisor de cambios");
        assert_eq!(back.description, d.description);
        assert_eq!(back.instructions, d.instructions);
        assert_eq!(back.thinking.as_deref(), Some("medio"));
        assert_eq!(back.caps, "mirar");
        assert!(back.tools.is_empty(), "las de «mirar» no se guardan una por una");
        assert_eq!(back.max_turns, 30);
    }

    #[test]
    fn archivo_escrito_a_mano() {
        let md = "---\nname: auditor\ndescription: Security Code Reviewer\ntools: read, grep, find, bash\nmodel: anthropic/claude-opus-4-6\n---\n\nYou are a security auditor.\n";
        let d = from_markdown(md, "auditor");
        assert_eq!(d.caps, "mirar");
        assert_eq!(d.tools, vec!["read", "grep", "find", "bash"]);
        assert_eq!(d.label, "auditor");
        let todo = from_markdown("---\ndescription: x\n---\nhola", "general");
        assert_eq!(todo.caps, "todo");
        assert_eq!(from_markdown("---\nname: Explore\n---\n", "e").builtin.as_deref(), Some("Explore"));
    }

    #[test]
    fn lo_que_no_entiende_se_conserva() {
        let md = "---\nname: security_auditor\ndisplay_name: Auditor\ndescription: x\ntools: read, grep\nallowed_subagents: [Explore]\nenabled: false\nskills:\n  - seguridad\n  - git\nisolated: true\n---\n\nHola.\n";
        let d = from_markdown(md, "security_auditor");
        assert_eq!(d.caps, "mirar", "una lista de subagentes no amplía permisos");
        assert!(d.disabled);
        let extra = unknown_lines(md);
        assert_eq!(extra, vec!["allowed_subagents: [Explore]", "enabled: false", "skills:\n  - seguridad\n  - git", "isolated: true"]);
        let mut e = d.clone();
        e.label = "Auditor de seguridad".into();
        let out = to_markdown_keeping(&e, &extra);
        assert!(out.contains("name: security_auditor\n"), "el tipo no cambia: {out}");
        assert!(out.contains("enabled: false") && out.contains("  - git") && out.contains("allowed_subagents: [Explore]"));
        assert!(!out.contains("allowed_subagents: all"));
        let back = from_markdown(&out, "security_auditor");
        assert_eq!((back.caps.as_str(), back.disabled, back.label.as_str()), ("mirar", true, "Auditor de seguridad"));
        // Lo que Pilas reescribe no se duplica (tampoco sus continuaciones).
        assert!(unknown_lines("---\nname: a\ntools:\n  - read\nmodel: x/y\n---\n").is_empty());
    }

    #[test]
    fn la_figura_se_guarda_y_se_lee() {
        let mut d = AgentDef { name: "a".into(), caps: "mirar".into(), figure: Some("rombo-11".into()), ..Default::default() };
        let md = to_markdown(&d);
        assert!(md.contains("\npilas_figura: rombo-11\n"), "{md}");
        assert_eq!(from_markdown(&md, "a").figure.as_deref(), Some("rombo-11"));
        // Es de Pilas: al guardar no se duplica como si fuera una línea ajena.
        assert!(unknown_lines(&md).is_empty());
        // Sin figura no se escribe nada; una que no lo es no entra al archivo ni sale de él.
        for f in [None, Some("rombo".into()), Some("x\nenabled: false-1".into()), Some("Rombo-1".into())] {
            d.figure = f;
            assert!(!to_markdown(&d).contains("pilas_figura"));
        }
        assert_eq!(from_markdown("---\npilas_figura: ???\n---\n", "a").figure, None);
    }

    #[test]
    fn nombres_y_fechas() {
        assert_eq!(slug("Revisor de pantallas (UI)"), "revisor-de-pantallas-ui");
        assert_eq!(slug("Diseño   Ñandú"), "diseno-nandu");
        assert_eq!(chrono_like(0), "19700101-000000");
        assert_eq!(chrono_like(1_796_876_726_000).len(), 15);
    }
}
