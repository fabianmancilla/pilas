//! Telegram como otra cara de Pilas (docs/UX-TELEGRAM.md): le escribes a tu bot y entra como una
//! conversación normal del proyecto del chat; lo que Pilas necesita de ti (preguntas, permisos, fallas)
//! llega a Telegram y se responde ahí con botones. Nada nuevo para el modelo: los mismos permisos y las
//! mismas herramientas (`task_manage`, `routine_manage`, `project_manage`).
//!
//! - **Servicio**: dos ciclos como el de las rutinas (scheduler.rs). Uno lee Telegram (sondeo largo de
//!   `getUpdates`, hasta 25 s por llamada; telegram_api.rs) y otro atiende los eventos de Pilas (el `Sink`
//!   de lib.rs los deja en un canal), así uno no espera al otro. Sin token, el lector duerme hasta que
//!   cambie algo en Ajustes (`poke`).
//! - **Quién**: solo los chats emparejados (`telegram_chats`). El emparejamiento lo inicia la ventana
//!   (Ajustes › Telegram: un código de 6 dígitos que vale 10 minutos) y se confirma con `/start <código>`
//!   desde Telegram: por medio del bot corre un agente con shell, así que solo entra quien vea la pantalla
//!   de Pilas. Un desconocido no recibe respuesta.
//! - **Respuesta completa**: `run.summary` solo trae 600 caracteres (runs.rs › clip), así que se lee el
//!   último mensaje del asistente de la sesión JSONL (sessions.rs).
//! - **Formato**: telegram_render.rs (Markdown y bloques → HTML de Telegram, en mensajes de ≤ 4,096).
//! - **De Pilas hacia ti**: la herramienta `telegram_send` (operate.rs) manda archivos, imágenes o un mensaje corto a
//!   mitad de la tarea (`parcel` revisa, `send_parcel` manda). Solo a chats emparejados.
//! - **Avisos de otras tareas**: esperan mientras uses la computadora y salen si te vas sin atenderlos (`at_desk`).
//! - **Token**: `<agent>/telegram.json` con 0600, como `auth.json`. La ventana nunca lo recibe: solo
//!   «conectado como @bot».

use std::{
    collections::hash_map::RandomState,
    collections::HashMap,
    hash::{BuildHasher, Hasher},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex as StdMutex, MutexGuard},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;
use tokio::sync::{mpsc::UnboundedReceiver, Notify};

use crate::{
    attachments::{self, Attachment, Outgoing},
    db::{now_ms, Db, InboxItem, Project, Run, TgChat, GENERAL},
    model::RunState,
    pool::{AppEvent, Pool, PromptMode, RETRY},
    runs::clip,
    telegram_api::{ApiErr, Bot},
    telegram_render::{self as render},
    work,
};

/// Ajuste: "0" apaga que también lleguen los avisos de otras tareas.
pub const ALERTS_KEY: &str = "telegram.alerts";
/// Ajuste: "0" manda los avisos de otras tareas aunque estés usando la computadora.
pub const AWAY_ONLY_KEY: &str = "telegram.away_only";
/// Sin tocar teclado ni ratón este rato, ya no estás en la computadora.
const AWAY: Duration = Duration::from_secs(120);
/// Cada cuánto se revisa si ya te fuiste (solo con avisos esperando).
const AWAY_CHECK: Duration = Duration::from_secs(15);
/// Al final de lo que escribes desde Telegram: así el modelo sabe que lees en el celular (engine/extensions/rules.ts).
pub const FROM_PHONE: &str = "(Desde Telegram)";
/// Topes de la Bot API para mandar: un archivo, y una foto que se ve en el chat.
const MAX_SEND: u64 = 50 * 1024 * 1024;
const MAX_PHOTO: u64 = 10 * 1024 * 1024;
const MAX_SEND_COUNT: usize = 10;
/// Un pie de foto admite 1,024 caracteres; más largo va como mensaje aparte.
const MAX_CAPTION: usize = 1000;
/// Hasta dónde se leyó de Telegram: sobrevive reinicios, nada se repite.
const OFFSET_KEY: &str = "telegram.offset";
/// Cuánto vale el código de emparejamiento.
const PAIR_MS: i64 = 10 * 60_000;
const START_DELAY: Duration = Duration::from_secs(4);
/// `timeout` (segundos) del sondeo largo; curl espera `CALL` (telegram_api.rs).
const POLL: i64 = 25;
/// Tope de la Bot API para bajar un archivo (`getFile`).
const MAX_TG_FILE: i64 = 20 * 1024 * 1024;
/// Cuánto se espera a que lleguen todos los mensajes de un álbum antes de entregarlos juntos.
const ALBUM_WAIT: Duration = Duration::from_millis(1200);
const FALTA_MOTOR: &str = "para transcribir audios falta bajar el motor de dictado (≈ 600 MB, una sola vez). En la ventana de Pilas, toca el micrófono de la caja de escribir y acepta la descarga; luego mándame el audio otra vez";

/// Lo que aparece en el menú «/» de Telegram.
const COMMANDS: [(&str, &str); 6] = [
    ("proyecto", "En qué proyecto trabaja este chat (botones), o /proyecto Nombre"),
    ("nueva", "Otra conversación: lo que siga abre una tarea nueva"),
    ("estado", "Qué trabaja en Pilas y qué te espera"),
    ("parar", "Detiene la conversación de este chat"),
    ("cancelar", "Cancela la pregunta de texto que te hice"),
    ("ayuda", "Qué puedes mandarle"),
];

const HELP: &str = "<b>Comandos</b>\n\
/proyecto — en qué proyecto trabaja este chat (con botones), o /proyecto Nombre\n\
/nueva — otra conversación; lo que sigas abre una tarea nueva\n\
/estado — qué trabaja en Pilas y qué te espera\n\
/parar — detiene la conversación de este chat\n\
/cancelar — cancela la pregunta de texto que te hice\n\
/ayuda — esto\n\
\n\
Fotos y documentos llegan como adjuntos (hasta 20 MB); las notas de voz las transcribo con el dictado de Pilas. Pídeme «mándame el archivo» y te lo mando aquí (hasta 50 MB).\n\
\n\
Lo demás se lo pides en texto: tu mensaje continúa la conversación. Y con lenguaje natural puedes mover tareas, crear rutinas o cambiar proyectos: te pediré confirmar.";

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BotState {
    /// Sin token, o token que Telegram rechazó (el motivo está en `error`).
    #[default]
    Off,
    /// Leyendo mensajes.
    Polling,
    /// Sin conexión u otro problema que se sigue intentando.
    Error,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    pub code: String,
    pub expires_at: i64,
    /// «@nombre» del bot.
    pub bot: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatView {
    pub chat_id: i64,
    pub user_id: i64,
    pub first_name: String,
    pub project_id: String,
    pub project_name: String,
    pub run_id: Option<String>,
    pub created_at: i64,
}

/// Lo que ve Ajustes › Telegram. Nunca trae el token.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub configured: bool,
    pub bot: Option<String>,
    pub state: BotState,
    pub error: Option<String>,
    pub alerts: bool,
    /// Los avisos de otras tareas esperan mientras uses la computadora.
    pub away_only: bool,
    pub chats: Vec<ChatView>,
    pub pairing: Option<Pairing>,
}

/// Lo que trae un mensaje además del texto: un archivo (foto, documento, video, sticker…) o una nota de voz.
#[derive(Clone, Debug, PartialEq)]
struct Media {
    file_id: String,
    name: String,
    size: Option<i64>,
    voice: bool,
}

/// Los mensajes de un álbum (varias fotos o archivos mandados juntos) se juntan en uno solo.
#[derive(Clone)]
struct Album {
    first: Instant,
    items: Vec<(String, Media)>,
}

enum Fetched {
    File(Attachment),
    Voice(String),
}

type Decoder = Arc<dyn Fn(&Path, &Path) -> Result<(), String> + Send + Sync>;
type Idle = Arc<dyn Fn() -> Option<Duration> + Send + Sync>;
type Transcriber = Arc<dyn Fn(&Path, &str) -> Result<String, String> + Send + Sync>;

/// Lo que el agente manda por Telegram, ya revisado (`Telegram::parcel`).
#[derive(Debug)]
pub struct Parcel {
    chats: Vec<TgChat>,
    run: Run,
    pub text: String,
    pub files: Vec<PathBuf>,
    /// El primero que parece traer llaves o contraseñas: se confirma siempre.
    pub delicate: Option<String>,
}

/// Una tarjeta de diálogo mandada a Telegram: al resolverse, se le quitan los botones.
#[derive(Clone, Debug)]
struct Card {
    dialog_id: String,
    item_id: String,
    run_id: String,
    chat_id: i64,
    message_id: i64,
    method: String,
    options: Vec<String>,
    /// El HTML tal cual se mandó (para volver a mandarlo o editarlo).
    text: String,
}

#[derive(Default)]
struct Inner {
    configured: bool,
    bot: Option<Bot>,
    username: Option<String>,
    state: BotState,
    error: Option<String>,
    offset: i64,
    /// Tarjetas de diálogo sin resolver, por `diálogo:chat`.
    cards: HashMap<String, Card>,
    /// Último estado visto de cada corrida (la respuesta se manda solo al terminar el turno).
    seen: HashMap<String, RunState>,
    /// Cuántos mensajes del asistente tenía la sesión la última vez que se mandó algo de esa corrida.
    sent: HashMap<String, usize>,
    /// Diálogo de texto (input/editor) que espera tu siguiente mensaje, por chat.
    inputs: HashMap<i64, String>,
    /// Etiquetas de `:::opciones` del último mensaje de una corrida: (opciones, chat, mensaje).
    labels: HashMap<String, (Vec<render::Opt>, i64, i64)>,
    /// Errores de red seguidos (para el retraso y el aviso).
    misses: u32,
    /// Álbumes a medio llegar, por (chat, grupo).
    albums: HashMap<(i64, String), Album>,
    /// Lo que se mandó mientras la conversación arrancaba, por chat: se le pasa en cuanto trabaja.
    held: HashMap<i64, Outgoing>,
    /// Avisos de otras tareas que esperan a que dejes la computadora (ids de Inicio).
    waiting: Vec<String>,
    /// Corridas que reintentaste desde un chat sin ser su conversación: ahí se dice en qué acabaron.
    watch: HashMap<String, i64>,
}

pub struct Telegram {
    db: Arc<Db>,
    pool: Arc<Pool>,
    subs: work::Subscribers,
    file: PathBuf,
    wake: Notify,
    pair: StdMutex<Option<(String, i64)>>,
    inner: StdMutex<Inner>,
    /// Otra dirección para la Bot API (las pruebas) y el tope de las esperas (también).
    base: Option<String>,
    cap: Duration,
    /// Las pruebas ponen los suyos: cómo se decodifica un audio a WAV y cómo se transcribe.
    decoder: Option<Decoder>,
    transcriber: Option<Transcriber>,
    album_wait: Duration,
    /// Cuánto hace que nadie usa la computadora; sin él (las pruebas), nunca estás.
    idle: Option<Idle>,
}

type Button = (String, String);

impl Telegram {
    /// Sin sus ciclos (las pruebas); `start` los arranca.
    fn new(db: Arc<Db>, pool: Arc<Pool>, subs: work::Subscribers, file: PathBuf) -> Arc<Telegram> {
        let offset = db.setting_get(OFFSET_KEY).ok().flatten().and_then(|v| v.parse().ok()).unwrap_or(0);
        Arc::new(Telegram { db, pool, subs, file, wake: Notify::new(), pair: StdMutex::new(None), inner: StdMutex::new(Inner { offset, ..Default::default() }), base: None, cap: Duration::MAX, decoder: None, transcriber: None, album_wait: ALBUM_WAIT, idle: None })
    }

    /// El cliente para un token (en las pruebas, contra el Telegram falso).
    fn make_bot(&self, token: &str) -> Result<Bot, String> {
        let b = Bot::new(token)?;
        Ok(match &self.base {
            Some(x) => b.with_base(x),
            None => b,
        })
    }

