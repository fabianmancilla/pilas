//! Claude Code al día (Equipo › Modelos): avisar que hay versión nueva, actualizar con un botón y que
//! cada modelo se muestre con la versión que de verdad da el CLI instalado.
//!
//! Decisión de Fabian: «Pilas avisa que hay versión nueva con un botón «Actualizar Claude Code»; tú
//! decides cuándo». Nunca se actualiza solo.
//!
//! - **La última versión**: `https://downloads.claude.ai/claude-code-releases/<canal>` (texto plano,
//!   `2.1.347`): es lo que consulta el propio `claude update` del instalador nativo (en su binario:
//!   `Be="https://downloads.claude.ai/claude-code-releases"` y `ar(e="latest")` → `${Be}/${e}`). El canal es
//!   `autoUpdatesChannel` de `~/.claude/settings.json` (`latest` o `stable`; `latest` si no dice). Si esa
//!   no responde, el registro de npm (`/@anthropic-ai/claude-code/<canal>`: npm tiene las mismas etiquetas).
//!   Se pregunta a lo más una vez al día (`<agente>/claude-update.json`); sin red, silencio.
//! - **Actualizar**: `claude update` (el binario que encuentra `claude_bin`, sin shell), con límite de
//!   tiempo y matando su árbol si se cuelga.
//! - **A qué modelo apunta cada alias, sin gastar**: `claude -p --input-format stream-json …` recibe un
//!   `control_request` `initialize` y contesta, sin mandar ningún mensaje al modelo, la lista `models`
//!   con `value` (el alias) y `resolvedModel` (`fable` → `claude-fable-5-2` en 2.1.346; `claude-fable-5-1`
//!   en 2.1.319), y `claude_code_version`. Se lee y se cierra. Se anota por versión del CLI
//!   (worker.rs `write_resolved`): al cambiar la versión instalada, lo anotado deja de valer.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use serde::Serialize;
use serde_json::Value;

use crate::worker::{read_resolved, write_resolved, CLAUDE_MODELS};

pub const RELEASES_URL: &str = "https://downloads.claude.ai/claude-code-releases";
pub const NPM_URL: &str = "https://registry.npmjs.org/@anthropic-ai/claude-code";
/// Dónde se recuerda la última versión publicada y cuándo se preguntó.
pub const STATE_FILE: &str = "claude-update.json";
const DAY_MS: i64 = 86_400_000;
/// `claude update` baja ~300 MB: con una red lenta tarda.
const UPDATE_TIMEOUT: Duration = Duration::from_secs(600);
/// El `initialize` contesta en ~0.2 s; un CLI viejo que no lo entiende se queda esperando un mensaje.
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);

// ── Versiones ────────────────────────────────────────────────────────────────────────────────────────

/// `2.1.319` → `[2, 1, 319]` (también `v2.1.319`, `2.1.319 (Claude Code)`, `2.1.320-beta.1` sin la etiqueta).
pub fn parse_semver(text: &str) -> Option<Vec<u64>> {
    let w = text.split_whitespace().next()?.trim_start_matches('v');
    let core = w.split(['-', '+']).next()?;
    let parts: Vec<u64> = core.split('.').map(|p| p.parse::<u64>().ok()).collect::<Option<_>>()?;
    (parts.len() >= 2).then_some(parts)
}

/// ¿`latest` es más nueva que `installed`? Número por número (2.1.319 < 2.1.346 < 2.2.0), no como texto.
pub fn is_newer(latest: &str, installed: &str) -> bool {
    let (Some(mut a), Some(mut b)) = (parse_semver(latest), parse_semver(installed)) else { return false };
    let n = a.len().max(b.len());
    a.resize(n, 0);
    b.resize(n, 0);
    a > b
}

/// El canal de actualizaciones de Claude Code (`autoUpdatesChannel` en `~/.claude/settings.json`):
/// `stable` o `latest` (lo de fábrica). Solo se lee esa clave; nunca credenciales.
pub fn channel_from_settings(text: Option<&str>) -> &'static str {
    let v: Option<Value> = text.and_then(|t| serde_json::from_str(t).ok());
    match v.as_ref().and_then(|v| v.get("autoUpdatesChannel")).and_then(Value::as_str) {
        Some("stable") => "stable",
        _ => "latest",
    }
}

