//! Modelos locales sin LM Studio (Equipo, fase 3; mediciones en docs/MOTORES-LOCALES.md).
//!
//! Pilas corre su propio llama.cpp en **modo router** (`llama-server` sin modelo): un proceso
//! liviano (~45 MB) que carga cada modelo al primer pedido, en un proceso hijo con los ajustes
//! medidos de ese modelo (MTP, borradores, n-gramas, adaptador), y lo descarga tras 10 min sin uso.
//! `--models-max 1`: un solo modelo cargado a la vez (memoria unificada: dos pesados congelaron
//! Windows). Es la pieza estándar de llama.cpp y Pi la entiende como cualquier servidor compatible.
//!
//! - **Registro** (`~/.pilas/motores/modelos.json`, `PILAS_MOTORES_DIR`): los modelos dados de alta
//!   con sus archivos y ajustes. Es la única fuente: de ahí salen el `.ini` de presets del router y
//!   el proveedor `local` de `models.json` (Pi). El formato de pensamiento de cada modelo se deduce
//!   de su plantilla de chat (cabecera GGUF), no de una lista de modelos conocidos.
//! - **Motor**: un build fijo (versión + SHA-256 del ejecutable). Si falta o no coincide, no arranca
//!   y lo dice; nunca usa otro llama.cpp que encuentre por ahí.
//! - **Vida**: lo arranca el primer proceso de Pi (como los embeddings), se apaga cuando ya no hay
//!   procesos, muere con Pilas (Job Object: sus hijos heredan el Job) y se relanza si se cae.
//! - Puerto y llave por instancia de Pilas (`<agente>/motor-local.json`): el `baseUrl` de
//!   `models.json` tiene que coincidir con el router de ESA instancia.

use std::{
    collections::BTreeMap,
    fs::File,
    io::{BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex as StdMutex, MutexGuard, OnceLock, Weak},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::{process::Command, sync::oneshot};

/// Un build fijo de llama.cpp (se descarga solo con permiso y se verifica por SHA-256).
pub struct EngineBuild {
    pub name: &'static str,
    /// Carpeta bajo `~/.pilas/motores`.
    pub dir: &'static str,
    pub exe_sha256: &'static str,
    pub zip_url: &'static str,
    pub zip_sha256: &'static str,
}

/// ROCm para gfx1151 de Lemonade (proyecto de AMD): el más rápido aquí en los modelos medidos
/// (docs/MOTORES-LOCALES.md §6). Digest del zip confirmado con la API de GitHub.
pub const ENGINE: EngineBuild = EngineBuild {
    name: "llama.cpp ROCm gfx1151 (Lemonade b1404)",
    dir: "llamacpp-rocm-lemonade/b1404",
    exe_sha256: "c0e71a97b06d34de8b6f287bf03ecca8b27072d75d9c7313a2bac3d8113277dc",
    zip_url: "https://github.com/lemonade-sdk/llamacpp-rocm/releases/download/b1404/llama-b1404-windows-rocm-gfx1151-x64.zip",
    zip_sha256: "4d17d5c9dd34b2b74135a7b485cb543c66b758a51c923c22a2b985dc4530cce0",
};

const CRASH_LIMIT: usize = 3;
const CRASH_WINDOW: Duration = Duration::from_secs(120);
/// Un modelo sin pedidos en este rato se descarga (el router sigue y lo vuelve a cargar al pedirlo).
const MODEL_IDLE_SECS: u32 = 600;

// ───────────────────────────── Registro ─────────────────────────────

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Registry {
    #[serde(default = "one")]
    pub version: u32,
    #[serde(default)]
    pub modelos: Vec<LocalModel>,
}

fn one() -> u32 {
    1
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct LocalModel {
    /// Nombre para el router y para Pi (`local/<id>`): minúsculas, números, `.`, `-`, `_`.
    pub id: String,
    pub nombre: String,
    /// El GGUF (la primera parte si viene en varias).
    pub archivo: String,
    /// Proyector de imágenes (`mmproj`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proyector: Option<String>,
    /// LoRA (p. ej. el adaptador para Pi de harness-hub).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adaptador: Option<String>,
    /// Modelo borrador para la decodificación especulativa (`-md`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub borrador: Option<String>,
    /// Contexto en tokens (`-c`); es también el `contextWindow` que ve Pi.
    pub contexto: u32,
    /// Otros argumentos de llama-server sin guiones (`spec-type`, `temp`…).
    #[serde(default)]
    pub ajustes: BTreeMap<String, Value>,
    /// `auto` (de la plantilla), `qwen`, `enable_thinking`, `reasoning_effort` o `ninguno`.
    #[serde(default = "auto")]
    pub pensamiento: String,
    /// Lo medido al darlo de alta, para mostrarlo (texto libre).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub medido: Option<String>,
}

fn auto() -> String {
    "auto".into()
}

pub fn motores_dir() -> Option<PathBuf> {
    match std::env::var_os("PILAS_MOTORES_DIR") {
        Some(d) => Some(PathBuf::from(d)),
        None => dirs::home_dir().map(|h| h.join(".pilas").join("motores")),
    }
}

pub fn load_registry(dir: &Path) -> Result<Registry, String> {
    let path = dir.join("modelos.json");
    match std::fs::read_to_string(&path) {
        Ok(t) => serde_json::from_str(&t).map_err(|e| format!("{} inválido: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Registry::default()),
        Err(e) => Err(format!("no pude leer {}: {e}", path.display())),
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '-' | '_'))
}

// ───────────────────────────── GGUF ─────────────────────────────

/// Lo que Pilas necesita de la cabecera de un GGUF (sin leer los pesos).
#[derive(Debug, Default, PartialEq)]
pub struct GgufInfo {
    pub architecture: Option<String>,
    pub context_length: Option<u64>,
    pub chat_template: Option<String>,
}

/// Lee las claves de la cabecera hasta tener lo que hace falta. Los arreglos (el vocabulario) se
/// saltan sin cargarlos.
pub fn read_gguf(path: &Path) -> Result<GgufInfo, String> {
    let f = File::open(path).map_err(|e| format!("no pude abrir {}: {e}", path.display()))?;
    let mut r = BufReader::with_capacity(1 << 16, f);
    gguf_header(&mut r).map_err(|e| format!("{}: {e}", path.display()))
}

fn gguf_header<R: Read + Seek>(r: &mut R) -> Result<GgufInfo, String> {
    let mut magic = [0u8; 4];
    r.read_exact(&mut magic).map_err(|e| e.to_string())?;
    if &magic != b"GGUF" {
        return Err("no es un GGUF".into());
    }
    let version = rd_u32(r)?;
    if version < 2 {
        return Err(format!("GGUF versión {version} no soportada"));
    }
    let _tensors = rd_u64(r)?;
    let kv = rd_u64(r)?;
    let mut info = GgufInfo::default();
    for _ in 0..kv.min(100_000) {
        let key = rd_str(r)?;
        let ty = rd_u32(r)?;
        let wanted_ctx = info.architecture.as_ref().is_some_and(|a| key == format!("{a}.context_length"));
        match (key.as_str(), ty) {
            ("general.architecture", 8) => info.architecture = Some(rd_str(r)?),
            ("tokenizer.chat_template", 8) => info.chat_template = Some(rd_str(r)?),
            (_, 4) if wanted_ctx => info.context_length = Some(rd_u32(r)? as u64),
            (_, 10) if wanted_ctx => info.context_length = Some(rd_u64(r)?),
            _ => skip_value(r, ty)?,
        }
        if info.chat_template.is_some() && info.context_length.is_some() {
            break;
        }
    }
    Ok(info)
}

fn rd_u32<R: Read>(r: &mut R) -> Result<u32, String> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u32::from_le_bytes(b))
}

fn rd_u64<R: Read>(r: &mut R) -> Result<u64, String> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u64::from_le_bytes(b))
}