    /// Arranca el servicio (y se guarda en Tauri con `app.manage`). `events`: lo que el `Sink` de lib.rs va dejando.
    pub fn start(db: Arc<Db>, pool: Arc<Pool>, subs: work::Subscribers, file: PathBuf, events: UnboundedReceiver<AppEvent>) -> Arc<Telegram> {
        let mut tg = Self::new(db, pool, subs, file);
        if let Some(t) = Arc::get_mut(&mut tg) {
            t.idle = Some(Arc::new(crate::platform::idle));
        }
        let me = tg.clone();
        tauri::async_runtime::spawn(async move {
            let mut events = events;
            let mut tick = tokio::time::interval(AWAY_CHECK);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    e = events.recv() => match e {
                        Some(e) => me.on_event(e).await,
                        None => break,
                    },
                    _ = tick.tick() => me.release().await,
                }
            }
        });
        let me = tg.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(START_DELAY).await;
            me.poll().await;
        });
        tg
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn bot(&self) -> Option<Bot> {
        self.lock().bot.clone()
    }

    fn alerts(&self) -> bool {
        self.db.setting_get(ALERTS_KEY).ok().flatten().as_deref() != Some("0")
    }

    fn away_only(&self) -> bool {
        self.db.setting_get(AWAY_ONLY_KEY).ok().flatten().as_deref() != Some("0")
    }

    /// Estás usando la computadora (y quieres que en ese caso Telegram se calle).
    fn at_desk(&self) -> bool {
        self.away_only() && self.idle.as_ref().and_then(|f| f()).is_some_and(|d| d < AWAY)
    }

    fn chats(&self) -> Vec<TgChat> {
        self.db.telegram_chats().unwrap_or_default()
    }

    /// Los chats cuya conversación abierta es esa corrida.
    fn chats_for_run(&self, run_id: &str) -> Vec<TgChat> {
        self.chats().into_iter().filter(|c| c.run_id.as_deref() == Some(run_id)).collect()
    }

    /// Los chats que siguen una corrida: los de su conversación y el que la reintentó.
    fn followers(&self, run_id: &str) -> Vec<TgChat> {
        let watcher = self.lock().watch.get(run_id).copied();
        self.chats().into_iter().filter(|c| c.run_id.as_deref() == Some(run_id) || Some(c.chat_id) == watcher).collect()
    }

    /// Las tarjetas de un diálogo (una por chat adonde llegó).
    fn cards_of(&self, dialog_id: &str) -> Vec<Card> {
        let p = format!("{dialog_id}:");
        self.lock().cards.iter().filter(|(k, _)| k.starts_with(&p)).map(|(_, c)| c.clone()).collect()
    }

    fn project_name(&self, id: &str) -> String {
        if id == GENERAL {
            return "General".into();
        }
        self.db.project_get(id).ok().flatten().map(|p| p.name).unwrap_or_else(|| id.to_string())
    }

    /// «Proyecto · Tarea» de un aviso (solo lo que hay).
    fn where_of(&self, project_id: Option<&str>, task_id: Option<&str>) -> String {
        let project = project_id.filter(|p| *p != GENERAL).map(|p| self.project_name(p));
        let task = task_id.and_then(|t| self.db.task_get(t).ok().flatten()).map(|t| t.title);
        [project, task].into_iter().flatten().map(|s| render::escape(&s)).collect::<Vec<_>>().join(" · ")
    }

    // ─────────────────────── Ajustes › Telegram ───────────────────────

    fn status(&self) -> Status {
        let i = self.lock();
        let bot = i.username.clone().map(|u| format!("@{u}"));
        let pairing = self
            .pair
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .filter(|(_, exp)| *exp > now_ms())
            .map(|(c, e)| Pairing { code: c.clone(), expires_at: *e, bot: bot.clone().unwrap_or_default() });
        let chats = self.chats().into_iter().map(|c| ChatView { project_name: self.project_name(&c.project_id), chat_id: c.chat_id, user_id: c.user_id, first_name: c.first_name, project_id: c.project_id, run_id: c.run_id, created_at: c.created_at }).collect();
        let (alerts, away_only) = (self.alerts(), self.away_only());
        Status { configured: i.configured, bot, state: i.state, error: i.error.clone(), alerts, away_only, chats, pairing }
    }

    /// El token guardado, si cambió. Sin él (o si no sirve) el lector duerme hasta que lo cambies en Ajustes.
    fn load(&self) {
        let saved = read_token(&self.file);
        let mut i = self.lock();
        let same = saved.as_ref().zip(i.bot.as_ref()).is_some_and(|((t, _), b)| b.token() == t);
        match saved {
            Some((token, username)) => {
                i.configured = true;
                if same {
                    return;
                }
                match self.make_bot(&token) {
                    Ok(b) => {
                        i.bot = Some(b);
                        i.username = Some(username);
                        i.state = BotState::Polling;
                        i.error = None;
                    }
                    Err(e) => {
                        i.bot = None;
                        i.state = BotState::Off;
                        i.error = Some(format!("el token guardado no sirve: {e}"));
                    }
                }
            }
            None => {
                i.configured = false;
                i.bot = None;
                i.username = None;
                i.state = BotState::Off;
                i.error = None;
            }
        }
        // Otro bot (o ninguno) es otra conversación con Telegram: nada viejo vale.
        i.offset = 0;
        i.cards.clear();
        i.inputs.clear();
        i.labels.clear();
        drop(i);
        let _ = self.db.setting_set(OFFSET_KEY, "0");
    }

    /// Valida el token con Telegram antes de guardarlo. `Err` con el motivo y no se guarda nada.
    async fn set_token(&self, token: &str) -> Result<Status, String> {
        let bot = self.make_bot(token)?;
        let me = bot.call("getMe", json!({})).await.map_err(|e| format!("Telegram no aceptó el token: {}", e.text()))?;
        let username = me.get("username").and_then(Value::as_str).unwrap_or("").to_string();
        // Sin webhook (si el bot se usó con uno) y con su menú de comandos. Si fallan, no importa hoy.
        let _ = bot.call("deleteWebhook", json!({"drop_pending_updates": true})).await;
        let _ = bot.call("setMyCommands", json!({"commands": COMMANDS.iter().map(|(c, d)| json!({"command": c, "description": d})).collect::<Vec<_>>()})).await;
        write_token(&self.file, token.trim(), &username)?;
        {
            let mut i = self.lock();
            i.configured = true;
            i.bot = Some(bot);
            i.username = Some(username);
            i.state = BotState::Polling;
            i.error = None;
            i.offset = 0;
            i.cards.clear();
            i.inputs.clear();
            i.labels.clear();
        }
        let _ = self.db.setting_set(OFFSET_KEY, "0");
        self.wake.notify_one();
        Ok(self.status())
    }

    fn clear_token(&self) -> Status {
        let _ = std::fs::remove_file(&self.file);
        self.load();
        self.wake.notify_one();
        self.status()
    }

    /// Un código para emparejar: vale 10 minutos y sirve una vez.
    fn pair(&self) -> Result<Pairing, String> {
        let bot = self.lock().username.clone().ok_or("primero pon el token del bot")?;
        let code = pairing_code();
        let expires_at = now_ms() + PAIR_MS;
        *self.pair.lock().unwrap_or_else(|p| p.into_inner()) = Some((code.clone(), expires_at));
        Ok(Pairing { code, expires_at, bot: format!("@{bot}") })
    }

    async fn test_message(&self, chat_id: Option<i64>) -> Result<(), String> {
        let bot = self.bot().ok_or("sin bot: pon el token primero")?;
        let chats: Vec<i64> = match chat_id {
            Some(c) => vec![c],
            None => self.chats().iter().map(|c| c.chat_id).collect(),
        };
        if chats.is_empty() {
            return Err("todavía no hay ningún chat emparejado".into());
        }
        for c in chats {
            self.send(&bot, c, "Mensaje de prueba desde Pilas ✅", vec![]).await.map_err(|e| e.text())?;
        }
        Ok(())
    }

    /// Espera `d` (a lo mucho `cap`: las pruebas no esperan), o menos si cambió la configuración.
    async fn pause(&self, d: Duration) {
        tokio::select! {
            _ = tokio::time::sleep(d.min(self.cap)) => {}
            _ = self.wake.notified() => {}
        }
    }

    // ─────────────────────── Leer Telegram ───────────────────────

    /// El sondeo largo. Sin bot, duerme hasta que haya uno.
    async fn poll(self: Arc<Self>) {
        self.load();
        loop {
            let Some(bot) = self.bot() else {
                self.wake.notified().await;
                self.load();
                continue;
            };
            let offset = self.lock().offset;
            let call = bot.call("getUpdates", json!({"offset": offset, "timeout": POLL, "allowed_updates": ["message", "callback_query"]}));
            tokio::select! {
                _ = self.wake.notified() => self.load(),
                r = call => match r {
                    Ok(Value::Array(updates)) => {
                        self.healthy();
                        for u in updates {
                            self.on_update(&bot, &u).await;
                        }
                        // Las fotos mandadas juntas llegan en varios mensajes: ya están todas (o casi).
                        self.flush_albums(&bot).await;
                    }
                    Ok(_) => {}
                    Err(e) => self.on_api_error(e).await,
                }
            }
        }
    }

    fn healthy(&self) {
        let mut i = self.lock();
        i.misses = 0;
        if i.state != BotState::Polling {
            i.state = BotState::Polling;
            i.error = None;
        }
    }

    async fn on_api_error(&self, e: ApiErr) {
        let backoff = {
            let mut i = self.lock();
            if e.is(401) {
                i.bot = None;
                i.state = BotState::Off;
                i.error = Some("Telegram rechazó el token. Bórralo y ponlo otra vez.".into());
                return;
            }
            i.misses += 1;
            let conflict = e.is(409);
            if i.misses >= 3 || conflict {
                i.state = BotState::Error;
                i.error = Some(if conflict { "Otra copia de Pilas está leyendo este mismo bot.".into() } else { format!("Sin conexión con Telegram: {}", clip(&e.text(), 160)) });
            }
            if conflict {
                60
            } else {
                e.retry_after().map(|s| (s + 1) as u64).unwrap_or(if i.misses < 3 { 2 * i.misses as u64 } else { 30 })
            }
        };
        self.pause(Duration::from_secs(backoff)).await;
    }

    async fn on_update(&self, bot: &Bot, u: &Value) {
        let id = u.get("update_id").and_then(Value::as_i64).unwrap_or(0);
        self.lock().offset = id + 1;
        let _ = self.db.setting_set(OFFSET_KEY, &(id + 1).to_string());
        if let Some(m) = u.get("message").filter(|m| m.is_object()) {
            self.on_message(bot, m).await;
        } else if let Some(q) = u.get("callback_query").filter(|q| q.is_object()) {
            self.on_callback(bot, q).await;
        }
    }

    async fn on_message(&self, bot: &Bot, m: &Value) {
        let Some(chat_id) = m.pointer("/chat/id").and_then(Value::as_i64) else { return };
        let from = m.pointer("/from/id").and_then(Value::as_i64).unwrap_or_default();
        let first_name = m.pointer("/from/first_name").and_then(Value::as_str).unwrap_or("").to_string();
        let private = m.pointer("/chat/type").and_then(Value::as_str) == Some("private");
        let text = m.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let caption = m.get("caption").and_then(Value::as_str).unwrap_or("").trim().to_string();
        // Sin emparejar no se contesta (salvo el /start del emparejamiento): nada delata al bot.
        let Some(chat) = self.db.telegram_chat_get(chat_id).ok().flatten().filter(|c| c.user_id == from) else {
            if private && text.starts_with("/start") {
                self.try_pair(bot, chat_id, from, first_name, &text).await;
            }
            return;
        };
        // Los comandos solo van en el texto; el pie de una foto es texto para el agente.
        let (cmd, args) = command(&text, self.lock().username.as_deref());
        if let Some(cmd) = cmd {
            return self.on_command(bot, &chat, &cmd, &args).await;
        }
        if let Some(md) = media_of(m) {
            if md.size.is_some_and(|s| s > MAX_TG_FILE) {
                return self.say(bot, chat_id, &format!("«{}» pesa más de 20 MB: Telegram no deja bajar archivos tan grandes.", render::escape(&md.name))).await;
            }
            // Un álbum llega en varios mensajes con el mismo grupo: se juntan y se entregan juntos.
            if let Some(group) = m.get("media_group_id").and_then(Value::as_str) {
                self.lock().albums.entry((chat_id, group.to_string())).or_insert_with(|| Album { first: Instant::now(), items: Vec::new() }).items.push((caption, md));
                return;
            }
            return self.with_media(bot, &chat, vec![(caption, md)]).await;
        }
        if text.is_empty() {
            return;
        }
        // Una pregunta de texto espera esta respuesta.
        let pending = self.lock().inputs.remove(&chat_id);
        if let Some(did) = pending {
            return self.answer_input(bot, chat_id, &did, &text).await;
        }
        self.deliver(bot, &chat, &text, Vec::new()).await;
    }

    async fn try_pair(&self, bot: &Bot, chat_id: i64, from: i64, first_name: String, text: &str) {
        let code = text.split_whitespace().nth(1).unwrap_or("").trim().to_string();
        let ok = code.len() == 6
            && self.pair.lock().unwrap_or_else(|p| p.into_inner()).as_ref().is_some_and(|(c, exp)| *exp > now_ms() && c == &code);
        if ok {
            *self.pair.lock().unwrap_or_else(|p| p.into_inner()) = None;
            let _ = self.db.telegram_chat_upsert(&TgChat { chat_id, user_id: from, project_id: GENERAL.to_string(), run_id: None, first_name: first_name.clone(), created_at: now_ms() });
            let who = self.lock().username.clone().unwrap_or_default();
            self.say(bot, chat_id, "Listo: este chat ya habla con Pilas 🎉\nProyecto: <b>General</b>. Lo que escribas abre una conversación ahí, y el siguiente mensaje la continúa.\n/ayuda para ver lo demás.").await;
            self.pool.notice("Telegram emparejado", &format!("{first_name} ya puede escribirle a Pilas desde Telegram (@{who})."), Value::Null);
        } else if code.is_empty() {
            self.say(bot, chat_id, "Para usar este bot, emparéjalo desde la ventana de Pilas: Ajustes › Telegram › «Emparejar mi Telegram», y mándame el código como /start 123456.").await;
        } else {
            self.say(bot, chat_id, "Ese código no vale (o ya venció). Pide otro en Pilas › Ajustes › Telegram.").await;
        }
    }

    async fn on_command(&self, bot: &Bot, chat: &TgChat, cmd: &str, args: &str) {
        match cmd {
            "start" | "ayuda" | "help" => self.say(bot, chat.chat_id, HELP).await,
            "proyecto" => self.on_project(bot, chat, args).await,
            "nueva" => {
                let _ = self.db.telegram_chat_set_run(chat.chat_id, None);
                self.say(bot, chat.chat_id, &format!("Conversación nueva en <b>{}</b>. Escribe qué quieres.", render::escape(&self.project_name(&chat.project_id)))).await;
            }
            "estado" => {
                let text = self.status_text(chat);
                self.say(bot, chat.chat_id, &text).await;
            }
            "parar" => self.on_stop(bot, chat).await,
            "cancelar" => self.on_cancel(bot, chat).await,
            other => self.say(bot, chat.chat_id, &format!("No conozco /{}. /ayuda", render::escape(other))).await,
        }
    }

    async fn on_project(&self, bot: &Bot, chat: &TgChat, args: &str) {
        let projects = self.db.projects_list(false).unwrap_or_default();
        let name = args.trim();
        if name.is_empty() {
            let all: Vec<Button> = std::iter::once(("General".to_string(), format!("p:{GENERAL}")))
                .chain(projects.iter().filter(|p| p.id != GENERAL).map(|p| (clip(&p.name, 60), format!("p:{}", p.id))))
                .collect();
            return self.say_buttons(bot, chat.chat_id, "¿En qué proyecto trabaja este chat?", rows_of(all)).await;
        }
        let wanted = crate::operate::fold(name);
        let hits: Vec<Project> = projects.into_iter().filter(|p| p.id == name || crate::operate::fold(&p.name) == wanted).collect();
        match hits.len() {
            0 => self.say(bot, chat.chat_id, &format!("No hay un proyecto «{}». /proyecto para verlos.", render::escape(name))).await,
            1 => {
                let p = &hits[0];
                let _ = self.db.telegram_chat_set_project(chat.chat_id, &p.id);
                self.say(bot, chat.chat_id, &format!("Proyecto: <b>{}</b>. Lo que escribas abre una conversación ahí.", render::escape(&p.name))).await;
            }
            _ => self.say(bot, chat.chat_id, "Hay varios con ese nombre: usa /proyecto con su nombre completo.").await,
        }
    }

    fn status_text(&self, chat: &TgChat) -> String {
        let run = chat.run_id.as_deref().and_then(|r| self.db.run_get(r).ok().flatten());
        let conv = match &run {
            Some(r) => {
                let t = self.db.task_get(&r.task_id).ok().flatten().map(|t| t.title).unwrap_or_default();
                format!("«{}» ({})", render::escape(&t), r.state.label())
            }
            None => "ninguna: lo que escribas abre una tarea".to_string(),
        };
        let active = self.db.runs_in_states(&[RunState::Queued, RunState::Starting, RunState::Working, RunState::Waiting, RunState::NeedsYou]).unwrap_or_default();
        let inbox = self.db.inbox_list(true, None).unwrap_or_default();
        let count = |k: &str| inbox.iter().filter(|i| i.kind == k).count();
        let mut out = format!(
            "<b>Este chat</b>\nProyecto: {}\nConversación: {conv}\n\n<b>Pilas</b>\nEn marcha: {} · Te esperan: {} preguntas · {} permisos · {} fallas",
            render::escape(&self.project_name(&chat.project_id)),
            active.len(),
            count("question"),
            count("permission"),
            count("failure")
        );
        for r in active.iter().take(6) {
            let task = self.db.task_get(&r.task_id).ok().flatten();
            let project = task.as_ref().map(|t| self.project_name(&t.project_id)).unwrap_or_else(|| "General".into());
            out.push_str(&format!("\n• [{}] {} — {}", render::escape(&project), render::escape(&task.map(|t| t.title).unwrap_or_default()), r.state.label()));
        }
        out
    }

    async fn on_stop(&self, bot: &Bot, chat: &TgChat) {
        let run = chat.run_id.as_deref().and_then(|r| self.db.run_get(r).ok().flatten());
        if let Some(r) = run.filter(|r| r.state.is_active()) {
            let title = self.db.task_get(&r.task_id).ok().flatten().map(|t| t.title).unwrap_or_default();
            return match self.pool.stop_with(&r.id, false).await {
                Ok((_, unread)) => self.say(bot, chat.chat_id, &render::escape(&format!("Detuve «{title}».{}", missed(&unread)))).await,
                Err(e) => self.say(bot, chat.chat_id, &format!("No pude detenerla: {}", render::escape(&clip(&e, 300)))).await,
            };
        }
        let others: Vec<Run> = self.db.runs_in_states(&[RunState::Queued, RunState::Starting, RunState::Working, RunState::Waiting, RunState::NeedsYou]).unwrap_or_default().into_iter().filter(|r| chat.run_id.as_deref() != Some(r.id.as_str())).collect();
        if others.is_empty() {
            return self.say(bot, chat.chat_id, "Aquí no hay nada trabajando.").await;
        }
        let buttons = rows_of(others.iter().map(|r| (format!("⏹ {}", clip(&self.db.task_get(&r.task_id).ok().flatten().map(|t| t.title).unwrap_or_default(), 32)), format!("s:{}", r.id))).collect());
        self.say_buttons(bot, chat.chat_id, "Este chat no trabaja en nada. Lo que sigue en Pilas:", buttons).await;
    }

    async fn on_cancel(&self, bot: &Bot, chat: &TgChat) {
        let Some(did) = self.lock().inputs.remove(&chat.chat_id) else {
            return self.say(bot, chat.chat_id, "No hay ninguna pregunta esperando tu texto.").await;
        };
        if self.cards_of(&did).is_empty() {
            return self.say(bot, chat.chat_id, "Esa pregunta ya se respondió.").await;
        }
        match self.resolve(bot, &did, &json!({"cancelled": true}), "cancelado").await {
            Ok(()) => self.say(bot, chat.chat_id, "Cancelado.").await,
            Err(e) => {
                self.lock().inputs.insert(chat.chat_id, did);
                self.say(bot, chat.chat_id, &format!("No se pudo cancelar: {}", render::escape(&clip(&e, 300)))).await;
            }
        }
    }

    /// Un botón (`callback_data`): `p:<proyecto>` · `s:<corrida>` · `o:<corrida>:<n>` · `d:<diálogo>:<n|y|n|c>` · `r:<corrida>`.
    async fn on_callback(&self, bot: &Bot, q: &Value) {
        let Some(m) = q.get("message") else { return };
        let Some(chat_id) = m.pointer("/chat/id").and_then(Value::as_i64) else { return };
        let Some(from) = q.pointer("/from/id").and_then(Value::as_i64) else { return };
        let cq = q.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let data = q.get("data").and_then(Value::as_str).unwrap_or("").to_string();
        // Solo quien emparejó el chat puede usar sus botones.
        if !self.db.telegram_chat_get(chat_id).ok().flatten().is_some_and(|c| c.user_id == from) {
            return;
        }
        let mut parts = data.splitn(3, ':');
        let (kind, a, b) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").to_string());
        let answer = match kind.as_str() {
            "p" => match self.db.project_get(&a).ok().flatten().filter(|p| p.archived_at.is_none()) {
                Some(p) => {
                    let _ = self.db.telegram_chat_set_project(chat_id, &p.id);
                    self.say(bot, chat_id, &format!("Proyecto: <b>{}</b>. Lo que escribas abre una conversación ahí.", render::escape(&p.name))).await;
                    format!("Proyecto: {}", p.name)
                }
                None => "Ese proyecto ya no existe.".into(),
            },
            "s" => match self.pool.stop_with(&a, false).await {
                Ok((_, unread)) => clip(&format!("Detenida.{}", missed(&unread)), 190),
                Err(e) => clip(&e, 190),
            },
            "o" => self.on_option(bot, &a, &b).await,
            "d" => self.on_dialog_button(bot, &a, &b).await,
            "r" => self.on_retry(bot, chat_id, m.get("message_id").and_then(Value::as_i64).unwrap_or(0), &a).await,
            _ => String::new(),
        };
        self.answer_callback(bot, &cq, &answer).await;
    }

    async fn on_option(&self, bot: &Bot, run_id: &str, n: &str) -> String {
        let Some((opts, chat_id, message_id)) = self.lock().labels.get(run_id).cloned() else {
            return "Esos botones ya no valen: escríbelo en texto.".into();
        };
        let Some(o) = n.parse::<usize>().ok().and_then(|i| opts.get(i)) else {
            return "Esa opción no existe.".into();
        };
        match self.pool.prompt(run_id, &o.label, PromptMode::Prompt).await {
            Ok(_) => {
                self.lock().labels.remove(run_id);
                self.clear_buttons(bot, chat_id, message_id).await;
                self.typing(bot, chat_id);
                o.label.clone()
            }
            Err(e) => clip(&e, 190),
        }
    }

    /// «Reintentar» en una falla: sigue la misma conversación, como el botón de la ventana. Si no era la de este chat,
    /// el chat la sigue hasta que acabe.
    async fn on_retry(&self, bot: &Bot, chat_id: i64, message_id: i64, run_id: &str) -> String {
        let run = self.db.run_get(run_id).ok().flatten();
        if run.is_none_or(|r| r.state != RunState::Failed) {
            self.clear_buttons(bot, chat_id, message_id).await;
            return "Esa tarea ya no está en falla.".into();
        }
        if !self.chats_for_run(run_id).iter().any(|c| c.chat_id == chat_id) {
            self.lock().watch.insert(run_id.to_string(), chat_id);
        }
        match self.pool.prompt(run_id, RETRY, PromptMode::Prompt).await {
            Ok(_) => {
                self.clear_buttons(bot, chat_id, message_id).await;
                self.typing(bot, chat_id);
                "Reintentando.".into()
            }
            Err(e) => {
                self.lock().watch.remove(run_id);
                clip(&e, 190)
            }
        }
    }

    async fn on_dialog_button(&self, bot: &Bot, dialog_id: &str, k: &str) -> String {
        let Some(card) = self.cards_of(dialog_id).first().cloned() else {
            return "Ya no vale: ese aviso se resolvió.".into();
        };
        let reply = match k {
            "y" => json!({"confirmed": true}),
            "n" => json!({"confirmed": false}),
            "c" => json!({"cancelled": true}),
            n => match n.parse::<usize>().ok().and_then(|i| card.options.get(i)) {
                Some(o) => json!({"value": o}),
                None => return "Esa opción no existe.".into(),
            },
        };
        let shown = shown_of(&reply);
        match self.resolve(bot, dialog_id, &reply, &shown).await {
            Ok(()) => "Listo.".into(),
            Err(e) => clip(&e, 190),
        }
    }

    /// Entrega la respuesta de un diálogo y retira sus tarjetas. `Err` si ya no se pudo (y las deja).
    async fn resolve(&self, bot: &Bot, dialog_id: &str, reply: &Value, shown: &str) -> Result<(), String> {
        let cards = self.cards_of(dialog_id);
        let Some(first) = cards.first() else { return Err("ese aviso ya se resolvió".into()) };
        if self.db.inbox_get(&first.item_id)?.is_some_and(|i| i.resolved_at.is_some()) {
            self.sweep(bot).await;
            return Err("ya estaba resuelto".into());
        }
        self.pool.reply_dialog(&first.run_id, dialog_id, reply).await?;
        for c in &cards {
            self.edit(bot, c.chat_id, c.message_id, &format!("{}\n\n→ {}", c.text, render::escape(&clip(shown, 80)))).await;
        }
        let mut i = self.lock();
        for c in cards {
            i.cards.remove(&format!("{dialog_id}:{}", c.chat_id));
            i.inputs.retain(|_, d| d != dialog_id);
        }
        Ok(())
    }

    async fn answer_input(&self, bot: &Bot, chat_id: i64, dialog_id: &str, text: &str) {
        let cards = self.cards_of(dialog_id);
        if cards.is_empty() {
            return self.say(bot, chat_id, "Esa pregunta ya se respondió.").await;
        }
        // La respondieron en la ventana mientras tanto: tu texto no iba a ninguna parte.
        if self.db.inbox_get(&cards[0].item_id).ok().flatten().is_some_and(|i| i.resolved_at.is_some()) {
            self.sweep(bot).await;
            return self.say(bot, chat_id, "Esa pregunta ya se respondió en Pilas; tu mensaje no se envió. Escríbelo otra vez si quieres continuar.").await;
        }
        if let Err(e) = self.resolve(bot, dialog_id, &json!({"value": text}), text).await {
            // No se entregó: sigue esperando tu texto.
            self.lock().inputs.insert(chat_id, dialog_id.to_string());
            self.say(bot, chat_id, &format!("No se pudo entregar tu respuesta: {}. Escríbela otra vez, o /cancelar.", render::escape(&clip(&e, 300)))).await;
        }
    }

    /// Lo que escribes (y lo que adjuntas) va a la conversación del chat: la continúa o abre una.
    async fn deliver(&self, bot: &Bot, chat: &TgChat, text: &str, files: Vec<Attachment>) {
        if text.trim().is_empty() && files.is_empty() {
            return;
        }
        let run = chat.run_id.as_deref().and_then(|r| self.db.run_get(r).ok().flatten());
        match run {
            Some(run) if run.state != RunState::Closed => self.continue_(bot, chat, &run, text, files).await,
            _ => self.new_task(bot, chat, text, files).await,
        }
    }

    /// Los álbumes que ya juntaron sus mensajes (o ya esperaron bastante) se entregan.
    async fn flush_albums(&self, bot: &Bot) {
        loop {
            let wait = self.lock().albums.values().map(|a| self.album_wait.saturating_sub(a.first.elapsed())).min();
            let Some(wait) = wait else { return };
            if !wait.is_zero() {
                tokio::time::sleep(wait).await;
            }
            let batch: Vec<(i64, Vec<(String, Media)>)> = {
                let mut i = self.lock();
                let due: Vec<(i64, String)> = i.albums.iter().filter(|(_, a)| a.first.elapsed() >= self.album_wait).map(|(k, _)| k.clone()).collect();
                due.into_iter().filter_map(|k| i.albums.remove(&k).map(|a| (k.0, a.items))).collect()
            };
            for (chat_id, items) in batch {
                if let Some(chat) = self.db.telegram_chat_get(chat_id).ok().flatten() {
                    self.with_media(bot, &chat, items).await;
                }
            }
        }
    }

    /// Fotos, documentos y notas de voz. Los archivos se guardan con la tarea (attachments.rs, como si los
    /// hubieras pegado en la ventana) y las voces se transcriben. Lo que no se pudo bajar se dice, y lo demás sigue.
    async fn with_media(&self, bot: &Bot, chat: &TgChat, items: Vec<(String, Media)>) {
        let mut texts = Vec::new();
        let mut files = Vec::new();
        let mut ok = 0;
        for (caption, md) in items {
            if !caption.trim().is_empty() {
                texts.push(caption.trim().to_string());
            }
            match self.fetch(bot, &md).await {
                Ok(Fetched::File(a)) => {
                    files.push(a);
                    ok += 1;
                }
                Ok(Fetched::Voice(text)) => {
                    // Lo que entendió, a la vista: si oyó mal, lo corriges con texto.
                    self.say(bot, chat.chat_id, &format!("🎙️ <i>{}</i>", render::escape(&clip(&text, 900)))).await;
                    texts.push(text);
                    ok += 1;
                }
                Err(e) => self.say(bot, chat.chat_id, &e).await,
            }
        }
        // Si nada de lo que mandaste llegó, el pie de foto solo no abre una conversación.
        if ok == 0 {
            return;
        }
        self.deliver(bot, chat, &texts.join("\n\n"), files).await;
    }

    /// Pide el archivo a Telegram (`getFile`), lo baja y, si es una voz, la transcribe.
    async fn fetch(&self, bot: &Bot, md: &Media) -> Result<Fetched, String> {
        let name = render::escape(&md.name);
        let got = bot.call("getFile", json!({"file_id": md.file_id})).await.map_err(|e| {
            if e.is(400) { format!("Telegram no me deja bajar «{name}» (pesa más de 20 MB o ya no existe).") } else { format!("No pude pedir «{name}» a Telegram: {}", render::escape(&e.text())) }
        })?;
        let path = got.get("file_path").and_then(Value::as_str).unwrap_or("");
        if path.is_empty() {
            return Err(format!("Telegram no tiene «{name}»."));
        }
        let bytes = bot.download(path).await.map_err(|e| format!("No pude bajar «{name}»: {}", render::escape(&e.text())))?;
        if md.voice {
            // Decodificar y transcribir tarda: fuera del hilo del ciclo.
            let (decoder, transcriber) = (self.decoder.clone(), self.transcriber.clone());
            let md = md.clone();
            let text = tauri::async_runtime::spawn_blocking(move || transcribe(&md, &bytes, decoder, transcriber))
                .await
                .map_err(|e| format!("No pude transcribir la nota de voz: {e}"))?
                .map_err(|e| if e == FALTA_MOTOR { e.to_string() } else { format!("No pude transcribir la nota de voz: {e}") })?;
            return Ok(Fetched::Voice(text));
        }
        Ok(Fetched::File(Attachment { name: md.name.clone(), data: base64::engine::general_purpose::STANDARD.encode(bytes) }))
    }

    async fn continue_(&self, bot: &Bot, chat: &TgChat, run: &Run, text: &str, files: Vec<Attachment>) {
        let title = self.db.task_get(&run.task_id).ok().flatten().map(|t| t.title).unwrap_or_default();
        // Los archivos se guardan con la tarea ahora (una sola vez), haya texto o no.
        let outgoing = || attachments::prepare(&self.pool.attachments_dir(), &run.task_id, &from_phone(text), (!files.is_empty()).then_some(files.as_slice()));
        let mut mode = PromptMode::Prompt;
        match run.state {
            RunState::NeedsYou => {
                // Te espera: sus tarjetas otra vez (con botones), y nada se encola hasta que decidas.
                let cards = self.lock().cards.values().filter(|c| c.run_id == run.id).cloned().collect::<Vec<_>>();
                if cards.is_empty() {
                    return self.say(bot, chat.chat_id, &format!("«{}» te espera en la pantalla de Pilas: esa pregunta solo se responde ahí.", render::escape(&title))).await;
                }
                for c in cards {
                    if let Ok(id) = self.send(bot, chat.chat_id, &c.text, dialog_buttons(&c.dialog_id, &c.method, &c.options)).await {
                        self.lock().cards.get_mut(&format!("{}:{}", c.dialog_id, chat.chat_id)).map(|k| k.message_id = id);
                    }
                }
                if !files.is_empty() {
                    self.say(bot, chat.chat_id, "Tu archivo no se guardó: mándalo otra vez cuando hayas respondido.").await;
                }
                return;
            }
            RunState::Queued | RunState::Starting => {
                // Todavía no hay proceso a quién escribirle: se guarda y se le pasa en cuanto trabaje (`on_run`).
                return match outgoing() {
                    Ok(o) => {
                        {
                            let mut i = self.lock();
                            match i.held.get_mut(&chat.chat_id) {
                                // Ya había algo esperando: van juntos, en orden.
                                Some(h) => {
                                    h.text = format!("{}\n\n{}", h.text, o.text);
                                    h.images.extend(o.images);
                                }
                                None => {
                                    i.held.insert(chat.chat_id, o);
                                }
                            }
                        }
                        self.say(bot, chat.chat_id, &format!("«{}» está arrancando: en cuanto trabaje le paso tu mensaje.", render::escape(&title))).await;
                    }
                    Err(e) => {
                        self.say(bot, chat.chat_id, &format!("No pude guardar tus archivos: {}", render::escape(&e))).await;
                    }
                };
            }
            RunState::Working | RunState::Waiting => mode = PromptMode::FollowUp,
            _ => {}
        }
        let out = match outgoing() {
            Ok(o) => o,
            Err(e) => return self.say(bot, chat.chat_id, &format!("No pude guardar tus archivos: {}", render::escape(&e))).await,
        };
        match self.pool.prompt_with(&run.id, out, mode).await {
            Ok(_) => self.typing(bot, chat.chat_id),
            Err(e) => {
                self.say(bot, chat.chat_id, &format!("No se pudo entregar: {}. Inténtalo otra vez en un momento.", render::escape(&clip(&e, 300)))).await;
            }
        }
    }

    async fn new_task(&self, bot: &Bot, chat: &TgChat, text: &str, files: Vec<Attachment>) {
        let input = work::QuickStart { project_id: Some(chat.project_id.clone()), message: text.to_string(), note: Some(FROM_PHONE), attach: Some(false), attachments: (!files.is_empty()).then_some(files), ..Default::default() };
        match work::quick_start(&self.db, &self.pool, &self.subs, input, false) {
            Ok(rt) => {
                let _ = self.db.telegram_chat_set_run(chat.chat_id, Some(&rt.run.id));
                self.typing(bot, chat.chat_id);
            }
            Err(e) => {
                let _ = self.db.telegram_chat_set_run(chat.chat_id, None);
                self.say(bot, chat.chat_id, &format!("No pude arrancar la tarea: {}", render::escape(&clip(&e, 300)))).await;
            }
        }
    }

    // ─────────────────────── Eventos de Pilas ───────────────────────

    async fn on_event(&self, e: AppEvent) {
        let Some(bot) = self.bot() else { return };
        match e {
            AppEvent::InboxChanged { item: Some(item) } => {
                if item.resolved_at.is_some() {
                    return;
                }
                self.attend(&bot, &item).await;
            }
            AppEvent::InboxChanged { item: None } => self.sweep(&bot).await,
            AppEvent::RunChanged { run } => self.on_run(&bot, run).await,
            // Falló con algo tuyo sin leer: también se dice aquí (al detenerla ya lo dice la respuesta).
            AppEvent::Unread { run_id, texts, .. } if self.db.run_get(&run_id).ok().flatten().is_some_and(|r| r.state == RunState::Failed) => {
                for c in self.chats_for_run(&run_id) {
                    self.say(&bot, c.chat_id, &render::escape(missed(&texts).trim())).await;
                }
            }
            _ => {}
        }
    }

    /// Los avisos que esperaban a que dejaras la computadora: salen los que nadie atendió.
    async fn release(&self) {
        if self.lock().waiting.is_empty() || self.at_desk() {
            return;
        }
        let Some(bot) = self.bot() else { return };
        let ids = std::mem::take(&mut self.lock().waiting);
        for id in ids {
            if let Some(item) = self.db.inbox_get(&id).ok().flatten().filter(|i| i.resolved_at.is_none()) {
                self.attend(&bot, &item).await;
            }
        }
    }

    /// Un aviso de Inicio: lo de la conversación de un chat le llega siempre; lo de otras tareas, a todos, si lo
    /// quieres y no estás en la computadora (si estás, espera: `release`).
    async fn attend(&self, bot: &Bot, item: &InboxItem) {
        let others = self.alerts();
        let wait = others && self.at_desk();
        let hold = || {
            let mut i = self.lock();
            if !i.waiting.contains(&item.id) {
                i.waiting.push(item.id.clone());
            }
        };
        if let Some((dialog_id, method, options)) = dialog_of(item) {
            if wait {
                hold();
            }
            self.card(bot, item, dialog_id, method, options, others && !wait).await;
        } else if crate::inbox::notifies(item) && item.kind != "question" {
            // Solo lo que de verdad te espera o te afecta: fallas, una rutina sin permiso, un subagente
            // callado. Las preguntas con las que un turno termina no detienen nada (la tarea queda en
            // revisión) ni se responden desde aquí: de otra tarea llegarían como ruido, con el texto de
            // una conversación que se está viendo en la ventana.
            let own = item.run_id.as_deref().is_some_and(|r| !self.followers(r).is_empty());
            if own || !others {
                return;
            }
            if wait {
                return hold();
            }
            for c in self.chats() {
                self.notice(bot, &c, item).await;
            }
        }
    }

    /// Un diálogo nuevo (permiso o pregunta) llega con sus botones a los chats que lo atienden; con `others`, a todos.
    /// Donde ya está su tarjeta no se repite.
    async fn card(&self, bot: &Bot, item: &InboxItem, dialog_id: String, method: String, options: Vec<String>, others: bool) {
        let mut to = item.run_id.as_deref().map(|r| self.followers(r)).unwrap_or_default();
        if others {
            for c in self.chats() {
                if !to.iter().any(|t| t.chat_id == c.chat_id) {
                    to.push(c);
                }
            }
        }
        let there: Vec<i64> = self.cards_of(&dialog_id).iter().filter(|c| c.item_id == item.id).map(|c| c.chat_id).collect();
        to.retain(|c| !there.contains(&c.chat_id));
        if to.is_empty() {
            return;
        }
        let kind = if item.kind == "permission" { "🔐 Permiso" } else { "❓ Pregunta" };
        let where_ = self.where_of(item.project_id.as_deref(), item.task_id.as_deref());
        let mut text = format!("<b>{kind}</b>{}", if where_.is_empty() { String::new() } else { format!(" · {where_}") });
        let body = [item.title.trim(), item.body.trim()].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n");
        if !body.is_empty() {
            text.push_str("\n");
            text.push_str(&render::escape(&clip(&body, 3000)));
        }
        if options.is_empty() && matches!(method.as_str(), "input" | "editor") {
            text.push_str("\n\n✍️ Escribe tu respuesta aquí mismo (o /cancelar).");
        }
        let buttons = dialog_buttons(&dialog_id, &method, &options);
        let mut sent = Vec::new();
        for c in &to {
            match self.send(bot, c.chat_id, &text, buttons.clone()).await {
                Ok(id) => sent.push((c.chat_id, id)),
                Err(e) => eprintln!("[telegram] tarjeta: {}", e.text()),
            }
        }
        let mut i = self.lock();
        for (chat_id, message_id) in sent {
            if matches!(method.as_str(), "input" | "editor") {
                i.inputs.insert(chat_id, dialog_id.clone());
            }
            let key = format!("{dialog_id}:{chat_id}");
            i.cards.insert(key, Card { dialog_id: dialog_id.clone(), item_id: item.id.clone(), run_id: item.run_id.clone().unwrap_or_default(), chat_id, message_id, method: method.clone(), options: options.clone(), text: text.clone() });
        }
    }

    /// Un aviso que no es de este chat (falla, rutina sin permiso, subagente callado).
    async fn notice(&self, bot: &Bot, chat: &TgChat, item: &InboxItem) {
        let icon = match item.kind.as_str() {
            "failure" => "⚠️ Falló una tarea",
            "routine" => "🔁 Una rutina necesita algo",
            _ => "💤 Un subagente lleva rato callado",
        };
        let where_ = self.where_of(item.project_id.as_deref(), item.task_id.as_deref());
        let mut text = format!("<b>{icon}</b>{}", if where_.is_empty() { String::new() } else { format!(" · {where_}") });
        let body = if item.body.trim().is_empty() { item.title.trim().to_string() } else { item.body.trim().to_string() };
        if !body.is_empty() {
            text.push_str(&format!("\n{}", render::escape(&clip(&body, 1500))));
        }
        let buttons = item.run_id.as_deref().filter(|_| item.kind == "failure").map(retry_button).unwrap_or_default();
        if let Err(e) = self.send(bot, chat.chat_id, &text, buttons).await {
            eprintln!("[telegram] aviso: {}", e.text());
        }
    }

    /// Las tarjetas de diálogos ya resueltos (en la ventana, o porque vencieron) pierden sus botones.
    async fn sweep(&self, bot: &Bot) {
        let cards: Vec<Card> = self.lock().cards.values().cloned().collect();
        let mut done = Vec::new();
        for c in &cards {
            let item = self.db.inbox_get(&c.item_id).ok().flatten();
            if item.as_ref().map_or(true, |i| i.resolved_at.is_some()) {
                let how = item.as_ref().and_then(|i| i.resolution.clone()).unwrap_or_else(|| "resuelto".into());
                self.edit(bot, c.chat_id, c.message_id, &format!("{}\n\n→ {}", c.text, render::escape(&clip(&how, 80)))).await;
                done.push(format!("{}:{}", c.dialog_id, c.chat_id));
            }
        }
        if !done.is_empty() {
            let mut i = self.lock();
            for k in done {
                let d = i.cards.remove(&k).map(|c| c.dialog_id).unwrap_or_default();
                i.inputs.retain(|_, v| *v != d);
            }
        }
    }

    async fn on_run(&self, bot: &Bot, run: Run) {
        let prev = {
            let mut i = self.lock();
            let p = i.seen.insert(run.id.clone(), run.state);
            if run.state == RunState::Closed {
                i.labels.remove(&run.id);
                i.watch.remove(&run.id);
            }
            p
        };
        if prev == Some(RunState::Closed) {
            return; // deshiciste el cierre: cómo quedó ya se dijo
        }
        // `held` es de la conversación del chat; quien solo sigue un reintento no tiene nada guardado para ella.
        let own = self.chats_for_run(&run.id);
        let chats = self.followers(&run.id);
        if chats.is_empty() {
            return;
        }
        let fresh = prev != Some(run.state);
        let was_active = prev.is_some_and(|p| p.is_active());
        // Lo que mandaste mientras arrancaba: ya trabaja, se le pasa.
        if run.state == RunState::Working && prev != Some(RunState::Working) {
            for c in &own {
                let held = self.lock().held.remove(&c.chat_id);
                if let Some(out) = held {
                    if let Err(e) = self.pool.prompt_with(&run.id, out, PromptMode::FollowUp).await {
                        self.say(bot, c.chat_id, &format!("No pude entregar lo que mandaste mientras arrancaba: {}. Escríbelo otra vez.", render::escape(&clip(&e, 300)))).await;
                    }
                }
            }
        }
        // Si falló o la detuviste antes de trabajar, eso que mandaste no llegó.
        if matches!(run.state, RunState::Failed | RunState::Stopped) && fresh {
            for c in &own {
                let held = self.lock().held.remove(&c.chat_id);
                if held.is_some() {
                    self.say(bot, c.chat_id, "Lo que mandaste mientras arrancaba no llegó: escríbelo otra vez.").await;
                }
            }
        }
        match run.state {
            // Llega dos veces (al terminar el turno y cuando `finish_turn` guarda el resumen): `reply`
            // manda solo lo que todavía no se mandó.
            RunState::Review => {
                for c in &chats {
                    if self.reply(bot, c, &run).await {
                        self.lock().watch.remove(&run.id);
                    }
                }
            }
            RunState::Failed if fresh => {
                let detail = run.error.clone().or(run.summary.clone()).unwrap_or_else(|| "sin detalle".into());
                for c in &chats {
                    self.say_buttons(bot, c.chat_id, &format!("<b>⚠️ Falló</b>{}\n{}", self.origin_of(c, &run), render::escape(&clip(&detail, 1500))), retry_button(&run.id)).await;
                }
            }
            RunState::Stopped if fresh => {
                for c in &chats {
                    self.say(bot, c.chat_id, "⏹ Detenida.").await;
                }
            }
            s if s.is_active() && !was_active => {
                for c in &chats {
                    self.typing(bot, c.chat_id);
                }
            }
            _ => {}
        }
    }

    /// Lo que contestó el agente en el turno que terminó: la sesión JSONL (pool.rs guarda solo 600
    /// caracteres en `summary`). Las etiquetas de un «:::opciones» final se hacen botones.
    /// `true` si mandó algo.
    async fn reply(&self, bot: &Bot, chat: &TgChat, run: &Run) -> bool {
        let Some((n, text)) = self.wait_tail(run).await else { return false };
        if text.trim().is_empty() {
            return false;
        }
        {
            let mut i = self.lock();
            if i.sent.get(&run.id).is_some_and(|k| *k >= n) {
                return false;
            }
            i.sent.insert(run.id.clone(), n);
        }
        let mut msgs = render::messages(&text);
        // La respuesta de una tarea que solo reintentaste desde aquí dice de cuál es.
        let origin = self.origin_of(chat, run);
        if let Some(m) = msgs.first_mut().filter(|_| !origin.is_empty()) {
            m.html = format!("<b>🔁 Terminó</b>{origin}\n\n{}", m.html);
        }
        let opts = render::trailing_options(&text);
        let mut last = None;
        for (k, m) in msgs.iter().enumerate() {
            let buttons = if k + 1 == msgs.len() {
                opts.clone().map(|o| rows_of(o.iter().enumerate().map(|(idx, o)| (clip(&o.label, 60), format!("o:{}:{}", run.id, idx))).collect())).unwrap_or_default()
            } else {
                Vec::new()
            };
            match self.send(bot, chat.chat_id, &m.html, buttons).await {
                Ok(id) => last = Some(id),
                Err(e) => eprintln!("[telegram] respuesta: {}", e.text()),
            }
        }
        if let (Some(o), Some(id)) = (opts, last) {
            self.lock().labels.insert(run.id.clone(), (o, chat.chat_id, id));
        }
        true
    }

    /// « · Proyecto · Tarea» si la corrida no es la conversación del chat; si lo es, nada.
    fn origin_of(&self, chat: &TgChat, run: &Run) -> String {
        if chat.run_id.as_deref() == Some(run.id.as_str()) {
            return String::new();
        }
        let project = self.db.task_get(&run.task_id).ok().flatten().map(|t| t.project_id);
        match self.where_of(project.as_deref(), Some(&run.task_id)) {
            w if w.is_empty() => w,
            w => format!(" · {w}"),
        }
    }

    /// Espera (hasta ~2 s) a que Pilas guarde el resumen del turno, y luego (hasta ~3 s) a que en la sesión
    /// esté el mensaje que ese resumen recortó: así se manda el final y no el «voy a revisar…» de antes.
    async fn wait_tail(&self, run: &Run) -> Option<(usize, String)> {
        let mut run = run.clone();
        for _ in 0..5 {
            if run.summary.is_some() || run.session_file.is_none() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
            run = self.db.run_get(&run.id).ok().flatten()?;
        }
        let path = run.session_file.clone()?;
        let want = run.summary.clone().map(|s| s.trim_end_matches('…').trim().to_string()).filter(|s| !s.is_empty());
        for attempt in 0..8 {
            if let Some((_, text)) = tail(Path::new(&path)) {
                if want.as_ref().is_none_or(|w| text.trim().starts_with(w.as_str())) {
                    return tail(Path::new(&path));
                }
            }
            if attempt < 7 {
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
        }
        tail(Path::new(&path))
    }

    // ─────────────────────── Lo que manda el agente (`telegram_send`) ───────────────────────

    /// Revisa lo que el agente quiere mandar: a quién le toca y que cada archivo exista y quepa. No manda nada.
    /// Va al chat de esa conversación; si no es la de ninguno, al único emparejado.
    pub fn parcel(&self, run: &Run, text: &str, files: &[String]) -> Result<Parcel, String> {
        if self.bot().is_none() {
            return Err("Telegram no está conectado en Pilas: díselo al usuario (Ajustes › Telegram).".into());
        }
        let mut chats = self.followers(&run.id);
        if chats.is_empty() {
            chats = self.chats();
            match chats.len() {
                0 => return Err("Todavía no hay un Telegram emparejado: díselo al usuario (Ajustes › Telegram › «Emparejar mi Telegram»).".into()),
                1 => {}
                _ => {
                    let names = chats.iter().map(|c| c.first_name.clone()).collect::<Vec<_>>().join(", ");
                    return Err(format!("Hay varios Telegram emparejados ({names}) y esta conversación no es de ninguno: no se sabe a cuál mandarlo. Díselo al usuario; pidiéndolo desde su Telegram le llega a él."));
                }
            }
        }
        let text = text.trim().to_string();
        if text.is_empty() && files.is_empty() {
            return Err("falta qué mandar: `text`, `files` o los dos".into());
        }
        if files.len() > MAX_SEND_COUNT {
            return Err(format!("son {} archivos: hasta {MAX_SEND_COUNT} por vez, o júntalos en un .zip", files.len()));
        }
        let own = self.file.parent().and_then(|d| d.canonicalize().ok());
        let (mut paths, mut delicate) = (Vec::new(), None);
        for f in files {
            let asked = Path::new(&run.cwd).join(crate::operate::home_path(f.trim()));
            // La de verdad: un enlace con otro nombre no esconde qué archivo es.
            let path = asked.canonicalize().map_err(|_| format!("no existe «{f}»: usa la ruta completa"))?;
            let meta = std::fs::metadata(&path).map_err(|e| format!("no pude leer «{f}»: {e}"))?;
            if own.as_ref().is_some_and(|d| path.starts_with(d)) {
                return Err(format!("«{f}» es de la configuración de Pilas (ahí están sus llaves): no se manda"));
            }
            if !meta.is_file() {
                return Err(format!("«{f}» es una carpeta: comprímela en un .zip y manda ese archivo"));
            }
            if meta.len() == 0 {
                return Err(format!("«{f}» está vacío: Telegram no lo acepta"));
            }
            if meta.len() > MAX_SEND {
                return Err(format!("«{f}» pesa {} MB y Telegram admite hasta 50: comprímelo o divídelo", meta.len() / (1024 * 1024)));
            }
            if delicate.is_none() && (is_delicate(&path) || is_delicate(&asked)) {
                delicate = Some(name_of(&path));
            }
            paths.push(path);
        }
        Ok(Parcel { chats, run: run.clone(), text, files: paths, delicate })
    }

    /// Manda lo que `parcel` revisó. Si algo no llegó, dice qué sí y qué no: el modelo no debe repetir lo que ya está.
    pub async fn send_parcel(&self, p: &Parcel) -> Result<String, String> {
        let bot = self.bot().ok_or("Telegram se desconectó: no se mandó")?;
        let (mut sent, mut lost): (Vec<String>, Vec<String>) = (Vec::new(), Vec::new());
        for chat in &p.chats {
            let origin = self.origin_of(chat, &p.run);
            let head = if origin.is_empty() { String::new() } else { format!("<b>{}</b>", origin.trim_start_matches(" · ")) };
            let mut msgs: Vec<String> = render::messages(&p.text).into_iter().map(|m| m.html).collect();
            match msgs.first_mut() {
                Some(m) if !head.is_empty() => *m = format!("{head}\n{m}"),
                None if !head.is_empty() && !p.files.is_empty() => msgs.push(head),
                _ => {}
            }
            // Un texto corto va como pie del primer archivo; uno largo, antes y aparte.
            let caption = match msgs.as_slice() {
                [m] if !p.files.is_empty() && render::visible(m).chars().count() <= MAX_CAPTION => msgs.pop(),
                _ => None,
            };
            let mut said = !msgs.is_empty();
            for m in &msgs {
                if let Err(e) = self.send(&bot, chat.chat_id, m, vec![]).await {
                    lost.push(format!("el mensaje ({})", e.text()));
                    said = false;
                    break;
                }
            }
            if said {
                sent.push("el mensaje".into());
            }
            for (n, f) in p.files.iter().enumerate() {
                let name = name_of(f);
                match self.send_file(&bot, chat.chat_id, f, &name, caption.as_deref().filter(|_| n == 0)).await {
                    Ok(()) => sent.push(name),
                    Err(e) => lost.push(format!("{name} ({})", e.text())),
                }
            }
        }
        match (sent.is_empty(), lost.is_empty()) {
            (_, true) => Ok(format!("Ya está en su Telegram: {}.", sent.join(", "))),
            (true, _) => Err(format!("No se pudo mandar: {}.", lost.join("; "))),
            _ => Err(format!("Llegó: {}. No llegó: {}. Si reintentas, manda solo lo que faltó.", sent.join(", "), lost.join("; "))),
        }
    }

    /// Un archivo: las imágenes y los videos se ven en el chat; si Telegram no los quiere así (muy grandes o muy largos),
    /// y todo lo demás, como documento.
    async fn send_file(&self, bot: &Bot, chat_id: i64, path: &Path, name: &str, caption: Option<&str>) -> Result<(), ApiErr> {
        let mut ways = vec![("sendDocument", "document")];
        ways.extend(shown_inline(path));
        let mut html = true;
        let mut waited = false;
        loop {
            let (method, field) = ways[ways.len() - 1];
            let mut texts = vec![("chat_id", chat_id.to_string())];
            if let Some(c) = caption {
                texts.push(("caption", if html { c.to_string() } else { render::visible(c) }));
                if html {
                    texts.push(("parse_mode", "HTML".into()));
                }
            }
            match bot.upload(method, &texts, field, path, name).await {
                Ok(_) => return Ok(()),
                Err(e) if e.is(429) && !waited => {
                    waited = true;
                    tokio::time::sleep(Duration::from_secs(e.retry_after().unwrap_or(3).clamp(1, 60) as u64)).await;
                }
                Err(ApiErr::Bot { code: 400, ref description, .. }) if html && caption.is_some() && description.to_lowercase().contains("entit") => html = false,
                Err(e) if ways.len() > 1 && matches!(e, ApiErr::Bot { code: 400 | 413, .. }) => {
                    ways.pop();
                }
                Err(e) => return Err(e),
            }
        }
    }

    // ─────────────────────── Mandar ───────────────────────

    fn typing(&self, bot: &Bot, chat_id: i64) {
        let bot = bot.clone();
        tauri::async_runtime::spawn(async move {
            let _ = bot.call("sendChatAction", json!({"chat_id": chat_id, "action": "typing"})).await;
        });
    }

    async fn say(&self, bot: &Bot, chat_id: i64, html: &str) {
        if let Err(e) = self.send(bot, chat_id, html, vec![]).await {
            eprintln!("[telegram] mensaje: {}", e.text());
        }
    }

    async fn say_buttons(&self, bot: &Bot, chat_id: i64, html: &str, buttons: Vec<Vec<Button>>) {
        if let Err(e) = self.send(bot, chat_id, html, buttons).await {
            eprintln!("[telegram] mensaje: {}", e.text());
        }
    }

    /// Un mensaje en HTML de Telegram. Si no lo entiende (o algo se coló de más), se manda como texto:
    /// una respuesta nunca se pierde por el formato.
    async fn send(&self, bot: &Bot, chat_id: i64, html: &str, buttons: Vec<Vec<Button>>) -> Result<i64, ApiErr> {
        let plain = render::visible(html);
        let keyboard = |b: &Vec<Vec<Button>>| json!({"inline_keyboard": b.iter().map(|row| row.iter().map(|(t, d)| json!({"text": t, "callback_data": d})).collect::<Vec<_>>()).collect::<Vec<_>>()});
        let mut body = json!({"chat_id": chat_id, "text": html, "parse_mode": "HTML", "link_preview_options": {"is_disabled": true}});
        if !buttons.is_empty() {
            body["reply_markup"] = keyboard(&buttons);
        }
        let first = self.call_retry(bot, "sendMessage", body).await;
        match first {
            Ok(v) => Ok(v.get("message_id").and_then(Value::as_i64).unwrap_or(0)),
            Err(ApiErr::Bot { code: 400, ref description, .. }) if ["parse", "entit", "too long", "character"].iter().any(|w| description.to_lowercase().contains(w)) => {
                let text: String = plain.chars().take(4000).collect();
                let mut body = json!({"chat_id": chat_id, "text": text, "link_preview_options": {"is_disabled": true}});
                if !buttons.is_empty() {
                    body["reply_markup"] = keyboard(&buttons);
                }
                self.call_retry(bot, "sendMessage", body).await.map(|v| v.get("message_id").and_then(Value::as_i64).unwrap_or(0))
            }
            Err(e) => Err(e),
        }
    }

    /// Un 429 se reintenta una vez tras lo que pida Telegram.
    async fn call_retry(&self, bot: &Bot, method: &str, body: Value) -> Result<Value, ApiErr> {
        match bot.call(method, body.clone()).await {
            Err(e) if e.is(429) => {
                let secs = e.retry_after().unwrap_or(3).clamp(1, 60) as u64;
                tokio::time::sleep(Duration::from_secs(secs)).await;
                bot.call(method, body).await
            }
            r => r,
        }
    }

    async fn edit(&self, bot: &Bot, chat_id: i64, message_id: i64, text: &str) {
        let _ = bot.call("editMessageText", json!({"chat_id": chat_id, "message_id": message_id, "text": text, "parse_mode": "HTML", "link_preview_options": {"is_disabled": true}})).await;
    }

    async fn clear_buttons(&self, bot: &Bot, chat_id: i64, message_id: i64) {
        let _ = bot.call("editMessageReplyMarkup", json!({"chat_id": chat_id, "message_id": message_id, "reply_markup": {"inline_keyboard": []}})).await;
    }

    async fn answer_callback(&self, bot: &Bot, id: &str, text: &str) {
        if !id.is_empty() {
            let _ = bot.call("answerCallbackQuery", json!({"callback_query_id": id, "text": clip(text, 190)})).await;
        }
    }
}

