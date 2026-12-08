//! Puente Rust <-> Pi (`pi --mode rpc`).
//!
//! Pi corre como proceso hijo de larga vida y habla JSONL por stdin/stdout:
//! - stdin: comandos (`prompt`, `steer`, `abort`, `get_state`, ...)
//! - stdout: respuestas (`type: "response"`, correlacionadas por `id`) y eventos de sesión
//! - stderr: diagnósticos (nunca protocolo)
//!
//! Reglas del protocolo que este módulo respeta (docs/rpc.md de Pi):
//! - cortar registros SOLO en LF (quitando un CR previo); nunca un lector de líneas genérico
//! - leer stdout sin parar para no bloquear a Pi
//! - correlacionar respuestas por `id`, no por orden
//!
//! En Windows el proceso va dentro de un Job Object con KILL_ON_JOB_CLOSE: al cerrar Pilas
//! (o al detener Pi) muere todo el árbol (Pi, Claude Code, subagentes), sin huérfanos.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex as StdMutex,
    },
    time::Duration,
};

use serde::Serialize;
use serde_json::Value;
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, Command},
    sync::{oneshot, Mutex},
};

/// Lo que el frontend recibe por el `Channel` de Tauri.
#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum BridgeEvent {
    /// Pi arrancó.
    Started { pid: u32, cwd: String, agent_dir: String },
    /// Evento de sesión de Pi tal cual (agent_start, message_update, tool_execution_*, ...).
    Event { data: Value },
    /// Línea de stderr de Pi (diagnóstico).
    Stderr { line: String },
    /// Pi terminó (por stop, crash o cierre).
    Exited { code: Option<i32> },
}

type Pending = Arc<StdMutex<HashMap<String, oneshot::Sender<Value>>>>;

struct PiSession {
    generation: u64,
    stdin: ChildStdin,
    pending: Pending,
    kill_tx: Option<oneshot::Sender<()>>,
    #[cfg(windows)]
    _job: win32job::Job,
}

#[derive(Default)]
pub struct PiState {
    session: Mutex<Option<PiSession>>,
    next_id: AtomicU64,
    next_generation: AtomicU64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartInfo {
    pid: u32,
    cwd: String,
    agent_dir: String,
    extensions: Vec<String>,
}

/// Carpeta `engine/` (Pi fijado + extensiones de Pilas).
/// Override: PILAS_ENGINE_DIR. En desarrollo: `<repo>/engine`.
fn engine_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("PILAS_ENGINE_DIR") {
        return PathBuf::from(dir);
    }
    // TODO(release): empaquetar engine/ como recurso de Tauri y resolverlo con app.path().resource_dir().
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("src-tauri tiene carpeta padre")
        .join("engine")
}

fn pi_cli(engine: &Path) -> PathBuf {
    engine
        .join("node_modules")
        .join("@earendil-works")
        .join("pi-coding-agent")
        .join("dist")
        .join("bundle")
        .join("cli.js")
}

/// Config propia de Pilas (models.json, auth.json, settings.json, sesiones),
/// separada de cualquier `~/.pi` global.
fn agent_dir() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or("no encontré la carpeta de usuario")?;
    let dir = home.join(".pilas").join("agent");
    std::fs::create_dir_all(&dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
    Ok(dir)
}

