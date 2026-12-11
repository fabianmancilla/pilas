//! Servicio de embeddings compartido (F2.3; docs/PLAN-PROYECTOS.md). Un solo EmbeddingGemma para
//! todos los procesos de Pilas (`engine/services/embed.ts`) en vez de uno por tarea. Medido el 8 dic
//! con `bench/pool/procesos.mjs 4 20000 [--compartido]`: cada proceso de Pi pasó de ~715 MB a
//! ~177 MB (ya no carga transformers.js ni ONNX) y el servicio pesa 644 MB: 4 tareas, de 2860 MB
//! a 1353 MB.
//!
//! - Arranca cuando lo pide el primer proceso que usa memoria (Pi o un ayudante: `ensure`) y se
//!   apaga cuando pasa `idle` sin procesos vivos (`reap`, desde `Pool::reap`), al salir
//!   (`stop`, desde `Pool::shutdown`) o con Pilas (Job Object).
//! - 127.0.0.1, con un puerto fijo para toda la vida de Pilas (si se cae, vuelve en el mismo puerto
//!   y los procesos que ya corrían lo siguen encontrando; embedder.ts reintenta) y un token aleatorio.
//! - Si se cae 3 veces en 2 minutos deja de usarse: los procesos nuevos cargan el modelo ellos
//!   mismos (respaldo local de embedder.ts), como antes de F2.3.
//! - `PILAS_EMBED_SHARED=0` lo apaga del todo.

use std::{
    collections::hash_map::RandomState,
    hash::{BuildHasher, Hasher},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex as StdMutex, MutexGuard, Weak},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{ChildStdin, Command},
    sync::oneshot,
};

const CRASH_LIMIT: usize = 3;
const CRASH_WINDOW: Duration = Duration::from_secs(120);
/// Si nadie lo pidió en este rato, una caída ya no lo relanza (lo hará el próximo `ensure`).
const RESTART_IF_USED_WITHIN: Duration = Duration::from_secs(15 * 60);

pub struct EmbedService {
    script: PathBuf,
    token: String,
    port: u16,
    enabled: bool,
    inner: StdMutex<Inner>,
    me: Weak<EmbedService>,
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
    #[cfg_attr(not(test), allow(dead_code))]
    pid: u32,
    kill: Option<oneshot::Sender<()>>,
    /// Mientras esté abierto el servicio sigue; si Pilas muere, se cierra y el servicio termina.
    _stdin: Option<ChildStdin>,
    #[cfg(windows)]
    _job: win32job::Job,
}