// ─────────────────────── Ayudas ───────────────────────

/// `/comando@bot resto` → (comando, resto). Un comando para otro bot es texto.
fn command(text: &str, bot: Option<&str>) -> (Option<String>, String) {
    let t = text.trim();
    if !t.starts_with('/') {
        return (None, t.to_string());
    }
    let (first, rest) = t.split_once(char::is_whitespace).unwrap_or((t, ""));
    let mut name = first.trim_start_matches('/');
    if let Some(at) = name.find('@') {
        if !bot.is_some_and(|b| name[at + 1..].eq_ignore_ascii_case(b.trim_start_matches('@'))) {
            return (None, t.to_string());
        }
        name = &name[..at];
    }
    (Some(name.to_lowercase()), rest.trim().to_string())
}

/// Si el aviso es un diálogo abierto: (id del diálogo, método, opciones).
fn dialog_of(item: &InboxItem) -> Option<(String, String, Vec<String>)> {
    if !matches!(item.kind.as_str(), "permission" | "question") || item.resolved_at.is_some() {
        return None;
    }
    let p: Value = serde_json::from_str(item.payload.as_deref()?).ok()?;
    let dialog_id = p.get("dialogId")?.as_str()?.to_string();
    let method = p.get("method").and_then(Value::as_str).unwrap_or("select").to_string();
    let options = p.pointer("/request/options").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect()).unwrap_or_default();
    Some((dialog_id, method, options))
}

