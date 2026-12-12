//! Un proceso `pi --mode rpc` (docs de Pi: rpc.md) para una ejecución.
//!
//! - stdin: comandos; stdout: respuestas (`type: "response"`, por `id`) y eventos; stderr: diagnóstico.
//! - Cortar registros SOLO en LF (quitando un CR previo); leer stdout sin parar.
//! - Windows: Job Object con KILL_ON_JOB_CLOSE; soltar el `PiProc` (o `kill`) mata el árbol.
//!
//! No sabe de tareas ni de estados: entrega cada registro a quien lo lanzó (`Handlers`).

use std::{
    collections::HashMap,
    path::PathBuf,
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex as StdMutex,
    },
    time::Duration,
};

use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, Command},
    sync::{oneshot, Mutex},
};

/// Qué sesión abre Pi.
pub enum SessionArg {
    /// Reanudar un archivo de sesión existente (`--session <archivo>`).
    Resume(PathBuf),
    /// Sesión nueva con ID fijo (`--session-id`) y nombre visible (`--name`).
    New { id: String, name: Option<String> },
}

pub struct SpawnSpec {
    pub engine: PathBuf,
    pub agent_dir: PathBuf,
    /// Donde Pi guarda (y busca) las sesiones de este proyecto, también las de sus subagentes.
    pub session_dir: PathBuf,
    pub cwd: PathBuf,
    pub session: SessionArg,
    pub env: Vec<(String, String)>,
    /// Argumentos de más (p. ej. los de un agente: worker.rs › agent_args).
    pub args: Vec<String>,
    /// Otro programa que habla el mismo RPC que Pi (Claude Code: engine/workers/claude-rpc.ts); None = Pi.
    pub program: Option<PathBuf>,
}

pub struct Handlers {
    /// Todo registro que no sea la respuesta a un `request` pendiente.
    pub on_record: Box<dyn Fn(Value) + Send + Sync>,
    pub on_stderr: Box<dyn Fn(String) + Send + Sync>,
    /// Una sola vez, cuando el proceso termina (por sí solo o por `kill`).
    pub on_exit: Box<dyn FnOnce(Option<i32>) + Send>,
}

type Pending = Arc<StdMutex<HashMap<String, oneshot::Sender<Value>>>>;

pub struct PiProc {
    pub pid: u32,
    stdin: Mutex<ChildStdin>,
    pending: Pending,
    next_id: AtomicU64,
    kill_tx: StdMutex<Option<oneshot::Sender<()>>>,
    #[cfg(windows)]
    _job: StdMutex<win32job::Job>,
}