/// 128 bits al azar (las llaves de `RandomState` vienen del sistema operativo).
pub fn random_token() -> String {
    let mut out = String::with_capacity(32);
    for k in 0..2u8 {
        let mut h = RandomState::new().build_hasher();
        h.write_u128(SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default());
        h.write_u32(std::process::id());
        h.write_u8(k);
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out
}

/// Un puerto libre de 127.0.0.1 (el servicio lo usará toda la vida de Pilas).
pub(crate) fn free_port() -> Option<u16> {
    let l = std::net::TcpListener::bind(("127.0.0.1", 0)).ok()?;
    l.local_addr().ok().map(|a| a.port())
}

impl EmbedService {
    pub fn new(engine: &Path, enabled: bool) -> Arc<EmbedService> {
        let script = engine.join("services").join("embed.ts");
        let port = if enabled { free_port() } else { None };
        let enabled = enabled && port.is_some() && script.is_file();
        Arc::new_cyclic(|me| EmbedService {
            script,
            token: random_token(),
            port: port.unwrap_or(0),
            enabled,
            inner: StdMutex::new(Inner::default()),
            me: me.clone(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// Variables para un proceso que usa embeddings; arranca el servicio si hace falta (no espera a
    /// que escuche: embedder.ts pregunta hasta que contesta). `None`: sin servicio (apagado o caído
    /// demasiadas veces) y el proceso carga el modelo él mismo.
    pub fn ensure(&self) -> Option<Vec<(String, String)>> {
        if !self.enabled {
            return None;
        }
        let mut i = self.lock();
        i.last_needed = Some(Instant::now());
        if i.running.is_none() {
            let now = Instant::now();
            i.crashes.retain(|t| now.duration_since(*t) < CRASH_WINDOW);
            if i.crashes.len() >= CRASH_LIMIT {
                return None;
            }
            if let Err(e) = self.spawn(&mut i) {
                eprintln!("[embeddings] {e}");
                return None;
            }
        }
        Some(vec![("PILAS_EMBED_URL".into(), self.url()), ("PILAS_EMBED_TOKEN".into(), self.token.clone())])
    }

    /// Alguien lo sigue necesitando (hay procesos vivos).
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
            eprintln!("[embeddings] sin procesos que lo usen: apago el servicio");
            self.stop();
        }
    }

    pub fn stop(&self) {
        let kill = self.lock().running.as_mut().and_then(|r| r.kill.take());
        if let Some(tx) = kill {
            let _ = tx.send(());
        }
    }

    /// Pid del servicio si está corriendo (pruebas).
    #[cfg(test)]
    pub fn pid(&self) -> Option<u32> {
        self.lock().running.as_ref().map(|r| r.pid)
    }

    #[cfg(test)]
    pub fn token(&self) -> &str {
        &self.token
    }

    fn spawn(&self, i: &mut Inner) -> Result<(), String> {
        let node = std::env::var("PILAS_NODE").unwrap_or_else(|_| "node".into());
        let mut cmd = Command::new(node);
        cmd.arg(&self.script)
            .current_dir(self.script.parent().and_then(Path::parent).unwrap_or(Path::new(".")))
            .env("PILAS_EMBED_TOKEN", &self.token)
            .env("PILAS_EMBED_PORT", self.port.to_string())
            .env_remove("PILAS_EMBED_URL")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let mut child = cmd.spawn().map_err(|e| format!("no pude lanzar el servicio de embeddings: {e}"))?;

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
        if let Some(out) = child.stdout.take() {
            tauri::async_runtime::spawn(async move {
                let mut lines = BufReader::new(out).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    eprintln!("[embeddings] {line}");
                }
            });
        }
        if let Some(err) = child.stderr.take() {
            tauri::async_runtime::spawn(async move {
                let mut lines = BufReader::new(err).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    eprintln!("[embeddings] {line}");
                }
            });
        }
        let stdin = child.stdin.take();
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
        eprintln!("[embeddings] servicio compartido en el puerto {} (pid {pid})", self.port);
        i.running = Some(Running {
            generation,
            pid,
            kill: Some(kill_tx),
            _stdin: stdin,
            #[cfg(windows)]
            _job: job,
        });
        Ok(())
    }

    fn on_exit(&self, generation: u64, code: Option<i32>, stopped: bool) {
        let restart = {
            let mut i = self.lock();
            if !i.running.as_ref().is_some_and(|r| r.generation == generation) {
                return; // uno viejo
            }
            i.running = None;
            if stopped {
                return;
            }
            eprintln!("[embeddings] el servicio terminó solo (código {code:?})");
            let now = Instant::now();
            i.crashes.retain(|t| now.duration_since(*t) < CRASH_WINDOW);
            i.crashes.push(now);
            i.crashes.len() < CRASH_LIMIT && i.last_needed.is_some_and(|t| t.elapsed() < RESTART_IF_USED_WITHIN)
        };
        if restart {
            // Mismo puerto: los procesos que ya corrían reintentan y lo vuelven a encontrar.
            let weak = self.me.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(300)).await;
                if let Some(s) = weak.upgrade() {
                    let _ = s.ensure();
                }
            });
        }
    }
}

impl Drop for EmbedService {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_al_azar_y_puerto_libre() {
        let (a, b) = (random_token(), random_token());
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
        assert!(free_port().is_some_and(|p| p > 0));
    }

    #[test]
    fn apagado_no_da_variables() {
        let s = EmbedService::new(Path::new("no-existe"), true);
        assert!(s.ensure().is_none(), "sin script no hay servicio: cada proceso carga su modelo");
        let s = EmbedService::new(&crate::pi::engine_dir(), false);
        assert!(s.ensure().is_none(), "PILAS_EMBED_SHARED=0");
        assert!(s.pid().is_none());
    }
}