fn dialog_buttons(dialog_id: &str, method: &str, options: &[String]) -> Vec<Vec<Button>> {
    if !options.is_empty() {
        return rows_of(options.iter().enumerate().map(|(n, o)| (clip(o, 60), format!("d:{dialog_id}:{n}"))).collect());
    }
    match method {
        "confirm" => vec![vec![("Sí, hazlo".into(), format!("d:{dialog_id}:y")), ("No".into(), format!("d:{dialog_id}:n"))]],
        "input" | "editor" => vec![vec![("Cancelar".into(), format!("d:{dialog_id}:c"))]],
        _ => Vec::new(),
    }
}

/// Lo que escribiste desde el celular, con su marca al final.
fn from_phone(text: &str) -> String {
    format!("{}\n\n{FROM_PHONE}", text.trim()).trim().to_string()
}

/// « No alcanzó a leer: «…».», para decirlo al detener: lo que escribiste, sin las rutas de los adjuntos.
fn missed(unread: &[String]) -> String {
    let what = |t: &String| match t.split(attachments::HEAD).next().unwrap_or("").trim() {
        "" => "un archivo".to_string(),
        said => format!("«{}»", clip(said, 80)),
    };
    if unread.is_empty() { String::new() } else { format!(" No alcanzó a leer: {}.", unread.iter().map(what).collect::<Vec<_>>().join(", ")) }
}

