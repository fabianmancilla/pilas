//! Pool de procesos Pi (docs/PLAN-PROYECTOS.md §2 y §4).
//!
//! Una ejecución = una sesión de Pi = como máximo un proceso. El proceso es desechable (se apaga
//! por inactividad y se reanuda con `--session <archivo>`); la sesión no.
//!
//! - Cola con límite de ejecuciones activas (`max_active`; F1 = 1).
//! - Interpreta los eventos (runs.rs) → estados (model.rs, aplicados por db.rs), actividad y avisos.
//! - Recupera caídas a mitad de turno con la misma sesión (máx. `recover_max` en `recover_window`).
//! - Es el dueño del estado aunque la ventana esté cerrada: la UI solo recibe `AppEvent`s.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex, MutexGuard, Weak},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    admission::{self, Slot},
    attachments::{self, Outgoing},
    changes,
    broker::{Ask, Broker, Grant, Limits, Outcome, Owner, Resource, TurnUse},
    db::{Db, Denied, InboxItem, NewInbox, NewRun, Run, RunPatch, Task, R},
    embed::EmbedService,
    model::{RunEvent, RunState, TaskEvent, TaskStatus},
    retro::{RetroDeps, RetroJobView, RetroQueue, SWEEP_EVERY, SWEEP_MIN_AGE},
    proc::{ok_or_error, Handlers, PiProc, SessionArg, SpawnSpec, GONE, SILENT},
    runs::{asked, clip, is_turn_record, queued_of, BackgroundItem, Dialog, Effect, Queued, Tracker, SUBAGENTS_KEY},
    telegram::FROM_PHONE,
};

/// Red de seguridad del repartidor: un turno que el guardián nunca soltó se libera solo.
const TURN_TTL_MODEL: Duration = Duration::from_secs(15 * 60);
const TURN_TTL_DESKTOP: Duration = Duration::from_secs(60 * 60);
/// Un archivo se toma solo mientras se escribe (milisegundos): más de esto es un proceso trabado.
const TURN_TTL_FILE: Duration = Duration::from_secs(2 * 60);
/// Cuánto se espera a que el motor suelte su fila (`clear_queue`, contesta al momento si está vivo).
const QUEUE_WAIT: Duration = Duration::from_secs(5);

/// Con esto empieza un mensaje a una conversación de planeación si la ruta cambió desde lo último que vio.
const ROUTE_NEWS: &str = "(Pilas: la ruta cambió desde lo último que viste; así está ahora)\n";

/// Lo que dice «Reintentar», aquí y en Telegram: lo mismo que la ventana (src/work/api.ts › RETRY_MESSAGE).
pub const RETRY: &str = "El intento anterior falló. Inténtalo de nuevo desde donde te quedaste.";

/// Lo que se le manda a Pi tras recuperar una caída a mitad de turno.
pub const RECOVERY_PROMPT: &str = "[Pilas] El proceso se reinició por una falla. Continúa la tarea desde donde \
quedó; si ya estaba terminada, resume el resultado en dos líneas.";

/// Una tarea que usa ahora el motor local (Equipo › Modelos › «Ahora»).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUser {
    pub run_id: String,
    pub task_id: String,
    pub title: String,
    pub model: String,
}

#[derive(Clone, Debug)]
pub struct PoolConfig {
    pub engine: PathBuf,
    pub agent_dir: PathBuf,
    /// Las sesiones nuevas van a `<sessions_root>/<id-proyecto>/`.
    pub sessions_root: PathBuf,
    pub max_active: usize,
    pub idle_timeout: Duration,
    pub reap_every: Duration,
    pub recover_max: usize,
    pub recover_window: Duration,
    /// Variables para todos los procesos (p. ej. `PILAS_DESKTOP=0`).
    pub extra_env: Vec<(String, String)>,
    /// Repartidor de turnos (broker.rs): los procesos piden turno antes de cada llamada al modelo.
    pub turns: bool,
    pub limits: Limits,
    /// Copias del contenido de antes y de después de cada cambio (changes.rs; `PILAS_CHANGES_DIR`).
    pub changes_dir: PathBuf,
    /// Adjuntos de las tareas (attachments.rs): `<carpeta de Pilas>/adjuntos`, junto a `agent/` y `cambios/`.
    pub attachments_dir: PathBuf,
    /// Un solo modelo de embeddings para todos los procesos (embed.rs, F2.3). `PILAS_EMBED_SHARED=0`
    /// lo apaga: cada proceso carga el suyo, como antes.
    pub shared_embeddings: bool,
    /// Retrospectiva al terminar cada ejecución (retro.rs, F2.4). `PILAS_RETRO=0` la apaga.
    pub retro: bool,
    /// Espera antes de la puesta al día de retrospectivas al abrir Pilas.
    pub retro_catch_up_after: Duration,
    /// Cuidado de la memoria y los skills (tend.rs): primera revisión al abrir Pilas y cada cuánto se repite.
    pub tend_after: Duration,
    pub tend_every: Duration,
    /// Vigilante: cuánto silencio de un proceso que espera al modelo se tolera antes de dar el turno
    /// por perdido (el proveedor se colgó). Con un modelo local, más: cargarlo o prellenar un contexto
    /// largo no manda nada.
    pub stall_timeout: Duration,
    pub stall_timeout_local: Duration,
    /// Un subagente sin ninguna señal en este tiempo te avisa (no se detiene solo: los sanos también callan).
    pub quiet_notice: Duration,
    /// Cuánto se espera a que algo de fondo se detenga de verdad antes de ofrecer «Forzar».
    pub stop_grace: Duration,
    /// Cuánto se espera a que el motor cierre el turno que se corta (lo hace en menos de 10 s) antes de cerrar su proceso.
    pub cut_timeout: Duration,
    /// Cuánto se espera a que el motor acepte el mensaje con que arranca un turno. Largo: en una conversación llena, Pi primero
    /// la resume, y con un modelo lento eso pasa del minuto.
    pub accept_timeout: Duration,
    /// Los permisos no vencen: una tarea que lleva este rato esperando tu respuesta, sin nada corriendo, le
    /// presta su lugar a las que hacen cola. Al contestar sigue de inmediato, aunque pase del límite.
    pub ask_grace: Duration,
}

impl PoolConfig {
    pub fn new(engine: PathBuf, agent_dir: PathBuf) -> Self {
        PoolConfig {
            sessions_root: agent_dir.join("sessions"),
            changes_dir: agent_dir.parent().unwrap_or(&agent_dir).join("cambios"),
            attachments_dir: crate::attachments::root(&agent_dir),
            engine,
            agent_dir,
            // UX-PROYECTOS: límite global 4 (cada proceso pesa ~0.7 GB). Ajustable en Ajustes.
            max_active: 4,
            idle_timeout: Duration::from_secs(10 * 60),
            reap_every: Duration::from_secs(30),
            recover_max: 3,
            recover_window: Duration::from_secs(120),
            extra_env: Vec::new(),
            turns: true,
            limits: Limits::default(),
            shared_embeddings: std::env::var("PILAS_EMBED_SHARED").map(|v| v != "0").unwrap_or(true),
            // En pruebas, apagada salvo que la prueba la pida: muchas usan el agente real (su memoria).
            retro: !cfg!(test) && std::env::var("PILAS_RETRO").map(|v| v != "0").unwrap_or(true),
            retro_catch_up_after: Duration::from_secs(90),
            // Después de la puesta al día de retrospectivas.
            tend_after: Duration::from_secs(10 * 60),
            tend_every: Duration::from_secs(30 * 60),
            stall_timeout: Duration::from_secs(5 * 60),
            stall_timeout_local: Duration::from_secs(15 * 60),
            quiet_notice: Duration::from_secs(10 * 60),
            stop_grace: Duration::from_secs(8),
            cut_timeout: Duration::from_secs(12),
            accept_timeout: Duration::from_secs(10 * 60),
            ask_grace: Duration::from_secs(5 * 60),
        }
    }
}

/// Lo que la UI recibe (un solo canal para todo).
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AppEvent {
    /// Registro crudo de Pi, solo de ejecuciones adjuntas (la tarea abierta).
    RunEvent { run_id: String, data: Value },
    /// Latido de cualquier ejecución viva: cuánto lleva su proceso sin mandar nada. La ventana lo usa
    /// para decir «sin novedad 1:40» (y ofrecer Reintentar/Detener) antes de que el vigilante la falle.
    RunPulse { run_id: String, idle_ms: u64 },
    /// Lo que corre de fondo en una ejecución (subagentes y comandos), de todas y no solo de la abierta:
    /// «En marcha» lo enseña y lo detiene desde cualquier pantalla. Vacío: ya no hay nada.
    BackgroundChanged { run_id: String, items: Vec<BackgroundItem> },
    RunStderr { run_id: String, line: String },
    RunProcess { run_id: String, pid: u32, alive: bool, code: Option<i32> },
    RunChanged { run: Run },
    /// Lo que una ejecución no alcanzó a leer (la detuviste, falló, se cayó, la sacaste de la cola): vuelve a la caja de su
    /// conversación, como lo escribiste y con su bloque de adjuntos. `resend`: ni empezó con ello; reintentar es mandarlo.
    Unread { run_id: String, task_id: String, texts: Vec<String>, resend: bool },
    TaskChanged { task: Task },
    /// Eliminaste una tarea (`task_delete`): la ventana la quita de todas partes.
    TaskDeleted { task_id: String, project_id: String },
    /// Una conversación eliminó una tarea (operate.rs): la ventana lo dice, con «Deshacer».
    TaskTrashed { deleted: crate::work::Deleted },
    /// Una conversación creó, cambió o archivó un proyecto (operate.rs): la ventana los vuelve a leer.
    ProjectsChanged,
    InboxChanged { item: Option<InboxItem> },
    /// Una ejecución cambió un archivo (Tarea › Cambios: `run_changes`).
    ChangesChanged { run_id: String },
    /// `max_active`: límite global (Ajustes). `turns`: modelos, modelo local y escritorio en uso o
    /// con fila (broker.rs).
    PoolChanged { active: usize, queued: usize, live: usize, max_active: usize, turns: Vec<TurnUse> },
    /// *Salir* con tareas trabajando: la ventana pregunta antes (tray.rs).
    QuitRequested { active: usize },
    /// Clic en un aviso de Windows (o abrir Pilas después de uno): ir a Inicio y marcar ese aviso.
    AttentionRequested { item_id: Option<String> },
    /// Volviste a Pilas después de un buen rato (presence.rs): «Mientras no estabas» desde `since`.
    Returned { since: i64 },
    /// Pregunta, permiso o falla nuevos con la ventana al frente: los avisa la ventana, no Windows
    /// (inbox.rs).
    Notice { items: Vec<InboxItem> },
    /// Retrospectiva de una conversación (retro.rs): `queued` · `running` · `done` (con lo que dejó en
    /// la memoria) · `error`.
    RetroChanged {
        run_id: String,
        task_id: Option<String>,
        project_id: Option<String>,
        session_file: String,
        state: String,
        result: Option<Value>,
        error: Option<String>,
    },
    /// Cambió una rutina o la pausa de todas (scheduler.rs, bandeja): la vista Rutinas recarga.
    RoutinesChanged { paused: bool },
    /// Cambiaron los modelos de Claude Code que se ofrecen (claude_models.rs): la ventana los vuelve a leer.
    ModelsChanged,
    /// El atajo global (system.rs): la ventana ya está al frente; abre la captura rápida.
    QuickCapture,
    /// Soltaste algo del Explorador sobre la ventana (folders.rs): las carpetas, con su ruta, y
    /// cuántos archivos venían (esos no abren un proyecto).
    FolderDropped { folders: Vec<String>, files: usize },
    /// Una conversación propuso una ruta (F4.3) o la revisión semanal (F4.4): la Ruta del proyecto y
    /// la tarea la muestran.
    ProposalChanged { project_id: String, task_id: String },
}

pub type Sink = Arc<dyn Fn(AppEvent) + Send + Sync>;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PromptMode {
    #[default]
    Prompt,
    /// Corregir el rumbo: se entrega antes de la siguiente llamada al modelo.
    Steer,
    /// Para después: se entrega cuando el agente termina.
    FollowUp,
}

struct Live {
    generation: u64,
    proc: Arc<PiProc>,
    tracker: Tracker,
    last_used: Instant,
    /// Lo último que mandó el proceso (registro o línea de stderr), para el vigilante.
    last_output: Instant,
    /// Igual, sin contar la foto de subagentes: si el modelo del agente principal se cuelga, que un
    /// subagente avance no lo tapa.
    last_main: Instant,
    /// Subagentes de los que ya se avisó que están callados (se vuelve a avisar si hablan y callan).
    quiet_told: HashSet<String>,
    /// El último latido mandado a la ventana (como mucho uno por segundo).
    last_pulse: Instant,
    /// El vigilante ya dio por perdido su turno (se vuelve a vigilar en cuanto mande algo).
    stalled: bool,
    /// Lo apagamos nosotros (inactividad, cierre): su salida no es una caída.
    stopping: bool,
    /// Se está cortando su turno: ese cierre no cuenta, y lo que le escribas mientras tanto espera a que acabe.
    cutting: bool,
    /// Va en camino el mensaje con que arranca, con esto tuyo: si se cae antes de aceptarlo, se encarga `launch`.
    handing: Option<Vec<String>>,
    stderr_tail: VecDeque<String>,
    /// Desde cuándo espera tu respuesta (`None`: no te pide nada).
    asking_since: Option<Instant>,
    /// Para el repartidor: 0 = tus tareas; 1 = rutinas.
    priority: u8,
}

/// El mensaje con que trabaja una ejecución que espera lugar, arranca o se recupera: el motor todavía no lo tiene.
struct Turn {
    message: Outgoing,
    /// Tras una caída: lo que no había leído, para dárselo en cuanto trabaje.
    after: Vec<Queued>,
}

impl Turn {
    /// Trae algo tuyo que no empezó.
    fn resend(&self) -> bool {
        self.message.typed.is_some()
    }

    /// Lo tuyo que lleva.
    fn unread(&self) -> Vec<String> {
        self.message.typed.iter().chain(self.after.iter().map(|q| &q.text)).cloned().collect()
    }
}

#[derive(Default)]
struct Inner {
    live: HashMap<String, Live>,
    queue: VecDeque<String>,
    messages: HashMap<String, Turn>,
    /// Ejecuciones que ocupan un lugar (arrancando, trabajando, esperando, y te necesita hasta `ask_grace`).
    admitted: HashSet<String>,
    attached: HashSet<String>,
    crashes: HashMap<String, Vec<Instant>>,
    generation: u64,
    broker: Broker,
    /// Lo que admission.rs necesita de cada ejecución en cola o trabajando.
    slots: HashMap<String, Slot>,
    /// Límite global de ejecuciones trabajando (Ajustes; empieza en `PoolConfig::max_active`).
    max_active: usize,
    /// Cómo terminó el último proceso de cada ejecución (código y últimas líneas de stderr): el
    /// proceso ya no está cuando `launch` arma el error.
    last_exit: HashMap<String, (Option<i32>, VecDeque<String>)>,
    /// «Planifica conmigo» (F4.3): la ruta que ya vio cada conversación de planeación (hash), por tarea.
    plan_seen: HashMap<String, u64>,
    /// El mensaje que volvió a su caja sin que la ejecución empezara con él, hasta que acepte alguno: es lo que se reintenta.
    unsent: HashMap<String, String>,
    /// Lo que nadie alcanzó a leer cuando Pilas se cerró: vuelve a su caja al abrir la conversación (`attach`).
    left_over: HashMap<String, Vec<String>>,
    /// Se detienen para seguir de inmediato (`stop_with`): otro Detener las saca de aquí y se quedan detenidas.
    going_on: HashSet<String>,
    /// Pilas se está cerrando: ya no empieza nada, y lo que guarda cada ejecución no cambia.
    closing: bool,
}

pub struct HelperCtx {
    pub engine: PathBuf,
    pub agent_dir: PathBuf,
    pub extra_env: Vec<(String, String)>,
    /// Apagado con las retrospectivas (pruebas, `PILAS_RETRO=0`) o al cerrar Pilas.
    pub enabled: bool,
}

pub struct Pool {
    db: Arc<Db>,
    cfg: PoolConfig,
    sink: Sink,
    inner: StdMutex<Inner>,
    me: Weak<Pool>,
    /// Servicio de embeddings compartido (embed.rs): lo arranca el primer proceso que lo necesita.
    embed: Arc<EmbedService>,
    /// Retrospectivas, una a la vez (retro.rs).
    retro: Arc<RetroQueue>,
    /// Operar Pilas desde el chat (operate.rs): se pone después, porque usa el programador de rutinas.
    operator: std::sync::OnceLock<crate::operate::Operator>,
}

