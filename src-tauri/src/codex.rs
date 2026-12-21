//! Codex CLI (`codex`) como quien hace la tarea (docs/PLAN-MACOS.md C5 camino b). Lo lanza el trabajador
//! `engine/workers/codex-rpc.ts` (habla el mismo RPC que Pi); aquí solo lo que Rust necesita saber:
//!
//! - `codex_bin`: dónde está el CLI (Windows: `codex.exe` / `codex.cmd` de npm; Unix: `codex`, también en
//!   Homebrew y `~/.local/bin`, que una app abierta desde Finder no tiene en el PATH).
//! - `codex_status` (comando): instalado, versión y si tiene sesión (`codex login status`), para el
//!   asistente de primera vez y Equipo › Modelos. Nunca lee las credenciales de `~/.codex`.
//! - `models`: los modelos que ofrece su catálogo (`codex debug models`, los de `visibility: list`; no acepta `--ignore-user-config`),
//!   más «predeterminado» (el que Codex elija).

use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

/// El modelo que no pasa `-m`: Codex usa el suyo.
pub const DEFAULT_MODEL: &str = "predeterminado";

/// El CLI de Codex: `PILAS_CODEX_BIN` (pruebas; `ninguno` = como si no estuviera) o `codex` en el PATH y en las carpetas donde lo dejan
/// los instaladores.
pub fn codex_bin() -> Option<PathBuf> {
    if let Some(p) = crate::pi::bin_override(std::env::var_os("PILAS_CODEX_BIN")) {
        return p;
    }
    let names: &[&str] = if cfg!(windows) { &["codex.exe", "codex.cmd"] } else { &["codex"] };
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if cfg!(windows) {
        // npm i -g @openai/codex deja `codex.cmd` en %APPDATA%\npm.
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs.push(PathBuf::from(appdata).join("npm"));
        }
    } else {
        if let Some(home) = dirs::home_dir() {
            dirs.push(home.join(".local").join("bin"));
            dirs.push(home.join(".npm-global").join("bin"));
        }
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    dirs.iter().flat_map(|d| names.iter().map(move |n| d.join(n))).find(|p| p.is_file())
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodexStatus {
    pub installed: bool,
    pub path: Option<String>,
    /// `0.147.0`
    pub version: Option<String>,
    pub logged_in: bool,
    /// `chatgpt` (tu plan) o `api-key` (cobro por uso).
    pub login: Option<String>,
    /// Lo que salió mal al preguntarle (en español), si algo.
    pub error: Option<String>,
}

/// Corre el CLI con `args` (sin ventana, con límite de tiempo). `(código, stdout, stderr)`. También lo
/// usa claude.rs.
pub(crate) fn run(bin: &PathBuf, args: &[&str], timeout: Duration) -> Result<(Option<i32>, String, String), String> {
    let mut cmd = Command::new(bin);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::platform::prepare_std(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("no pude lanzar {}: {e}", bin.display()))?;
    crate::platform::tie_std(&child);
    // Se lee mientras corre: con una salida grande (el catálogo de modelos) la tubería se llenaría.
    let reader = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut text = String::new();
            if let Some(mut p) = pipe {
                let _ = p.read_to_string(&mut text);
            }
            text
        })
    };
    let out = reader(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let err = reader(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            return Ok((status.code(), out.join().unwrap_or_default(), err.join().unwrap_or_default()));
        }
        if start.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("`{} {}` no respondió en {} s", bin.file_stem().unwrap_or_default().to_string_lossy(), args.join(" "), timeout.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// `codex-cli 0.147.0` → `0.147.0`.
pub fn parse_version(text: &str) -> Option<String> {
    text.split_whitespace()
        .find(|w| {
            let parts: Vec<&str> = w.split('.').collect();
            parts.len() >= 2 && parts.iter().take(3).all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        })
        .map(String::from)
}

/// Lo que dice `codex login status`: `Logged in using ChatGPT`, `Logged in using an API key…`, `Not logged in`.
pub fn parse_login(code: Option<i32>, text: &str) -> (bool, Option<String>) {
    let t = text.to_lowercase();
    if t.contains("not logged in") || code != Some(0) || !t.contains("logged in") {
        return (false, None);
    }
    let kind = if t.contains("chatgpt") {
        Some("chatgpt".to_string())
    } else if t.contains("api key") || t.contains("api-key") {
        Some("api-key".to_string())
    } else {
        None
    };
    (true, kind)
}

/// Instalado, versión y sesión (bloquea ~1 s: corre el CLI dos veces).
pub fn status() -> CodexStatus {
    let Some(bin) = codex_bin() else {
        return CodexStatus::default();
    };
    let mut s = CodexStatus { installed: true, path: Some(bin.to_string_lossy().into_owned()), ..Default::default() };
    match run(&bin, &["--version"], Duration::from_secs(15)) {
        Ok((_, out, err)) => s.version = parse_version(&format!("{out}\n{err}")),
        Err(e) => s.error = Some(e),
    }
    match run(&bin, &["login", "status"], Duration::from_secs(15)) {
        Ok((code, out, err)) => (s.logged_in, s.login) = parse_login(code, &format!("{out}\n{err}")),
        Err(e) => s.error = s.error.or(Some(e)),
    }
    s
}

/// ¿Está Codex instalado, en qué versión y con sesión? (asistente de primera vez, Equipo › Modelos)
#[tauri::command]
pub async fn codex_status() -> Result<CodexStatus, String> {
    tauri::async_runtime::spawn_blocking(status).await.map_err(|e| e.to_string())
}

/// `272000` → `272K`.
fn context_label(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{}M", n / 1_000_000)
    } else if n >= 1000 {
        format!("{}K", n / 1000)
    } else {
        n.to_string()
    }
}

/// Los modelos a la vista del catálogo de `codex debug models`: `(id, contexto)`.
pub fn parse_models(json: &str) -> Vec<(String, String)> {
    let Ok(v) = serde_json::from_str::<Value>(json) else { return vec![] };
    v.get("models")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter(|m| m.get("visibility").and_then(Value::as_str) == Some("list"))
                .filter_map(|m| {
                    let slug = m.get("slug").and_then(Value::as_str)?.trim();
                    let ok = !slug.is_empty() && slug.chars().all(|c| c.is_ascii_alphanumeric() || "-._".contains(c));
                    ok.then(|| (slug.to_string(), m.get("context_window").and_then(Value::as_u64).map(context_label).unwrap_or_default()))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Razonamiento por modelo del catálogo de Codex: `supported_reasoning_levels` (texto u objetos con
/// `effort`) y `default_reasoning_level` (docs/UX-RAZONAMIENTO.md). Lo que no se entiende, se omite.
pub fn parse_reasoning(json: &str) -> std::collections::BTreeMap<String, (Vec<String>, Option<String>)> {
    let mut out = std::collections::BTreeMap::new();
    let Ok(v) = serde_json::from_str::<Value>(json) else { return out };
    let word = |s: &str| (!s.is_empty() && s.len() <= 12 && s.chars().all(|c| c.is_ascii_lowercase())).then(|| s.to_string());
    for m in v.get("models").and_then(Value::as_array).into_iter().flatten() {
        let Some(slug) = m.get("slug").and_then(Value::as_str) else { continue };
        let levels: Vec<String> = m
            .get("supported_reasoning_levels")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|l| l.as_str().or_else(|| l.get("effort").and_then(Value::as_str)).and_then(word))
            .collect();
        if levels.is_empty() {
            continue;
        }
        let default = m.get("default_reasoning_level").and_then(Value::as_str).and_then(word).filter(|d| levels.contains(d));
        out.insert(slug.to_string(), (levels, default));
    }
    out
}

static REASONING: Mutex<Option<std::collections::BTreeMap<String, (Vec<String>, Option<String>)>>> = Mutex::new(None);

/// Niveles de razonamiento de un modelo de Codex (`predeterminado`: los que admiten todos).
pub fn reasoning_of(model: &str) -> Option<(Vec<String>, Option<String>)> {
    let _ = models(); // llena el catálogo la primera vez
    let all = REASONING.lock().unwrap_or_else(|p| p.into_inner()).clone().unwrap_or_default();
    if model != DEFAULT_MODEL {
        return all.get(model).cloned();
    }
    let mut common: Option<Vec<String>> = None;
    for (levels, _) in all.values() {
        common = Some(match common {
            None => levels.clone(),
            Some(c) => c.into_iter().filter(|l| levels.contains(l)).collect(),
        });
    }
    common.filter(|c| !c.is_empty()).map(|c| (c, None))
}

static MODELS: Mutex<Option<Vec<(String, String)>>> = Mutex::new(None);

/// «predeterminado» y los del catálogo de Codex (se piden una vez por sesión de Pilas).
pub fn models() -> Vec<(String, String)> {
    let mut cache = MODELS.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(m) = cache.as_ref() {
        return m.clone();
    }
    let mut list = vec![(DEFAULT_MODEL.to_string(), String::new())];
    if let Some(bin) = codex_bin() {
        if let Ok((Some(0), out, _)) = run(&bin, &["debug", "models"], Duration::from_secs(15)) {
            list.extend(parse_models(&out).into_iter().filter(|(id, _)| id != DEFAULT_MODEL));
            *REASONING.lock().unwrap_or_else(|p| p.into_inner()) = Some(parse_reasoning(&out));
        }
    }
    *cache = Some(list.clone());
    list
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_y_sesion() {
        assert_eq!(parse_version("codex-cli 0.147.0\n").as_deref(), Some("0.147.0"));
        assert_eq!(parse_version("codex 1.2").as_deref(), Some("1.2"));
        assert_eq!(parse_version("sin versión"), None);
        assert_eq!(parse_login(Some(0), "Logged in using ChatGPT\n"), (true, Some("chatgpt".into())));
        assert_eq!(parse_login(Some(0), "Logged in using an API key - sk-***"), (true, Some("api-key".into())));
        assert_eq!(parse_login(Some(1), "Not logged in\n"), (false, None));
        assert_eq!(parse_login(Some(0), "Not logged in"), (false, None));
        assert_eq!(parse_login(None, "Logged in using ChatGPT"), (false, None));
    }

    #[test]
    fn catalogo_de_modelos() {
        let json = r#"{"models":[
            {"slug":"gpt-reserve","visibility":"hide","context_window":100000},
            {"slug":"gpt-5.6-luna","visibility":"list","context_window":272000},
            {"slug":"otro; rm -rf /","visibility":"list"},
            {"slug":"gpt-grande","visibility":"list","context_window":1000000}
        ]}"#;
        assert_eq!(parse_models(json), vec![("gpt-5.6-luna".to_string(), "272K".to_string()), ("gpt-grande".to_string(), "1M".to_string())]);
        assert!(parse_models("no es json").is_empty());
    }

    #[test]
    fn razonamiento_del_catalogo() {
        let json = r#"{"models":[
            {"slug":"gpt-a","supported_reasoning_levels":[{"effort":"low","description":"x"},{"effort":"medium"},{"effort":"high"}],"default_reasoning_level":"medium"},
            {"slug":"gpt-b","supported_reasoning_levels":["low","high","ultra","Raro; rm"],"default_reasoning_level":"xhigh"},
            {"slug":"gpt-c"}
        ]}"#;
        let r = parse_reasoning(json);
        assert_eq!(r["gpt-a"], (vec!["low".to_string(), "medium".into(), "high".into()], Some("medium".to_string())));
        // Un predeterminado que no está en la lista no cuenta; lo raro se omite.
        assert_eq!(r["gpt-b"], (vec!["low".to_string(), "high".into(), "ultra".into()], None));
        assert!(!r.contains_key("gpt-c"));
        assert!(parse_reasoning("no es json").is_empty());
    }

    /// Con el Codex instalado en esta máquina: `cargo test --lib codex_real -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn codex_real() {
        let s = status();
        println!("{s:?}");
        println!("{:?}", models());
        assert!(s.installed && s.version.is_some(), "{s:?}");
    }
}