/// Todas las extensiones `engine/extensions/*.ts` se cargan con `-e`.
fn extension_files(engine: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(engine.join("extensions"))
        .map(|rd| {
            rd.filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| p.extension().is_some_and(|x| x == "ts" || x == "js"))
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    files
}

/// El guardián (`engine/guard/`) se registra en `settings.json → extensions` y no con `-e`:
/// así Pi también lo carga dentro de cada subagente (las `-e` solo llegan a la sesión principal).
/// Se reescribe en cada arranque para que la ruta siga al motor (desarrollo o instalado).
fn ensure_guard_extension(agent_dir: &Path, engine: &Path) -> Result<(), String> {
    let guard = engine.join("guard").join("index.ts");
    if !guard.is_file() {
        return Err(format!("falta el guardián de permisos: {}", guard.display()));
    }
    let path = agent_dir.join("settings.json");
    let mut json: Value = match std::fs::read_to_string(&path) {
        Ok(t) => serde_json::from_str(&t)
            .map_err(|e| format!("settings.json inválido ({}): {e}", path.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Object(Default::default()),
        Err(e) => return Err(format!("no pude leer {}: {e}", path.display())),
    };
    let obj = json.as_object_mut().ok_or("settings.json no es un objeto")?;
    let guard_s = guard.to_string_lossy().into_owned();
    let is_pilas_guard = |s: &str| {
        let n = s.replace('/', "\\").to_lowercase();
        n.ends_with("\\guard\\index.ts") && n.contains("engine")
    };
    let mut list: Vec<Value> = obj
        .get("extensions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|v| !v.as_str().is_some_and(is_pilas_guard))
        .collect();
    list.insert(0, Value::String(guard_s));
    if obj.get("extensions") == Some(&Value::Array(list.clone())) {
        return Ok(());
    }
    obj.insert("extensions".into(), Value::Array(list));
    let text = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("no pude escribir {}: {e}", path.display()))
}

fn default_cwd() -> String {
    dirs::home_dir()
        .map(|h| {
            let dev = h.join("dev");
            if dev.is_dir() { dev } else { h }
        })
        .unwrap_or_else(|| PathBuf::from("."))
        .to_string_lossy()
        .into_owned()
}

#[tauri::command]
pub async fn pi_start(
    app: AppHandle,
    state: State<'_, PiState>,
    on_event: Channel<BridgeEvent>,
    cwd: Option<String>,
    session: Option<String>,
) -> Result<StartInfo, String> {
    // Un solo Pi a la vez: si ya hay uno, se detiene antes.
    stop_session(&state).await;

    let engine = engine_dir();
    let cli = pi_cli(&engine);
    if !cli.is_file() {
        return Err(format!(
            "no encontré Pi en {}. Ejecuta `npm install` dentro de engine/.",
            cli.display()
        ));
    }
    let agent_dir = agent_dir()?;
    let cwd = cwd.filter(|c| !c.trim().is_empty()).unwrap_or_else(default_cwd);
    if !Path::new(&cwd).is_dir() {
        return Err(format!("la carpeta de trabajo no existe: {cwd}"));
    }
    let extensions = extension_files(&engine);
    ensure_guard_extension(&agent_dir, &engine)?;
    // Reanudar una sesión guardada (recuperación tras una caída).
    let session = session.filter(|s| Path::new(s).is_file());

    let node = std::env::var("PILAS_NODE").unwrap_or_else(|_| "node".into());
    let mut cmd = Command::new(node);
    cmd.arg(&cli)
        .args(["--mode", "rpc"])
        .arg("--agent-dir")
        .arg(&agent_dir);
    for ext in &extensions {
        cmd.arg("-e").arg(ext);
    }
    if let Some(s) = &session {
        cmd.arg("--session").arg(s);
    }
    cmd.current_dir(&cwd)
        .env("PI_SKIP_VERSION_CHECK", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("no pude lanzar Node/Pi: {e}. ¿Está `node` en el PATH?"))?;

    #[cfg(windows)]
    let job = {
        let job = win32job::Job::create().map_err(|e| format!("Job Object: {e}"))?;
        let mut info = job
            .query_extended_limit_info()
            .map_err(|e| format!("Job Object: {e}"))?;
        info.limit_kill_on_job_close();
        job.set_extended_limit_info(&info)
            .map_err(|e| format!("Job Object: {e}"))?;
        if let Some(handle) = child.raw_handle() {
            job.assign_process(handle as isize)
                .map_err(|e| format!("Job Object: {e}"))?;
        }
        job
    };

    let pid = child.id().unwrap_or_default();
    let stdin = child.stdin.take().ok_or("Pi sin stdin")?;
    let stdout = child.stdout.take().ok_or("Pi sin stdout")?;
    let stderr = child.stderr.take().ok_or("Pi sin stderr")?;
    let pending: Pending = Arc::default();
    let generation = state.next_generation.fetch_add(1, Ordering::Relaxed);
    let (kill_tx, kill_rx) = oneshot::channel::<()>();

    // stdout: respuestas -> pending; eventos -> frontend.
    {
        let pending = pending.clone();
        let channel = on_event.clone();
        tauri::async_runtime::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut buf = Vec::with_capacity(64 * 1024);
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                if buf.last() == Some(&b'\n') {
                    buf.pop();
                }
                if buf.last() == Some(&b'\r') {
                    buf.pop();
                }
                if buf.is_empty() {
                    continue;
                }
                match serde_json::from_slice::<Value>(&buf) {
                    Ok(v) => {
                        if v.get("type").and_then(Value::as_str) == Some("response") {
                            if let Some(id) = v.get("id").and_then(Value::as_str) {
                                let tx = pending.lock().unwrap().remove(id);
                                if let Some(tx) = tx {
                                    let _ = tx.send(v);
                                    continue;
                                }
                            }
                        }
                        let _ = channel.send(BridgeEvent::Event { data: v });
                    }
                    Err(_) => {
                        let line = String::from_utf8_lossy(&buf).into_owned();
                        let _ = channel.send(BridgeEvent::Stderr {
                            line: format!("[stdout no JSON] {line}"),
                        });
                    }
                }
            }
        });
    }

    // stderr: diagnóstico, línea por línea.
    {
        let channel = on_event.clone();
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = channel.send(BridgeEvent::Stderr { line });
            }
        });
    }

    // Vigilante: espera la salida (o la orden de matar) y limpia el estado.
    {
        let channel = on_event.clone();
        let pending = pending.clone();
        tauri::async_runtime::spawn(async move {
            let status = tokio::select! {
                status = child.wait() => status.ok(),
                _ = kill_rx => {
                    let _ = child.kill().await;
                    child.wait().await.ok()
                }
            };
            pending.lock().unwrap().clear(); // despierta a quien espere una respuesta
            let state = app.state::<PiState>();
            let mut guard = state.session.lock().await;
            if guard.as_ref().is_some_and(|s| s.generation == generation) {
                *guard = None; // suelta el Job -> mata cualquier nieto que quede
            }
            drop(guard);
            let _ = channel.send(BridgeEvent::Exited {
                code: status.and_then(|s| s.code()),
            });
        });
    }

    let agent_dir_s = agent_dir.to_string_lossy().into_owned();
    *state.session.lock().await = Some(PiSession {
        generation,
        stdin,
        pending,
        kill_tx: Some(kill_tx),
        #[cfg(windows)]
        _job: job,
    });

    let _ = on_event.send(BridgeEvent::Started {
        pid,
        cwd: cwd.clone(),
        agent_dir: agent_dir_s.clone(),
    });

    Ok(StartInfo {
        pid,
        cwd,
        agent_dir: agent_dir_s,
        extensions: extensions
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect(),
    })
}

