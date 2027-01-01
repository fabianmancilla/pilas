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
//! - **Motor**: un build de los que conoce el manifiesto (`motores.rs`), con su versión y el SHA-256 de su
//!   ejecutable. Si falta o no coincide, no arranca y lo dice; nunca usa otro llama.cpp que encuentre por ahí.
//!   Cuando sale uno nuevo, la página ofrece «Actualizar» (abajo, «Actualizar motor»).
//! - **Splash** (`SPLASH`): en Mac con M3 o posterior, el motor de los modelos recomendados; ahí escribe cerca
//!   de la mitad más rápido que llama.cpp.
//! - **Strata** (`local_strata.rs`): en Windows, el de los modelos en los que aquí le gana a llama.cpp.
//! - Los dos atienden un solo modelo por proceso, así que donde se usan lo que escucha en el puerto es el
//!   repartidor (`engine/services/motor.ts`), que enciende el motor de cada modelo, uno a la vez, y contesta lo
//!   mismo que el router.
//! - **Vida**: lo arranca el primer proceso de Pi (como los embeddings), se apaga cuando ya no hay
//!   procesos, muere con Pilas (Job Object: sus hijos heredan el Job) y se relanza si se cae.
//! - Puerto y llave por instancia de Pilas (`<agente>/motor-local.json`): el `baseUrl` de
//!   `models.json` tiene que coincidir con el router de ESA instancia.

use std::{
    collections::BTreeMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex as StdMutex, MutexGuard, OnceLock, Weak},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::{process::Command, sync::oneshot};

use crate::gguf::{read_gguf, GgufInfo};
use crate::local_strata;
use crate::motores::{self, Catalogo, EngineBuild};

/// Un build de un motor (se descarga solo con permiso y se verifica por SHA-256): véase `motores.rs`.

/// Si Splash corre en este equipo: Mac con M3 o posterior y macOS 26.4 o posterior.
pub fn splash_ok() -> bool {
    static OK: OnceLock<bool> = OnceLock::new();
    *OK.get_or_init(crate::platform::splash_ok)
}

/// El que se usa de cada pieza (`motores.rs`). La que no hay: sin motor.
fn activo(activos: &BTreeMap<String, Arc<EngineBuild>>, id: &str) -> Arc<EngineBuild> {
    activos.get(id).cloned().unwrap_or_else(motores::sin_motor)
}

/// Los motores que usa este equipo, tenga los modelos que tenga: llama.cpp y, donde corre, Splash. Los de
/// Strata se piden según el registro.
fn engines_here(activos: &BTreeMap<String, Arc<EngineBuild>>) -> Vec<Arc<EngineBuild>> {
    let mut v = vec![activo(activos, "llama")];
    if splash_ok() {
        v.push(activo(activos, "splash"));
    }
    v
}

/// Las piezas de Strata para `f`: el control y su motor.
fn piezas(activos: &BTreeMap<String, Arc<EngineBuild>>, f: &'static local_strata::Familia) -> [Arc<EngineBuild>; 2] {
    [activo(activos, local_strata::CONTROL), activo(activos, f.motor)]
}

/// El ejecutable de llama.cpp dentro de la carpeta de su build.
pub const ENGINE_EXE: &str = crate::platform::ENGINE_EXE;

const CRASH_LIMIT: usize = 3;
const CRASH_WINDOW: Duration = Duration::from_secs(120);
/// Un modelo sin pedidos en este rato se descarga (el router sigue y lo vuelve a cargar al pedirlo).
const MODEL_IDLE_SECS: u32 = 600;
/// Splash no se descarga: suelta la memoria y guarda en el disco lo que ya leyó, y así retoma una conversación
/// de 210K tokens en 6 s en vez de leerla otra vez (medido: 232 s). Pasado este rato sin procesos, se apaga.
pub const PAUSA_SPLASH: Duration = Duration::from_secs(2 * 60 * 60);
/// Lo más que ocupa Splash en la GPU. Sin tope, lo que guarda para no releer crece hasta donde lo deja la Mac
/// (medido con Qwen4: 25 GB con 100K tokens de conversación; con el tope, 23 GB con 210K).
const TOPE_SPLASH: &str = "26G";
/// Lo que se deja libre al decidir si un modelo cabe: la memoria compartida sale de la RAM, y Windows
/// y el escritorio crecen.
#[cfg(not(target_os = "macos"))]
const GPU_MARGIN_MB: u64 = 2048;
/// En Mac, el doble: con memoria unificada todo lo que la GPU puede usar sale de la misma RAM que el
/// sistema y las apps. Metal ya deja fuera ~1/4 de la RAM, pero lo que crecen a la par las apps (el
/// navegador, los agentes, Node) también sale de ahí, y pasarse no da error: macOS comprime y manda a disco.
#[cfg(target_os = "macos")]
const GPU_MARGIN_MB: u64 = 4096;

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
    /// `splash` o `strata`; nada si corre en llama.cpp.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub motor: Option<String>,
    /// Proyector de imágenes (`mmproj`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proyector: Option<String>,
    /// LoRA (p. ej. el adaptador para Pi de harness-hub).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adaptador: Option<String>,
    /// Modelo borrador para la decodificación especulativa (`-md`); para Splash, la carpeta que lo tiene.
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
    /// Si su plantilla usa `reasoning_effort`: los niveles que acepta (`none` = se puede apagar), preguntados al
    /// motor al darlo de alta. Vacío: sin medir, o los acepta todos.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub niveles: Option<Vec<String>>,
    /// Lo medido al darlo de alta, para mostrarlo (texto libre).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub medido: Option<String>,
    /// Cuándo se dio de alta (AAAA-MM-DD).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alta: Option<String>,
    /// La medición con la que se eligieron sus ajustes (Equipo › el modelo › «Lo que se midió»).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub medicion: Option<Medicion>,
    /// Si se ajustó a mano: cómo quedó al medirlo («Volver a lo medido») y cuándo se ajustó.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub medido_con: Option<crate::local_adjust::Setup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ajustado: Option<String>,
}

impl LocalModel {
    pub fn in_splash(&self) -> bool {
        self.motor.as_deref() == Some("splash")
    }

    pub fn in_strata(&self) -> bool {
        self.motor.as_deref() == Some("strata")
    }

    /// Corre en un motor para él solo, no en el router de llama.cpp. Su nombre, para mostrarlo.
    pub fn own_engine(&self) -> Option<&'static str> {
        if self.in_splash() {
            Some("Splash")
        } else if self.in_strata() {
            Some("Strata")
        } else {
            None
        }
    }

    /// El archivo de su borrador (el de Splash es una carpeta).
    pub fn draft_file(&self) -> Option<PathBuf> {
        self.borrador.as_ref().map(|b| if self.in_splash() { Path::new(b).join("model.safetensors") } else { PathBuf::from(b) })
    }

    /// Todos sus archivos, el modelo primero.
    fn files(&self) -> Vec<PathBuf> {
        let mut files = crate::gguf::shards(Path::new(&self.archivo));
        files.extend([&self.proyector, &self.adaptador].into_iter().flatten().map(PathBuf::from));
        files.extend(self.draft_file());
        files
    }
}

/// Cómo corre un modelo en este equipo, medido: la configuración elegida y las que se probaron.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Medicion {
    /// AAAA-MM-DD.
    pub fecha: String,
    /// Con qué motor se midió (el nombre del que se usaba).
    pub motor: String,
    /// Tokens por segundo al escribir y al leer, con la configuración elegida.
    #[serde(default)]
    pub escribe: Option<f64>,
    #[serde(default)]
    pub lee: Option<f64>,
    #[serde(default)]
    pub memoria_mb: Option<u64>,
    #[serde(default)]
    pub pruebas: Vec<Prueba>,
    /// La frase que explica la elección.
    #[serde(default)]
    pub resumen: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Prueba {
    pub nombre: String,
    #[serde(default)]
    pub escribe: Option<f64>,
    #[serde(default)]
    pub memoria_mb: Option<u64>,
    /// Lo que escribe comparado con correrlo sin acelerar: `referencia`, `identico`, `empate` (difiere
    /// solo donde dos palabras eran casi igual de probables), `cambia`, `no_cabe`, `no_hay`; `sin_comparar` en Splash.
    pub texto: String,
    #[serde(default)]
    pub nota: Option<String>,
    #[serde(default)]
    pub elegida: bool,
    /// Con qué se corrió (para elegirla en «Ajustar a mano»): contexto, argumentos `spec-*` y borrador.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contexto: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ajustes: Option<BTreeMap<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub borrador: Option<String>,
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

/// Los niveles con nombre que puede tener una plantilla, de menos a más. Son los de Pi; `none` es «apagado».
pub const NIVELES: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/// El `thinkingLevelMap` de Pi. Con los niveles medidos, los que la plantilla rechaza van en `null` (Pi no los
/// ofrece y usa el más cercano): mandarlos rompe la conversación con un error de la plantilla.
fn level_map(ok: &[String]) -> serde_json::Map<String, Value> {
    NIVELES.iter().map(|n| (if *n == "none" { "off" } else { n }.to_string(), if ok.iter().any(|x| x == n) { json!(n) } else { Value::Null })).collect()
}

/// Plantillas que se apagan con `enable_thinking` y además aceptan niveles (Qwen4): sin mandar el nivel,
/// razonarían siempre con el suyo por defecto, elija lo que elija quien usa Pilas. Apagado no se ofrece, aunque la
/// plantilla lo deje: sin razonar, Qwen4 dijo haber creado y borrado cosas sin usar ninguna herramienta (2 de 5
/// vueltas; razonando, 0 de 4). Lo más rápido es «bajo». Los ayudantes, que solo escriben texto, sí lo apagan
/// (engine/lib/thinking.ts › quickReasoning).
fn switch_and_levels(ok: &[String], preserve: bool) -> (Value, Value) {
    let mut map = level_map(ok);
    map.insert("off".into(), Value::Null);
    let mut kwargs = json!({ "enable_thinking": { "$var": "thinking.enabled" }, "reasoning_effort": { "$var": "thinking.effort", "omitWhenOff": true } });
    if preserve {
        kwargs["preserve_thinking"] = json!(true);
    }
    (Value::Object(map), json!({ "thinkingFormat": "chat-template", "chatTemplateKwargs": kwargs }))
}

/// No se ofrece apagarlo: porque su plantilla no deja, o porque ya tiene niveles (`switch_and_levels`).
pub(crate) fn always_thinks(thinking: Thinking, niveles: Option<&[String]>) -> bool {
    let Some(n) = niveles.filter(|n| !n.is_empty()) else { return false };
    match thinking {
        Thinking::None => false,
        Thinking::ReasoningEffort => !n.iter().any(|x| x == "none"),
        Thinking::Qwen | Thinking::EnableThinking => true,
    }
}

pub(crate) fn thinking_for(m: &LocalModel, template: Option<&str>) -> Thinking {
    thinking_of(m, template)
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
    /// `general.architecture` de su GGUF.
    pub arch: Option<String>,
}

pub(crate) fn ini_value(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        other => other.to_string(),
    }
}

/// Tope de una respuesta. Lo que el modelo razona también cuenta aquí: con 16K, Qwen4 lo agotaba pensando y
/// la tarea terminaba sin escribir nada. Pi lo recorta solo cuando al contexto ya no le cabe.
fn max_salida(contexto: u32) -> u32 {
    (contexto / 2).clamp(1024, 32_768)
}

/// Lo que puede razonar en cada respuesta: la mitad del tope, para que siempre quede con qué contestar.
pub(crate) fn max_razonar(contexto: u32) -> u32 {
    max_salida(contexto) / 2
}

/// Lo que queda libre cuando Pi resume lo anterior: un cuarto del contexto. Con lo que Pi aparta (16K), a uno
/// de 128K o más ya no le cabría una respuesta completa. Los modelos de proveedores siguen con lo de Pi.
fn reserva(contexto: u32) -> u32 {
    contexto / 4
}

/// Con esto cierra el razonamiento al llegar a su límite (la frase que Qwen sugiere para sus modelos).
const FIN_RAZONAR: &str = "... Considering the limited time, I have to give the solution based on the thinking directly now.";

/// Presets del router (`--models-preset`): globales + una sección por modelo.
pub fn preset_ini(models: &[Ready]) -> String {
    let mut s = String::from("version = 1\n\n; Generado por Pilas desde ~/.pilas/motores/modelos.json: no lo edites a mano.\n[*]\n");
    s.push_str(&format!("ngl = 99\nfa = on\nnp = 1\njinja = true\nsleep-idle-seconds = {MODEL_IDLE_SECS}\nstop-timeout = 15\n"));
    for r in models.iter().filter(|r| r.model.own_engine().is_none()) {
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
        if r.thinking != Thinking::None && !m.ajustes.contains_key("reasoning-budget") {
            s.push_str(&format!("reasoning-budget = {}\nreasoning-budget-message = {FIN_RAZONAR}\n", max_razonar(m.contexto)));
        }
    }
    s
}

/// Cómo se enciende Splash con un modelo: argumentos y variables. Sus datos van en la carpeta de Pilas y nunca
/// pregunta a internet; lo que guarda para no releer una conversación usa a lo más 8 GB del disco y se borra al
/// apagarse.
pub fn splash_command(m: &LocalModel, thinks: bool, splash: &EngineBuild, engines: &Path, port: &str, key: &str) -> (Vec<String>, BTreeMap<String, String>) {
    let root = engines.join(&splash.dir);
    let text = |p: PathBuf| p.to_string_lossy().into_owned();
    let mut a: Vec<String> = vec![text(root.join("python/bin/python3")), "-s".into(), "-u".into(), text(root.join("install/launcher.py")), "serve".into()];
    let mut add = |k: &str, v: String| a.extend([k.to_string(), v]);
    add("--model", format!("local/{}", m.id));
    add("--served-model-name", m.id.clone());
    add("--model-dir", m.archivo.clone());
    if let Some(b) = &m.borrador {
        add("--draft-model", b.clone());
    }
    add("--port", port.into());
    add("--max-context", m.contexto.to_string());
    add("--max-memory", TOPE_SPLASH.into());
    add("--max-cache-disk", "8G".into());
    // De apagarlo cuando nadie lo usa se encarga el repartidor.
    add("--idle-release", "off".into());
    for (k, name) in [("temp", "temperature"), ("top-p", "top_p"), ("top-k", "top_k"), ("min-p", "min_p"), ("repeat-penalty", "repetition_penalty")] {
        if let Some(v) = m.ajustes.get(k) {
            add("--sampling-default", format!("{name}={}", ini_value(v)));
        }
    }
    if thinks {
        add("--thinking-token-budget", max_razonar(m.contexto).to_string());
        add("--thinking-end-text", format!("\n\n{}\n</think>", FIN_RAZONAR.trim_start_matches("... ")));
    }
    match &m.proyector {
        Some(p) => add("--mmproj", p.clone()),
        None => a.push("--language-only".into()),
    }
    let mut env = BTreeMap::from([("HF_HUB_OFFLINE", "1".to_string()), ("PYTHONDONTWRITEBYTECODE", "1".into()), ("SPLASH_DATA_DIR", text(engines.join("splash/datos")))].map(|(k, v)| (k.to_string(), v)));
    if !key.is_empty() {
        env.insert("SPLASH_API_KEY".into(), key.into());
    }
    (a, env)
}