fn channel() -> &'static str {
    let text = dirs::home_dir().and_then(|h| std::fs::read_to_string(h.join(".claude").join("settings.json")).ok());
    channel_from_settings(text.as_deref())
}

/// La versión del cuerpo de `downloads.claude.ai/…/<canal>` (texto) o del registro de npm (JSON).
pub fn parse_latest(body: &str) -> Option<String> {
    let t = body.trim();
    let v = if t.starts_with('{') { serde_json::from_str::<Value>(t).ok()?.get("version")?.as_str()?.to_string() } else { t.to_string() };
    (parse_semver(&v).is_some() && !v.contains(char::is_whitespace)).then_some(v)
}

/// Pregunta la última versión publicada (curl del sistema, 10 s por fuente). `None` sin red.
fn fetch_latest(channel: &str) -> Option<String> {
    let curl = PathBuf::from(crate::platform::CURL);
    [format!("{RELEASES_URL}/{channel}"), format!("{NPM_URL}/{channel}")].iter().find_map(|url| {
        match crate::codex::run(&curl, &["-fsSL", "--max-time", "10", url], Duration::from_secs(15)) {
            Ok((Some(0), out, _)) => parse_latest(&out),
            _ => None,
        }
    })
}

#[derive(Clone, Debug, Default, PartialEq, serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Checked {
    checked_at: i64,
    channel: String,
    latest: Option<String>,
}

/// La última versión del canal, preguntando a `fetch` a lo más una vez al día (y otra vez si cambió el
/// canal). Si `fetch` falla (sin red), se queda lo que se sabía y no se vuelve a preguntar hasta mañana.
pub fn latest_cached(state: &Path, channel: &str, now: i64, fetch: impl FnOnce(&str) -> Option<String>) -> Option<String> {
    let old: Option<Checked> = std::fs::read_to_string(state).ok().and_then(|t| serde_json::from_str(&t).ok());
    if let Some(o) = old.as_ref().filter(|o| o.channel == channel && now >= o.checked_at && now - o.checked_at < DAY_MS) {
        return o.latest.clone();
    }
    let latest = fetch(channel).or_else(|| old.filter(|o| o.channel == channel).and_then(|o| o.latest));
    let new = Checked { checked_at: now, channel: channel.to_string(), latest: latest.clone() };
    if let Ok(text) = serde_json::to_string_pretty(&new) {
        if let Some(dir) = state.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(state, text);
    }
    latest
}

// ── Versión instalada ────────────────────────────────────────────────────────────────────────────────

/// Lo que identifica al binario instalado: si cambia (se actualizó), hay que volver a preguntar la versión.
fn bin_key(bin: &Path) -> Option<(PathBuf, PathBuf, Option<SystemTime>, u64)> {
    let real = std::fs::canonicalize(bin).ok()?;
    let meta = std::fs::metadata(&real).ok()?;
    Some((bin.to_path_buf(), real, meta.modified().ok(), meta.len()))
}

type VersionMemo = Option<((PathBuf, PathBuf, Option<SystemTime>, u64), Option<String>)>;
static VERSION: Mutex<VersionMemo> = Mutex::new(None);

/// `claude --version` (`2.1.319`), recordada mientras el binario sea el mismo (ruta real, fecha y tamaño):
/// el catálogo de modelos la pide cada vez sin volver a lanzar el CLI.
pub fn installed_version(bin: &Path) -> Option<String> {
    let key = bin_key(bin);
    if let (Some(k), Some((mk, v))) = (key.as_ref(), VERSION.lock().unwrap_or_else(|p| p.into_inner()).as_ref()) {
        if k == mk {
            return v.clone();
        }
    }
    let v = crate::codex::run(&bin.to_path_buf(), &["--version"], Duration::from_secs(15))
        .ok()
        .and_then(|(_, out, err)| crate::codex::parse_version(&format!("{out}\n{err}")));
    if let Some(k) = key {
        *VERSION.lock().unwrap_or_else(|p| p.into_inner()) = Some((k, v.clone()));
    }
    v
}