fn rd_str<R: Read>(r: &mut R) -> Result<String, String> {
    let n = rd_u64(r)?;
    if n > 64 << 20 {
        return Err("cadena demasiado larga en la cabecera".into());
    }
    let mut b = vec![0u8; n as usize];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&b).into_owned())
}

fn scalar_size(ty: u32) -> Option<i64> {
    match ty {
        0 | 1 | 7 => Some(1),
        2 | 3 => Some(2),
        4..=6 => Some(4),
        10..=12 => Some(8),
        _ => None,
    }
}

fn skip_value<R: Read + Seek>(r: &mut R, ty: u32) -> Result<(), String> {
    if let Some(n) = scalar_size(ty) {
        return r.seek(SeekFrom::Current(n)).map(|_| ()).map_err(|e| e.to_string());
    }
    match ty {
        8 => {
            let n = rd_u64(r)?;
            r.seek(SeekFrom::Current(n as i64)).map(|_| ()).map_err(|e| e.to_string())
        }
        9 => {
            let elem = rd_u32(r)?;
            let n = rd_u64(r)?;
            if let Some(size) = scalar_size(elem) {
                return r.seek(SeekFrom::Current(size * n as i64)).map(|_| ()).map_err(|e| e.to_string());
            }
            for _ in 0..n {
                skip_value(r, elem)?;
            }
            Ok(())
        }
        t => Err(format!("tipo {t} desconocido en la cabecera")),
    }
}

// ───────────────────────────── Pensamiento ─────────────────────────────

/// Cómo se le pide a un modelo que razone (o no), según lo que entiende su plantilla de chat.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Thinking {
    /// `chat_template_kwargs.enable_thinking` + `preserve_thinking` (Qwen, LFM3).
    Qwen,
    /// `chat_template_kwargs.enable_thinking` (GLM).
    EnableThinking,
    /// `chat_template_kwargs.reasoning_effort` con niveles por nombre (Inkling).
    ReasoningEffort,
    None,
}

