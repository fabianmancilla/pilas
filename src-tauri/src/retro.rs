//! Retrospectivas disparadas por Rust (F2.4; docs/PLAN-PROYECTOS.md). Cuando se apaga el proceso de
//! una ejecución que ya no trabaja (aceptada, descartada, detenida, fallida, o en revisión tras el
//! rato de inactividad), su conversación entra a esta cola. Un solo ayudante a la vez
//! (`engine/helpers/retro.ts`) la revisa con el modelo barato de Ajustes y guarda en la memoria el
//! episodio (Proyecto › Historial), las lecciones y la calificación de las notas que se usaron.
//!
//! - Sin duplicados: una sesión no se encola dos veces; el ayudante toma el reclamo de la sesión en
//!   la memoria (`retro_claims`, F2.10: también lo respeta `/pilas-retro` de Pi en una terminal) y no
//!   la repite si ya está al día (sin cambios desde la última).
//! - Una conversación larga se lee por partes: si el ayudante contesta `sigue`, vuelve a la cola.
//! - Los procesos de Pi del pool no hacen su propia puesta al día (`PILAS_RETRO_CATCHUP=0`): al abrir
//!   Pilas y cada rato, esta cola revisa las conversaciones terminadas que siguen sin retrospectiva,
//!   también las que fallaron (`retro_failures` en la memoria: Memoria las dice), cada vez más espaciadas.
//! - Una tarea sin memoria no se repasa (`memory_off`): por aquí pasa todo lo que va al ayudante.
//! - `PILAS_RETRO=0` la apaga (y las pruebas la apagan salvo la suya: no tocan la memoria real).

use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex as StdMutex, MutexGuard, Weak,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use serde_json::{json, Value};

use crate::{
    db::{Db, Task},
    embed::EmbedService,
    helpers,
    pool::{AppEvent, Sink},
};