// ── Procesos con límite de tiempo ────────────────────────────────────────────────────────────────────

/// Corre `bin args` sin ventana ni shell; si pasa `timeout`, mata su árbol (grupo en Unix, Job Object en
/// Windows). `(código, stdout, stderr)`.
pub async fn run_with_timeout(bin: &Path, args: &[&str], timeout: Duration) -> Result<(Option<i32>, String, String), String> {
    let mut cmd = tokio::process::Command::new(bin);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    crate::platform::prepare(&mut cmd);
    let child = cmd.spawn().map_err(|e| format!("no pude lanzar {}: {e}", bin.display()))?;
    // Al soltarlo (terminó o se pasó del tiempo) mata lo que haya quedado de su árbol.
    let _tree = crate::platform::Tree::new(&child)?;
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(out)) => Ok((out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned(), String::from_utf8_lossy(&out.stderr).into_owned())),
        Ok(Err(e)) => Err(format!("{}: {e}", bin.display())),
        Err(_) => Err(format!("no terminó en {} s y se detuvo", timeout.as_secs())),
    }
}

// ── A qué modelo apunta cada alias (sin gastar) ──────────────────────────────────────────────────────

/// De la respuesta a `initialize` (`response.response`): versión del CLI y alias → modelo de los alias de
/// Pilas. `None` si no trae la lista (un CLI de antes).
pub fn parse_initialize(resp: &Value) -> Option<(Option<String>, BTreeMap<String, String>)> {
    let version = resp.get("claude_code_version").and_then(Value::as_str).map(String::from);
    let models: BTreeMap<String, String> = resp
        .get("models")?
        .as_array()?
        .iter()
        .filter_map(|m| {
            let alias = m.get("value")?.as_str()?;
            let id = m.get("resolvedModel")?.as_str()?;
            (CLAUDE_MODELS.iter().any(|(a, _)| *a == alias) && id.starts_with("claude-")).then(|| (alias.to_string(), id.to_string()))
        })
        .collect();
    (!models.is_empty()).then_some((version, models))
}

/// Lanza `claude -p` en modo stream-json, le manda solo `initialize` (ningún mensaje al modelo: no gasta),
/// lee la respuesta y lo cierra. Sin la configuración del usuario (`--setting-sources ""`, sin MCP) y sin
/// actualizarse solo.
pub async fn resolve_aliases(bin: &Path, timeout: Duration) -> Option<(Option<String>, BTreeMap<String, String>)> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    const ID: &str = "pilas-modelos";
    let mut cmd = tokio::process::Command::new(bin);
    cmd.args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--setting-sources", "", "--strict-mcp-config"])
        .current_dir(std::env::temp_dir())
        .env("DISABLE_AUTOUPDATER", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    crate::platform::prepare(&mut cmd);
    let mut child = cmd.spawn().ok()?;
    let _tree = crate::platform::Tree::new(&child).ok()?;
    let mut stdin = child.stdin.take()?;
    let line = serde_json::json!({"type": "control_request", "request_id": ID, "request": {"subtype": "initialize"}});
    stdin.write_all(format!("{line}\n").as_bytes()).await.ok()?;
    let stdout = child.stdout.take()?;
    let read = async {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(l.trim()) else { continue };
            let r = &v["response"];
            if v["type"] == "control_response" && r["request_id"] == ID {
                return if r["subtype"] == "success" { parse_initialize(&r["response"]) } else { None };
            }
        }
        None
    };
    let got = tokio::time::timeout(timeout, read).await.ok().flatten();
    // Sin stdin, el CLI termina solo; si no, `_tree` lo mata al salir de aquí.
    drop(stdin);
    let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
    got
}