/// Envía un comando RPC a Pi y espera su `response` (correlacionada por `id`).
/// `command` es el objeto del protocolo sin `id`, p. ej. `{"type":"prompt","message":"hola"}`.
#[tauri::command]
pub async fn pi_request(
    state: State<'_, PiState>,
    mut command: Value,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    let obj = command
        .as_object_mut()
        .ok_or("el comando debe ser un objeto JSON")?;
    let id = format!("pilas-{}", state.next_id.fetch_add(1, Ordering::Relaxed));
    obj.insert("id".into(), Value::String(id.clone()));

    let mut line = serde_json::to_vec(&command).map_err(|e| e.to_string())?;
    line.push(b'\n');

    let rx = {
        let mut guard = state.session.lock().await;
        let session = guard.as_mut().ok_or("Pi no está corriendo")?;
        let (tx, rx) = oneshot::channel();
        session.pending.lock().unwrap().insert(id.clone(), tx);
        if let Err(e) = async {
            session.stdin.write_all(&line).await?;
            session.stdin.flush().await
        }
        .await
        {
            session.pending.lock().unwrap().remove(&id);
            return Err(format!("no pude escribir a Pi: {e}"));
        }
        rx
    };

    let timeout = Duration::from_millis(timeout_ms.unwrap_or(30_000));
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(resp)) => Ok(resp),
        Ok(Err(_)) => Err("Pi terminó antes de responder".into()),
        Err(_) => {
            if let Some(s) = state.session.lock().await.as_ref() {
                s.pending.lock().unwrap().remove(&id);
            }
            Err(format!("Pi no respondió en {} ms", timeout.as_millis()))
        }
    }
}

#[tauri::command]
pub async fn pi_stop(state: State<'_, PiState>) -> Result<(), String> {
    stop_session(&state).await;
    Ok(())
}

/// Envía un registro a Pi sin esperar respuesta (p. ej. `extension_ui_response`).
#[tauri::command]
pub async fn pi_send(state: State<'_, PiState>, message: Value) -> Result<(), String> {
    if !message.is_object() {
        return Err("el mensaje debe ser un objeto JSON".into());
    }
    let mut line = serde_json::to_vec(&message).map_err(|e| e.to_string())?;
    line.push(b'\n');
    let mut guard = state.session.lock().await;
    let session = guard.as_mut().ok_or("Pi no está corriendo")?;
    session
        .stdin
        .write_all(&line)
        .await
        .map_err(|e| format!("no pude escribir a Pi: {e}"))?;
    session.stdin.flush().await.map_err(|e| e.to_string())
}

/// Patrones `enabledModels` de `~/.pilas/agent/settings.json` (vacío = mostrar todos).
/// Pi los usa para el arranque y el ciclo de modelos, pero `get_available_models` no los
/// aplica; la UI filtra con ellos para no ofrecer modelos fuera del plan.
#[tauri::command]
pub fn pi_enabled_models() -> Result<Vec<String>, String> {
    let path = agent_dir()?.join("settings.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("no pude leer {}: {e}", path.display())),
    };
    let json: Value = serde_json::from_str(&text)
        .map_err(|e| format!("settings.json inválido ({}): {e}", path.display()))?;
    Ok(json
        .get("enabledModels")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default())
}

async fn stop_session(state: &PiState) {
    let mut guard = state.session.lock().await;
    if let Some(session) = guard.as_mut() {
        if let Some(tx) = session.kill_tx.take() {
            let _ = tx.send(());
        }
    }
    // Soltar la sesión cierra stdin y el Job Object (mata el árbol completo).
    *guard = None;
}