pub fn thinking_from_template(template: &str) -> Thinking {
    if template.contains("preserve_thinking") && template.contains("enable_thinking") {
        Thinking::Qwen
    } else if template.contains("enable_thinking") {
        Thinking::EnableThinking
    } else if template.contains("reasoning_effort") {
        Thinking::ReasoningEffort
    } else {
        Thinking::None
    }
}

fn thinking_of(m: &LocalModel, template: Option<&str>) -> Thinking {
    match m.pensamiento.as_str() {
        "qwen" => Thinking::Qwen,
        "enable_thinking" => Thinking::EnableThinking,
        "reasoning_effort" => Thinking::ReasoningEffort,
        "ninguno" => Thinking::None,
        _ => template.map(thinking_from_template).unwrap_or(Thinking::None),
    }
}

// ───────────────────────────── Lo que se genera ─────────────────────────────

/// Un modelo listo para el router: sus archivos existen y se sabe cómo razona.
#[derive(Debug, Clone, PartialEq)]
pub struct Ready {
    pub model: LocalModel,
    pub thinking: Thinking,
}

fn ini_value(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        other => other.to_string(),
    }
}

/// Presets del router (`--models-preset`): globales + una sección por modelo.
pub fn preset_ini(models: &[Ready]) -> String {
    let mut s = String::from("version = 1\n\n; Generado por Pilas desde ~/.pilas/motores/modelos.json: no lo edites a mano.\n[*]\n");
    s.push_str(&format!("ngl = 99\nfa = on\nnp = 1\njinja = true\nsleep-idle-seconds = {MODEL_IDLE_SECS}\nstop-timeout = 15\n"));
    for r in models {
        let m = &r.model;
        s.push_str(&format!("\n[{}]\nmodel = {}\nc = {}\n", m.id, m.archivo, m.contexto));
        if let Some(p) = &m.proyector {
            s.push_str(&format!("mmproj = {p}\n"));
        }
        if let Some(p) = &m.adaptador {
            s.push_str(&format!("lora = {p}\n"));
        }
        if let Some(p) = &m.borrador {
            s.push_str(&format!("model-draft = {p}\nngld = 99\n"));
        }
        for (k, v) in &m.ajustes {
            // Lo que maneja el router o la sección (puerto, modelo…) no se puede pisar desde aquí.
            if matches!(k.as_str(), "model" | "m" | "host" | "port" | "api-key" | "alias" | "c" | "ctx-size" | "mmproj" | "lora" | "model-draft" | "md") {
                continue;
            }
            if k.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                s.push_str(&format!("{k} = {}\n", ini_value(v).replace(['\r', '\n'], " ")));
            }
        }
    }
    s
}

/// El proveedor `local` de `models.json`.
pub fn provider_json(models: &[Ready], port: u16, key: &str) -> Value {
    let list: Vec<Value> = models
        .iter()
        .map(|r| {
            let m = &r.model;
            let mut o = json!({
                "id": m.id,
                "name": format!("{} (local)", m.nombre),
                "reasoning": r.thinking != Thinking::None,
                "input": if m.proyector.is_some() { json!(["text", "image"]) } else { json!(["text"]) },
                "contextWindow": m.contexto,
                "maxTokens": (m.contexto / 4).clamp(1024, 16_384),
            });
            let compat = match r.thinking {
                Thinking::Qwen => Some(json!({ "thinkingFormat": "qwen-chat-template" })),
                Thinking::EnableThinking => Some(json!({ "thinkingFormat": "chat-template", "chatTemplateKwargs": { "enable_thinking": { "$var": "thinking.enabled" } } })),
                Thinking::ReasoningEffort => {
                    o["thinkingLevelMap"] = json!({ "off": "none" });
                    Some(json!({ "thinkingFormat": "chat-template", "chatTemplateKwargs": { "reasoning_effort": { "$var": "thinking.effort" } } }))
                }
                Thinking::None => None,
            };
            if let Some(c) = compat {
                o["compat"] = c;
            }
            o
        })
        .collect();
    json!({
        "baseUrl": format!("http://127.0.0.1:{port}/v1"),
        "api": "openai-completions",
        "apiKey": key,
        "models": list,
    })
}