/// Cada parte tarda ~10–40 s con el modelo barato y el ayudante no empieza otra pasados 2 min
/// (`BUDGET_MS` en engine/helpers/retro.ts); esto es solo un tope.
const HELPER_TIMEOUT: Duration = Duration::from_secs(300);
/// Puesta al día: conversaciones terminadas en estos días, las más recientes primero.
pub const CATCH_UP_DAYS: i64 = 30;
/// Cada cuánto se vuelve a mirar si quedó alguna sin revisar.
pub const SWEEP_EVERY: Duration = Duration::from_secs(10 * 60);
/// Al volver a mirar, las que acaban de terminar se dejan: su proceso sigue vivo y, al apagarse, entran solas.
pub const SWEEP_MIN_AGE: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RetroJob {
    pub run_id: String,
    pub session_file: String,
    /// Aunque esté al día o sea corta (botón *retrospectiva* de la Tarea).
    pub force: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RetroJobView {
    pub run_id: String,
    pub session_file: String,
    /// `queued` · `running`
    pub state: &'static str,
}

/// La cola sin efectos (probada sola).
#[derive(Default)]
struct Queue {
    pending: VecDeque<RetroJob>,
    running: Option<RetroJob>,
    worker: bool,
}

impl Queue {
    /// Encola si no está ya pendiente (una que corre sí puede volver: la conversación pudo seguir).
    /// Devuelve si hace falta lanzar el trabajador.
    fn push(&mut self, job: RetroJob) -> bool {
        if let Some(p) = self.pending.iter_mut().find(|p| same_file(&p.session_file, &job.session_file)) {
            p.force |= job.force;
            p.run_id = job.run_id;
        } else if job.force {
            self.pending.push_front(job); // la pidió el usuario: primero
        } else {
            self.pending.push_back(job);
        }
        if self.worker {
            false
        } else {
            self.worker = true;
            true
        }
    }

    /// Lo siguiente para el trabajador; `None` = se termina (y se puede lanzar otro).
    fn next(&mut self) -> Option<RetroJob> {
        self.running = self.pending.pop_front();
        if self.running.is_none() {
            self.worker = false;
        }
        self.running.clone()
    }

    fn views(&self) -> Vec<RetroJobView> {
        let running = self.running.iter().map(|j| (j, "running"));
        let queued = self.pending.iter().map(|j| (j, "queued"));
        running
            .chain(queued)
            .map(|(j, state)| RetroJobView { run_id: j.run_id.clone(), session_file: j.session_file.clone(), state })
            .collect()
    }
}

fn same_file(a: &str, b: &str) -> bool {
    let n = |p: &str| p.replace('/', "\\").to_lowercase();
    n(a) == n(b)
}

pub struct RetroQueue {
    db: Arc<Db>,
    sink: Sink,
    embed: Arc<EmbedService>,
    engine: PathBuf,
    agent_dir: PathBuf,
    extra_env: Vec<(String, String)>,
    enabled: bool,
    closing: AtomicBool,
    queue: StdMutex<Queue>,
    me: Weak<RetroQueue>,
}

pub struct RetroDeps {
    pub db: Arc<Db>,
    pub sink: Sink,
    pub embed: Arc<EmbedService>,
    pub engine: PathBuf,
    pub agent_dir: PathBuf,
    pub extra_env: Vec<(String, String)>,
    pub enabled: bool,
}

impl RetroQueue {
    pub fn new(d: RetroDeps) -> Arc<RetroQueue> {
        Arc::new_cyclic(|me| RetroQueue {
            db: d.db,
            sink: d.sink,
            embed: d.embed,
            engine: d.engine,
            agent_dir: d.agent_dir,
            extra_env: d.extra_env,
            enabled: d.enabled,
            closing: AtomicBool::new(false),
            queue: StdMutex::new(Queue::default()),
            me: me.clone(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn enabled(&self) -> bool {
        self.enabled && !self.closing.load(Ordering::Relaxed)
    }

    /// Pilas se está cerrando: no se encola nada más.
    pub fn close(&self) {
        self.closing.store(true, Ordering::Relaxed);
    }

    /// Encola la conversación de una ejecución. Con `force` (lo pidió el usuario) va primero y se
    /// revisa aunque ya esté al día.
    pub fn push(&self, run_id: &str, session_file: &str, force: bool) {
        if !self.enabled() {
            return;
        }
        let job = RetroJob { run_id: run_id.to_string(), session_file: session_file.to_string(), force };
        let spawn = self.lock().push(job.clone());
        self.emit(&job, "queued", None, None);
        if spawn {
            if let Some(me) = self.me.upgrade() {
                tauri::async_runtime::spawn(async move { me.work().await });
            }
        }
    }

    pub fn jobs(&self) -> Vec<RetroJobView> {
        self.lock().views()
    }

    /// Las conversaciones terminadas de los últimos días que siguen sin revisar (o que fallaron y ya toca
    /// intentar otra vez). Primero se descartan las que están al día: contarlas dentro del tope dejaba
    /// fuera para siempre a una que falló y tenía diez más nuevas encima.
    pub fn catch_up(&self, min_age: Duration) -> usize {
        if !self.enabled() {
            return 0;
        }
        let now = now_ms();
        let runs = self.db.runs_finished_since(now - CATCH_UP_DAYS * 24 * 3600 * 1000, 1000).unwrap_or_default();
        let memory = Memory::open(&self.agent_dir);
        let mut n = 0;
        for run in runs {
            let Some(f) = run.session_file.as_deref() else { continue };
            if run.ended_at.is_some_and(|t| now - t < min_age.as_millis() as i64) || !memory.pending(f, now) || self.memory_off(&run.id) {
                continue;
            }
            self.push(&run.id, f, false);
            n += 1;
        }
        n
    }

    async fn work(self: Arc<Self>) {
        loop {
            let Some(job) = self.lock().next() else { return };
            self.emit(&job, "running", None, None);
            let (started, at) = (Instant::now(), now_ms());
            match self.run_one(&job).await {
                Ok(v) => {
                    let status = v.get("status").and_then(Value::as_str).unwrap_or("hecha").to_string();
                    eprintln!("[retro] {} → {status} ({} ms)", job.session_file, started.elapsed().as_millis());
                    if status == "sigue" {
                        // Larga: lo leído ya quedó guardado; lo que falta, detrás de las demás.
                        self.push(&job.run_id, &job.session_file, false);
                    } else {
                        self.emit(&job, "done", Some(v), None);
                    }
                }
                Err(e) => {
                    eprintln!("[retro] {} → error: {e}", job.session_file);
                    note_failure(&self.agent_dir, &job.session_file, at, &e);
                    self.emit(&job, "error", None, Some(e));
                }
            }
        }
    }

    fn task_of(&self, run_id: &str) -> Option<Task> {
        let run = self.db.run_get(run_id).ok()??;
        self.db.task_get(&run.task_id).ok()?
    }

    /// Su tarea va sin memoria. La marca que deja el motor en la conversación (la que mira el ayudante) no basta: no todos la dejan.
    pub fn memory_off(&self, run_id: &str) -> bool {
        self.task_of(run_id).is_some_and(|t| t.memory_off)
    }

    async fn run_one(&self, job: &RetroJob) -> Result<Value, String> {
        // Aquí y no al encolar: también vale para la que ya hacía cola cuando la apagaste.
        if self.memory_off(&job.run_id) {
            return Ok(json!({ "status": "omitida", "reason": "sin memoria" }));
        }
        // Lo más común en la puesta al día: ya está al día. Se sabe sin lanzar el ayudante ni arrancar
        // el servicio de embeddings (~640 MB) para nada.
        if !job.force && Memory::open(&self.agent_dir).up_to_date(&job.session_file) {
            return Ok(json!({ "status": "al día", "ms": 0 }));
        }
        let run = self.db.run_get(&job.run_id)?;
        let input = json!({
            "sessionFile": job.session_file,
            "force": job.force,
            "model": crate::titles::cheap_model(&self.db),
            // Si el modelo barato no está disponible (sin cuenta), el de la ejecución si es un modelo de
            // Pi (no `agente/…` ni `claude-code/…`, que el ayudante no entiende).
            "fallbackModel": run.as_ref().and_then(|r| r.model.clone()).filter(|m| !crate::worker::not_pi_model(m)),
            "cwd": run.as_ref().map(|r| r.cwd.clone()),
        });
        let mut env = self.embed.ensure().unwrap_or_default();
        env.extend(self.extra_env.iter().cloned());
        helpers::run_env(&self.engine, &self.agent_dir, "retro", &input, HELPER_TIMEOUT, &env).await
    }

    fn emit(&self, job: &RetroJob, state: &str, result: Option<Value>, error: Option<String>) {
        let task = self.task_of(&job.run_id);
        (self.sink)(AppEvent::RetroChanged {
            run_id: job.run_id.clone(),
            task_id: task.as_ref().map(|t| t.id.clone()),
            project_id: task.map(|t| t.project_id),
            session_file: job.session_file.clone(),
            state: state.to_string(),
            result,
            error,
        });
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Lo que la memoria sabe de cada conversación: su última retrospectiva y si la última vez falló.
struct Memory(Option<rusqlite::Connection>);

impl Memory {
    fn open(agent_dir: &Path) -> Memory {
        Memory(crate::knowledge::open_memory(agent_dir).ok().flatten())
    }

    /// Como `needsRetro` de engine/lib/retro-core.ts, al revés: la conversación no cambió más de 1 min
    /// después de su última retrospectiva y esa la leyó completa (o ya no existe). Sin memoria todavía:
    /// no está al día.
    fn up_to_date(&self, session_file: &str) -> bool {
        let Ok(meta) = std::fs::metadata(session_file) else { return true };
        let mtime = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(i64::MAX);
        let Some(conn) = &self.0 else { return false };
        crate::knowledge::retro_of_session(conn, session_file).is_some_and(|v| {
            // Le quedan partes, o es de antes de leer por partes (sin `upto`: de las largas leyó solo el inicio y el final).
            let halfway = v.result["more"] == json!(true) || (v.result["lessons"].is_array() && v.result["upto"].is_null());
            mtime.saturating_sub(v.at) <= 60_000 && !halfway
        })
    }

    /// ¿Hay que encolarla ahora? Sin revisar y, si falló, pasado su descanso.
    fn pending(&self, session_file: &str, now: i64) -> bool {
        let failed = self.0.as_ref().and_then(|c| {
            c.query_row("SELECT at, tries FROM retro_failures WHERE session_file = ?1", [session_file], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))).ok()
        });
        failed.is_none_or(|(at, tries)| now - at >= rest_after(tries)) && !self.up_to_date(session_file)
    }
}

/// Descanso antes de volver a intentar una que falló (sin red, sin cupo, el modelo caído): 10 min, 1 h y
/// después cada 6 h.
fn rest_after(tries: i64) -> i64 {
    let min = 60_000;
    match tries {
        ..=1 => 10 * min,
        2 => 60 * min,
        _ => 360 * min,
    }
}

/// Deja dicho en la memoria que falló, si el ayudante no alcanzó a hacerlo (se pasó del tiempo, no
/// arrancó, no hay modelo con cuenta). `started` = cuándo se lanzó.
fn note_failure(agent_dir: &Path, session_file: &str, started: i64, error: &str) {
    let Some(conn) = Memory::open(agent_dir).0 else { return };
    // Una memoria de antes del esquema v5 no tiene la tabla: la crea el motor en cuanto la abre.
    let r = conn.execute(
        "INSERT INTO retro_failures (session_file, at, tries, error) VALUES (?1, ?2, 1, ?3) \
         ON CONFLICT(session_file) DO UPDATE SET at = excluded.at, tries = tries + 1, error = excluded.error WHERE retro_failures.at < ?4",
        rusqlite::params![session_file, now_ms(), error.chars().take(500).collect::<String>(), started],
    );
    if let Err(e) = r {
        eprintln!("[retro] no se pudo anotar el fallo: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(run: &str, file: &str, force: bool) -> RetroJob {
        RetroJob { run_id: run.into(), session_file: file.into(), force }
    }

    #[test]
    fn al_dia_sin_lanzar_nada() {
        let dir = std::env::temp_dir().join(format!("pilas-retro-al-dia-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("memory")).unwrap();
        let session = dir.join("s.jsonl");
        std::fs::write(&session, "{}\n").unwrap();
        let file = session.to_string_lossy().into_owned();
        assert!(!Memory::open(&dir).up_to_date(&file), "sin memoria todavía: hay que revisarla");
        let conn = rusqlite::Connection::open(dir.join("memory").join("memory.db")).unwrap();
        conn.execute_batch("CREATE TABLE retros (session_file TEXT PRIMARY KEY, at INTEGER NOT NULL, model TEXT, result TEXT);").unwrap();
        assert!(!Memory::open(&dir).up_to_date(&file), "sin retrospectiva: hay que revisarla");
        conn.execute("INSERT INTO retros VALUES (?1, ?2, 'falso/m1', '{}')", rusqlite::params![file.replace('\\', "/").to_uppercase(), now_ms()]).unwrap();
        assert!(Memory::open(&dir).up_to_date(&file), "con retrospectiva posterior (la ruta se compara sin mayúsculas ni tipo de barra)");
        let later = SystemTime::now() + Duration::from_secs(120);
        std::fs::File::options().write(true).open(&session).unwrap().set_modified(later).unwrap();
        assert!(!Memory::open(&dir).up_to_date(&file), "la conversación siguió después: hay que revisarla otra vez");
        assert!(Memory::open(&dir).up_to_date(&dir.join("no-existe.jsonl").to_string_lossy()), "ya no existe: nada que revisar");

        // Leída a medias, o de antes de leer por partes: falta, aunque no haya cambiado.
        let set = |result: &str| conn.execute("UPDATE retros SET at = ?1, result = ?2", rusqlite::params![now_ms() + 120_000, result]).unwrap();
        for (result, done) in [
            (r#"{"lessons":[],"upto":{"n":9}}"#, true),
            (r#"{"lessons":[],"upto":{"n":4},"more":true}"#, false),
            (r#"{"lessons":[]}"#, false),
            (r#"{"skipped":"pocos turnos"}"#, true),
        ] {
            set(result);
            assert_eq!(Memory::open(&dir).up_to_date(&file), done, "{result}");
        }

        // Falló: queda anotado una vez por intento y descansa cada vez más antes de volver a la cola.
        set(r#"{"lessons":[]}"#);
        note_failure(&dir, &file, now_ms(), "sin tabla todavía: no truena");
        assert!(Memory::open(&dir).pending(&file, now_ms()));
        conn.execute_batch("CREATE TABLE retro_failures (session_file TEXT PRIMARY KEY, at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 1, error TEXT NOT NULL);").unwrap();
        let tries = || conn.query_row("SELECT tries FROM retro_failures", [], |r| r.get::<_, i64>(0)).unwrap();
        note_failure(&dir, &file, now_ms(), "el ayudante retro tardó más de 300 s");
        note_failure(&dir, &file, now_ms() - 5_000, "el mismo intento: ya lo anotó el ayudante");
        assert_eq!(tries(), 1);
        let (now, min) = (now_ms(), 60_000);
        assert!(!Memory::open(&dir).pending(&file, now) && Memory::open(&dir).pending(&file, now + 11 * min));
        note_failure(&dir, &file, now + min, "otra vez");
        assert_eq!(tries(), 2);
        assert!(!Memory::open(&dir).pending(&file, now + 30 * min) && Memory::open(&dir).pending(&file, now + 61 * min));
        set(r#"{"lessons":[],"upto":{"n":9}}"#);
        assert!(!Memory::open(&dir).pending(&file, now + 61 * min), "ya salió");
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn una_a_la_vez_y_sin_repetir() {
        let mut q = Queue::default();
        assert!(q.push(job("r1", "C:\\s\\a.jsonl", false)), "la primera lanza al trabajador");
        assert!(!q.push(job("r2", "C:\\s\\b.jsonl", false)), "ya hay trabajador");
        assert!(!q.push(job("r1", "c:/s/A.jsonl", false)), "la misma sesión (otra forma de la ruta) no se repite");
        assert_eq!(q.pending.len(), 2);

        assert_eq!(q.next().unwrap().session_file, "C:\\s\\a.jsonl");
        // Mientras corre `a`, la conversación siguió y volvió a terminar: sí entra (detrás).
        q.push(job("r1", "C:\\s\\a.jsonl", false));
        // La pide el usuario: va primero y queda forzada.
        q.push(job("r3", "C:\\s\\c.jsonl", true));
        let v = q.views();
        assert_eq!(v.iter().map(|j| (j.session_file.as_str(), j.state)).collect::<Vec<_>>(), vec![
            ("C:\\s\\a.jsonl", "running"),
            ("C:\\s\\c.jsonl", "queued"),
            ("C:\\s\\b.jsonl", "queued"),
            ("C:\\s\\a.jsonl", "queued"),
        ]);
        // Pedir de nuevo una pendiente sin forzar no le quita lo forzado; forzarla sí se lo pone.
        q.push(job("r2", "C:\\s\\b.jsonl", true));
        assert!(q.pending.iter().find(|j| j.session_file.ends_with("b.jsonl")).unwrap().force);

        let order: Vec<_> = std::iter::from_fn(|| q.next()).map(|j| j.session_file).collect();
        assert_eq!(order, vec!["C:\\s\\c.jsonl", "C:\\s\\b.jsonl", "C:\\s\\a.jsonl"]);
        assert!(!q.worker && q.running.is_none(), "sin pendientes el trabajador termina");
        assert!(q.push(job("r4", "C:\\s\\d.jsonl", false)), "y la siguiente lanza otro");
    }
}