/// La configuración de Strata para `r`: dónde va y qué dice.
fn strata_config(r: &Ready, engines: &Path, agent_dir: &Path, activos: &BTreeMap<String, Arc<EngineBuild>>) -> Option<(PathBuf, Value)> {
    let f = local_strata::familia(r.arch.as_deref()).filter(|_| r.model.in_strata())?;
    let path = local_strata::config_path(agent_dir, &r.model.id);
    let [control, motor] = piezas(activos, f);
    let c = local_strata::config(&r.model, f, &control, &motor, r.thinking != Thinking::None, engines, &path.with_extension("log"));
    Some((path, c))
}

/// La configuración del repartidor (`engine/services/motor.ts`): el comando de cada motor y qué modelo va en
/// cuál. Los de llama.cpp comparten uno, su router. La llave no se escribe aquí: la pone él.
fn dispatcher_json(models: &[Ready], engines: &Path, agent_dir: &Path, preset: &Path, activos: &BTreeMap<String, Arc<EngineBuild>>) -> Value {
    let mut motores = serde_json::Map::new();
    let mut modelos = serde_json::Map::new();
    for r in models {
        let id = &r.model.id;
        if r.model.in_splash() {
            let (cmd, env) = splash_command(&r.model, r.thinking != Thinking::None, &activo(activos, "splash"), engines, "{puerto}", "{llave}");
            motores.insert(id.clone(), json!({ "cmd": cmd, "env": env, "pausa": "/v1/memory/release" }));
            modelos.insert(id.clone(), json!(id));
        } else if let Some((path, c)) = strata_config(r, engines, agent_dir, activos) {
            let (cmd, env) = local_strata::command(engines, &activo(activos, local_strata::CONTROL), &path, &c, "{puerto}", "{llave}");
            motores.insert(id.clone(), json!({ "cmd": cmd, "env": env }));
            modelos.insert(id.clone(), json!(id));
        } else {
            modelos.insert(id.clone(), json!(LLAMA));
        }
    }
    let llama = activo(activos, "llama");
    let mut cmd = vec![engines.join(&llama.dir).join(&llama.exe).to_string_lossy().into_owned()];
    cmd.extend(router_args(preset, "{puerto}", "{llave}"));
    motores.insert(LLAMA.into(), json!({ "cmd": cmd, "varios": true }));
    json!({ "inactivoSeg": MODEL_IDLE_SECS, "motores": motores, "modelos": modelos })
}

/// Cómo llama el repartidor al router de llama.cpp (el espacio lo distingue del nombre de un modelo).
const LLAMA: &str = "llama.cpp (varios)";

fn router_args(preset: &Path, port: &str, key: &str) -> Vec<String> {
    let preset = preset.to_string_lossy();
    ["--models-preset", &*preset, "--models-max", "1", "--host", "127.0.0.1", "--port", port, "--api-key", key, "--no-webui"].map(String::from).to_vec()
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
                "maxTokens": max_salida(m.contexto),
            });
            let niveles = m.niveles.as_deref().filter(|n| !n.is_empty());
            let compat = match r.thinking {
                Thinking::Qwen | Thinking::EnableThinking if niveles.is_some() => {
                    let (map, compat) = switch_and_levels(niveles.unwrap_or_default(), r.thinking == Thinking::Qwen);
                    o["thinkingLevelMap"] = map;
                    Some(compat)
                }
                Thinking::Qwen => Some(json!({ "thinkingFormat": "qwen-chat-template" })),
                Thinking::EnableThinking => Some(json!({ "thinkingFormat": "chat-template", "chatTemplateKwargs": { "enable_thinking": { "$var": "thinking.enabled" } } })),
                Thinking::ReasoningEffort => {
                    o["thinkingLevelMap"] = niveles.map(|n| Value::Object(level_map(n))).unwrap_or_else(|| json!({ "off": "none" }));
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
    /// La memoria de GPU (MB) más alta que se le vio a cada modelo cargado.
    #[serde(default)]
    memoria: BTreeMap<String, u64>,
}

fn port_free(port: u16) -> bool {
    port != 0 && std::net::TcpListener::bind(("127.0.0.1", port)).is_ok()
}

static STATE_LOCK: StdMutex<()> = StdMutex::new(());

fn read_state(path: &Path) -> InstanceState {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn update_state(path: &Path, f: impl FnOnce(&mut InstanceState)) -> InstanceState {
    let _one = STATE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut s = read_state(path);
    f(&mut s);
    if let Ok(t) = serde_json::to_string_pretty(&s) {
        let _ = crate::pi::write_atomic(path, &t);
    }
    s
}

// ───────────────────────────── Motor ─────────────────────────────

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "estado", rename_all = "camelCase")]
pub enum EngineStatus {
    Listo { exe: String },
    Falta { carpeta: String },
    Distinto { exe: String, sha256: String },
}

/// El primero de `builds` que falta o no coincide.
pub(crate) fn first_bad(motores: &Path, builds: &[Arc<EngineBuild>]) -> Option<(Arc<EngineBuild>, EngineStatus)> {
    builds.iter().cloned().map(|b| {
        let s = engine_status(motores, &b);
        (b, s)
    }).find(|(_, s)| !matches!(s, EngineStatus::Listo { .. }))
}

pub fn engine_status(motores: &Path, build: &EngineBuild) -> EngineStatus {
    let dir = motores.join(&build.dir);
    let exe = dir.join(&build.exe);
    let Ok(bytes) = std::fs::read(&exe) else {
        return EngineStatus::Falta { carpeta: dir.to_string_lossy().into_owned() };
    };
    let sha: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    if sha == build.exe_sha256 {
        EngineStatus::Listo { exe: exe.to_string_lossy().into_owned() }
    } else {
        EngineStatus::Distinto { exe: exe.to_string_lossy().into_owned(), sha256: sha }
    }
}

/// Un motor con versión nueva: lo que ofrece «Actualizar» (motores.rs). Las piezas de un grupo cambian juntas.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MotorNuevo {
    /// `llama`, `splash` o `strata`.
    pub grupo: String,
    /// Lo que hay: «Strata 0.2.45».
    pub nombre: String,
    /// Lo que se usa: «Strata 0.2.44».
    pub actual: String,
    /// Si es más nueva (y no otra versión: un manifiesto también puede retirar una).
    pub mas_nueva: bool,
    /// Lo que pesa bajarla.
    pub bytes: u64,
    /// Las piezas que cambian, como las nombra el manifiesto.
    pub ids: Vec<String>,
}

/// Lo que dejó listo `prepare` (para la UI y para arrancar).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub engine: String,
    /// La versión de Splash, si este equipo lo usa además de llama.cpp.
    pub splash: Option<String>,
    /// La de Strata, si alguno de los modelos corre en él.
    pub strata: Option<String>,
    /// Los motores con una versión más nueva que la que se usa: se ofrece «Actualizar».
    pub nuevos: Vec<MotorNuevo>,
    /// Los grupos con una versión anterior instalada: se ofrece volver a ella.
    pub anteriores: Vec<String>,
    /// De dónde se descarga el motor (con permiso) y su SHA-256.
    pub engine_url: String,
    pub engine_sha256: String,
    /// El de todos los motores que hacen falta: listo solo si lo están todos.
    pub status: EngineStatus,
    /// Si lo que falta es un motor de unos pocos modelos, cuáles (los demás siguen corriendo). Vacío con `status`
    /// distinto de listo: no corre ninguno.
    pub waiting: Vec<String>,
    pub models: Vec<String>,
    /// Modelos del registro que no se pudieron usar y por qué.
    pub skipped: Vec<(String, String)>,
    pub port: u16,
    /// Si el router corre ahora (lo carga `overview()`).
    pub running: bool,
}

/// Lo que sale del registro cada vez que se lee (al abrir Pilas y al cambiarlo).
struct Prepared {
    /// llama-server, con todos los motores de este equipo listos.
    exe: Option<PathBuf>,
    /// Los motores que hacen falta para los modelos del registro.
    needed: Vec<Arc<EngineBuild>>,
    /// El que se usa de cada pieza que hay para esta plataforma.
    activos: BTreeMap<String, Arc<EngineBuild>>,
    overview: Overview,
    registry: Registry,
    infos: BTreeMap<String, GgufInfo>,
}

pub struct LocalEngine {
    agent_dir: PathBuf,
    registry_dir: PathBuf,
    engines: PathBuf,
    preset: PathBuf,
    /// La configuración del repartidor (donde corre Splash o Strata).
    dispatcher: PathBuf,
    log: PathBuf,
    state_path: PathBuf,
    port: u16,
    key: String,
    /// Los motores que se conocen y cuál se usa de cada uno (`motores.rs`).
    cat: StdMutex<Catalogo>,
    prepared: StdMutex<Prepared>,
    inner: StdMutex<Inner>,
    me: Weak<LocalEngine>,
    /// Un ajuste guardado mientras una tarea usaba el modelo: el router relee sus presets (y reinicia
    /// ese modelo) recién cuando arranca la siguiente tarea local, no en medio de la que corre.
    reload_pending: std::sync::atomic::AtomicBool,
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
    pid: u32,
    kill: Option<oneshot::Sender<()>>,
    _tree: crate::platform::Tree,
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

/// `registry_dir` tiene `modelos.json`; `engines` tiene los builds (`<carpeta del motor>/<ENGINE_EXE>`).
pub fn prepare_with(agent_dir: &Path, registry_dir: &Path, engines: &Path) -> Arc<LocalEngine> {
    let state_path = agent_dir.join("motor-local.json");
    let state = update_state(&state_path, |s| {
        if !port_free(s.puerto) {
            s.puerto = crate::embed::free_port().unwrap_or(0);
        }
        if s.llave.is_empty() {
            s.llave = crate::embed::random_token();
        }
    });
    let engine = Arc::new_cyclic(|me| LocalEngine {
        reload_pending: std::sync::atomic::AtomicBool::new(false),
        agent_dir: agent_dir.to_path_buf(),
        registry_dir: registry_dir.to_path_buf(),
        engines: engines.to_path_buf(),
        preset: agent_dir.join("motor-local.ini"),
        dispatcher: agent_dir.join("motor-local-motores.json"),
        log: agent_dir.join("motor-local.log"),
        state_path,
        port: state.puerto,
        key: state.llave,
        cat: StdMutex::new(Catalogo::cargar(registry_dir)),
        prepared: StdMutex::new(Prepared {
            exe: None,
            needed: vec![],
            activos: BTreeMap::new(),
            overview: Overview {
                engine: String::new(),
                splash: None,
                strata: None,
                nuevos: vec![],
                anteriores: vec![],
                engine_url: String::new(),
                engine_sha256: String::new(),
                status: EngineStatus::Falta { carpeta: String::new() },
                waiting: vec![],
                models: vec![],
                skipped: vec![],
                port: state.puerto,
                running: false,
            },
            registry: Registry::default(),
            infos: BTreeMap::new(),
        }),
        inner: StdMutex::new(Inner::default()),
        me: me.clone(),
    });
    engine.refresh_files();
    engine
}

impl LocalEngine {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn prepared(&self) -> MutexGuard<'_, Prepared> {
        self.prepared.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Registro → modelos listos, presets del router y proveedor `local` de `models.json`.
    fn refresh_files(&self) {
        let mut skipped = vec![];
        let registry = load_registry(&self.registry_dir).unwrap_or_else(|e| {
            skipped.push(("modelos.json".into(), e));
            Registry::default()
        });
        let mut ready: Vec<Ready> = vec![];
        let mut infos = BTreeMap::new();
        // Qué se usa de cada pieza: lo elegido, o lo instalado más nuevo de lo conocido (motores.rs).
        let cat = self.cat();
        let listo = |b: &EngineBuild| matches!(engine_status(&self.engines, b), EngineStatus::Listo { .. });
        let activos = cat.resolver(&listo);
        let mut needed = engines_here(&activos);
        let mut waiting = vec![];
        for m in &registry.modelos {
            if !valid_id(&m.id) {
                skipped.push((m.id.clone(), "nombre inválido (minúsculas, números, punto, guion)".into()));
                continue;
            }
            if m.in_splash() && !splash_ok() {
                skipped.push((m.id.clone(), "corre con Splash, que necesita una Mac con M3 o posterior y macOS 26.4 o posterior".into()));
                continue;
            }
            if m.in_strata() && !local_strata::here() {
                skipped.push((m.id.clone(), "corre con Strata, que Pilas usa solo en Windows".into()));
                continue;
            }
            if let Some(p) = m.files().into_iter().find(|p| !p.is_file()) {
                skipped.push((m.id.clone(), format!("no encuentro {}", p.display())));
                continue;
            }
            let info = match read_gguf(Path::new(&m.archivo)) {
                Ok(i) => i,
                Err(e) => {
                    skipped.push((m.id.clone(), e));
                    continue;
                }
            };
            if m.in_strata() {
                let Some(f) = local_strata::familia(info.architecture.as_deref()) else {
                    skipped.push((m.id.clone(), "Pilas no tiene motor de Strata para este tipo de modelo: mídelo otra vez para que corra en llama.cpp".into()));
                    continue;
                };
                for b in piezas(&activos, f) {
                    if !needed.iter().any(|n| n.id == b.id) {
                        needed.push(b);
                    }
                }
                // Sin su motor no corre él; los demás, sí.
                if first_bad(&self.engines, &piezas(&activos, f)).is_some() {
                    skipped.push((m.id.clone(), "falta su motor (Strata): descárgalo arriba".into()));
                    waiting.push(m.id.clone());
                    infos.insert(m.id.clone(), info);
                    continue;
                }
            }
            let (thinking, arch) = (thinking_of(m, info.chat_template.as_deref()), info.architecture.clone());
            infos.insert(m.id.clone(), info);
            ready.push(Ready { model: m.clone(), thinking, arch });
        }
        let bad = first_bad(&self.engines, &needed);
        let llama = self.engines.join(&activo(&activos, "llama").dir).join(&activo(&activos, "llama").exe);
        let blocked = bad.as_ref().is_some_and(|(b, _)| engines_here(&activos).iter().any(|h| h.id == b.id));
        let exe = (!blocked).then(|| llama.clone());
        if blocked {
            waiting.clear();
        }
        let provider = (!ready.is_empty() && self.port != 0).then(|| provider_json(&ready, self.port, &self.key));
        if let Err(e) = sync_models_json(&self.agent_dir, provider) {
            eprintln!("[motor local] {e}");
        }
        let resumen: Vec<(String, u32)> = ready.iter().map(|r| (format!("local/{}", r.model.id), reserva(r.model.contexto))).collect();
        if let Err(e) = crate::pi::set_local_compaction(&self.agent_dir, &resumen) {
            eprintln!("[motor local] {e}");
        }
        let _ = crate::pi::write_atomic(&self.preset, &preset_ini(&ready));
        for (path, c) in ready.iter().filter_map(|r| strata_config(r, &self.engines, &self.agent_dir, &activos)) {
            if let Err(e) = local_strata::write_config(&path, &c) {
                eprintln!("[motor local] {}: {e}", path.display());
            }
        }
        if dispatched() {
            let _ = crate::pi::write_atomic(&self.dispatcher, &dispatcher_json(&ready, &self.engines, &self.agent_dir, &self.preset, &activos).to_string());
        }
        // Los recién dados de alta aparecen en los selectores (una vez).
        let ids: Vec<String> = ready.iter().map(|r| format!("local/{}", r.model.id)).collect();
        let known = read_state(&self.state_path).conocidos;
        let new: Vec<String> = ids.iter().filter(|id| !known.contains(id)).cloned().collect();
        if !new.is_empty() {
            if let Err(e) = crate::pi::models_show(&self.agent_dir, &new) {
                eprintln!("[motor local] {e}");
            }
            update_state(&self.state_path, |s| s.conocidos.extend(new));
        }
        for (id, why) in &skipped {
            eprintln!("[motor local] {id}: {why}");
        }
        let mut p = self.prepared();
        p.exe = exe;
        // La página habla de lo que falta y de lo que hay nuevo: de ahí salen los nombres y el enlace de la descarga.
        let show = bad.as_ref().map(|(b, _)| b.clone()).unwrap_or_else(|| activo(&activos, "llama"));
        p.overview.engine = activo(&activos, "llama").name.clone();
        p.overview.splash = splash_ok().then(|| activo(&activos, "splash").name.trim_start_matches("Splash ").to_string());
        p.overview.engine_url = show.zip_url.clone();
        p.overview.engine_sha256 = show.zip_sha256.clone();
        p.overview.strata = needed.iter().any(|b| b.id == local_strata::CONTROL).then(|| activo(&activos, local_strata::CONTROL).name.trim_start_matches("Strata ").to_string());
        p.overview.status = bad.map(|(_, s)| s).unwrap_or(EngineStatus::Listo { exe: llama.to_string_lossy().into_owned() });
        p.overview.waiting = waiting;
        // Solo de los motores que este equipo usa: lo que salió nuevo y de qué se puede volver.
        let guardado = |b: &EngineBuild| instalado(&self.engines, b);
        p.overview.nuevos = nuevos(&cat, &needed);
        p.overview.anteriores = grupos_con_anterior(&cat, &needed, &guardado);
        p.needed = needed;
        p.activos = activos;
        p.overview.models = ready.iter().map(|r| r.model.id.clone()).collect();
        p.overview.skipped = skipped;
        p.registry = registry;
        p.infos = infos;
    }