impl PiProc {
    pub fn spawn(spec: &SpawnSpec, h: Handlers) -> Result<Arc<PiProc>, String> {
        let cli = spec.program.clone().unwrap_or_else(|| crate::pi::pi_cli(&spec.engine));
        if !cli.is_file() {
            return Err(format!("no encontré {}. Ejecuta `npm install` dentro de engine/.", cli.display()));
        }
        if !spec.cwd.is_dir() {
            return Err(format!("la carpeta de trabajo no existe: {}", spec.cwd.display()));
        }
        crate::pi::ensure_guard_extension(&spec.agent_dir, &spec.engine)?;
        std::fs::create_dir_all(&spec.session_dir)
            .map_err(|e| format!("no pude crear {}: {e}", spec.session_dir.display()))?;

        let node = std::env::var("PILAS_NODE").unwrap_or_else(|_| "node".into());
        let mut cmd = Command::new(node);
        cmd.arg(&cli).args(["--mode", "rpc"]).arg("--agent-dir").arg(&spec.agent_dir);
        for ext in crate::pi::extension_files(&spec.engine) {
            cmd.arg("-e").arg(ext);
        }
        for skill in crate::pi::builtin_skills(&spec.engine) {
            cmd.arg("--skill").arg(skill);
        }
        cmd.arg("--session-dir").arg(&spec.session_dir);
        match &spec.session {
            SessionArg::Resume(file) => {
                cmd.arg("--session").arg(file);
            }
            SessionArg::New { id, name } => {
                cmd.arg("--session-id").arg(id);
                if let Some(n) = name {
                    cmd.arg("--name").arg(n);
                }
            }
        }
        cmd.args(&spec.args);
        cmd.current_dir(&spec.cwd)
            .env("PI_SKIP_VERSION_CHECK", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in &spec.env {
            cmd.env(k, v);
        }
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

        let mut child = cmd.spawn().map_err(|e| format!("no pude lanzar Node/Pi: {e}. ¿Está `node` en el PATH?"))?;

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

        let pid = child.id().unwrap_or_default();
        let stdin = child.stdin.take().ok_or("Pi sin stdin")?;
        let stdout = child.stdout.take().ok_or("Pi sin stdout")?;
        let stderr = child.stderr.take().ok_or("Pi sin stderr")?;
        let pending: Pending = Arc::default();
        let (kill_tx, kill_rx) = oneshot::channel::<()>();
        let Handlers { on_record, on_stderr, on_exit } = h;
        let on_stderr: Arc<dyn Fn(String) + Send + Sync> = Arc::from(on_stderr);

        // stdout: respuestas → quien las espera; el resto → on_record.
        {
            let pending = pending.clone();
            let on_stderr = on_stderr.clone();
            tauri::async_runtime::spawn(async move {
                let mut reader = BufReader::new(stdout);
                let mut buf = Vec::with_capacity(64 * 1024);
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    while matches!(buf.last(), Some(b'\n' | b'\r')) {
                        buf.pop();
                    }
                    if buf.is_empty() {
                        continue;
                    }
                    let Ok(v) = serde_json::from_slice::<Value>(&buf) else {
                        on_stderr(format!("[stdout no JSON] {}", String::from_utf8_lossy(&buf)));
                        continue;
                    };
                    if v.get("type").and_then(Value::as_str) == Some("response") {
                        if let Some(id) = v.get("id").and_then(Value::as_str) {
                            let waiter = pending.lock().unwrap_or_else(|p| p.into_inner()).remove(id);
                            if let Some(tx) = waiter {
                                let _ = tx.send(v);
                                continue;
                            }
                        }
                    }
                    on_record(v);
                }
            });
        }
        // stderr: diagnóstico línea por línea.
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                on_stderr(line);
            }
        });

        // Vigilante: espera la salida o la orden de matar; despierta a quien espere respuesta.
        {
            let pending = pending.clone();
            tauri::async_runtime::spawn(async move {
                let status = tokio::select! {
                    status = child.wait() => status.ok(),
                    _ = kill_rx => {
                        let _ = child.kill().await;
                        child.wait().await.ok()
                    }
                };
                pending.lock().unwrap_or_else(|p| p.into_inner()).clear();
                on_exit(status.and_then(|s| s.code()));
            });
        }

        Ok(Arc::new(PiProc {
            pid,
            stdin: Mutex::new(stdin),
            pending,
            next_id: AtomicU64::new(1),
            kill_tx: StdMutex::new(Some(kill_tx)),
            #[cfg(windows)]
            _job: StdMutex::new(job),
        }))
    }

    /// Comando RPC (sin `id`; aquí se asigna) y su respuesta tal cual (puede traer `success: false`).
    pub async fn request(&self, mut command: Value, timeout: Duration) -> Result<Value, String> {
        let obj = command.as_object_mut().ok_or("el comando debe ser un objeto JSON")?;
        let id = format!("pool-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        obj.insert("id".into(), Value::String(id.clone()));
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap_or_else(|p| p.into_inner()).insert(id.clone(), tx);
        if let Err(e) = self.send(&command).await {
            self.pending.lock().unwrap_or_else(|p| p.into_inner()).remove(&id);
            return Err(e);
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(resp)) => Ok(resp),
            Ok(Err(_)) => Err("Pi terminó antes de responder".into()),
            Err(_) => {
                self.pending.lock().unwrap_or_else(|p| p.into_inner()).remove(&id);
                Err(format!("Pi no respondió en {} s", timeout.as_secs()))
            }
        }
    }

    /// Registro sin respuesta esperada (p. ej. `extension_ui_response`).
    pub async fn send(&self, record: &Value) -> Result<(), String> {
        let mut line = serde_json::to_vec(record).map_err(|e| e.to_string())?;
        line.push(b'\n');
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(&line).await.map_err(|e| format!("no pude escribir a Pi: {e}"))?;
        stdin.flush().await.map_err(|e| format!("no pude escribir a Pi: {e}"))
    }

    /// Mata el proceso (y su árbol); `on_exit` llega después.
    pub fn kill(&self) {
        if let Some(tx) = self.kill_tx.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = tx.send(());
        }
    }
}

/// `success` de una respuesta RPC, o su error como texto.
pub fn ok_or_error(resp: &Value) -> Result<&Value, String> {
    if resp.get("success").and_then(Value::as_bool) == Some(true) {
        Ok(resp.get("data").unwrap_or(&Value::Null))
    } else {
        let cmd = resp.get("command").and_then(Value::as_str).unwrap_or("comando");
        let e = resp.get("error").and_then(Value::as_str).unwrap_or("sin detalle");
        Err(format!("Pi rechazó `{cmd}`: {e}"))
    }
}