impl Pool {
    pub fn new(db: Arc<Db>, cfg: PoolConfig, sink: Sink) -> Arc<Pool> {
        let inner = Inner { broker: Broker::new(cfg.limits.clone()), max_active: cfg.max_active.max(1), ..Default::default() };
        let embed = EmbedService::new(&cfg.engine, cfg.shared_embeddings);
        let retro = RetroQueue::new(RetroDeps {
            db: db.clone(),
            sink: sink.clone(),
            embed: embed.clone(),
            engine: cfg.engine.clone(),
            agent_dir: cfg.agent_dir.clone(),
            extra_env: cfg.extra_env.clone(),
            enabled: cfg.retro,
        });
        let pool = Arc::new_cyclic(|me| Pool { db, cfg, sink, inner: StdMutex::new(inner), me: me.clone(), embed, retro, operator: std::sync::OnceLock::new() });
        pool.recover_after_restart();
        // Retrospectivas que quedaron pendientes (Pilas se cerró antes, o fallaron): sin estorbar el arranque
        // y otra vez cada rato, con Pilas abierta.
        let weak = Arc::downgrade(&pool);
        let delay = pool.cfg.retro_catch_up_after;
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(delay).await;
            let mut min_age = Duration::ZERO; // recién abierta: ninguna conversación sigue viva
            loop {
                let Some(p) = weak.upgrade() else { break };
                if !p.retro.enabled() {
                    break;
                }
                let n = p.retro.catch_up(min_age);
                if n > 0 {
                    eprintln!("[retro] puesta al día: {n} conversaciones por revisar");
                }
                drop(p);
                min_age = SWEEP_MIN_AGE;
                tokio::time::sleep(SWEEP_EVERY).await;
            }
        });
        // La memoria se cuida sola en ratos libres (tend.rs, M6).
        if pool.cfg.retro {
            crate::tend::spawn(Arc::downgrade(&pool), pool.db.clone(), pool.cfg.tend_after, pool.cfg.tend_every);
        }
        let weak = Arc::downgrade(&pool);
        let every = pool.cfg.reap_every;
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(every).await;
                match weak.upgrade() {
                    Some(p) => p.reap(),
                    None => break,
                }
            }
        });
        pool
    }

    // ─────────────────────── API ───────────────────────

    /// Crea la ejecución de una tarea con su primer mensaje y la pone en la cola.
    /// `attach`: la UI la tiene abierta (recibe sus eventos crudos desde el primero).
    pub fn start(&self, input: NewRun, message: &str, attach: bool) -> R<Run> {
        self.start_with(input, Outgoing::from(message), attach)
    }

    /// `start` con adjuntos (attachments.rs): el texto ya trae su bloque de rutas y las imágenes van
    /// dentro del primer mensaje si el modelo las ve.
    pub fn start_with(&self, input: NewRun, message: Outgoing, attach: bool) -> R<Run> {
        // Las imágenes salen de los bloques del texto, como en `prompt_with`: el que volvió a la caja es solo texto.
        let mut message = Outgoing { typed: message.typed, ..attachments::revive(&self.cfg.attachments_dir, message.text.trim()) };
        if message.text.is_empty() {
            return Err("escribe qué debe hacer la ejecución".into());
        }
        let (run, task) = self.db.run_create(&input)?;
        if attach {
            self.attach(&run.id);
        }
        self.emit(AppEvent::TaskChanged { task });
        self.emit(AppEvent::RunChanged { run: run.clone() });
        if input.session_file.is_some() {
            message.typed = Some(message.text.clone()); // continúa una conversación: va tal cual lo escribiste
        }
        self.enqueue(&run.id, Turn { message, after: vec![] });
        self.pump();
        Ok(self.db.run_get(&run.id)?.unwrap_or(run))
    }

    /// La conversación de planeación ya vio esta ruta (su primer mensaje la lleva).
    pub fn plan_seen(&self, task_id: &str, digest: &str) {
        self.lock().plan_seen.insert(task_id.to_string(), text_hash(digest));
    }

    /// En una conversación de planeación, si la ruta cambió desde lo último que vio (aplicaste su
    /// propuesta, moviste un hito…), el mensaje lleva la de ahora con sus ids; si no, va tal cual.
    fn with_route_update(&self, run: &Run, message: &str) -> String {
        let Ok(Some(task)) = self.db.task_get(&run.task_id) else { return message.to_string() };
        if task.kind != "planning" {
            return message.to_string();
        }
        let Ok(digest) = crate::roadmap::route_digest(&self.db, &task.project_id) else { return message.to_string() };
        let hash = text_hash(&digest);
        if self.lock().plan_seen.insert(task.id.clone(), hash) == Some(hash) {
            return message.to_string();
        }
        format!("{ROUTE_NEWS}{digest}\n\n{message}")
    }

    /// Escribirle a una ejecución: corrige o encola si está trabajando; si terminó, la continúa.
    pub async fn prompt(&self, run_id: &str, message: &str, mode: PromptMode) -> R<Run> {
        self.prompt_with(run_id, Outgoing::from(message), mode).await
    }

    /// `prompt` con adjuntos (attachments.rs). Las imágenes salen de los bloques del texto y no de `message.images`: el que
    /// volvió de la fila del motor es solo texto, y puede llevar uno de antes y uno nuevo.
    pub async fn prompt_with(&self, run_id: &str, message: Outgoing, mode: PromptMode) -> R<Run> {
        let text = message.text.trim();
        if text.is_empty() {
            return Err("el mensaje está vacío".into());
        }
        let run = self.db.run_get(run_id)?.ok_or("la ejecución no existe")?;
        let typed = (text != RETRY).then(|| text.to_string());
        // «Reintentar» una que ni empezó con tu mensaje es dárselo otra vez. Si tampoco lo acepta no vuelve: ya está en su caja.
        let again = if typed.is_none() { self.lock().unsent.get(run_id).cloned() } else { None };
        let text = again.as_deref().unwrap_or(text);
        // Nunca leyó nada (no arrancó, o la detuviste antes): esto es lo primero que lee, y lleva lo de la tarea.
        let first = !run.state.is_active() && !text.starts_with('/') && run.session_file.as_deref().is_none_or(|f| crate::sessions::is_blank(Path::new(f)));
        let whole = if first { crate::work::first_again(&self.db, self, &run, typed.as_deref().or(again.as_deref()))? } else { self.with_route_update(&run, text) };
        let mut message = attachments::revive(&self.cfg.attachments_dir, &whole);
        match run.state {
            RunState::Working | RunState::Waiting | RunState::NeedsYou => {
                let proc = self.proc_of(run_id).ok_or("el proceso de esta ejecución no está vivo")?;
                let behavior = if mode == PromptMode::Steer { "steer" } else { "followUp" };
                let vision = self.vision_of(&proc, &message).await;
                let resp = proc.request(attachments::prompt_command(&message, vision, Some(behavior)), Duration::from_secs(30)).await?;
                ok_or_error(&resp)?;
                self.touch(run_id);
                Ok(run)
            }
            RunState::Queued | RunState::Starting => {
                Err("la ejecución está arrancando; escríbele cuando empiece a trabajar".into())
            }
            RunState::Review | RunState::Failed | RunState::Stopped => {
                let (run, task) = self.db.run_apply(run_id, RunEvent::Continue)?;
                self.db.run_update(run_id, &RunPatch { error: Some(None), ..Default::default() })?;
                let n = self.db.inbox_resolve_for_run(run_id, &["review", "question", "failure", "info", "routine"], None, "continuó")?;
                if let Some(task) = task {
                    self.emit(AppEvent::TaskChanged { task });
                }
                if n > 0 {
                    self.emit(AppEvent::InboxChanged { item: None });
                }
                self.emit(AppEvent::RunChanged { run: run.clone() });
                message.typed = typed;
                self.enqueue(run_id, Turn { message, after: vec![] });
                self.pump();
                Ok(self.db.run_get(run_id)?.unwrap_or(run))
            }
            RunState::Closed => Err("esta ejecución ya se cerró; empieza otra".into()),
        }
    }

    /// Detener de verdad: sale de la cola o corta el turno, y lo que no había leído vuelve a su caja (`Unread`). El proceso
    /// queda vivo (se apaga por inactividad).
    pub async fn stop(&self, run_id: &str) -> R<Run> {
        Ok(self.stop_with(run_id, false).await?.0)
    }

    /// Detener. Con `resume` (el botón de la conversación) corta y sigue de inmediato con lo que no había leído, junto en un
    /// mensaje (docs/UX-CONVERSACION.md §16). Devuelve también lo que volvió a la caja.
    pub async fn stop_with(&self, run_id: &str, resume: bool) -> R<(Run, Vec<String>)> {
        let run = self.db.run_get(run_id)?.ok_or("la ejecución no existe")?;
        if !run.state.is_active() {
            // Si se cortaba para seguir, ya no sigue: quien la corta te devuelve lo que falta.
            if !resume {
                self.lock().going_on.remove(run_id);
            }
            return Ok((run, vec![]));
        }
        let (waiting, proc) = self.halt(run_id, resume)?;
        // Si todavía no trabajaba no hay con qué seguir: darle otra vez el mismo mensaje sería no detenerla.
        let may_go_on = resume && waiting.is_none();
        if !may_go_on {
            self.let_go(run_id);
        }
        let resend = waiting.as_ref().is_some_and(Turn::resend);
        let mut unread = waiting.as_ref().map(Turn::unread).unwrap_or_default();
        if let Some(proc) = &proc {
            unread.extend(self.take_unread(run_id, proc).await);
        }
        let go_on = may_go_on && (!unread.is_empty() || proc.as_ref().is_some_and(|p| self.holds(run_id, p)));
        if !go_on {
            self.let_go(run_id);
            unread = self.give_back(run_id, unread, resend);
        }
        if let Some(proc) = &proc {
            let late = self.cut(run_id, proc).await;
            let late = if go_on { late } else { self.give_back(run_id, late, false) };
            unread.splice(0..0, late); // iba antes
            // Con Pi, abortar no toca a los subagentes de fondo (Claude Code sí los detiene): quedarían
            // trabajando en una tarea que ya detuviste.
            for it in self.background_of(run_id) {
                let _ = proc.request(stop_command(&it.id), Duration::from_secs(5)).await;
            }
        }
        let wanted = self.lock().going_on.remove(run_id);
        if go_on {
            if wanted {
                if let Ok(run) = self.prompt(run_id, &unread.join("\n\n"), PromptMode::Prompt).await {
                    return Ok((run, vec![]));
                }
            }
            // Mientras cortaba la detuviste otra vez, le escribiste otra cosa o la cerraste.
            self.let_go(run_id);
            unread = self.give_back(run_id, unread, false);
        }
        let run = self.db.run_get(run_id)?.ok_or("la ejecución no existe")?;
        if run.origin == "routine" && run.state == RunState::Closed {
            self.retire(run_id);
        }
        self.emit_pool();
        Ok((run, unread))
    }

    /// «Detenida», ya: lo demás espera al motor. Sale de la cola y devuelve el mensaje que todavía no recibía y el proceso al
    /// que hay que cortarle el turno (ninguno si apenas esperaba lugar: si vive, es de antes). `resume`: es para seguir.
    fn halt(&self, run_id: &str, resume: bool) -> R<(Option<Turn>, Option<Arc<PiProc>>)> {
        let left = {
            let mut guard = self.lock();
            // Con el candado: lo que le escribas en cuanto diga «Detenida» ya no es de lo que se detuvo.
            self.db.run_apply(run_id, RunEvent::Stop)?;
            let i = &mut *guard;
            if resume {
                i.going_on.insert(run_id.to_string());
            }
            let queued = i.queue.iter().position(|id| id == run_id).and_then(|k| i.queue.remove(k)).is_some();
            let proc = i.live.get_mut(run_id).filter(|l| !queued && !l.stopping).map(|l| {
                l.cutting = true;
                l.proc.clone()
            });
            (i.messages.remove(run_id), proc)
        };
        let run = self.db.run_update(run_id, &RunPatch { activity: Some(None), ..Default::default() })?;
        self.expire_dialogs(run_id, "detenida");
        self.emit(AppEvent::RunChanged { run });
        Ok(left)
    }

    /// Ya no trabaja: suelta su lugar y, si era de una rutina, se cierra sin aviso (la detuviste tú; su tarea no se lista).
    fn let_go(&self, run_id: &str) {
        let Ok(Some(run)) = self.db.run_get(run_id) else { return };
        self.after_state(&run);
        if run.origin == "routine" && run.state == RunState::Stopped {
            if let Ok((run, task)) = self.db.routine_run_finish(run_id) {
                self.emit(AppEvent::TaskChanged { task });
                self.emit(AppEvent::RunChanged { run });
            }
        }
    }

    /// Corta el turno en curso y espera a que el motor lo cierre. Si no contesta, cierra su proceso: la conversación se
    /// conserva y el siguiente mensaje arranca otro.
    async fn cut(&self, run_id: &str, proc: &PiProc) -> Vec<String> {
        if proc.request(json!({"type": "abort"}), self.cfg.cut_timeout).await.is_err() {
            self.shut(run_id, proc).await;
        }
        // Con el turno cerrado, suelta lo que antes no quiso.
        let late = if self.holds(run_id, proc) { self.take_unread(run_id, proc).await } else { vec![] };
        if let Some(l) = self.lock().live.get_mut(run_id) {
            l.cutting = false;
        }
        self.keep_unread(run_id);
        late
    }

    /// Cierra su proceso, que no contesta, y espera a que salga.
    async fn shut(&self, run_id: &str, proc: &PiProc) {
        if let Some(l) = self.lock().live.get_mut(run_id).filter(|l| l.proc.pid == proc.pid) {
            l.stopping = true;
        }
        proc.kill();
        self.wait_exit(run_id).await;
    }

    /// El proceso recibió la orden de cerrarse: hasta 5 s para que salga.
    async fn wait_exit(&self, run_id: &str) {
        let until = Instant::now() + Duration::from_secs(5);
        while self.lock().live.contains_key(run_id) && Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    // ─────────────────────── Lo que no alcanzó a leer ───────────────────────

    /// ¿Todavía tiene algo tuyo en su fila? Un Claude Code viejo o trabado no lo suelta mientras trabaja.
    fn holds(&self, run_id: &str, proc: &PiProc) -> bool {
        self.lock().live.get(run_id).is_some_and(|l| l.proc.pid == proc.pid && !l.tracker.queue.is_empty())
    }

    /// Saca de la fila del motor lo que no ha leído. Si no contesta, lo último que dijo tener.
    async fn take_unread(&self, run_id: &str, proc: &PiProc) -> Vec<String> {
        let resp = proc.request(json!({"type": "clear_queue"}), QUEUE_WAIT.min(self.cfg.cut_timeout)).await;
        let queue = match resp.as_ref().map(ok_or_error) {
            // Lo que no soltó sigue en `tracker.queue` (lo dijo con `queue_update` antes de contestar): si se cae, `on_exit` lo devuelve.
            Ok(Ok(q)) => queued_of(q),
            _ => self.lock().live.get_mut(run_id).map(|l| std::mem::take(&mut l.tracker.queue)).unwrap_or_default(),
        };
        queue.into_iter().map(|q| q.text).collect()
    }

    /// Lo no leído vuelve a la caja de su conversación. Devuelve los textos como los escribiste.
    fn give_back(&self, run_id: &str, texts: Vec<String>, resend: bool) -> Vec<String> {
        let texts: Vec<String> = texts.iter().map(|t| as_written(t)).filter(|t| !t.is_empty()).collect();
        if let Some(run) = self.db.run_get(run_id).ok().flatten().filter(|_| !texts.is_empty()) {
            let mut i = self.lock();
            // Si alguno llevaba la ruta de su proyecto, no la vio: que la lleve el siguiente.
            i.plan_seen.remove(&run.task_id);
            if resend {
                i.unsent.insert(run_id.to_string(), texts.join("\n\n"));
            }
            drop(i);
            self.emit(AppEvent::Unread { run_id: run.id, task_id: run.task_id, texts: texts.clone(), resend });
        }
        self.keep_unread(run_id);
        texts
    }

    /// Lo mismo, con el mensaje de una ejecución que ni empezó con él.
    fn give_back_turn(&self, run_id: &str, turn: Turn) {
        let resend = turn.resend();
        self.give_back(run_id, turn.unread(), resend);
    }

    /// Guarda con la ejecución lo tuyo que nadie lee todavía (espera lugar, va en camino o en la fila del motor): si Pilas se
    /// cierra, no se pierde (`attach`).
    fn keep_unread(&self, run_id: &str) {
        let i = self.lock();
        // Mientras se corta su turno no se toca: lo que el motor ya soltó todavía no vuelve a ti, o a él si sigue.
        if i.closing || i.live.get(run_id).is_some_and(|l| l.cutting) {
            return;
        }
        let mut texts = i.left_over.get(run_id).cloned().unwrap_or_default();
        texts.extend(i.messages.get(run_id).map(Turn::unread).unwrap_or_default());
        if let Some(l) = i.live.get(run_id) {
            texts.extend(l.handing.iter().flatten().cloned());
            texts.extend(l.tracker.queue.iter().map(|q| q.text.clone()));
        }
        // Con el candado puesto: dos cambios seguidos se guardan en su orden.
        if let Err(e) = self.db.run_keep_unread(run_id, &texts) {
            eprintln!("[pool] no pude guardar lo que falta por leer de {run_id}: {e}");
        }
    }

    /// Tras una caída, lo que no había leído vuelve a su fila. Si mientras tanto la detuviste, o no lo acepta, vuelve a ti.
    async fn requeue(&self, run_id: &str, unread: Vec<Queued>) {
        let mut back = Vec::new();
        for q in unread {
            let works = self.db.run_get(run_id).ok().flatten().is_some_and(|r| r.state.is_active());
            let mode = if q.steer { PromptMode::Steer } else { PromptMode::FollowUp };
            if !works || self.prompt(run_id, &q.text, mode).await.is_err() {
                back.push(q.text);
            }
        }
        self.give_back(run_id, back, false);
    }

    /// Aceptar (→ tarea hecha) o descartar (→ siguiente): cierra la ejecución y apaga su proceso.
    pub fn close(&self, run_id: &str, accept: bool) -> R<(Run, Task)> {
        let ev = if accept { TaskEvent::Accept } else { TaskEvent::Discard };
        let (run, task) = self.db.run_close(run_id, ev)?;
        let why = if accept { "aceptada" } else { "descartada" };
        let n = self.db.inbox_resolve_for_run(run_id, &["review", "question", "failure", "info", "routine"], None, why)?;
        self.emit(AppEvent::TaskChanged { task: task.clone() });
        self.emit(AppEvent::RunChanged { run: run.clone() });
        if n > 0 {
            self.emit(AppEvent::InboxChanged { item: None });
        }
        self.retire(run_id);
        Ok((run, task))
    }

    /// Deshacer el cierre (`close`, o mover la tarea a Hecha o a Archivadas): la ejecución y su tarea vuelven a como estaban
    /// y sus avisos se abren otra vez. El proceso ya se apagó; se reanuda solo si le escribes. `position`: su lugar de antes.
    pub fn reopen(&self, run_id: &str, position: Option<f64>) -> R<(Run, Task)> {
        let (run, task) = self.db.run_reopen(run_id, position)?;
        let n = self.db.inbox_reopen_for_run(run_id, "aceptada")? + self.db.inbox_reopen_for_run(run_id, "tarea movida")?;
        self.emit(AppEvent::TaskChanged { task: task.clone() });
        self.emit(AppEvent::RunChanged { run: run.clone() });
        if n > 0 {
            self.emit(AppEvent::InboxChanged { item: None });
        }
        Ok((run, task))
    }

    /// Quitar un aviso de Inicio (la «×»): la ventana se entera al momento.
    pub fn resolve_inbox(&self, id: &str, resolution: &str) -> R<bool> {
        let done = self.db.inbox_resolve(id, resolution)?;
        if done {
            self.emit(AppEvent::InboxChanged { item: None });
        }
        Ok(done)
    }

    /// Deshacer la «×»: el aviso vuelve a Inicio. Sale como `item: None` para que no vuelva a avisar en Windows.
    pub fn reopen_inbox(&self, id: &str) -> R<bool> {
        let done = self.db.inbox_reopen(id)?;
        if done {
            self.emit(AppEvent::InboxChanged { item: None });
        }
        Ok(done)
    }

    /// La tarea se movió a mano: sus ejecuciones terminadas pero abiertas se cierran (sus avisos
    /// se resuelven y su proceso se apaga). La conversación queda para verla o continuarla.
    pub fn close_finished_of_task(&self, task_id: &str, why: &str) -> R<usize> {
        let open: Vec<Run> = self
            .db
            .runs_for_task(task_id)?
            .into_iter()
            .filter(|r| matches!(r.state, RunState::Review | RunState::Failed | RunState::Stopped))
            .collect();
        let mut n = 0;
        for r in &open {
            let run = self.db.run_close_only(&r.id)?;
            n += self.db.inbox_resolve_for_run(&r.id, &["review", "question", "failure", "info", "routine"], None, why)?;
            self.emit(AppEvent::RunChanged { run });
            self.retire(&r.id);
        }
        if n > 0 {
            self.emit(AppEvent::InboxChanged { item: None });
        }
        Ok(open.len())
    }

    /// Eliminar una tarea (no mientras trabaja): la borra de la base, apaga lo que quedara de sus
    /// procesos y avisa a la ventana. Devuelve lo borrado para «Deshacer» (`restore_task`).
    pub fn delete_task(&self, task_id: &str) -> R<crate::db::TaskTrash> {
        let trash = self.db.task_delete(task_id)?;
        for r in &trash.run_ids {
            self.retire(r);
            self.lock().attached.remove(r);
        }
        self.emit(AppEvent::TaskDeleted { task_id: trash.task_id.clone(), project_id: trash.project_id.clone() });
        self.emit(AppEvent::InboxChanged { item: None });
        self.emit(AppEvent::ProposalChanged { project_id: trash.project_id.clone(), task_id: trash.task_id.clone() });
        Ok(trash)
    }

    /// «Deshacer» de `delete_task`: vuelve todo como estaba (los procesos se reanudan si le escribes).
    pub fn restore_task(&self, trash: &crate::db::TaskTrash) -> R<Task> {
        let task = self.db.task_restore(trash)?;
        self.emit(AppEvent::TaskChanged { task: task.clone() });
        for r in &trash.run_ids {
            if let Ok(Some(run)) = self.db.run_get(r) {
                self.emit(AppEvent::RunChanged { run });
            }
        }
        self.emit(AppEvent::InboxChanged { item: None });
        self.emit(AppEvent::ProposalChanged { project_id: task.project_id.clone(), task_id: task.id.clone() });
        Ok(task)
    }

    /// Otro intento desde cero (otro modelo, Claude Code…), o que sigue una copia de la conversación (`input.session_file`,
    /// «Otro camino»): cierra lo anterior y arranca otra ejecución.
    pub fn new_attempt(&self, input: NewRun, message: Outgoing) -> R<Run> {
        if message.text.trim().is_empty() {
            return Err("escribe qué debe hacer el nuevo intento".into());
        }
        let previous: Vec<String> = self
            .db
            .runs_for_task(&input.task_id)?
            .into_iter()
            .filter(|r| matches!(r.state, RunState::Review | RunState::Failed | RunState::Stopped))
            .map(|r| r.id)
            .collect();
        let task = self.db.task_new_attempt(&input.task_id)?;
        for id in &previous {
            let _ = self.db.inbox_resolve_for_run(id, &["review", "question", "failure", "info", "routine"], None, "otro intento");
            // La UI también debe saber que se cerraron (si no, las sigue viendo "en revisión").
            if let Ok(Some(run)) = self.db.run_get(id) {
                self.emit(AppEvent::RunChanged { run });
            }
            self.retire(id);
        }
        self.emit(AppEvent::TaskChanged { task });
        self.emit(AppEvent::InboxChanged { item: None });
        self.start_with(input, message, true)
    }

    // ─────────────────────── Revisión: deshacer y volver a aplicar (F2.7) ───────────────────────

    /// Copias de cada versión (`changes.rs`).
    // ─────────────────────── Rutinas (F3) ───────────────────────

    /// La tarea de una corrida de rutina pasa a tus listas («Crear tarea» o seguir su conversación);
    /// su aviso se resuelve con `why`. `status`: a dónde va (Siguiente con «Crear tarea»).
    pub fn promote_routine_task(&self, task_id: &str, status: Option<TaskStatus>, why: &str) -> R<Task> {
        let task = self.db.task_promote(task_id, status)?;
        let mut n = 0;
        for r in self.db.runs_for_task(task_id)? {
            n += self.db.inbox_resolve_for_run(&r.id, &["routine"], None, why)?;
        }
        self.emit(AppEvent::TaskChanged { task: task.clone() });
        if n > 0 {
            self.emit(AppEvent::InboxChanged { item: None });
        }
        Ok(task)
    }

    /// Una rutina no pudo ni empezar (p. ej. su carpeta ya no existe): su aviso dice por qué.
    pub fn routine_failed_to_start(&self, routine: &crate::db::Routine, error: &str) {
        if let Ok(old) = self.db.routine_open_notices(&routine.id) {
            for n in &old {
                let _ = self.db.inbox_resolve(&n.id, "reemplazado");
            }
        }
        let payload = json!({"routineId": routine.id, "outcome": "failed", "denied": [], "file": null});
        match self.db.inbox_add(&NewInbox {
            kind: "routine".into(),
            run_id: None,
            title: routine.title.clone(),
            body: format!("No pudo empezar: {error}"),
            payload: Some(payload),
        }) {
            Ok(item) => self.emit(AppEvent::InboxChanged { item: Some(item) }),
            Err(e) => eprintln!("[rutinas] aviso: {e}"),
        }
    }

    /// Para quien no es el pool (programador, bandeja): mandar un evento a la ventana.
    pub fn announce(&self, e: AppEvent) {
        self.emit(e);
    }

    pub fn set_operator(&self, o: crate::operate::Operator) {
        let _ = self.operator.set(o);
    }

    /// Aplicaste o descartaste una propuesta: si venía de una rutina (la revisión semanal) y a su
    /// corrida ya no le quedan abiertas, su aviso en Inicio se va.
    pub fn proposal_resolved(&self, p: &crate::roadmap::Proposal) {
        if !self.db.proposals_list(None, Some(&p.task_id), true).is_ok_and(|open| open.is_empty()) {
            return;
        }
        if let Ok(n) = self.db.inbox_resolve_for_run(&p.run_id, &["routine"], None, "revisada") {
            if n > 0 {
                self.emit(AppEvent::InboxChanged { item: None });
            }
        }
    }

    /// Resolver los avisos abiertos de una rutina (p. ej. «permitido» al repetirla con permisos).
    pub fn resolve_routine_notices(&self, routine_id: &str, why: &str) {
        let Ok(open) = self.db.routine_open_notices(routine_id) else { return };
        for n in &open {
            let _ = self.db.inbox_resolve(&n.id, why);
        }
        if !open.is_empty() {
            self.emit(AppEvent::InboxChanged { item: None });
        }
    }

    pub fn changes_dir(&self) -> &Path {
        &self.cfg.changes_dir
    }

    /// Adjuntos de las tareas (attachments.rs): `<carpeta de Pilas>/adjuntos`, junto a `agent/`.
    pub fn attachments_dir(&self) -> PathBuf {
        self.cfg.attachments_dir.clone()
    }

    /// Deshace (o vuelve a aplicar, si `redo`) lo que una ejecución cambió en sus archivos (o solo en
    /// `keys`). Cada archivo se cambia cuando nadie lo está escribiendo: si una tarea tiene su turno,
    /// espera a que lo suelte (hasta 10 s), y mientras Pilas lo cambia tiene el candado del
    /// repartidor, así que nadie recibe ese turno a medias.
    pub async fn revert_changes(&self, run_id: &str, keys: Option<&[String]>, redo: bool) -> R<changes::RevertReport> {
        let run = self.db.run_get(run_id)?.ok_or("la ejecución no existe")?;
        if run.state.is_active() {
            return Err(format!("el intento {} sigue trabajando: espera a que termine o detenlo", run.attempt));
        }
        let mut report = changes::RevertReport::default();
        let mut touched: Vec<String> = Vec::new();
        for f in self.db.changes_for_run(run_id)?.iter().filter(|f| keys.is_none_or(|k| k.contains(&f.key))) {
            let resource = Resource::File(f.key.clone());
            let deadline = Instant::now() + Duration::from_secs(10);
            let outcome = loop {
                {
                    let i = self.lock();
                    if i.broker.holder_of(&resource).is_none() {
                        break changes::revert_file(&self.db, &self.cfg.changes_dir, run_id, &f.key, redo);
                    }
                }
                if Instant::now() > deadline {
                    break Err("otra tarea lo está escribiendo; inténtalo en un momento".to_string());
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            };
            match outcome {
                Ok(r) if r.changed => {
                    report.done.push(r.path);
                    touched.push(f.key.clone());
                }
                Ok(_) => {}
                Err(why) => report.skipped.push(changes::Skipped { path: f.path.clone(), why }),
            }
        }
        self.notify_changes(&touched);
        Ok(report)
    }

    /// Deshace lo que cambiaron todos los intentos de una tarea, del último al primero (*Descartar* y
    /// *Otro intento* desde cero).
    pub async fn revert_task(&self, task_id: &str) -> R<changes::RevertReport> {
        let mut report = changes::RevertReport::default();
        for r in self.db.runs_for_task(task_id)?.iter().rev().filter(|r| !r.state.is_active()) {
            report.merge(self.revert_changes(&r.id, None, false).await?);
        }
        Ok(report)
    }

    /// *Quedarme con este intento*: la carpeta queda con sus cambios. Deshace los de los demás intentos
    /// (del último al primero) salvo aquellos sobre los que se construyó (si no empezó desde cero, el
    /// anterior, y así hacia atrás), y vuelve a aplicar esos y los suyos (del primero al último).
    pub async fn keep_attempt(&self, run_id: &str) -> R<changes::RevertReport> {
        let run = self.db.run_get(run_id)?.ok_or("la ejecución no existe")?;
        let runs = self.db.runs_for_task(&run.task_id)?;
        if let Some(busy) = runs.iter().find(|r| r.state.is_active()) {
            return Err(format!("el intento {} sigue trabajando: espera a que termine o detenlo", busy.attempt));
        }
        let mut keep = vec![run.attempt];
        let mut cur = &run;
        while !cur.from_scratch {
            let Some(prev) = runs.iter().filter(|r| r.attempt < cur.attempt).max_by_key(|r| r.attempt) else { break };
            keep.push(prev.attempt);
            cur = prev;
        }
        let mut report = changes::RevertReport::default();
        for r in runs.iter().rev().filter(|r| !keep.contains(&r.attempt)) {
            report.merge(self.revert_changes(&r.id, None, false).await?);
        }
        for r in runs.iter().filter(|r| keep.contains(&r.attempt)) {
            report.merge(self.revert_changes(&r.id, None, true).await?);
        }
        Ok(report)
    }

    /// ¿La carpeta está sin cambios de los intentos de esta tarea? (todos deshechos, o no cambiaron nada)
    pub fn task_is_clean(&self, task_id: &str) -> bool {
        let Ok(runs) = self.db.runs_for_task(task_id) else { return false };
        runs.iter().all(|r| {
            let Ok(mut files) = self.db.changes_for_run(&r.id) else { return false };
            self.db.review_states(&self.cfg.changes_dir, &r.id, &mut files);
            files.iter().all(|f| f.state == Some(changes::FileState::Undone))
        })
    }

    /// Avisa a la ventana de cada ejecución que cambió alguno de estos archivos.
    fn notify_changes(&self, keys: &[String]) {
        if keys.is_empty() {
            return;
        }
        for run_id in self.db.runs_touching(keys).unwrap_or_default() {
            self.emit(AppEvent::ChangesChanged { run_id });
        }
    }

    /// Responder un diálogo (permiso o pregunta). `reply`: `{value}`, `{confirmed}` o `{cancelled: true}`.
    pub async fn reply_dialog(&self, run_id: &str, dialog_id: &str, reply: &Value) -> R<()> {
        let proc = self.proc_of(run_id).ok_or("el proceso ya no está vivo: el diálogo caducó")?;
        let mut rec = serde_json::Map::new();
        rec.insert("type".into(), json!("extension_ui_response"));
        rec.insert("id".into(), json!(dialog_id));
        if let Some(obj) = reply.as_object() {
            for (k, v) in obj {
                if k != "type" && k != "id" {
                    rec.insert(k.clone(), v.clone());
                }
            }
        }
        proc.send(&Value::Object(rec)).await?;
        let resolution = match (reply.get("value").and_then(Value::as_str), reply.get("confirmed").and_then(Value::as_bool)) {
            (Some(v), _) => clip(v, 80),
            (None, Some(true)) => "sí".into(),
            (None, Some(false)) => "no".into(),
            _ => "cancelado".into(),
        };
        self.close_dialog(run_id, dialog_id, &resolution);
        Ok(())
    }

    /// Comando RPC directo al proceso de una ejecución (p. ej. `get_messages`, comandos de los
    /// paneles). Si el proceso se apagó por inactividad, lo reanuda sin mandar ningún mensaje.
    // ─────────────────────── «En marcha»: lo que corre de fondo ───────────────────────

    /// Lo vivo de una ejecución (nada si su proceso no corre).
    fn background_of(&self, run_id: &str) -> Vec<BackgroundItem> {
        self.lock().live.get(run_id).map(|l| l.tracker.items().to_vec()).unwrap_or_default()
    }

    /// Lo vivo de todas las ejecuciones: lo pide la ventana al abrirse; después llegan los cambios.
    pub fn background_all(&self) -> HashMap<String, Vec<BackgroundItem>> {
        self.lock().live.iter().filter(|(_, l)| l.tracker.background() > 0).map(|(id, l)| (id.clone(), l.tracker.items().to_vec())).collect()
    }

    fn background_changed(&self, run_id: &str, items: Vec<BackgroundItem>) {
        // El que habló o terminó ya no está callado: su aviso se cierra solo.
        let now = crate::db::now_ms();
        let limit = self.cfg.quiet_notice.as_millis() as i64;
        let back: Vec<String> = {
            let mut i = self.lock();
            let told = match i.live.get_mut(run_id) {
                Some(l) => {
                    let still = |id: &String| items.iter().any(|x| &x.id == id && x.last_at.is_some_and(|t| now - t >= limit));
                    let back: Vec<String> = l.quiet_told.iter().filter(|id| !still(id)).cloned().collect();
                    back.iter().for_each(|id| {
                        l.quiet_told.remove(id);
                    });
                    back
                }
                None => vec![],
            };
            told
        };
        let mut n = 0;
        for id in &back {
            n += self.db.inbox_resolve_quiet(run_id, Some(id), "volvió a dar señales").unwrap_or(0);
        }
        if items.is_empty() {
            n += self.db.inbox_resolve_quiet(run_id, None, "ya no corre").unwrap_or(0);
        }
        if n > 0 {
            self.emit(AppEvent::InboxChanged { item: None });
        }
        self.emit(AppEvent::BackgroundChanged { run_id: run_id.to_string(), items });
    }

    /// Detiene un subagente o comando y **confirma** que dejó de correr (`false`: no contestó, y la ventana
    /// ofrece «Forzar»). No despierta procesos: si el de la tarea ya no corre, tampoco lo suyo.
    pub async fn background_stop(&self, run_id: &str, id: &str) -> R<bool> {
        if id.is_empty() || id.chars().any(char::is_whitespace) {
            return Err("ese proceso no existe".into());
        }
        let gone = || !self.background_of(run_id).iter().any(|x| x.id == id);
        let Some(proc) = self.proc_of(run_id) else { return Ok(true) };
        if gone() {
            return Ok(true);
        }
        let until = Instant::now() + self.cfg.stop_grace;
        let me = self.arc();
        let cmd = stop_command(id);
        let grace = self.cfg.stop_grace;
        // La respuesta no basta: Pi contesta «bien» aunque el subagente siga. Manda la foto.
        tauri::async_runtime::spawn(async move {
            let _ = proc.request(cmd, grace).await;
            drop(me);
        });
        while Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(80)).await;
            if gone() {
                return Ok(true);
            }
        }
        Ok(gone())
    }

    /// «Forzar»: algo de esta tarea no contesta. Cierra **solo** su proceso (con todo lo que lanzó); la
    /// conversación se conserva y el siguiente mensaje la retoma. Antes le da 3 s para anotar lo que
    /// estaba vivo como detenido.
    pub async fn force(&self, run_id: &str) -> R<Run> {
        let run = self.db.run_get(run_id)?.ok_or("la ejecución no existe")?;
        let Some(proc) = self.proc_of(run_id) else { return self.stop(run_id).await };
        let waiting = if run.state.is_active() { self.halt(run_id, false)?.0 } else { None };
        let _ = proc.request(json!({"type": "prompt", "message": "/pilas-forzar"}), Duration::from_secs(3)).await;
        if let Some(l) = self.lock().live.get_mut(run_id) {
            l.stopping = true;
            l.tracker.clear_items();
        }
        proc.kill();
        let run = self.db.run_update(&run.id, &RunPatch { activity: Some(None), ..Default::default() })?;
        self.emit(AppEvent::RunChanged { run: run.clone() });
        self.after_state(&run);
        if let Some(t) = waiting {
            self.give_back_turn(run_id, t);
        }
        self.wait_exit(run_id).await;
        self.emit_pool();
        Ok(run)
    }

    /// Vigila a cada subagente por separado (`watch_stalls` solo mira al agente principal): uno que lleva
    /// `quiet_notice` sin señales te avisa. No lo detiene. No cuentan los comandos (un servidor calla
    /// horas y está bien), los que esperan lugar ni las tareas que esperan tu respuesta.
    fn watch_quiet(&self) {
        let now = crate::db::now_ms();
        let limit = self.cfg.quiet_notice.as_millis() as i64;
        let quiet: Vec<(String, BackgroundItem)> = {
            let mut i = self.lock();
            let mut out = Vec::new();
            for (run_id, l) in i.live.iter_mut().filter(|(_, l)| !l.stopping && l.tracker.open_dialogs.is_empty()) {
                for it in l.tracker.items() {
                    let silent = !it.is_command() && it.status == "running" && it.last_at.is_some_and(|t| now - t >= limit);
                    if silent && l.quiet_told.insert(it.id.clone()) {
                        out.push((run_id.clone(), it.clone()));
                    }
                }
            }
            out
        };
        for (run_id, it) in quiet {
            let min = (now - it.last_at.unwrap_or(now)) / 60_000;
            let what = it.description.as_deref().or(it.label.as_deref()).unwrap_or("Un subagente");
            let body = format!("«{}» lleva {} sin novedad. Ábrela para ver qué hace o detenerlo.", clip(what, 120), if min == 1 { "1 min".into() } else { format!("{min} min") });
            let title = self.task_title(&run_id).unwrap_or_else(|| "Ejecución".into());
            match self.db.inbox_add(&NewInbox { kind: "info".into(), run_id: Some(run_id), title, body, payload: Some(json!({"quiet": it.id})) }) {
                Ok(item) => self.emit(AppEvent::InboxChanged { item: Some(item) }),
                Err(e) => eprintln!("[pool] aviso: {e}"),
            }
        }
    }

    pub async fn rpc(&self, run_id: &str, command: Value, timeout: Duration) -> R<Value> {
        let proc = self.wake(run_id).await?;
        let resp = proc.request(command, timeout).await?;
        self.touch(run_id);
        Ok(resp)
    }

    /// Proceso vivo de una ejecución abierta que ya arrancó alguna vez (revisión, falló, detenida,
    /// o trabajando). Las que están en cola o arrancando esperan su turno; las cerradas no se reabren.
    async fn wake(&self, run_id: &str) -> R<Arc<PiProc>> {
        if let Some(p) = self.proc_of(run_id) {
            return Ok(p);
        }
        let run = self.db.run_get(run_id)?.ok_or("la ejecución no existe")?;
        match run.state {
            RunState::Queued | RunState::Starting => return Err("la ejecución está arrancando".into()),
            RunState::Closed => return Err("esta ejecución ya se cerró".into()),
            _ if run.session_file.is_none() => return Err("la ejecución todavía no tiene conversación".into()),
            _ => {}
        }
        let proc = self.spawn_for(&run)?;
        // Listo cuando responde (Pi tarda ~2 s en arrancar).
        let st = proc.request(json!({"type": "get_state"}), Duration::from_secs(90)).await?;
        ok_or_error(&st)?;
        Ok(proc)
    }

    /// Tarea sin memoria (M7): los procesos vivos de la tarea lo aplican ya (`/pilas-memory`); los que
    /// arranquen después lo reciben como `PILAS_MEMORY=0` (`spawn_for`). No despierta a nadie.
    pub async fn memory_mode(&self, task_id: &str, off: bool) -> R<()> {
        for run in self.db.runs_for_task(task_id)? {
            if let Some(proc) = self.proc_of(&run.id) {
                let cmd = format!("/pilas-memory {}", if off { "off" } else { "on" });
                let resp = proc.request(json!({"type": "prompt", "message": cmd}), Duration::from_secs(30)).await?;
                ok_or_error(&resp)?;
            }
        }
        Ok(())
    }

    /// El razonamiento que hay que pedirle al proceso de `run`: el del intento; si no, el del agente; si no
    /// (y es un CLI, que no lee `modelThinkingLevels`), el guardado para ese CLI. `None` = el que ya puso Pi.
    fn thinking_of(&self, run: &Run, worker: &crate::worker::Worker) -> Option<String> {
        run.thinking
            .clone()
            .or_else(|| worker.agent_thinking())
            .or_else(|| worker.cli_key().and_then(|k| crate::pi::thinking_setting(&self.cfg.agent_dir, &k)))
    }

    /// Modelo y permisos de una ejecución: se guardan (valen al reanudar) y, si el proceso está
    /// vivo, se aplican ya. `thinking`: el razonamiento (`""` = volver al del modelo); con otro modelo y
    /// sin nivel, vuelve al del modelo nuevo.
    pub async fn set_options(&self, run_id: &str, model: Option<String>, permission_mode: Option<String>, thinking: Option<String>) -> R<Run> {
        if let Some(m) = &permission_mode {
            if !["seguro", "estricto", "auto", "mirar"].contains(&m.as_str()) {
                return Err(format!("modo de permisos desconocido: {m}"));
            }
        }
        let (provider, model_id) = match model.as_deref() {
            Some(m) => {
                let (p, id) = m.split_once('/').filter(|(p, id)| !p.is_empty() && !id.is_empty()).ok_or_else(|| format!("modelo inválido: {m}"))?;
                (Some(p.to_string()), Some(id.to_string()))
            }
            None => (None, None),
        };
        let special = |m: Option<&str>| m.is_some_and(crate::worker::not_pi_model);
        let before = self.db.run_get(run_id)?.ok_or("la ejecución no existe")?;
        // Lo que no se podrá lanzar se dice ya (no al reanudar, a veces en una rutina desatendida).
        if model.is_some() && model != before.model {
            let mut probe = before.clone();
            probe.model = model.clone();
            match self.worker_of(&probe)? {
                crate::worker::Worker::Claude { .. } if crate::pi::claude_bin().is_none() => {
                    return Err("no encontré Claude Code (el comando `claude`) en esta PC".into());
                }
                crate::worker::Worker::Codex { .. } if crate::codex::codex_bin().is_none() => {
                    return Err("no encontré Codex (el comando `codex`) en esta PC".into());
                }
                _ => {}
            }
        }
        // Cambiar a (o desde) un agente o Claude Code cambia el proceso entero, no solo el modelo: el
        // vivo se apaga y el siguiente mensaje arranca el nuevo con la misma conversación.
        let swap = model.is_some() && model != before.model && (special(model.as_deref()) || special(before.model.as_deref()));
        if swap && self.proc_of(run_id).is_some() {
            if before.state.is_active() {
                return Err("cambia quién lo hace cuando termine lo que está haciendo".into());
            }
            self.retire(run_id);
        }
        let model_changed = model.is_some() && model != before.model;
        // Lo que queda guardado: con otro modelo y sin nivel, el del modelo nuevo (el nivel era del anterior).
        let new_thinking: Option<Option<String>> = match thinking.as_deref() {
            Some(t) => Some(crate::db::thinking_level(Some(t))?),
            None if model_changed => Some(None),
            None => None,
        };
        if let Some(proc) = self.proc_of(run_id) {
            if let (Some(p), Some(id)) = (&provider, &model_id) {
                let resp = proc.request(json!({"type": "set_model", "provider": p, "modelId": id}), Duration::from_secs(30)).await?;
                ok_or_error(&resp)?;
            }
            if let Some(level) = &new_thinking {
                let mut probe = before.clone();
                if model.is_some() {
                    probe.model = model.clone();
                }
                probe.thinking = level.clone();
                let worker = self.worker_of(&probe)?;
                match self.thinking_of(&probe, &worker) {
                    Some(l) => {
                        let resp = proc.request(json!({"type": "set_thinking_level", "level": l}), Duration::from_secs(15)).await?;
                        ok_or_error(&resp)?;
                    }
                    // Volver al del modelo: Pi lo pone de nuevo al elegir el modelo (aunque sea el mismo).
                    None if level.is_none() && !model_changed => {
                        if let Some((p, id)) = worker.pi_model().and_then(|m| m.split_once('/')) {
                            let resp = proc.request(json!({"type": "set_model", "provider": p, "modelId": id}), Duration::from_secs(30)).await?;
                            ok_or_error(&resp)?;
                        } else if worker.cli_key().is_some() {
                            // Un CLI sin nivel guardado: que decida él.
                            let resp = proc.request(json!({"type": "set_thinking_level", "level": "auto"}), Duration::from_secs(15)).await?;
                            ok_or_error(&resp)?;
                        }
                    }
                    None => {}
                }
            }
            if let Some(m) = &permission_mode {
                // Solo esta conversación: el modo global es el de Ajustes (permissions.json).
                let resp = proc.request(json!({"type": "prompt", "message": format!("/pilas-permissions {m} --sesion")}), Duration::from_secs(30)).await?;
                ok_or_error(&resp)?;
            }
            self.touch(run_id);
        }
        let run = self.db.run_update(run_id, &RunPatch { model, permission_mode, thinking: new_thinking, ..Default::default() })?;
        self.emit(AppEvent::RunChanged { run: run.clone() });
        // En cola con otro trabajador: su lugar (modelo local o no) se recalcula.
        if self.lock().queue.iter().any(|id| id == run_id) {
            self.reconsider();
        }
        Ok(run)
    }

    /// El modelo local de una ejecución admitida, si hay alguna (el banco de pruebas de agentes no
    /// carga otro modelo local a la vez).
    pub fn local_in_use(&self) -> Option<String> {
        let ids: Vec<String> = {
            let i = self.lock();
            i.admitted.iter().filter(|id| i.slots.get(*id).is_some_and(|s| s.local)).cloned().collect()
        };
        ids.into_iter().find_map(|id| {
            let run = self.db.run_get(&id).ok().flatten()?;
            self.worker_of(&run).ok()?.pi_model().map(String::from).or(Some("un modelo local".into()))
        })
    }

    /// Las tareas que trabajan ahora con un modelo del motor local de Pilas (`local/…`).
    pub fn local_users(&self) -> Vec<LocalUser> {
        let ids: Vec<String> = {
            let i = self.lock();
            i.admitted.iter().filter(|id| i.slots.get(*id).is_some_and(|s| s.local)).cloned().collect()
        };
        ids.into_iter()
            .filter_map(|id| {
                let run = self.db.run_get(&id).ok().flatten()?;
                let model = self.worker_of(&run).ok()?.pi_model()?.to_string();
                if !model.starts_with("local/") {
                    return None;
                }
                let title = self.db.task_get(&run.task_id).ok().flatten().map(|t| t.title).unwrap_or_default();
                Some(LocalUser { run_id: id, task_id: run.task_id, title, model })
            })
            .collect()
    }

    /// Lo que está trabajando, más un modelo local ocupado por una prueba de agente (agents.rs):
    /// así una tarea local espera a que termine la prueba.
    fn active_with_tests<'a>(i: &'a Inner, none: &'a Slot, test: &'a Slot) -> Vec<&'a Slot> {
        let mut v: Vec<&Slot> = i.admitted.iter().map(|id| i.slots.get(id).unwrap_or(none)).collect();
        if crate::agents::local_test_running() {
            v.push(test);
        }
        v
    }


    /// Cambió algo que decide quién entra (el límite de un proyecto): recalcula la cola y deja pasar lo
    /// que ya quepa.
    pub fn reconsider(&self) {
        let queued: Vec<String> = self.lock().queue.iter().cloned().collect();
        let fresh: Vec<(String, Slot)> = queued.into_iter().map(|id| { let s = self.slot_for(&id); (id, s) }).collect();
        {
            let mut i = self.lock();
            for (id, slot) in fresh {
                if i.queue.contains(&id) {
                    i.slots.insert(id, slot);
                }
            }
        }
        self.pump();
    }

    /// Límite global de ejecuciones trabajando (Ajustes): vale ya; subirlo deja pasar a la cola.
    pub fn set_max_active(&self, n: usize) {
        self.lock().max_active = n.clamp(1, 8);
        self.pump();
    }

    /// Cupos del repartidor (Ajustes): valen ya; subirlos concede lo que esperaba.
    pub fn set_limits(&self, limits: Limits) {
        let grants = self.lock().broker.set_limits(limits);
        self.send_grants(grants);
        self.emit_pool();
    }

    /// Los eventos crudos de esta ejecución van a la UI (la tarea abierta).
    pub fn attach(&self, run_id: &str) {
        let (queue, left) = {
            let mut i = self.lock();
            i.attached.insert(run_id.to_string());
            (i.live.get(run_id).map(|l| l.tracker.queue.clone()).unwrap_or_default(), i.left_over.remove(run_id))
        };
        if let Some(texts) = left {
            self.give_back(run_id, texts, false);
        }
        // Lo que falta por leer solo se anuncia al cambiar: quien la abre después no lo vio (le escribiste desde el celular).
        if !queue.is_empty() {
            let of = |steer: bool| queue.iter().filter(|q| q.steer == steer).map(|q| q.text.clone()).collect::<Vec<_>>();
            self.emit(AppEvent::RunEvent { run_id: run_id.into(), data: json!({"type": "queue_update", "steering": of(true), "followUp": of(false)}) });
        }
    }

    pub fn detach(&self, run_id: &str) {
        self.lock().attached.remove(run_id);
    }

    #[cfg(test)]
    pub fn pid_of(&self, run_id: &str) -> Option<u32> {
        self.lock().live.get(run_id).map(|l| l.proc.pid)
    }

    #[cfg(test)]
    pub fn live_count(&self) -> usize {
        self.lock().live.len()
    }

    /// Apaga el proceso de una ejecución (como el apagado por inactividad).
    #[cfg(test)]
    pub fn retire_for_tests(&self, run_id: &str) {
        self.retire(run_id);
    }

    /// Máximo de turnos simultáneos que hubo de un recurso (`model:zai/glm-5-turbo`, `desktop`…).
    #[cfg(test)]
    pub fn turn_peak(&self, resource: &str) -> usize {
        Resource::parse(resource).map(|r| self.lock().broker.peak(&r)).unwrap_or(0)
    }

    /// El mayor pico entre los recursos cuya clave empieza con `prefix` (p. ej. `file:`).
    #[cfg(test)]
    pub fn turn_peak_max(&self, prefix: &str) -> usize {
        self.lock().broker.peak_max(prefix)
    }

    /// Ningún turno concedido ni en fila.
    #[cfg(test)]
    pub fn turns_idle(&self) -> bool {
        self.lock().broker.is_idle()
    }

    /// Apaga todos los procesos (al salir de Pilas). Sus ejecuciones conservan el estado.
    pub fn shutdown(&self) {
        // Lo que se apaga ahora no se revisa ya: lo pone al día la próxima vez que abra Pilas.
        self.retro.close();
        let procs: Vec<Arc<PiProc>> = {
            let mut i = self.lock();
            i.closing = true;
            i.live.values_mut().map(|l| {
                l.stopping = true;
                l.proc.clone()
            }).collect()
        };
        for p in procs {
            p.kill();
        }
        self.embed.stop();
        if let Some(l) = crate::local::global() {
            l.stop();
        }
    }

    /// Retrospectiva de una ejecución ahora (botón de la Tarea): primero en la cola y aunque ya esté al día.
    pub fn retro_now(&self, run_id: &str) -> R<()> {
        if !self.retro.enabled() {
            return Err("las retrospectivas están apagadas (PILAS_RETRO=0)".into());
        }
        let run = self.db.run_get(run_id)?.ok_or("la ejecución no existe")?;
        if self.retro.memory_off(run_id) {
            return Err("esta tarea va sin memoria: su conversación no se repasa".into());
        }
        let file = run.session_file.filter(|f| Path::new(f).is_file()).ok_or("la ejecución todavía no tiene conversación")?;
        self.retro.push(&run.id, &file, true);
        Ok(())
    }

    /// Retrospectivas en curso y en cola.
    pub fn retro_jobs(&self) -> Vec<RetroJobView> {
        self.retro.jobs()
    }

    /// Puesta al día de retrospectivas (pruebas; al abrir Pilas corre sola).
    #[cfg(test)]
    pub fn retro_catch_up(&self) -> usize {
        self.retro.catch_up(Duration::ZERO)
    }

    /// Nada trabajando, esperándote ni en cola, y ninguna retrospectiva: un rato libre (tend.rs).
    pub fn quiet(&self) -> bool {
        let idle = {
            let i = self.lock();
            i.admitted.is_empty() && i.queue.is_empty()
        };
        idle && self.retro.jobs().is_empty()
    }

    /// Lo que necesita un ayudante de fondo que no es una ejecución (tend.rs).
    pub fn helper_ctx(&self) -> HelperCtx {
        HelperCtx { engine: self.cfg.engine.clone(), agent_dir: self.cfg.agent_dir.clone(), extra_env: self.cfg.extra_env.clone(), enabled: self.cfg.retro && self.retro.enabled() }
    }

    /// Variables del servicio de embeddings para un ayudante que los usa (Memoria); lo arranca si hace falta.
    pub fn embed_env(&self) -> Option<Vec<(String, String)>> {
        self.embed.ensure()
    }

    /// Pid del servicio de embeddings, si está corriendo (pruebas).
    #[cfg(test)]
    pub fn embed_pid(&self) -> Option<u32> {
        self.embed.pid()
    }

    /// URL y token del servicio (pruebas).
    #[cfg(test)]
    pub fn embed_access(&self) -> (String, String) {
        (self.embed.url(), self.embed.token().to_string())
    }

    // ─────────────────────── Cola ───────────────────────

    fn enqueue(&self, run_id: &str, turn: Turn) {
        let slot = self.slot_for(run_id);
        let mut i = self.lock();
        // «Detener» que sigue con lo que no había leído: no soltó su lugar, así que va antes que las que esperan.
        let kept = i.admitted.remove(run_id);
        if !i.queue.iter().any(|id| id == run_id) {
            let at = if kept { 0 } else { i.queue.len() };
            i.queue.insert(at, run_id.to_string());
        }
        i.messages.insert(run_id.to_string(), turn);
        i.slots.insert(run_id.to_string(), slot);
        drop(i);
        self.keep_unread(run_id);
    }

    /// Prioridad, proyecto, repositorio y modelo local de una ejecución (para admission.rs).
    fn slot_for(&self, run_id: &str) -> Slot {
        let run = self.db.run_get(run_id).ok().flatten();
        let project = run
            .as_ref()
            .and_then(|r| self.db.task_get(&r.task_id).ok().flatten())
            .and_then(|t| self.db.project_get(&t.project_id).ok().flatten());
        let model = run.as_ref().and_then(|r| self.worker_of(r).ok()).and_then(|w| w.pi_model().map(String::from));
        let local = model.as_deref().is_some_and(|m| crate::pi::is_local_model(&self.cfg.agent_dir, m));
        Slot {
            priority: if run.as_ref().is_some_and(|r| r.origin == "routine") { 1 } else { 0 },
            project_id: project.as_ref().map(|p| p.id.clone()).unwrap_or_default(),
            project_limit: project.as_ref().and_then(|p| p.max_parallel).filter(|n| *n > 0).map(|n| n as usize),
            local,
            need_mb: if local { model.as_deref().and_then(|m| crate::local::global()?.need_mb(m)) } else { None },
        }
    }

    /// Memoria de GPU libre para un modelo local, solo si en la cola hay alguno que la necesite (leerla
    /// cuesta unos ms de contadores de Windows).
    fn gpu_free_mb(&self) -> Option<u64> {
        let wants = {
            let i = self.lock();
            i.queue.iter().any(|id| i.slots.get(id).is_some_and(|s| s.local && s.need_mb.is_some()))
        };
        if wants {
            crate::local::global()?.gpu_free_mb()
        } else {
            None
        }
    }

    fn pump(&self) {
        loop {
            let gpu_free = self.gpu_free_mb();
            let next = {
                let mut i = self.lock();
                if i.closing {
                    return;
                }
                let pick = {
                    let none = Slot::default();
                    let test = Slot { local: true, ..Default::default() };
                    let active = Self::active_with_tests(&i, &none, &test);
                    let queued: Vec<&Slot> = i.queue.iter().map(|id| i.slots.get(id).unwrap_or(&none)).collect();
                    admission::next(&queued, &active, i.max_active, gpu_free)
                };
                pick.and_then(|k| i.queue.remove(k)).inspect(|id| {
                    i.admitted.insert(id.clone());
                })
            };
            let Some(run_id) = next else { break };
            match self.db.run_apply(&run_id, RunEvent::Admitted) {
                Ok(_) => {
                    // Lo que decía mientras esperaba («en cola: …») ya no vale.
                    if let Ok(run) = self.db.run_update(&run_id, &RunPatch { activity: Some(None), ..Default::default() }) {
                        self.emit(AppEvent::RunChanged { run });
                    }
                    let me = self.arc();
                    tauri::async_runtime::spawn(async move { me.launch(run_id).await });
                }
                Err(e) => {
                    // La detuviste justo al escribirle: su mensaje vuelve.
                    eprintln!("[pool] no pude admitir {run_id}: {e}");
                    self.lock().admitted.remove(&run_id);
                    if let Some(t) = self.take_turn(&run_id, |state| !state.is_active()) {
                        self.give_back_turn(&run_id, t);
                    }
                }
            }
        }
        self.explain_queue();
        self.emit_pool();
    }

    /// Lo que no cabe queda en cola y se ve: cada una dice por qué espera.
    fn explain_queue(&self) {
        let gpu_free = self.gpu_free_mb();
        let reasons: Vec<(String, String)> = {
            let i = self.lock();
            let none = Slot::default();
            let test = Slot { local: true, ..Default::default() };
            let active = Self::active_with_tests(&i, &none, &test);
            i.queue
                .iter()
                .map(|id| {
                    let why = admission::blocker(i.slots.get(id).unwrap_or(&none), &active, i.max_active, gpu_free);
                    (id.clone(), why.map(|w| w.text()).unwrap_or_else(|| "en cola".into()))
                })
                .collect()
        };
        for (id, text) in reasons {
            let Ok(Some(run)) = self.db.run_get(&id) else { continue };
            if run.state == RunState::Queued && run.activity.as_deref() != Some(text.as_str()) {
                if let Ok(run) = self.db.run_update(&id, &RunPatch { activity: Some(Some(text)), ..Default::default() }) {
                    self.emit(AppEvent::RunChanged { run });
                }
            }
        }
    }

    /// Si la ejecución dejó de estar activa, libera su lugar y deja pasar a la siguiente.
    fn after_state(&self, run: &Run) {
        if !run.state.is_active() {
            let freed = {
                let mut i = self.lock();
                let freed = i.admitted.remove(&run.id);
                if !i.queue.iter().any(|q| q == &run.id) {
                    i.slots.remove(&run.id);
                }
                freed
            };
            if freed {
                self.pump();
            }
        }
    }

    // ─────────────────────── Arranque ───────────────────────

    async fn launch(self: Arc<Self>, run_id: String) {
        // Su mensaje, desde que lo toma para dárselo hasta que el motor lo acepta.
        let mut turn = None;
        let mut tries = 0u64;
        while let Err(e) = self.launch_inner(&run_id, &mut turn).await {
            if self.lock().closing {
                return; // no se cayó: Pilas se cierra, y su mensaje ya está guardado (`keep_unread`)
            }
            tries += 1;
            // El vigilante del proceso suelta las respuestas pendientes antes de avisar la salida:
            // esperar a que `on_exit` lo retire para saber si murió.
            if e.starts_with(GONE) {
                for _ in 0..40 {
                    if self.proc_of(&run_id).is_none() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }
            if let Some(l) = self.lock().live.get_mut(&run_id) {
                l.handing = None;
            }
            // ¿Pi murió antes de aceptar su mensaje? Se reintenta con el MISMO (no con el de recuperación: no lo
            // tiene en su conversación), que mientras tanto espera donde lo busca quien la detenga.
            let died = self.proc_of(&run_id).is_none() && !e.starts_with(SILENT);
            if died && tries < 3 {
                if let Some(t) = turn.take() {
                    self.lock().messages.insert(run_id.clone(), t);
                    self.keep_unread(&run_id);
                }
                if let Some(run) = self.restart(&run_id) {
                    eprintln!("[pool] {run_id}: Pi no arrancó ({e}); reintento {tries} de 2");
                    self.emit(AppEvent::RunChanged { run });
                    tokio::time::sleep(Duration::from_millis(400 * tries)).await;
                    continue;
                }
            }
            // Las últimas líneas de stderr pueden llegar un instante después de la salida.
            tokio::time::sleep(Duration::from_millis(150)).await;
            let exit = self.lock().last_exit.remove(&run_id);
            let detail = match exit {
                Some((code, tail)) => {
                    // Sin el aviso normal de Pi al crear una sesión con id propio.
                    let tail = tail.iter().filter(|l| !l.starts_with("Warning: No project session found")).cloned().collect::<Vec<_>>();
                    let tail = tail.iter().rev().take(3).rev().cloned().collect::<Vec<_>>().join("\n");
                    let code = code.map(|c| format!(" (código {c})")).unwrap_or_default();
                    if tail.is_empty() { format!("{e}{code}") } else { format!("{e}{code}\n{tail}") }
                }
                None => {
                    let tail = self.stderr_tail(&run_id);
                    if tail.is_empty() { e } else { format!("{e}\n{tail}") }
                }
            };
            self.fail(&run_id, &in_plain(detail));
            break;
        }
        // Lo que ya no va a recibir vuelve a ti.
        let left = turn.or_else(|| self.take_turn(&run_id, |state| !state.is_active()));
        if let Some(t) = left {
            self.give_back_turn(&run_id, t);
        }
    }

    /// El mensaje que espera a que la ejecución trabaje, si su estado es el que se busca (visto con el candado puesto: así no
    /// se lleva uno que acabas de escribir).
    fn take_turn(&self, run_id: &str, wanted: impl Fn(RunState) -> bool) -> Option<Turn> {
        let mut i = self.lock();
        let state = self.db.run_get(run_id).ok().flatten()?.state;
        wanted(state).then(|| i.messages.remove(run_id)).flatten()
    }

    /// Su proceso se cayó: vuelve a arrancar. `None` si ya no toca (la detuviste).
    fn restart(&self, run_id: &str) -> Option<Run> {
        let (run, _) = self.db.run_apply(run_id, RunEvent::Crashed { recoverable: true }).ok()?;
        (run.state == RunState::Starting).then_some(run)
    }

    async fn launch_inner(&self, run_id: &str, turn: &mut Option<Turn>) -> R<()> {
        let run = self.db.run_get(run_id)?.ok_or("la ejecución no existe")?;
        if run.state != RunState::Starting {
            return Ok(()); // la detuvieron mientras esperaba
        }
        // Primera vez que trabaja y continúa una conversación que ya existía: lo que esa conversación
        // ya llevaba no es de esta ejecución (Pi cuenta la conversación entera).
        let continues = run.started_at.is_none() && run.session_file.as_deref().is_some_and(|f| Path::new(f).is_file());
        let proc = match self.proc_of(run_id) {
            Some(p) => p,
            None => self.spawn_for(&run)?,
        };
        // La primera respuesta llega cuando Pi terminó de arrancar (~2 s).
        let st = proc.request(json!({"type": "get_state"}), Duration::from_secs(90)).await?;
        let data = ok_or_error(&st)?;
        let current = data
            .get("model")
            .and_then(|m| Some(format!("{}/{}", m.get("provider")?.as_str()?, m.get("id")?.as_str()?)))
            .filter(|m| m != "unknown/unknown"); // sin nada conectado: no es un modelo que recordar
        let mut patch = RunPatch {
            session_file: data.get("sessionFile").and_then(Value::as_str).map(String::from),
            ..Default::default()
        };
        if run.model.is_none() {
            patch.model = current.clone();
        }
        let run = self.db.run_update(run_id, &patch)?;
        let worker = self.worker_of(&run)?;
        if let Some(want) = worker.pi_model().filter(|w| Some(*w) != current.as_deref()) {
            let (provider, model_id) = want.split_once('/').ok_or_else(|| format!("modelo inválido: {want}"))?;
            let resp = proc
                .request(json!({"type": "set_model", "provider": provider, "modelId": model_id}), Duration::from_secs(30))
                .await?;
            ok_or_error(&resp)?;
        }
        // Razonamiento (docs/UX-RAZONAMIENTO.md): `set_model` deja el del modelo (`modelThinkingLevels`),
        // así que el del intento o el del agente van después. Los CLI no leen los ajustes de Pi: el suyo
        // también se manda. Si falla, la tarea sigue con el del modelo.
        if let Some(level) = self.thinking_of(&run, &worker) {
            if let Err(e) = proc.request(json!({"type": "set_thinking_level", "level": level}), Duration::from_secs(15)).await {
                eprintln!("[pilas] razonamiento {level} en {run_id}: {e}");
            }
        }
        if continues {
            if let Ok(stats) = proc.request(json!({"type": "get_session_stats"}), Duration::from_secs(15)).await {
                if let Ok(s) = ok_or_error(&stats) {
                    let (tin, tout, cost) = session_totals(s);
                    let _ = self.db.run_set_base(run_id, cost.unwrap_or(0.0), tin, tout);
                }
            }
        }
        // Le escribiste mientras el motor cerraba el turno que detuviste: hasta entonces lo rechazaría.
        while self.lock().live.get(run_id).is_some_and(|l| l.cutting) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // El mensaje se toma hasta ahora: si la detuviste mientras arrancaba, ya no está.
        *turn = self.take_turn(run_id, |state| state == RunState::Starting);
        let Some(Turn { message, .. }) = turn.as_ref() else { return Ok(()) };
        let vision = self.vision_of(&proc, message).await;
        let cmd = attachments::prompt_command(message, vision, None);
        self.lock().live.get_mut(run_id).ok_or(GONE)?.handing = turn.as_ref().map(Turn::unread);
        // Trabajando ANTES de mandar el mensaje: un turno muy rápido no debe adelantarse al estado.
        let (run, _) = self.db.run_apply(run_id, RunEvent::Ready)?;
        self.emit(AppEvent::RunChanged { run });
        let resp = match proc.request(cmd, self.cfg.accept_timeout).await {
            // Quizá ya lo tiene: con su proceso cerrado, no lo lee dos veces cuando lo mandes otra vez.
            Err(e) if e.starts_with(SILENT) => {
                self.shut(run_id, &proc).await;
                return Err(e);
            }
            r => r?,
        };
        let data = ok_or_error(&resp)?;
        // Ya lo tiene. Si se cayó en este instante, `on_exit` lo dejó en manos de este arranque.
        {
            let mut i = self.lock();
            i.live.get_mut(run_id).ok_or(GONE)?.handing = None;
            i.unsent.remove(run_id);
        }
        let unread = turn.take().map(|t| t.after).unwrap_or_default();
        if data.get("disposition").and_then(Value::as_str) == Some("handled") {
            // Comando de extensión (/algo): no hay turno del agente.
            self.settle(run_id, false, None);
        }
        self.requeue(run_id, unread).await;
        Ok(())
    }

    fn spawn_for(&self, run: &Run) -> R<Arc<PiProc>> {
        let task = self.db.task_get(&run.task_id)?.ok_or("la tarea no existe")?;
        let session = match run.session_file.as_deref().filter(|f| Path::new(f).is_file()) {
            Some(f) => SessionArg::Resume(PathBuf::from(f)),
            None => SessionArg::New { id: run.id.clone(), name: Some(task.title.clone()) },
        };
        let worker = self.worker_of(run)?;
        let mut env = vec![
            ("PILAS_RUN_ID".to_string(), run.id.clone()),
            ("PILAS_TASK_ID".to_string(), task.id.clone()),
            ("PILAS_PROJECT_ID".to_string(), task.project_id.clone()),
        ];
        if let Some(mode) = &run.permission_mode {
            env.push(("PILAS_PERMISSIONS".to_string(), mode.clone()));
        }
        // Tarea sin memoria (M7): ni usa ni guarda notas (engine/extensions/memory.ts).
        if task.memory_off {
            env.push(("PILAS_MEMORY".to_string(), "0".to_string()));
        }
        if let Some(l) = crate::local::global() {
            env.push(("PILAS_RECORTA".to_string(), l.in_splash().join(",")));
        }
        if run.unattended {
            // Rutina sin supervisión (F3.3): nadie responde; lo que necesita permiso se niega y queda
            // pendiente, salvo lo que ya permitiste con «Permitir y repetir». Sin escritorio.
            let allowed = run.routine_id.as_deref().and_then(|id| self.db.routine_get(id).ok().flatten()).map(|r| r.allowed).unwrap_or_default();
            env.push(("PILAS_UNATTENDED".to_string(), "1".to_string()));
            env.push(("PILAS_ALLOWED".to_string(), serde_json::to_string(&allowed).unwrap_or_else(|_| "[]".into())));
            env.push(("PILAS_DESKTOP".to_string(), "0".to_string()));
        }
        // `plan_propose` solo en las conversaciones de planeación (F4.3) y en la revisión semanal (F4.4,
        // que propone por proyecto): en las demás no cuesta nada.
        match task.kind.as_str() {
            "planning" => env.push(("PILAS_PROPOSE".to_string(), "1".to_string())),
            "review" => env.push(("PILAS_PROPOSE".to_string(), "review".to_string())),
            _ => {}
        }
        // El modelo barato de Ajustes también hace las retrospectivas (igual que los títulos).
        env.push(("PILAS_RETRO_MODEL".to_string(), crate::titles::cheap_model(&self.db)));
        if self.retro.enabled() {
            // Las retrospectivas las lanza Pilas al terminar cada ejecución (retro.rs), una a la vez:
            // el proceso no se pone al día por su cuenta.
            env.push(("PILAS_RETRO_CATCHUP".to_string(), "0".to_string()));
        }
        if self.cfg.turns {
            env.push(("PILAS_TURNS".to_string(), "1".to_string()));
        }
        // Con un Telegram emparejado, el agente puede mandarle cosas (`telegram_send`) y sabe qué se ve en el celular.
        if self.cfg.agent_dir.join("telegram.json").is_file() && self.db.telegram_chats().is_ok_and(|c| !c.is_empty()) {
            env.push(("PILAS_TELEGRAM".to_string(), "1".to_string()));
        }
        env.push(("PILAS_CHANGES_DIR".to_string(), self.cfg.changes_dir.to_string_lossy().into_owned()));
        // Un solo modelo de embeddings para todos los que usan la memoria (F2.3): Pi y Claude Code; sin
        // servicio, el proceso carga el suyo. Codex no la carga.
        if !matches!(worker, crate::worker::Worker::Codex { .. }) {
            if let Some(vars) = self.embed.ensure() {
                env.extend(vars);
            }
        }
        if !matches!(worker, crate::worker::Worker::Claude { .. } | crate::worker::Worker::Codex { .. }) {
            // Modelos locales (local.rs): el router de llama.cpp corre mientras haya procesos de Pi;
            // el modelo se carga al primer pedido, sea de la tarea o de un subagente.
            if let Some(l) = crate::local::global() {
                l.ensure();
                // Un ajuste hecho mientras otra tarea lo usaba se aplica ahora: con modelo local corre
                // una a la vez, así que releer los presets no corta a nadie.
                if self.lock().slots.get(&run.id).is_some_and(|s| s.local) {
                    l.apply_pending();
                }
            }
        }
        env.extend(self.cfg.extra_env.iter().cloned());
        // «opus», «sonnet»… llegan al más nuevo aunque el Claude Code instalado todavía no lo conozca
        // (claude_models.rs): en la tarea de Claude Code y en la herramienta `claude_code` de Pi.
        if !matches!(worker, crate::worker::Worker::Codex { .. }) {
            env.extend(crate::claude_models::alias_env(&self.cfg.agent_dir));
        }
        // Un agente como quien hace la tarea (Equipo): sus instrucciones, herramientas y pensamiento; si
        // solo puede mirar, la conversación arranca en modo mirar (después de lo demás: manda).
        let mut args = vec![];
        let mut program = None;
        if let crate::worker::Worker::Claude { model } = &worker {
            // Claude Code hace la tarea entera; habla el mismo RPC que Pi (engine/workers/claude-rpc.ts).
            // La ruta del CLI que encontró Pilas (el trabajador no busca en ~/.local/bin ni entiende .cmd solo);
            // si la configuración del pool ya trae una (pruebas con un Claude falso), esa manda.
            if !env.iter().any(|(k, _)| k == "PILAS_CLAUDE_BIN") {
                let bin = crate::pi::claude_bin().ok_or("no encontré Claude Code (el comando `claude`): instálalo o elige otro modelo")?;
                env.push(("PILAS_CLAUDE_BIN".to_string(), bin.to_string_lossy().into_owned()));
            }
            // «Subagente de Pilas» (engine/lib/pi-subagent.ts): cómo lanzar Pi y con qué modelos (los de la
            // vista). Si alguno es local, el router de llama.cpp arriba (el modelo se carga al pedirlo).
            if !env.iter().any(|(k, _)| k == "PILAS_SUBAGENT_PI") {
                let (vars, local) = crate::pi::subagent_env(&self.cfg.engine, &self.cfg.agent_dir);
                if local {
                    if let Some(l) = crate::local::global() {
                        l.ensure();
                    }
                }
                env.extend(vars);
            }
            program = Some(self.cfg.engine.join("workers").join("claude-rpc.ts"));
            args = vec!["--claude-model".to_string(), model.clone()];
        }
        if let crate::worker::Worker::Codex { model } = &worker {
            // Codex CLI hace la tarea entera (engine/workers/codex-rpc.ts); el trabajador lanza `codex exec`
            // por mensaje y lo mata como árbol al detenerlo. La ruta la pone Pilas (o la prueba).
            if !env.iter().any(|(k, _)| k == "PILAS_CODEX_BIN") {
                let bin = crate::codex::codex_bin().ok_or("no encontré Codex (el comando `codex`): instálalo o elige otro modelo")?;
                env.push(("PILAS_CODEX_BIN".to_string(), bin.to_string_lossy().into_owned()));
            }
            program = Some(self.cfg.engine.join("workers").join("codex-rpc.ts"));
            args = vec!["--codex-model".to_string(), model.clone()];
        }
        if let crate::worker::Worker::Pi { agent: Some(def), .. } = &worker {
            let dir = std::env::temp_dir().join("pilas-agentes");
            let file = dir.join(format!("{}.md", run.id));
            std::fs::create_dir_all(&dir).map_err(|e| format!("no pude preparar el agente: {e}"))?;
            // Los de ejecuciones de hace más de una semana ya no se leen (Pi los lee al arrancar).
            if let Ok(rd) = std::fs::read_dir(&dir) {
                let week = std::time::Duration::from_secs(7 * 86_400);
                for e in rd.flatten() {
                    if e.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).is_some_and(|age| age > week) {
                        let _ = std::fs::remove_file(e.path());
                    }
                }
            }
            std::fs::write(&file, crate::worker::agent_prompt(def)).map_err(|e| format!("no pude preparar el agente: {e}"))?;
            args = crate::worker::agent_args(def, &file);
            // El guardián aplica su permiso a la sesión principal y a SUS subagentes (regla 7): va ya
            // resuelto (un `.md` del repositorio con el mismo nombre no lo cambia).
            env.push(("PILAS_AGENT".to_string(), def.name.clone()));
            env.push(("PILAS_AGENT_PERM".to_string(), def.caps.clone()));
            if def.caps == "mirar" {
                env.push(("PILAS_PERMISSIONS".to_string(), "mirar".to_string()));
            }
        }
        // Con un modelo local, antes del primer token se dice «leyendo la conversación» (runs.rs).
        let local = worker.pi_model().is_some_and(|m| crate::pi::is_local_model(&self.cfg.agent_dir, m));
        let spec = SpawnSpec {
            engine: self.cfg.engine.clone(),
            agent_dir: self.cfg.agent_dir.clone(),
            session_dir: self.cfg.sessions_root.join(&task.project_id),
            cwd: PathBuf::from(&run.cwd),
            session,
            env,
            args,
            program,
        };
        // El candado se mantiene mientras se lanza: así `on_exit` de un proceso que muere al
        // instante siempre encuentra su entrada (y se trata como caída).
        let mut i = self.lock();
        // Dos llamadas a la vez (p. ej. dos comandos de paneles) no deben lanzar dos procesos.
        if let Some(l) = i.live.get(&run.id).filter(|l| !l.stopping) {
            return Ok(l.proc.clone());
        }
        i.generation += 1;
        let generation = i.generation;
        let (w1, w2, w3) = (self.me.clone(), self.me.clone(), self.me.clone());
        let (r1, r2, r3) = (run.id.clone(), run.id.clone(), run.id.clone());
        let handlers = Handlers {
            on_record: Box::new(move |v| {
                if let Some(p) = w1.upgrade() {
                    p.on_record(&r1, generation, v);
                }
            }),
            on_stderr: Box::new(move |line| {
                if let Some(p) = w2.upgrade() {
                    p.on_stderr(&r2, generation, line);
                }
            }),
            on_exit: Box::new(move |code| {
                if let Some(p) = w3.upgrade() {
                    p.on_exit(&r3, generation, code);
                }
            }),
        };
        let proc = PiProc::spawn(&spec, handlers)?;
        i.live.insert(
            run.id.clone(),
            Live {
                generation,
                proc: proc.clone(),
                tracker: Tracker::for_model(local),
                last_used: Instant::now(),
                last_output: Instant::now(),
                last_main: Instant::now(),
                quiet_told: HashSet::new(),
                last_pulse: Instant::now(),
                stalled: false,
                stopping: false,
                cutting: false,
                handing: None,
                stderr_tail: VecDeque::new(),
                asking_since: None,
                priority: if run.origin == "routine" { 1 } else { 0 },
            },
        );
        drop(i);
        self.emit(AppEvent::RunProcess { run_id: run.id.clone(), pid: proc.pid, alive: true, code: None });
        self.emit_pool();
        Ok(proc)
    }

    // ─────────────────────── Eventos del proceso ───────────────────────

    fn on_record(&self, run_id: &str, generation: u64, v: Value) {
        let (effects, attached, items, moved) = {
            let mut i = self.lock();
            let attached = i.attached.contains(run_id);
            let Some(l) = i.live.get_mut(run_id).filter(|l| l.generation == generation) else { return };
            let effects = l.tracker.on_record(&v);
            let moved = l.tracker.moved();
            l.last_used = Instant::now();
            if moved {
                l.last_output = Instant::now();
            }
            if v.get("widgetKey").and_then(Value::as_str) != Some(SUBAGENTS_KEY) {
                l.last_main = Instant::now();
                l.stalled = false;
            }
            (effects, attached, l.tracker.take_items(), moved)
        };
        if let Some(items) = items {
            self.background_changed(run_id, items);
        }
        let queue = v.get("type").and_then(Value::as_str) == Some("queue_update");
        // Los turnos son entre Pi y Rust: la ventana no los ve.
        if attached && !is_turn_record(&v) {
            self.emit(AppEvent::RunEvent { run_id: run_id.to_string(), data: v });
        }
        if moved {
            self.pulse(run_id, generation);
        }
        if queue {
            self.keep_unread(run_id);
        }
        for e in effects {
            self.apply_effect(run_id, generation, e);
        }
    }

    fn on_stderr(&self, run_id: &str, generation: u64, line: String) {
        let attached = {
            let mut i = self.lock();
            let tail = match i.live.get_mut(run_id).filter(|l| l.generation == generation) {
                Some(l) => {
                    l.last_output = Instant::now();
                    l.last_main = Instant::now();
                    Some(&mut l.stderr_tail)
                }
                // El proceso ya salió: las líneas que llegan tarde van a su registro de salida.
                None => i.last_exit.get_mut(run_id).map(|(_, t)| t),
            };
            if let Some(t) = tail {
                t.push_back(clip(&line, 300));
                while t.len() > 12 {
                    t.pop_front();
                }
            }
            i.attached.contains(run_id)
        };
        if attached {
            self.emit(AppEvent::RunStderr { run_id: run_id.to_string(), line });
        }
        self.pulse(run_id, generation);
    }

    fn apply_effect(&self, run_id: &str, generation: u64, e: Effect) {
        match e {
            Effect::Activity(a) => {
                if let Ok(run) = self.db.run_update(run_id, &RunPatch { activity: Some(a), ..Default::default() }) {
                    self.emit(AppEvent::RunChanged { run });
                }
            }
            Effect::DialogOpened(d) => self.dialog_opened(run_id, generation, d),
            Effect::TurnAsked { dialog_id, lease, resource, who } => self.turn_asked(run_id, generation, dialog_id, lease, resource, who),
            Effect::TurnReleased { lease, why, change } => {
                if let Some(c) = change.as_ref().and_then(changes::ChangeIn::from_json) {
                    match self.db.change_record(run_id, &c) {
                        Ok(()) => self.emit(AppEvent::ChangesChanged { run_id: run_id.to_string() }),
                        Err(e) => eprintln!("[cambios] no pude registrar {} de {run_id}: {e}", c.path),
                    }
                }
                self.turn_released(run_id, &lease, &why)
            }
            Effect::Query { dialog_id, query } => self.answer_query(run_id, generation, dialog_id, &query),
            Effect::DialogAbandoned(dialog_id) => self.close_dialog(run_id, &dialog_id, "se canceló"),
            Effect::TurnSettled { aborted, error } => self.settle(run_id, aborted, error),
            Effect::TurnStarted => self.self_started(run_id),
            Effect::ExtraCost(usd) => {
                if let Ok(run) = self.db.run_add_extra_cost(run_id, usd) {
                    self.emit(AppEvent::RunChanged { run });
                }
            }
            Effect::Plan(plan) => {
                if let Ok(run) = self.db.run_update(run_id, &RunPatch { plan_json: Some(Some(plan.to_string())), ..Default::default() }) {
                    self.emit(AppEvent::RunChanged { run });
                }
            }
            Effect::Proposal { call_id, body } => match self.db.proposal_add(run_id, &call_id, &body) {
                Ok(Some(p)) => self.emit(AppEvent::ProposalChanged { project_id: p.project_id, task_id: p.task_id }),
                Ok(None) => eprintln!("[ruta] {run_id} propuso algo vacío o de un proyecto que no sirve"),
                Err(e) => eprintln!("[ruta] no pude guardar la propuesta de {run_id}: {e}"),
            },
        }
    }

    // ─────────────────────── Turnos (broker.rs) ───────────────────────

    fn turn_asked(&self, run_id: &str, generation: u64, dialog_id: String, lease: String, resource: String, who: String) {
        let owner = Owner { run_id: run_id.to_string(), generation };
        let Some(resource) = Resource::parse(&resource).filter(|_| !lease.is_empty()) else {
            // Pedido mal formado: se concede para no trabar la ejecución (sigue sin turno).
            eprintln!("[turnos] pedido inválido de {run_id} ({resource:?}): se deja pasar");
            self.send_grants(vec![Grant { owner, dialog_id, lease, resource: None }]);
            return;
        };
        let priority = self.lock().live.get(run_id).map(|l| l.priority).unwrap_or(0);
        let grants = self.lock().broker.ask(Ask { lease, owner, dialog_id, resource, who, priority });
        self.send_grants(grants);
        self.refresh_waiting(run_id);
        self.emit_pool();
    }

    fn turn_released(&self, run_id: &str, lease: &str, why: &str) {
        let grants = self.lock().broker.finish(lease, Outcome::from_why(why), Instant::now());
        self.send_grants(grants);
        self.refresh_waiting(run_id);
        self.emit_pool();
    }

    /// Lo que se responde al conceder: `ok`, o para un archivo cuyo último cambio es de otra tarea,
    /// `{"ok":true,"other":{title, after, at, state}}` (el guardián no deja pisar esa versión sin leerla).
    fn grant_value(&self, g: &Grant) -> String {
        let Some(Resource::File(key)) = &g.resource else { return "ok".into() };
        match self.db.change_last_other(key, &g.owner.run_id) {
            Ok(Some(o)) => json!({"ok": true, "other": {"title": o.title, "after": o.after, "at": o.at, "state": o.state}}).to_string(),
            Ok(None) => "ok".into(),
            Err(e) => {
                eprintln!("[cambios] {e}");
                "ok".into()
            }
        }
    }

    /// Consultas del guardián (`pilas:consulta`). `otros-cambios`: cambios sin aceptar de otras tareas
    /// en el repositorio de `cwd` (`[{title, files}]`), para no descartarlos con git.
    /// `operar`: rutinas, tareas, proyectos y Telegram desde el chat (operate.rs).
    fn answer_query(&self, run_id: &str, generation: u64, dialog_id: String, q: &Value) {
        let answer = match q.get("kind").and_then(Value::as_str) {
            Some("operar") => {
                // Fuera de este hilo: puede mover archivos o empezar una tarea, y aquí se leen los procesos.
                let (me, run_id, q) = (self.arc(), run_id.to_string(), q.clone());
                tauri::async_runtime::spawn_blocking(move || {
                    let answer = match me.operator.get() {
                        Some(o) => o.answer(&run_id, &q),
                        None => json!({"error": "Pilas todavía está arrancando: intenta de nuevo"}),
                    };
                    me.send_answer(&run_id, generation, dialog_id, answer);
                });
                return;
            }
            Some("otros-cambios") => {
                let cwd = PathBuf::from(q.get("cwd").and_then(Value::as_str).unwrap_or_default());
                let root = crate::sessions::git_root(&cwd).unwrap_or(cwd);
                let mut key = changes::path_key(&root.to_string_lossy());
                if !key.ends_with(std::path::MAIN_SEPARATOR) {
                    key.push(std::path::MAIN_SEPARATOR);
                }
                let open = self.db.changes_open_in(&key, run_id).unwrap_or_default();
                Value::Array(open.into_iter().map(|(title, files)| json!({"title": title, "files": files})).collect())
            }
            // Rutina sin supervisión: algo necesitaba permiso y se negó (queda para «Permitir y repetir»).
            Some("permiso-pendiente") => {
                let s = |k: &str| q.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
                let d = Denied { key: s("key"), reason: s("reason"), detail: clip(&s("detail"), 300) };
                if !d.key.is_empty() {
                    if let Ok(Some(run)) = self.db.run_add_denied(run_id, &d) {
                        self.emit(AppEvent::RunChanged { run });
                    }
                }
                Value::Null
            }
            _ => Value::Null,
        };
        self.send_answer(run_id, generation, dialog_id, answer);
    }

    fn send_answer(&self, run_id: &str, generation: u64, dialog_id: String, answer: Value) {
        let proc = self.lock().live.get(run_id).filter(|l| l.generation == generation).map(|l| l.proc.clone());
        if let Some(p) = proc {
            tauri::async_runtime::spawn(async move {
                let rec = json!({"type": "extension_ui_response", "id": dialog_id, "value": answer.to_string()});
                if let Err(e) = p.send(&rec).await {
                    eprintln!("[consulta] no pude responder: {e}");
                }
            });
        }
    }

    /// Responde el diálogo `pilas:turno` de cada concesión (`grant_value`). Si su proceso ya no está,
    /// el turno se suelta (y quizá pasa a otro).
    fn send_grants(&self, grants: Vec<Grant>) {
        let mut pending = grants;
        let mut touched: Vec<String> = Vec::new();
        while let Some(g) = pending.pop() {
            if !touched.contains(&g.owner.run_id) {
                touched.push(g.owner.run_id.clone());
            }
            let proc = self.lock().live.get(&g.owner.run_id).filter(|l| l.generation == g.owner.generation).map(|l| l.proc.clone());
            match proc {
                Some(p) => {
                    let me = self.arc();
                    let value = self.grant_value(&g);
                    tauri::async_runtime::spawn(async move {
                        let rec = json!({"type": "extension_ui_response", "id": g.dialog_id, "value": value});
                        if let Err(e) = p.send(&rec).await {
                            eprintln!("[turnos] no pude conceder a {}: {e}", g.owner.run_id);
                            let more = me.lock().broker.release(&g.lease);
                            me.send_grants(more);
                        }
                    });
                }
                None => pending.extend(self.lock().broker.release(&g.lease)),
            }
        }
        for run_id in touched {
            self.refresh_waiting(&run_id);
        }
    }

    /// La ejecución *espera turno* si todo lo suyo está en fila (nada concedido), con el motivo en la
    /// actividad; al recibirlo vuelve a *trabajando* con lo que estaba haciendo.
    fn refresh_waiting(&self, run_id: &str) {
        let (first, held, activity, holder) = {
            let i = self.lock();
            // Los turnos de archivo duran milisegundos: no cambian el estado ni el texto de la tarea.
            let first = i.broker.waiting_of(run_id).into_iter().find(|(r, _)| !matches!(r, Resource::File(_)));
            let holder = first.as_ref().filter(|(r, _)| !matches!(r, Resource::Model(_))).and_then(|(r, _)| i.broker.holder_of(r).cloned());
            (first, i.broker.held_by(run_id), i.live.get(run_id).and_then(|l| l.tracker.activity().map(String::from)), holder)
        };
        let Ok(Some(run)) = self.db.run_get(run_id) else { return };
        let mut changed = false;
        let mut patch = RunPatch::default();
        match (first, held) {
            (Some((resource, place)), 0) if matches!(run.state, RunState::Working | RunState::Waiting) => {
                if run.state == RunState::Working {
                    changed |= self.db.run_apply(run_id, RunEvent::Wait).is_ok();
                }
                let text = match &resource {
                    Resource::Model(_) => format!("esperando turno de {} (lugar {place} en la fila)", resource.label()),
                    _ => {
                        let by = holder
                            .filter(|o| o.run_id != run_id)
                            .and_then(|o| self.task_title(&o.run_id))
                            .map(|t| format!("lo usa «{}»", clip(&t, 40)))
                            .unwrap_or_else(|| "lo usa otra tarea".into());
                        format!("esperando {} ({by})", resource.label())
                    }
                };
                if run.activity.as_deref() != Some(text.as_str()) {
                    patch.activity = Some(Some(text));
                }
            }
            _ if run.state == RunState::Waiting => {
                changed |= self.db.run_apply(run_id, RunEvent::Resumed).is_ok();
                patch.activity = Some(Some(activity.unwrap_or_else(|| crate::runs::WAITING.into())));
            }
            _ => {}
        }
        let run = if patch.activity.is_some() { self.db.run_update(run_id, &patch).ok() } else if changed { self.db.run_get(run_id).ok().flatten() } else { None };
        if let Some(run) = run {
            self.emit(AppEvent::RunChanged { run });
        }
    }

    fn task_title(&self, run_id: &str) -> Option<String> {
        let run = self.db.run_get(run_id).ok().flatten()?;
        self.db.task_get(&run.task_id).ok().flatten().map(|t| t.title)
    }

    fn dialog_opened(&self, run_id: &str, generation: u64, d: Dialog) {
        if self.db.run_get(run_id).ok().flatten().is_some_and(|r| r.unattended) {
            // Sin supervisión nadie puede responder: se cancela al momento (un permiso = rechazado)
            // y queda anotado en la corrida.
            let title = d.title.lines().next().unwrap_or("").trim_start_matches('🔐').trim().to_string();
            let (key, reason) = if d.kind == "permission" { ("permiso", "algo que pidió permiso") } else { ("pregunta", "hacerte una pregunta") };
            let denied = Denied { key: key.into(), reason: reason.into(), detail: clip(&title, 300) };
            if let Ok(Some(run)) = self.db.run_add_denied(run_id, &denied) {
                self.emit(AppEvent::RunChanged { run });
            }
            let proc = self.lock().live.get(run_id).filter(|l| l.generation == generation).map(|l| l.proc.clone());
            if let Some(p) = proc {
                let id = d.id.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = p.send(&json!({"type": "extension_ui_response", "id": id, "cancelled": true})).await;
                });
            }
            return;
        }
        let mut lines = d.title.lines();
        let title = lines.next().unwrap_or("").trim_start_matches('🔐').trim().to_string();
        let mut body = lines.collect::<Vec<_>>().join("\n");
        if let Some(opts) = d.request.get("options").and_then(Value::as_array) {
            let opts: Vec<&str> = opts.iter().filter_map(Value::as_str).collect();
            if d.kind == "question" && !opts.is_empty() {
                body = format!("{body}\nOpciones: {}", opts.join(" · ")).trim().to_string();
            }
        }
        match self.db.inbox_add(&NewInbox {
            kind: d.kind.to_string(),
            run_id: Some(run_id.to_string()),
            title,
            body,
            payload: Some(json!({"dialogId": d.id, "method": d.method, "request": d.request})),
        }) {
            Ok(item) => self.emit(AppEvent::InboxChanged { item: Some(item) }),
            Err(e) => eprintln!("[pool] aviso de diálogo: {e}"),
        }
        if let Some(l) = self.lock().live.get_mut(run_id).filter(|l| l.generation == generation) {
            l.asking_since.get_or_insert_with(Instant::now);
        }
        if let Ok((run, _)) = self.db.run_apply(run_id, RunEvent::DialogOpened) {
            self.emit(AppEvent::RunChanged { run });
        }
        if let Some(ms) = d.timeout_ms {
            // Solo los de extensiones que ponen un tope (los permisos no vencen): Pi lo resuelve; aquí se refleja.
            let weak = self.me.clone();
            let (rid, did) = (run_id.to_string(), d.id.clone());
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(ms) + Duration::from_secs(2)).await;
                if let Some(p) = weak.upgrade() {
                    let still_open = p
                        .lock()
                        .live
                        .get(&rid)
                        .is_some_and(|l| l.generation == generation && l.tracker.open_dialogs.contains_key(&did));
                    if still_open {
                        p.close_dialog(&rid, &did, "venció");
                    }
                }
            });
        }
    }

    fn close_dialog(&self, run_id: &str, dialog_id: &str, resolution: &str) {
        let none_left = {
            let mut i = self.lock();
            match i.live.get_mut(run_id) {
                Some(l) => l.tracker.close_dialog(dialog_id),
                None => true,
            }
        };
        if let Ok(n) = self.db.inbox_resolve_for_run(run_id, &["permission", "question"], Some(dialog_id), resolution) {
            if n > 0 {
                self.emit(AppEvent::InboxChanged { item: None });
            }
        }
        if none_left {
            if let Ok((run, _)) = self.db.run_apply(run_id, RunEvent::DialogsResolved) {
                self.back_to_work(run_id);
                self.emit(AppEvent::RunChanged { run });
            }
        }
        self.touch(run_id);
    }

    /// Ya le contestaste: vuelve a contar entre las que trabajan si había prestado su lugar. Puede pasar del
    /// límite un rato (su proceso ya está vivo); la siguiente de la cola espera a que baje.
    fn back_to_work(&self, run_id: &str) {
        let slot = self.slot_for(run_id);
        {
            let mut i = self.lock();
            if let Some(l) = i.live.get_mut(run_id) {
                l.asking_since = None;
            }
            if !i.admitted.insert(run_id.to_string()) {
                return;
            }
            i.slots.insert(run_id.to_string(), slot);
        }
        self.emit_pool();
    }

    /// Las que llevan rato esperándote le prestan su lugar a la cola.
    fn lend_places(&self) {
        let lent = {
            let mut i = self.lock();
            let ids: Vec<String> = i
                .live
                .iter()
                .filter(|(id, l)| {
                    let local = i.slots.get(*id).is_some_and(|s| s.local);
                    i.admitted.contains(*id) && lends_place(l.asking_since.map(|t| t.elapsed()), l.tracker.background(), local, self.cfg.ask_grace)
                })
                .map(|(id, _)| id.clone())
                .collect();
            for id in &ids {
                i.admitted.remove(id);
            }
            !ids.is_empty()
        };
        if lent {
            self.pump();
        }
    }

    fn expire_dialogs(&self, run_id: &str, resolution: &str) {
        if let Some(l) = self.lock().live.get_mut(run_id) {
            l.tracker.open_dialogs.clear();
            l.asking_since = None;
        }
        if let Ok(n) = self.db.inbox_resolve_for_run(run_id, &["permission", "question"], None, resolution) {
            if n > 0 {
                self.emit(AppEvent::InboxChanged { item: None });
            }
        }
    }

    /// El agente abrió un turno por su cuenta en una ejecución ya terminada (revisión o falla): Claude
    /// Code al acabar un subagente o un comando de fondo, una extensión de Pi (p. ej. pi-subagents al
    /// terminar uno en segundo plano). Vuelve a «trabajando» —y su tarea a «haciendo»— como si le
    /// hubieras escrito, y se asienta igual con su `agent_settled`. Ocupa lugar en el pool aunque pase
    /// del límite de ejecuciones a la vez: el proceso ya está vivo y trabajando (no se le puede hacer
    /// esperar), y contarla evita que el reaper la apague. Desde detenida o cerrada no aplica.
    fn self_started(&self, run_id: &str) {
        let Ok(Some(run)) = self.db.run_get(run_id) else { return };
        if !matches!(run.state, RunState::Review | RunState::Failed) {
            return; // la arrancó el pool (ya trabaja) o la detuviste/cerraste
        }
        let (run, task) = match self.db.run_apply(run_id, RunEvent::SelfStarted) {
            Ok(r) => r,
            Err(e) => return eprintln!("[pool] {run_id} retomó solo: {e}"),
        };
        let run = self.db.run_update(run_id, &RunPatch { error: Some(None), ..Default::default() }).unwrap_or(run);
        // Su aviso de «para revisar» (o la falla) ya no vale: al asentarse deja otro.
        let n = self.db.inbox_resolve_for_run(run_id, &["review", "question", "failure"], None, "siguió por su cuenta").unwrap_or(0);
        let slot = self.slot_for(run_id);
        {
            let mut i = self.lock();
            i.admitted.insert(run_id.to_string());
            i.slots.insert(run_id.to_string(), slot);
        }
        if let Some(task) = task {
            self.emit(AppEvent::TaskChanged { task });
        }
        if n > 0 {
            self.emit(AppEvent::InboxChanged { item: None });
        }
        self.emit(AppEvent::RunChanged { run });
        self.emit_pool();
    }

    /// Fin de turno: revisión, falla o detenida. Después trae resumen y costo.
    fn settle(&self, run_id: &str, aborted: bool, error: Option<String>) {
        if self.lock().live.get(run_id).is_some_and(|l| l.cutting) {
            return; // el turno que detuviste: lo que le hayas escrito después todavía no empieza
        }
        self.expire_dialogs(run_id, "caducó");
        let Ok(Some(run)) = self.db.run_get(run_id) else { return };
        if !run.state.is_active() {
            return; // ya detenida por el usuario (o un evento viejo)
        }
        let result = if aborted {
            self.db.run_apply(run_id, RunEvent::Stop)
        } else if let Some(e) = &error {
            let r = self.mark_failed(run_id, RunEvent::Failed, e);
            if run.origin != "routine" {
                self.add_inbox("failure", run_id, e); // la de una rutina va en su aviso (routine_finished)
            }
            r
        } else {
            self.db.run_apply(run_id, RunEvent::TurnEnded)
        };
        match result {
            Ok((run, task)) => {
                if let Some(task) = task {
                    self.emit(AppEvent::TaskChanged { task });
                }
                let state = run.state;
                self.emit(AppEvent::RunChanged { run: run.clone() });
                self.after_state(&run);
                let me = self.arc();
                let rid = run_id.to_string();
                tauri::async_runtime::spawn(async move { me.finish_turn(rid, state).await });
            }
            Err(e) => eprintln!("[pool] fin de turno de {run_id}: {e}"),
        }
    }

    async fn finish_turn(self: Arc<Self>, run_id: String, state: RunState) {
        let routine = self.db.run_get(&run_id).ok().flatten().is_some_and(|r| r.origin == "routine");
        if !routine {
            // Buscar dentro de las conversaciones: lo de este turno ya está en su archivo de sesión.
            let db = self.db.clone();
            let rid = run_id.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Ok(Some(r)) = db.run_get(&rid) {
                    if let Err(e) = crate::sessions::index_conversations(&db, Some(&r.task_id)) {
                        eprintln!("[buscar] {rid}: {e}");
                    }
                }
            });
        }
        let Some(proc) = self.proc_of(&run_id) else {
            if routine {
                self.routine_finished(&run_id, state, None);
            }
            return;
        };
        if state != RunState::Review {
            // Falló o se cortó: lo que no leyó sigue en la fila del motor y se colaría con tu siguiente mensaje.
            let unread = self.take_unread(&run_id, &proc).await;
            self.give_back(&run_id, unread, false);
        }
        let text = proc
            .request(json!({"type": "get_last_assistant_text"}), Duration::from_secs(15))
            .await
            .ok()
            .and_then(|r| ok_or_error(&r).ok().and_then(|d| d.get("text").and_then(Value::as_str).map(String::from)));
        let stats = proc
            .request(json!({"type": "get_session_stats"}), Duration::from_secs(15))
            .await
            .ok()
            .and_then(|r| ok_or_error(&r).ok().cloned());
        let mut patch = RunPatch { summary: text.as_deref().map(|t| clip(t, 600)), ..Default::default() };
        if let Some(s) = &stats {
            let (tin, tout, cost) = session_totals(s);
            patch.tokens = Some((tin, tout));
            patch.cost = cost;
        }
        if let Ok(run) = self.db.run_update(&run_id, &patch) {
            self.emit(AppEvent::RunChanged { run });
        }
        if routine {
            self.routine_finished(&run_id, state, text);
            return;
        }
        // Terminó preguntándote algo: te espera con eso. Un turno que terminó sin pregunta es una entrega, no algo «para
        // revisar»: no crea aviso (se ve en el menú, en Inicio y en la conversación).
        if let Some(q) = text.as_deref().filter(|_| state == RunState::Review).and_then(asked) {
            self.add_inbox_with("question", &run_id, &clip(&q.notice, 600), Some(json!(q)));
        }
    }

    fn on_exit(&self, run_id: &str, generation: u64, code: Option<i32>) {
        let (was_stopping, handing, pid, background, unread) = {
            let mut i = self.lock();
            match i.live.get_mut(run_id) {
                Some(l) if l.generation == generation => {
                    let r = (l.stopping, l.handing.is_some(), l.proc.pid, l.tracker.background(), std::mem::take(&mut l.tracker.queue));
                    if let Some(l) = i.live.remove(run_id) {
                        i.last_exit.insert(run_id.to_string(), (code, l.stderr_tail));
                    }
                    r
                }
                _ => return, // proceso viejo
            }
        };
        // Todo lo que ese proceso tenía o esperaba del repartidor se libera.
        let grants = self.lock().broker.drop_owner(&Owner { run_id: run_id.to_string(), generation });
        self.send_grants(grants);
        self.emit(AppEvent::RunProcess { run_id: run_id.to_string(), pid, alive: false, code });
        self.background_changed(run_id, Vec::new());
        self.emit_pool();
        if background > 0 {
            // Lo de fondo (subagentes, comandos) murió con el proceso: nada muere en silencio.
            self.add_inbox("info", run_id, &background_lost(background, was_stopping));
            if let Ok(Some(r)) = self.db.run_get(run_id) {
                if !r.state.is_active() && r.activity.is_some() {
                    if let Ok(run) = self.db.run_update(run_id, &RunPatch { activity: Some(None), ..Default::default() }) {
                        self.emit(AppEvent::RunChanged { run });
                    }
                }
            }
        }
        let run = self.db.run_get(run_id).ok().flatten();
        // Terminó (aceptada, descartada, detenida, fallida o en revisión y sin uso): su retrospectiva.
        if let Some(r) = run.as_ref().filter(|r| !r.state.is_active()) {
            if let Some(f) = r.session_file.as_deref() {
                self.retro.push(&r.id, f, false);
            }
        }
        let give_back = |q: Vec<Queued>| self.give_back(run_id, q.into_iter().map(|q| q.text).collect(), false);
        // Sin trabajo se reanuda cuando haga falta; lo que no leyó no se queda esperando a eso.
        let Some(run) = run.filter(|r| !was_stopping && r.state.is_active()) else {
            give_back(unread);
            self.pump();
            return;
        };
        if run.state == RunState::Starting || handing {
            // Murió sin aceptar su mensaje: lo reintenta `launch` con el mismo. Lo que ya le habías escrito detrás, a ti.
            give_back(unread);
            self.pump();
            return;
        }
        self.expire_dialogs(run_id, "caducó");
        let crashes = {
            let mut i = self.lock();
            let v = i.crashes.entry(run_id.to_string()).or_default();
            v.retain(|t| t.elapsed() < self.cfg.recover_window);
            v.push(Instant::now());
            v.len()
        };
        if crashes <= self.cfg.recover_max {
            // Antes de cambiar el estado: si la detienes en este instante, se lo lleva quien la detiene.
            let turn = Turn { message: Outgoing::from(RECOVERY_PROMPT), after: unread };
            self.lock().messages.insert(run_id.to_string(), turn);
            if let Some(run) = self.restart(run_id) {
                self.back_to_work(run_id);
                let _ = self.db.run_update(
                    run_id,
                    &RunPatch { activity: Some(Some(format!("recuperándose de una caída ({crashes}/{})", self.cfg.recover_max))), ..Default::default() },
                );
                self.emit(AppEvent::RunChanged { run });
            }
            let me = self.arc();
            let rid = run_id.to_string();
            tauri::async_runtime::spawn(async move { me.launch(rid).await });
        } else {
            let why = format!("Pi se cayó {crashes} veces en {} s (último código: {code:?})", self.cfg.recover_window.as_secs());
            if let Ok((run, _)) = self.mark_failed(run_id, RunEvent::Crashed { recoverable: false }, &why) {
                self.add_inbox("failure", run_id, &why);
                self.emit(AppEvent::RunChanged { run: run.clone() });
                self.after_state(&run);
            }
            give_back(unread);
        }
        self.pump();
    }

    // ─────────────────────── Mantenimiento ───────────────────────

    /// Al abrir Pilas: lo que quedó activo de la vez anterior ya no tiene proceso.
    fn recover_after_restart(&self) {
        // Los avisos «para revisar» de antes ya no existen como estado (un turno terminado es una entrega):
        // los que quedaron abiertos se dan por resueltos una sola vez.
        if let Ok(open) = self.db.inbox_list(true, None) {
            for item in open.iter().filter(|i| i.kind == "review") {
                let _ = self.db.inbox_resolve(&item.id, "entregó");
            }
        }
        // «N procesos en segundo plano» de la vez anterior: esos procesos ya no existen.
        if let Ok(done) = self.db.runs_in_states(&[RunState::Review, RunState::Failed, RunState::Stopped]) {
            for run in done.iter().filter(|r| r.activity.is_some()) {
                let _ = self.db.run_update(&run.id, &RunPatch { activity: Some(None), ..Default::default() });
            }
        }
        let left = self.db.runs_unread().unwrap_or_default();
        self.lock().left_over = left.clone();
        let Ok(stale) = self.db.runs_in_states(&RunState::ALL.into_iter().filter(|s| s.is_active()).collect::<Vec<_>>()) else {
            return;
        };
        for run in stale {
            if self.db.run_apply(&run.id, RunEvent::Stop).is_ok() {
                let _ = self.db.run_update(&run.id, &RunPatch { activity: Some(None), ..Default::default() });
                let _ = self.db.inbox_resolve_for_run(&run.id, &["permission", "question"], None, "caducó");
                if run.origin == "routine" {
                    let _ = self.db.run_update(&run.id, &RunPatch { error: Some(Some("Se interrumpió porque Pilas se cerró.".into())), ..Default::default() });
                    self.routine_finished(&run.id, RunState::Failed, None);
                } else {
                    let next = if left.contains_key(&run.id) { "Lo que no alcanzó a leer está en su caja: mándalo para continuar." } else { "Escríbele para continuar." };
                    self.add_inbox("info", &run.id, &format!("Se interrumpió porque Pilas se cerró. {next}"));
                }
            }
        }
    }

    fn reap(&self) {
        self.emit_pulses();
        self.watch_stalls();
        self.watch_quiet();
        self.lend_places();
        // Un modelo local que espera lugar en la GPU entra cuando el otro programa la suelta.
        if self.gpu_free_mb().is_some() {
            self.pump();
        }
        // Embeddings compartidos: siguen mientras haya procesos; sin ninguno, se apagan tras el mismo
        // rato que un proceso inactivo.
        if self.lock().live.is_empty() {
            self.embed.reap(self.cfg.idle_timeout);
            // Sin procesos de Pi (ni pruebas de agentes con modelo local), el router también se va.
            if let Some(l) = crate::local::global() {
                if crate::agents::local_test_running() {
                    l.touch();
                } else {
                    l.reap(if crate::local::splash_ok() { crate::local::PAUSA_SPLASH } else { self.cfg.idle_timeout });
                }
            }
        } else {
            self.embed.touch();
            if let Some(l) = crate::local::global() {
                l.touch();
            }
        }
        let (expired, grants) = self.lock().broker.expire(Instant::now(), TURN_TTL_MODEL, TURN_TTL_DESKTOP, TURN_TTL_FILE);
        for a in &expired {
            eprintln!("[turnos] venció el turno de {} de {} ({}): nadie lo soltó", a.resource.label(), a.owner.run_id, a.who);
        }
        self.send_grants(grants);
        if !expired.is_empty() {
            self.emit_pool();
        }
        self.retire_idle(self.cfg.idle_timeout);
    }

    /// Apaga los procesos sin nada vivo que llevan ese rato sin usarse; siguen donde iban al escribirles. Con cero:
    /// ya, para que tomen un cambio que solo se lee al arrancar (los conectores).
    pub fn retire_idle(&self, after: Duration) {
        let candidates: Vec<String> = {
            let i = self.lock();
            i.live
                .iter()
                .filter(|(id, l)| {
                    idle_reapable(
                        l.stopping,
                        !l.tracker.open_dialogs.is_empty(),
                        l.tracker.background(),
                        l.last_used.elapsed(),
                        after,
                        i.admitted.contains(*id),
                    )
                })
                .map(|(id, _)| id.clone())
                .collect()
        };
        for id in candidates {
            if self.db.run_get(&id).ok().flatten().is_some_and(|r| r.state.is_active()) {
                continue;
            }
            let proc = {
                let mut i = self.lock();
                i.live.get_mut(&id).map(|l| {
                    l.stopping = true;
                    l.proc.clone()
                })
            };
            if let Some(p) = proc {
                p.kill();
            }
        }
    }

    /// Un latido por registro o línea de error, como mucho uno por segundo por ejecución (mientras
    /// escribe, la ventana ya lo sabe por sus eventos; este es para las que trabajan a disgusto).
    fn pulse(&self, run_id: &str, generation: u64) {
        let send = {
            let mut i = self.lock();
            match i.live.get_mut(run_id).filter(|l| l.generation == generation) {
                Some(l) if l.last_pulse.elapsed() >= Duration::from_secs(1) => {
                    l.last_pulse = Instant::now();
                    true
                }
                _ => false,
            }
        };
        if send {
            self.emit(AppEvent::RunPulse { run_id: run_id.to_string(), idle_ms: 0 });
        }
    }

    /// Latido de las ejecuciones que llevan un rato sin mandar nada (desde 15 s), aunque la ventana no
    /// las tenga abiertas: así puede decir «sin novedad 2:10» de cualquier tarea, no solo de la abierta.
    fn emit_pulses(&self) {
        let beats: Vec<(String, u64)> = {
            let i = self.lock();
            i.live
                .iter()
                .filter(|(_, l)| !l.stopping)
                .filter_map(|(id, l)| {
                    let idle = l.last_output.elapsed();
                    (idle >= Duration::from_secs(15)).then(|| (id.clone(), idle.as_millis() as u64))
                })
                .collect()
        };
        for (run_id, idle_ms) in beats {
            self.emit(AppEvent::RunPulse { run_id, idle_ms });
        }
    }

    /// Vigilante: una ejecución trabajando que espera al modelo (turno en curso, sin herramientas ni
    /// diálogos; `Tracker::waiting_for_model`) y cuyo proceso no manda nada —ni texto, ni reintentos, ni
    /// líneas de error— en `stall_timeout`: el proveedor se colgó. Queda fallida con el motivo (aviso en
    /// Inicio, o el de su rutina), su lugar se libera y se le puede volver a escribir; a Pi se le pide
    /// abortar el turno y, si tampoco contesta, se cierra su proceso. Esperar turno del repartidor no
    /// cuenta (la ejecución está `Waiting`, no `Working`).
    fn watch_stalls(&self) {
        let candidates: Vec<(String, u64, Duration)> = {
            let i = self.lock();
            i.live
                .iter()
                .filter(|(_, l)| !l.stopping && !l.stalled && l.tracker.waiting_for_model())
                .filter_map(|(id, l)| {
                    let local = i.slots.get(id).is_some_and(|s| s.local);
                    let limit = if local { self.cfg.stall_timeout_local } else { self.cfg.stall_timeout };
                    (l.last_main.elapsed() >= limit).then(|| (id.clone(), l.generation, limit))
                })
                .collect()
        };
        for (id, generation, limit) in candidates {
            if !self.db.run_get(&id).ok().flatten().is_some_and(|r| r.state == RunState::Working) {
                continue;
            }
            let proc = {
                let mut i = self.lock();
                match i.live.get_mut(&id).filter(|l| l.generation == generation && !l.stalled) {
                    Some(l) => {
                        l.stalled = true;
                        l.cutting = true;
                        l.proc.clone()
                    }
                    None => continue,
                }
            };
            self.fail_stalled(&id, limit.as_secs().div_ceil(60));
            let me = self.arc();
            tauri::async_runtime::spawn(async move {
                let unread = me.take_unread(&id, &proc).await;
                me.give_back(&id, unread, false);
                let late = me.cut(&id, &proc).await;
                me.give_back(&id, late, false);
            });
        }
    }

    /// La falla del vigilante: la de una ejecución tuya va a Inicio como cualquier falla; la de una
    /// corrida de rutina, en el aviso de su rutina.
    fn fail_stalled(&self, run_id: &str, minutes: u64) {
        let Ok(Some(run)) = self.db.run_get(run_id) else { return };
        if run.origin != "routine" {
            let why = format!("El modelo no respondió en {minutes} min: se canceló el turno (el proveedor pudo colgarse). Escríbele para reintentar.");
            self.fail(run_id, &why);
            return;
        }
        let why = format!("El modelo no respondió en {minutes} min: se canceló la corrida (el proveedor pudo colgarse).");
        eprintln!("[pool] {run_id}: {why}");
        if let Ok((run, _)) = self.mark_failed(run_id, RunEvent::Failed, &why) {
            self.emit(AppEvent::RunChanged { run: run.clone() });
            self.after_state(&run);
            self.routine_finished(run_id, RunState::Failed, None);
        }
    }

    fn fail(&self, run_id: &str, why: &str) {
        eprintln!("[pool] {run_id}: {why}");
        let Ok(Some(run)) = self.db.run_get(run_id) else { return };
        if !run.state.is_active() {
            return;
        }
        if let Ok((run, _)) = self.mark_failed(run_id, RunEvent::Failed, &clip(why, 800)) {
            self.add_inbox("failure", run_id, &clip(why, 280));
            self.emit(AppEvent::RunChanged { run: run.clone() });
            self.after_state(&run);
        }
    }

    // ─────────────────────── Ayudas ───────────────────────

    /// Falló, con su motivo: la ventana lo dice en la conversación con lo que trae este mismo aviso.
    fn mark_failed(&self, run_id: &str, event: RunEvent, why: &str) -> R<(Run, Option<Task>)> {
        let (_, task) = self.db.run_apply(run_id, event)?;
        let run = self.db.run_update(run_id, &RunPatch { error: Some(Some(why.into())), activity: Some(None), ..Default::default() })?;
        Ok((run, task))
    }

    /// Terminó una corrida de rutina: se cierra (su tarea no se lista), se apaga su proceso y deja su
    /// aviso —uno por rutina: reemplaza al anterior— con el resumen, lo que no se permitió o la falla;
    /// si la rutina lo pide, el resultado también queda en un archivo del proyecto. Detenida por ti:
    /// sin aviso.
    fn routine_finished(&self, run_id: &str, state: RunState, text: Option<String>) {
        let Ok(Some(run)) = self.db.run_get(run_id) else { return };
        let Some(routine_id) = run.routine_id.clone() else { return };
        let routine = self.db.routine_get(&routine_id).ok().flatten();
        let outcome = match state {
            RunState::Failed => "failed",
            RunState::Stopped => "stopped",
            _ if !run.denied.is_empty() => "denied",
            _ => "ok",
        };
        match self.db.routine_run_finish(run_id) {
            Ok((run, task)) => {
                self.emit(AppEvent::TaskChanged { task });
                self.emit(AppEvent::RunChanged { run });
            }
            Err(e) => eprintln!("[rutinas] no pude cerrar {run_id}: {e}"),
        }
        self.retire(run_id);
        if outcome == "stopped" {
            return;
        }
        if let Ok(old) = self.db.routine_open_notices(&routine_id) {
            for n in &old {
                let _ = self.db.inbox_resolve(&n.id, "reemplazado");
            }
            if !old.is_empty() {
                self.emit(AppEvent::InboxChanged { item: None });
            }
        }
        let text = text.or_else(|| run.summary.clone()).unwrap_or_default();
        let title = routine.as_ref().map(|r| r.title.clone()).unwrap_or_else(|| self.task_title(run_id).unwrap_or_else(|| "Rutina".into()));
        let file = match (&routine, outcome) {
            (Some(r), "ok" | "denied") if r.output == "file" && !text.trim().is_empty() => match write_routine_file(&run, r, &text) {
                Ok(p) => Some(p),
                Err(e) => {
                    eprintln!("[rutinas] no pude guardar el resultado de {run_id}: {e}");
                    None
                }
            },
            _ => None,
        };
        let body = match outcome {
            "failed" => run.error.clone().unwrap_or_else(|| "La corrida falló.".into()),
            "denied" => {
                let reasons: Vec<String> = run.denied.iter().map(|d| d.reason.clone()).collect();
                clip(&format!("Sin permiso para {}. {}", reasons.join("; "), text.trim()), 280)
            }
            _ => clip(text.trim(), 280),
        };
        // La revisión semanal (F4.4) deja propuestas (una por proyecto): el aviso lleva a revisarlas.
        let proposals: Vec<Value> = self
            .db
            .proposals_list(None, Some(&run.task_id), true)
            .unwrap_or_default()
            .iter()
            .map(|p| json!({"id": p.id, "projectId": p.project_id}))
            .collect();
        let payload = json!({"routineId": routine_id, "outcome": outcome, "denied": run.denied, "file": file, "proposals": proposals});
        match self.db.inbox_add(&NewInbox { kind: "routine".into(), run_id: Some(run_id.into()), title, body, payload: Some(payload) }) {
            Ok(item) => self.emit(AppEvent::InboxChanged { item: Some(item) }),
            Err(e) => eprintln!("[rutinas] aviso: {e}"),
        }
    }

    /// Aviso en Inicio que no es de una tarea (p. ej. «Pi 1.9.0 disponible»); `payload.open` dice adónde lleva.
    pub fn notice(&self, title: &str, body: &str, payload: serde_json::Value) {
        match self.db.inbox_add(&NewInbox { kind: "info".into(), run_id: None, title: title.into(), body: body.into(), payload: Some(payload) }) {
            Ok(item) => self.emit(AppEvent::InboxChanged { item: Some(item) }),
            Err(e) => eprintln!("[pool] aviso: {e}"),
        }
    }

    fn add_inbox(&self, kind: &str, run_id: &str, body: &str) {
        self.add_inbox_with(kind, run_id, body, None);
    }

    fn add_inbox_with(&self, kind: &str, run_id: &str, body: &str, payload: Option<Value>) {
        let title = self.task_title(run_id).unwrap_or_else(|| "Ejecución".into());
        match self.db.inbox_add(&NewInbox { kind: kind.into(), run_id: Some(run_id.into()), title, body: body.into(), payload }) {
            Ok(item) => self.emit(AppEvent::InboxChanged { item: Some(item) }),
            Err(e) => eprintln!("[pool] aviso: {e}"),
        }
    }

    fn stderr_tail(&self, run_id: &str) -> String {
        self.lock()
            .live
            .get(run_id)
            .map(|l| l.stderr_tail.iter().rev().take(3).rev().cloned().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default()
    }

    /// Quién hace esta ejecución (worker.rs): el modelo elegido, un agente o Claude Code. Sin elección,
    /// la del proyecto y si no, el modelo predeterminado.
    fn worker_of(&self, run: &Run) -> R<crate::worker::Worker> {
        let project = self.db.task_get(&run.task_id)?.and_then(|t| self.db.project_get(&t.project_id).ok().flatten());
        let fallback = project.as_ref().and_then(|p| p.default_model.clone()).or_else(|| crate::pi::default_model(&self.cfg.agent_dir));
        let fallback = match run.model.as_deref() {
            // El modelo de un agente sin modelo propio: el del proyecto si es un modelo, si no el predeterminado.
            Some(m) if m.starts_with(crate::worker::AGENT_PREFIX) => fallback
                .filter(|f| !crate::worker::not_pi_model(f))
                .or_else(|| crate::pi::default_model(&self.cfg.agent_dir)),
            _ => fallback,
        };
        crate::worker::resolve(&self.cfg.agent_dir, project.as_ref().map(|p| p.folder.as_str()), run.model.as_deref(), fallback)
    }

    /// Apaga el proceso de una ejecución que ya no lo necesita (su salida no es una caída).
    fn retire(&self, run_id: &str) {
        let proc = {
            let mut i = self.lock();
            i.live.get_mut(run_id).map(|l| {
                l.stopping = true;
                l.proc.clone()
            })
        };
        if let Some(p) = proc {
            p.kill();
        }
    }

    /// ¿El modelo del proceso ve imágenes? Solo se pregunta si el mensaje lleva alguna (attachments.rs).
    async fn vision_of(&self, proc: &PiProc, message: &Outgoing) -> bool {
        if message.images.is_empty() {
            return false;
        }
        match proc.request(json!({"type": "get_state"}), Duration::from_secs(15)).await.as_ref().map(ok_or_error) {
            Ok(Ok(state)) => attachments::sees_images(state),
            _ => true,
        }
    }

    fn proc_of(&self, run_id: &str) -> Option<Arc<PiProc>> {
        self.lock().live.get(run_id).filter(|l| !l.stopping).map(|l| l.proc.clone())
    }

    fn touch(&self, run_id: &str) {
        if let Some(l) = self.lock().live.get_mut(run_id) {
            l.last_used = Instant::now();
        }
    }

    fn emit(&self, e: AppEvent) {
        (self.sink)(e);
    }

    pub fn emit_pool(&self) {
        let (active, queued, live, max_active, turns) = {
            let i = self.lock();
            (i.admitted.len(), i.queue.len(), i.live.len(), i.max_active, i.broker.snapshot())
        };
        self.emit(AppEvent::PoolChanged { active, queued, live, max_active, turns });
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn arc(&self) -> Arc<Pool> {
        self.me.upgrade().expect("el pool vive mientras se usa")
    }
}

/// Tokens (entrada + caché, salida) y costo de toda la conversación, de `get_session_stats`.
/// ¿Se puede apagar por inactividad el proceso de una ejecución? No si lo estamos apagando ya, si te
/// pregunta algo, si tiene subagentes o comandos de fondo vivos (morirían sin avisar; un servidor de
/// desarrollo puede pasar horas sin escribir nada), si no lleva `idle_timeout` sin actividad o si ocupa
/// lugar en el pool (trabaja).
fn idle_reapable(stopping: bool, asking: bool, background: usize, idle: Duration, idle_timeout: Duration, admitted: bool) -> bool {
    !stopping && !asking && background == 0 && idle >= idle_timeout && !admitted
}

/// ¿Una ejecución que te pregunta le presta su lugar a la cola? Pasado `grace`, si no le corre nada de fondo.
/// Con un modelo local no: solo cabe uno cargado, y al contestarle lo necesitaría de vuelta.
fn lends_place(asking: Option<Duration>, background: usize, local: bool, grace: Duration) -> bool {
    asking.is_some_and(|t| t >= grace) && background == 0 && !local
}

/// Sin con qué trabajar, Pi contesta en inglés cómo entrar desde una terminal: en Pilas se conecta en Equipo.
fn in_plain(why: String) -> String {
    let provider = why.split_once("No API key found for ").and_then(|(_, p)| p.split(['.', '\n']).next()).map(|p| p.trim().trim_matches('"'));
    match provider {
        Some(p) if p != "the selected model" => format!("Falta conectar {p}: hazlo en Equipo › Modelos y mándalo otra vez."),
        None if !why.contains("No models available") => why,
        _ => "Todavía no hay con qué trabajar: conecta un proveedor en Equipo › Modelos y mándalo otra vez.".into(),
    }
}

/// Un mensaje que no se leyó, como lo escribiste: sin lo que Pilas le agrega para el modelo.
fn as_written(text: &str) -> String {
    let text = text.strip_prefix(ROUTE_NEWS).and_then(|t| t.split_once("\n\n")).map_or(text, |(_, yours)| yours);
    let text = attachments::without_notes(text).replace(&format!("\n\n{FROM_PHONE}"), "");
    text.trim_start_matches(FROM_PHONE).trim().to_string()
}

/// «Detener» un subagente o comando: el mismo comando en Pi (pilas-bridge.ts) y en Claude Code (claude-rpc.ts).
fn stop_command(id: &str) -> Value {
    json!({"type": "prompt", "message": format!("/pilas-stop {id}")})
}

/// Aviso de Inicio cuando el proceso de una tarea se cierra con trabajo de fondo vivo.
fn background_lost(n: usize, we_stopped: bool) -> String {
    let what = if n == 1 { "Se detuvo 1 proceso en segundo plano".to_string() } else { format!("Se detuvieron {n} procesos en segundo plano") };
    if we_stopped { format!("{what} al apagar el proceso de esta tarea.") } else { format!("{what}: el proceso de esta tarea se cerró.") }
}

fn session_totals(s: &Value) -> (i64, i64, Option<f64>) {
    let n = |p: &str| s.pointer(p).and_then(Value::as_i64).unwrap_or(0);
    (n("/tokens/input") + n("/tokens/cacheRead"), n("/tokens/output"), s.get("cost").and_then(Value::as_f64))
}

/// Resultado de una rutina en la carpeta del proyecto: `Rutinas/<nombre>/<AAAA-MM-DD HHmm>.md`.
fn write_routine_file(run: &Run, routine: &crate::db::Routine, text: &str) -> Result<String, String> {
    use chrono::{DateTime, Local};
    let when = DateTime::from_timestamp_millis(run.created_at).map(|t| t.with_timezone(&Local)).unwrap_or_else(Local::now);
    let safe: String = routine
        .title
        .chars()
        .map(|c| if c.is_alphanumeric() || " -_.,()".contains(c) { c } else { '-' })
        .collect::<String>()
        .trim()
        .trim_end_matches('.')
        .to_string();
    let dir = PathBuf::from(&run.cwd).join("Rutinas").join(if safe.is_empty() { "rutina".to_string() } else { clip(&safe, 60) });
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{}.md", when.format("%Y-%m-%d %H%M")));
    let body = format!(
        "# {}\n\n_{} · {}_\n\n{}\n",
        routine.title,
        crate::schedule::short_date(&when),
        if routine.schedule_text.is_empty() { routine.schedule.as_str() } else { routine.schedule_text.as_str() },
        text.trim()
    );
    std::fs::write(&path, body).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// Hash de un texto para comparar sin guardarlo (la ruta que vio una conversación).
fn text_hash(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    h.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prestar_el_lugar_mientras_te_pregunta() {
        let grace = Duration::from_secs(300);
        let long = Some(Duration::from_secs(301));
        assert!(lends_place(long, 0, false, grace));
        assert!(!lends_place(None, 0, false, grace), "no te pregunta nada");
        assert!(!lends_place(Some(Duration::from_secs(20)), 0, false, grace), "puedes contestar en un momento");
        assert!(!lends_place(long, 1, false, grace), "algo suyo sigue corriendo");
        assert!(!lends_place(long, 0, true, grace), "modelo local: solo cabe uno");
    }

    /// El reaper no apaga un proceso con subagentes o comandos de fondo vivos (morirían sin avisar),
    /// aunque lleve mucho sin escribir nada; sin ellos, sí, pasado el tiempo de inactividad.
    #[test]
    fn apagar_por_inactividad() {
        let limit = Duration::from_secs(600);
        let long = Duration::from_secs(3600);
        assert!(idle_reapable(false, false, 0, long, limit, false), "inactivo y sin nada vivo: se apaga");
        assert!(!idle_reapable(false, false, 1, long, limit, false), "un comando de fondo vivo");
        assert!(!idle_reapable(false, false, 3, long, limit, false), "subagentes de fondo vivos");
        assert!(!idle_reapable(false, false, 0, Duration::from_secs(5), limit, false), "aún no pasa el tiempo");
        assert!(!idle_reapable(false, true, 0, long, limit, false), "te pregunta algo");
        assert!(!idle_reapable(false, false, 0, long, limit, true), "ocupa lugar (trabaja)");
        assert!(!idle_reapable(true, false, 0, long, limit, false), "ya se está apagando");
        let plain = |why: &str| in_plain(why.to_string());
        assert!(plain("Pi rechazó `prompt`: No API key found for the selected model.\n\nUse /login to log into…").starts_with("Todavía no hay con qué trabajar"));
        assert!(plain("Pi rechazó `prompt`: No API key found for zai.\n\nUse /login…\nWarning: No models available.").starts_with("Falta conectar zai: "));
        assert_eq!(plain("Pi terminó antes de responder (código 1)"), "Pi terminó antes de responder (código 1)");
        assert_eq!(background_lost(1, true), "Se detuvo 1 proceso en segundo plano al apagar el proceso de esta tarea.");
        assert_eq!(background_lost(2, false), "Se detuvieron 2 procesos en segundo plano: el proceso de esta tarea se cerró.");
    }
}