/// Si lo anotado no es de la versión instalada (o le falta un alias), pregunta al CLI y lo anota.
/// `true` si cambió lo anotado.
pub async fn ensure_resolved(agent_dir: &Path, bin: &Path, installed: Option<&str>) -> bool {
    let Some(installed) = installed else { return false };
    if let Some((cli, models)) = read_resolved(agent_dir) {
        if cli == installed && CLAUDE_MODELS.iter().all(|(a, _)| models.contains_key(*a)) {
            return false;
        }
    }
    let Some((version, models)) = resolve_aliases(bin, PROBE_TIMEOUT).await else { return false };
    let cli = version.unwrap_or_else(|| installed.to_string());
    write_resolved(agent_dir, &cli, &models).is_ok()
}

// ── Comandos ─────────────────────────────────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeUpdateInfo {
    /// `false`: no hay Claude Code (no se avisa nada).
    pub installed: bool,
    /// La versión instalada (`claude --version`).
    pub version: Option<String>,
    /// La última publicada en su canal (`None`: no se sabe, p. ej. sin red).
    pub latest: Option<String>,
    /// Hay una más nueva que la instalada: se avisa con el botón.
    pub available: bool,
    /// Nombre con versión de cada modelo según el CLI instalado (worker.rs `claude_names`).
    pub claude_names: BTreeMap<String, String>,
}