fn retry_button(run_id: &str) -> Vec<Vec<Button>> {
    vec![vec![("🔁 Reintentar".into(), format!("r:{run_id}"))]]
}

fn name_of(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "archivo".into())
}

/// Con qué llamada se ve en el chat (por su contenido, no por el nombre); `None`: como documento.
fn shown_inline(path: &Path) -> Option<(&'static str, &'static str)> {
    use std::io::Read;
    let mut head = Vec::new();
    let file = std::fs::File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    file.take(16).read_to_end(&mut head).ok()?;
    match attachments::image_mime(&head) {
        Some("image/gif") => Some(("sendAnimation", "animation")),
        Some(_) if size <= MAX_PHOTO => Some(("sendPhoto", "photo")),
        Some(_) => None,
        None if head.get(4..8) == Some(b"ftyp") && extension_of(&name_of(path)).eq_ignore_ascii_case(".mp4") => Some(("sendVideo", "video")),
        None => None,
    }
}

/// ¿Parece traer llaves o contraseñas? Entonces se pregunta aunque solo vaya a tu chat: pasa por los servidores de
/// Telegram y se queda ahí.
fn is_delicate(path: &Path) -> bool {
    let parts: Vec<String> = path.components().map(|c| c.as_os_str().to_string_lossy().to_lowercase()).collect();
    let name = parts.last().cloned().unwrap_or_default();
    parts.iter().any(|p| [".ssh", ".gnupg", ".aws", ".kube", ".docker", "keychains"].contains(&p.as_str()))
        || name.starts_with(".env")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || name.starts_with("pilas.db")
        || ["credential", "secret", "password", "contraseñ"].iter().any(|w| name.contains(w))
        || ["auth.json", "token.json", "token.txt", ".npmrc", ".netrc", ".pgpass"].contains(&name.as_str())
        || [".pem", ".key", ".p12", ".pfx", ".kdbx", ".keystore", ".jks"].iter().any(|e| name.ends_with(e))
}

/// Dos botones por renglón si son cortos; si no, uno.
fn rows_of(buttons: Vec<Button>) -> Vec<Vec<Button>> {
    let all_short = buttons.iter().all(|(t, _)| t.chars().count() <= 16);
    if all_short && buttons.len() > 1 {
        buttons.chunks(2).map(|c| c.to_vec()).collect()
    } else {
        buttons.into_iter().map(|b| vec![b]).collect()
    }
}

/// Lo que se pondrá en la tarjeta al resolverse.
fn shown_of(reply: &Value) -> String {
    match (reply.get("value").and_then(Value::as_str), reply.get("confirmed").and_then(Value::as_bool)) {
        (Some(v), _) => v.to_string(),
        (None, Some(true)) => "sí".into(),
        (None, Some(false)) => "no".into(),
        _ => "cancelado".into(),
    }
}

/// Lo último que dijo el asistente en la sesión: (cuántos mensajes con texto lleva, el último).
fn tail(path: &Path) -> Option<(usize, String)> {
    let view = crate::sessions::read_session(path).ok()?;
    let texts: Vec<String> = view
        .messages
        .iter()
        .filter(|m| m.get("role").and_then(Value::as_str) == Some("assistant"))
        .filter_map(|m| m.get("content").map(text_of))
        .filter(|t| !t.trim().is_empty())
        .collect();
    let n = texts.len();
    texts.last().cloned().map(|t| (n, t))
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("text")).filter_map(|b| b.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

/// El archivo o la voz que trae un mensaje, con el nombre con que se guardará.
fn media_of(m: &Value) -> Option<Media> {
    let id = m.get("message_id").and_then(Value::as_i64).unwrap_or(0);
    // De las fotos se queda la más grande (la última).
    if let Some(big) = m.get("photo").and_then(Value::as_array).and_then(|a| a.last()) {
        return Some(Media { file_id: big["file_id"].as_str().unwrap_or("").to_string(), name: format!("foto-{id}.jpg"), size: big["file_size"].as_i64(), voice: false });
    }
    if let Some(d) = m.get("document").filter(|d| d["file_id"].is_string()) {
        let name = d["file_name"].as_str().filter(|n| !n.trim().is_empty()).map(String::from).unwrap_or_else(|| format!("documento-{id}"));
        return Some(Media { file_id: d["file_id"].as_str().unwrap_or("").to_string(), name, size: d["file_size"].as_i64(), voice: false });
    }
    // El resto entra como archivo, con el nombre que traiga o uno por su tipo.
    for (key, ext) in [("video", "mp4"), ("animation", "mp4"), ("video_note", "mp4"), ("audio", "mp3"), ("sticker", "webp")] {
        if let Some(d) = m.get(key).filter(|d| d["file_id"].is_string()) {
            let name = d["file_name"].as_str().filter(|n| !n.is_empty()).map(String::from).unwrap_or_else(|| format!("{key}-{id}.{ext}"));
            return Some(Media { file_id: d["file_id"].as_str().unwrap_or("").to_string(), name, size: d["file_size"].as_i64(), voice: false });
        }
    }
    m.get("voice").filter(|v| v["file_id"].is_string()).map(|v| Media { file_id: v["file_id"].as_str().unwrap_or("").to_string(), name: format!("nota-de-voz-{id}.oga"), size: v["file_size"].as_i64(), voice: true })
}

fn extension_of(name: &str) -> String {
    match name.rfind('.') {
        Some(i) if i > 0 && name.len() - i <= 6 => name[i..].to_string(),
        _ => String::new(),
    }
}

/// Una nota de voz → texto: se decodifica a WAV de 16 kHz (afconvert o ffmpeg) y se pasa por el dictado de
/// Pilas (dictado.rs). Bloquea: quien lo llama lo hace fuera del ciclo.
fn transcribe(md: &Media, bytes: &[u8], decoder: Option<Decoder>, transcriber: Option<Transcriber>) -> Result<String, String> {
    let dir = std::env::temp_dir().join(format!("pilas-telegram-{}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stem = crate::ids::new_id("voz");
    let (src, wav) = (dir.join(format!("{stem}{}", extension_of(&md.name))), dir.join(format!("{stem}.wav")));
    std::fs::write(&src, bytes).map_err(|e| e.to_string())?;
    let r = match &decoder {
        Some(d) => d(&src, &wav),
        None => decode_audio(&src, &wav),
    }
    .and_then(|_| match &transcriber {
        Some(t) => t(&wav, "es"),
        None => dictado_real(&wav),
    });
    let _ = std::fs::remove_file(&src);
    let _ = std::fs::remove_file(&wav);
    r.map_err(|e| if e == "falta-descarga" { FALTA_MOTOR.to_string() } else { clip(&e, 200) })
}

fn dictado_real(wav: &Path) -> Result<String, String> {
    let base = crate::dictado::base_dir().ok_or("no encuentro la carpeta de Pilas")?;
    crate::dictado::transcribe_wav(&base, wav, "es").map(|t| t.texto)
}

/// Audio de Telegram (las notas de voz son Ogg/Opus; también M4A, MP3…) → WAV de 16 kHz mono, que es lo que
/// lee whisper. En Mac, `afconvert` (de serie en el sistema) con casi todo; si no alcanza, `ffmpeg` si lo hay.
fn decode_audio(src: &Path, wav: &Path) -> Result<(), String> {
    let _ = std::fs::remove_file(wav);
    #[cfg(target_os = "macos")]
    {
        let af: PathBuf = "/usr/bin/afconvert".into();
        if af.is_file() && run_tool(&af, &["-f", "WAVE", "-d", "LEI16@16000", "-c", "1"], src, &[], wav).is_ok() {
            return Ok(());
        }
    }
    let tail = ["-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"].map(std::ffi::OsString::from);
    for exe in ffmpeg_candidates() {
        if run_tool(&exe, &["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i"], src, &tail, wav).is_ok() {
            return Ok(());
        }
    }
    Err("no hay con qué decodificar el audio (falta ffmpeg: en Windows, `winget install ffmpeg`)".into())
}

/// `ffmpeg` donde pueda estar: donde diga `PILAS_FFMPEG`, el PATH, Homebrew.
fn ffmpeg_candidates() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = std::env::var_os("PILAS_FFMPEG").map(PathBuf::from).into_iter().chain([PathBuf::from("ffmpeg"), PathBuf::from("/opt/homebrew/bin/ffmpeg"), PathBuf::from("/usr/local/bin/ffmpeg")]).collect();
    out.dedup();
    out
}

/// Corre un decodificador: `exe [pre] src [post] wav`, con tope de tiempo; vale si dejó un WAV con audio.
fn run_tool(exe: &Path, pre: &[&str], src: &Path, post: &[std::ffi::OsString], wav: &Path) -> Result<(), String> {
    let mut cmd = std::process::Command::new(exe);
    cmd.args(pre).arg(src).args(post).arg(wav).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    crate::platform::prepare_std(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("no pude arrancar {}: {e}", exe.display()))?;
    crate::platform::tie_std(&child);
    let start = Instant::now();
    let st = loop {
        if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
            break st;
        }
        if start.elapsed() > Duration::from_secs(120) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("no terminó a tiempo".into());
        }
        std::thread::sleep(Duration::from_millis(30));
    };
    let _ = child.stderr.take().map(|mut e| {
        let mut s = String::new();
        let _ = std::io::Read::read_to_string(&mut e, &mut s);
        s
    });
    if !st.success() || std::fs::metadata(wav).map(|m| m.len() <= 44).unwrap_or(true) {
        return Err(format!("{} no pudo con este audio", exe.display()));
    }
    Ok(())
}

fn pairing_code() -> String {
    let mut h = RandomState::new().build_hasher();
    h.write_u128(SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    h.write_u32(std::process::id());
    format!("{:06}", h.finish() % 1_000_000)
}

fn read_token(file: &Path) -> Option<(String, String)> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    Some((v.get("token")?.as_str()?.trim().to_string(), v.get("username").and_then(Value::as_str).unwrap_or("").to_string()))
}

fn write_token(file: &Path, token: &str, username: &str) -> Result<(), String> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
    }
    let tmp = file.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(&json!({"token": token, "username": username})).unwrap_or_default();
    std::fs::write(&tmp, text).map_err(|e| format!("no pude escribir {}: {e}", tmp.display()))?;
    private(&tmp);
    std::fs::rename(&tmp, file).map_err(|e| format!("no pude guardar {}: {e}", file.display()))?;
    Ok(())
}

