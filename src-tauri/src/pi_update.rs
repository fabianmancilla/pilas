//! Versiones de Pi (Ajustes › Pi): ver si hay una nueva, instalarla aparte, probarla y usarla,
//! con vuelta atrás. El trabajo pesado lo hace `engine/scripts/pi-update.mjs`; aquí se decide qué
//! versión arranca cada proceso nuevo (`active_cli`) y se guarda el estado.
//!
//! - Versiones instaladas: `~/.pilas/pi/<versión>/node_modules` (override `PILAS_PI_DIR`).
//! - La que se usa: `~/.pilas/pi/actual.json` (`{version, previous}`); sin archivo, la de `engine/`.
//! - Los procesos que ya corren terminan con la suya; al abrir Pilas se borran las que no son la
//!   actual ni la anterior.

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex as StdMutex},
    time::Duration,
};

#[cfg(windows)]
#[allow(unused_imports)]
use std::os::windows::process::CommandExt;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::{db::Db, pool::Pool};

const PKG: [&str; 2] = ["@earendil-works", "pi-coding-agent"];
/// Última consulta a npm (`{latest, date, notes}`) y cuándo.
const LATEST_KEY: &str = "pi:latest";
const CHECKED_KEY: &str = "pi:checkedAt";
/// Versión de la que ya se avisó en Inicio (una vez por versión).
const NOTIFIED_KEY: &str = "pi:notified";

pub fn root() -> PathBuf {
    if let Some(d) = std::env::var_os("PILAS_PI_DIR") {
        return d.into();
    }
    dirs::home_dir().unwrap_or_default().join(".pilas").join("pi")
}

fn pkg_dir(dir: &Path) -> PathBuf {
    dir.join("node_modules").join(PKG[0]).join(PKG[1])
}

/// `cli.js` de Pi dentro de una carpeta con `node_modules`.
pub fn cli_in(dir: &Path) -> PathBuf {
    pkg_dir(dir).join("dist").join("bundle").join("cli.js")
}

fn version_in(dir: &Path) -> Option<String> {
    let s = std::fs::read_to_string(pkg_dir(dir).join("package.json")).ok()?;
    serde_json::from_str::<Value>(&s).ok()?["version"].as_str().map(String::from)
}

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
struct Active {
    /// `None`: la de `engine/` (la que trae Pilas).
    version: Option<String>,
    previous: Option<String>,
}

fn read_active(root: &Path) -> Active {
    std::fs::read_to_string(root.join("actual.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn write_active(root: &Path, a: &Active) -> Result<(), String> {
    std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let tmp = root.join("actual.json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(a).unwrap_or_default()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, root.join("actual.json")).map_err(|e| e.to_string())
}

/// Carpeta (con `node_modules`) del Pi que arrancan los procesos nuevos.
fn active_dir(engine: &Path) -> PathBuf {
    let root = root();
    if let Some(v) = read_active(&root).version {
        let dir = root.join(&v);
        if cli_in(&dir).is_file() {
            return dir;
        }
        eprintln!("[pi] la versión {v} no está instalada: uso la de Pilas");
    }
    engine.to_path_buf()
}

/// `cli.js` del Pi que arrancan los procesos nuevos (lo usa `pi::pi_cli`).
pub fn active_cli(engine: &Path) -> PathBuf {
    cli_in(&active_dir(engine))
}

fn bundled_version(engine: &Path) -> Option<String> {
    version_in(engine)
}

/// Con qué versión arrancan hoy los procesos nuevos.
fn current_version(engine: &Path) -> Option<String> {
    version_in(&active_dir(engine))
}

/// Al abrir Pilas (sin procesos de Pi corriendo): borrar las versiones que no son la actual ni la
/// anterior, y las instalaciones a medias.
pub fn prune() {
    let root = root();
    let a = read_active(&root);
    let keep: Vec<&String> = a.version.iter().chain(a.previous.iter()).collect();
    let Ok(rd) = std::fs::read_dir(&root) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if keep.iter().any(|k| **k == name) {
            continue;
        }
        match std::fs::remove_dir_all(&p) {
            Ok(()) => eprintln!("[pi] borré la versión {name}"),
            Err(e) => eprintln!("[pi] no pude borrar {}: {e}", p.display()),
        }
    }
}

// ─────────────────────────── Estado para la UI ───────────────────────────

#[derive(Default)]
pub struct PiUpdate {
    /// Pasos de la prueba en curso (o de la última de esta sesión de Pilas).
    progress: StdMutex<Vec<Value>>,
    /// Versión que se está instalando y probando.
    busy: StdMutex<Option<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    version: String,
    /// `prueba.json`: `{ok, checks, prompt, at, model}`.
    test: Option<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiStatus {
    /// La que trae Pilas (`engine/`).
    bundled: Option<String>,
    /// Con la que arrancan las tareas nuevas.
    current: Option<String>,
    /// La anterior, para «Volver».
    previous: Option<String>,
    installed: Vec<Installed>,
    /// Última consulta a npm: `{latest, date, notes:[{version, date, text}]}`.
    latest: Option<Value>,
    checked_at: Option<i64>,
    busy: Option<String>,
    progress: Vec<Value>,
}

fn status(db: &Db, st: &PiUpdate) -> PiStatus {
    let engine = crate::pi::engine_dir();
    let root = root();
    let a = read_active(&root);
    let mut installed: Vec<Installed> = std::fs::read_dir(&root)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let dir = e.path();
                    let version = version_in(&dir)?;
                    if e.file_name().to_string_lossy() != version {
                        return None; // `.tmp` a medias
                    }
                    let test = std::fs::read_to_string(dir.join("prueba.json")).ok().and_then(|s| serde_json::from_str(&s).ok());
                    Some(Installed { version, test })
                })
                .collect()
        })
        .unwrap_or_default();
    installed.sort_by(|x, y| y.version.cmp(&x.version));
    PiStatus {
        bundled: bundled_version(&engine),
        current: current_version(&engine),
        previous: a.previous.or_else(|| a.version.as_ref().and_then(|_| bundled_version(&engine))),
        installed,
        latest: db.setting_get(LATEST_KEY).ok().flatten().and_then(|s| serde_json::from_str(&s).ok()),
        checked_at: db.setting_get(CHECKED_KEY).ok().flatten().and_then(|s| s.parse().ok()),
        busy: st.busy.lock().ok().and_then(|b| b.clone()),
        progress: st.progress.lock().map(|p| p.clone()).unwrap_or_default(),
    }
}