/// Pone (o quita, si no hay modelos) el proveedor `local` en `models.json`, sin tocar los demás.
pub fn sync_models_json(agent_dir: &Path, provider: Option<Value>) -> Result<bool, String> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let path = agent_dir.join("models.json");
    let mut json: Value = match std::fs::read_to_string(&path) {
        Ok(t) => serde_json::from_str(&t).map_err(|e| format!("models.json inválido ({}): {e}", path.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(e) => return Err(format!("no pude leer {}: {e}", path.display())),
    };
    let root = json.as_object_mut().ok_or("models.json no es un objeto")?;
    let providers = root.entry("providers").or_insert_with(|| json!({}));
    let providers = providers.as_object_mut().ok_or("models.json: providers no es un objeto")?;
    let before = providers.get("local").cloned();
    match &provider {
        Some(p) => {
            providers.insert("local".into(), p.clone());
        }
        None => {
            providers.remove("local");
        }
    }
    if before == provider {
        return Ok(false);
    }
    let text = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    crate::pi::write_atomic(&path, &(text + "\n"))?;
    Ok(true)
}

// ───────────────────────────── Estado por instancia ─────────────────────────────

#[derive(Debug, Default, Serialize, Deserialize)]
struct InstanceState {
    #[serde(default)]
    puerto: u16,
    #[serde(default)]
    llave: String,
    /// Modelos que ya se mostraron en los selectores una vez (los nuevos se agregan a
    /// `enabledModels` al darlos de alta; si después los ocultas, se quedan ocultos).
    #[serde(default)]
    conocidos: Vec<String>,
}

fn port_free(port: u16) -> bool {
    port != 0 && std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

// ───────────────────────────── Motor ─────────────────────────────

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "estado", rename_all = "camelCase")]
pub enum EngineStatus {
    Listo { exe: String },
    Falta { carpeta: String },
    Distinto { exe: String, sha256: String },
}

pub fn engine_status(motores: &Path) -> EngineStatus {
    let dir = motores.join(ENGINE.dir);
    let exe = dir.join("llama-server.exe");
    let Ok(bytes) = std::fs::read(&exe) else {
        return EngineStatus::Falta { carpeta: dir.to_string_lossy().into_owned() };
    };
    let sha: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    if sha == ENGINE.exe_sha256 {
        EngineStatus::Listo { exe: exe.to_string_lossy().into_owned() }
    } else {
        EngineStatus::Distinto { exe: exe.to_string_lossy().into_owned(), sha256: sha }
    }
}

/// Lo que dejó listo `prepare` (para la UI y para arrancar).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub engine: String,
    /// De dónde se descarga el motor (con permiso) y su SHA-256.
    pub engine_url: String,
    pub engine_sha256: String,
    pub status: EngineStatus,
    pub models: Vec<String>,
    /// Modelos del registro que no se pudieron usar y por qué.
    pub skipped: Vec<(String, String)>,
    pub port: u16,
    /// Si el router corre ahora (lo carga `overview()`).
    pub running: bool,
}

pub struct LocalEngine {
    exe: Option<PathBuf>,
    preset: PathBuf,
    log: PathBuf,
    port: u16,
    key: String,
    overview: Overview,
    inner: StdMutex<Inner>,
    me: Weak<LocalEngine>,
}

#[derive(Default)]
struct Inner {
    running: Option<Running>,
    generation: u64,
    crashes: Vec<Instant>,
    last_needed: Option<Instant>,
}

struct Running {
    generation: u64,
    kill: Option<oneshot::Sender<()>>,
    #[cfg(windows)]
    _job: win32job::Job,
}

static GLOBAL: OnceLock<Arc<LocalEngine>> = OnceLock::new();

/// El motor de esta instancia (lo fija `lib.rs` al arrancar).
pub fn global() -> Option<Arc<LocalEngine>> {
    GLOBAL.get().cloned()
}

pub fn set_global(engine: Arc<LocalEngine>) {
    let _ = GLOBAL.set(engine);
}

/// Al abrir Pilas: lee el registro, verifica el motor y deja `models.json` y los presets al día
/// (así los modelos aparecen en los selectores aunque el router todavía no corra).
pub fn prepare(agent_dir: &Path) -> Arc<LocalEngine> {
    let motores = motores_dir().unwrap_or_else(|| agent_dir.join("motores"));
    prepare_with(agent_dir, &motores, &motores)
}