    /// Volver a leer el registro (se dio de alta o se quitó un modelo). Si el router corre, relee
    /// sus presets: lo que se quitó y estaba cargado se descarga.
    pub fn refresh(&self) {
        self.refresh_files();
        self.reload_pending.store(false, std::sync::atomic::Ordering::SeqCst);
        if self.running() {
            let _ = http(self.port, &self.key, "GET", "/models?reload=1", None, Duration::from_secs(5));
        }
    }

    /// Lo pendiente de un ajuste hecho con el modelo en uso. Solo lo llama el pool al arrancar una
    /// tarea local (una a la vez: en ese momento nadie más lo usa).
    pub fn apply_pending(&self) {
        if self.reload_pending.swap(false, std::sync::atomic::Ordering::SeqCst) && self.running() {
            let _ = http(self.port, &self.key, "GET", "/models?reload=1", None, Duration::from_secs(5));
        }
    }

    pub fn overview(&self) -> Overview {
        let mut o = self.prepared().overview.clone();
        o.running = self.running();
        o
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    fn usable(&self) -> bool {
        let p = self.prepared();
        p.exe.is_some() && self.port != 0 && !p.overview.models.is_empty()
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

    /// Qué modelos tiene el router y en qué estado, y cuánta memoria de GPU usan (bloquea: HTTP
    /// local y contadores de Windows, ~50 ms).
    pub fn live(&self) -> Live {
        let Some(pid) = self.lock().running.as_ref().map(|r| r.pid) else {
            return Live { total_mb: gpu_total_mb(), ..Default::default() };
        };
        let models = match http(self.port, &self.key, "GET", "/models", None, Duration::from_secs(2)) {
            Ok((200, body)) => parse_router_models(&body),
            _ => vec![],
        };
        let mem = crate::gpumem::usage_mb(&descendants(pid));
        let used = mem.map(|(d, s)| d + s);
        // Lo que ocupa un modelo cargado se recuerda para mostrarlo cuando no lo está.
        if let (Some(mb), [one]) = (used, &models.iter().filter(|m| m.status == "loaded").collect::<Vec<_>>()[..]) {
            let seen = read_state(&self.state_path).memoria.get(&one.id).copied().unwrap_or(0);
            if mb > seen + seen / 20 && mb > 256 {
                let id = one.id.clone();
                update_state(&self.state_path, |s| {
                    s.memoria.insert(id, mb);
                });
            }
        }
        Live { running: true, models, used_mb: used, total_mb: gpu_total_mb(), ..Default::default() }
    }

    /// Memoria libre para un modelo de Pilas (MB): lo que la GPU puede usar (dedicada + la compartida
    /// que Windows le deja) menos lo que usan los demás programas. Lo que tenga cargado el router no
    /// cuenta: lo descarga antes de cargar otro.
    pub fn gpu_free_mb(&self) -> Option<u64> {
        let gpu = crate::gpumem::main_gpu()?;
        let (d, s) = crate::gpumem::gpu_usage_mb(&gpu)?;
        let mine = self.lock().running.as_ref().map(|r| r.pid).and_then(|pid| crate::gpumem::usage_mb(&descendants(pid))).map(|(d, s)| d + s).unwrap_or(0);
        Some(free_mb(gpu.dedicated_mb + gpu.shared_mb, d + s, mine))
    }

    /// Cuánta memoria de GPU necesita `model` (`local/<id>`): lo medido, o el tamaño de sus archivos.
    pub fn need_mb(&self, model: &str) -> Option<u64> {
        let id = model.strip_prefix("local/")?;
        let p = self.prepared();
        let m = p.registry.modelos.iter().find(|m| m.id == id)?;
        if let Some(mb) = m.medicion.as_ref().and_then(|x| x.memoria_mb).or_else(|| read_state(&self.state_path).memoria.get(id).copied()) {
            return Some(mb);
        }
        let bytes: u64 = m.files().iter().map(|f| crate::gguf::in_memory_bytes(f.as_ref())).sum();
        (bytes > 0).then_some((bytes + bytes / 10) >> 20)
    }

    /// Descarga lo que esté cargado (el router sigue y lo vuelve a cargar al pedirlo).
    pub fn unload_all(&self) -> Result<Vec<String>, String> {
        if !self.running() {
            return Ok(vec![]);
        }
        let (code, body) = http(self.port, &self.key, "GET", "/models", None, Duration::from_secs(3))?;
        if code != 200 {
            return Err(format!("el motor respondió {code}"));
        }
        let mut done = vec![];
        for m in parse_router_models(&body).into_iter().filter(|m| matches!(m.status.as_str(), "loaded" | "loading" | "sleeping")) {
            let body = json!({ "model": m.id }).to_string();
            let (code, text) = http(self.port, &self.key, "POST", "/models/unload", Some(&body), Duration::from_secs(20))?;
            if code != 200 {
                return Err(format!("no se pudo sacar de la memoria {}: {}", m.id, text.chars().take(200).collect::<String>()));
            }
            done.push(m.id);
        }
        Ok(done)
    }

    pub fn exe(&self) -> Option<PathBuf> {
        self.prepared().exe.clone()
    }

    pub fn registry(&self) -> Registry {
        self.prepared().registry.clone()
    }

    pub fn engines_dir(&self) -> &Path {
        &self.engines
    }

    /// Los motores que se conocen y cuál se usa de cada uno (`motores.rs`).
    pub fn cat(&self) -> Catalogo {
        self.cat.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// El que se usa de la pieza `id`, como la nombra el manifiesto.
    pub fn activo(&self, id: &str) -> Arc<EngineBuild> {
        activo(&self.prepared().activos, id)
    }

    /// Las piezas de Strata para `f`: el control y su motor.
    pub fn piezas(&self, f: &'static local_strata::Familia) -> [Arc<EngineBuild>; 2] {
        piezas(&self.prepared().activos, f)
    }

    /// Se entera de lo que salió después de esta Pilas (pregunta a lo más una vez al día). Devuelve si cambió lo
    /// que se conoce.
    pub fn conocer(&self) -> Result<bool, String> {
        let curl = PathBuf::from(crate::platform::CURL);
        let fetch = || match crate::codex::run(&curl, &["-fsSL", "--max-time", "20", motores::MANIFIESTO_URL], Duration::from_secs(30)) {
            Ok((Some(0), out, _)) => Some(out),
            _ => None,
        };
        let Some(texto) = motores::consultar(&self.registry_dir, chrono::Local::now().timestamp_millis(), fetch) else { return Ok(false) };
        let mut cat = self.cat();
        if !cat.conocer(&texto)? {
            return Ok(false);
        }
        *self.cat.lock().unwrap_or_else(|p| p.into_inner()) = cat;
        self.refresh_files();
        Ok(true)
    }

    /// Deja en uso `builds` (ya descargadas y probadas): guarda la elección, aparta lo que se dejaba para poder
    /// volver y apaga el router si cambió el llama-server (el nuevo arranca al pedirlo). No se llama con un modelo
    /// cargado: cortaría lo que lo usa.
    pub fn usar(&self, builds: &[Arc<EngineBuild>]) -> Result<(), String> {
        let antes = self.prepared().activos.clone();
        let mut cat = self.cat();
        cat.usar(builds, &antes);
        cat.guardar(&self.registry_dir)?;
        *self.cat.lock().unwrap_or_else(|p| p.into_inner()) = cat.clone();
        for b in builds {
            if let Some(v) = antes.get(&b.id) {
                apartar(&self.engines, v)?;
            }
        }
        self.refresh_files();
        // Ni el que se usa ni el anterior: lo que se conoció y ya no hace falta se borra (menos Splash, que puede seguir vivo en pausa).
        for id in builds.iter().map(|b| b.id.as_str()) {
            let usa = self.activo(id);
            let fue = cat.anterior(id);
            for v in cat.conocidos(id) {
                if v != usa && fue.as_deref() != Some(v.as_ref()) && v.id != "splash" {
                    let _ = std::fs::remove_dir_all(self.engines.join(&v.dir));
                    let _ = std::fs::remove_dir_all(guardado(&self.engines, &v));
                }
            }
        }
        if builds.iter().any(|b| b.id == "llama") && self.running() {
            self.stop();
        }
        Ok(())
    }

    /// Vuelve a la versión anterior de las piezas de `grupo` (de las que usa este equipo); la que se dejaba queda
    /// como el anterior. Devuelve el estado nuevo.
    pub fn volver(&self, grupo: &str) -> Result<Overview, String> {
        let antes = self.prepared().activos.clone();
        let mut cat = self.cat();
        let mut destinos = vec![];
        for a in antes.values().filter(|a| a.grupo() == grupo) {
            if let Some(v) = cat.anterior(&a.id) {
                if !instalado(&self.engines, &v) {
                    return Err(format!("no queda instalada la versión anterior de {}: ya no se puede volver", a.corto()));
                }
                destinos.push(v);
            }
        }
        if destinos.is_empty() {
            return Err(format!("no hay una versión anterior de «{grupo}» a la que volver"));
        }
        for v in &destinos {
            cat.volver(&v.id);
        }
        cat.guardar(&self.registry_dir)?;
        *self.cat.lock().unwrap_or_else(|p| p.into_inner()) = cat;
        for v in &destinos {
            let Some(a) = antes.get(&v.id) else { continue };
            apartar(&self.engines, a)?;
            if del_control(v) {
                std::fs::rename(guardado(&self.engines, v), self.engines.join(&v.dir)).map_err(|e| format!("no pude regresar {} a su lugar: {e}", v.name))?;
            }
        }
        self.refresh_files();
        if destinos.iter().any(|v| v.id == "llama") && self.running() {
            self.stop();
        }
        Ok(self.overview())
    }

    pub fn registry_dir(&self) -> &Path {
        &self.registry_dir
    }

    /// Lo que la UI muestra de cada modelo del registro.
    pub fn views(&self) -> Vec<ModelView> {
        let p = self.prepared();
        let memoria = read_state(&self.state_path).memoria;
        p.registry
            .modelos
            .iter()
            .map(|m| {
                let problem = p.overview.skipped.iter().find(|(id, _)| id == &m.id).map(|(_, why)| why.clone());
                model_view(m, p.infos.get(&m.id), problem, memoria.get(&m.id).copied())
            })
            .collect()
    }

    /// Quita un modelo del registro (sus archivos se quedan donde están). Devuelve lo quitado, para
    /// «Deshacer».
    pub fn remove(&self, id: &str) -> Result<LocalModel, String> {
        let mut reg = load_registry(&self.registry_dir)?;
        let pos = reg.modelos.iter().position(|m| m.id == id).ok_or_else(|| format!("{id} no está dado de alta"))?;
        let removed = reg.modelos.remove(pos);
        save_registry(&self.registry_dir, &reg)?;
        self.refresh();
        Ok(removed)
    }

    /// Cambia un modelo del registro («Ajustar a mano», «Volver a lo medido»).
    /// `busy`: una tarea lo usa ahora; el router no relee sus presets hasta la siguiente tarea local
    /// (releerlos reinicia el modelo cambiado y cortaría la que corre).
    pub fn adjust(&self, id: &str, busy: bool, f: impl FnOnce(&mut LocalModel, Option<&GgufInfo>) -> Result<(), String>) -> Result<(), String> {
        let info = self.prepared().infos.get(id).cloned();
        let mut reg = load_registry(&self.registry_dir)?;
        let m = reg.modelos.iter_mut().find(|m| m.id == id).ok_or_else(|| format!("{id} no está dado de alta"))?;
        f(m, info.as_ref())?;
        save_registry(&self.registry_dir, &reg)?;
        if busy {
            self.refresh_files();
            self.reload_pending.store(true, std::sync::atomic::Ordering::SeqCst);
        } else {
            self.refresh();
        }
        Ok(())
    }

    /// Los que corren en Splash (`local/<id>`): `engine/extensions/contexto.ts` les recorta el razonamiento viejo.
    pub fn in_splash(&self) -> Vec<String> {
        self.prepared().registry.modelos.iter().filter(|m| m.in_splash()).map(|m| format!("local/{}", m.id)).collect()
    }

    /// Si `id` está cargado en el router ahora.
    pub fn is_loaded(&self, id: &str) -> bool {
        self.live().models.iter().any(|m| m.id == id && m.status != "unloaded")
    }

    /// Da de alta (o reemplaza, con el mismo id) un modelo en el registro.
    pub fn add(&self, model: LocalModel) -> Result<(), String> {
        if !valid_id(&model.id) {
            return Err(format!("nombre inválido: {}", model.id));
        }
        let mut reg = load_registry(&self.registry_dir)?;
        match reg.modelos.iter_mut().find(|m| m.id == model.id) {
            Some(m) => *m = model,
            None => reg.modelos.push(model),
        }
        save_registry(&self.registry_dir, &reg)?;
        self.refresh();
        Ok(())
    }

    /// Si `path` es uno de los archivos de un modelo dado de alta (lo único que la UI puede abrir).
    pub fn owns_file(&self, path: &Path) -> bool {
        let p = self.prepared();
        p.registry.modelos.iter().any(|m| m.files().iter().any(|f| f == path))
    }

    /// Lo que `models.json` tiene de LM Studio y son los mismos modelos que ya corren aquí.
    pub fn lmstudio_duplicates(&self) -> Vec<String> {
        let dirs: Vec<String> = self
            .prepared()
            .registry
            .modelos
            .iter()
            .filter_map(|m| Path::new(&m.archivo).parent()?.file_name()?.to_str().map(|d| d.to_lowercase()))
            .collect();
        let Ok(text) = std::fs::read_to_string(self.agent_dir.join("models.json")) else { return vec![] };
        let Ok(v) = serde_json::from_str::<Value>(&text) else { return vec![] };
        let list = v.pointer("/providers/lmstudio/models").and_then(Value::as_array).cloned().unwrap_or_default();
        list.iter()
            .filter_map(|m| m.get("id").and_then(Value::as_str))
            .filter(|id| {
                let name = id.rsplit('/').next().unwrap_or(id).to_lowercase();
                dirs.iter().any(|d| d.contains(&name))
            })
            .map(|id| format!("lmstudio/{id}"))
            .collect()
    }

    fn spawn(&self, i: &mut Inner) -> Result<(), String> {
        let exe = self.prepared().exe.clone().ok_or("falta el motor")?;
        let log = File::create(&self.log).map_err(|e| format!("no pude crear {}: {e}", self.log.display()))?;
        let log2 = log.try_clone().map_err(|e| e.to_string())?;
        let dispatch = dispatched();
        let mut cmd = if dispatch {
            let engine = crate::pi::engine_dir();
            let mut c = Command::new(crate::pi::node());
            c.arg(engine.join("services").join("motor.ts")).env("PILAS_MOTOR_CONFIG", &self.dispatcher).env("PILAS_MOTOR_PORT", self.port.to_string()).env("PILAS_MOTOR_KEY", &self.key);
            c.current_dir(engine).stdin(Stdio::piped());
            c
        } else {
            let mut c = Command::new(&exe);
            c.args(router_args(&self.preset, &self.port.to_string(), &self.key)).current_dir(exe.parent().unwrap_or(Path::new("."))).stdin(Stdio::null());
            c
        };
        cmd.stdout(Stdio::from(log))
            .stderr(Stdio::from(log2))
            .kill_on_drop(true);
        crate::platform::prepare(&mut cmd);
        let mut child = cmd.spawn().map_err(|e| if dispatch { format!("no pude lanzar el repartidor con Node: {e}") } else { format!("no pude lanzar {}: {e}", exe.display()) })?;
        // Mientras viva, el repartidor sabe que Pilas sigue; soltarlo le pide apagar su motor y salir.
        // (`wait` cerraría el que se quede en `child`.)
        let stdin = child.stdin.take();
        // Los modelos corren en procesos hijos del router: heredan este Job y mueren con Pilas.
        let tree = crate::platform::Tree::new(&child)?;
        i.generation += 1;
        let generation = i.generation;
        let pid = child.id().unwrap_or_default();
        let (kill_tx, kill_rx) = oneshot::channel::<()>();
        let weak = self.me.clone();
        tauri::async_runtime::spawn(async move {
            let (status, stopped) = tokio::select! {
                status = child.wait() => (status.ok(), false),
                _ = kill_rx => {
                    if stdin.is_some() {
                        drop(stdin);
                        let _ = tokio::time::timeout(Duration::from_secs(12), child.wait()).await;
                    }
                    let _ = child.kill().await;
                    (child.wait().await.ok(), true)
                }
            };
            if let Some(s) = weak.upgrade() {
                s.on_exit(generation, status.and_then(|s| s.code()), stopped);
            }
        });
        eprintln!("[motor local] {} en el puerto {} (pid {pid})", if dispatch { "repartidor de motores" } else { "router de llama.cpp" }, self.port);
        i.running = Some(Running {
            generation,
            pid,
            kill: Some(kill_tx),
            _tree: tree,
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

pub fn save_registry(dir: &Path, reg: &Registry) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(reg).map_err(|e| e.to_string())?;
    crate::pi::write_atomic(&dir.join("modelos.json"), &(text + "\n"))
}

/// Si lo que escucha en el puerto es el repartidor: donde puede haber modelos con un motor para ellos solos.
fn dispatched() -> bool {
    splash_ok() || local_strata::here()
}

/// Los procesos que cuelgan de `pid`, a cualquier nivel: el repartidor enciende motores que abren los suyos.
pub(crate) fn descendants(pid: u32) -> Vec<u32> {
    let mut all = crate::gpumem::children(pid);
    let mut i = 0;
    while i < all.len() && all.len() < 256 {
        let more: Vec<u32> = crate::gpumem::children(all[i]).into_iter().filter(|p| !all.contains(p)).collect();
        all.extend(more);
        i += 1;
    }
    all
}

/// Libre para un modelo de Pilas: lo que la GPU puede usar, menos lo que usan los demás programas (todo lo
/// que está en la GPU menos lo del router) y el margen.
fn free_mb(total: u64, in_use: u64, mine: u64) -> u64 {
    total.saturating_sub(in_use.saturating_sub(mine)).saturating_sub(GPU_MARGIN_MB)
}

/// El modelo más grande que cabría con la GPU desocupada. Uno que pide más no cabe nunca: esperar no sirve.
pub fn gpu_room_mb() -> Option<u64> {
    gpu_total_mb().map(|total| free_mb(total, 0, 0))
}

/// Lo que la GPU puede usar: dedicada + la compartida que Windows le deja (memoria unificada); en Mac, el
/// tope de Metal.
fn gpu_total_mb() -> Option<u64> {
    static TOTAL: OnceLock<Option<u64>> = OnceLock::new();
    *TOTAL.get_or_init(|| crate::gpumem::main_gpu().map(|g| g.dedicated_mb + g.shared_mb).or_else(crate::gpumem::dedicated_total_mb))
}

// ───────────────────────────── HTTP con el router ─────────────────────────────

/// Un pedido HTTP/1.1 al router en 127.0.0.1 (sin dependencias: es local y corto).
pub(crate) fn http(port: u16, key: &str, method: &str, path: &str, body: Option<&str>, timeout: Duration) -> Result<(u16, String), String> {
    use std::io::Write;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(800)).map_err(|e| format!("el motor no responde: {e}"))?;
    let _ = s.set_read_timeout(Some(timeout));
    let _ = s.set_write_timeout(Some(timeout));
    let body = body.unwrap_or("");
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {key}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    s.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    let mut buf = vec![];
    s.read_to_end(&mut buf).map_err(|e| format!("el motor no terminó de responder: {e}"))?;
    let split = buf.windows(4).position(|w| w == b"\r\n\r\n").ok_or("respuesta incompleta del motor")?;
    let head = String::from_utf8_lossy(&buf[..split]).to_string();
    let rest = &buf[split + 4..];
    let code = head.split_whitespace().nth(1).and_then(|c| c.parse().ok()).ok_or("respuesta sin código")?;
    let body = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") { dechunk(rest) } else { rest.to_vec() };
    Ok((code, String::from_utf8_lossy(&body).into_owned()))
}

fn dechunk(mut rest: &[u8]) -> Vec<u8> {
    let mut out = vec![];
    while let Some(eol) = rest.windows(2).position(|w| w == b"\r\n") {
        let size = String::from_utf8_lossy(&rest[..eol]);
        let n = usize::from_str_radix(size.split(';').next().unwrap_or("0").trim(), 16).unwrap_or(0);
        rest = &rest[eol + 2..];
        if n == 0 || rest.len() < n {
            out.extend_from_slice(&rest[..n.min(rest.len())]);
            break;
        }
        out.extend_from_slice(&rest[..n]);
        rest = rest.get(n + 2..).unwrap_or(&[]);
    }
    out
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RouterModel {
    pub id: String,
    /// `unloaded`, `loading`, `loaded` o `sleeping`.
    pub status: String,
    /// La última carga falló (el router lo marca con `failed`).
    pub failed: bool,
}

fn parse_router_models(body: &str) -> Vec<RouterModel> {
    let Ok(v) = serde_json::from_str::<Value>(body) else { return vec![] };
    v.get("data")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|m| {
                    Some(RouterModel {
                        id: m.get("id")?.as_str()?.to_string(),
                        status: m.pointer("/status/value").and_then(Value::as_str).unwrap_or("unloaded").to_string(),
                        failed: m.pointer("/status/failed").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Lo que pasa ahora en el motor: «Ahora» en Equipo › Modelos.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Live {
    pub running: bool,
    pub models: Vec<RouterModel>,
    /// Memoria de GPU (dedicada + compartida) de los modelos cargados, en MB.
    pub used_mb: Option<u64>,
    /// Memoria dedicada de la GPU, en MB.
    pub total_mb: Option<u64>,
    /// Tareas que usan un modelo local ahora.
    pub users: Vec<crate::pool::LocalUser>,
    /// Una prueba de agente con modelo local está corriendo.
    pub agent_test: bool,
    /// Se está midiendo un modelo para darlo de alta (nombre).
    pub measuring: Option<String>,
}

// ───────────────────────────── Lo que ve la UI ─────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileView {
    /// `modelo`, `parte`, `imagenes`, `adaptador`, `borrador`.
    pub rol: String,
    pub ruta: String,
    pub bytes: u64,
    pub publicador: Option<String>,
    pub repo: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelView {
    pub id: String,
    pub nombre: String,
    /// `splash`, `strata` o `llama.cpp`.
    pub motor: String,
    /// Por qué no se puede usar (falta un archivo, cabecera ilegible…).
    pub problema: Option<String>,
    pub archivos: Vec<FileView>,
    pub publicador: Option<String>,
    pub repo: Option<String>,
    pub cuantizacion: Option<String>,
    pub bytes: u64,
    pub contexto: u32,
    pub imagenes: bool,
    /// `MTP`, `DFlash2`, `borrador`, `n-gramas`.
    pub aceleracion: Option<String>,
    pub adaptador: bool,
    pub razona: bool,
    /// Su plantilla no deja apagar el razonamiento: solo elegir cuánto.
    pub siempre_razona: bool,
    /// Ajustes de muestreo para mostrar (temperatura, top-p…).
    pub muestreo: Vec<(String, String)>,
    pub medido: Option<String>,
    pub medicion: Option<Medicion>,
    /// Memoria de GPU medida (al darlo de alta o la más alta que se le vio cargado).
    pub memoria_mb: Option<u64>,
    pub alta: Option<String>,
    /// Lo que necesita «Ajustar a mano».
    pub editor: crate::local_adjust::Editor,
}

/// `…/.pilas/modelos/<org>/<repo>/…`, lo mismo en LM Studio o la caché de Hugging Face (`models--org--repo`).
pub fn origin_of(path: &Path) -> Option<(String, String)> {
    let parts: Vec<String> = path.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    for (app, models) in [(".pilas", "modelos"), (".lmstudio", "models")] {
        let at = parts.windows(2).position(|w| w[0].eq_ignore_ascii_case(app) && w[1].eq_ignore_ascii_case(models));
        if let Some(i) = at.filter(|i| parts.len() > i + 4) {
            return Some((parts[i + 2].clone(), parts[i + 3].clone()));
        }
    }
    parts.iter().find_map(|p| {
        let rest = p.strip_prefix("models--")?;
        let (org, repo) = rest.split_once("--")?;
        Some((org.to_string(), repo.to_string()))
    })
}

fn file_view(rol: &str, path: &Path) -> FileView {
    let origin = origin_of(path);
    FileView {
        rol: rol.into(),
        ruta: path.to_string_lossy().into_owned(),
        bytes: std::fs::metadata(path).map(|m| m.len()).unwrap_or(0),
        publicador: origin.as_ref().map(|o| o.0.clone()),
        repo: origin.map(|o| o.1),
    }
}

fn acceleration_of(m: &LocalModel, info: Option<&GgufInfo>) -> Option<String> {
    if m.in_splash() {
        return m.borrador.as_ref().map(|_| "DFlash2".into());
    }
    if m.in_strata() {
        return local_strata::acelera(m, info.and_then(|i| i.architecture.as_deref())).map(Into::into);
    }
    let spec = m.ajustes.get("spec-type").and_then(Value::as_str).unwrap_or("");
    Some(
        match spec {
            s if s.contains("mtp") => "MTP",
            s if s.contains("dflash") => "DFlash2",
            s if s.contains("ngram") => "n-gramas",
            _ if m.borrador.is_some() => "borrador",
            _ => return None,
        }
        .into(),
    )
}

pub fn model_view(m: &LocalModel, info: Option<&GgufInfo>, problema: Option<String>, seen_mb: Option<u64>) -> ModelView {
    let main = Path::new(&m.archivo);
    let mut archivos: Vec<FileView> = crate::gguf::shards(main).iter().enumerate().map(|(i, p)| file_view(if i == 0 { "modelo" } else { "parte" }, p)).collect();
    for (rol, p) in [("imagenes", m.proyector.as_ref().map(PathBuf::from)), ("adaptador", m.adaptador.as_ref().map(PathBuf::from)), ("borrador", m.draft_file())] {
        if let Some(p) = p {
            archivos.push(file_view(rol, &p));
        }
    }
    let origin = origin_of(main);
    let file_name = main.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let labels = [("temp", "Temperatura"), ("top-p", "Top-p"), ("top-k", "Top-k"), ("min-p", "Min-p"), ("repeat-penalty", "Penalización por repetir")];
    let muestreo = labels.iter().filter_map(|(k, label)| m.ajustes.get(*k).map(|v| (label.to_string(), ini_value(v)))).collect();
    let thinking = thinking_of(m, info.and_then(|i| i.chat_template.as_deref()));
    ModelView {
        id: m.id.clone(),
        nombre: m.nombre.clone(),
        motor: m.own_engine().map(str::to_lowercase).unwrap_or_else(|| "llama.cpp".into()),
        problema,
        bytes: archivos.iter().filter(|f| f.rol == "modelo" || f.rol == "parte").map(|f| f.bytes).sum(),
        archivos,
        publicador: origin.as_ref().map(|o| o.0.clone()),
        repo: origin.map(|o| o.1),
        cuantizacion: crate::gguf::quant_label(file_name, info),
        contexto: m.contexto,
        imagenes: m.proyector.is_some(),
        aceleracion: acceleration_of(m, info),
        adaptador: m.adaptador.is_some(),
        razona: thinking != Thinking::None,
        siempre_razona: always_thinks(thinking, m.niveles.as_deref()),
        muestreo,
        medido: m.medido.clone(),
        memoria_mb: m.medicion.as_ref().and_then(|x| x.memoria_mb).or(seen_mb),
        medicion: m.medicion.clone(),
        alta: m.alta.clone(),
        editor: crate::local_adjust::editor(m, info),
    }
}

// ───────────────────────────── Comandos ─────────────────────────────

#[tauri::command]
pub fn local_overview() -> Option<Overview> {
    global().map(|e| e.overview())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalModels {
    pub overview: Overview,
    pub models: Vec<ModelView>,
    /// `lmstudio/<id>` que son los mismos archivos que ya corren en Pilas.
    pub lmstudio_duplicates: Vec<String>,
    /// Quién publica cada archivo (organización o cuenta personal), lo que ya se sabe.
    pub publishers: BTreeMap<String, crate::local_found::Publisher>,
}

#[tauri::command]
pub async fn local_models() -> Result<LocalModels, String> {
    let e = global().ok_or("el motor local no está listo")?;
    tauri::async_runtime::spawn_blocking(move || {
        let models = e.views();
        let names = models.iter().flat_map(|m| m.archivos.iter().filter_map(|f| f.publicador.clone())).collect();
        crate::local_found::learn_publishers(e.registry_dir().to_path_buf(), names);
        LocalModels { overview: e.overview(), models, lmstudio_duplicates: e.lmstudio_duplicates(), publishers: crate::local_found::publishers(e.registry_dir()) }
    })
    .await
    .map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundModels {
    pub folders: Vec<crate::local_found::Folder>,
    pub models: Vec<crate::local_found::Found>,
    pub publishers: BTreeMap<String, crate::local_found::Publisher>,
}

/// «En tu disco, sin dar de alta».
#[tauri::command]
pub async fn local_found() -> Result<FoundModels, String> {
    let e = global().ok_or("el motor local no está listo")?;
    tauri::async_runtime::spawn_blocking(move || {
        let dirs = crate::local_found::folders();
        let models = crate::local_found::scan(&dirs, &e.registry());
        crate::local_found::learn_publishers(e.registry_dir().to_path_buf(), models.iter().filter_map(|m| m.publicador.clone()).collect());
        FoundModels {
            folders: dirs.iter().map(|d| crate::local_found::Folder { ruta: d.to_string_lossy().into_owned(), existe: d.is_dir() }).collect(),
            models,
            publishers: crate::local_found::publishers(e.registry_dir()),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn local_live(pool: tauri::State<'_, Arc<crate::pool::Pool>>) -> Result<Live, String> {
    let e = global().ok_or("el motor local no está listo")?;
    let users = pool.local_users();
    let mut live = tauri::async_runtime::spawn_blocking(move || e.live()).await.map_err(|e| e.to_string())?;
    live.users = users;
    live.measuring = crate::local_bench::measuring();
    live.agent_test = crate::agents::local_test_running() && live.measuring.is_none();
    Ok(live)
}

/// «Liberar memoria». Si una tarea lo usa, solo con `stop_runs` (las detiene primero: quedan para
/// continuar después).
#[tauri::command]
pub async fn local_unload(pool: tauri::State<'_, Arc<crate::pool::Pool>>, stop_runs: bool) -> Result<Vec<String>, String> {
    let e = global().ok_or("el motor local no está listo")?;
    let users = pool.local_users();
    if !users.is_empty() {
        if !stop_runs {
            return Err(format!("«{}» lo está usando", users[0].title));
        }
        for u in &users {
            pool.stop(&u.run_id).await?;
        }
    }
    tauri::async_runtime::spawn_blocking(move || e.unload_all()).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_add(model: LocalModel) -> Result<(), String> {
    let e = global().ok_or("el motor local no está listo")?;
    tauri::async_runtime::spawn_blocking(move || e.add(model)).await.map_err(|e| e.to_string())?
}

/// Muestra el archivo en el Explorador (solo archivos de modelos dados de alta).
#[tauri::command]
pub fn local_reveal(path: String) -> Result<(), String> {
    let e = global().ok_or("el motor local no está listo")?;
    let p = PathBuf::from(&path);
    if !e.owns_file(&p) {
        return Err("ese archivo no es de un modelo dado de alta".into());
    }
    crate::platform::reveal(&p)
}

/// Cuándo se nota un ajuste: `ahora` (no estaba cargado, o se descargó) o `al_terminar` (una tarea lo usa).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Adjusted {
    pub aplica: String,
    pub tarea: Option<String>,
}

async fn after_adjust(user: Option<crate::pool::LocalUser>, e: Arc<LocalEngine>, id: String) -> Result<Adjusted, String> {
    if let Some(u) = user {
        return Ok(Adjusted { aplica: "al_terminar".into(), tarea: Some(u.title) });
    }
    tauri::async_runtime::spawn_blocking(move || {
        if e.is_loaded(&id) {
            e.unload_all()?;
        }
        Ok::<_, String>(())
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(Adjusted { aplica: "ahora".into(), tarea: None })
}

/// «Ajustar a mano»: guarda y, si estaba cargado sin uso, lo descarga para que la próxima tarea lo use así.
#[tauri::command]
pub async fn local_adjust(pool: tauri::State<'_, Arc<crate::pool::Pool>>, id: String, cambio: crate::local_adjust::Change) -> Result<Adjusted, String> {
    let e = global().ok_or("el motor local no está listo")?;
    let (e2, id2) = (e.clone(), id.clone());
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let user = user_of(&pool, &id);
    let busy = user.is_some();
    tauri::async_runtime::spawn_blocking(move || e2.adjust(&id2, busy, |m, info| crate::local_adjust::apply(m, info, &cambio, &today))).await.map_err(|e| e.to_string())??;
    after_adjust(user, e, id).await
}

/// La tarea que usa `local/<id>` ahora, si hay una.
fn user_of(pool: &crate::pool::Pool, id: &str) -> Option<crate::pool::LocalUser> {
    let model = format!("local/{id}");
    pool.local_users().into_iter().find(|u| u.model == model)
}

#[tauri::command]
pub async fn local_adjust_reset(pool: tauri::State<'_, Arc<crate::pool::Pool>>, id: String) -> Result<Adjusted, String> {
    let e = global().ok_or("el motor local no está listo")?;
    let (e2, id2) = (e.clone(), id.clone());
    let user = user_of(&pool, &id);
    let busy = user.is_some();
    tauri::async_runtime::spawn_blocking(move || e2.adjust(&id2, busy, |m, _| crate::local_adjust::reset(m))).await.map_err(|e| e.to_string())??;
    after_adjust(user, e, id).await
}

#[tauri::command]
pub async fn local_remove(pool: tauri::State<'_, Arc<crate::pool::Pool>>, id: String) -> Result<LocalModel, String> {
    let e = global().ok_or("el motor local no está listo")?;
    let model = format!("local/{id}");
    if pool.local_users().iter().any(|u| u.model == model) {
        return Err("una tarea lo está usando: espera a que termine o detenla".into());
    }
    tauri::async_runtime::spawn_blocking(move || e.remove(&id)).await.map_err(|e| e.to_string())?
}

// ───────────────────────────── Descargar el motor (con el clic del usuario) ─────────────────────────────

/// Cómo va la descarga del motor: `bajando`, `verificando`, `listo`, `error`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineDownload {
    pub estado: String,
    pub detalle: String,
    pub hecho_mb: u64,
    pub total_mb: Option<u64>,
}

static DOWNLOAD: StdMutex<Option<EngineDownload>> = StdMutex::new(None);

fn set_download(estado: &str, detalle: String, hecho_mb: u64, total_mb: Option<u64>) {
    *DOWNLOAD.lock().unwrap_or_else(|p| p.into_inner()) = Some(EngineDownload { estado: estado.into(), detalle, hecho_mb, total_mb });
}

fn hidden(cmd: &mut std::process::Command) -> &mut std::process::Command {
    crate::platform::prepare_std(cmd);
    cmd
}

/// Quién publica el motor en GitHub (`lemonade-sdk`, `ggml-org`, `incoai`, `Niko1221`).
fn engine_org(build: &EngineBuild) -> &str {
    motores::org(&build.zip_url)
}

/// Los grupos con una versión más nueva que la que se usa, de los motores que este equipo usa (`needed`). Una por
/// grupo: sus piezas cambian juntas.
fn nuevos(cat: &Catalogo, needed: &[Arc<EngineBuild>]) -> Vec<MotorNuevo> {
    let mut out: Vec<MotorNuevo> = vec![];
    for a in needed {
        let r = cat.recomendado(&a.id);
        if r.id.is_empty() || r.zip_sha256 == a.zip_sha256 {
            continue;
        }
        let g = match out.iter_mut().position(|g| g.grupo == a.grupo()) {
            Some(i) => &mut out[i],
            None => {
                out.push(MotorNuevo { grupo: a.grupo().into(), nombre: r.name.clone(), actual: a.name.clone(), mas_nueva: motores::mas_nueva(&r.version, &a.version), bytes: 0, ids: vec![] });
                out.last_mut().unwrap()
            }
        };
        g.bytes += r.bytes.unwrap_or(0);
        g.ids.push(a.id.clone());
    }
    out
}

fn grupos_con_anterior(cat: &Catalogo, needed: &[Arc<EngineBuild>], instalado: &dyn Fn(&EngineBuild) -> bool) -> Vec<String> {
    let mut g: Vec<String> = vec![];
    for a in needed {
        if cat.anterior(&a.id).is_some_and(|v| instalado(&v)) && !g.iter().any(|x| x == a.grupo()) {
            g.push(a.grupo().into());
        }
    }
    g
}

/// Strata elige, de los motores de una familia, el de versión más alta que encuentre. Para que la vuelta atrás sea
/// exacta, el que deja de usarse se guarda fuera de su vista y regresa a su lugar si vuelve. Las demás piezas (el
/// control, llama.cpp, Splash) se usan por su ruta: conviven.
const GUARDADOS: &str = "strata/_anteriores";

/// Un motor de Strata (no el control).
fn del_control(b: &EngineBuild) -> bool {
    b.id != local_strata::CONTROL && b.id.starts_with("strata-")
}

/// Dónde queda una pieza cuando no se usa ni es la anterior pero se guardó para volver.
fn guardado(engines: &Path, b: &EngineBuild) -> PathBuf {
    engines.join(GUARDADOS).join(Path::new(&b.dir).file_name().unwrap_or_default())
}

/// Saca de la vista del control de Strata el motor `b` (si es de los suyos y está en su lugar).
fn apartar(engines: &Path, b: &EngineBuild) -> Result<(), String> {
    if !del_control(b) {
        return Ok(());
    }
    let (de, a) = (engines.join(&b.dir), guardado(engines, b));
    if !de.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(a.parent().unwrap_or(engines)).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_dir_all(&a);
    std::fs::rename(&de, &a).map_err(|e| format!("no pude apartar {}: {e}", de.display()))
}

/// Si `b` está en el disco como se espera: en su carpeta o, si es un motor de Strata que se dejó, apartado.
fn instalado(engines: &Path, b: &EngineBuild) -> bool {
    let mut lugares = vec![engines.join(&b.dir)];
    if del_control(b) {
        lugares.push(guardado(engines, b));
    }
    lugares.iter().any(|d| exe_espero(&d.join(&b.exe), &b.exe_sha256))
}

fn exe_espero(exe: &Path, sha: &str) -> bool {
    std::fs::read(exe).is_ok_and(|bytes| Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect::<String>() == sha)
}

/// Lo que dice de unas piezas: la primera (el control de Strata nombra al grupo).
fn primera(builds: &[Arc<EngineBuild>]) -> String {
    builds.first().map(|b| b.name.clone()).unwrap_or_default()
}

/// Los de `builds` que falten.
fn download_engines(e: &LocalEngine, builds: &[Arc<EngineBuild>]) -> Result<(), String> {
    for build in builds {
        if !matches!(engine_status(&e.engines, build), EngineStatus::Listo { .. }) {
            download_engine(e, build)?;
        }
    }
    Ok(())
}

/// Si se está bajando o probando un motor ahora.
fn descargando() -> bool {
    DOWNLOAD.lock().unwrap_or_else(|p| p.into_inner()).as_ref().is_some_and(|d| matches!(d.estado.as_str(), "bajando" | "verificando"))
}

/// Empieza a bajarlos, si no se está bajando ya otro. El avance: `local_engine_status`.
pub(crate) fn start_download(e: Arc<LocalEngine>, builds: Vec<Arc<EngineBuild>>) {
    if descargando() {
        return;
    }
    set_download("bajando", "Empezando…".into(), 0, None);
    std::thread::spawn(move || match download_engines(&e, &builds) {
        Ok(()) => {
            e.refresh();
            set_download("listo", crate::platform::ENGINE_READY.into(), 0, None)
        }
        Err(err) => set_download("error", err, 0, None),
    });
}

/// Baja el archivo fijo de `build` (de quien lo publica en GitHub), comprueba su SHA-256, lo
/// revisa como lo pida el sistema (Defender en Windows), lo descomprime, comprueba el del ejecutable
/// y deja que el sistema confíe solo en lo verificado (en macOS, sin cuarentena). Nada se instala.
fn download_engine(e: &LocalEngine, build: &EngineBuild) -> Result<(), String> {
    if build.zip_url.is_empty() {
        return Err("Pilas todavía no tiene motor para esta computadora: en Mac, los modelos locales necesitan Apple Silicon".into());
    }
    let dl = e.engines.join("_descargas");
    std::fs::create_dir_all(&dl).map_err(|e| e.to_string())?;
    let zip = dl.join(build.zip_url.rsplit('/').next().unwrap_or("motor.zip"));
    let sha_of = |p: &Path| -> Result<String, String> {
        let mut f = File::open(p).map_err(|e| e.to_string())?;
        let mut h = Sha256::new();
        let mut buf = vec![0u8; 4 << 20];
        loop {
            let n = f.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            h.update(&buf[..n]);
        }
        Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
    };
    let curl = crate::platform::CURL;
    if !zip.is_file() || sha_of(&zip)? != build.zip_sha256 {
        let _ = std::fs::remove_file(&zip);
        // Tamaño para mostrar el avance (sigue las redirecciones de GitHub).
        let head = hidden(std::process::Command::new(curl).args(["-sIL", "--max-time", "20", &build.zip_url])).output().map_err(|e| e.to_string())?;
        let total = String::from_utf8_lossy(&head.stdout).lines().filter_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<u64>().unwrap_or(0))).filter(|n| *n > 0).last();
        let mut cmd = std::process::Command::new(curl);
        hidden(cmd.args(["-sL", "--fail", "--max-time", "1800", "-o"]).arg(&zip).arg(&build.zip_url)).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| format!("no pude lanzar curl: {e}"))?;
        crate::platform::tie_std(&child);
        loop {
            let got = std::fs::metadata(&zip).map(|m| m.len()).unwrap_or(0);
            set_download("bajando", format!("Descargando {} de GitHub ({})…", build.name.split(' ').next().unwrap_or(""), engine_org(build)), got >> 20, total.map(|t| t >> 20));
            if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
                if !st.success() {
                    let mut err = String::new();
                    if let Some(mut s) = child.stderr.take() {
                        let _ = s.read_to_string(&mut err);
                    }
                    return Err(format!("la descarga falló{}", if err.trim().is_empty() { String::new() } else { format!(": {}", err.trim()) }));
                }
                break;
            }
            std::thread::sleep(Duration::from_millis(400));
        }
        set_download("verificando", "Comprobando la huella SHA-256…".into(), 0, None);
        let got = sha_of(&zip)?;
        if got != build.zip_sha256 {
            let _ = std::fs::remove_file(&zip);
            return Err("lo descargado no es el archivo esperado (la huella SHA-256 no coincide): se borró".into());
        }
    }
    crate::platform::engine_scan(&zip, &|step| set_download("verificando", step.into(), 0, None))?;
    set_download("verificando", "Descomprimiendo…".into(), 0, None);
    let target = e.engines.join(&build.dir);
    let tmp = e.engines.join("_descargas").join("extraer");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    crate::platform::engine_extract(&zip, &tmp)?;
    // El ejecutable puede venir en una subcarpeta del archivo.
    let mut stack = vec![tmp.clone()];
    let mut root = None;
    while let Some(d) = stack.pop() {
        if d.join(&build.exe).is_file() {
            root = Some(d);
            break;
        }
        for x in std::fs::read_dir(&d).map_err(|e| e.to_string())?.flatten() {
            if x.path().is_dir() {
                stack.push(x.path());
            }
        }
    }
    let kind = if build.zip_url.ends_with(".zip") { "zip" } else { "archivo" };
    let root = root.ok_or_else(|| format!("el {kind} no trae {}", build.exe))?;
    if sha_of(&root.join(&build.exe))? != build.exe_sha256 {
        return Err(format!("el {} del {kind} no es el esperado", build.exe));
    }
    let _ = std::fs::remove_dir_all(&target);
    std::fs::create_dir_all(target.parent().unwrap_or(&e.engines)).map_err(|e| e.to_string())?;
    std::fs::rename(&root, &target).map_err(|e| format!("no pude mover el motor a {}: {e}", target.display()))?;
    let _ = std::fs::remove_dir_all(&tmp);
    // Solo después de comprobar las dos huellas: lo que el sistema necesite para dejarlo correr.
    crate::platform::engine_trust(&target, &target.join(&build.exe));
    Ok(())
}

/// «Descargar» en «Falta el motor»: el clic del usuario es el permiso.
#[tauri::command]
pub fn local_engine_download() -> Result<(), String> {
    let e = global().ok_or("el motor local no está listo")?;
    if !matches!(e.overview().status, EngineStatus::Listo { .. }) {
        let needed = e.prepared().needed.clone();
        start_download(e, needed);
    }
    Ok(())
}

#[tauri::command]
pub fn local_engine_status() -> Option<EngineDownload> {
    DOWNLOAD.lock().unwrap_or_else(|p| p.into_inner()).clone()
}

/// Se entera de versiones nuevas de los motores (pregunta a lo más una vez al día). Devuelve el estado si cambió
/// algo; `None` si no (o sin red).
#[tauri::command]
pub async fn local_engines_check() -> Result<Option<Overview>, String> {
    let e = global().ok_or("el motor local no está listo")?;
    tauri::async_runtime::spawn_blocking(move || e.conocer().map(|cambio| cambio.then(|| e.overview())))
        .await
        .map_err(|e| e.to_string())?
}

/// Con un modelo local cargado no se cambia el motor que lo corre: cortaría lo que lo usa.
fn sin_modelo_cargado(e: &LocalEngine) -> Result<(), String> {
    let cargados: Vec<String> = e.live().models.into_iter().filter(|m| m.status != "unloaded").map(|m| m.id).collect();
    match cargados.is_empty() {
        true => Ok(()),
        false => Err(format!("{} está cargado: espera a que termine lo que lo usa (o «Liberar memoria») y vuelve a intentar", cargados.join(", "))),
    }
}

/// Que lo nuevo sirva en este equipo antes de usarlo: llama.cpp tiene que ver la GPU y, con los ajustes del registro,
/// cargar el modelo más ligero y contestar; Strata, encender con el modelo dado de alta y contestar. Splash no tiene
/// prueba (solo corre en Mac): alcanza con sus huellas.
fn probar_motores(e: &LocalEngine, builds: &[Arc<EngineBuild>]) -> Result<(), String> {
    for b in builds.iter().filter(|b| b.id == "llama") {
        probar_llama(e, b)?;
    }
    if builds.iter().any(|b| b.id.starts_with("strata-")) {
        probar_strata(e, builds)?;
    }
    Ok(())
}

/// `--list-devices` carga el ejecutable con todo lo que necesita y enumera las GPU (el build de ROCm que no veía la
/// tarjeta, docs/MOTORES-LOCALES.md §1, se queda aquí). Después el router de verdad, con los ajustes del registro, y
/// con el modelo de llama.cpp que menos memoria pide: que lo cargue con su aceleración y conteste. Luego se apaga.
fn probar_llama(e: &LocalEngine, b: &EngineBuild) -> Result<(), String> {
    let exe = e.engines.join(&b.dir).join(&b.exe);
    let (code, out, err) = crate::codex::run(&exe, &["--list-devices"], Duration::from_secs(120)).map_err(|e| format!("{} no arrancó: {e}", b.name))?;
    let todo = format!("{out}\n{err}");
    if code != Some(0) {
        return Err(format!("{} no terminó bien al listar sus dispositivos (código {code:?}): {}", b.name, crate::runs::clip(&todo, 300)));
    }
    if let Some((_, resto)) = todo.split_once("Available devices:") {
        if resto.lines().map(str::trim).all(|l| l.is_empty()) {
            return Err(format!("{} no ve la GPU de este equipo", b.name));
        }
    }
    // El modelo de llama.cpp dado de alta que menos memoria pide (los de Strata y de Splash no corren aquí).
    let ids: Vec<String> = {
        let p = e.prepared();
        p.registry.modelos.iter().filter(|m| !m.in_strata() && !m.in_splash() && !p.overview.skipped.iter().any(|(id, _)| id == &m.id)).map(|m| m.id.clone()).collect()
    };
    let ligero = ids.iter().filter_map(|id| e.need_mb(&format!("local/{id}")).map(|mb| (mb, id.clone()))).min().map(|(_, id)| id);
    let port = crate::embed::free_port().ok_or("no hay un puerto libre")?;
    let key = crate::embed::random_token();
    let log = std::env::temp_dir().join(format!("pilas-probar-llama-{}.log", std::process::id()));
    let out = File::create(&log).map_err(|e| e.to_string())?;
    let err = out.try_clone().map_err(|e| e.to_string())?;
    let mut command = std::process::Command::new(&exe);
    hidden(command.args(router_args(&e.preset, &port.to_string(), &key)).current_dir(exe.parent().unwrap_or(Path::new("."))).stdin(Stdio::null()).stdout(Stdio::from(out)).stderr(Stdio::from(err)));
    let mut child = command.spawn().map_err(|e| format!("no pude encender {}: {e}", b.name))?;
    crate::platform::tie_std(&child);
    // Lo último que dijo, para el error.
    let cola = |n: usize| std::fs::read_to_string(&log).map(|t| crate::claude_update::tail(&t, n)).unwrap_or_default();
    let t0 = Instant::now();
    let r = loop {
        if let Ok(Some(st)) = child.try_wait() {
            break Err(format!("{} se apagó al arrancar con los ajustes del registro (código {:?}): {}", b.name, st.code(), cola(4)));
        }
        if let Ok((200, _)) = http(port, &key, "GET", "/health", None, Duration::from_secs(2)) {
            break Ok(());
        }
        if t0.elapsed() > Duration::from_secs(60) {
            break Err(format!("{} no terminó de arrancar en 1 min: {}", b.name, cola(4)));
        }
        std::thread::sleep(Duration::from_millis(300));
    };
    // Con el modelo más ligero: que lo cargue con sus ajustes y conteste (al apagar el router, se descarga).
    let r = r.and_then(|_| {
        let Some(id) = ligero.as_deref() else { return Ok(()) };
        set_download("verificando", format!("Probando {} con {id}: lo carga y le hace una pregunta (uno o dos minutos)…", b.corto()), 0, None);
        let body = json!({ "model": id, "messages": [{ "role": "user", "content": "Di «listo» y nada más." }], "max_tokens": 8, "temperature": 0 }).to_string();
        match http(port, &key, "POST", "/v1/chat/completions", Some(&body), Duration::from_secs(420)) {
            Ok((200, _)) => Ok(()),
            Ok((code, text)) => Err(format!("{} respondió {code} con {id}: {} · {}", b.name, crate::runs::clip(&text, 300), cola(4))),
            Err(e) => Err(format!("{} no contestó con {id}: {e} · {}", b.name, cola(4))),
        }
    });
    crate::platform::kill_tree_std(&mut child);
    let _ = child.wait();
    let _ = std::fs::remove_file(&log);
    r
}

/// Enciende el control nuevo con el motor nuevo y el primer modelo de Strata dado de alta, espera a que cargue y le
/// hace una pregunta corta. Después se apaga. Sin modelo suyo no hay más que probar que sus huellas.
fn probar_strata(e: &LocalEngine, builds: &[Arc<EngineBuild>]) -> Result<(), String> {
    let (m, thinking, arch) = {
        let p = e.prepared();
        let Some((m, info)) = p.registry.modelos.iter().find(|m| m.in_strata()).and_then(|m| Some((m.clone(), p.infos.get(&m.id)?))) else { return Ok(()) };
        let thinking = thinking_of(&m, info.chat_template.as_deref());
        (m, thinking, info.architecture.clone())
    };
    let Some(f) = local_strata::familia(arch.as_deref()) else { return Ok(()) };
    let mut despues = e.prepared().activos.clone();
    for b in builds {
        despues.insert(b.id.clone(), b.clone());
    }
    let (control, motor) = (activo(&despues, local_strata::CONTROL), activo(&despues, f.motor));
    if control.id.is_empty() || motor.id.is_empty() {
        return Ok(());
    }
    let file = std::env::temp_dir().join(format!("pilas-probar-strata-{}.json", std::process::id()));
    let log = file.with_extension("log");
    let c = local_strata::config(&m, f, &control, &motor, thinking != Thinking::None, &e.engines, &log);
    local_strata::write_config(&file, &c)?;
    let port = crate::embed::free_port().ok_or("no hay un puerto libre")?;
    let key = crate::embed::random_token();
    let (cmd, env) = local_strata::command(&e.engines, &control, &file, &c, &port.to_string(), &key);
    let out = File::create(&log).map_err(|e| e.to_string())?;
    let err = out.try_clone().map_err(|e| e.to_string())?;
    let mut command = std::process::Command::new(&cmd[0]);
    hidden(command.args(&cmd[1..]).envs(env).current_dir(e.engines.join(&control.dir)).stdin(Stdio::null()).stdout(Stdio::from(out)).stderr(Stdio::from(err)));
    let mut child = command.spawn().map_err(|e| format!("no pude encender {}: {e}", control.name))?;
    crate::platform::tie_std(&child);
    let nombre = format!("{} con {}", control.name, m.nombre);
    let t0 = Instant::now();
    let r = loop {
        if let Ok(Some(st)) = child.try_wait() {
            break Err(format!("{nombre} se apagó solo (código {:?}): el detalle está en {}", st.code(), log.display()));
        }
        if let Ok((200, _)) = http(port, &key, "GET", "/health", None, Duration::from_secs(2)) {
            break Ok(());
        }
        if t0.elapsed() > Duration::from_secs(420) {
            break Err(format!("{nombre} tardó más de 7 min en cargar el modelo"));
        }
        std::thread::sleep(Duration::from_millis(500));
    };
    // Que conteste una pregunta corta.
    let r = r.and_then(|_| {
        let body = json!({ "model": m.id, "messages": [{ "role": "user", "content": "Di «listo» y nada más." }], "max_tokens": 8, "temperature": 0 }).to_string();
        match http(port, &key, "POST", "/v1/chat/completions", Some(&body), Duration::from_secs(180)) {
            Ok((200, _)) => Ok(()),
            Ok((code, text)) => Err(format!("{nombre} respondió {code} a la primera pregunta: {}", crate::runs::clip(&text, 300))),
            Err(e) => Err(format!("{nombre} no contestó la primera pregunta: {e}")),
        }
    });
    crate::platform::kill_tree_std(&mut child);
    let _ = child.wait();
    let _ = std::fs::remove_file(&file);
    let _ = std::fs::remove_file(&log);
    r
}

/// «Actualizar motor»: baja las piezas de `ids` (las recomendadas), las prueba con lo que hay y las deja en uso; la
/// versión de antes queda para volver. Solo cuando lo pides. El avance, en `local_engine_status`.
#[tauri::command]
pub fn local_engine_update(ids: Vec<String>) -> Result<(), String> {
    let e = global().ok_or("el motor local no está listo")?;
    let cat = e.cat();
    let (needed, activos) = {
        let p = e.prepared();
        (p.needed.clone(), p.activos.clone())
    };
    let builds: Vec<Arc<EngineBuild>> = ids.iter().filter_map(|id| activos.get(id).filter(|_| needed.iter().any(|n| n.id == **id))).filter_map(|a| {
        let r = cat.recomendado(&a.id);
        (r.id == a.id && r.zip_sha256 != a.zip_sha256).then_some(r)
    }).collect();
    if builds.is_empty() {
        return Err("no hay una versión nueva de ese motor para este equipo".into());
    }
    if descargando() {
        return Err("ya se está bajando otro motor: espera a que termine".into());
    }
    sin_modelo_cargado(&e)?;
    let quedan: Vec<Arc<EngineBuild>> = builds.iter().filter_map(|b| activos.get(&b.id).cloned()).collect();
    set_download("bajando", "Empezando…".into(), 0, None);
    std::thread::spawn(move || {
        let r = download_engines(&e, &builds).and_then(|_| {
            set_download("verificando", "Probando el motor nuevo…".into(), 0, None);
            probar_motores(&e, &builds)
        });
        match r {
            Ok(()) => match e.usar(&builds) {
                Ok(()) => {
                    let medir = builds.iter().any(|b| b.id != "splash").then_some(" Conviene medir otra vez tus modelos locales con la versión nueva.").unwrap_or_default();
                    set_download("listo", format!("{} en uso.{medir} La versión de antes se queda para volver.", primera(&builds)), 0, None)
                }
                Err(err) => set_download("error", format!("no pude dejarlo en uso: {err}"), 0, None),
            },
            Err(err) => {
                // Lo nuevo no sirvió: fuera, para que ningún motor tome por bueno lo que no se probó.
                for b in &builds {
                    let _ = std::fs::remove_dir_all(e.engines.join(&b.dir));
                }
                e.refresh();
                set_download("error", format!("La versión nueva no pasó la prueba ({err}). Sigue la de antes: {}.", primera(&quedan)), 0, None)
            }
        }
    });
    Ok(())
}

/// «Volver a la versión anterior» de las piezas de `grupo`. Devuelve el estado nuevo.
#[tauri::command]
pub fn local_engine_rollback(grupo: String) -> Result<Overview, String> {
    let e = global().ok_or("el motor local no está listo")?;
    sin_modelo_cargado(&e)?;
    e.volver(&grupo)
}

#[tauri::command]
pub async fn local_reload() -> Result<Overview, String> {
    let e = global().ok_or("el motor local no está listo")?;
    tauri::async_runtime::spawn_blocking(move || {
        e.refresh();
        e.overview()
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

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
            arch: Some("qwen4exp".into()),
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

    /// Uno de Splash y uno de llama.cpp: cada quien con su motor, y la llave no queda escrita.
    #[test]
    fn cada_modelo_en_su_motor() {
        let mut s = qwen();
        s.model.id = "muse".into();
        s.model.motor = Some("splash".into());
        s.model.archivo = "/m/muse.gguf".into();
        s.model.proyector = None;
        s.model.borrador = Some("/m/acelerador".into());
        s.model.ajustes = BTreeMap::from([("temp".to_string(), json!(1.0)), ("top-k".into(), json!(64))]);
        s.thinking = Thinking::ReasoningEffort;
        let both = [qwen(), s.clone()];
        assert!(!preset_ini(&both).contains("muse"), "el de Splash no va en los ajustes de llama.cpp");
        let nada = Catalogo::sin_estado().resolver(&|_| false);
        let d = dispatcher_json(&both, Path::new("/motores"), Path::new("/a"), Path::new("/a/motor-local.ini"), &nada);
        assert_eq!(d["modelos"], json!({ "qwen4-35b-a3b": LLAMA, "muse": "muse" }));
        let llama: Vec<&str> = d["motores"][LLAMA]["cmd"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        assert!(llama[0].replace('\\', "/").starts_with("/motores/") && llama.windows(2).any(|w| w == ["--port", "{puerto}"]) && llama.windows(2).any(|w| w == ["--api-key", "{llave}"]));
        assert_eq!(d["motores"][LLAMA]["varios"], true);
        let (cmd, env) = (&d["motores"]["muse"]["cmd"], &d["motores"]["muse"]["env"]);
        let cmd: Vec<&str> = cmd.as_array().unwrap().iter().filter_map(Value::as_str).collect();
        for pair in [["--served-model-name", "muse"], ["--model-dir", "/m/muse.gguf"], ["--draft-model", "/m/acelerador"], ["--max-context", "65536"], ["--max-memory", TOPE_SPLASH], ["--sampling-default", "temperature=1.0"], ["--sampling-default", "top_k=64"], ["--thinking-token-budget", "16384"], ["--port", "{puerto}"]] {
            assert!(cmd.windows(2).any(|w| w == pair), "falta {pair:?} en {cmd:?}");
        }
        assert_eq!((d["motores"]["muse"]["pausa"].as_str(), d["motores"][LLAMA].get("pausa")), (Some("/v1/memory/release"), None));
        assert!(cmd.contains(&"--language-only") && cmd.iter().any(|a| a.ends_with("\n</think>")));
        assert_eq!((env["SPLASH_API_KEY"].as_str(), env["HF_HUB_OFFLINE"].as_str()), (Some("{llave}"), Some("1")), "pide la llave y no usa internet");
        // Con lector de imágenes y sin razonar.
        s.model.proyector = Some("/m/mmproj.gguf".into());
        let (cmd, env) = splash_command(&s.model, false, &Catalogo::sin_estado().recomendado("splash"), Path::new("/motores"), "9000", "");
        assert!(cmd.windows(2).any(|w| w == ["--mmproj", "/m/mmproj.gguf"]) && !cmd.iter().any(|a| a == "--language-only" || a.starts_with("--thinking")));
        assert!(!env.contains_key("SPLASH_API_KEY"));
        // Su acelerador es una carpeta; lo que se enseña y se cuenta es el archivo.
        assert_eq!(s.model.draft_file(), Some(Path::new("/m/acelerador").join("model.safetensors")));
        let v = model_view(&s.model, None, None, None);
        assert_eq!((v.motor.as_str(), v.aceleracion.as_deref()), ("splash", Some("DFlash2")));
    }

    /// En Windows, uno de Strata al lado de los de llama.cpp: su motor falta y los demás siguen; al tenerlo, cada quien
    /// en el suyo. Solo se piden sus piezas si hay un modelo que las use.
    #[cfg(windows)]
    #[test]
    fn strata_al_lado_de_llama() {
        let dir = std::env::temp_dir().join(format!("pilas-strata-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (agent, engines) = (dir.join("agent"), dir.join("motores"));
        std::fs::create_dir_all(&agent).unwrap();
        std::fs::create_dir_all(&engines).unwrap();
        let gguf = |arch: &str| {
            let p = dir.join(format!("{arch}.gguf"));
            std::fs::write(&p, crate::gguf::tests::fake_arch(arch, "{% set e = reasoning_effort %}")).unwrap();
            p.to_string_lossy().replace('\\', "/")
        };
        let model = |id: &str, arch: &str, motor: Option<&str>| LocalModel { id: id.into(), nombre: id.into(), archivo: gguf(arch), motor: motor.map(Into::into), contexto: 65_536, pensamiento: "auto".into(), ..Default::default() };
        let save = |modelos: Vec<LocalModel>| save_registry(&engines, &Registry { version: 1, modelos }).unwrap();
        save(vec![model("comun", "qwen3", None)]);
        let eng = prepare_with(&agent, &engines, &engines);
        assert_eq!((eng.overview().strata, eng.prepared().needed.len()), (None, 1), "sin un modelo suyo no se pide");
        save(vec![model("comun", "qwen3", None), model("nemo", "nemochonk", Some("strata")), model("raro", "qwen3", Some("strata"))]);
        eng.refresh();
        let o = eng.overview();
        let strata = eng.activo(local_strata::CONTROL).name.trim_start_matches("Strata ").to_string();
        assert_eq!((o.strata.as_deref(), eng.prepared().needed.len()), (Some(strata.as_str()), 3));
        assert!(!strata.is_empty() && o.nuevos.is_empty(), "sin nada instalado se ofrece el recomendado: no hay nada más nuevo");
        assert_eq!(o.models, ["comun"]);
        assert!(o.skipped.iter().any(|(id, why)| id == "nemo" && why.contains("falta su motor")) && o.skipped.iter().any(|(id, why)| id == "raro" && why.contains("llama.cpp")), "{:?}", o.skipped);
        // Falta también llama.cpp (la carpeta está vacía): eso para a todos, así que no espera solo él.
        assert!(eng.exe().is_none() && o.waiting.is_empty() && o.engine_url == eng.activo("llama").zip_url);
        // Con todo en su lugar, cada quien en su motor; el de Strata no va en los ajustes de llama.cpp.
        let ready: Vec<Ready> = eng.registry().modelos.iter().take(2).map(|m| Ready { model: m.clone(), thinking: Thinking::ReasoningEffort, arch: read_gguf(Path::new(&m.archivo)).unwrap().architecture }).collect();
        assert!(!preset_ini(&ready).contains("nemo"));
        let d = dispatcher_json(&ready, &engines, &agent, Path::new("/a/x.ini"), &eng.prepared().activos);
        assert_eq!(d["modelos"], json!({ "comun": LLAMA, "nemo": "nemo" }));
        assert!(d["motores"]["nemo"].get("pausa").is_none(), "no sabe ponerse en pausa: se apaga");
        assert!(d["motores"]["nemo"]["cmd"].as_array().unwrap().iter().any(|a| a.as_str().unwrap().ends_with("nemo.json")));
        assert_eq!(model_view(&ready[1].model, None, None, None).motor, "strata");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Con piezas de prueba (huellas de verdad de archivos chicos): qué se usa sin elección, el aviso de versión
    /// nueva, actualizar (el motor de antes sale de la vista del control) y volver.
    #[cfg(windows)]
    #[test]
    fn actualizar_motor_y_volver() {
        fn pieza(id: &str, nombre: &str, v: &str, exe: &str, engines: &Path) -> Arc<EngineBuild> {
            let cuerpo = format!("{id}-{v}");
            let sha = |t: &str| Sha256::digest(t).iter().map(|b| format!("{b:02x}")).collect::<String>();
            std::fs::create_dir_all(engines.join(id).join(v)).unwrap();
            let archivo = engines.join(id).join(v).join(exe);
            std::fs::create_dir_all(archivo.parent().unwrap()).unwrap();
            std::fs::write(&archivo, &cuerpo).unwrap();
            Arc::new(EngineBuild {
                id: id.into(),
                name: format!("{nombre} {v}"),
                version: v.into(),
                plataforma: "prueba".into(),
                dir: format!("{id}/{v}"),
                exe: exe.into(),
                exe_sha256: sha(&cuerpo),
                zip_url: format!("https://github.com/prueba/{id}/releases/download/{v}/x.zip"),
                zip_sha256: sha(&format!("{id}-{v}-zip")),
                bytes: Some(1),
                fecha: None,
                notas: None,
            })
        }
        let dir = std::env::temp_dir().join(format!("pilas-actualizar-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (agent, engines, registro) = (dir.join("agent"), dir.join("motores"), dir.join("registro"));
        std::fs::create_dir_all(&agent).unwrap();
        std::fs::create_dir_all(&engines).unwrap();
        let (c96, c97) = (pieza("strata-control", "Strata", "0.1.96", "serve/server.py", &engines), pieza("strata-control", "Strata", "0.1.97", "serve/server.py", &engines));
        let (n96, n97) = (pieza("strata-nemochonk", "Strata para NemoChonk", "0.1.96", "strata-nemochonk.exe", &engines), pieza("strata-nemochonk", "Strata para NemoChonk", "0.1.97", "strata-nemochonk.exe", &engines));
        let gguf = dir.join("nemochonk.gguf");
        std::fs::write(&gguf, crate::gguf::tests::fake_arch("nemochonk", "{% set e = reasoning_effort %}")).unwrap();
        save_registry(&registro, &Registry { version: 1, modelos: vec![LocalModel { id: "nemo".into(), nombre: "nemo".into(), archivo: gguf.to_string_lossy().replace('\\', "/"), motor: Some("strata".into()), contexto: 65_536, ..Default::default() }] }).unwrap();
        let eng = prepare_with(&agent, &registro, &engines);
        *eng.cat.lock().unwrap() = Catalogo::de_prueba(vec![c96.clone(), c97.clone(), n96.clone(), n97.clone()]);
        // Sin elección y todo instalado: lo más nuevo; nada nuevo que ofrecer.
        eng.refresh();
        let o = eng.overview();
        assert_eq!((eng.activo("strata-control").version.as_str(), eng.activo("strata-nemochonk").version.as_str()), ("0.1.97", "0.1.97"));
        assert!(o.nuevos.is_empty() && o.anteriores.is_empty(), "{:?} {:?}", o.nuevos, o.anteriores);
        // Eligió la vieja: se usa la vieja y se ofrece la nueva, una fila por grupo con sus dos piezas.
        let mut cat = eng.cat();
        cat.usar(&[c96.clone(), n96.clone()], &BTreeMap::new());
        cat.guardar(&registro).unwrap();
        *eng.cat.lock().unwrap() = cat;
        eng.refresh();
        let o = eng.overview();
        assert_eq!((eng.activo("strata-control").version.as_str(), o.strata.as_deref()), ("0.1.96", Some("0.1.96")));
        assert_eq!(o.nuevos.len(), 1, "{:?}", o.nuevos);
        let n = &o.nuevos[0];
        assert_eq!((n.grupo.as_str(), n.nombre.as_str(), n.actual.as_str(), n.mas_nueva), ("strata", "Strata 0.1.97", "Strata 0.1.96", true));
        assert_eq!(n.ids, ["strata-control", "strata-nemochonk"]);
        // Actualizar: las dos pasan a la nueva; el motor viejo sale de la vista del control (apartado) y queda como el anterior.
        eng.usar(&[c97.clone(), n97.clone()]).unwrap();
        let o = eng.overview();
        assert_eq!((o.strata.as_deref(), o.nuevos.is_empty()), (Some("0.1.97"), true));
        assert_eq!(o.anteriores, ["strata"]);
        assert!(!engines.join(&n96.dir).exists() && guardado(&engines, &n96).join(&n96.exe).is_file(), "el motor de antes, apartado");
        assert!(engines.join(&c96.dir).exists(), "el control se usa por su ruta: convive");
        let texto = std::fs::read_to_string(registro.join(motores::ACTUAL)).unwrap();
        assert!(texto.contains(c97.zip_sha256.as_str()) && texto.contains(c96.zip_sha256.as_str()), "{texto}");
        // Volver: cada quien en la de antes y el motor regresa a su lugar; la nueva queda como el anterior.
        let o = eng.volver("strata").unwrap();
        assert_eq!((eng.activo("strata-control").version.as_str(), eng.activo("strata-nemochonk").version.as_str()), ("0.1.96", "0.1.96"));
        assert!(engines.join(&n96.dir).join(&n96.exe).is_file() && !engines.join(&n97.dir).exists() && guardado(&engines, &n97).is_dir(), "el motor nuevo, apartado");
        assert_eq!((o.nuevos.len(), o.anteriores.len()), (1, 1));
        assert_eq!(o.anteriores, ["strata"]);
        assert!(eng.volver("llama").unwrap_err().contains("no hay una versión anterior"), "de lo que no se cambió, no");
        // Si la de antes ya no está en el disco, no se vuelve a medias.
        eng.usar(&[c97.clone(), n97.clone()]).unwrap();
        let _ = std::fs::remove_dir_all(guardado(&engines, &n96));
        assert!(eng.volver("strata").unwrap_err().contains("no queda instalada"));
        assert_eq!(eng.activo("strata-control").version, "0.1.97", "no cambió nada");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Pi resume antes de que a una respuesta completa ya no le quepa; los ajustes de otros modelos no se tocan.
    #[test]
    fn cuando_resume_lo_anterior() {
        for c in [131_072, 262_144, 1_048_576] {
            assert!(reserva(c) >= max_salida(c), "contexto {c}");
        }
        assert_eq!((reserva(262_144), reserva(65_536)), (65_536, 16_384));
        let dir = std::env::temp_dir().join(format!("pilas-resumen-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("settings.json");
        std::fs::write(&file, r#"{"defaultModel":"x","compaction":{"keepRecentTokens":9,"modelOverrides":{"zai/glm":{"reserveTokens":5},"local/viejo":{"reserveTokens":1}}}}"#).unwrap();
        let read = || serde_json::from_str::<Value>(&std::fs::read_to_string(&file).unwrap()).unwrap();
        crate::pi::set_local_compaction(&dir, &[("local/qwen".into(), 65_536)]).unwrap();
        assert_eq!(read(), json!({ "defaultModel": "x", "compaction": { "keepRecentTokens": 9, "modelOverrides": { "zai/glm": { "reserveTokens": 5 }, "local/qwen": { "reserveTokens": 65_536 } } } }));
        std::fs::write(&file, r#"{"defaultModel":"x"}"#).unwrap();
        crate::pi::set_local_compaction(&dir, &[("local/qwen".into(), 65_536)]).unwrap();
        crate::pi::set_local_compaction(&dir, &[]).unwrap();
        assert_eq!(read(), json!({ "defaultModel": "x" }), "sin modelos locales no deja nada");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Lo que razona sale del mismo tope que la respuesta: siempre tiene que quedar con qué escribir.
    #[test]
    fn razonar_no_se_come_la_respuesta() {
        for c in [2048, 8192, 32_768, 65_536, 131_072, 1_048_576] {
            assert!(max_razonar(c) * 2 <= max_salida(c) && max_salida(c) <= c / 2, "contexto {c}");
        }
        assert_eq!((max_salida(131_072), max_razonar(131_072)), (32_768, 16_384));
        assert!(preset_ini(&[qwen()]).contains("reasoning-budget = 16384\nreasoning-budget-message = ... Considering"));
        let mut propio = qwen();
        propio.model.ajustes.insert("reasoning-budget".into(), json!(4096));
        let ini = preset_ini(&[propio]);
        assert!(ini.contains("reasoning-budget = 4096\n") && !ini.contains("16384"), "el ajuste del modelo manda");
        let mut sin = qwen();
        sin.thinking = Thinking::None;
        assert!(!preset_ini(&[sin]).contains("reasoning-budget"), "si no razona, no hay qué limitar");
    }

    #[test]
    fn de_quien_es_por_su_carpeta() {
        let of = |p: &str| origin_of(Path::new(p)).map(|(o, r)| format!("{o}/{r}"));
        for base in ["/Users/x/.pilas/modelos", "/Users/x/.lmstudio/models"] {
            assert_eq!(of(&format!("{base}/unsloth/Qwen4-GGUF/q.gguf")).as_deref(), Some("unsloth/Qwen4-GGUF"));
            assert_eq!(of(&format!("{base}/adaptadores/a.gguf")), None, "sin repositorio no se sabe");
        }
        assert_eq!(of("/Users/x/.cache/huggingface/hub/models--unsloth--Qwen4-GGUF/snapshots/a/q.gguf").as_deref(), Some("unsloth/Qwen4-GGUF"));
        assert_eq!(of("/Users/x/Descargas/a/b/q.gguf"), None);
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
        assert_eq!(m[0]["maxTokens"], 32_768);
        assert_eq!(m[1]["compat"]["chatTemplateKwargs"]["enable_thinking"]["$var"], "thinking.enabled");
        assert_eq!(m[1]["input"], json!(["text"]));
        assert_eq!(m[2]["compat"]["chatTemplateKwargs"]["reasoning_effort"]["$var"], "thinking.effort");
        assert_eq!(m[2]["thinkingLevelMap"], json!({ "off": "none" }), "sin medir, como siempre");
        // Una plantilla que no se deja apagar: Pi no ofrece lo que rechaza y sí los que tiene de más.
        let mut glimmer = qwen();
        glimmer.thinking = Thinking::ReasoningEffort;
        glimmer.model.niveles = Some(["low", "medium", "high", "xhigh"].map(String::from).to_vec());
        let g = &provider_json(&[glimmer], 9123, "llave")["models"][0]["thinkingLevelMap"];
        assert_eq!(*g, json!({ "off": null, "minimal": null, "low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh", "max": null }));
        // Qwen4: el nivel va aparte de `enable_thinking`. Apagado no se ofrece; sin nivel (los ayudantes), sí se apaga.
        let mut q4 = qwen();
        q4.model.niveles = Some(["low", "high", "xhigh"].map(String::from).to_vec());
        let q = &provider_json(&[q4], 9123, "llave")["models"][0];
        assert_eq!(q["thinkingLevelMap"], json!({ "off": null, "minimal": null, "low": "low", "medium": null, "high": "high", "xhigh": "xhigh", "max": null }));
        let (n, none) = (["low", "high"].map(String::from), ["none", "low"].map(String::from));
        for (t, levels, want) in [
            (Thinking::Qwen, Some(&n[..]), true),
            (Thinking::EnableThinking, Some(&n[..]), true),
            (Thinking::ReasoningEffort, Some(&n[..]), true),
            (Thinking::ReasoningEffort, Some(&none[..]), false),
            (Thinking::Qwen, None, false),
            (Thinking::None, Some(&n[..]), false),
        ] {
            assert_eq!(always_thinks(t, levels), want, "{t:?} {levels:?}");
        }
        assert_eq!(
            q["compat"],
            json!({ "thinkingFormat": "chat-template", "chatTemplateKwargs": { "enable_thinking": { "$var": "thinking.enabled" }, "reasoning_effort": { "$var": "thinking.effort", "omitWhenOff": true }, "preserve_thinking": true } })
        );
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

    /// En Windows, los motores vivos cuyo ejecutable empieza así, sin los que ya estaban la primera vez que se preguntó:
    /// un Pilas abierto tiene los suyos.
    fn started_here(name: &str) -> usize {
        static BEFORE: OnceLock<Vec<String>> = OnceLock::new();
        let out = std::process::Command::new("tasklist").args(["/NH", "/FO", "CSV"]).output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        let engines: Vec<(&str, &str)> = text
            .lines()
            .filter_map(|l| l.trim_start_matches('"').split_once("\",\""))
            .filter(|(n, _)| n.starts_with("llama-server") || n.starts_with("strata"))
            .map(|(n, rest)| (n, rest.split('"').next().unwrap_or("")))
            .collect();
        let before = BEFORE.get_or_init(|| engines.iter().map(|(_, pid)| pid.to_string()).collect());
        engines.iter().filter(|(n, pid)| n.starts_with(name) && !before.iter().any(|b| b == pid)).count()
    }

    fn pgrep(args: [&str; 2]) -> usize {
        let out = std::process::Command::new("/usr/bin/pgrep").args(args).output().unwrap();
        String::from_utf8_lossy(&out.stdout).lines().count()
    }

    pub(crate) fn llama_servers() -> usize {
        if cfg!(windows) {
            started_here("llama-server")
        } else {
            pgrep(["-x", "llama-server"])
        }
    }

    /// Los motores de un solo modelo que siguen vivos: Splash en Mac, Strata en Windows.
    pub(crate) fn own_engines() -> usize {
        if cfg!(windows) {
            started_here("strata")
        } else {
            pgrep(["-f", "motores/splash/"])
        }
    }

    /// Descarga con el código de Pilas los motores que falten en `PILAS_MOTORES_DIR` (o `~/.pilas/motores`).
    /// `cargo test --lib -- --ignored motores_descargados --nocapture`
    #[test]
    #[ignore = "baja los motores de GitHub"]
    fn motores_descargados() {
        let tmp = std::env::temp_dir().join(format!("pilas-motores-{}", std::process::id()));
        std::fs::create_dir_all(tmp.join("agent")).unwrap();
        let eng = prepare_with(&tmp.join("agent"), &tmp.join("registro"), &motores_dir().unwrap());
        let mut builds = engines_here(&eng.prepared().activos);
        if let Some(f) = local_strata::familia(Some("nemochonk")) {
            builds.extend(eng.piezas(f));
        }
        let t0 = Instant::now();
        download_engines(&eng, &builds).unwrap();
        eng.refresh();
        eprintln!("en {:.1} s", t0.elapsed().as_secs_f64());
        assert!(first_bad(&motores_dir().unwrap(), &builds).is_none());
        assert!(matches!(eng.overview().status, EngineStatus::Listo { .. }), "{:?}", eng.overview().status);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn motor_de_esta_plataforma() {
        let exe = if cfg!(windows) { "llama-server.exe" } else { "llama-server" };
        assert_eq!(ENGINE_EXE, exe);
        let cat = Catalogo::sin_estado();
        let llama = cat.recomendado("llama");
        if cfg!(windows) {
            assert!(llama.zip_url.contains("/lemonade-sdk/") && llama.zip_url.ends_with(".zip"));
        } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            assert!(llama.zip_url.starts_with("https://github.com/ggml-org/llama.cpp/releases/download/") && llama.zip_url.ends_with("-bin-macos-arm64.tar.gz"));
            assert_eq!((motores::org(&llama.zip_url), motores::org(&cat.recomendado("splash").zip_url)), ("ggml-org", "incoai"));
        } else {
            assert!(llama.zip_url.is_empty() && !motores::hay_motor(), "sin motor para este equipo");
            return;
        }
        assert!(motores::hay_motor());
        // Sin el ejecutable, falta; con otro, «distinto» (nunca usa uno que no sea el esperado).
        let dir = std::env::temp_dir().join(format!("pilas-motor-plat-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(matches!(engine_status(&dir, &llama), EngineStatus::Falta { .. }));
        std::fs::create_dir_all(dir.join(&llama.dir)).unwrap();
        std::fs::write(dir.join(&llama.dir).join(ENGINE_EXE), b"otro").unwrap();
        assert!(matches!(engine_status(&dir, &llama), EngineStatus::Distinto { .. }));
        assert!(!instalado(&dir, &llama));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn curl(args: &[&str]) -> String {
        let out = std::process::Command::new("curl").args(["-s", "--max-time", "120"]).args(args).output().unwrap();
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// Con el motor real y un modelo chico (LFM3 1.7B, u otro con `PILAS_PRUEBA_GGUF`): registro →
    /// presets y models.json; el router arranca, carga el modelo al primer pedido, exige la llave y al
    /// pararlo no queda ningún llama-server (el del modelo es hijo del router y muere con su Job o su grupo).
    /// El motor sale de `PILAS_MOTORES_DIR` (o `~/.pilas/motores`); con `PILAS_PRUEBA_DESCARGAR=1`, si
    /// falta, lo baja el código de Pilas (huellas y todo).
    /// `cargo test --lib -- --ignored motor_local_real --nocapture`
    #[test]
    #[ignore]
    fn motor_local_real() {
        let home = dirs::home_dir().unwrap();
        let custom = std::env::var_os("PILAS_PRUEBA_GGUF").map(PathBuf::from);
        let lfm = custom.is_none();
        let gguf = custom.unwrap_or_else(|| home.join(".lmstudio/models/Mungert/LFM3-1.7B-GGUF/LFM3-1.7B-q4_k_m.gguf"));
        assert!(gguf.is_file(), "falta {}", gguf.display());
        assert_eq!(llama_servers(), 0, "cierra los llama-server que estén corriendo antes de la prueba");
        let tmp = std::env::temp_dir().join(format!("pilas-motor-{}", std::process::id()));
        let (agent, registry) = (tmp.join("agent"), tmp.join("registro"));
        std::fs::create_dir_all(&agent).unwrap();
        std::fs::create_dir_all(&registry).unwrap();
        std::fs::write(agent.join("settings.json"), r#"{"enabledModels":["zai/glm-5.4"]}"#).unwrap();
        let id = if lfm { "lfm3-1.7b" } else { "prueba" };
        let reg = json!({ "modelos": [{ "id": id, "nombre": "Modelo de prueba", "archivo": gguf.to_string_lossy(), "contexto": 8192, "ajustes": { "temp": 0 } },
                                      { "id": "falta", "nombre": "Falta", "archivo": "C:/no/existe.gguf", "contexto": 4096 }] });
        std::fs::write(registry.join("modelos.json"), reg.to_string()).unwrap();
        let engines = motores_dir().unwrap();

        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let eng = prepare_with(&agent, &registry, &engines);
            if !matches!(eng.overview().status, EngineStatus::Listo { .. }) && std::env::var_os("PILAS_PRUEBA_DESCARGAR").is_some() {
                let t0 = Instant::now();
                let needed = eng.prepared().needed.clone();
                download_engines(&eng, &needed).unwrap();
                eng.refresh();
                eprintln!("motor descargado y verificado por Pilas en {:.1} s: {}", t0.elapsed().as_secs_f64(), eng.activo("llama").name);
            }
            let o = eng.overview();
            assert!(matches!(o.status, EngineStatus::Listo { .. }), "{:?}", o.status);
            assert_eq!(o.models, [id]);
            assert_eq!(o.skipped.len(), 1, "el que no existe se salta y se dice por qué");
            let models: Value = serde_json::from_str(&std::fs::read_to_string(agent.join("models.json")).unwrap()).unwrap();
            let expected = match thinking_from_template(read_gguf(&gguf).unwrap().chat_template.as_deref().unwrap_or("")) {
                Thinking::Qwen => json!("qwen-chat-template"),
                Thinking::None => Value::Null,
                _ => json!("chat-template"),
            };
            assert_eq!(models["providers"]["local"]["models"][0]["compat"]["thinkingFormat"], expected, "deducido de su plantilla");
            if lfm {
                assert_eq!(expected, "qwen-chat-template");
            }
            let settings = std::fs::read_to_string(agent.join("settings.json")).unwrap();
            assert!(settings.contains(&format!("local/{id}")), "dado de alta = a la vista: {settings}");

            assert!(eng.ensure());
            let url = eng.url();
            let key = format!("Authorization: Bearer {}", eng.key);
            let t0 = Instant::now();
            while !curl(&[&format!("{url}/health")]).contains("ok") {
                assert!(t0.elapsed() < Duration::from_secs(30), "el router no contestó");
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            assert!(curl(&[&format!("{url}/v1/models")]).contains("error"), "sin llave no responde");
            let body = json!({ "model": id, "messages": [{ "role": "user", "content": "Responde solo: hola" }], "max_tokens": 30, "chat_template_kwargs": { "enable_thinking": false } }).to_string();
            let t1 = Instant::now();
            let reply = curl(&["-H", &key, "-H", "Content-Type: application/json", "-d", &body, &format!("{url}/v1/chat/completions")]);
            assert!(reply.contains("\"choices\""), "{reply}");
            let v: Value = serde_json::from_str(&reply).unwrap_or_default();
            eprintln!(
                "respuesta en {:.1} s (con la carga): {:?} · escribe {:?} t/s · lee {:?} t/s",
                t1.elapsed().as_secs_f64(),
                v.pointer("/choices/0/message/content").and_then(Value::as_str).unwrap_or(""),
                v.pointer("/timings/predicted_per_second").and_then(Value::as_f64),
                v.pointer("/timings/prompt_per_second").and_then(Value::as_f64)
            );
            assert_eq!(llama_servers(), 2, "router + el proceso del modelo");

            // «Ahora»: el modelo cargado y su memoria de GPU; luego «Liberar memoria».
            let live = eng.live();
            assert!(live.models.iter().any(|m| m.id == id && m.status == "loaded"), "{live:?}");
            // La memoria por proceso todavía solo se lee en Windows (gpumem.rs; en Mac, B3).
            if cfg!(windows) {
                assert!(live.used_mb.is_some_and(|mb| mb > 500), "{live:?}");
                assert!(live.total_mb.is_some_and(|mb| mb > 1024), "{live:?}");
            } else {
                eprintln!("memoria (B3, gpumem.rs): usada {:?} MB de {:?} MB", live.used_mb, live.total_mb);
            }
            let views = eng.views();
            assert_eq!(views.len(), 2);
            assert!(views[1].problema.as_deref().is_some_and(|p| p.contains("no encuentro")), "{:?}", views[1].problema);
            if lfm {
                assert_eq!(views[0].cuantizacion.as_deref(), Some("Q4_K_M"));
                assert_eq!(views[0].publicador.as_deref(), Some("Mungert"));
            } else {
                assert!(views[0].cuantizacion.is_some(), "{:?}", views[0].cuantizacion);
                assert_eq!(views[0].publicador, origin_of(&gguf).map(|o| o.0));
            }
            if cfg!(windows) {
                assert!(views[0].memoria_mb.is_some(), "aprendió cuánto ocupa cargado");
            }
            // Lo que dijo llama.cpp al cargarlo (backend y flash attention).
            let log = std::fs::read_to_string(agent.join("motor-local.log")).unwrap_or_default();
            eprintln!("motor-local.log: {} líneas", log.lines().count());
            for l in log.lines().filter(|l| ["metal", "mtl0", "rocm", "flash", "offloaded", "error"].iter().any(|w| l.to_lowercase().contains(w))).take(16) {
                eprintln!("  log: {}", l.chars().take(160).collect::<String>());
            }
            assert_eq!(eng.unload_all().unwrap(), [id]);
            let t0 = Instant::now();
            while llama_servers() > 1 {
                assert!(t0.elapsed() < Duration::from_secs(20), "el modelo no se descargó");
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            assert!(eng.running(), "el router sigue");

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

    /// Libre = total − lo que usan los demás − el margen (2 GB en Windows; 4 GB en Mac, memoria unificada).
    #[test]
    fn memoria_libre_para_un_modelo() {
        let margen = if cfg!(target_os = "macos") { 4096 } else { 2048 };
        assert_eq!(GPU_MARGIN_MB, margen);
        // Lo que tiene cargado el router no cuenta: lo descarga antes de cargar otro.
        assert_eq!(free_mb(38_338, 21_000, 20_000), 38_338 - 1_000 - margen);
        assert_eq!(free_mb(38_338, 1_000, 0), 38_338 - 1_000 - margen);
        assert_eq!(free_mb(4_000, 3_000, 0), 0);
        assert_eq!(free_mb(38_338, 500, 900), 38_338 - margen, "lo del router medido de más no suma");
    }
}