pub fn info(agent_dir: &Path, version: Option<String>, latest: Option<String>, installed: bool) -> ClaudeUpdateInfo {
    let available = matches!((&latest, &version), (Some(l), Some(v)) if is_newer(l, v));
    let claude_names = crate::worker::claude_names(agent_dir, version.as_deref()).into_iter().collect();
    ClaudeUpdateInfo { installed, version, latest, available, claude_names }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// ¿Hay versión nueva de Claude Code? Además, si el CLI instalado cambió, vuelve a anotar a qué modelo
/// apunta cada alias. Nunca falla por la red: sin respuesta, `latest` queda como se sabía.
#[tauri::command]
pub async fn claude_update_check() -> Result<ClaudeUpdateInfo, String> {
    let agent = crate::pi::agent_dir()?;
    let Some(bin) = crate::pi::claude_bin() else { return Ok(ClaudeUpdateInfo::default()) };
    let (b, a) = (bin.clone(), agent.clone());
    let (version, latest) = tauri::async_runtime::spawn_blocking(move || {
        let v = installed_version(&b);
        let l = latest_cached(&a.join(STATE_FILE), channel(), now_ms(), fetch_latest);
        (v, l)
    })
    .await
    .map_err(|e| e.to_string())?;
    ensure_resolved(&agent, &bin, version.as_deref()).await;
    Ok(info(&agent, version, latest, true))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeUpdateResult {
    /// Versión antes y después.
    pub before: Option<String>,
    pub after: Option<String>,
    /// Lo último que dijo `claude update`.
    pub output: String,
    pub info: ClaudeUpdateInfo,
}

/// Las últimas líneas con texto de la salida (para mostrarlas), sin pasar de ~600 caracteres.
pub fn tail(text: &str, lines: usize) -> String {
    let l: Vec<&str> = text.lines().map(str::trim_end).filter(|l| !l.trim().is_empty()).collect();
    let t = l[l.len().saturating_sub(lines)..].join("\n");
    crate::runs::clip(&t, 600)
}

/// Corre `claude update` y explica el resultado. `Err` con un texto legible si falla o se cuelga.
pub async fn run_update(bin: &Path, timeout: Duration) -> Result<String, String> {
    let hint = if cfg!(windows) { " Si hay tareas de Claude Code trabajando, espera a que terminen y vuelve a intentarlo." } else { "" };
    match run_with_timeout(bin, &["update"], timeout).await {
        Ok((Some(0), out, err)) => Ok(tail(&format!("{out}\n{err}"), 4)),
        Ok((code, out, err)) => {
            let said = tail(&format!("{out}\n{err}"), 6);
            let code = code.map(|c| format!(" (código {c})")).unwrap_or_default();
            Err(format!("No se pudo actualizar Claude Code{code}.{hint}{}", if said.is_empty() { String::new() } else { format!("\n{said}") }))
        }
        Err(e) => Err(format!("No se pudo actualizar Claude Code: `claude update` {e}.{hint}")),
    }
}

/// «Actualizar Claude Code»: corre `claude update` (solo cuando lo pides) y al terminar devuelve la
/// versión nueva y los nombres de los modelos con lo que da el CLI nuevo.
#[tauri::command]
pub async fn claude_update() -> Result<ClaudeUpdateResult, String> {
    let agent = crate::pi::agent_dir()?;
    let bin = crate::pi::claude_bin().ok_or("no encontré Claude Code (el comando `claude`)")?;
    let b = bin.clone();
    let before = tauri::async_runtime::spawn_blocking(move || installed_version(&b)).await.map_err(|e| e.to_string())?;
    let output = run_update(&bin, UPDATE_TIMEOUT).await?;
    // El binario cambió (otra ruta real o fecha): `installed_version` vuelve a preguntar.
    let b = bin.clone();
    let after = tauri::async_runtime::spawn_blocking(move || installed_version(&b)).await.map_err(|e| e.to_string())?;
    ensure_resolved(&agent, &bin, after.as_deref()).await;
    let a = agent.clone();
    let latest = tauri::async_runtime::spawn_blocking(move || latest_cached(&a.join(STATE_FILE), channel(), now_ms(), fetch_latest))
        .await
        .map_err(|e| e.to_string())?;
    Ok(ClaudeUpdateResult { before, after: after.clone(), output, info: info(&agent, after, latest, true) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pilas-cupd-{name}-{}-{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// Un CLI falso: un script de sh en Unix y un `.cmd` en Windows.
    fn fake_cli(dir: &Path, unix: &str, windows: &str) -> PathBuf {
        if cfg!(windows) {
            let p = dir.join("claude.cmd");
            std::fs::write(&p, format!("@echo off\r\n{}\r\n", windows.replace('\n', "\r\n"))).unwrap();
            p
        } else {
            let p = dir.join("claude");
            std::fs::write(&p, format!("#!/bin/sh\n{unix}\n")).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            p
        }
    }

    #[test]
    fn comparar_versiones() {
        assert!(is_newer("2.1.346", "2.1.319"));
        // Número por número, no como texto («2.1.40» < «2.1.319»).
        assert!(is_newer("2.1.319", "2.1.40"));
        assert!(!is_newer("2.1.40", "2.1.319"));
        assert!(!is_newer("2.1.319", "2.1.319"));
        assert!(!is_newer("2.1.300", "2.1.319"));
        assert!(is_newer("2.2.0", "2.1.999"));
        assert!(is_newer("3.0", "2.9.9"));
        assert!(!is_newer("2.1", "2.1.0"));
        assert!(is_newer("v2.1.320", "2.1.319 (Claude Code)"));
        assert!(!is_newer("2.1.320-beta.1", "2.1.320"));
        // Lo que no es versión nunca avisa.
        assert!(!is_newer("<html>", "2.1.319"));
        assert!(!is_newer("2.1.400", ""));
        assert_eq!(parse_semver("2.1.319 (Claude Code)"), Some(vec![2, 1, 319]));
        assert_eq!(parse_semver("dos"), None);
    }

    #[test]
    fn ultima_version_de_cada_fuente() {
        assert_eq!(parse_latest("2.1.347\n").as_deref(), Some("2.1.347"));
        assert_eq!(parse_latest(r#"{"name":"@anthropic-ai/claude-code","version":"2.1.347"}"#).as_deref(), Some("2.1.347"));
        assert_eq!(parse_latest("<html>Not Found</html>"), None);
        assert_eq!(parse_latest(""), None);
        assert_eq!(parse_latest("2.1.347 algo más"), None);
        assert_eq!(channel_from_settings(None), "latest");
        assert_eq!(channel_from_settings(Some(r#"{"autoUpdatesChannel":"stable"}"#)), "stable");
        assert_eq!(channel_from_settings(Some(r#"{"autoUpdatesChannel":"raro"}"#)), "latest");
        assert_eq!(channel_from_settings(Some("no es json")), "latest");
    }

    #[test]
    fn se_pregunta_a_lo_mas_una_vez_al_dia() {
        let d = tmp("cache");
        let state = d.join(STATE_FILE);
        let calls = std::cell::Cell::new(0);
        let fetch = |v: Option<&'static str>| {
            let calls = &calls;
            move |_: &str| {
                calls.set(calls.get() + 1);
                v.map(String::from)
            }
        };
        let t0 = 1_800_000_000_000;
        assert_eq!(latest_cached(&state, "latest", t0, fetch(Some("2.1.346"))).as_deref(), Some("2.1.346"));
        // El mismo día: de la caché, sin preguntar.
        assert_eq!(latest_cached(&state, "latest", t0 + DAY_MS - 1, fetch(Some("2.1.999"))).as_deref(), Some("2.1.346"));
        assert_eq!(calls.get(), 1);
        // Al día siguiente: vuelve a preguntar.
        assert_eq!(latest_cached(&state, "latest", t0 + DAY_MS, fetch(Some("2.1.347"))).as_deref(), Some("2.1.347"));
        assert_eq!(calls.get(), 2);
        // Sin red: silencio; se queda lo que se sabía y no insiste hasta mañana.
        let t1 = t0 + 2 * DAY_MS;
        assert_eq!(latest_cached(&state, "latest", t1, fetch(None)).as_deref(), Some("2.1.347"));
        assert_eq!(latest_cached(&state, "latest", t1 + 1000, fetch(Some("2.1.350"))).as_deref(), Some("2.1.347"));
        assert_eq!(calls.get(), 3);
        // Otro canal: se pregunta aunque sea el mismo día.
        assert_eq!(latest_cached(&state, "stable", t1 + 2000, fetch(Some("2.1.345"))).as_deref(), Some("2.1.345"));
        assert_eq!(calls.get(), 4);
        // Un reloj que va para atrás no deja la caché pegada.
        assert_eq!(latest_cached(&state, "stable", t0, fetch(Some("2.1.346"))).as_deref(), Some("2.1.346"));
        // Caché dañada: pregunta.
        std::fs::write(&state, "no es json").unwrap();
        assert_eq!(latest_cached(&state, "latest", t1, fetch(Some("2.1.348"))).as_deref(), Some("2.1.348"));
        // Sin red y sin nada sabido: no se sabe (nunca error).
        let _ = std::fs::remove_file(&state);
        assert_eq!(latest_cached(&state, "latest", t1, fetch(None)), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn aviso_solo_con_version_mas_nueva() {
        let d = tmp("aviso");
        let i = info(&d, Some("2.1.319".into()), Some("2.1.346".into()), true);
        assert!(i.available);
        assert_eq!(i.claude_names["fable"], "Fable 5.1");
        assert!(!info(&d, Some("2.1.346".into()), Some("2.1.346".into()), true).available);
        assert_eq!(info(&d, Some("2.1.346".into()), Some("2.1.346".into()), true).claude_names["fable"], "Fable 5.2");
        assert!(!info(&d, Some("2.1.350".into()), Some("2.1.346".into()), true).available);
        // Sin red (no se sabe la última) o sin versión instalada: sin aviso.
        assert!(!info(&d, Some("2.1.319".into()), None, true).available);
        assert!(!info(&d, None, Some("2.1.346".into()), true).available);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn respuesta_de_initialize() {
        let r = serde_json::json!({
            "claude_code_version": "2.1.346",
            "models": [
                {"value": "default", "resolvedModel": "claude-opus-5-5"},
                {"value": "opus", "resolvedModel": "claude-opus-5-5"},
                {"value": "claude-fable-5-2", "resolvedModel": "claude-fable-5-2"},
                {"value": "fable", "resolvedModel": "claude-fable-5-2"},
                {"value": "sonnet", "resolvedModel": 7},
                {"value": "haiku"}
            ]
        });
        let (v, m) = parse_initialize(&r).unwrap();
        assert_eq!(v.as_deref(), Some("2.1.346"));
        assert_eq!(m.len(), 2);
        assert_eq!(m["fable"], "claude-fable-5-2");
        assert_eq!(m["opus"], "claude-opus-5-5");
        // Un CLI de antes sin `models`: no se sabe.
        assert!(parse_initialize(&serde_json::json!({"commands": []})).is_none());
        assert!(parse_initialize(&serde_json::json!({"models": []})).is_none());
    }

    #[tokio::test]
    async fn actualizar_con_un_cli_falso() {
        let d = tmp("update");
        // Sale 0: lo que dijo.
        let ok = fake_cli(&d, "echo \"Current version: 2.1.319\"\necho \"Successfully updated from 2.1.319 to version 2.1.346\"", "echo Current version: 2.1.319\necho Successfully updated from 2.1.319 to version 2.1.346\nexit /b 0");
        let out = run_update(&ok, Duration::from_secs(30)).await.unwrap();
        assert!(out.contains("Successfully updated") && out.contains("2.1.346"), "{out}");
        // Sale 1: el error legible, con lo que dijo y su código.
        let _ = std::fs::remove_file(&ok);
        let bad = fake_cli(&d, "echo \"Checking for updates\"\necho \"Error: permission denied\" >&2\nexit 1", "echo Checking for updates\necho Error: permission denied 1>&2\nexit /b 1");
        let e = run_update(&bad, Duration::from_secs(30)).await.unwrap_err();
        assert!(e.starts_with("No se pudo actualizar Claude Code (código 1)"), "{e}");
        assert!(e.contains("permission denied"), "{e}");
        // Se cuelga: se detiene al pasar el límite y mata su árbol entero (también lo que lanzó: si quedara
        // vivo, escribiría el testigo a los 3 s).
        let _ = std::fs::remove_file(&bad);
        let marker = d.join("vivo");
        let hang = fake_cli(
            &d,
            &format!("echo empiezo\n(sleep 3; echo fin > \"{}\") &\nsleep 30", marker.display()),
            &format!("echo empiezo\nping -n 4 127.0.0.1 >nul\necho fin > \"{}\"\nping -n 30 127.0.0.1 >nul", marker.display()),
        );
        let t = std::time::Instant::now();
        let e = run_update(&hang, Duration::from_secs(2)).await.unwrap_err();
        assert!(t.elapsed() < Duration::from_secs(10), "tardó {:?}", t.elapsed());
        assert!(e.contains("no terminó en 2 s"), "{e}");
        std::thread::sleep(Duration::from_secs(3));
        assert!(!marker.exists(), "quedó vivo algo de su árbol");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn alias_resueltos_con_un_cli_falso() {
        let d = tmp("probe");
        let agent = d.join("agent");
        let log = d.join("args.log");
        // Contesta `initialize` como Claude Code 2.1.346 y anota con qué argumentos lo lanzaron y qué recibió.
        let reply = r#"{"type":"control_response","response":{"subtype":"success","request_id":"pilas-modelos","response":{"claude_code_version":"2.1.346","models":[{"value":"opus","resolvedModel":"claude-opus-5-5"},{"value":"sonnet","resolvedModel":"claude-sonnet-5-5"},{"value":"haiku","resolvedModel":"claude-haiku-5-5"},{"value":"fable","resolvedModel":"claude-fable-5-2"}]}}}"#;
        let bin = fake_cli(
            &d,
            &format!("echo \"$@\" > \"{log}\"\nread line\necho \"$line\" >> \"{log}\"\necho '{{\"type\":\"system\",\"subtype\":\"aviso\"}}'\necho '{reply}'\nread otra\n", log = log.display()),
            &format!("echo %* > \"{log}\"\nset /p line=\necho %line% >> \"{log}\"\necho {reply}\nset /p otra=", log = log.display()),
        );
        // Lo anotado con el CLI de antes deja de valer: se vuelve a preguntar y se anota por versión.
        let old: BTreeMap<String, String> =
            [("opus", "claude-opus-5-5"), ("sonnet", "claude-sonnet-5-5"), ("haiku", "claude-haiku-5-5"), ("fable", "claude-fable-5-1")].map(|(a, m)| (a.to_string(), m.to_string())).into();
        write_resolved(&agent, "2.1.319", &old).unwrap();
        assert!(ensure_resolved(&agent, &bin, Some("2.1.346")).await);
        let (cli, models) = read_resolved(&agent).unwrap();
        assert_eq!(cli, "2.1.346");
        assert_eq!(models["fable"], "claude-fable-5-2");
        assert_eq!(crate::worker::claude_names(&agent, Some("2.1.346")).into_iter().collect::<BTreeMap<_, _>>()["fable"], "Fable 5.2");
        let seen = std::fs::read_to_string(&log).unwrap();
        // Solo `initialize`: ningún mensaje al modelo (no gasta) y sin la configuración del usuario.
        assert!(seen.contains("--input-format stream-json") && seen.contains("--setting-sources") && seen.contains("--strict-mcp-config"), "{seen}");
        assert!(seen.contains("\"subtype\":\"initialize\"") && !seen.contains("\"type\":\"user\""), "{seen}");
        // Ya anotado para esta versión: no se vuelve a lanzar.
        std::fs::remove_file(&log).unwrap();
        assert!(!ensure_resolved(&agent, &bin, Some("2.1.346")).await);
        assert!(!log.exists());
        // Un CLI que no contesta: se rinde a tiempo y no anota nada.
        let mute = fake_cli(&d, "sleep 30", "ping -n 30 127.0.0.1 >nul");
        let t = std::time::Instant::now();
        assert!(resolve_aliases(&mute, Duration::from_secs(2)).await.is_none());
        assert!(t.elapsed() < Duration::from_secs(10));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Con el Claude Code real (no gasta: solo `initialize`). `PILAS_PRUEBA_CLAUDE=<ruta>` para otro binario.
    ///   cargo test --lib alias_con_el_cli_real -- --ignored --nocapture
    #[tokio::test]
    #[ignore = "lanza el Claude Code real (sin mandar mensajes)"]
    async fn alias_con_el_cli_real() {
        let bin = std::env::var_os("PILAS_PRUEBA_CLAUDE").map(PathBuf::from).or_else(crate::pi::claude_bin).expect("sin Claude Code");
        let t = std::time::Instant::now();
        let (v, m) = resolve_aliases(&bin, PROBE_TIMEOUT).await.expect("no contestó initialize");
        println!("{} → {v:?} en {:?}: {m:?}", bin.display(), t.elapsed());
        assert_eq!(v, installed_version(&bin));
        assert!(CLAUDE_MODELS.iter().all(|(a, _)| m.contains_key(*a)), "{m:?}");
    }

    #[test]
    fn version_instalada_recordada_por_binario() {
        let d = tmp("version");
        let count = d.join("veces");
        let bin = fake_cli(
            &d,
            &format!("echo x >> \"{}\"\necho \"2.1.319 (Claude Code)\"", count.display()),
            &format!("echo x >> \"{}\"\necho 2.1.319 (Claude Code)", count.display()),
        );
        assert_eq!(installed_version(&bin).as_deref(), Some("2.1.319"));
        assert_eq!(installed_version(&bin).as_deref(), Some("2.1.319"));
        assert_eq!(std::fs::read_to_string(&count).unwrap().lines().count(), 1, "la segunda vez no lanza el CLI");
        // Se actualizó (otro binario en la misma ruta): vuelve a preguntar.
        std::thread::sleep(Duration::from_millis(20));
        let bin2 = fake_cli(
            &d,
            &format!("echo x >> \"{}\"\necho \"2.1.346 (Claude Code) nuevo\"", count.display()),
            &format!("echo x >> \"{}\"\necho 2.1.346 (Claude Code) nuevo", count.display()),
        );
        assert_eq!(bin, bin2);
        assert_eq!(installed_version(&bin).as_deref(), Some("2.1.346"));
        let _ = std::fs::remove_dir_all(&d);
    }
}