/// `registry_dir` tiene `modelos.json`; `engines` tiene los builds (`<ENGINE.dir>/llama-server.exe`).
pub fn prepare_with(agent_dir: &Path, registry_dir: &Path, engines: &Path) -> Arc<LocalEngine> {
    let state_path = agent_dir.join("motor-local.json");
    let preset = agent_dir.join("motor-local.ini");
    let log = agent_dir.join("motor-local.log");
    let mut state: InstanceState = std::fs::read_to_string(&state_path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let mut skipped = vec![];
    let registry = load_registry(registry_dir).unwrap_or_else(|e| {
        skipped.push(("modelos.json".into(), e));
        Registry::default()
    });
    let mut ready = vec![];
    for m in registry.modelos {
        if !valid_id(&m.id) {
            skipped.push((m.id.clone(), "nombre inválido (minúsculas, números, punto, guion)".into()));
            continue;
        }
        let missing = [Some(&m.archivo), m.proyector.as_ref(), m.adaptador.as_ref(), m.borrador.as_ref()].into_iter().flatten().find(|p| !Path::new(p).is_file()).cloned();
        if let Some(p) = missing {
            skipped.push((m.id.clone(), format!("no encuentro {p}")));
            continue;
        }
        let info = read_gguf(Path::new(&m.archivo));
        let template = info.as_ref().ok().and_then(|i| i.chat_template.clone());
        if let Err(e) = &info {
            skipped.push((m.id.clone(), e.clone()));
            continue;
        }
        let thinking = thinking_of(&m, template.as_deref());
        ready.push(Ready { model: m, thinking });
    }
    let status = engine_status(engines);
    let exe = match &status {
        EngineStatus::Listo { exe } => Some(PathBuf::from(exe)),
        _ => None,
    };
    if !port_free(state.puerto) {
        state.puerto = crate::embed::free_port().unwrap_or(0);
    }
    if state.llave.is_empty() {
        state.llave = crate::embed::random_token();
    }
    let provider = (!ready.is_empty() && state.puerto != 0).then(|| provider_json(&ready, state.puerto, &state.llave));
    if let Err(e) = sync_models_json(agent_dir, provider) {
        eprintln!("[motor local] {e}");
    }
    let _ = crate::pi::write_atomic(&preset, &preset_ini(&ready));
    // Los recién dados de alta aparecen en los selectores (una vez).
    let new: Vec<String> = ready.iter().map(|r| format!("local/{}", r.model.id)).filter(|id| !state.conocidos.contains(id)).collect();
    if !new.is_empty() {
        if let Err(e) = crate::pi::models_show(agent_dir, &new) {
            eprintln!("[motor local] {e}");
        }
        state.conocidos.extend(new);
    }
    if let Ok(t) = serde_json::to_string_pretty(&state) {
        let _ = crate::pi::write_atomic(&state_path, &t);
    }
    for (id, why) in &skipped {
        eprintln!("[motor local] {id}: {why}");
    }
    let overview = Overview {
        engine: ENGINE.name.into(),
        engine_url: ENGINE.zip_url.into(),
        engine_sha256: ENGINE.zip_sha256.into(),
        status,
        models: ready.iter().map(|r| r.model.id.clone()).collect(),
        skipped,
        port: state.puerto,
        running: false,
    };
    Arc::new_cyclic(|me| LocalEngine {
        exe,
        preset,
        log,
        port: state.puerto,
        key: state.llave,
        overview,
        inner: StdMutex::new(Inner::default()),
        me: me.clone(),
    })
}

impl LocalEngine {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn overview(&self) -> Overview {
        let mut o = self.overview.clone();
        o.running = self.running();
        o
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn usable(&self) -> bool {
        self.exe.is_some() && self.port != 0 && !self.overview.models.is_empty()
    }

    /// Arranca el router si hay modelos y no corre (no espera a que escuche: el primer pedido de Pi
    /// reintenta). Devuelve si quedó corriendo.
    pub fn ensure(&self) -> bool {
        if !self.usable() {
            return false;
        }
        let mut i = self.lock();
        i.last_needed = Some(Instant::now());
        if i.running.is_some() {
            return true;
        }
        let now = Instant::now();
        i.crashes.retain(|t| now.duration_since(*t) < CRASH_WINDOW);
        if i.crashes.len() >= CRASH_LIMIT {
            return false;
        }
        match self.spawn(&mut i) {
            Ok(()) => true,
            Err(e) => {
                eprintln!("[motor local] {e}");
                false
            }
        }
    }

    pub fn running(&self) -> bool {
        self.lock().running.is_some()
    }

    /// Alguien lo sigue necesitando (hay procesos de Pi o una prueba con modelo local).
    pub fn touch(&self) {
        self.lock().last_needed = Some(Instant::now());
    }

    /// Lo apaga si lleva `idle` sin que nadie lo necesite.
    pub fn reap(&self, idle: Duration) {
        let stale = {
            let i = self.lock();
            i.running.is_some() && i.last_needed.is_none_or(|t| t.elapsed() >= idle)
        };
        if stale {
            eprintln!("[motor local] sin procesos que lo usen: apago el router");
            self.stop();
        }
    }


    pub fn stop(&self) {
        let kill = self.lock().running.as_mut().and_then(|r| r.kill.take());
        if let Some(tx) = kill {
            let _ = tx.send(());
        }
    }

    fn spawn(&self, i: &mut Inner) -> Result<(), String> {
        let exe = self.exe.as_ref().ok_or("falta el motor")?;
        let log = File::create(&self.log).map_err(|e| format!("no pude crear {}: {e}", self.log.display()))?;
        let log2 = log.try_clone().map_err(|e| e.to_string())?;
        let mut cmd = Command::new(exe);
        cmd.arg("--models-preset")
            .arg(&self.preset)
            .args(["--models-max", "1", "--host", "127.0.0.1", "--port", &self.port.to_string(), "--api-key", &self.key, "--no-webui"])
            .current_dir(exe.parent().unwrap_or(Path::new(".")))
            .stdin(Stdio::null())
            .stdout(Stdio::from(log))
            .stderr(Stdio::from(log2))
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let mut child = cmd.spawn().map_err(|e| format!("no pude lanzar {}: {e}", exe.display()))?;
        // Los modelos corren en procesos hijos del router: heredan este Job y mueren con Pilas.
        #[cfg(windows)]
        let job = {
            let job = win32job::Job::create().map_err(|e| format!("Job Object: {e}"))?;
            let mut info = job.query_extended_limit_info().map_err(|e| format!("Job Object: {e}"))?;
            info.limit_kill_on_job_close();
            job.set_extended_limit_info(&info).map_err(|e| format!("Job Object: {e}"))?;
            if let Some(handle) = child.raw_handle() {
                job.assign_process(handle as isize).map_err(|e| format!("Job Object: {e}"))?;
            }
            job
        };
        i.generation += 1;
        let generation = i.generation;
        let pid = child.id().unwrap_or_default();
        let (kill_tx, kill_rx) = oneshot::channel::<()>();
        let weak = self.me.clone();
        tauri::async_runtime::spawn(async move {
            let (status, stopped) = tokio::select! {
                status = child.wait() => (status.ok(), false),
                _ = kill_rx => {
                    let _ = child.kill().await;
                    (child.wait().await.ok(), true)
                }
            };
            if let Some(s) = weak.upgrade() {
                s.on_exit(generation, status.and_then(|s| s.code()), stopped);
            }
        });
        eprintln!("[motor local] router de llama.cpp en el puerto {} (pid {pid})", self.port);
        i.running = Some(Running {
            generation,
            kill: Some(kill_tx),
            #[cfg(windows)]
            _job: job,
        });
        Ok(())
    }

    fn on_exit(&self, generation: u64, code: Option<i32>, stopped: bool) {
        let restart = {
            let mut i = self.lock();
            if !i.running.as_ref().is_some_and(|r| r.generation == generation) {
                return;
            }
            i.running = None;
            if stopped {
                return;
            }
            eprintln!("[motor local] el router terminó solo (código {code:?}); detalle en {}", self.log.display());
            let now = Instant::now();
            i.crashes.retain(|t| now.duration_since(*t) < CRASH_WINDOW);
            i.crashes.push(now);
            i.crashes.len() < CRASH_LIMIT
        };
        if restart {
            let weak = self.me.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(500)).await;
                if let Some(s) = weak.upgrade() {
                    s.ensure();
                }
            });
        }
    }
}