/// Solo tú lo lees (en Windows ya lo cubre la carpeta del usuario), como `auth.json`.
fn private(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(m) = std::fs::metadata(path) {
            let mut perm = m.permissions();
            perm.set_mode(0o600);
            let _ = std::fs::set_permissions(path, perm);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

// ─────────────────────── Comandos de Tauri (Ajustes › Telegram) ───────────────────────

type TgState<'a> = State<'a, Arc<Telegram>>;

#[tauri::command]
pub fn telegram_status(tg: TgState<'_>) -> Status {
    tg.status()
}

#[tauri::command]
pub async fn telegram_set_token(tg: TgState<'_>, token: String) -> Result<Status, String> {
    tg.set_token(&token).await
}

#[tauri::command]
pub fn telegram_clear_token(tg: TgState<'_>) -> Status {
    tg.clear_token()
}

#[tauri::command]
pub fn telegram_pair(tg: TgState<'_>) -> Result<Pairing, String> {
    tg.pair()
}

#[tauri::command]
pub fn telegram_forget(tg: TgState<'_>, chat_id: i64) -> Status {
    let _ = tg.db.telegram_chat_delete(chat_id);
    tg.status()
}

#[tauri::command]
pub async fn telegram_test(tg: TgState<'_>, chat_id: Option<i64>) -> Result<(), String> {
    tg.test_message(chat_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        db::{NewInbox, NewRun, NewTask, Paths},
        model::RunEvent,
        pool::PoolConfig,
        telegram_api::fake,
    };
    use serde_json::json;
    use std::sync::Mutex as StdMutex;

    struct TempDir(PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    struct F {
        dir: TempDir,
        db: Arc<Db>,
        tg: Arc<Telegram>,
        fake: fake::Fake,
        bot: Bot,
    }

    /// Pilas sin procesos (el motor no existe: lo que arranque falla solo) y un Telegram falso.
    async fn fixture() -> F {
        let dir = TempDir(std::env::temp_dir().join(format!("pilas-telegram-{}", crate::ids::new_id("d"))));
        std::fs::create_dir_all(&dir.0).unwrap();
        let db = Arc::new(Db::open_in_memory(Paths { projects_dir: dir.0.join("Pilas"), backups_dir: None }).unwrap());
        let mut cfg = PoolConfig::new(dir.0.join("engine"), dir.0.join("agent"));
        cfg.shared_embeddings = false;
        cfg.extra_env = vec![("PILAS_CODEX_BIN".into(), "falso".into())];
        let pool = Pool::new(db.clone(), cfg, Arc::new(|_| {}));
        let fake = fake::Fake::start().await;
        let bot = Bot::new("123456:AAEjemplo_de_token_con_mas_de_veinte_caracteres").unwrap().with_base(&fake.base);
        let mut tg = Telegram::new(db.clone(), pool, work::Subscribers::default(), dir.0.join("agent").join("telegram.json"));
        {
            let t = Arc::get_mut(&mut tg).unwrap();
            t.base = Some(fake.base.clone());
            t.cap = Duration::from_millis(150);
        }
        {
            let mut i = tg.lock();
            i.bot = Some(bot.clone());
            i.username = Some("pilas_prueba_bot".into());
            i.configured = true;
            i.state = BotState::Polling;
        }
        F { dir, db, tg, fake, bot }
    }

    fn msg(update_id: i64, chat: i64, from: i64, text: &str) -> Value {
        json!({"update_id": update_id, "message": {"message_id": 1, "chat": {"id": chat, "type": "private"}, "from": {"id": from, "first_name": "Fab"}, "text": text}})
    }

    fn cb(update_id: i64, chat: i64, from: i64, data: &str) -> Value {
        json!({"update_id": update_id, "callback_query": {"id": format!("cq{update_id}"), "from": {"id": from}, "message": {"message_id": 1, "chat": {"id": chat}}, "data": data}})
    }

    /// Un chat ya emparejado con la usuaria 7.
    fn paired(f: &F, chat: i64) -> TgChat {
        let c = TgChat { chat_id: chat, user_id: 7, project_id: GENERAL.to_string(), run_id: None, first_name: "Fab".into(), created_at: now_ms() };
        f.db.telegram_chat_upsert(&c).unwrap();
        c
    }

    /// Una corrida sin proceso, con su sesión (lo último que dijo el asistente) y ya en revisión.
    fn reviewed(f: &F, assistant: &str) -> Run {
        let t = f.db.task_create(&NewTask { title: "Prueba".into(), ..Default::default() }).unwrap();
        let path = f.dir.0.join(format!("{}-sesion.jsonl", t.id));
        let user = json!({"type": "message", "id": "u1", "parentId": null, "message": {"role": "user", "content": [{"type": "text", "text": "hola"}]}});
        let bot_msg = json!({"type": "message", "id": "a1", "parentId": "u1", "message": {"role": "assistant", "content": [{"type": "text", "text": assistant}]}});
        std::fs::write(&path, format!("{user}\n{bot_msg}\n")).unwrap();
        let (mut run, _) = f.db.run_create(&NewRun { task_id: t.id, session_file: Some(path.to_string_lossy().into_owned()), ..Default::default() }).unwrap();
        for ev in [RunEvent::Admitted, RunEvent::Ready, RunEvent::TurnEnded] {
            run = f.db.run_apply(&run.id, ev).unwrap().0;
        }
        assert_eq!(run.state, RunState::Review);
        run
    }

    /// Una corrida trabajando, sin proceso.
    fn working(f: &F) -> Run {
        let t = f.db.task_create(&NewTask { title: "Tarea ajena".into(), ..Default::default() }).unwrap();
        let (mut run, _) = f.db.run_create(&NewRun { task_id: t.id, ..Default::default() }).unwrap();
        for ev in [RunEvent::Admitted, RunEvent::Ready] {
            run = f.db.run_apply(&run.id, ev).unwrap().0;
        }
        run
    }

    /// Un aviso de diálogo, como los deja pool.rs (payload con el id del diálogo).
    fn dialog(f: &F, run: &Run, kind: &str, method: &str, options: &[&str]) -> InboxItem {
        f.db
            .inbox_add(&NewInbox {
                kind: kind.into(),
                run_id: Some(run.id.clone()),
                title: "Pilas quiere borrar algo:".into(),
                body: "rm -rf build".into(),
                payload: Some(json!({"dialogId": "3f2a5c8e-1111-4222-8333-944455556666", "method": method, "request": {"title": "x", "options": options}})),
            })
            .unwrap()
    }

    fn buttons_of(v: &Value) -> Vec<String> {
        v.pointer("/reply_markup/inline_keyboard").and_then(Value::as_array).unwrap_or(&vec![]).iter().flat_map(|r| r.as_array().unwrap()).map(|b| b["callback_data"].as_str().unwrap_or("").to_string()).collect()
    }

    async fn until(what: &str, mut f: impl FnMut() -> bool) {
        let t0 = std::time::Instant::now();
        while !f() {
            assert!(t0.elapsed() < Duration::from_secs(8), "esperando {what}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    #[tokio::test]
    async fn quien_no_esta_emparejado_no_recibe_nada() {
        let f = fixture().await;
        f.tg.on_update(&f.bot, &msg(1, 10, 20, "hola")).await;
        assert!(f.fake.sent("sendMessage").is_empty());
        // El /start sin código dice cómo emparejar; con uno que no vale, que no vale.
        f.tg.on_update(&f.bot, &msg(2, 10, 20, "/start")).await;
        assert!(f.fake.last_text().contains("emparéjalo"));
        f.tg.on_update(&f.bot, &msg(3, 10, 20, "/start 000000")).await;
        assert!(f.fake.last_text().contains("no vale"));
        assert!(f.db.telegram_chats().unwrap().is_empty());
        // Y sus botones tampoco: un chat que no está emparejado no puede elegir proyecto.
        f.tg.on_update(&f.bot, &cb(4, 10, 20, "p:general")).await;
        assert_eq!(f.fake.sent("sendMessage").len(), 2);
    }

    #[tokio::test]
    async fn el_codigo_abre_el_chat_una_vez() {
        let f = fixture().await;
        let p = f.tg.pair().unwrap();
        assert_eq!(p.code.len(), 6);
        assert!(p.expires_at > now_ms());
        assert_eq!(p.bot, "@pilas_prueba_bot");
        assert_eq!(f.tg.status().pairing.map(|x| x.code), Some(p.code.clone()));
        f.tg.on_update(&f.bot, &msg(1, 10, 20, &format!("/start {}", p.code))).await;
        let chat = f.db.telegram_chat_get(10).unwrap().expect("emparejado");
        assert_eq!((chat.user_id, chat.project_id.as_str()), (20, GENERAL));
        assert!(f.fake.last_text().starts_with("Listo: este chat ya habla con Pilas"), "{}", f.fake.last_text());
        // El código sirvió una vez: otro chat con el mismo ya no entra.
        f.tg.on_update(&f.bot, &msg(2, 11, 21, &format!("/start@pilas_prueba_bot {}", p.code))).await;
        assert!(f.db.telegram_chat_get(11).unwrap().is_none());
        assert!(f.fake.last_text().contains("no vale"));
        let s = f.tg.status();
        assert_eq!((s.chats.len(), s.pairing.is_none(), s.state), (1, true, BotState::Polling));
        assert_eq!(s.chats[0].project_name, "General");
    }

    #[tokio::test]
    async fn los_comandos_del_chat() {
        let f = fixture().await;
        let chat = paired(&f, 10);
        f.db.project_create("Pilas", "Su objetivo", None).unwrap();
        for (text, has) in [
            ("/ayuda", "<b>Comandos</b>"),
            ("/nueva", "Conversación nueva en <b>General</b>"),
            ("/proyecto", "¿En qué proyecto trabaja este chat?"),
            ("/estado", "En marcha: 0"),
            ("/noexiste", "No conozco /noexiste"),
            ("/parar", "Aquí no hay nada trabajando"),
            ("/cancelar", "No hay ninguna pregunta esperando tu texto"),
        ] {
            f.tg.on_update(&f.bot, &msg(1, 10, 7, text)).await;
            assert!(f.fake.last_text().contains(has), "{text}: {}", f.fake.last_text());
        }
        let last = f.fake.sent("sendMessage").last().unwrap().clone();
        assert!(last.get("reply_markup").is_none());
        let projects = f.fake.sent("sendMessage").into_iter().find(|m| m["text"].as_str().unwrap().contains("¿En qué proyecto")).unwrap();
        let b = buttons_of(&projects);
        assert!(b.contains(&"p:general".to_string()) && b.iter().any(|d| d.starts_with("p:p-")), "{b:?}");
        // Por nombre (sin mayúsculas ni acentos)…
        f.tg.on_update(&f.bot, &msg(2, 10, 7, "/proyecto  pilas ")).await;
        assert!(f.fake.last_text().contains("Proyecto: <b>Pilas</b>"), "{}", f.fake.last_text());
        let p = f.db.projects_list(false).unwrap().into_iter().find(|p| p.name == "Pilas").unwrap();
        assert_eq!(f.db.telegram_chat_get(10).unwrap().unwrap().project_id, p.id);
        // …con el bot en el comando, …
        f.tg.on_update(&f.bot, &msg(3, 10, 7, "/proyecto@pilas_prueba_bot general")).await;
        assert_eq!(f.db.telegram_chat_get(10).unwrap().unwrap().project_id, GENERAL);
        // …o con sus botones.
        f.tg.on_update(&f.bot, &cb(4, 10, 7, &format!("p:{}", p.id))).await;
        assert_eq!(f.db.telegram_chat_get(10).unwrap().unwrap().project_id, p.id);
        assert!(f.fake.sent("answerCallbackQuery").last().unwrap()["text"].as_str().unwrap().contains("Pilas"));
        // Cambiar de proyecto suelta la conversación que se tenía en el otro.
        f.db.telegram_chat_set_run(10, Some("r-vieja")).unwrap();
        f.tg.on_update(&f.bot, &msg(5, 10, 7, "/proyecto General")).await;
        assert_eq!(f.db.telegram_chat_get(10).unwrap().unwrap().run_id, None);
        // Un mensaje de otra usuaria en ese chat no se atiende.
        f.tg.on_update(&f.bot, &msg(6, 10, 99, "/ayuda")).await;
        assert_eq!(f.fake.sent("sendMessage").len(), 11);
        let _ = chat;
    }

    #[tokio::test]
    async fn un_texto_abre_una_tarea_en_el_proyecto_del_chat() {
        let f = fixture().await;
        paired(&f, 10);
        f.tg.on_update(&f.bot, &msg(1, 10, 7, "  Revisa el README y dime qué le falta  ")).await;
        let chat = f.db.telegram_chat_get(10).unwrap().unwrap();
        let run = f.db.run_get(chat.run_id.as_deref().unwrap()).unwrap().unwrap();
        let task = f.db.task_get(&run.task_id).unwrap().unwrap();
        assert_eq!((task.title.as_str(), task.source.as_str(), task.project_id.as_str()), ("Revisa el README y dime qué le falta", "quick", GENERAL));
        assert_eq!(run.origin, "user");
        // Mientras arranca (sin proceso nunca pasa de ahí), un texto más dice que espere.
        f.tg.on_update(&f.bot, &msg(2, 10, 7, "y también los tests")).await;
        assert!(f.fake.last_text().contains("está arrancando") || f.fake.last_text().contains("No se pudo entregar"), "{}", f.fake.last_text());
        // Lo que se manda mientras arranca se guarda y se le pasa en cuanto trabaje (abajo, en las de archivos).
        assert!(f.tg.lock().held.contains_key(&10));
    }

    #[tokio::test]
    async fn un_permiso_llega_con_botones_y_se_retira_al_resolverse() {
        let f = fixture().await;
        paired(&f, 10);
        let run = working(&f);
        let item = dialog(&f, &run, "permission", "select", &["Permitir una vez", "Permitir en esta sesión", "Rechazar"]);
        f.tg.on_event(AppEvent::InboxChanged { item: Some(item.clone()) }).await;
        let sent = f.fake.sent("sendMessage");
        let card = sent.last().unwrap();
        assert!(card["text"].as_str().unwrap().starts_with("<b>🔐 Permiso</b> · Tarea ajena\nPilas quiere borrar algo:\nrm -rf build"), "{}", card);
        assert_eq!(buttons_of(card), vec!["d:3f2a5c8e-1111-4222-8333-944455556666:0", "d:3f2a5c8e-1111-4222-8333-944455556666:1", "d:3f2a5c8e-1111-4222-8333-944455556666:2"]);
        assert_eq!(f.tg.cards_of("3f2a5c8e-1111-4222-8333-944455556666").len(), 1);
        // Sin proceso vivo, la respuesta no se puede entregar: se dice, y la tarjeta sigue.
        let did = "3f2a5c8e-1111-4222-8333-944455556666";
        f.tg.on_update(&f.bot, &cb(1, 10, 7, &format!("d:{did}:2"))).await;
        let answer = f.fake.sent("answerCallbackQuery").last().unwrap()["text"].as_str().unwrap().to_string();
        assert!(answer.contains("no está vivo"), "{answer}");
        assert_eq!(f.tg.cards_of(did).len(), 1);
        // Lo respondieron en la ventana: la tarjeta pierde sus botones y dice cómo quedó.
        f.db.inbox_resolve(&item.id, "Permitir una vez").unwrap();
        f.tg.on_event(AppEvent::InboxChanged { item: None }).await;
        let edits = f.fake.sent("editMessageText");
        let edit = edits.last().unwrap();
        assert!(edit["text"].as_str().unwrap().ends_with("→ Permitir una vez") && edit.get("reply_markup").is_none(), "{edit}");
        assert!(f.tg.cards_of(did).is_empty());
        // Un clic tardío en un botón que ya no vale no hace nada raro.
        f.tg.on_update(&f.bot, &cb(2, 10, 7, &format!("d:{did}:0"))).await;
        assert!(f.fake.sent("answerCallbackQuery").last().unwrap()["text"].as_str().unwrap().contains("no vale"));
    }

    #[tokio::test]
    async fn una_pregunta_de_texto_espera_tu_mensaje() {
        let f = fixture().await;
        let chat = paired(&f, 10);
        let run = working(&f);
        f.db.telegram_chat_set_run(chat.chat_id, Some(&run.id)).unwrap();
        let item = dialog(&f, &run, "question", "input", &[]);
        f.tg.on_event(AppEvent::InboxChanged { item: Some(item) }).await;
        let card = f.fake.sent("sendMessage").last().unwrap().clone();
        assert!(card["text"].as_str().unwrap().contains("✍️ Escribe tu respuesta aquí mismo"));
        assert_eq!(buttons_of(&card), vec!["d:3f2a5c8e-1111-4222-8333-944455556666:c"]);
        assert_eq!(f.tg.lock().inputs.get(&10).map(String::from), Some("3f2a5c8e-1111-4222-8333-944455556666".into()));
        // Tu texto va al diálogo (aquí no hay proceso: no se entrega, y sigue esperando).
        f.tg.on_update(&f.bot, &msg(1, 10, 7, "la respuesta")).await;
        assert!(f.fake.last_text().starts_with("No se pudo entregar tu respuesta"), "{}", f.fake.last_text());
        assert!(f.tg.lock().inputs.contains_key(&10));
        // Mientras esperas esa respuesta, el chat no abre otra tarea.
        assert_eq!(f.db.tasks_list(&Default::default()).unwrap().len(), 1);
        // Un diálogo de confirmación se responde con sí o no.
        let confirm = dialog(&f, &run, "permission", "confirm", &[]);
        f.tg.on_event(AppEvent::InboxChanged { item: Some(confirm) }).await;
        let last = f.fake.sent("sendMessage").last().unwrap().clone();
        let labels: Vec<String> = last.pointer("/reply_markup/inline_keyboard").unwrap().as_array().unwrap().iter().flat_map(|r| r.as_array().unwrap()).map(|b| b["text"].as_str().unwrap().to_string()).collect();
        assert_eq!(labels, vec!["Sí, hazlo", "No"]);
    }

    #[tokio::test]
    async fn la_respuesta_llega_entera_y_con_sus_botones() {
        let f = fixture().await;
        let chat = paired(&f, 10);
        let run = reviewed(&f, "**Hola.** Te dejé dos caminos:\n\n```bash\nnpm test\n```\n\n:::opciones ¿Sigo?\n- Sí | sigue\n- No | para (recomendada)\n:::");
        f.db.telegram_chat_set_run(chat.chat_id, Some(&run.id)).unwrap();
        f.tg.on_event(AppEvent::RunChanged { run: run.clone() }).await;
        let sent = f.fake.sent("sendMessage");
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["text"], "<b>Hola.</b> Te dejé dos caminos:\n<pre><code class=\"language-bash\">npm test</code></pre>\n<b>¿Sigo?</b>\n• Sí — sigue\n• No — para ★");
        assert_eq!(buttons_of(&sent[0]), vec![format!("o:{}:0", run.id), format!("o:{}:1", run.id)]);
        // El mismo aviso otra vez no duplica la respuesta.
        f.tg.on_event(AppEvent::RunChanged { run: run.clone() }).await;
        assert_eq!(f.fake.sent("sendMessage").len(), 1);
        // Con un «:::opciones» final, el aviso de pregunta de fin de turno no se reenvía: ya llegó.
        let q = f.db.inbox_add(&NewInbox { kind: "question".into(), run_id: Some(run.id.clone()), title: "¿Sigo?".into(), body: "¿Sigo?".into(), payload: None }).unwrap();
        f.tg.on_event(AppEvent::InboxChanged { item: Some(q) }).await;
        assert_eq!(f.fake.sent("sendMessage").len(), 1);
        // Un botón manda su etiqueta (la corrida se reanuda: aquí sin proceso falla sola) y se apaga.
        f.tg.on_update(&f.bot, &cb(1, 10, 7, &format!("o:{}:1", run.id))).await;
        assert_eq!(f.fake.sent("answerCallbackQuery").last().unwrap()["text"], "No");
        assert_eq!(f.fake.sent("editMessageReplyMarkup").len(), 1);
        assert!(f.tg.lock().labels.get(&run.id).is_none());
        assert!(f.db.run_get(&run.id).unwrap().unwrap().state.is_active());
        // Lo que le pase después se cuenta una vez por estado.
        let mut r = run.clone();
        r.state = RunState::Stopped;
        f.tg.on_event(AppEvent::RunChanged { run: r.clone() }).await;
        assert_eq!(f.fake.last_text(), "⏹ Detenida.");
        r.state = RunState::Failed;
        r.error = Some("el proveedor no contestó".into());
        f.tg.on_event(AppEvent::RunChanged { run: r.clone() }).await;
        assert_eq!(f.fake.last_text(), "<b>⚠️ Falló</b>\nel proveedor no contestó");
        assert_eq!(f.fake.sent("sendMessage").len(), 3);
        // Un texto después de «falló» reanuda la misma conversación (no abre otra).
        f.tg.on_update(&f.bot, &msg(2, 10, 7, "reinténtalo")).await;
        assert_eq!(f.db.tasks_list(&Default::default()).unwrap().len(), 1);
        assert_eq!(f.db.telegram_chat_get(10).unwrap().unwrap().run_id.as_deref(), Some(run.id.as_str()));
    }

    /// Cerraste la conversación en la ventana y lo deshiciste: ni repite lo que ya había dicho ni vuelve a avisar que falló.
    #[tokio::test]
    async fn deshacer_el_cierre_no_repite_nada() {
        let f = fixture().await;
        paired(&f, 10);
        let run = Run { summary: Some("Ya quedó.".into()), ..reviewed(&f, "Ya quedó.") };
        f.db.telegram_chat_set_run(10, Some(&run.id)).unwrap();
        let mut said = Vec::new();
        for state in [RunState::Review, RunState::Failed, RunState::Stopped] {
            let sent = f.fake.sent("sendMessage").len();
            // Como estaba, cerrada, como estaba, y un cambio que no es de estado.
            for s in [state, RunState::Closed, state, state] {
                f.tg.on_event(AppEvent::RunChanged { run: Run { state: s, ..run.clone() } }).await;
            }
            said.push(f.fake.sent("sendMessage").len() - sent);
        }
        assert_eq!(said, [1, 1, 1]);
    }

    /// Detener desde el celular (`/parar` o el botón) dice qué quedó sin leer; en la ventana vuelve a la caja.
    #[tokio::test]
    async fn parar_dice_lo_que_no_alcanzo_a_leer() {
        assert_eq!(missed(&[]), "");
        let image = format!("{}\n- /x/a.png", attachments::HEAD);
        assert_eq!(missed(&["hazlo <ya>".into(), format!("mira\n\n{image}"), image]), " No alcanzó a leer: «hazlo <ya>», «mira», un archivo.");

        let f = fixture().await;
        crate::pool_test::fake_engine(&f.dir.0);
        std::fs::create_dir_all(f.dir.0.join("agent")).unwrap();
        paired(&f, 10);
        let t = f.db.task_create(&NewTask { title: "Reporte <1>".into(), ..Default::default() }).unwrap();
        let run = NewRun { task_id: t.id, model: Some(crate::pool_test::FAKE_MODEL.into()), ..Default::default() };
        let run = f.tg.pool.start(run, "uno", false).unwrap();
        f.db.telegram_chat_set_run(10, Some(&run.id)).unwrap();
        let works = || f.db.run_get(&run.id).unwrap().unwrap().activity.as_deref() == Some(crate::runs::WAITING);
        until("que trabaje", works).await;
        f.tg.on_update(&f.bot, &msg(1, 10, 7, "corrige <esto>")).await;
        f.tg.on_update(&f.bot, &msg(2, 10, 7, "/parar")).await;
        assert_eq!(f.fake.last_text(), "Detuve «Reporte &lt;1&gt;». No alcanzó a leer: «corrige &lt;esto&gt;».");
        // Con el botón, en su respuesta.
        f.tg.on_update(&f.bot, &msg(3, 10, 7, "dos")).await;
        until("que trabaje", works).await;
        f.tg.on_update(&f.bot, &msg(4, 10, 7, "tres")).await;
        f.tg.on_update(&f.bot, &cb(5, 10, 7, &format!("s:{}", run.id))).await;
        assert_eq!(f.fake.sent("answerCallbackQuery").last().unwrap()["text"], "Detenida. No alcanzó a leer: «tres».");
        f.tg.pool.shutdown();
    }

    #[tokio::test]
    async fn los_avisos_de_otras_tareas_solo_si_se_quieren() {
        let f = fixture().await;
        paired(&f, 10);
        let ajena = working(&f);
        let failure = f.db.inbox_add(&NewInbox { kind: "failure".into(), run_id: Some(ajena.id.clone()), title: "Tarea ajena".into(), body: "el proveedor no contestó".into(), payload: None }).unwrap();
        f.tg.on_event(AppEvent::InboxChanged { item: Some(failure.clone()) }).await;
        assert_eq!(f.fake.last_text(), "<b>⚠️ Falló una tarea</b> · Tarea ajena\nel proveedor no contestó");
        // Una pregunta con la que un turno termina (sin diálogo: la tarea quedó en revisión) no se reenvía:
        // no detiene nada, no se responde desde aquí y traería el texto de una conversación de la ventana.
        let fin_de_turno = f.db.inbox_add(&NewInbox { kind: "question".into(), run_id: Some(ajena.id.clone()), title: "¿Qué hago ahora?".into(), body: "Anotado y aplicado. El repo es público…".into(), payload: None }).unwrap();
        f.tg.on_event(AppEvent::InboxChanged { item: Some(fin_de_turno) }).await;
        assert_eq!(f.fake.sent("sendMessage").len(), 1, "{}", f.fake.last_text());
        // Apagado, no llega.
        f.db.setting_set(ALERTS_KEY, "0").unwrap();
        let otra = f.db.inbox_add(&NewInbox { kind: "failure".into(), run_id: Some(ajena.id.clone()), title: "Tarea ajena".into(), body: "otra vez".into(), payload: None }).unwrap();
        f.tg.on_event(AppEvent::InboxChanged { item: Some(otra) }).await;
        assert_eq!(f.fake.sent("sendMessage").len(), 1);
        assert!(!f.tg.status().alerts);
        // Encendido, los permisos de cualquier tarea también llegan, pero un diálogo con opciones de
        // confirmación trae sus botones.
        f.db.setting_set(ALERTS_KEY, "1").unwrap();
        let perm = dialog(&f, &ajena, "permission", "confirm", &[]);
        f.tg.on_event(AppEvent::InboxChanged { item: Some(perm) }).await;
        let last = f.fake.sent("sendMessage").last().unwrap().clone();
        assert!(last["text"].as_str().unwrap().starts_with("<b>🔐 Permiso</b> · Tarea ajena"));
        assert_eq!(buttons_of(&last).len(), 2);
        // Lo que le pasa a la conversación de este chat no se manda dos veces (lo dice su corrida).
        let propia = reviewed(&f, "listo");
        f.db.telegram_chat_set_run(10, Some(&propia.id)).unwrap();
        let f2 = f.db.inbox_add(&NewInbox { kind: "failure".into(), run_id: Some(propia.id.clone()), title: "Prueba".into(), body: "falló".into(), payload: None }).unwrap();
        let before = f.fake.sent("sendMessage").len();
        f.tg.on_event(AppEvent::InboxChanged { item: Some(f2) }).await;
        assert_eq!(f.fake.sent("sendMessage").len(), before);
        // Y /parar ofrece detener las demás.
        f.tg.on_update(&f.bot, &msg(1, 10, 7, "/parar")).await;
        let last = f.fake.sent("sendMessage").last().unwrap().clone();
        assert!(buttons_of(&last).contains(&format!("s:{}", ajena.id)), "{}", last);
    }

    #[tokio::test]
    async fn los_avisos_esperan_mientras_usas_la_computadora() {
        let mut f = fixture().await;
        paired(&f, 10);
        let secs = Arc::new(std::sync::atomic::AtomicU64::new(5));
        let s = secs.clone();
        Arc::get_mut(&mut f.tg).unwrap().idle = Some(Arc::new(move || Some(Duration::from_secs(s.load(std::sync::atomic::Ordering::SeqCst)))));
        let ajena = working(&f);
        let falla = |body: &str| f.db.inbox_add(&NewInbox { kind: "failure".into(), run_id: Some(ajena.id.clone()), title: "Tarea ajena".into(), body: body.into(), payload: None }).unwrap();
        let perm = dialog(&f, &ajena, "permission", "confirm", &[]);
        let atendida = falla("la viste en la ventana");
        for i in [&perm, &atendida, &perm] {
            f.tg.on_event(AppEvent::InboxChanged { item: Some(i.clone()) }).await;
        }
        f.tg.release().await;
        assert!(f.fake.sent("sendMessage").is_empty(), "estás en la computadora");
        // Una la atiendes ahí; te vas, y llega solo la otra, una vez.
        f.db.inbox_resolve(&atendida.id, "vista").unwrap();
        secs.store(300, std::sync::atomic::Ordering::SeqCst);
        f.tg.release().await;
        f.tg.release().await;
        let sent = f.fake.sent("sendMessage");
        assert_eq!(sent.len(), 1);
        assert!(sent[0]["text"].as_str().unwrap().starts_with("<b>🔐 Permiso</b>") && buttons_of(&sent[0]).len() == 2);
        // Lo de la conversación de este chat no espera, estés donde estés.
        secs.store(0, std::sync::atomic::Ordering::SeqCst);
        f.db.telegram_chat_set_run(10, Some(&ajena.id)).unwrap();
        let propio = dialog(&f, &ajena, "permission", "confirm", &[]);
        f.tg.on_event(AppEvent::InboxChanged { item: Some(propio) }).await;
        assert_eq!(f.fake.sent("sendMessage").len(), 2);
        f.db.telegram_chat_set_run(10, None).unwrap();
        // Sin la casilla, llegan aunque estés.
        f.db.setting_set(AWAY_ONLY_KEY, "0").unwrap();
        assert!(!f.tg.status().away_only);
        f.tg.on_event(AppEvent::InboxChanged { item: Some(falla("otra")) }).await;
        assert_eq!(f.fake.sent("sendMessage").len(), 3);
    }

    #[tokio::test]
    async fn general_sale_una_vez_en_los_proyectos() {
        let f = fixture().await;
        paired(&f, 10);
        let p = f.db.project_create("Tienda", "", None).unwrap();
        f.tg.on_update(&f.bot, &msg(1, 10, 7, "/proyecto")).await;
        assert_eq!(buttons_of(f.fake.sent("sendMessage").last().unwrap()), vec![format!("p:{GENERAL}"), format!("p:{}", p.id)]);
    }

    #[tokio::test]
    async fn una_falla_se_reintenta_con_su_boton() {
        let f = fixture().await;
        paired(&f, 10);
        // El mismo texto que la ventana.
        assert!(include_str!("../../src/work/api.ts").contains(&format!("RETRY_MESSAGE = \"{RETRY}\"")));
        let run = reviewed(&f, "Ya quedó.");
        for ev in [RunEvent::Continue, RunEvent::Admitted] {
            f.db.run_apply(&run.id, ev).unwrap();
        }
        let failed = f.db.run_apply(&run.id, RunEvent::Failed).unwrap().0;
        assert_eq!(failed.state, RunState::Failed);
        let item = f.db.inbox_add(&NewInbox { kind: "failure".into(), run_id: Some(run.id.clone()), title: "Prueba".into(), body: "sin red".into(), payload: None }).unwrap();
        f.tg.on_event(AppEvent::InboxChanged { item: Some(item) }).await;
        let boton = format!("r:{}", run.id);
        assert_eq!(buttons_of(f.fake.sent("sendMessage").last().unwrap()), vec![boton.clone()]);
        f.tg.on_update(&f.bot, &cb(1, 10, 7, &boton)).await;
        assert_eq!(f.fake.sent("answerCallbackQuery").last().unwrap()["text"], "Reintentando.");
        assert_eq!(f.fake.sent("editMessageReplyMarkup").len(), 1, "el botón se va");
        assert!(f.db.run_get(&run.id).unwrap().unwrap().state.is_active());
        // Otra vez: ya no está en falla.
        f.tg.on_update(&f.bot, &cb(2, 10, 7, &boton)).await;
        assert!(f.fake.sent("answerCallbackQuery").last().unwrap()["text"].as_str().unwrap().contains("ya no está en falla"));
        // No es la conversación del chat, pero aquí se dice en qué acabó, de quién es, y una sola vez.
        let chat = f.db.telegram_chat_get(10).unwrap().unwrap();
        assert!(chat.run_id.is_none());
        f.tg.lock().held.insert(10, Outgoing::from("de otra conversación"));
        let mut w = run.clone();
        w.state = RunState::Working;
        f.tg.on_event(AppEvent::RunChanged { run: w }).await;
        assert!(f.tg.lock().held.contains_key(&10), "lo guardado para la conversación del chat no va a esta");
        f.tg.on_event(AppEvent::RunChanged { run: run.clone() }).await;
        assert_eq!(f.fake.last_text(), "<b>🔁 Terminó</b> · Prueba\n\nYa quedó.");
        assert!(f.tg.lock().watch.is_empty());
    }

    /// Le escribes desde el celular y falla sin leerlo: se dice ahí, sea lo primero de la tarea o lo que esperaba en la fila.
    #[tokio::test(flavor = "multi_thread")]
    async fn lo_que_no_alcanzo_a_leer_se_dice_en_el_celular() {
        let mut f = fixture().await;
        // El pool con el motor falso de pool_test.rs, que no acepta lo primero, y sus eventos llegando aquí como en la app.
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let agent = f.dir.0.join("agent");
        std::fs::create_dir_all(&agent).unwrap();
        let mut cfg = PoolConfig::new(crate::pool_test::fake_engine(&f.dir.0), agent);
        cfg.shared_embeddings = false;
        cfg.extra_env = vec![("PILAS_CODEX_BIN".into(), "falso".into()), ("FALSO_RECHAZA".into(), "1".into())];
        let pool = Pool::new(f.db.clone(), cfg, Arc::new(move |e| drop(tx.send(e))));
        Arc::get_mut(&mut f.tg).unwrap().pool = pool.clone();
        let tg = f.tg.clone();
        tokio::spawn(async move {
            while let Some(e) = rx.recv().await {
                tg.on_event(e).await;
            }
        });
        f.db.project_update(GENERAL, &crate::db::ProjectPatch { default_model: Some(crate::pool_test::FAKE_MODEL.into()), ..Default::default() }).unwrap();
        paired(&f, 10);
        let told = |text: &str| f.fake.sent("sendMessage").iter().any(|m| m["text"] == format!("No alcanzó a leer: «{text}»."));

        let first = "Arregla el menú: los enlaces se enciman y el de contacto no abre";
        f.tg.on_update(&f.bot, &msg(1, 10, 7, first)).await;
        until("que lo diga", || told(first)).await;
        // «Reintentar» se lo da completo, aunque su título sea solo el principio.
        let id = f.db.telegram_chat_get(10).unwrap().unwrap().run_id.unwrap();
        let read = || std::fs::read_to_string(f.db.run_get(&id).unwrap().unwrap().session_file.unwrap()).unwrap_or_default();
        f.tg.on_update(&f.bot, &cb(2, 10, 7, &format!("r:{id}"))).await;
        until("que lo lea", || read().contains(&format!("\"leyo\":\"{first}\""))).await;

        f.tg.on_update(&f.bot, &msg(3, 10, 7, "y pon el botón verde")).await;
        let _ = pool.rpc(&id, json!({"type": "prueba", "haz": "falla"}), Duration::from_secs(5)).await;
        until("que lo diga", || told("y pon el botón verde")).await;
        pool.shutdown();
    }

    #[tokio::test]
    async fn el_agente_manda_archivos() {
        let f = fixture().await;
        let run = reviewed(&f, "x");
        let dir = f.dir.0.canonicalize().unwrap();
        let mut run = run;
        run.cwd = dir.to_string_lossy().into_owned();
        let write = |n: &str, b: &[u8]| std::fs::write(dir.join(n), b).unwrap();
        write("reporte.pdf", b"%PDF-1.4 hola");
        write("captura.png", b"\x89PNG\r\n\x1a\n....");
        write("vacio.txt", b"");
        write(".env", b"LLAVE=1");
        let files = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(f.tg.parcel(&run, "hola", &[]).unwrap_err().contains("emparejado"));
        paired(&f, 10);
        // Lo que no se puede mandar se dice antes, y nada sale.
        std::fs::create_dir_all(dir.join("agent")).unwrap();
        write("agent/telegram.json", b"{}");
        for (l, why) in [(files(&[]), "falta qué mandar"), (files(&["nada.pdf"]), "no existe"), (files(&["vacio.txt"]), "vacío"), (files(&["agent"]), "configuración de Pilas"), (files(&["agent/telegram.json"]), "configuración de Pilas"), (vec!["reporte.pdf".to_string(); 11], "hasta 10")] {
            let e = f.tg.parcel(&run, " ", &l).unwrap_err();
            assert!(e.contains(why), "{e}");
        }
        assert!(f.fake.sent("sendDocument").is_empty());
        // Con pinta de llaves: se marca para confirmar, también detrás de un enlace con otro nombre.
        assert_eq!(f.tg.parcel(&run, "", &files(&["reporte.pdf", ".env"])).unwrap().delicate.as_deref(), Some(".env"));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.join(".env"), dir.join("notas.txt")).unwrap();
            assert_eq!(f.tg.parcel(&run, "", &files(&["notas.txt"])).unwrap().delicate.as_deref(), Some(".env"));
        }
        // Desde una conversación de la ventana dice de cuál viene; el texto es el pie del primero; la imagen se ve.
        let p = f.tg.parcel(&run, "Aquí **está**", &files(&["reporte.pdf", "captura.png"])).unwrap();
        assert!(p.delicate.is_none());
        assert_eq!(f.tg.send_parcel(&p).await.unwrap(), "Ya está en su Telegram: reporte.pdf, captura.png.");
        let doc = &f.fake.sent("sendDocument")[0];
        assert_eq!((doc["chat_id"].as_str(), doc["caption"].as_str(), doc["document"]["filename"].as_str()), (Some("10"), Some("<b>Prueba</b>\nAquí <b>está</b>"), Some("reporte.pdf")));
        assert!(f.fake.sent("sendPhoto")[0]["caption"].is_null());
        // En la conversación del chat, sin encabezado. Una foto que Telegram no quiere como foto va como documento.
        f.db.telegram_chat_set_run(10, Some(&run.id)).unwrap();
        f.fake.fail_next("sendPhoto", 400, json!({"ok": false, "error_code": 400, "description": "Bad Request: PHOTO_INVALID_DIMENSIONS"}));
        let p = f.tg.parcel(&run, "", &files(&["captura.png"])).unwrap();
        f.tg.send_parcel(&p).await.unwrap();
        assert_eq!(f.fake.sent("sendDocument").last().unwrap()["document"]["filename"], "captura.png");
        // Un texto largo va aparte; si algo no llega, se dice qué sí y qué no.
        f.fake.fail_next("sendDocument", 403, json!({"ok": false, "error_code": 403, "description": "Forbidden"}));
        let p = f.tg.parcel(&run, &"palabra ".repeat(200), &files(&["reporte.pdf", "captura.png"])).unwrap();
        let e = f.tg.send_parcel(&p).await.unwrap_err();
        assert!(e.starts_with("Llegó: el mensaje, captura.png. No llegó: reporte.pdf (Telegram 403"), "{e}");
        // Solo texto, a mitad de la tarea.
        let p = f.tg.parcel(&run, "Voy a la mitad", &[]).unwrap();
        f.tg.send_parcel(&p).await.unwrap();
        assert_eq!(f.fake.last_text(), "Voy a la mitad");
        // Con dos Telegram y una conversación de ninguno, no se adivina.
        f.db.telegram_chat_set_run(10, None).unwrap();
        paired(&f, 11);
        assert!(f.tg.parcel(&run, "hola", &[]).unwrap_err().contains("varios Telegram"));
    }

    #[tokio::test]
    async fn lo_mandado_mientras_arranca_se_junta_y_dice_de_donde_viene() {
        let f = fixture().await;
        paired(&f, 10);
        f.tg.on_update(&f.bot, &msg(1, 10, 7, "haz el reporte")).await;
        f.tg.on_update(&f.bot, &msg(2, 10, 7, "en PDF")).await;
        f.tg.on_update(&f.bot, &msg(3, 10, 7, "y corto")).await;
        assert_eq!(f.tg.lock().held.get(&10).unwrap().text, "en PDF\n\n(Desde Telegram)\n\ny corto\n\n(Desde Telegram)");
        assert_eq!(f.db.tasks_list(&Default::default()).unwrap()[0].title, "haz el reporte", "la marca no entra al título");
    }

    #[tokio::test]
    async fn el_token_se_guarda_privado_y_se_quita() {
        let f = fixture().await;
        let token = "123456:AAEjemplo_de_token_con_mas_de_veinte_caracteres";
        let s = f.tg.set_token(token).await.unwrap();
        assert_eq!((s.configured, s.bot.as_deref(), s.state), (true, Some("@pilas_prueba_bot"), BotState::Polling));
        let file = f.dir.0.join("agent").join("telegram.json");
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("\"username\": \"pilas_prueba_bot\"") && text.contains(token));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert_eq!(f.fake.sent("getMe").len(), 1);
        assert!(f.fake.sent("setMyCommands").last().unwrap()["commands"].as_array().unwrap().iter().any(|c| c["command"] == "proyecto"));
        // Uno que Telegram rechaza no se guarda y no cambia nada.
        f.fake.fail_next("getMe", 401, json!({"ok": false, "error_code": 401, "description": "Unauthorized"}));
        let e = f.tg.set_token("999999:AAEjemplo_de_token_con_mas_de_veinte_caracteres").await.unwrap_err();
        assert!(e.contains("401"), "{e}");
        assert_eq!(read_token(&file).unwrap().0, token);
        // Con el token rechazado al leer, se apaga hasta que lo cambies.
        let mut i = f.tg.lock();
        i.bot = None;
        i.state = BotState::Off;
        i.error = Some("Telegram rechazó el token. Bórralo y ponlo otra vez.".into());
        drop(i);
        let s = f.tg.status();
        assert_eq!((s.configured, s.state, s.error.as_deref()), (true, BotState::Off, Some("Telegram rechazó el token. Bórralo y ponlo otra vez.")));
        // Al arrancar, el archivo manda: vuelve a leer.
        f.tg.load();
        assert_eq!(f.tg.status().state, BotState::Polling);
        // Sin mensaje de prueba no hay chat al que mandárselo.
        assert!(f.tg.test_message(None).await.unwrap_err().contains("ningún chat"));
        paired(&f, 10);
        f.tg.test_message(None).await.unwrap();
        assert_eq!(f.fake.last_text(), "Mensaje de prueba desde Pilas ✅");
        // Quitar el bot: se borra el archivo y se apaga; los chats emparejados se quedan.
        let s = f.tg.clear_token();
        assert_eq!((s.configured, s.state, s.chats.len()), (false, BotState::Off, 1));
        assert!(!file.exists());
        assert!(f.tg.bot().is_none());
    }

    #[tokio::test]
    async fn el_ciclo_lee_telegram_y_respeta_el_offset() {
        let f = fixture().await;
        // Al arrancar, el ciclo lee el token del archivo (aquí contra el Telegram falso).
        let token = "123456:AAEjemplo_de_token_con_mas_de_veinte_caracteres";
        write_token(&f.dir.0.join("agent").join("telegram.json"), token, "pilas_prueba_bot").unwrap();
        tokio::spawn(f.tg.clone().poll());
        let p = f.tg.pair().unwrap();
        f.fake.push(msg(50, 10, 20, &format!("/start {}", p.code)));
        until("el emparejamiento por el ciclo", || f.db.telegram_chat_get(10).unwrap().is_some()).await;
        assert_eq!(f.db.setting_get(OFFSET_KEY).unwrap().as_deref(), Some("51"));
        // El estado que ve Ajustes dice que está leyendo.
        assert_eq!(f.tg.status().state, BotState::Polling);
        // Un 401 apaga el lector hasta que cambies el token; uno nuevo lo enciende.
        f.fake.fail_next("getUpdates", 401, json!({"ok": false, "error_code": 401, "description": "Unauthorized"}));
        until("el apagado por 401", || f.tg.bot().is_none()).await;
        assert_eq!(f.tg.status().state, BotState::Off);
        let n = f.fake.sent("getUpdates").len();
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert_eq!(f.fake.sent("getUpdates").len(), n);
        f.tg.set_token("123456:AAEjemplo_de_token_con_mas_de_veinte_caracteres").await.unwrap();
        until("vuelve a leer", || f.fake.sent("getUpdates").len() > n).await;
        // Sin bot no responde nadie, aunque llegue algo.
        f.tg.clear_token();
        let sent = f.fake.sent("sendMessage").len();
        f.fake.push(msg(60, 10, 20, "/ayuda"));
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(f.fake.sent("sendMessage").len(), sent);
    }

    #[tokio::test]
    async fn los_errores_de_red_no_lo_tumban() {
        let f = fixture().await;
        // Sin token (o rechazado) el lector duerme: no hay red que tocar.
        f.tg.on_api_error(ApiErr::Bot { code: 401, description: "Unauthorized".into(), retry_after: None }).await;
        assert!(f.tg.bot().is_none());
        assert_eq!(f.tg.status().state, BotState::Off);
        let bot = f.bot.clone();
        f.tg.lock().bot = Some(bot.clone());
        f.tg.healthy();
        // Tres errores de red seguidos: estado «error» con el motivo, y sigue el bot para reintentar.
        f.tg.on_api_error(ApiErr::Net("x".into())).await;
        f.tg.on_api_error(ApiErr::Net("x".into())).await;
        assert_eq!(f.tg.status().state, BotState::Polling);
        f.tg.on_api_error(ApiErr::Net("no pude conectar".into())).await;
        let s = f.tg.status();
        assert_eq!(s.state, BotState::Error);
        assert!(s.error.unwrap().contains("no pude conectar"));
        assert!(f.tg.bot().is_some());
        // Un 409 avisa que otra copia lee el mismo bot; un 429 espera lo que pide Telegram.
        f.tg.on_api_error(ApiErr::Bot { code: 409, description: "Conflict".into(), retry_after: None }).await;
        assert!(f.tg.status().error.unwrap().contains("Otra copia de Pilas"));
        assert_eq!(ApiErr::Bot { code: 429, description: String::new(), retry_after: Some(7) }.retry_after(), Some(7));
        // Una llamada que sale bien lo deja en orden.
        f.tg.on_update(&bot, &msg(1, 10, 7, "/ayuda")).await;
        f.tg.healthy();
        let s = f.tg.status();
        assert_eq!((s.state, s.error), (BotState::Polling, None));
    }

    /// Un mensaje con archivo: `extra` va dentro de `message` (photo, document, voice, media_group_id…).
    fn media_msg(update_id: i64, chat: i64, from: i64, caption: &str, extra: Value) -> Value {
        let mut m = msg(update_id, chat, from, "");
        m["message"]["caption"] = json!(caption);
        for (k, v) in extra.as_object().unwrap() {
            m["message"][k] = v.clone();
        }
        m
    }

    const JPEG: &[u8] = b"\xFF\xD8\xFF\xE0 una foto de prueba\ncon bytes raros \r\x00 y m\xC3\xA1s";
    const OGG: &[u8] = b"OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x01\x02\x03 nota de voz\n\n";

    /// Los archivos guardados con una tarea, por nombre.
    fn files_of(f: &F, task_id: &str) -> Vec<String> {
        let dir = f.tg.pool.attachments_dir().join(task_id);
        let mut names: Vec<String> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    }

    fn files_in_dir(f: &F, task_id: &str) -> bool {
        f.tg.pool.attachments_dir().join(task_id).is_dir()
    }

    #[tokio::test]
    async fn fotos_y_documentos_entran_como_adjuntos() {
        let f = fixture().await;
        paired(&f, 10);
        f.fake.add_file("ph1", "photos/file_1.jpg", JPEG.to_vec());
        f.fake.add_file("doc7", "documents/file_2.pdf", b"%PDF-1.4 hola".to_vec());
        // Una foto con pie de foto abre una tarea: el pie es el título y la foto queda guardada con ella,
        // intacta, como si la hubieras pegado en la ventana.
        let photo = json!({"message_id": 501, "photo": [{"file_id": "p-chica", "file_size": 900}, {"file_id": "ph1", "file_size": JPEG.len()}]});
        f.tg.on_update(&f.bot, &media_msg(1, 10, 7, "¿qué dice esta foto?", photo)).await;
        let run = f.db.run_get(f.db.telegram_chat_get(10).unwrap().unwrap().run_id.as_deref().unwrap()).unwrap().unwrap();
        let task = f.db.task_get(&run.task_id).unwrap().unwrap();
        assert_eq!(task.title, "¿qué dice esta foto?");
        assert_eq!(files_of(&f, &task.id), vec!["foto-501.jpg"]);
        assert_eq!(std::fs::read(f.tg.pool.attachments_dir().join(&task.id).join("foto-501.jpg")).unwrap(), JPEG);
        assert_eq!(f.fake.sent("getFile")[0]["file_id"], "ph1");
        assert_eq!(f.fake.downloads(), vec!["photos/file_1.jpg".to_string()]);
        // Un documento sigue esa conversación (que aún arranca): se guarda ya con la tarea, con el nombre
        // que trae, y se le pasa al agente en cuanto trabaje.
        let doc = json!({"message_id": 502, "document": {"file_id": "doc7", "file_name": "informe final.pdf", "mime_type": "application/pdf", "file_size": 15}});
        f.tg.on_update(&f.bot, &media_msg(2, 10, 7, "resúmelo", doc)).await;
        assert!(f.fake.last_text().contains("en cuanto trabaje le paso tu mensaje"), "{}", f.fake.last_text());
        assert_eq!(files_of(&f, &task.id), vec!["foto-501.jpg", "informe final.pdf"]);
        assert!(f.tg.lock().held.get(&10).is_some_and(|o| o.text.contains("resúmelo") && o.text.contains("informe final.pdf")));
        // Ya trabaja: se le pasa (aquí no hay proceso, así que no se entrega y se dice).
        let mut w = run.clone();
        w.state = RunState::Working;
        f.tg.on_event(AppEvent::RunChanged { run: w }).await;
        assert!(f.fake.last_text().starts_with("No pude entregar lo que mandaste mientras arrancaba"), "{}", f.fake.last_text());
        assert!(f.tg.lock().held.get(&10).is_none());
        // Si falla antes de trabajar, también se dice en vez de perderlo en silencio.
        f.tg.on_update(&f.bot, &msg(3, 10, 7, "y esto")).await;
        assert!(f.tg.lock().held.contains_key(&10));
        let mut failed = run.clone();
        failed.state = RunState::Failed;
        f.tg.on_event(AppEvent::RunChanged { run: failed }).await;
        assert!(f.fake.sent("sendMessage").iter().any(|m| m["text"] == "Lo que mandaste mientras arrancaba no llegó: escríbelo otra vez."));
        assert!(f.tg.lock().held.get(&10).is_none());
        assert_eq!(f.db.tasks_list(&Default::default()).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn un_album_llega_como_un_solo_mensaje() {
        let mut f = fixture().await;
        paired(&f, 10);
        Arc::get_mut(&mut f.tg).unwrap().album_wait = Duration::from_millis(40);
        for i in 1..=3 {
            f.fake.add_file(&format!("ph{i}"), &format!("photos/file_{i}.jpg"), JPEG.to_vec());
        }
        for i in 1..=3 {
            let photo = json!({"message_id": 600 + i, "media_group_id": "9", "photo": [{"file_id": format!("ph{i}"), "file_size": JPEG.len()}]});
            f.tg.on_update(&f.bot, &media_msg(i, 10, 7, if i == 1 { "tres vistas de lo mismo" } else { "" }, photo)).await;
        }
        // A medio llegar no se entrega nada: se espera a las tres.
        assert!(f.db.tasks_list(&Default::default()).unwrap().is_empty());
        f.tg.flush_albums(&f.bot).await;
        let tasks = f.db.tasks_list(&Default::default()).unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].title, "tres vistas de lo mismo");
        assert_eq!(files_of(&f, &tasks[0].id), vec!["foto-601.jpg", "foto-602.jpg", "foto-603.jpg"]);
        assert!(f.tg.lock().albums.is_empty());
        // Lo que Telegram no tiene se dice y no estorba: una foto que sí y una que no, en un álbum.
        let ok = json!({"message_id": 701, "media_group_id": "10", "document": {"file_id": "doc7", "file_name": "a.txt", "file_size": 3}});
        let bad = json!({"message_id": 702, "media_group_id": "10", "document": {"file_id": "nada", "file_name": "b.txt", "file_size": 3}});
        f.fake.add_file("doc7", "documents/file_7.txt", b"abc".to_vec());
        f.tg.on_update(&f.bot, &msg(4, 10, 7, "/nueva")).await;
        f.tg.on_update(&f.bot, &media_msg(5, 10, 7, "", ok)).await;
        f.tg.on_update(&f.bot, &media_msg(6, 10, 7, "", bad)).await;
        f.tg.flush_albums(&f.bot).await;
        assert!(f.fake.sent("sendMessage").iter().any(|m| m["text"].as_str().unwrap().contains("Telegram no me deja bajar «b.txt»")), "{:?}", f.fake.sent("sendMessage").last());
        let tasks = f.db.tasks_list(&Default::default()).unwrap();
        assert_eq!(tasks.len(), 2);
        assert_eq!(files_of(&f, &tasks[1].id), vec!["a.txt"]);
        assert_eq!(std::fs::read(f.tg.pool.attachments_dir().join(&tasks[1].id).join("a.txt")).unwrap(), b"abc");
    }

    #[tokio::test]
    async fn un_archivo_grande_no_se_intenta() {
        let f = fixture().await;
        paired(&f, 10);
        let big = json!({"message_id": 800, "document": {"file_id": "g", "file_name": "pelicula.mkv", "file_size": 21 * 1024 * 1024}});
        f.tg.on_update(&f.bot, &media_msg(1, 10, 7, "", big)).await;
        assert_eq!(f.fake.last_text(), "«pelicula.mkv» pesa más de 20 MB: Telegram no deja bajar archivos tan grandes.");
        assert!(f.fake.sent("getFile").is_empty());
        assert!(f.db.tasks_list(&Default::default()).unwrap().is_empty());
    }

    #[tokio::test]
    async fn una_nota_de_voz_se_transcribe_y_sigue_como_texto() {
        let mut f = fixture().await;
        paired(&f, 10);
        f.fake.add_file("v1", "voice/file_9.oga", OGG.to_vec());
        {
            let t = Arc::get_mut(&mut f.tg).unwrap();
            // Lo que hacen afconvert y whisper, sin bajar 600 MB: el audio llega intacto y sale un WAV de un segundo.
            t.decoder = Some(Arc::new(|src, wav| {
                assert_eq!(std::fs::read(src).unwrap(), OGG.to_vec());
                assert!(src.extension().unwrap() == "oga");
                std::fs::write(wav, crate::dictado::wav16(&vec![0.5f32; 16_000])).unwrap();
                Ok(())
            }));
            t.transcriber = Some(Arc::new(|wav, lang| {
                assert_eq!((lang, crate::dictado::wav_seconds(wav)), ("es", Some(1.0)));
                Ok("ándale, revisa el correo de mañana".into())
            }));
        }
        let voice = json!({"message_id": 700, "voice": {"file_id": "v1", "duration": 7, "mime_type": "audio/ogg", "file_size": OGG.len()}});
        f.tg.on_update(&f.bot, &media_msg(1, 10, 7, "", voice)).await;
        assert_eq!(f.fake.last_text(), "🎙️ <i>ándale, revisa el correo de mañana</i>");
        assert_eq!(f.fake.downloads(), vec!["voice/file_9.oga".to_string()]);
        let run = f.db.run_get(f.db.telegram_chat_get(10).unwrap().unwrap().run_id.as_deref().unwrap()).unwrap().unwrap();
        assert_eq!(f.db.task_get(&run.task_id).unwrap().unwrap().title, "ándale, revisa el correo de mañana");
        // Los temporales del audio no se quedan.
        let tmp = std::env::temp_dir().join(format!("pilas-telegram-{}", std::process::id()));
        assert!(!tmp.exists() || std::fs::read_dir(&tmp).unwrap().next().is_none());
    }

    #[tokio::test]
    async fn sin_motor_de_dictado_lo_dice_y_no_abre_nada() {
        let mut f = fixture().await;
        paired(&f, 10);
        f.fake.add_file("v1", "voice/file_9.oga", OGG.to_vec());
        {
            let t = Arc::get_mut(&mut f.tg).unwrap();
            t.decoder = Some(Arc::new(|_, wav| std::fs::write(wav, crate::dictado::wav16(&vec![0.5f32; 16_000])).map_err(|e| e.to_string())));
            t.transcriber = Some(Arc::new(|_, _| Err("falta-descarga".into())));
        }
        let voice = json!({"message_id": 700, "voice": {"file_id": "v1", "duration": 7, "mime_type": "audio/ogg", "file_size": OGG.len()}});
        f.tg.on_update(&f.bot, &media_msg(1, 10, 7, "oye", voice.clone())).await;
        assert_eq!(f.fake.last_text(), FALTA_MOTOR);
        assert!(f.db.tasks_list(&Default::default()).unwrap().is_empty());
        // Cualquier otro fallo del dictado también se dice, corto.
        Arc::get_mut(&mut f.tg).unwrap().transcriber = Some(Arc::new(|_, _| Err("el motor de dictado falló (1): no such file".into())));
        f.tg.on_update(&f.bot, &media_msg(2, 10, 7, "", voice.clone())).await;
        assert_eq!(f.fake.last_text(), "No pude transcribir la nota de voz: el motor de dictado falló (1): no such file");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn afconvert_decoda_audio_de_verdad() {
        // Lo que hace la Mac de serie con una nota de voz (Ogg/Opus) también vale con un AAC: mismo camino.
        let dir = std::env::temp_dir().join(format!("pilas-telegram-af-{}", crate::ids::new_id("d")));
        std::fs::create_dir_all(&dir).unwrap();
        let pcm: Vec<f32> = (0..8_000).map(|i| (i as f32 * 0.1).sin() * 0.5).collect();
        let (wav, m4a, out) = (dir.join("a.wav"), dir.join("a.m4a"), dir.join("out.wav"));
        std::fs::write(&wav, crate::dictado::wav16(&pcm)).unwrap();
        let ok = std::process::Command::new("/usr/bin/afconvert").args(["-f", "m4af", "-d", "aac"]).arg(&wav).arg(&m4a).status().unwrap().success();
        assert!(ok, "afconvert no pudo hacer el AAC de prueba");
        decode_audio(&m4a, &out).unwrap();
        assert!((crate::dictado::wav_seconds(&out).unwrap() - 0.5).abs() < 0.1);
        // A 16 kHz mono y 16 bits, como pide whisper.
        let bytes = std::fs::read(&out).unwrap();
        assert!(bytes.len() > 44);
        // Lo que no es audio no pasa.
        std::fs::write(dir.join("x.m4a"), "hola").unwrap();
        assert!(decode_audio(&dir.join("x.m4a"), &out).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn el_plano_de_un_html_es_el_texto_de_repuesto() {
        assert_eq!(command("/proyecto@pilas_prueba_bot Mi Proyecto", Some("pilas_prueba_bot")), (Some("proyecto".to_string()), "Mi Proyecto".to_string()));
        assert_eq!(command("/proyecto@otro_bot x", Some("pilas_prueba_bot")), (None, "/proyecto@otro_bot x".to_string()));
        assert_eq!(command("hola /proyecto", None), (None, "hola /proyecto".to_string()));
        assert_eq!(command("/AYUDA", None), (Some("ayuda".to_string()), String::new()));
        assert_eq!(pairing_code().len(), 6);
        assert!(pairing_code().chars().all(|c| c.is_ascii_digit()));
        assert_eq!(render::visible("<b>Hola</b> &lt;x&gt; &amp; adiós"), "Hola <x> & adiós");
        // De las fotos, la más grande; del documento, su nombre; de lo demás, uno por su tipo; la voz es voz.
        let m = |v: Value| {
            let mut base = json!({"message_id": 5});
            for (k, x) in v.as_object().unwrap() {
                base[k] = x.clone();
            }
            media_of(&base).map(|md| (md.name, md.voice))
        };
        let eq = |a: Value, b: Value| {
            let mut a = a;
            for (k, v) in b.as_object().unwrap() {
                a[k] = v.clone();
            }
            a
        };
        assert_eq!(m(eq(json!({}), json!({"photo": [{"file_id": "a"}, {"file_id": "b", "file_size": 9}]}))), Some(("foto-5.jpg".into(), false)));
        assert_eq!(m(eq(json!({}), json!({"document": {"file_id": "d", "file_name": "Contrato.docx"}}))), Some(("Contrato.docx".into(), false)));
        assert_eq!(m(eq(json!({}), json!({"document": {"file_id": "d"}}))), Some(("documento-5".into(), false)));
        assert_eq!(m(eq(json!({}), json!({"sticker": {"file_id": "s"}}))), Some(("sticker-5.webp".into(), false)));
        assert_eq!(m(eq(json!({}), json!({"voice": {"file_id": "v"}}))), Some(("nota-de-voz-5.oga".into(), true)));
        assert_eq!(m(json!({})), None);
        assert_eq!(extension_of("nota-de-voz-5.oga"), ".oga");
        assert_eq!(extension_of("sinextension"), "");
        let _log: Arc<StdMutex<Vec<u8>>> = Arc::default();
    }
}