fn script() -> PathBuf {
    crate::pi::engine_dir().join("scripts").join("pi-update.mjs")
}

fn node() -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(std::env::var("PILAS_NODE").unwrap_or_else(|_| "node".into()));
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    cmd.kill_on_drop(true);
    cmd
}

/// Preguntar a npm por la última versión (y las notas de lo que cambia desde la que se usa).
async fn check(db: &Db) -> Result<Value, String> {
    let current = current_version(&crate::pi::engine_dir()).unwrap_or_default();
    let child = node().arg(script()).arg("check").arg(&current).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().map_err(|e| format!("no pude lanzar Node: {e}"))?;
    crate::jobs::tie_tokio(&child);
    let out = tokio::time::timeout(Duration::from_secs(60), child.wait_with_output())
        .await
        .map_err(|_| "npm no respondió".to_string())?
        .map_err(|e| format!("no pude lanzar Node: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let v: Value = serde_json::from_str(text.trim().lines().last().unwrap_or("")).map_err(|_| format!("respuesta rara: {}", text.trim()))?;
    if let Some(e) = v["error"].as_str() {
        return Err(e.to_string());
    }
    db.setting_set(LATEST_KEY, &v.to_string())?;
    db.setting_set(CHECKED_KEY, &crate::db::now_ms().to_string())?;
    Ok(v)
}

fn newer(a: &str, b: &str) -> bool {
    let p = |s: &str| s.split(['.', '-']).take(3).map(|x| x.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    p(a) > p(b)
}

/// Al abrir Pilas: una vez al día, ver si hay versión nueva; si la hay, un aviso en Inicio (una vez
/// por versión) que lleva a Ajustes › Pi.
pub fn start(db: Arc<Db>, pool: Arc<Pool>) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        let last = db.setting_get(CHECKED_KEY).ok().flatten().and_then(|s| s.parse::<i64>().ok()).unwrap_or(0);
        if crate::db::now_ms() - last < 20 * 3_600_000 {
            return;
        }
        let v = match check(&db).await {
            Ok(v) => v,
            Err(e) => return eprintln!("[pi] buscar versión nueva: {e}"),
        };
        let (Some(latest), Some(current)) = (v["latest"].as_str(), current_version(&crate::pi::engine_dir())) else { return };
        if !newer(latest, &current) || db.setting_get(NOTIFIED_KEY).ok().flatten().as_deref() == Some(latest) {
            return;
        }
        let _ = db.setting_set(NOTIFIED_KEY, latest);
        pool.notice(
            &format!("Pi {latest} disponible"),
            &format!("Usas la {current}. En Ajustes › Pi la pruebas aparte antes de usarla; puedes volver a la {current} cuando quieras."),
            json!({"open": "settings", "section": "pi"}),
        );
    });
}