impl Drop for LocalEngine {
    fn drop(&mut self) {
        self.stop();
    }
}

#[tauri::command]
pub fn local_overview() -> Option<Overview> {
    global().map(|e| e.overview())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn kv_str(out: &mut Vec<u8>, k: &str, v: &str) {
        out.extend((k.len() as u64).to_le_bytes());
        out.extend(k.as_bytes());
        out.extend(8u32.to_le_bytes());
        out.extend((v.len() as u64).to_le_bytes());
        out.extend(v.as_bytes());
    }

    /// Una cabecera como la de llama.cpp: arquitectura, un arreglo de cadenas (el vocabulario),
    /// un arreglo de números, el contexto y la plantilla al final.
    fn fake_gguf(template: &str) -> Vec<u8> {
        let mut b = b"GGUF".to_vec();
        b.extend(3u32.to_le_bytes());
        b.extend(0u64.to_le_bytes());
        b.extend(5u64.to_le_bytes());
        kv_str(&mut b, "general.architecture", "qwen4exp");
        let k = "tokenizer.ggml.tokens";
        b.extend((k.len() as u64).to_le_bytes());
        b.extend(k.as_bytes());
        b.extend(9u32.to_le_bytes());
        b.extend(8u32.to_le_bytes());
        b.extend(3u64.to_le_bytes());
        for t in ["a", "bb", "<think>"] {
            b.extend((t.len() as u64).to_le_bytes());
            b.extend(t.as_bytes());
        }
        let k = "tokenizer.ggml.scores";
        b.extend((k.len() as u64).to_le_bytes());
        b.extend(k.as_bytes());
        b.extend(9u32.to_le_bytes());
        b.extend(6u32.to_le_bytes());
        b.extend(2u64.to_le_bytes());
        b.extend([0u8; 8]);
        let k = "qwen4exp.context_length";
        b.extend((k.len() as u64).to_le_bytes());
        b.extend(k.as_bytes());
        b.extend(4u32.to_le_bytes());
        b.extend(262_144u32.to_le_bytes());
        kv_str(&mut b, "tokenizer.chat_template", template);
        b
    }

    #[test]
    fn cabecera_gguf() {
        let info = gguf_header(&mut Cursor::new(fake_gguf("{{ enable_thinking }}{{ preserve_thinking }}"))).unwrap();
        assert_eq!(info.architecture.as_deref(), Some("qwen4exp"));
        assert_eq!(info.context_length, Some(262_144));
        assert_eq!(thinking_from_template(info.chat_template.as_deref().unwrap()), Thinking::Qwen);
        assert!(gguf_header(&mut Cursor::new(b"NOPE....".to_vec())).is_err());
    }

    #[test]
    fn pensamiento_por_plantilla() {
        assert_eq!(thinking_from_template("{% if enable_thinking %}<think>{% endif %}"), Thinking::EnableThinking);
        assert_eq!(thinking_from_template("{% set eff = reasoning_effort %}"), Thinking::ReasoningEffort);
        assert_eq!(thinking_from_template("{{ messages }}"), Thinking::None);
        let mut m = LocalModel { pensamiento: "ninguno".into(), ..Default::default() };
        assert_eq!(thinking_of(&m, Some("enable_thinking")), Thinking::None, "lo escrito en el registro manda");
        m.pensamiento = "auto".into();
        assert_eq!(thinking_of(&m, Some("enable_thinking")), Thinking::EnableThinking);
    }

    fn qwen() -> Ready {
        let mut ajustes = BTreeMap::new();
        ajustes.insert("spec-type".into(), json!("draft-mtp"));
        ajustes.insert("spec-draft-n-max".into(), json!(2));
        ajustes.insert("port".into(), json!(1)); // no se puede pisar
        ajustes.insert("mala clave".into(), json!(1));
        Ready {
            model: LocalModel {
                id: "qwen4-35b-a3b".into(),
                nombre: "Qwen4 35B-A3B".into(),
                archivo: "C:/m/q.gguf".into(),
                proyector: Some("C:/m/mmproj.gguf".into()),
                contexto: 65_536,
                ajustes,
                ..Default::default()
            },
            thinking: Thinking::Qwen,
        }
    }

    #[test]
    fn presets_del_router() {
        let mut inkling = qwen();
        inkling.model.id = "inkling".into();
        inkling.model.proyector = None;
        inkling.model.borrador = Some("C:/m/d.gguf".into());
        inkling.model.ajustes.clear();
        let ini = preset_ini(&[qwen(), inkling]);
        assert!(ini.contains("[*]\nngl = 99\nfa = on\nnp = 1\njinja = true\nsleep-idle-seconds = 600"));
        assert!(ini.contains("[qwen4-35b-a3b]\nmodel = C:/m/q.gguf\nc = 65536\nmmproj = C:/m/mmproj.gguf\nspec-draft-n-max = 2\nspec-type = draft-mtp\n"));
        assert!(!ini.contains("port =") && !ini.contains("mala clave"));
        assert!(ini.contains("[inkling]\nmodel = C:/m/q.gguf\nc = 65536\nmodel-draft = C:/m/d.gguf\nngld = 99\n"));
    }

    #[test]
    fn proveedor_para_pi() {
        let mut glm = qwen();
        glm.model.id = "glm".into();
        glm.model.proyector = None;
        glm.thinking = Thinking::EnableThinking;
        let mut ink = qwen();
        ink.model.id = "ink".into();
        ink.thinking = Thinking::ReasoningEffort;
        let mut plain = qwen();
        plain.model.id = "plain".into();
        plain.model.contexto = 2048;
        plain.thinking = Thinking::None;
        let p = provider_json(&[qwen(), glm, ink, plain], 9123, "llave");
        assert_eq!(p["baseUrl"], "http://127.0.0.1:9123/v1");
        assert_eq!(p["apiKey"], "llave");
        let m = p["models"].as_array().unwrap();
        assert_eq!(m[0]["compat"]["thinkingFormat"], "qwen-chat-template");
        assert_eq!(m[0]["input"], json!(["text", "image"]));
        assert_eq!(m[0]["maxTokens"], 16_384);
        assert_eq!(m[1]["compat"]["chatTemplateKwargs"]["enable_thinking"]["$var"], "thinking.enabled");
        assert_eq!(m[1]["input"], json!(["text"]));
        assert_eq!(m[2]["compat"]["chatTemplateKwargs"]["reasoning_effort"]["$var"], "thinking.effort");
        assert_eq!(m[2]["thinkingLevelMap"]["off"], "none");
        assert_eq!(m[3]["reasoning"], false);
        assert!(m[3].get("compat").is_none());
        assert_eq!(m[3]["maxTokens"], 1024);
    }

    #[test]
    fn models_json_conserva_lo_demas() {
        let dir = std::env::temp_dir().join(format!("pilas-local-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("models.json"), r#"{"providers":{"lmstudio":{"baseUrl":"http://localhost:1234/v1","models":[]}}}"#).unwrap();
        let p = provider_json(&[qwen()], 9000, "k");
        assert!(sync_models_json(&dir, Some(p.clone())).unwrap());
        assert!(!sync_models_json(&dir, Some(p)).unwrap(), "sin cambios no reescribe");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("models.json")).unwrap()).unwrap();
        assert!(v["providers"]["lmstudio"].is_object());
        assert_eq!(v["providers"]["local"]["models"][0]["id"], "qwen4-35b-a3b");
        assert!(sync_models_json(&dir, None).unwrap());
        let v: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("models.json")).unwrap()).unwrap();
        assert!(v["providers"].get("local").is_none() && v["providers"]["lmstudio"].is_object());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nombres_validos() {
        assert!(valid_id("qwen3.8-27b-pi") && valid_id("lfm3_1"));
        assert!(!valid_id("") && !valid_id("Qwen") && !valid_id("a b") && !valid_id("a/b"));
    }

    #[test]
    fn registro_con_valores_por_omision() {
        let r: Registry = serde_json::from_str(r#"{"modelos":[{"id":"x","nombre":"X","archivo":"C:/x.gguf","contexto":4096}]}"#).unwrap();
        assert_eq!(r.version, 1);
        assert_eq!(r.modelos[0].pensamiento, "auto");
        assert!(r.modelos[0].ajustes.is_empty());
    }

    fn llama_servers() -> usize {
        let out = std::process::Command::new("tasklist").args(["/FI", "IMAGENAME eq llama-server.exe", "/NH"]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).matches("llama-server.exe").count()
    }

    fn curl(args: &[&str]) -> String {
        let out = std::process::Command::new("curl").args(["-s", "--max-time", "120"]).args(args).output().unwrap();
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// Con el motor real y el modelo chico (LFM3 1.7B): registro → presets y models.json; el router
    /// arranca, carga el modelo al primer pedido, exige la llave y al pararlo no queda ningún
    /// llama-server (el del modelo es hijo del router y muere con su Job).
    /// `cargo test --lib -- --ignored motor_local_real --nocapture`
    #[test]
    #[ignore]
    fn motor_local_real() {
        let home = dirs::home_dir().unwrap();
        let gguf = home.join(".lmstudio/models/Mungert/LFM3-1.7B-GGUF/LFM3-1.7B-q4_k_m.gguf");
        assert!(gguf.is_file(), "falta {}", gguf.display());
        assert_eq!(llama_servers(), 0, "cierra los llama-server que estén corriendo antes de la prueba");
        let tmp = std::env::temp_dir().join(format!("pilas-motor-{}", std::process::id()));
        let (agent, registry) = (tmp.join("agent"), tmp.join("registro"));
        std::fs::create_dir_all(&agent).unwrap();
        std::fs::create_dir_all(&registry).unwrap();
        std::fs::write(agent.join("settings.json"), r#"{"enabledModels":["zai/glm-5.4"]}"#).unwrap();
        let reg = json!({ "modelos": [{ "id": "lfm3-1.7b", "nombre": "LFM3 1.7B", "archivo": gguf.to_string_lossy(), "contexto": 8192, "ajustes": { "temp": 0 } },
                                      { "id": "falta", "nombre": "Falta", "archivo": "C:/no/existe.gguf", "contexto": 4096 }] });
        std::fs::write(registry.join("modelos.json"), reg.to_string()).unwrap();
        let engines = home.join(".pilas").join("motores");

        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let eng = prepare_with(&agent, &registry, &engines);
            let o = eng.overview();
            assert!(matches!(o.status, EngineStatus::Listo { .. }), "{:?}", o.status);
            assert_eq!(o.models, ["lfm3-1.7b"]);
            assert_eq!(o.skipped.len(), 1, "el que no existe se salta y se dice por qué");
            let models: Value = serde_json::from_str(&std::fs::read_to_string(agent.join("models.json")).unwrap()).unwrap();
            assert_eq!(models["providers"]["local"]["models"][0]["compat"]["thinkingFormat"], "qwen-chat-template", "deducido de su plantilla");
            let settings = std::fs::read_to_string(agent.join("settings.json")).unwrap();
            assert!(settings.contains("local/lfm3-1.7b"), "dado de alta = a la vista: {settings}");

            assert!(eng.ensure());
            let url = eng.url();
            let key = format!("Authorization: Bearer {}", eng.key);
            let t0 = Instant::now();
            while !curl(&[&format!("{url}/health")]).contains("ok") {
                assert!(t0.elapsed() < Duration::from_secs(30), "el router no contestó");
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            assert!(curl(&[&format!("{url}/v1/models")]).contains("error"), "sin llave no responde");
            let body = r#"{"model":"lfm3-1.7b","messages":[{"role":"user","content":"Responde solo: hola"}],"max_tokens":30,"chat_template_kwargs":{"enable_thinking":false}}"#;
            let reply = curl(&["-H", &key, "-H", "Content-Type: application/json", "-d", body, &format!("{url}/v1/chat/completions")]);
            assert!(reply.contains("\"choices\""), "{reply}");
            assert_eq!(llama_servers(), 2, "router + el proceso del modelo");

            eng.stop();
            let t0 = Instant::now();
            while llama_servers() > 0 {
                assert!(t0.elapsed() < Duration::from_secs(20), "quedó un llama-server corriendo");
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            assert!(!eng.running());
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