// ─────────────────────────── Comandos ───────────────────────────

type DbState<'a> = State<'a, Arc<Db>>;

#[tauri::command]
pub fn pi_status(db: DbState<'_>, st: State<'_, PiUpdate>) -> PiStatus {
    status(&db, &st)
}

#[tauri::command]
pub async fn pi_check(db: DbState<'_>, st: State<'_, PiUpdate>) -> Result<PiStatus, String> {
    check(&db).await?;
    Ok(status(&db, &st))
}

/// Instalar `version` aparte y probarla (en segundo plano; la UI sigue `progress` con `pi_status`).
#[tauri::command]
pub fn pi_try(db: DbState<'_>, st: State<'_, PiUpdate>, app: tauri::AppHandle, version: String) -> Result<PiStatus, String> {
    if !version.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') || version.is_empty() {
        return Err("versión inválida".into());
    }
    {
        let mut busy = st.busy.lock().map_err(|_| "estado bloqueado")?;
        if let Some(v) = busy.as_ref() {
            return Err(format!("ya estoy probando Pi {v}"));
        }
        *busy = Some(version.clone());
    }
    if let Ok(mut p) = st.progress.lock() {
        p.clear();
    }
    let engine = crate::pi::engine_dir();
    let current = active_dir(&engine);
    let model = crate::titles::cheap_model(&db);
    let agent = crate::pi::agent_dir()?;
    tauri::async_runtime::spawn(async move {
        use tauri::Manager;
        let st = app.state::<PiUpdate>();
        let push = |v: Value| {
            if let Ok(mut p) = st.progress.lock() {
                p.push(v);
            }
        };
        let child = node()
            .arg(script())
            .args(["try"])
            .arg(root())
            .arg(&version)
            .arg(&current)
            .arg(&model)
            .arg(&agent)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();
        match child {
            Ok(mut child) => {
                crate::jobs::tie_tokio(&child);
                if let Some(out) = child.stdout.take() {
                    let mut lines = BufReader::new(out).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        if let Ok(v) = serde_json::from_str::<Value>(&line) {
                            push(v);
                        }
                    }
                }
                let _ = child.wait().await;
            }
            Err(e) => push(json!({"done": true, "ok": false, "checks": [{"key": "error", "name": "Error", "ok": false, "detail": format!("no pude lanzar Node: {e}")}]})),
        }
        if let Ok(mut b) = st.busy.lock() {
            *b = None;
        }
    });
    Ok(status(&db, &st))
}

/// Usar `version` en las tareas nuevas: la de Pilas, la anterior o una instalada que pasó la prueba.
#[tauri::command]
pub fn pi_use(db: DbState<'_>, st: State<'_, PiUpdate>, models: State<'_, crate::pi::ModelsCache>, version: String) -> Result<PiStatus, String> {
    let engine = crate::pi::engine_dir();
    let root = root();
    let old = read_active(&root);
    let now = current_version(&engine);
    if now.as_deref() == Some(version.as_str()) {
        return Ok(status(&db, &st));
    }
    let next = if bundled_version(&engine).as_deref() == Some(version.as_str()) {
        None
    } else {
        let dir = root.join(&version);
        if version_in(&dir).as_deref() != Some(version.as_str()) {
            return Err(format!("Pi {version} no está instalada"));
        }
        let passed = std::fs::read_to_string(dir.join("prueba.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .is_some_and(|v| v["ok"] == true);
        // La anterior ya se usó: vuelve sin otra prueba.
        if !passed && old.previous.as_deref() != Some(version.as_str()) {
            return Err(format!("Pi {version} no pasó la prueba"));
        }
        Some(version.clone())
    };
    // «previous» es la que se deja (si era la de Pilas, se anota igual para poder volver a ella).
    let previous = now.filter(|v| Some(v) != next.as_ref());
    write_active(&root, &Active { version: next, previous })?;
    models.clear();
    Ok(status(&db, &st))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn comparar_versiones() {
        assert!(newer("1.10.0", "1.9.0"));
        assert!(newer("1.9.0", "1.8.0"));
        assert!(!newer("1.8.0", "1.8.0"));
        assert!(!newer("1.8.0", "1.9.0"));
    }
}
