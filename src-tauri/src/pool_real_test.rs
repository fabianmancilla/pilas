//! Prueba de integración del pool con Pi real (punto de control B de la Fase 1).
//!
//! `cargo test --lib -- --ignored pool_con_pi_real --nocapture`
//! Usa el motor de `engine/`, la configuración real de `~/.pilas/agent` (credenciales) y el
//! modelo barato `zai/glm-5-turbo` (~8 prompts cortos). Base y sesiones van a una carpeta temporal.

use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex as StdMutex,
    },
    time::{Duration, Instant},
};

use crate::{
    broker::Limits,
    db::{Db, NewRun, NewTask, Paths, RoutineInput, Run, GENERAL},
    ids::new_id,
    model::{RunState, TaskStatus},
    pool::{AppEvent, Pool, PoolConfig, PromptMode, Sink},
    scheduler::{Scheduler, Why},
};
use serde_json::{json, Value};

struct TempDir(PathBuf);
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn wait_run(db: &Db, id: &str, what: &str, f: impl Fn(&Run) -> bool, secs: u64) -> Run {
    let t0 = Instant::now();
    loop {
        let r = db.run_get(id).unwrap().unwrap();
        if f(&r) {
            return r;
        }
        assert!(t0.elapsed() < Duration::from_secs(secs), "esperando «{what}» en {id}: {r:#?}");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// Cuántas peticiones hubo y cuántas a la vez como máximo.
#[derive(Clone, Default)]
struct Gauge {
    now: Arc<AtomicUsize>,
    peak: Arc<AtomicUsize>,
    total: Arc<AtomicUsize>,
}

impl Gauge {
    fn enter(&self) {
        let n = self.now.fetch_add(1, Ordering::SeqCst) + 1;
        self.peak.fetch_max(n, Ordering::SeqCst);
        self.total.fetch_add(1, Ordering::SeqCst);
    }
    fn leave(&self) {
        self.now.fetch_sub(1, Ordering::SeqCst);
    }
    fn peak(&self) -> usize {
        self.peak.load(Ordering::SeqCst)
    }
    fn total(&self) -> usize {
        self.total.load(Ordering::SeqCst)
    }
}

/// Modelo falso: servidor compatible con OpenAI (`/v1/chat/completions` en streaming) en 127.0.0.1
/// que tarda `delay` en contestar y cuenta las peticiones simultáneas (`model`). Con `tool`, la
/// primera respuesta de cada conversación pide esa herramienta y, ya con su resultado, contesta «ok».
/// `POST /desktop` (lo llama `engine/scripts/fixtures/fake-desktop.ts`) dura 1 s y cuenta en `desktop`.
/// Sirve para probar las reglas de varios procesos sin cargar modelos ni tocar el escritorio.
struct FakeServer {
    port: u16,
    model: Gauge,
    desktop: Gauge,
}

/// Lo que contesta el modelo falso: llamar una herramienta (nombre, argumentos) o texto. `Hang`:
/// manda los encabezados y luego nada, con la conexión abierta (un proveedor colgado).
enum Reply {
    Tool(String, Value),
    Text(String),
    Hang,
    /// Un rechazo HTTP con su cuerpo (p. ej. el 429 de z.ai).
    Status(u16, String),
}

/// Decide la respuesta a partir del cuerpo de la petición (`messages`, en formato OpenAI).
type Script = Arc<dyn Fn(&Value) -> Reply + Send + Sync>;

/// Texto de un mensaje (cadena o partes).
fn text_of(m: &Value) -> String {
    match &m["content"] {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts.iter().filter_map(|p| p["text"].as_str()).collect::<Vec<_>>().join(""),
        _ => String::new(),
    }
}

/// Con `tool`, la primera respuesta de cada conversación pide esa herramienta y luego contesta «ok».
fn fake_server(delay: Duration, tool: Option<&'static str>) -> FakeServer {
    fake_server_with(
        delay,
        Arc::new(move |body: &Value| {
            let used = body["messages"].as_array().is_some_and(|m| m.iter().any(|x| x["role"] == "tool"));
            match tool {
                Some(name) if !used => Reply::Tool(name.into(), json!({})),
                _ => Reply::Text("ok".into()),
            }
        }),
    )
}

fn fake_server_with(delay: Duration, script: Script) -> FakeServer {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (model, desktop) = (Gauge::default(), Gauge::default());
    let (m, d) = (model.clone(), desktop.clone());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut s) = stream else { continue };
            let (model, desktop, script) = (m.clone(), d.clone(), script.clone());
            std::thread::spawn(move || {
                use std::io::{Read, Write};
                let mut buf = Vec::new();
                let mut chunk = [0u8; 16384];
                let (head, body) = loop {
                    let n = s.read(&mut chunk).unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..end]).to_lowercase();
                        let len = head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse::<usize>().ok()).unwrap_or(0);
                        if buf.len() >= end + 4 + len {
                            break (head, String::from_utf8_lossy(&buf[end + 4..]).into_owned());
                        }
                    }
                };
                let first = head.lines().next().unwrap_or("").to_string();
                if first.contains("/desktop") {
                    desktop.enter();
                    std::thread::sleep(Duration::from_secs(1));
                    desktop.leave();
                    let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
                    return;
                }
                if !first.contains("chat/completions") {
                    let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"data\":[]}");
                    return;
                }
                model.enter();
                std::thread::sleep(delay);
                let request: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                let n = request["messages"].as_array().map_or(0, Vec::len);
                let reply = script(&request);
                if matches!(reply, Reply::Hang) {
                    model.leave();
                    let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\r\n");
                    let _ = s.flush();
                    std::thread::sleep(Duration::from_secs(120));
                    return;
                }
                if let Reply::Status(code, body) = &reply {
                    model.leave();
                    let _ = s.write_all(format!("HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes());
                    let _ = s.flush();
                    return;
                }
                let (delta, finish) = match reply {
                    Reply::Hang | Reply::Status(..) => unreachable!(),
                    Reply::Tool(name, args) => (
                        json!({"tool_calls": [{"index": 0, "id": format!("call_{n}"), "type": "function", "function": {"name": name, "arguments": args.to_string()}}]}),
                        "tool_calls",
                    ),
                    Reply::Text(t) => (json!({"role": "assistant", "content": t}), "stop"),
                };
                let chunk = |delta: &Value, finish: Value| {
                    json!({"id": "f", "object": "chat.completion.chunk", "created": 0, "model": "m1", "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]})
                };
                // Uso fijo por respuesta (1000 de entrada, 100 de salida): con el precio de `fake_agent`, $0.0012.
                let usage = json!({"id": "f", "object": "chat.completion.chunk", "created": 0, "model": "m1", "choices": [], "usage": {"prompt_tokens": FAKE_IN, "completion_tokens": FAKE_OUT, "total_tokens": FAKE_IN + FAKE_OUT}});
                let answer = format!("data: {}\n\ndata: {}\n\ndata: {usage}\n\n", chunk(&delta, Value::Null), chunk(&json!({}), json!(finish)));
                model.leave();
                let _ = s.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n{answer}data: [DONE]\n\n").as_bytes());
                let _ = s.flush();
            });
        }
    });
    FakeServer { port, model, desktop }
}

/// Tokens que reporta el modelo falso en cada respuesta y su precio por millón (USD).
const FAKE_IN: i64 = 1000;
const FAKE_OUT: i64 = 100;
const FAKE_PRICE_IN: f64 = 1.0;
const FAKE_PRICE_OUT: f64 = 2.0;
/// Lo que cuesta cada respuesta del modelo falso.
fn fake_reply_cost() -> f64 {
    (FAKE_IN as f64 * FAKE_PRICE_IN + FAKE_OUT as f64 * FAKE_PRICE_OUT) / 1e6
}

/// Agente aislado con un modelo falso como único y predeterminado (sin credenciales reales).
fn fake_agent(tmp: &TempDir, provider: &str, base_url: &str, extensions: &[PathBuf]) -> PathBuf {
    let agent = tmp.0.join("agent");
    std::fs::create_dir_all(&agent).unwrap();
    let cost = json!({"input": FAKE_PRICE_IN, "output": FAKE_PRICE_OUT, "cacheRead": 0, "cacheWrite": 0});
    let models = serde_json::json!({"providers": {provider: {"baseUrl": base_url, "api": "openai-completions", "apiKey": "falso", "models": [{"id": "m1", "name": "Falso", "cost": cost}]}}});
    std::fs::write(agent.join("models.json"), models.to_string()).unwrap();
    let settings = serde_json::json!({"defaultProvider": provider, "defaultModel": "m1", "extensions": extensions});
    std::fs::write(agent.join("settings.json"), settings.to_string()).unwrap();
    agent
}

/// Base temporal, eventos y pool con lo de las pruebas con Pi real (sin retro ni escritorio).
fn test_pool(tmp: &TempDir, agent_dir: PathBuf, max_active: usize) -> (Arc<Db>, Arc<StdMutex<Vec<AppEvent>>>, Arc<Pool>) {
    test_pool_env(tmp, agent_dir, max_active, &[])
}

fn test_pool_env(tmp: &TempDir, agent_dir: PathBuf, max_active: usize, env: &[(&str, String)]) -> (Arc<Db>, Arc<StdMutex<Vec<AppEvent>>>, Arc<Pool>) {
    test_pool_cfg(tmp, agent_dir, max_active, env, |_| {})
}

/// Como `test_pool_env`, con un ajuste más de la configuración (p. ej. los tiempos del vigilante).
fn test_pool_cfg(
    tmp: &TempDir,
    agent_dir: PathBuf,
    max_active: usize,
    env: &[(&str, String)],
    tweak: impl FnOnce(&mut PoolConfig),
) -> (Arc<Db>, Arc<StdMutex<Vec<AppEvent>>>, Arc<Pool>) {
    let db = Arc::new(Db::open(&tmp.0.join("pilas.db"), Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap());
    let events: Arc<StdMutex<Vec<AppEvent>>> = Arc::default();
    let ev = events.clone();
    let sink: Sink = Arc::new(move |e| ev.lock().unwrap().push(e));
    let mut cfg = PoolConfig::new(crate::pi::engine_dir(), agent_dir);
    cfg.sessions_root = tmp.0.join("sessions");
    cfg.changes_dir = tmp.0.join("cambios");
    cfg.attachments_dir = tmp.0.join("adjuntos");
    cfg.extra_env = vec![
        ("PILAS_RETRO_CATCHUP".into(), "0".into()),
        ("PILAS_RETRO_MIN_TURNS".into(), "99".into()),
        ("PILAS_DESKTOP".into(), "0".into()),
    ];
    cfg.extra_env.extend(env.iter().map(|(k, v)| (k.to_string(), v.clone())));
    cfg.max_active = max_active;
    // Sin retrospectivas de Pilas (retro.rs): no tocan la memoria. `retro_al_terminar` la prende.
    cfg.retro = env.iter().any(|(k, v)| *k == "PILAS_RETRO" && v == "1");
    tweak(&mut cfg);
    let pool = Pool::new(db.clone(), cfg, sink);
    (db, events, pool)
}

fn spawns(events: &StdMutex<Vec<AppEvent>>, run_id: &str) -> usize {
    events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| matches!(e, AppEvent::RunProcess { run_id: r, alive: true, .. } if r == run_id))
        .count()
}

#[test]
#[ignore = "usa Pi real y el modelo zai/glm-5-turbo"]
fn pool_con_pi_real() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-pool-{}", new_id("d"))));
        std::fs::create_dir_all(&tmp.0).unwrap();
        let db = Arc::new(
            Db::open(&tmp.0.join("pilas.db"), Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap(),
        );
        let events: Arc<StdMutex<Vec<AppEvent>>> = Arc::default();
        let ev = events.clone();
        let sink: Sink = Arc::new(move |e| ev.lock().unwrap().push(e));
        let mut cfg = PoolConfig::new(crate::pi::engine_dir(), crate::pi::agent_dir().unwrap());
        cfg.sessions_root = tmp.0.join("sessions");
        cfg.changes_dir = tmp.0.join("cambios");
        cfg.idle_timeout = Duration::from_secs(3);
        cfg.reap_every = Duration::from_secs(1);
        // Esta prueba es de la cola con límite 1 (F1); la de varios a la vez es turnos_con_pi_real.
        cfg.max_active = 1;
        // Sin retrospectivas (no tocar la memoria real) ni escritorio (más rápido).
        cfg.extra_env = vec![
            ("PILAS_RETRO_CATCHUP".into(), "0".into()),
            ("PILAS_RETRO_MIN_TURNS".into(), "99".into()),
            ("PILAS_DESKTOP".into(), "0".into()),
        ];
        let pool = Pool::new(db.clone(), cfg, sink);
        let model = Some("zai/glm-5-turbo".to_string());
        let new_task = |title: &str| db.task_create(&NewTask { title: title.into(), ..Default::default() }).unwrap();
        let start = |task_id: &str, msg: &str| {
            pool.start(NewRun { task_id: task_id.into(), model: model.clone(), ..Default::default() }, msg, false).unwrap()
        };
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());

        // 1) Arranca, trabaja y queda en revisión con resumen, costo y sesión con ID fijo.
        let a = new_task("Prueba A");
        let ra = start(&a.id, "Responde solo con la palabra: ok");
        let ra = wait_run(&db, &ra.id, "revisión + resumen", |r| r.state == RunState::Review && r.summary.is_some(), 120).await;
        lap(&format!("A en revisión: {:?} · {} tokens · ${:.4}", ra.summary, ra.tokens_in, ra.cost));
        assert!(ra.summary.as_deref().unwrap().to_lowercase().contains("ok"));
        assert!(ra.tokens_in > 1000, "{ra:?}");
        let sf = ra.session_file.clone().unwrap();
        assert!(sf.contains("sessions") && sf.contains("general") && sf.ends_with(&format!("_{}.jsonl", ra.id)), "{sf}");
        assert_eq!(db.task_get(&a.id).unwrap().unwrap().status, TaskStatus::Review);
        // Un turno terminado es una entrega: no deja aviso de revisión.
        assert!(!db.inbox_list(true, None).unwrap().iter().any(|i| i.kind == "review" && i.run_id.as_deref() == Some(ra.id.as_str())));

        // 2) Cola con límite 1: C espera a que B termine.
        let b = new_task("Prueba B");
        let c = new_task("Prueba C");
        let rb = start(&b.id, "Escribe los números del 1 al 15 separados por comas, nada más.");
        let rc = start(&c.id, "Responde solo: c");
        assert_eq!(db.run_get(&rc.id).unwrap().unwrap().state, RunState::Queued, "C debía quedar en cola");
        let rb = wait_run(&db, &rb.id, "B en revisión", |r| r.state == RunState::Review, 120).await;
        let rc = wait_run(&db, &rc.id, "C en revisión", |r| r.state == RunState::Review, 120).await;
        lap("B y C en revisión, en orden");
        assert!(rc.started_at.unwrap() >= rb.ended_at.unwrap(), "C empezó antes de que B terminara");

        // 3) Apagado por inactividad y reanudación en otro proceso con la misma sesión. Con el
        //    proceso apagado se cambian los permisos: se guardan y valen al reanudar.
        wait_run(&db, &ra.id, "proceso de A apagado", |_| pool.pid_of(&ra.id).is_none(), 30).await;
        lap("A apagada por inactividad");
        pool.attach(&ra.id);
        let ra_opts = pool.set_options(&ra.id, None, Some("estricto".into()), None).await.unwrap();
        assert_eq!(ra_opts.permission_mode.as_deref(), Some("estricto"));
        assert!(pool.pid_of(&ra.id).is_none(), "cambiar opciones no debe arrancar el proceso");
        pool.prompt(&ra.id, "¿Qué palabra respondiste en tu mensaje anterior? Responde solo esa palabra.", PromptMode::Prompt)
            .await
            .unwrap();
        // Turno nuevo terminado = más tokens que antes (el resumen puede repetirse: la respuesta correcta es "ok").
        let ra2 = wait_run(&db, &ra.id, "A reanudada en revisión", |r| r.state == RunState::Review && r.tokens_in > ra.tokens_in, 120).await;
        lap(&format!("A reanudada recuerda: {:?}", ra2.summary));
        assert!(ra2.summary.as_deref().unwrap().to_lowercase().contains("ok"));
        assert_eq!(spawns(&events, &ra.id), 2, "A debía usar dos procesos");
        assert_eq!(ra2.session_file.as_deref(), Some(sf.as_str()), "misma sesión");
        let estricto = events.lock().unwrap().iter().any(|e| {
            matches!(e, AppEvent::RunEvent { run_id, data } if run_id == &ra.id
                && data.to_string().contains("pilas:permissions") && data.to_string().contains("estricto"))
        });
        assert!(estricto, "el guardián del proceso reanudado debía arrancar en modo estricto");
        // Con el proceso vivo, los permisos de una tarea valen solo para su conversación: el modo
        // global (permissions.json, Ajustes) no cambia. Es el archivo real: si cambiara, se restaura.
        let global = crate::pi::agent_dir().unwrap().join("permissions.json");
        let before = std::fs::read_to_string(&global).ok();
        assert!(pool.rpc(&ra.id, serde_json::json!({"type": "get_state"}), Duration::from_secs(60)).await.is_ok());
        pool.set_options(&ra.id, None, Some("auto".into()), None).await.unwrap();
        let after = std::fs::read_to_string(&global).ok();
        if after != before {
            match &before {
                Some(t) => drop(std::fs::write(&global, t)),
                None => drop(std::fs::remove_file(&global)),
            }
            panic!("cambiar los permisos de una tarea cambió los globales: {after:?}");
        }
        lap("A: permisos cambiados en vivo sin tocar los globales");
        pool.detach(&ra.id);

        // 4) Caída a mitad de turno: se recupera con la misma sesión y termina.
        pool.prompt(&rb.id, "Escribe un poema de 12 versos sobre el mar.", PromptMode::Prompt).await.unwrap();
        let rb_working = wait_run(&db, &rb.id, "B trabajando", |r| r.state == RunState::Working && r.activity.is_some(), 60).await;
        let before = spawns(&events, &rb.id);
        let pid = pool.pid_of(&rb.id).expect("B con proceso");
        let _ = std::process::Command::new("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).output();
        lap(&format!("B: maté el proceso {pid} a mitad de turno"));
        let rb2 = wait_run(&db, &rb.id, "B recuperada en revisión", |r| r.state == RunState::Review && r.tokens_in > rb_working.tokens_in, 180).await;
        lap(&format!("B recuperada: {:?}", rb2.summary.as_deref().map(|s| s.chars().take(60).collect::<String>())));
        assert_eq!(spawns(&events, &rb.id), before + 1, "B debía relanzarse una vez");
        assert!(rb2.error.is_none(), "{rb2:?}");

        // 5) Detener a mitad de turno: queda detenida y no se "recupera".
        pool.prompt(&rc.id, "Escribe 40 líneas numeradas con frases sobre el clima.", PromptMode::Prompt).await.unwrap();
        wait_run(&db, &rc.id, "C trabajando", |r| r.state == RunState::Working && r.activity.is_some(), 60).await;
        let stopped = pool.stop(&rc.id).await.unwrap();
        assert_eq!(stopped.state, RunState::Stopped);
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert_eq!(db.run_get(&rc.id).unwrap().unwrap().state, RunState::Stopped);
        lap("C detenida");

        // 6) Todo se apaga solo; los estados quedan. Un comando RPC despierta el proceso (sin prompt).
        wait_run(&db, &ra.id, "todos los procesos apagados", |_| pool.live_count() == 0, 30).await;
        lap("sin procesos vivos");
        let msgs = pool.rpc(&rb.id, serde_json::json!({"type": "get_messages"}), Duration::from_secs(90)).await.unwrap();
        let n = msgs.pointer("/data/messages").and_then(|m| m.as_array()).map(|a| a.len()).unwrap_or(0);
        assert!(n >= 4, "B debía tener su conversación al despertar: {msgs}");
        assert_eq!(pool.live_count(), 1);
        assert_eq!(db.run_get(&rb.id).unwrap().unwrap().state, RunState::Review, "despertar no cambia el estado");
        lap(&format!("B despertada por RPC: {n} mensajes"));
        assert!(pool.rpc(&ra.id, serde_json::json!({"type": "get_state"}), Duration::from_secs(5)).await.is_ok());
        assert_eq!(pool.live_count(), 2);

        // 7) Otro intento: el anterior se cierra Y la UI se entera (evento), el nuevo es el intento 2.
        let rb_new = pool.new_attempt(NewRun { task_id: b.id.clone(), model: model.clone(), ..Default::default() }, "Responde solo: dos".into()).unwrap();
        assert_eq!(rb_new.attempt, 2);
        let closed_event = events.lock().unwrap().iter().any(|e| matches!(e, AppEvent::RunChanged { run } if run.id == rb.id && run.state == RunState::Closed));
        assert!(closed_event, "otro intento debía emitir el cierre del intento anterior");
        wait_run(&db, &rb_new.id, "intento 2 en revisión", |r| r.state == RunState::Review, 120).await;
        lap("B: otro intento cerró el 1 (con evento) y el 2 terminó");
        assert_eq!(db.task_get(&a.id).unwrap().unwrap().status, TaskStatus::Review);
        assert_eq!(db.task_get(&c.id).unwrap().unwrap().status, TaskStatus::Doing);
        let total: f64 = [&ra.id, &rb.id, &rc.id].iter().map(|id| db.run_get(id).unwrap().unwrap().cost).sum();
        lap(&format!("costo total de la prueba: ${total:.4}"));
        pool.shutdown();
    });
}

/// Varias a la vez con procesos reales: repartidor de turnos (F2.1; criterio 5 de la Fase 2).
/// `cargo test --lib -- --ignored turnos_con_pi_real --nocapture` (~1 min, glm-5-turbo).
#[test]
#[ignore = "usa Pi real y el modelo zai/glm-5-turbo"]
fn turnos_con_pi_real() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-turnos-{}", new_id("d"))));
        std::fs::create_dir_all(&tmp.0).unwrap();
        let db = Arc::new(
            Db::open(&tmp.0.join("pilas.db"), Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap(),
        );
        let general = db.project_get(GENERAL).unwrap().unwrap();
        std::fs::write(std::path::Path::new(&general.folder).join("nota.txt"), "La palabra secreta es mango.\n").unwrap();
        let events: Arc<StdMutex<Vec<AppEvent>>> = Arc::default();
        let ev = events.clone();
        let sink: Sink = Arc::new(move |e| ev.lock().unwrap().push(e));
        let mut cfg = PoolConfig::new(crate::pi::engine_dir(), crate::pi::agent_dir().unwrap());
        cfg.sessions_root = tmp.0.join("sessions");
        cfg.changes_dir = tmp.0.join("cambios");
        cfg.extra_env = vec![
            ("PILAS_RETRO_CATCHUP".into(), "0".into()),
            ("PILAS_RETRO_MIN_TURNS".into(), "99".into()),
            ("PILAS_DESKTOP".into(), "0".into()),
        ];
        // Tres procesos a la vez, pero una sola llamada a glm-5-turbo a la vez.
        cfg.max_active = 3;
        cfg.limits = Limits::from_json(r#"{"zai/glm-5-turbo": 1}"#);
        let pool = Pool::new(db.clone(), cfg, sink);
        let model = Some("zai/glm-5-turbo".to_string());
        let new_task = |title: &str| db.task_create(&NewTask { title: title.into(), ..Default::default() }).unwrap();
        let start = |task_id: &str, msg: &str| {
            pool.start(NewRun { task_id: task_id.into(), model: model.clone(), ..Default::default() }, msg, false).unwrap()
        };
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let waited = |run_id: &str| {
            events.lock().unwrap().iter().find_map(|e| match e {
                AppEvent::RunChanged { run } if run.id == run_id && run.state == RunState::Waiting => run.activity.clone(),
                _ => None,
            })
        };

        // 1) Tres tareas a la vez con cupo 1: se turnan (cada una llama dos veces al modelo).
        let ask = "Lee el archivo nota.txt de la carpeta de trabajo con la herramienta read y responde solo con la palabra secreta.";
        let runs: Vec<Run> = ["Turno A", "Turno B", "Turno C"].iter().map(|t| start(&new_task(t).id, ask)).collect();
        for r in &runs {
            let done = wait_run(&db, &r.id, "revisión con la palabra", |r| r.state == RunState::Review && r.summary.is_some(), 240).await;
            assert!(done.summary.as_deref().unwrap().to_lowercase().contains("mango"), "{done:?}");
        }
        let esperas: Vec<String> = runs.iter().filter_map(|r| waited(&r.id)).collect();
        lap(&format!("A, B y C terminaron; esperaron turno: {esperas:?}"));
        assert!(!esperas.is_empty(), "con cupo 1 y tres a la vez alguna debía esperar turno");
        assert!(esperas.iter().all(|a| a.starts_with("esperando turno de glm-5-turbo (lugar ")), "{esperas:?}");
        assert_eq!(pool.turn_peak("model:zai/glm-5-turbo"), 1, "nunca dos llamadas a la vez con cupo 1");
        wait_run(&db, &runs[0].id, "sin turnos tomados", |_| pool.turns_idle(), 10).await;

        // 2) Matar a mano el proceso que tiene el turno: el que esperaba lo recibe y el muerto se recupera.
        let d = start(&new_task("Turno D").id, "Escribe un poema de 16 versos sobre la lluvia en Oaxaca.");
        wait_run(&db, &d.id, "D trabajando", |r| r.state == RunState::Working && matches!(r.activity.as_deref(), Some("pensando" | crate::runs::ANSWERING)), 90).await;
        let e = start(&new_task("Turno E").id, "Responde solo con la palabra: listo");
        wait_run(&db, &e.id, "E esperando turno", |r| r.state == RunState::Waiting, 90).await;
        let pid = pool.pid_of(&d.id).expect("D con proceso");
        let killed = Instant::now();
        let _ = std::process::Command::new("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).output();
        lap(&format!("D: maté el proceso {pid} con el turno tomado; E esperaba"));
        wait_run(&db, &e.id, "E recibe el turno", |r| r.state != RunState::Waiting, 15).await;
        lap(&format!("E recibió el turno {:.1} s después", killed.elapsed().as_secs_f32()));
        let e = wait_run(&db, &e.id, "E en revisión", |r| r.state == RunState::Review, 120).await;
        assert!(e.summary.as_deref().unwrap_or("").to_lowercase().contains("listo"), "{e:?}");
        let d = wait_run(&db, &d.id, "D recuperada en revisión", |r| r.state == RunState::Review, 240).await;
        assert!(d.error.is_none(), "{d:?}");
        assert_eq!(spawns(&events, &d.id), 2, "D debía relanzarse una vez");
        wait_run(&db, &d.id, "sin turnos tomados al final", |_| pool.turns_idle(), 10).await;
        assert_eq!(pool.turn_peak("model:zai/glm-5-turbo"), 1);
        lap("D recuperada");

        let ids: Vec<&str> = runs.iter().map(|r| r.id.as_str()).chain([d.id.as_str(), e.id.as_str()]).collect();
        let total: f64 = ids.iter().map(|id| db.run_get(id).unwrap().unwrap().cost).sum();
        lap(&format!("costo total ${total:.4}"));
        pool.shutdown();
    });
}

/// Criterio 6 de la Fase 2 (parte local): nunca dos modelos locales a la vez, con varios procesos y
/// sin cargar modelos: un «modelo local» falso en 127.0.0.1 cuenta las peticiones simultáneas.
/// `cargo test --lib -- --ignored un_modelo_local_a_la_vez --nocapture` (sin costo).
#[test]
#[ignore = "usa Pi real con un modelo local falso"]
fn un_modelo_local_a_la_vez() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-local-{}", new_id("d"))));
        let fake = fake_server(Duration::from_millis(1500), None);
        let agent = fake_agent(&tmp, "falso-local", &format!("http://127.0.0.1:{}/v1", fake.port), &[]);
        let (db, _events, pool) = test_pool(&tmp, agent, 4);
        let model = Some("falso-local/m1".to_string());
        let runs: Vec<Run> = ["Local A", "Local B", "Local C"]
            .iter()
            .map(|t| {
                let task = db.task_create(&NewTask { title: (*t).into(), ..Default::default() }).unwrap();
                pool.start(NewRun { task_id: task.id, model: model.clone(), ..Default::default() }, "Responde solo: ok", false).unwrap()
            })
            .collect();
        for r in &runs[1..] {
            assert_eq!(r.state, RunState::Queued, "{r:?}");
            assert_eq!(r.activity.as_deref(), Some("en cola: ya hay una tarea con modelo local"));
        }
        let mut last_end = 0;
        for r in &runs {
            let done = wait_run(&db, &r.id, "revisión", |r| r.state == RunState::Review, 120).await;
            assert!(done.started_at.unwrap() >= last_end, "entraron dos tareas con modelo local a la vez");
            last_end = done.ended_at.unwrap();
        }
        lap(&format!("3 tareas con modelo local, de una en una: {} peticiones, máximo {} a la vez", fake.model.total(), fake.model.peak()));
        assert_eq!(fake.model.peak(), 1, "el modelo local recibió dos peticiones a la vez");
        assert!(fake.model.total() >= 3);
        pool.shutdown();
    });
}

/// Criterio 6 de la Fase 2 (escritorio): nunca dos tareas usan el escritorio a la vez, con varios
/// procesos y sin tocarlo: una herramienta falsa `mcp__escritorio__click` (fixtures/fake-desktop.ts)
/// que el modelo falso pide en cada tarea; el servidor cuenta cuántas la ejecutan a la vez.
/// `cargo test --lib -- --ignored un_escritorio_a_la_vez --nocapture` (sin costo).
#[test]
#[ignore = "usa Pi real con un modelo y un escritorio falsos"]
fn un_escritorio_a_la_vez() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-escritorio-{}", new_id("d"))));
        let fake = fake_server(Duration::from_millis(300), Some("mcp__escritorio__click"));
        // «127.1» es 127.0.0.1 para la red pero no parece local: así las tres tareas entran juntas (con
        // un modelo local irían de una en una) y compiten por el escritorio.
        let fixture = crate::pi::engine_dir().join("scripts").join("fixtures").join("fake-desktop.ts");
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[fixture]);
        let env = [("PILAS_PERMISSIONS", "auto".to_string()), ("PILAS_TEST_DESKTOP_URL", format!("http://127.0.0.1:{}/desktop", fake.port))];
        let (db, events, pool) = test_pool_env(&tmp, agent, 4, &env);
        let runs: Vec<Run> = ["Clic A", "Clic B", "Clic C"]
            .iter()
            .map(|t| {
                let task = db.task_create(&NewTask { title: (*t).into(), ..Default::default() }).unwrap();
                pool.start(NewRun { task_id: task.id, model: Some("falso-remoto/m1".into()), ..Default::default() }, "Haz clic y responde ok", false).unwrap()
            })
            .collect();
        for r in &runs {
            let done = wait_run(&db, &r.id, "revisión", |r| matches!(r.state, RunState::Review | RunState::Failed), 120).await;
            if done.state == RunState::Failed {
                for e in events.lock().unwrap().iter() {
                    match e {
                        AppEvent::RunStderr { run_id, line } => eprintln!("[stderr {run_id}] {line}"),
                        AppEvent::RunProcess { run_id, pid, alive, code } => eprintln!("[proceso {run_id}] pid {pid} vivo={alive} código={code:?}"),
                        _ => {}
                    }
                }
            }
            assert!(done.error.is_none(), "{done:?}");
        }
        let waits: Vec<String> = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                AppEvent::RunChanged { run } if run.state == RunState::Waiting => run.activity.clone(),
                _ => None,
            })
            .collect();
        lap(&format!("3 tareas con el escritorio: {} usos, máximo {} a la vez; esperas: {waits:?}", fake.desktop.total(), fake.desktop.peak()));
        assert_eq!(fake.desktop.total(), 3, "cada tarea debía usar el escritorio una vez");
        assert_eq!(fake.desktop.peak(), 1, "dos tareas usaron el escritorio a la vez");
        assert!(waits.iter().any(|w| w.starts_with("esperando el escritorio (lo usa «Clic ")), "{waits:?}");
        assert_eq!(pool.turn_peak("desktop"), 1);
        pool.shutdown();
    });
}

/// F2.6, cola de cambios por archivo (criterio 2 de la Fase 2): tres tareas del mismo repositorio
/// entran a la vez y editan EL MISMO archivo. Ningún cambio se empalma ni se pierde: el archivo termina
/// con las 12 líneas, el diario las encadena (cada cambio parte del anterior), nunca hubo dos
/// escrituras a la vez y cada tarea tuvo que releer cuando otra lo había cambiado. Modelo falso.
/// `cargo test --lib -- --ignored un_archivo_varias_tareas --nocapture` (sin costo).
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn un_archivo_varias_tareas() {
    tauri::async_runtime::block_on(async {
        const K: usize = 4;
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-archivo-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let file = repo.join("notas.md");
        std::fs::write(&file, "<<FIN>>\n").unwrap();
        let rereads = Arc::new(AtomicUsize::new(0));
        let (target, seen) = (file.to_string_lossy().into_owned(), rereads.clone());
        // Cada tarea agrega K líneas «línea <marca><n>» antes de <<FIN>>; si el guardián la frena
        // («vuelve a leerlo»), lee y sigue.
        let script: Script = Arc::new(move |body: &Value| {
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            let mark = msgs.iter().filter(|m| m["role"] == "user").find_map(|m| text_of(m).split("marca: ").nth(1).and_then(|r| r.chars().next())).unwrap_or('?');
            let done = msgs.iter().filter(|m| m["role"] == "tool" && text_of(m).starts_with("Successfully replaced")).count();
            if msgs.last().is_some_and(|m| m["role"] == "tool" && text_of(m).contains("Vuelve a leerlo")) {
                seen.fetch_add(1, Ordering::SeqCst);
                return Reply::Tool("read".into(), json!({"path": target}));
            }
            if done < K {
                let line = format!("línea {mark}{}\n<<FIN>>", done + 1);
                Reply::Tool("edit".into(), json!({"path": target, "edits": [{"oldText": "<<FIN>>", "newText": line}]}))
            } else {
                Reply::Text("listo".into())
            }
        });
        let fake = fake_server_with(Duration::from_millis(80), script);
        // «127.1»: parece remoto, así las tres entran juntas (con un modelo local irían en fila).
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, _events, pool) = test_pool_env(&tmp, agent, 4, &[("PILAS_PERMISSIONS", "auto".to_string())]);
        let runs: Vec<Run> = ["A", "B", "C"]
            .iter()
            .map(|m| {
                let task = db.task_create(&NewTask { title: format!("Tarea {m}"), ..Default::default() }).unwrap();
                let cwd = Some(repo.to_string_lossy().into_owned());
                let msg = format!("Agrega {K} líneas a notas.md, marca: {m}");
                pool.start(NewRun { task_id: task.id, model: Some("falso-remoto/m1".into()), cwd, ..Default::default() }, &msg, false).unwrap()
            })
            .collect();
        assert!(runs.iter().all(|r| r.state != RunState::Queued), "las tres del mismo repositorio entran a la vez: {runs:?}");
        for r in &runs {
            let done = wait_run(&db, &r.id, "revisión", |r| r.state == RunState::Review, 120).await;
            assert!(done.error.is_none(), "{done:?}");
        }
        let text = std::fs::read_to_string(&file).unwrap();
        for m in ["A", "B", "C"] {
            for k in 1..=K {
                assert_eq!(text.matches(&format!("línea {m}{k}\n")).count(), 1, "falta o se repite «línea {m}{k}»:\n{text}");
            }
        }
        assert_eq!(text.matches("<<FIN>>").count(), 1, "{text}");
        // Diario: 3·K cambios, cada uno sobre el anterior (si dos se hubieran empalmado, uno partiría
        // de una versión vieja).
        let rows: Vec<(String, Option<String>, String)> = {
            let conn = db.conn_for_tests();
            let mut st = conn.prepare("SELECT run_id, before_hash, after_hash FROM changes ORDER BY id").unwrap();
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
        };
        assert_eq!(rows.len(), 3 * K);
        for w in rows.windows(2) {
            assert_eq!(w[1].1.as_deref(), Some(w[0].2.as_str()), "un cambio no partió del anterior");
        }
        let a = db.changes_for_run(&runs[0].id).unwrap();
        let mut also: Vec<&str> = a[0].also.iter().map(|o| o.title.as_str()).collect();
        also.sort();
        assert_eq!((a.len(), a[0].edits, also), (1, K as i64, vec!["Tarea B", "Tarea C"]));
        let copies = std::fs::read_dir(tmp.0.join("cambios")).unwrap().flatten().flat_map(|d| std::fs::read_dir(d.path()).unwrap().flatten()).count();
        assert_eq!(copies, 3 * K + 1, "una copia por versión del archivo");
        let reread = rereads.load(Ordering::SeqCst);
        lap(&format!(
            "3 tareas, {} cambios al mismo archivo, encadenados; máximo {} escritura a la vez; {reread} relecturas por cambios de otra tarea; {copies} copias",
            rows.len(),
            pool.turn_peak_max("file:")
        ));
        assert_eq!(pool.turn_peak_max("file:"), 1);
        assert!(reread >= 2, "cada tarea que llegó después tuvo que leer lo de las otras");
        pool.shutdown();
    });
}

/// Pi que muere al arrancar (antes de recibir el mensaje): se reintenta con el MISMO mensaje y, si
/// sigue muriendo, la tarea falla diciendo el código y las últimas líneas de stderr.
/// `cargo test --lib -- --ignored arranque_que_falla --nocapture` (sin costo).
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn arranque_que_falla() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-arranque-{}", new_id("d"))));
        let got_original = Arc::new(AtomicUsize::new(0));
        let seen = got_original.clone();
        let fake = fake_server_with(
            Duration::from_millis(50),
            Arc::new(move |body: &Value| {
                let msgs = body["messages"].as_array().cloned().unwrap_or_default();
                if msgs.iter().any(|m| m["role"] == "user" && text_of(m).contains("mensaje original Z")) {
                    seen.fetch_add(1, Ordering::SeqCst);
                }
                Reply::Text("ok".into())
            }),
        );
        let fixture = crate::pi::engine_dir().join("scripts").join("fixtures").join("die-at-start.ts");
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[fixture]);
        let start = |pool: &Arc<Pool>, db: &Db, title: &str| {
            let task = db.task_create(&NewTask { title: title.into(), ..Default::default() }).unwrap();
            pool.start(NewRun { task_id: task.id, model: Some("falso-remoto/m1".into()), ..Default::default() }, "Responde ok: mensaje original Z", false).unwrap()
        };

        // 1) Muere una vez: el segundo intento arranca y recibe el mensaje original.
        let marker = tmp.0.join("ya-murio");
        let (db, _ev, pool) = test_pool_env(&tmp, agent.clone(), 4, &[("PILAS_TEST_DIE_ONCE", marker.to_string_lossy().into_owned())]);
        let a = start(&pool, &db, "Muere una vez");
        let a = wait_run(&db, &a.id, "revisión o falla", |r| matches!(r.state, RunState::Review | RunState::Failed), 60).await;
        assert_eq!(a.state, RunState::Review, "{a:?}");
        assert!(marker.exists(), "la primera vez sí murió");
        assert!(got_original.load(Ordering::SeqCst) >= 1, "el reintento mandó el mensaje original");
        lap("Pi murió al arrancar una vez: reintentó con el mismo mensaje y terminó");
        pool.shutdown();

        // 2) Muere siempre: falla con el código y el stderr (no un «terminó antes de responder» mudo).
        let tmp2 = TempDir(tmp.0.join("dos"));
        std::fs::create_dir_all(&tmp2.0).unwrap();
        let (db, _ev, pool) = test_pool_env(&tmp2, agent, 4, &[("PILAS_TEST_DIE_ALWAYS", "1".to_string())]);
        let b = start(&pool, &db, "Muere siempre");
        let b = wait_run(&db, &b.id, "falla", |r| r.state == RunState::Failed, 60).await;
        let err = b.error.unwrap_or_default();
        lap(&format!("muere siempre → falló: {}", err.replace('\n', " ⏎ ")));
        assert!(err.contains("código 1") && err.contains("prueba: Pi muere al arrancar"), "{err}");
        pool.shutdown();
    });
}

/// La cola de cambios también vale dentro de los subagentes (el guardián corre en ellos y pide el
/// turno por la UI de la sesión principal): la tarea X cambió el archivo y quedó en revisión; un
/// subagente de la tarea Y quiere editarlo sin haberlo leído → lo frena, lo lee, edita, y el cambio
/// queda en el diario a nombre de Y. Modelo falso.
/// `cargo test --lib -- --ignored subagente_en_la_cola_de_cambios --nocapture` (sin costo).
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn subagente_en_la_cola_de_cambios() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-subagente-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let file = repo.join("notas.md");
        std::fs::write(&file, "<<FIN>>\n").unwrap();
        let (target, blocked) = (file.to_string_lossy().into_owned(), Arc::new(AtomicUsize::new(0)));
        let sub_blocked = blocked.clone();
        let script: Script = Arc::new(move |body: &Value| {
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            let user = msgs.iter().filter(|m| m["role"] == "user").map(text_of).collect::<Vec<_>>().join("\n");
            let tools: Vec<String> = msgs.iter().filter(|m| m["role"] == "tool").map(text_of).collect();
            let edited = tools.iter().any(|t| t.starts_with("Successfully replaced"));
            let edit = |line: &str| Reply::Tool("edit".into(), json!({"path": target, "edits": [{"oldText": "<<FIN>>", "newText": format!("{line}\n<<FIN>>")}]}));
            if user.contains("SUBAGENTE") {
                if tools.last().is_some_and(|t| t.contains("Vuelve a leerlo")) {
                    sub_blocked.fetch_add(1, Ordering::SeqCst);
                    return Reply::Tool("read".into(), json!({"path": target}));
                }
                return if edited { Reply::Text("hecho".into()) } else { edit("línea S (subagente de Y)") };
            }
            if user.contains("TAREA X") {
                return if edited { Reply::Text("listo".into()) } else { edit("línea X") };
            }
            // Principal de Y: lanza el subagente y espera su resultado.
            if tools.is_empty() {
                Reply::Tool("Agent".into(), json!({"prompt": "SUBAGENTE: agrega tu línea a notas.md", "description": "Editar notas", "subagent_type": "general-purpose", "run_in_background": false}))
            } else {
                Reply::Text("listo".into())
            }
        });
        let fake = fake_server_with(Duration::from_millis(50), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, _events, pool) = test_pool_env(&tmp, agent, 4, &[("PILAS_PERMISSIONS", "auto".to_string())]);
        let start = |title: &str, msg: &str| {
            let task = db.task_create(&NewTask { title: title.into(), ..Default::default() }).unwrap();
            let cwd = Some(repo.to_string_lossy().into_owned());
            pool.start(NewRun { task_id: task.id, model: Some("falso-remoto/m1".into()), cwd, ..Default::default() }, msg, false).unwrap()
        };
        let x = start("Tarea X", "TAREA X: agrega tu línea");
        let x = wait_run(&db, &x.id, "X en revisión", |r| matches!(r.state, RunState::Review | RunState::Failed), 60).await;
        assert_eq!(x.state, RunState::Review, "{x:?}");
        let y = start("Tarea Y", "TAREA Y: delega en un subagente");
        let y = wait_run(&db, &y.id, "Y en revisión", |r| matches!(r.state, RunState::Review | RunState::Failed), 90).await;
        assert_eq!(y.state, RunState::Review, "{y:?}");
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("línea X\n") && text.contains("línea S (subagente de Y)\n"), "{text}");
        let rows: Vec<(String, Option<String>, String)> = {
            let conn = db.conn_for_tests();
            let mut st = conn.prepare("SELECT run_id, before_hash, after_hash FROM changes ORDER BY id").unwrap();
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(Result::unwrap).collect()
        };
        assert_eq!(rows.len(), 2, "{rows:?}");
        assert_eq!((rows[0].0.as_str(), rows[1].0.as_str()), (x.id.as_str(), y.id.as_str()), "el cambio del subagente va a nombre de su tarea");
        assert_eq!(rows[1].1.as_deref(), Some(rows[0].2.as_str()), "el subagente partió de la versión de X");
        assert_eq!(blocked.load(Ordering::SeqCst), 1, "el subagente tuvo que leer lo de X antes de editar");
        let also: Vec<String> = db.changes_for_run(&y.id).unwrap()[0].also.iter().map(|o| o.title.clone()).collect();
        assert_eq!(also, ["Tarea X"]);
        lap("el subagente de Y pidió el turno del archivo, lo frenaron por el cambio de X, leyó y editó; diario a nombre de Y");
        pool.shutdown();
    });
}

/// F2.7 con Pi de verdad (el guardián guarda las copias `.gz` con Node y Rust las lee para
/// deshacer): *Otro intento* desde cero deshace el anterior; *Quedarme con este intento* va y vuelve
/// entre los dos (sin volver a aplicar el 1 al elegir el 2, porque el 2 empezó desde cero); *Descartar*
/// deshaciendo deja la carpeta como al principio, también borrando el archivo que creó un intento.
/// `cargo test --lib -- --ignored intentos_deshacer_y_quedarse --nocapture` (modelo falso, sin costo).
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn intentos_deshacer_y_quedarse() {
    use crate::changes::FileState;
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-intentos-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let (file, new_file) = (repo.join("plan.md"), repo.join("nuevo.md"));
        let original = "# Plan\n\n- uno\n- dos\n- tres\n";
        std::fs::write(&file, original).unwrap();
        let (target, created) = (file.to_string_lossy().into_owned(), new_file.to_string_lossy().into_owned());
        // El intento 1 cambia «dos»; el 2 cambia «tres» y crea nuevo.md.
        let script: Script = Arc::new(move |body: &Value| {
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            let user = msgs.iter().filter(|m| m["role"] == "user").map(text_of).collect::<Vec<_>>().join("\n");
            let ok = msgs.iter().filter(|m| m["role"] == "tool" && text_of(m).starts_with("Successfully")).count();
            let edit = |old: &str, new: &str| Reply::Tool("edit".into(), json!({"path": target, "edits": [{"oldText": old, "newText": new}]}));
            match (user.contains("INTENTO UNO"), ok) {
                (true, 0) => edit("- dos", "- DOS (intento 1)"),
                (false, 0) => edit("- tres", "- TRES (intento 2)"),
                (false, 1) => Reply::Tool("write".into(), json!({"path": created, "content": "Nuevo del intento 2\n"})),
                _ => Reply::Text("listo".into()),
            }
        });
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, _events, pool) = test_pool_env(&tmp, agent, 4, &[("PILAS_PERMISSIONS", "auto".to_string())]);
        let task = db.task_create(&NewTask { title: "Plan".into(), ..Default::default() }).unwrap();
        let new_run = || NewRun {
            task_id: task.id.clone(),
            model: Some("falso-remoto/m1".into()),
            cwd: Some(repo.to_string_lossy().into_owned()),
            from_scratch: pool.task_is_clean(&task.id),
            ..Default::default()
        };
        let read = || std::fs::read_to_string(&file).unwrap();
        let states = |run: &str| -> Vec<(String, FileState)> {
            let mut files = db.changes_for_run(run).unwrap();
            db.review_states(pool.changes_dir(), run, &mut files);
            let mut v: Vec<_> = files.into_iter().map(|f| (f.path.rsplit(['\\', '/']).next().unwrap().to_string(), f.state.unwrap())).collect();
            v.sort_by(|a, b| a.0.cmp(&b.0));
            v
        };
        async fn in_review(db: &Db, r: Run) -> Run {
            let r = wait_run(db, &r.id, "revisión", |r| matches!(r.state, RunState::Review | RunState::Failed), 60).await;
            assert_eq!(r.state, RunState::Review, "{r:?}");
            r
        }

        let r1 = in_review(&db, pool.start(new_run(), "INTENTO UNO", false).unwrap()).await;
        assert!(r1.from_scratch, "el primer intento siempre empieza desde cero");
        assert_eq!(read(), "# Plan\n\n- uno\n- DOS (intento 1)\n- tres\n");
        assert_eq!(states(&r1.id), [("plan.md".to_string(), FileState::Applied)]);

        // Otro intento desde cero: primero se deshace el 1.
        let rep = pool.revert_task(&task.id).await.unwrap();
        assert_eq!((rep.done.len(), rep.skipped.len()), (1, 0), "{rep:?}");
        assert_eq!(read(), original);
        let r2 = pool.new_attempt(new_run(), "INTENTO DOS".into()).unwrap();
        assert!(r2.from_scratch);
        let r2 = in_review(&db, r2).await;
        assert_eq!(read(), "# Plan\n\n- uno\n- dos\n- TRES (intento 2)\n");
        assert!(new_file.exists());
        assert_eq!(states(&r1.id), [("plan.md".to_string(), FileState::Undone)]);
        assert_eq!(states(&r2.id), [("nuevo.md".to_string(), FileState::Applied), ("plan.md".to_string(), FileState::Applied)]);
        lap("otro intento desde cero: el 1 se deshizo y el 2 trabajó sobre el original");

        // Quedarme con el 1: se deshace el 2 (y se borra lo que creó) y vuelve el 1.
        let rep = pool.keep_attempt(&r1.id).await.unwrap();
        assert!(rep.skipped.is_empty(), "{rep:?}");
        assert_eq!(read(), "# Plan\n\n- uno\n- DOS (intento 1)\n- tres\n");
        assert!(!new_file.exists());
        // Y de vuelta al 2: el 1 no se vuelve a aplicar (el 2 empezó desde cero).
        pool.keep_attempt(&r2.id).await.unwrap();
        assert_eq!(read(), "# Plan\n\n- uno\n- dos\n- TRES (intento 2)\n");
        assert_eq!(std::fs::read_to_string(&new_file).unwrap(), "Nuevo del intento 2\n");
        lap("quedarme con el intento 1, y luego con el 2");

        // Descartar deshaciendo: como al principio. Deshacer no cuenta como trabajo del intento.
        let rep = pool.revert_task(&task.id).await.unwrap();
        assert_eq!(rep.done.len(), 2, "{rep:?}");
        pool.close(&r2.id, false).unwrap();
        assert_eq!(read(), original);
        assert!(!new_file.exists());
        assert_eq!(db.changes_for_run(&r2.id).unwrap().iter().map(|f| f.edits).sum::<i64>(), 2);
        lap("descartar deshaciendo: la carpeta quedó como al principio");
        pool.shutdown();
    });
}

/// F2.7: los cambios de Claude Code (herramienta claude_code) entran a la cola de cambios como los de
/// edit/write: sus hooks PreToolUse/PostToolUse (engine/guard/claude-hook.mjs) toman el turno del
/// archivo en Pilas y anotan el cambio en el diario con sus copias, así que se ven en Resultados y se
/// deshacen. Claude Code falso (engine/scripts/fixtures/fake-claude.mjs, corre los hooks como el de
/// verdad) y modelo falso: sin costo.
/// `cargo test --lib -- --ignored claude_code_en_el_diario --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn claude_code_en_el_diario() {
    use crate::changes::{self, FileState};
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-claude-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let (file, new_file) = (repo.join("plan.md"), repo.join("informe.md"));
        std::fs::write(&file, "- uno\n- dos\n").unwrap();
        // El modelo le pasa el trabajo a claude_code y luego resume.
        let script: Script = Arc::new(move |body: &Value| {
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            let tools: Vec<String> = msgs.iter().filter(|m| m["role"] == "tool").map(text_of).collect();
            match tools.first() {
                None => Reply::Tool("claude_code".into(), json!({"task": "Cambia «uno» por «UNO» en plan.md y escribe informe.md", "mode": "edit"})),
                Some(report) => Reply::Text(format!("Listo. Claude Code dijo: {}", report.chars().take(120).collect::<String>())),
            }
        });
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let plan = json!([
            {"tool": "Edit", "file_path": file.to_string_lossy(), "old_string": "uno", "new_string": "UNO"},
            {"tool": "Write", "file_path": new_file.to_string_lossy(), "content": "# Informe\n\nHecho por Claude Code (falso).\n"}
        ]);
        let fake_claude = crate::pi::engine_dir().join("scripts").join("fixtures").join("fake-claude.mjs");
        let (db, _events, pool) = test_pool_env(
            &tmp,
            agent,
            4,
            &[
                ("PILAS_PERMISSIONS", "auto".to_string()),
                ("PILAS_CLAUDE_BIN", fake_claude.to_string_lossy().into_owned()),
                ("FAKE_CLAUDE_PLAN", plan.to_string()),
            ],
        );
        let task = db.task_create(&NewTask { title: "Con Claude Code".into(), ..Default::default() }).unwrap();
        let cwd = Some(repo.to_string_lossy().into_owned());
        let new_run = NewRun { task_id: task.id, model: Some("falso-remoto/m1".into()), cwd, via: Some("claude_code".into()), ..Default::default() };
        let run = pool.start(new_run, "Hazlo con Claude Code", false).unwrap();
        let run = wait_run(&db, &run.id, "revisión", |r| matches!(r.state, RunState::Review | RunState::Failed), 90).await;
        assert_eq!(run.state, RunState::Review, "{run:?}");
        assert_eq!(run.via.as_deref(), Some("claude_code"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "- UNO\n- dos\n");
        let rows: Vec<(String, String)> = {
            let conn = db.conn_for_tests();
            let mut st = conn.prepare("SELECT path, tool FROM changes WHERE run_id = ?1 ORDER BY id").unwrap();
            st.query_map([&run.id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
        };
        assert_eq!(rows.len(), 2, "{rows:?}");
        assert!(rows.iter().all(|(_, tool)| tool == "claude_code"), "{rows:?}");
        let key = changes::path_key(&file.to_string_lossy());
        assert_eq!(pool.turn_peak(&format!("file:{key}")), 1, "tomó el turno del archivo");
        let mut files = db.changes_for_run(&run.id).unwrap();
        db.review_states(pool.changes_dir(), &run.id, &mut files);
        assert!(files.iter().all(|f| f.state == Some(FileState::Applied)), "{files:?}");
        assert!(files.iter().any(|f| f.created), "informe.md es nuevo");
        lap("Claude Code cambió 2 archivos con su turno; quedaron en el diario con copias");
        let rep = pool.revert_changes(&run.id, None, false).await.unwrap();
        assert_eq!((rep.done.len(), rep.skipped.len()), (2, 0), "{rep:?}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "- uno\n- dos\n");
        assert!(!new_file.exists());
        lap("y se deshicieron desde Pilas");
        pool.shutdown();
    });
}

/// Claude Code como QUIEN HACE la tarea (Equipo, fase 4): el valor `claude-code/<modelo>` lanza
/// engine/workers/claude-rpc.ts en vez de Pi. Con un Claude Code falso (fixtures/fake-claude-stream.mjs):
/// el turno termina en revisión, sus cambios entran al diario con el turno del archivo, lo riesgoso
/// pasa por el permiso de Pilas (aquí se rechaza solo: rutina sin supervisión no; modo seguro + diálogo
/// sin respuesta → el pool lo deja en «te necesita»), la conversación se lee como una de Pi y seguir
/// escribiéndole la reanuda (--resume) sumando el costo.
/// `cargo test --lib -- --ignored claude_code_hace_la_tarea --nocapture`.
#[test]
#[ignore = "lanza Node con un Claude Code falso"]
fn claude_code_hace_la_tarea() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-ccw-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let file = repo.join("plan.md");
        std::fs::write(&file, "- uno\n").unwrap();
        // Sin modelo de Pi: nadie le habla al servidor falso.
        let script: Script = Arc::new(|_: &Value| Reply::Text("no deberías verme".into()));
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let plan = json!([
            {"tool": "Edit", "file_path": file.to_string_lossy(), "old_string": "uno", "new_string": "UNO"},
            {"tool": "Bash", "command": "git status"}
        ]);
        let fake_claude = crate::pi::engine_dir().join("scripts").join("fixtures").join("fake-claude-stream.mjs");
        let (db, _events, pool) = test_pool_env(
            &tmp,
            agent,
            4,
            &[
                ("PILAS_PERMISSIONS", "seguro".to_string()),
                ("PILAS_CLAUDE_BIN", fake_claude.to_string_lossy().into_owned()),
                ("FAKE_CLAUDE_PLAN", plan.to_string()),
            ],
        );
        let task = db.task_create(&NewTask { title: "La hace Claude Code".into(), ..Default::default() }).unwrap();
        let cwd = Some(repo.to_string_lossy().into_owned());
        let new_run = NewRun { task_id: task.id, model: Some("claude-code/sonnet".into()), cwd, ..Default::default() };
        let run = pool.start(new_run, "Cambia uno por UNO", false).unwrap();
        let run = wait_run(&db, &run.id, "revisión", |r| matches!(r.state, RunState::Review | RunState::Failed), 90).await;
        assert_eq!(run.state, RunState::Review, "{run:?}");
        assert_eq!(run.model.as_deref(), Some("claude-code/sonnet"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "- UNO\n");
        assert!(run.summary.as_deref().unwrap_or("").starts_with("listo"), "{:?}", run.summary);
        assert!((run.cost - 0.01).abs() < 1e-9, "costo {}", run.cost);
        let rows: Vec<String> = {
            let conn = db.conn_for_tests();
            let mut st = conn.prepare("SELECT tool FROM changes WHERE run_id = ?1").unwrap();
            st.query_map([&run.id], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
        };
        assert_eq!(rows, vec!["claude_code".to_string()]);
        let key = crate::changes::path_key(&file.to_string_lossy());
        assert_eq!(pool.turn_peak(&format!("file:{key}")), 1, "tomó el turno del archivo");
        let view = crate::sessions::read_session(std::path::Path::new(run.session_file.as_deref().unwrap())).unwrap();
        assert_eq!(view.model.as_deref(), Some("claude-code/sonnet"));
        let roles: Vec<&str> = view.messages.iter().filter_map(|m| m["role"].as_str()).collect();
        assert_eq!(roles.first(), Some(&"user"));
        assert!(roles.contains(&"toolResult") && roles.last() == Some(&"assistant"), "{roles:?}");
        lap("Claude Code hizo la tarea: diario, turno del archivo, costo y conversación con formato de Pi");
        // Seguir la conversación con el proceso apagado: --resume y el costo se suma.
        pool.retire_for_tests(&run.id);
        tokio::time::sleep(Duration::from_millis(500)).await;
        pool.prompt(&run.id, "Otra vez", PromptMode::Prompt).await.unwrap();
        let run = wait_run(&db, &run.id, "revisión 2", |r| matches!(r.state, RunState::Review | RunState::Failed) && r.cost > 0.015, 90).await;
        assert_eq!(run.state, RunState::Review, "{run:?}");
        assert!((run.cost - 0.02).abs() < 1e-9, "costo {}", run.cost);
        lap("reanudada en otro proceso: el costo sigue sumando");
        pool.shutdown();
    });
}

/// Los permisos no vencen: con un solo lugar, una tarea que espera tu respuesta se lo presta a la que hace
/// cola; al contestarle sigue y termina. `cargo test --lib -- --ignored permiso_que_espera --nocapture`.
#[test]
#[ignore = "lanza Node con un Claude Code falso"]
fn permiso_que_espera_presta_su_lugar() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-espera-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let script: Script = Arc::new(|_: &Value| Reply::Text("no deberías verme".into()));
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let fake_claude = crate::pi::engine_dir().join("scripts").join("fixtures").join("fake-claude-stream.mjs");
        let (db, _events, pool) = test_pool_cfg(
            &tmp,
            agent,
            1,
            &[
                ("PILAS_PERMISSIONS", "seguro".to_string()),
                ("PILAS_CLAUDE_BIN", fake_claude.to_string_lossy().into_owned()),
                ("FAKE_CLAUDE_PLAN", json!([{"tool": "Bash", "command": "rm -rf build"}]).to_string()),
            ],
            |c| {
                c.ask_grace = Duration::from_secs(2);
                c.reap_every = Duration::from_millis(300);
            },
        );
        let start = |title: &str| {
            let task = db.task_create(&NewTask { title: title.into(), ..Default::default() }).unwrap();
            let cwd = Some(repo.to_string_lossy().into_owned());
            pool.start(NewRun { task_id: task.id, model: Some("claude-code/sonnet".into()), cwd, ..Default::default() }, title, false).unwrap()
        };
        let a = start("Pregunta y espera");
        wait_run(&db, &a.id, "que A te necesite", |r| r.state == RunState::NeedsYou, 60).await;
        let b = start("Hace cola");
        assert_eq!(b.state, RunState::Queued, "solo hay un lugar");
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert_eq!(db.run_get(&b.id).unwrap().unwrap().state, RunState::Queued, "antes del plazo, A conserva su lugar");
        wait_run(&db, &b.id, "que B entre y también pregunte", |r| r.state == RunState::NeedsYou, 60).await;
        assert_eq!(db.run_get(&a.id).unwrap().unwrap().state, RunState::NeedsYou, "A sigue esperándote");
        for run in [&a, &b] {
            let item = db.inbox_list(true, None).unwrap().into_iter().find(|i| i.run_id.as_deref() == Some(run.id.as_str())).expect("su aviso sigue abierto");
            let id = serde_json::from_str::<Value>(item.payload.as_deref().unwrap()).unwrap()["dialogId"].as_str().unwrap().to_string();
            pool.reply_dialog(&run.id, &id, &json!({"value": "Rechazar"})).await.unwrap();
            let done = wait_run(&db, &run.id, "que termine", |r| matches!(r.state, RunState::Review | RunState::Failed), 60).await;
            assert_eq!(done.state, RunState::Review, "{done:?}");
        }
        // Nadie se quedó con el lugar: una nueva entra de inmediato.
        assert_ne!(start("Otra").state, RunState::Queued);
        pool.shutdown();
    });
}

/// «Otro camino» en Pi real: el intento nuevo solo recuerda lo de antes del mensaje de donde sale, y el
/// anterior queda entero. `cargo test --lib -- --ignored otro_camino_en_pi --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn otro_camino_en_pi_solo_recuerda_lo_anterior() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-camino-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        // Contesta con todo lo que le has dicho en lo que recibe.
        let script: Script = Arc::new(|body: &Value| {
            let said: Vec<String> = body["messages"].as_array().into_iter().flatten().filter(|m| m["role"] == "user").map(text_of).collect();
            Reply::Text(["ROJO", "AZUL", "VERDE"].into_iter().filter(|c| said.iter().any(|t| t.contains(c))).collect::<Vec<_>>().join(" "))
        });
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, _events, pool) = test_pool_env(&tmp, agent, 1, &[]);
        let task = db.task_create(&NewTask { title: "Colores".into(), ..Default::default() }).unwrap();
        let cwd = Some(repo.to_string_lossy().into_owned());
        let first = pool.start(NewRun { task_id: task.id.clone(), model: Some("falso-remoto/m1".into()), cwd: cwd.clone(), ..Default::default() }, "ROJO", false).unwrap();
        let said = |r: &Run, what: &str| r.state == RunState::Review && r.summary.as_deref() == Some(what);
        wait_run(&db, &first.id, "ROJO", |r| said(r, "ROJO"), 90).await;
        pool.prompt(&first.id, "AZUL", PromptMode::Prompt).await.unwrap();
        let old = wait_run(&db, &first.id, "AZUL", |r| said(r, "ROJO AZUL"), 60).await;
        let file = PathBuf::from(old.session_file.unwrap());
        let whole = std::fs::read_to_string(&file).unwrap();

        let fork = crate::sessions::fork_before(&file, 1, "AZUL").unwrap();
        let input = NewRun { task_id: task.id, model: old.model, cwd, session_file: Some(fork.to_string_lossy().into_owned()), ..Default::default() };
        let other = pool.new_attempt(input, "VERDE".into()).unwrap();
        assert_eq!(other.attempt, 2);
        wait_run(&db, &other.id, "ROJO VERDE, sin AZUL", |r| said(r, "ROJO VERDE"), 90).await;
        assert_eq!(std::fs::read_to_string(&file).unwrap(), whole, "la anterior queda entera");
        pool.shutdown();
    });
}

/// Detener con un permiso abierto, en Pi: la herramienta se suelta (antes lo hacía el vencimiento de 5 min) y
/// la conversación sigue con el mismo proceso. `cargo test --lib -- --ignored detener_con_un_permiso --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn detener_con_un_permiso_abierto_en_pi() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-detener-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let script: Script = Arc::new(|body: &Value| {
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            let last = msgs.iter().rev().find(|m| m["role"] == "user").map(text_of).unwrap_or_default();
            if last.contains("borra") && msgs.last().is_some_and(|m| m["role"] == "user") {
                Reply::Tool("bash".into(), json!({"command": "rm -rf build"}))
            } else {
                Reply::Text("sigo aquí".into())
            }
        });
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, events, pool) = test_pool_env(&tmp, agent, 1, &[("PILAS_PERMISSIONS", "seguro".to_string())]);
        let task = db.task_create(&NewTask { title: "Borra".into(), ..Default::default() }).unwrap();
        let cwd = Some(repo.to_string_lossy().into_owned());
        let run = pool.start(NewRun { task_id: task.id, model: Some("falso-remoto/m1".into()), cwd, ..Default::default() }, "borra build", false).unwrap();
        wait_run(&db, &run.id, "que te necesite", |r| r.state == RunState::NeedsYou, 90).await;
        let t0 = Instant::now();
        pool.stop(&run.id).await.unwrap();
        assert!(db.inbox_list(true, None).unwrap().iter().all(|i| i.kind != "permission"), "su aviso se cerró");
        assert!(t0.elapsed() < Duration::from_secs(8), "Pi contestó al detener: {:?}", t0.elapsed());
        pool.prompt(&run.id, "¿sigues?", PromptMode::Prompt).await.unwrap();
        let done = wait_run(&db, &run.id, "que conteste", |r| matches!(r.state, RunState::Review | RunState::Failed), 60).await;
        assert_eq!((done.state, done.summary.as_deref()), (RunState::Review, Some("sigo aquí")), "{done:?}");
        assert_eq!(spawns(&events, &run.id), 1, "con el mismo proceso");
        pool.shutdown();
    });
}

/// Detener con mensajes en la fila, con el motor de verdad: siguiendo (`resume`) los lee juntos y con su imagen; sin seguir,
/// vuelven a ti y no se cuelan con lo próximo que le escribas. El primer paso de `model` dura más que la prueba.
/// `cargo test --lib -- --ignored detener_con_fila --nocapture`.
async fn stop_with_queue(model: &str, env: &[(&str, String)]) {
    use crate::attachments::{self, Attachment, NOTE_SEEN};
    let tmp = TempDir(std::env::temp_dir().join(format!("pilas-confila-{}", new_id("d"))));
    let repo = tmp.0.join("repo");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    let script: Script = Arc::new(|body: &Value| match body["messages"].as_array().and_then(|m| m.iter().rfind(|m| m["role"] == "user")) {
        Some(last) if text_of(last).contains("Empieza") => Reply::Hang,
        _ => Reply::Text("listo".into()),
    });
    let fake = fake_server_with(Duration::from_millis(30), script);
    let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
    let sees = std::fs::read_to_string(agent.join("models.json")).unwrap().replace(r#""id":"m1""#, r#""id":"m1","input":["text","image"]"#);
    std::fs::write(agent.join("models.json"), sees).unwrap();
    let (db, events, pool) = test_pool_env(&tmp, agent, 1, env);
    for resume in [true, false] {
        let task = db.task_create(&NewTask { title: "Con fila".into(), ..Default::default() }).unwrap();
        let new_run = NewRun { task_id: task.id.clone(), model: Some(model.into()), cwd: Some(repo.to_string_lossy().into_owned()), ..Default::default() };
        let id = pool.start(new_run, "Empieza", false).unwrap().id;
        wait_run(&db, &id, "que trabaje", |r| r.state == RunState::Working && r.activity.is_some(), 30).await;
        let png = Attachment { name: "captura.png".into(), data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==".into() };
        let look = attachments::prepare(&pool.attachments_dir(), &task.id, "mira", Some(&[png])).unwrap();
        let queued = ["y esto".to_string(), look.text.clone()];
        pool.prompt(&id, "y esto", PromptMode::FollowUp).await.unwrap();
        pool.prompt_with(&id, look, PromptMode::FollowUp).await.unwrap();

        pool.stop_with(&id, resume).await.unwrap();
        let next = if resume {
            (format!("{}\n{NOTE_SEEN}", queued.join("\n\n")), 1)
        } else {
            assert_eq!(db.run_get(&id).unwrap().unwrap().state, RunState::Stopped);
            pool.prompt(&id, "otra cosa", PromptMode::Prompt).await.unwrap();
            ("otra cosa".to_string(), 0)
        };
        let run = wait_run(&db, &id, "que termine", |r| matches!(r.state, RunState::Review | RunState::Failed), 60).await;
        assert_eq!(run.state, RunState::Review, "{run:?}");
        let view = crate::sessions::read_session(std::path::Path::new(run.session_file.as_deref().unwrap())).unwrap();
        let images = |m: &Value| m["content"].as_array().map_or(0, |c| c.iter().filter(|b| b["type"] == "image").count());
        let read: Vec<(String, usize)> = view.messages.iter().filter(|m| m["role"] == "user").map(|m| (text_of(m), images(m))).collect();
        assert_eq!(read, [("Empieza".to_string(), 0), next], "{model}, siguiendo: {resume}");
        let back: Vec<String> = events.lock().unwrap().iter().filter_map(|e| match e { AppEvent::Unread { run_id, texts, .. } if *run_id == id => Some(texts.clone()), _ => None }).flatten().collect();
        assert_eq!(back, if resume { vec![] } else { queued.to_vec() }, "{model}, siguiendo: {resume}");
    }
    pool.shutdown();
}

#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn detener_con_fila_en_pi() {
    tauri::async_runtime::block_on(stop_with_queue("falso-remoto/m1", &[]));
}

#[test]
#[ignore = "lanza Node con un Claude Code falso"]
fn detener_con_fila_en_claude_code() {
    let fake = crate::pi::engine_dir().join("scripts").join("fixtures").join("fake-claude-stream.mjs");
    let plan = json!([{"tool": "Bash", "command": "npm test", "ms": 30_000, "once": true}]);
    let env = [("PILAS_CLAUDE_BIN", fake.to_string_lossy().into_owned()), ("FAKE_CLAUDE_PLAN", plan.to_string())];
    tauri::async_runtime::block_on(stop_with_queue("claude-code/sonnet", &env));
}

#[test]
#[ignore = "lanza Node con un Codex falso"]
fn detener_con_fila_en_codex() {
    let fake = crate::pi::engine_dir().join("scripts").join("fixtures").join("fake-codex.mjs");
    let plan = json!([{"tool": "sleep", "ms": 30_000, "once": true}]);
    let env = [("PILAS_CODEX_BIN", fake.to_string_lossy().into_owned()), ("FAKE_CODEX_PLAN", plan.to_string())];
    tauri::async_runtime::block_on(stop_with_queue("codex-cli/predeterminado", &env));
}

/// «Subagente de Pilas» por el pool: Claude Code (falso) llama `mcp__pilas__subagente` con un modelo de
/// Pi (el servidor falso); Rust le pasó al trabajador cómo lanzar Pi y los modelos (pi.rs › subagent_env),
/// el Pi del subagente pide su turno al repartidor, contesta, Claude recibe el texto y lo que costó el
/// subagente se suma a la ejecución (`totalCostUsd` → extra_cost) sin contar doble.
/// `cargo test --lib -- --ignored claude_code_subagente_de_pilas --nocapture`.
#[test]
#[ignore = "lanza Node con un Claude Code falso y Pi real"]
fn claude_code_subagente_de_pilas() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-ccsub-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let script: Script = Arc::new(|_: &Value| Reply::Text("hola desde el subagente".into()));
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        // El modelo a la vista en Pilas (enabledModels): es el que se le ofrece a Claude.
        let mut settings: Value = serde_json::from_str(&std::fs::read_to_string(agent.join("settings.json")).unwrap()).unwrap();
        settings["enabledModels"] = json!(["falso-remoto/m1", "claude-code/sonnet"]);
        std::fs::write(agent.join("settings.json"), settings.to_string()).unwrap();
        let plan = json!([{"tool": "mcp__pilas__subagente", "input": {"description": "Saludar", "task": "Di hola", "model": "falso-remoto/m1"}}]);
        let fake_claude = crate::pi::engine_dir().join("scripts").join("fixtures").join("fake-claude-stream.mjs");
        let mcp_log = tmp.0.join("mcp.log");
        let (db, _events, pool) = test_pool_env(
            &tmp,
            agent,
            4,
            &[
                ("PILAS_PERMISSIONS", "seguro".to_string()),
                ("PILAS_CLAUDE_BIN", fake_claude.to_string_lossy().into_owned()),
                ("FAKE_CLAUDE_PLAN", plan.to_string()),
                ("FAKE_CLAUDE_MCP_LOG", mcp_log.to_string_lossy().into_owned()),
            ],
        );
        let task = db.task_create(&NewTask { title: "Claude con subagente".into(), ..Default::default() }).unwrap();
        let cwd = Some(repo.to_string_lossy().into_owned());
        let new_run = NewRun { task_id: task.id, model: Some("claude-code/sonnet".into()), cwd, ..Default::default() };
        let run = pool.start(new_run, "Pídele a otro modelo que salude", false).unwrap();
        let run = wait_run(&db, &run.id, "revisión", |r| matches!(r.state, RunState::Review | RunState::Failed) && r.extra_cost > 0.0, 90).await;
        assert_eq!(run.state, RunState::Review, "{run:?}");
        // Claude recibió la herramienta con el modelo de la vista (no el de Claude Code).
        let listed = std::fs::read_to_string(&mcp_log).unwrap();
        assert!(listed.contains("falso-remoto/m1") && !listed.contains("claude-code/sonnet"), "{listed}");
        // El subagente le habló al modelo y su costo se sumó aparte del de Claude Code (0.01).
        assert!(fake.model.total() >= 1, "el subagente no llamó al modelo");
        assert!((run.extra_cost - fake_reply_cost()).abs() < 1e-9, "extra {} vs {}", run.extra_cost, fake_reply_cost());
        assert!((run.own_cost() - (0.01 + fake_reply_cost())).abs() < 1e-9, "costo {}", run.own_cost());
        // La conversación guarda la llamada (Agent) con el texto del subagente y su tarjeta.
        let view = crate::sessions::read_session(std::path::Path::new(run.session_file.as_deref().unwrap())).unwrap();
        let text = serde_json::to_string(&view.messages).unwrap();
        assert!(text.contains("hola desde el subagente") && text.contains("\"agentId\":\"pilas-"), "{text}");
        pool.shutdown();
    });
}

/// Claude Code con trabajo de fondo (Claude Code falso): el turno se asienta aunque el comando de fondo
/// siga (la ejecución dice «1 proceso en segundo plano» y el reaper no apaga su proceso); cuando termina,
/// Claude abre un turno solo y la ejecución vuelve a «trabajando» y otra vez a revisión, con su tarea;
/// sin nada vivo, el reaper sí la apaga. Cerrar una tarea con algo de fondo vivo deja un aviso.
/// `cargo test --lib -- --ignored claude_code_trabajo_de_fondo --nocapture`.
#[test]
#[ignore = "lanza Node con un Claude Code falso"]
fn claude_code_trabajo_de_fondo() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-ccbg-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let script: Script = Arc::new(|_: &Value| Reply::Text("no deberías verme".into()));
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let fake_claude = crate::pi::engine_dir().join("scripts").join("fixtures").join("fake-claude-stream.mjs");
        let plan = json!([{"tool": "Bash", "command": "git log", "background": true, "description": "historial", "ms": 4000}]);
        let (db, events, pool) = test_pool_cfg(
            &tmp,
            agent,
            4,
            &[
                ("PILAS_PERMISSIONS", "seguro".to_string()),
                ("PILAS_CLAUDE_BIN", fake_claude.to_string_lossy().into_owned()),
                ("FAKE_CLAUDE_PLAN", plan.to_string()),
                ("FAKE_CLAUDE_TMP", tmp.0.to_string_lossy().into_owned()),
            ],
            |cfg| {
                cfg.idle_timeout = Duration::from_millis(600);
                cfg.reap_every = Duration::from_millis(100);
            },
        );
        let task = db.task_create(&NewTask { title: "De fondo".into(), ..Default::default() }).unwrap();
        let cwd = Some(repo.to_string_lossy().into_owned());
        let new_run = NewRun { task_id: task.id.clone(), model: Some("claude-code/sonnet".into()), cwd: cwd.clone(), ..Default::default() };
        let run = pool.start(new_run, "Corre algo de fondo", false).unwrap();
        let run = wait_run(&db, &run.id, "revisión con algo de fondo", |r| r.state == RunState::Review && r.activity.is_some(), 60).await;
        assert_eq!(run.activity.as_deref(), Some(crate::runs::BACKGROUND_ONE), "{run:?}");
        lap("el turno se asentó y dice «1 proceso en segundo plano»");
        // Más del tiempo de inactividad con el comando vivo: el proceso sigue.
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(pool.pid_of(&run.id).is_some(), "el reaper no apaga una ejecución con trabajo de fondo vivo");
        lap("el reaper no la apagó");
        // Termina el comando: Claude abre un turno solo → trabajando → revisión, sin «segundo plano».
        let back = wait_run(&db, &run.id, "revisión tras el turno autónomo", |r| r.state == RunState::Review && r.activity.is_none() && r.cost > 0.015, 60).await;
        let states: Vec<RunState> = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                AppEvent::RunChanged { run } if run.id == back.id => Some(run.state),
                _ => None,
            })
            .collect();
        let first_review = states.iter().position(|s| *s == RunState::Review).unwrap();
        assert!(states[first_review..].contains(&RunState::Working), "volvió a trabajando por su cuenta: {states:?}");
        let task_states: Vec<TaskStatus> = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                AppEvent::TaskChanged { task: t } if t.id == task.id => Some(t.status),
                _ => None,
            })
            .collect();
        let tr = task_states.iter().position(|s| *s == TaskStatus::Review).unwrap();
        assert!(task_states[tr..].contains(&TaskStatus::Doing) && task_states.last() == Some(&TaskStatus::Review), "{task_states:?}");
        let reviews = db.inbox_list(true, None).unwrap().into_iter().filter(|i| i.run_id.as_deref() == Some(back.id.as_str()) && i.kind == "review").count();
        assert_eq!(reviews, 0, "un turno terminado es una entrega: no deja aviso de revisión");
        lap("retomó solo: trabajando → revisión, su tarea haciendo → revisión");
        // Sin nada vivo, el reaper sí la apaga.
        let t1 = Instant::now();
        while pool.pid_of(&back.id).is_some() {
            assert!(t1.elapsed() < Duration::from_secs(10), "el reaper no la apagó sin trabajo de fondo");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        lap("sin trabajo de fondo, el reaper la apagó");
        // Cerrar una tarea con un comando de fondo vivo: aviso en Inicio.
        let task2 = db.task_create(&NewTask { title: "Servidor".into(), ..Default::default() }).unwrap();
        let new_run = NewRun { task_id: task2.id.clone(), model: Some("claude-code/sonnet".into()), cwd, ..Default::default() };
        let run2 = pool.start(new_run, "Arranca el servidor", false).unwrap();
        let run2 = wait_run(&db, &run2.id, "revisión 2", |r| r.state == RunState::Review && r.activity.is_some(), 60).await;
        pool.close(&run2.id, false).unwrap();
        let t2 = Instant::now();
        loop {
            let notes: Vec<String> = db.inbox_list(true, None).unwrap().into_iter().filter(|i| i.run_id.as_deref() == Some(run2.id.as_str()) && i.kind == "info").map(|i| i.body).collect();
            if !notes.is_empty() {
                assert_eq!(notes, vec!["Se detuvo 1 proceso en segundo plano al apagar el proceso de esta tarea.".to_string()]);
                break;
            }
            assert!(t2.elapsed() < Duration::from_secs(10), "sin aviso al cerrar con trabajo de fondo vivo");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        lap("cerrar con algo de fondo vivo: aviso «Se detuvo 1 proceso en segundo plano…»");
        pool.shutdown();
    });
}

/// Espera a que la foto de «En marcha» de una ejecución cumpla algo.
async fn wait_items(pool: &Arc<Pool>, run_id: &str, what: &str, ok: impl Fn(&[crate::runs::BackgroundItem]) -> bool, secs: u64) -> Vec<crate::runs::BackgroundItem> {
    let t0 = Instant::now();
    loop {
        let items = pool.background_all().remove(run_id).unwrap_or_default();
        if ok(&items) {
            return items;
        }
        assert!(t0.elapsed() < Duration::from_secs(secs), "no pasó: {what}; {items:?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// «En marcha» con Claude Code **trabado** (no contesta `stop_task`): el comando enseña lo que va
/// escribiendo, «Detener» dice la verdad (no pudo), «Forzar» cierra solo el proceso de esa tarea —la otra
/// sigue—, lo vivo queda «detenido» en la conversación y el siguiente mensaje la retoma.
/// `cargo test --lib -- --ignored en_marcha_claude_trabado --nocapture`.
#[test]
#[ignore = "lanza Node con un Claude Code falso"]
fn en_marcha_claude_trabado() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-marcha-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let script: Script = Arc::new(|_: &Value| Reply::Text("no deberías verme".into()));
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let fake_claude = crate::pi::engine_dir().join("scripts").join("fixtures").join("fake-claude-stream.mjs");
        let plan = json!([
            {"tool": "Agent", "background": true, "description": "Contrastar la sección", "ms": 600_000},
            {"tool": "Bash", "command": "git log", "background": true, "description": "Vigilar el CI", "ms": 600_000, "output": "arranca", "grow": ["7 de 9 en verde"]},
        ]);
        let (db, events, pool) = test_pool_cfg(
            &tmp,
            agent,
            4,
            &[
                ("PILAS_PERMISSIONS", "seguro".to_string()),
                ("PILAS_CLAUDE_BIN", fake_claude.to_string_lossy().into_owned()),
                ("FAKE_CLAUDE_PLAN", plan.to_string()),
                ("FAKE_CLAUDE_TMP", tmp.0.to_string_lossy().into_owned()),
                ("FAKE_CLAUDE_HANG_STOP", "1".to_string()),
            ],
            |cfg| {
                cfg.reap_every = Duration::from_millis(200);
                cfg.stop_grace = Duration::from_millis(1500);
                cfg.quiet_notice = Duration::from_secs(4);
            },
        );
        let cwd = Some(repo.to_string_lossy().into_owned());
        let mut ids = vec![];
        for title in ["Trabada", "La otra"] {
            let task = db.task_create(&NewTask { title: title.into(), ..Default::default() }).unwrap();
            let run = pool.start(NewRun { task_id: task.id, model: Some("claude-code/sonnet".into()), cwd: cwd.clone(), ..Default::default() }, "Lanza lo de fondo", false).unwrap();
            ids.push(run.id);
        }
        let (stuck, other) = (ids[0].clone(), ids[1].clone());
        for id in &ids {
            wait_run(&db, id, "revisión con algo de fondo", |r| r.state == RunState::Review && r.activity.is_some(), 60).await;
        }
        // Se ven los dos, con lo que escribe el comando MIENTRAS corre.
        let items = wait_items(&pool, &stuck, "la salida en vivo del comando", |i| i.iter().any(|x| x.is_command() && x.tail.as_deref().is_some_and(|t| t.contains("7 de 9"))), 20).await;
        assert_eq!(items.len(), 2, "{items:?}");
        let sub = items.iter().find(|x| !x.is_command()).unwrap().clone();
        assert_eq!(sub.description.as_deref(), Some("Contrastar la sección"));
        assert!(items.iter().all(|x| x.last_at.is_some()), "{items:?}");
        // Callado: un aviso por el subagente; ninguno por el comando (un servidor calla y está bien).
        let t0 = Instant::now();
        let quiet = loop {
            let q: Vec<_> = db.inbox_list(true, None).unwrap().into_iter().filter(|i| i.run_id.as_deref() == Some(stuck.as_str()) && i.kind == "info").collect();
            if !q.is_empty() {
                break q;
            }
            assert!(t0.elapsed() < Duration::from_secs(20), "nadie avisó del subagente callado");
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        assert!(quiet.len() == 1 && quiet[0].body.contains("Contrastar la sección") && crate::inbox::notifies(&quiet[0]), "{quiet:?}");
        // «Detener» no miente: Claude no contestó.
        assert!(!pool.background_stop(&stuck, &sub.id).await.unwrap(), "dijo que se detuvo y sigue vivo");
        assert_eq!(wait_items(&pool, &stuck, "sigue vivo", |i| i.len() == 2, 2).await.len(), 2);
        // «Forzar»: solo su proceso.
        let pid_other = pool.pid_of(&other).unwrap();
        let run = pool.force(&stuck).await.unwrap();
        assert!(pool.pid_of(&stuck).is_none() && !pool.background_all().contains_key(&stuck));
        assert_eq!((run.state, run.activity.as_deref()), (RunState::Review, None), "ya había entregado: sigue en revisión");
        assert_eq!(pool.pid_of(&other), Some(pid_other), "la otra tarea no se toca");
        assert_eq!(pool.background_all().get(&other).map(Vec::len), Some(2));
        let open: Vec<String> = db.inbox_list(true, None).unwrap().into_iter().filter(|i| i.run_id.as_deref() == Some(stuck.as_str())).map(|i| i.body).collect();
        assert!(open.is_empty(), "lo forzaste tú: sin avisos pendientes {open:?}");
        assert!(matches!(events.lock().unwrap().iter().rev().find(|e| matches!(e, AppEvent::BackgroundChanged { run_id, .. } if *run_id == stuck)), Some(AppEvent::BackgroundChanged { items, .. }) if items.is_empty()));
        // En la conversación quedó como detenido, no como «listo».
        let file = run.session_file.clone().unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        let records: Vec<Value> = text.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|v| v["customType"] == "subagents:record").collect();
        assert!(records.len() == 2 && records.iter().all(|r| r["data"]["status"] == "stopped"), "{records:?}");
        // Y se le puede seguir escribiendo.
        pool.prompt(&stuck, "sigue", crate::pool::PromptMode::Prompt).await.unwrap();
        wait_run(&db, &stuck, "retomó", |r| r.state == RunState::Review && r.activity.is_some(), 60).await;
        assert!(pool.pid_of(&stuck).is_some());
        pool.shutdown();
    });
}

/// Lo mismo con GLM (Pi real, modelo falso que se cuelga): un subagente de fondo cuyo modelo no contesta
/// se ve, avisa y se detiene de verdad; detener la tarea también detiene los suyos (abortar en Pi no los
/// toca) y «Forzar» deja lo vivo anotado como detenido.
/// `cargo test --lib -- --ignored en_marcha_pi_trabado --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn en_marcha_pi_trabado() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-marchapi-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let script: Script = Arc::new(|body: &Value| {
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            if msgs.iter().any(|m| text_of(m).contains("SUBAGENTE")) && !msgs.iter().any(|m| text_of(m).contains("Lanza dos")) {
                return Reply::Hang;
            }
            let launched = msgs.iter().filter(|m| m["role"] == "tool").count();
            match launched {
                0 | 1 => Reply::Tool("Agent".into(), json!({"prompt": format!("SUBAGENTE {launched}"), "description": format!("Trabado {launched}"), "subagent_type": "general-purpose", "run_in_background": true})),
                _ if msgs.iter().any(|m| text_of(m).contains("y espera")) => Reply::Hang,
                _ => Reply::Text("lanzados".into()),
            }
        });
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, _events, pool) = test_pool_cfg(&tmp, agent, 4, &[("PILAS_PERMISSIONS", "seguro".to_string())], |cfg| {
            cfg.reap_every = Duration::from_millis(200);
            cfg.quiet_notice = Duration::from_secs(4);
        });
        let cwd = Some(repo.to_string_lossy().into_owned());
        let start = |title: &str, message: &str| {
            let task = db.task_create(&NewTask { title: title.into(), ..Default::default() }).unwrap();
            pool.start(NewRun { task_id: task.id, cwd: cwd.clone(), ..Default::default() }, message, false).unwrap().id
        };
        let id = start("GLM trabado", "Lanza dos");
        let items = wait_items(&pool, &id, "los dos subagentes corriendo", |i| i.iter().filter(|x| x.status == "running").count() == 2, 60).await;
        assert!(items.iter().all(|x| x.last_at.is_some() && x.description.as_deref().is_some_and(|d| d.starts_with("Trabado"))), "{items:?}");
        let t0 = Instant::now();
        while !db.inbox_list(true, None).unwrap().iter().any(|i| i.run_id.as_deref() == Some(id.as_str()) && crate::inbox::is_quiet(i)) {
            assert!(t0.elapsed() < Duration::from_secs(20), "nadie avisó del subagente callado (la foto de cada segundo no es señal de vida)");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        // Detener uno: de verdad deja de correr, y el otro sigue.
        assert!(pool.background_stop(&id, &items[0].id).await.unwrap(), "no se detuvo");
        let left = wait_items(&pool, &id, "queda uno", |i| i.len() == 1, 5).await;
        assert_eq!(left[0].id, items[1].id);
        assert!(pool.background_stop(&id, &items[0].id).await.unwrap(), "uno que ya no corre cuenta como detenido");
        assert!(pool.background_stop(&id, "x /otro").await.is_err(), "un id con espacios no llega al motor");
        // «Forzar» con el otro vivo.
        let run = pool.force(&id).await.unwrap();
        assert!(!run.state.is_active() && pool.pid_of(&id).is_none());
        let text = std::fs::read_to_string(run.session_file.as_deref().unwrap()).unwrap();
        let stopped = text.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|v| v["customType"] == "subagents:record" && v["data"]["id"] == items[1].id.as_str() && v["data"]["status"] == "stopped").count();
        assert_eq!(stopped, 1, "quedó anotado como detenido:\n{text}");
        assert!(!db.inbox_list(true, None).unwrap().iter().any(|i| i.run_id.as_deref() == Some(id.as_str())), "sin avisos pendientes");
        // Detener la tarea a medio turno (el agente principal también se quedó esperando al modelo).
        let id = start("GLM con el principal colgado", "Lanza dos y espera");
        wait_items(&pool, &id, "los dos subagentes corriendo", |i| i.iter().filter(|x| x.status == "running").count() == 2, 60).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert!(db.run_get(&id).unwrap().unwrap().state.is_active(), "el turno sigue abierto");
        pool.stop(&id).await.unwrap();
        wait_items(&pool, &id, "detener la tarea detiene a sus subagentes", |i| i.is_empty(), 10).await;
        assert!(pool.pid_of(&id).is_some(), "sin forzar, el proceso sigue para lo que le escribas");
        pool.shutdown();
    });
}

/// Pi abre un turno por su cuenta (una extensión con `pi.sendMessage(…, {triggerTurn: true})` ya en
/// revisión, como pi-subagents al terminar uno de fondo): la ejecución vuelve a «trabajando» y otra vez
/// a revisión (antes se quedaba en revisión mientras Pi trabajaba, sin que se viera).
/// `cargo test --lib -- --ignored pi_retoma_por_extension --nocapture` (modelo falso, sin costo).
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn pi_retoma_por_extension() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-piself-{}", new_id("d"))));
        std::fs::create_dir_all(&tmp.0).unwrap();
        let ext = tmp.0.join("retoma.js");
        std::fs::write(
            &ext,
            r#"export default function (pi) {
  let done = false;
  pi.on("agent_settled", async () => {
    if (done) return;
    done = true;
    setTimeout(() => pi.sendMessage({ customType: "prueba-pilas", content: "sigue", display: true }, { triggerTurn: true }), 1500);
  });
}
"#,
        )
        .unwrap();
        let fake = fake_server(Duration::from_millis(30), None);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[ext]);
        let (db, events, pool) = test_pool(&tmp, agent, 2);
        let task = db.task_create(&NewTask { title: "Pi retoma".into(), ..Default::default() }).unwrap();
        let run = pool.start(NewRun { task_id: task.id.clone(), ..Default::default() }, "hola", false).unwrap();
        let run = wait_run(&db, &run.id, "revisión 2 (tras el turno de la extensión)", |r| r.state == RunState::Review && fake.model.total() >= 2, 90).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let states: Vec<RunState> = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                AppEvent::RunChanged { run: r } if r.id == run.id => Some(r.state),
                _ => None,
            })
            .collect();
        let first_review = states.iter().position(|s| *s == RunState::Review).expect("llegó a revisión");
        assert!(states[first_review..].contains(&RunState::Working), "el turno que abrió la extensión se ve como trabajando: {states:?}");
        assert_eq!(db.run_get(&run.id).unwrap().unwrap().state, RunState::Review);
        pool.shutdown();
    });
}

/// Codex CLI como QUIEN HACE la tarea (docs/PLAN-MACOS.md C5 b): el valor `codex-cli/<modelo>` lanza
/// engine/workers/codex-rpc.ts en vez de Pi. Con un Codex falso (fixtures/fake-codex.mjs): el turno
/// termina en revisión, el parche entra al diario con el turno del archivo, la conversación se lee como
/// una de Pi y seguir escribiéndole retoma el hilo (`codex exec resume`).
/// `cargo test --lib -- --ignored codex_hace_la_tarea --nocapture`.
#[test]
#[ignore = "lanza Node con un Codex falso"]
fn codex_hace_la_tarea() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-cxw-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let file = repo.join("plan.md");
        std::fs::write(&file, "- uno\n").unwrap();
        let script: Script = Arc::new(|_: &Value| Reply::Text("no deberías verme".into()));
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let patch = format!("*** Begin Patch\n*** Update File: {}\n@@\n-- uno\n+- UNO\n*** End Patch", file.to_string_lossy());
        let plan = json!([{"tool": "apply_patch", "patch": patch}, {"tool": "Bash", "command": "git status"}]);
        let fake_codex = crate::pi::engine_dir().join("scripts").join("fixtures").join("fake-codex.mjs");
        let args_log = tmp.0.join("codex-args.jsonl");
        let (db, _events, pool) = test_pool_env(
            &tmp,
            agent,
            4,
            &[
                ("PILAS_PERMISSIONS", "seguro".to_string()),
                ("PILAS_CODEX_BIN", fake_codex.to_string_lossy().into_owned()),
                ("FAKE_CODEX_PLAN", plan.to_string()),
                ("FAKE_CODEX_ARGS_LOG", args_log.to_string_lossy().into_owned()),
            ],
        );
        let task = db.task_create(&NewTask { title: "La hace Codex".into(), ..Default::default() }).unwrap();
        let cwd = Some(repo.to_string_lossy().into_owned());
        let new_run = NewRun { task_id: task.id, model: Some("codex-cli/predeterminado".into()), cwd, ..Default::default() };
        let run = pool.start(new_run, "Cambia uno por UNO", false).unwrap();
        let run = wait_run(&db, &run.id, "revisión", |r| matches!(r.state, RunState::Review | RunState::Failed), 90).await;
        assert_eq!(run.state, RunState::Review, "{run:?}");
        assert_eq!(run.model.as_deref(), Some("codex-cli/predeterminado"));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "- UNO\n");
        assert!(run.summary.as_deref().unwrap_or("").starts_with("listo"), "{:?}", run.summary);
        let rows: Vec<String> = {
            let conn = db.conn_for_tests();
            let mut st = conn.prepare("SELECT tool FROM changes WHERE run_id = ?1").unwrap();
            st.query_map([&run.id], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
        };
        assert_eq!(rows, vec!["codex".to_string()]);
        // Por el pico de cualquier `file:`: en macOS la clave del motor es la ruta real (/private/var/…) y la
        // de `path_key` la del temporal (/var/…); comparar una clave exacta falla también en la de Claude Code.
        assert_eq!(pool.turn_peak_max("file:"), 1, "tomó el turno del archivo");
        let view = crate::sessions::read_session(std::path::Path::new(run.session_file.as_deref().unwrap())).unwrap();
        assert_eq!(view.model.as_deref(), Some("codex-cli/predeterminado"));
        let roles: Vec<&str> = view.messages.iter().filter_map(|m| m["role"].as_str()).collect();
        assert_eq!(roles.first(), Some(&"user"));
        assert!(roles.contains(&"toolResult") && roles.last() == Some(&"assistant"), "{roles:?}");
        let first: Vec<String> = serde_json::from_str(std::fs::read_to_string(&args_log).unwrap().lines().next().unwrap()).unwrap();
        assert!(first.iter().any(|a| a == "sandbox_mode=\"workspace-write\"") && !first.iter().any(|a| a.contains("danger-full-access")), "{first:?}");
        lap("Codex hizo la tarea: diario, turno del archivo y conversación con formato de Pi");
        // Seguir la conversación con el proceso apagado: retoma el mismo hilo de Codex.
        pool.retire_for_tests(&run.id);
        tokio::time::sleep(Duration::from_millis(500)).await;
        pool.prompt(&run.id, "Otra vez", PromptMode::Prompt).await.unwrap();
        let _ = wait_run(&db, &run.id, "revisión 2", |r| matches!(r.state, RunState::Review | RunState::Failed) && std::fs::read_to_string(&args_log).map(|t| t.lines().count() >= 2).unwrap_or(false), 90).await;
        let second: Vec<String> = serde_json::from_str(std::fs::read_to_string(&args_log).unwrap().lines().nth(1).unwrap()).unwrap();
        assert_eq!(second.get(1).map(String::as_str), Some("resume"), "{second:?}");
        lap("reanudada en otro proceso: `codex exec resume` con el mismo hilo");
        pool.shutdown();
    });
}

/// GET /health del servicio de embeddings (sin dependencias: HTTP a mano sobre TcpStream).
fn embed_health(url: &str, token: &str) -> Option<Value> {
    use std::io::{Read, Write};
    let addr = url.trim_start_matches("http://");
    let mut s = std::net::TcpStream::connect(addr).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(3))).ok()?;
    write!(s, "GET /health HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n").ok()?;
    let mut text = String::new();
    s.read_to_string(&mut text).ok()?;
    let body = text.split_once("\r\n\r\n")?.1;
    serde_json::from_str(&body[body.find('{')?..=body.rfind('}')?]).ok()
}

/// Memoria (working set, MB) de cada pid, con PowerShell.
fn working_set_mb(pids: &[u32]) -> Vec<(u32, u64)> {
    let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let script = format!("Get-Process -Id {list} -ErrorAction SilentlyContinue | ForEach-Object {{ '' + $_.Id + '=' + [math]::Round($_.WorkingSet64/1MB) }}");
    let out = std::process::Command::new("powershell.exe").args(["-NoProfile", "-Command", &script]).output().unwrap();
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.trim().split_once('=').and_then(|(p, m)| Some((p.parse().ok()?, m.parse().ok()?))))
        .collect()
}

fn alive(pid: u32) -> bool {
    !working_set_mb(&[pid]).is_empty()
}

/// F2.3: un solo modelo de embeddings para todos los procesos. Tres tareas: la primera guarda una nota
/// (embedding de documento), las otras dos buscan en la memoria al empezar (embedding de consulta);
/// todo lo atiende el servicio y ningún proceso de Pi carga el modelo. Si el servicio se cae, vuelve
/// solo en el mismo puerto; al apagar el pool, se va. Modelo falso: sin costo.
/// `cargo test --lib -- --ignored embeddings_compartidos --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso y carga el modelo de embeddings"]
fn embeddings_compartidos() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-embed-{}", new_id("d"))));
        let script: Script = Arc::new(|body: &Value| {
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            let user = msgs.iter().filter(|m| m["role"] == "user").map(text_of).collect::<Vec<_>>().join("\n");
            let tools = msgs.iter().filter(|m| m["role"] == "tool").count();
            if user.contains("GUARDA") && tools == 0 {
                return Reply::Tool(
                    "memory_save".into(),
                    json!({"text": "El servicio de embeddings de Pilas es uno solo para todas las tareas.", "kind": "fact", "scope": "global"}),
                );
            }
            Reply::Text("ok".into())
        });
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, events, pool) = test_pool_env(&tmp, agent, 4, &[("PILAS_PERMISSIONS", "auto".to_string())]);
        let start = |title: &str, msg: &str| {
            let task = db.task_create(&NewTask { title: title.into(), ..Default::default() }).unwrap();
            pool.start(NewRun { task_id: task.id, model: Some("falso-remoto/m1".into()), ..Default::default() }, msg, false).unwrap()
        };
        let a = start("Guarda una nota", "GUARDA una nota sobre los embeddings");
        wait_run(&db, &a.id, "revisión", |r| matches!(r.state, RunState::Review | RunState::Failed), 90).await;
        let (b, c) = (start("Tarea B", "¿Cómo se comparten los embeddings? (B)"), start("Tarea C", "¿Cómo se comparten los embeddings? (C)"));
        for r in [&a, &b, &c] {
            let done = wait_run(&db, &r.id, "revisión", |r| matches!(r.state, RunState::Review | RunState::Failed), 90).await;
            assert_eq!(done.state, RunState::Review, "{done:?}");
        }
        let service = pool.embed_pid().expect("el servicio de embeddings está corriendo");
        let (url, token) = pool.embed_access();
        let health = embed_health(&url, &token).expect("el servicio responde");
        lap(&format!("3 tareas listas; servicio pid {service}: {health}"));
        assert_eq!(health["status"], "ready");
        assert!(health["served"].as_u64().unwrap_or(0) >= 3, "guardar (1) + buscar en B y C (2): {health}");
        assert!(embed_health(&url, "otro-token").is_some_and(|v| v["status"].is_null() && v["error"].is_string()), "sin el token no atiende");

        // Ningún proceso de Pi cargó el modelo: pesan lo de Pi sin embeddings (~350 MB, no ~700).
        let pi_pids: Vec<u32> = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                AppEvent::RunProcess { pid, alive: true, .. } => Some(*pid),
                _ => None,
            })
            .collect();
        let mem = working_set_mb(&pi_pids);
        let svc = working_set_mb(&[service]);
        lap(&format!("memoria: procesos de Pi {mem:?} MB · servicio {svc:?} MB"));
        assert_eq!(mem.len(), 3, "{mem:?}");
        assert!(mem.iter().all(|(_, mb)| *mb < 520), "un proceso de Pi cargó el modelo: {mem:?}");

        // Se cae: vuelve solo en el mismo puerto.
        std::process::Command::new("taskkill").args(["/F", "/PID", &service.to_string()]).output().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let again = loop {
            if let Some(h) = embed_health(&url, &token) {
                if h["pid"].as_u64() != Some(service as u64) {
                    break h;
                }
            }
            assert!(Instant::now() < deadline, "el servicio no volvió");
            tokio::time::sleep(Duration::from_millis(200)).await;
        };
        lap(&format!("se cayó y volvió en el mismo puerto: {again}"));
        let restarted = pool.embed_pid().unwrap();
        assert_ne!(restarted, service);

        pool.shutdown();
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert!(!alive(restarted), "al apagar el pool el servicio se va");
        lap("al apagar el pool, el servicio se fue");
    });
}

/// El cuidado de los skills arranca solo al abrir Pilas y se repite (tend.rs), sin que nadie lo pida: un skill que
/// lleva meses sin usarse acaba en una propuesta de retiro. Con algo trabajando espera. Sin modelo ni Pi, solo Node.
#[test]
fn el_cuidado_de_skills_corre_solo() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-cuidado-{}", new_id("d"))));
        let agent = tmp.0.join("agent");
        let skill = agent.join("skills").join("adornar-navidad");
        std::fs::create_dir_all(&skill).unwrap();
        let file = skill.join("SKILL.md");
        let text = "---\nname: adornar-navidad\ndescription: \"Úsalo cuando toque adornar la tienda. No para otras fechas.\"\nmetadata:\n  created: \"2020-01-01\"\n---\n\n# Adornar\n\n1. Saca las cajas.\n2. Pon las luces y revisa que prendan.\n";
        std::fs::write(&file, text).unwrap();
        let old = std::time::SystemTime::now() - Duration::from_secs(120 * 24 * 3600);
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(old).unwrap();
        let waiting = || crate::skills::open_drafts(&agent);
        let seen = |want: i64, secs: u64| {
            let waiting = &waiting;
            async move {
                let t0 = Instant::now();
                while waiting() != want && t0.elapsed() < Duration::from_secs(secs) {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                waiting()
            }
        };
        let (_db, _events, pool) = test_pool_cfg(&tmp, agent.clone(), 1, &[("PILAS_RETRO", "1".into())], |cfg| {
            cfg.shared_embeddings = false;
            cfg.retro_catch_up_after = Duration::from_secs(3600);
            cfg.tend_after = Duration::from_millis(1500);
            cfg.tend_every = Duration::from_millis(500);
        });
        assert_eq!(waiting(), 0, "al abrir no estorba");
        assert_eq!(seen(1, 60).await, 1, "la primera pasada llegó sola");
        assert!(file.is_file(), "propone retirarlo; no lo quita");
        // La pasada que lo escribió puede seguir ahí adentro: se reintenta.
        let t0 = Instant::now();
        while std::fs::remove_dir_all(agent.join("skill-drafts")).is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound) {
            assert!(t0.elapsed() < Duration::from_secs(10), "no se pudo borrar skill-drafts");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(seen(1, 60).await, 1, "y se repite");
        pool.shutdown();
    });
}

/// Tareas reales en una Pilas aparte, para ver después qué hace con ellas la app abierta (repaso, cuidado de la memoria
/// y de los skills). `PILAS_TAREAS`: un JSON `{home, folder, tasks: [{title, model, message, session?}]}`; `home` es una
/// carpeta como `PILAS_HOME`, con su copia de `agent/`; `session`, una conversación que se sigue. Deja las tareas
/// aceptadas y sus conversaciones ahí.
/// `PILAS_TAREAS=<archivo> cargo test --lib -- --ignored tareas_reales_en_una_copia --nocapture`.
#[test]
#[ignore = "gasta tokens: modelos reales"]
fn tareas_reales_en_una_copia() {
    let Ok(plan) = std::env::var("PILAS_TAREAS") else { return };
    let plan: Value = serde_json::from_str(&std::fs::read_to_string(plan).unwrap()).unwrap();
    let home = PathBuf::from(plan["home"].as_str().unwrap());
    let agent = home.join("agent");
    assert_ne!(Some(home.clone()), dirs::home_dir().map(|h| h.join(".pilas")), "nunca sobre la real");
    tauri::async_runtime::block_on(async {
        let db = Arc::new(Db::open(&home.join("pilas.db"), Paths { projects_dir: home.join("Pilas"), backups_dir: None }).unwrap());
        let mut cfg = PoolConfig::new(crate::pi::engine_dir(), agent);
        cfg.extra_env = vec![("PILAS_RETRO_CATCHUP".into(), "0".into()), ("PILAS_DESKTOP".into(), "0".into()), ("PILAS_PERMISSIONS".into(), "auto".into())];
        cfg.max_active = 3;
        let pool = Pool::new(db.clone(), cfg, Arc::new(|_| {}));
        let folder = plan["folder"].as_str().unwrap();
        let project = db.projects_list(true).unwrap().into_iter().find(|p| p.folder == folder).unwrap_or_else(|| db.project_create("Tienda de prueba", "", Some(folder)).unwrap());
        let runs: Vec<(String, String)> = plan["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                let title = t["title"].as_str().unwrap().to_string();
                let task = db.task_create(&NewTask { title: title.clone(), project_id: Some(project.id.clone()), ..Default::default() }).unwrap();
                let run = NewRun { task_id: task.id, model: t["model"].as_str().map(String::from), permission_mode: Some("auto".into()), session_file: t["session"].as_str().map(String::from), ..Default::default() };
                (title, pool.start(run, t["message"].as_str().unwrap(), false).unwrap().id)
            })
            .collect();
        for (title, id) in runs {
            let r = wait_run(&db, &id, &title, |r| matches!(r.state, RunState::Review | RunState::Failed | RunState::NeedsYou), 600).await;
            println!("{title} · {:?} · {:?} · {:?} · {}", r.state, r.model, r.error, r.session_file.unwrap_or_default());
            pool.close(&id, true).unwrap();
        }
        pool.shutdown();
        tokio::time::sleep(Duration::from_secs(2)).await;
    });
}

/// F2.4: al aceptar una tarea, Pilas hace la retrospectiva de su conversación (una a la vez, con el
/// ayudante y el modelo falso) y el episodio aparece en Proyecto › Historial con su tarea. La puesta al
/// día no la repite. Memoria en una carpeta temporal.
/// `cargo test --lib -- --ignored retro_al_terminar --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso y el servicio de embeddings"]
fn retro_al_terminar() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-retro-{}", new_id("d"))));
        let retros = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = retros.clone();
        let script: Script = Arc::new(move |body: &Value| {
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            if msgs.iter().any(|m| m["role"] == "system" && text_of(m).contains("módulo de retrospectiva")) {
                seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let prompt = msgs.iter().filter(|m| m["role"] == "user").map(text_of).collect::<String>();
                assert!(prompt.contains("README de prueba"), "la retrospectiva recibe la conversación: {prompt}");
                return Reply::Text(
                    json!({
                        "episode": "Se pidió revisar el README de prueba y proponer un título; se propuso «Pilas» y quedó aceptado.",
                        "lessons": [{"text": "En el repo de prueba el README se llama README.md y está en la raíz.", "scope": "project", "replaces": null, "evidence": "turno 1"}],
                        "feedback": [],
                        "skill_candidates": []
                    })
                    .to_string(),
                );
            }
            Reply::Text("Listo, revisé el README de prueba.".into())
        });
        let fake = fake_server_with(Duration::from_millis(20), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, events, pool) = test_pool_env(
            &tmp,
            agent.clone(),
            2,
            &[("PILAS_RETRO", "1".to_string()), ("PILAS_RETRO_MIN_TURNS", "2".to_string()), ("PILAS_PERMISSIONS", "auto".to_string())],
        );
        // En macOS la carpeta temporal es un enlace (/var → /private/var) y la memoria guarda la ruta real.
        let base = if cfg!(windows) { tmp.0.clone() } else { std::fs::canonicalize(&tmp.0).unwrap() };
        let folder = base.join("repo");
        std::fs::create_dir_all(folder.join(".git")).unwrap();
        let project = db.project_create("Repo", "", Some(&folder.to_string_lossy())).unwrap();
        let task = db.task_create(&NewTask { title: "Revisar el README".into(), project_id: Some(project.id.clone()), ..Default::default() }).unwrap();
        let run = pool.start(NewRun { task_id: task.id.clone(), model: Some("falso-remoto/m1".into()), ..Default::default() }, "Revisa el README de prueba", false).unwrap();
        let in_review = |r: &Run| matches!(r.state, RunState::Review | RunState::Failed);
        assert_eq!(wait_run(&db, &run.id, "revisión 1", in_review, 90).await.state, RunState::Review);
        pool.prompt(&run.id, "Ahora propón un título para el README de prueba", PromptMode::Prompt).await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(wait_run(&db, &run.id, "revisión 2", in_review, 90).await.state, RunState::Review);
        lap("dos turnos; acepto la tarea");
        pool.close(&run.id, true).unwrap();

        // Retrospectiva: en cola → corriendo → hecha.
        let deadline = Instant::now() + Duration::from_secs(120);
        let done = loop {
            let found = events.lock().unwrap().iter().find_map(|e| match e {
                AppEvent::RetroChanged { run_id, state, result, error, .. } if run_id == &run.id && (state == "done" || state == "error") => {
                    Some((state.clone(), result.clone(), error.clone()))
                }
                _ => None,
            });
            if let Some(f) = found {
                break f;
            }
            assert!(Instant::now() < deadline, "la retrospectiva no terminó");
            tokio::time::sleep(Duration::from_millis(250)).await;
        };
        lap(&format!("retrospectiva: {done:?}"));
        assert_eq!(done.0, "done", "{done:?}");
        let result = done.1.unwrap();
        assert_eq!(result["status"], "hecha", "{result}");
        assert_eq!(result["lessons"].as_array().map(Vec::len), Some(1), "{result}");
        let states: Vec<String> = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                AppEvent::RetroChanged { run_id, state, task_id, project_id, .. } if run_id == &run.id => {
                    assert_eq!(task_id.as_deref(), Some(task.id.as_str()));
                    assert_eq!(project_id.as_deref(), Some(project.id.as_str()));
                    Some(state.clone())
                }
                _ => None,
            })
            .collect();
        assert_eq!(states, vec!["queued", "running", "done"]);

        // Proyecto › Historial: el episodio con su tarea y la lección de esa retrospectiva.
        let conn = crate::knowledge::open_memory(&agent).unwrap().expect("la memoria existe");
        let sessions: std::collections::HashMap<String, (String, String)> = db
            .session_tasks(Some(&project.id))
            .unwrap()
            .into_iter()
            .map(|(f, id, title)| (f.replace('/', "\\").trim_end_matches('\\').to_lowercase(), (id, title)))
            .collect();
        let h = crate::knowledge::history(&conn, &folder.to_string_lossy(), &sessions, 10).unwrap();
        lap(&format!("historial: {:?}", h.iter().map(|e| (&e.task_title, &e.text)).collect::<Vec<_>>()));
        assert_eq!(h.len(), 1);
        assert_eq!(h[0].task_title.as_deref(), Some("Revisar el README"));
        assert!(h[0].text.contains("se propuso «Pilas»"));
        assert_eq!(h[0].retro.as_ref().and_then(|r| r["lessons"].as_array()).map(Vec::len), Some(1));

        // La puesta al día no la repite (ya está al día) y no vuelve a llamar al modelo.
        assert_eq!(pool.retro_catch_up(), 0);
        assert_eq!(retros.load(std::sync::atomic::Ordering::SeqCst), 1, "una sola llamada de retrospectiva al modelo");
        lap("la puesta al día la encontró al día");
        pool.shutdown();
    });
}

/// F2.8: el agente publica su plan con `task_plan` (extensión plan.ts) y Pilas lo guarda en la
/// ejecución mientras trabaja (Inicio y la Tarea lo muestran sin la ventana abierta). Modelo falso.
/// `cargo test --lib -- --ignored plan_en_la_ejecucion --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn plan_en_la_ejecucion() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-plan-{}", new_id("d"))));
        let seen = Arc::new(StdMutex::new(Vec::<String>::new()));
        let log = seen.clone();
        let steps = json!(["Leer el archivo", "Cambiar la línea", "Probar"]);
        let s2 = steps.clone();
        let script: Script = Arc::new(move |body: &Value| {
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            let results: Vec<String> = msgs.iter().filter(|m| m["role"] == "tool").map(text_of).collect();
            log.lock().unwrap().extend(results.last().cloned());
            match results.len() {
                0 => Reply::Tool("task_plan".into(), json!({"steps": s2, "done": 0})),
                1 => Reply::Tool("task_plan".into(), json!({"steps": s2, "done": 2})),
                _ => Reply::Text("Listo: hice los tres pasos.".into()),
            }
        });
        let fake = fake_server_with(Duration::from_millis(150), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, events, pool) = test_pool(&tmp, agent, 2);
        let task = db.task_create(&NewTask { title: "Con plan".into(), ..Default::default() }).unwrap();
        let run = pool.start(NewRun { task_id: task.id, model: Some("falso-remoto/m1".into()), ..Default::default() }, "Haz el trabajo en tres pasos", false).unwrap();
        let done = wait_run(&db, &run.id, "revisión", |r| matches!(r.state, RunState::Review | RunState::Failed), 90).await;
        assert_eq!(done.state, RunState::Review, "{done:?}");
        let plan: Value = serde_json::from_str(done.plan_json.as_deref().expect("la ejecución guardó el plan")).unwrap();
        assert_eq!(plan, json!({"steps": steps, "done": 2}));
        // Mientras trabajaba se vio el primer plan (paso 1 de 3) y luego el avance.
        let plans: Vec<Value> = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                AppEvent::RunChanged { run: r } if r.id == run.id => r.plan_json.as_deref().and_then(|p| serde_json::from_str(p).ok()),
                _ => None,
            })
            .collect();
        assert_eq!(plans.first().map(|p| p["done"].clone()), Some(json!(0)), "{plans:?}");
        assert!(plans.iter().any(|p| p["done"] == 2 && p["steps"] == steps));
        // Lo que recibe el modelo de vuelta es corto.
        assert_eq!(*seen.lock().unwrap(), vec!["ok: paso 1 de 3".to_string(), "ok: paso 3 de 3".to_string()]);
        pool.shutdown();
    });
}

/// Vigilante: el modelo deja de mandar algo mientras Pilas lo espera (proveedor colgado). La ejecución
/// falla sola con el motivo y aviso en Inicio, su lugar queda libre y se le puede volver a escribir.
/// `cargo test --lib -- --ignored vigilante_proveedor_colgado --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn vigilante_proveedor_colgado() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-vigilante-{}", new_id("d"))));
        let calls = Arc::new(AtomicUsize::new(0));
        let c = calls.clone();
        let script: Script = Arc::new(move |_: &Value| {
            if c.fetch_add(1, Ordering::SeqCst) == 0 {
                Reply::Hang
            } else {
                Reply::Text("Aquí sigo.".into())
            }
        });
        let fake = fake_server_with(Duration::from_millis(50), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, events, pool) = test_pool_cfg(&tmp, agent, 2, &[], |cfg| {
            cfg.stall_timeout = Duration::from_secs(3);
            cfg.reap_every = Duration::from_millis(500);
        });
        let task = db.task_create(&NewTask { title: "Proveedor colgado".into(), ..Default::default() }).unwrap();
        let run = pool.start(NewRun { task_id: task.id.clone(), model: Some("falso-remoto/m1".into()), ..Default::default() }, "hola", false).unwrap();
        let working = wait_run(&db, &run.id, "trabajando", |r| r.state == RunState::Working || !r.state.is_active(), 60).await;
        assert_eq!(working.state, RunState::Working, "{working:?}");
        let t0 = Instant::now();
        let failed = wait_run(&db, &run.id, "la falla del vigilante", |r| !r.state.is_active(), 30).await;
        assert_eq!(failed.state, RunState::Failed, "{failed:?}");
        assert!(t0.elapsed() >= Duration::from_secs(2), "falló antes del límite: {:?}", t0.elapsed());
        assert!(failed.error.as_deref().is_some_and(|e| e.contains("no respondió en 1 min")), "{failed:?}");
        let said = events.lock().unwrap().iter().find_map(|e| match e { AppEvent::RunChanged { run: r } if r.id == run.id && r.state == RunState::Failed => Some(r.error.clone()), _ => None });
        assert_eq!(said, Some(failed.error.clone()), "la ventana recibe el motivo con la falla");
        let inbox = db.inbox_list(true, None).unwrap();
        assert!(inbox.iter().any(|i| i.kind == "failure" && i.run_id.as_deref() == Some(run.id.as_str())), "{inbox:?}");
        assert_eq!(pool.live_count(), 1, "el proceso sigue (Pi abortó el turno)");
        // Escribirle de nuevo: el mismo proceso contesta.
        pool.prompt(&run.id, "¿Sigues ahí?", PromptMode::Prompt).await.unwrap();
        let again = wait_run(&db, &run.id, "respuesta tras la falla", |r| matches!(r.state, RunState::Review | RunState::Failed), 60).await;
        assert_eq!(again.state, RunState::Review, "{again:?}");
        assert_eq!(again.summary.as_deref(), Some("Aquí sigo."));
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        pool.shutdown();
    });
}

/// F2.9: un intento que continúa la conversación de otro cuenta solo lo suyo (Pi reporta la
/// conversación entera). Modelo falso con precio: cada respuesta cuesta `fake_reply_cost()`.
/// `cargo test --lib -- --ignored costo_de_un_intento_que_continua --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn costo_de_un_intento_que_continua() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-costo-{}", new_id("d"))));
        let fake = fake_server(Duration::from_millis(100), None);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, _events, pool) = test_pool(&tmp, agent, 2);
        let task = db.task_create(&NewTask { title: "Dos intentos".into(), ..Default::default() }).unwrap();
        let model = Some("falso-remoto/m1".to_string());
        let r1 = pool.start(NewRun { task_id: task.id.clone(), model: model.clone(), ..Default::default() }, "uno", false).unwrap();
        let r1 = wait_run(&db, &r1.id, "revisión 1", |r| matches!(r.state, RunState::Review | RunState::Failed), 60).await;
        assert_eq!(r1.state, RunState::Review, "{r1:?}");
        let c = fake_reply_cost();
        assert!((r1.cost - c).abs() < 1e-9 && r1.cost_base == 0.0, "una respuesta: {r1:?}");
        assert_eq!((r1.tokens_in, r1.tokens_out), (FAKE_IN, FAKE_OUT));
        pool.close(&r1.id, true).unwrap();
        // Segundo intento: sigue la misma conversación con dos mensajes más.
        let file = r1.session_file.clone().expect("conversación guardada");
        let r2 = pool.start(NewRun { task_id: task.id.clone(), model, session_file: Some(file), ..Default::default() }, "dos", false).unwrap();
        let r2 = wait_run(&db, &r2.id, "revisión 2", |r| matches!(r.state, RunState::Review | RunState::Failed), 60).await;
        assert_eq!(r2.state, RunState::Review, "{r2:?}");
        pool.prompt(&r2.id, "tres", PromptMode::Prompt).await.unwrap();
        let r2 = wait_run(&db, &r2.id, "revisión 2b", |r| r.state == RunState::Review && r.cost > 2.5 * c, 60).await;
        assert!((r2.cost - 3.0 * c).abs() < 1e-9, "Pi cuenta la conversación entera: {r2:?}");
        assert!((r2.cost_base - c).abs() < 1e-9, "la base es lo del primer intento: {r2:?}");
        assert!((r2.own_cost() - 2.0 * c).abs() < 1e-9);
        assert_eq!((r2.tokens_in_base, r2.tokens_out_base), (FAKE_IN, FAKE_OUT));
        // Por proyecto: 1 + 2 respuestas, sin contar dos veces la primera.
        let costs = db.costs_by_project(0, &|_| true).unwrap();
        let general = costs.iter().find(|p| p.project_id == task.project_id).unwrap();
        assert!((general.total - 3.0 * c).abs() < 1e-9 && general.runs == 2, "{general:?}");
        pool.shutdown();
    });
}

/// Criterio 1 de la Fase 2: 8 ejecuciones a la vez contra GLM-5.4 terminan sin un solo 1302 visible
/// (sin el repartidor, la 7.ª y la 8.ª fallaban: bench/pool/concurrencia.mjs).
/// `cargo test --lib -- --ignored ocho_a_la_vez_sin_1302 --nocapture` (~1 min, 8 prompts con glm-5.4).
#[test]
#[ignore = "usa Pi real: 8 ejecuciones a la vez con zai/glm-5.4"]
fn ocho_a_la_vez_sin_1302() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-ocho-{}", new_id("d"))));
        // Con el cupo puesto a mano; el automático prueba el límite a propósito (`cupo_que_se_ajusta_solo`).
        let (db, events, pool) = test_pool_cfg(&tmp, crate::pi::agent_dir().unwrap(), 8, &[], |c| c.limits = Limits::from_json(r#"{"zai/*": 5}"#));
        let model = Some("zai/glm-5.4".to_string());
        let runs: Vec<Run> = (1..=8)
            .map(|i| {
                let task = db.task_create(&NewTask { title: format!("Ocho {i}"), ..Default::default() }).unwrap();
                let msg = format!("Escribe los números del {i} al {} separados por comas, nada más.", i + 40);
                pool.start(NewRun { task_id: task.id, model: model.clone(), ..Default::default() }, &msg, false).unwrap()
            })
            .collect();
        let mut failed = Vec::new();
        for r in &runs {
            let done = wait_run(&db, &r.id, "terminar", |r| matches!(r.state, RunState::Review | RunState::Failed), 300).await;
            if done.state == RunState::Failed {
                failed.push(done.error.unwrap_or_default());
            }
        }
        let retries: Vec<String> = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                AppEvent::RunChanged { run } => run.activity.clone().filter(|a| a.starts_with("reintentando")),
                _ => None,
            })
            .collect();
        let waited = events.lock().unwrap().iter().filter(|e| matches!(e, AppEvent::RunChanged { run } if run.state == RunState::Waiting)).count();
        let total: f64 = runs.iter().map(|r| db.run_get(&r.id).unwrap().unwrap().cost).sum();
        lap(&format!(
            "8 a la vez con glm-5.4: {} fallidas, {} reintentos, {waited} esperas de turno, máximo {} peticiones a la vez · ${total:.4}",
            failed.len(),
            retries.len(),
            pool.turn_peak("model:zai/glm-5.4")
        ));
        assert!(failed.is_empty(), "fallaron: {failed:?}");
        assert!(retries.iter().all(|r| !r.contains("al tope")), "hubo 1302: {retries:?}");
        assert!(pool.turn_peak("model:zai/glm-5.4") <= 5);
        pool.shutdown();
    });
}


/// El cupo de z.ai se ajusta solo, de punta a punta con Pi real: un «z.ai» falso atiende 6 a la vez y rechaza
/// las demás con su 429/1302. Ocho tareas de varias llamadas: el cupo sube de 5, choca, baja con el rechazo que
/// el guardián le cuenta al soltar el turno, y todas terminan. Ninguna te muestra el error crudo.
/// `cargo test --lib -- --ignored cupo_que_se_ajusta_solo --nocapture` (sin costo).
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn cupo_que_se_ajusta_solo() {
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    const TOP: usize = 6;
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-cupo-{}", new_id("d"))));
        let (busy, served, refused) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (b, ok, no) = (busy.clone(), served.clone(), refused.clone());
        let script: Script = Arc::new(move |body: &Value| {
            if b.fetch_add(1, SeqCst) >= TOP {
                b.fetch_sub(1, SeqCst);
                no.fetch_add(1, SeqCst);
                return Reply::Status(429, r#"{"error":{"code":"1302","message":"High concurrency usage of this API"}}"#.into());
            }
            std::thread::sleep(Duration::from_millis(1500));
            b.fetch_sub(1, SeqCst);
            ok.fetch_add(1, SeqCst);
            let done = body["messages"].as_array().map_or(0, |m| m.iter().filter(|m| m["role"] == "tool").count());
            if done < 5 { Reply::Tool("ls".into(), json!({"path": "."})) } else { Reply::Text("listo".into()) }
        });
        let fake = fake_server_with(Duration::ZERO, script);
        let agent = fake_agent(&tmp, "zai", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, events, pool) = test_pool(&tmp, agent, 8);
        let runs: Vec<Run> = (1..=8)
            .map(|i| {
                let task = db.task_create(&NewTask { title: format!("Cupo {i}"), ..Default::default() }).unwrap();
                pool.start(NewRun { task_id: task.id, model: Some("zai/m1".into()), ..Default::default() }, "Revisa la carpeta", false).unwrap()
            })
            .collect();
        for r in &runs {
            let done = wait_run(&db, &r.id, "terminar", |r| matches!(r.state, RunState::Review | RunState::Failed), 240).await;
            assert_eq!(done.state, RunState::Review, "{done:?}");
        }
        let events = events.lock().unwrap();
        let caps: Vec<usize> = events
            .iter()
            .filter_map(|e| match e {
                AppEvent::PoolChanged { turns, .. } => turns.iter().find(|t| t.resource == "model:zai/m1").map(|t| t.cap),
                _ => None,
            })
            .fold(Vec::new(), |mut v, c| {
                if v.last() != Some(&c) {
                    v.push(c);
                }
                v
            });
        let texts: Vec<String> = events.iter().filter_map(|e| if let AppEvent::RunChanged { run } = e { run.activity.clone() } else { None }).filter(|a| a.starts_with("reintentando")).collect();
        println!("[{:>5.1}s] cupo {caps:?} · atendidas {} · rechazadas {} · {texts:?}", t0.elapsed().as_secs_f32(), served.load(SeqCst), refused.load(SeqCst));
        assert_eq!(served.load(SeqCst), 48, "8 tareas de 6 llamadas");
        assert_eq!(caps.first(), Some(&5));
        assert!(caps.iter().max().unwrap() > &TOP, "probó más de lo que cabe: {caps:?}");
        assert!(refused.load(SeqCst) >= 1);
        let hit = caps.iter().position(|c| *c > TOP).unwrap();
        assert!(caps[hit..].contains(&TOP), "tras el rechazo quedó en lo que z.ai acepta: {caps:?}");
        assert!(!texts.is_empty() && texts.iter().all(|t| t.contains("z.ai está al tope") && !t.contains("1302")), "{texts:?}");
        drop(events);
        pool.shutdown();
    });
}

/// Con z.ai de verdad: una tarea lanza 14 subagentes de GLM-5.4. Corren 10 y esperan 4, el cupo pasa de las 5
/// llamadas de inicio y todos terminan. Usa tu cuenta con una carpeta de Pi aparte (la llave, por enlace duro):
/// con la tuya, `ensure_guard_extension` dejaría tu `settings.json` apuntando a este repo.
/// `cargo test --lib -- --ignored catorce_subagentes_de_glm --nocapture` (~2 min, gasta un poco del plan).
#[test]
#[ignore = "usa Pi real y 14 subagentes con zai/glm-5.4"]
fn catorce_subagentes_de_glm() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-catorce-{}", new_id("d"))));
        let agent = tmp.0.join("agent");
        std::fs::create_dir_all(&agent).unwrap();
        std::fs::hard_link(crate::pi::agent_dir().unwrap().join("auth.json"), agent.join("auth.json")).unwrap();
        let (db, events, pool) = test_pool_env(&tmp, agent, 2, &[("PILAS_MEMORY", "0".into())]);
        let folder = PathBuf::from(db.project_get(GENERAL).unwrap().unwrap().folder);
        for i in 1..=4 {
            std::fs::write(folder.join(format!("n{i}.txt")), format!("Dato {i}: {}\n", i * 7)).unwrap();
        }
        let task = db.task_create(&NewTask { title: "Catorce".into(), ..Default::default() }).unwrap();
        let msg = "Lanza 14 subagentes con la herramienta Agent, todos en un solo mensaje, con run_in_background: true, subagent_type \"general-purpose\" y description \"s1\" a \"s14\". \
                   A cada uno dale exactamente esta tarea: «Lee n1.txt, n2.txt, n3.txt y n4.txt con read, UNO por mensaje (espera cada resultado antes de pedir el siguiente). Después escribe una lista del 1 al 120 en palabras.» \
                   No hagas nada más: cuando los hayas lanzado responde «lanzados», y no leas sus resultados.";
        let run = pool.start(NewRun { task_id: task.id, model: Some("zai/glm-5.4".into()), ..Default::default() }, msg, false).unwrap();
        let mut seen: std::collections::HashSet<String> = Default::default();
        let (mut running, mut queued, mut quiet_since) = (0, 0, None::<Instant>);
        loop {
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(t0.elapsed() < Duration::from_secs(480), "no terminó: {} vistos", seen.len());
            let last = events.lock().unwrap().iter().rev().find_map(|e| if let AppEvent::BackgroundChanged { items, .. } = e { Some(items.clone()) } else { None }).unwrap_or_default();
            seen.extend(last.iter().map(|i| i.id.clone()));
            running = running.max(last.iter().filter(|i| i.status == "running").count());
            queued = queued.max(last.iter().filter(|i| i.status == "queued").count());
            let idle = last.is_empty() && !matches!(db.run_get(&run.id).unwrap().unwrap().state, RunState::Queued | RunState::Starting | RunState::Working | RunState::Waiting);
            match (idle, quiet_since) {
                (true, None) => quiet_since = Some(Instant::now()),
                (true, Some(t)) if t.elapsed() > Duration::from_secs(5) => break,
                (false, _) => quiet_since = None,
                _ => {}
            }
        }
        let run = db.run_get(&run.id).unwrap().unwrap();
        let events = events.lock().unwrap();
        let mut caps: Vec<usize> = events.iter().filter_map(|e| if let AppEvent::PoolChanged { turns, .. } = e { turns.iter().find(|t| t.resource == "model:zai/glm-5.4").map(|t| t.cap) } else { None }).collect();
        caps.dedup();
        let session = std::fs::read_to_string(run.session_file.as_deref().unwrap()).unwrap();
        let ends: Vec<String> = session.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter(|v| v["customType"] == "subagents:record").map(|v| v["data"]["status"].as_str().unwrap_or("?").to_string()).collect();
        println!(
            "[{:>5.1}s] {} subagentes · a la vez {running} y {queued} en cola · llamadas a la vez: {} · cupo {caps:?} · terminaron {ends:?} · {:?} {:?}",
            t0.elapsed().as_secs_f32(), seen.len(), pool.turn_peak("model:zai/glm-5.4"), run.state, run.error
        );
        assert_eq!((seen.len(), running, queued), (14, 10, 4));
        assert!(pool.turn_peak("model:zai/glm-5.4") > 5);
        assert!(ends.len() == 14 && ends.iter().all(|s| s == "completed"), "{ends:?}");
        assert!(run.state != RunState::Failed, "{run:?}");
        drop(events);
        pool.shutdown();
    });
}

/// F3.3: una rutina en «solo mirar» que intenta escribir no escribe: el permiso queda pendiente en la
/// corrida y en su aviso (que llega a Windows). «Permitir y repetir» lo guarda en la rutina y esta vez
/// escribe; su aviso reemplaza al anterior. Con «aviso + archivo», el resultado queda en
/// `<proyecto>/Rutinas/<nombre>/`. `cargo test --lib -- --ignored rutina_sin_permiso_y_permitir --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn rutina_sin_permiso_y_permitir() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-rutina-{}", new_id("d"))));
        let folder = tmp.0.join("Viaje");
        std::fs::create_dir_all(&folder).unwrap();
        let target = folder.join("precios.md");
        let t2 = target.clone();
        let script: Script = Arc::new(move |body: &Value| {
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            let results: Vec<String> = msgs.iter().filter(|m| m["role"] == "tool").map(text_of).collect();
            match results.first() {
                None => Reply::Tool("write".into(), json!({"path": t2.to_string_lossy(), "content": "MEX-OAX: $1,840\n"})),
                Some(r) if r.contains("sin supervisión") => Reply::Text("No pude guardar precios.md: falta permiso.".into()),
                Some(_) => Reply::Text("Guardé los precios en precios.md.".into()),
            }
        });
        let fake = fake_server_with(Duration::from_millis(100), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, events, pool) = test_pool(&tmp, agent, 2);
        let p = db.project_create("Viaje", "", Some(folder.to_string_lossy().as_ref())).unwrap();
        let r = db
            .routine_save(
                &RoutineInput {
                    project_id: Some(p.id.clone()),
                    title: "Precios".into(),
                    prompt: "Guarda los precios en precios.md".into(),
                    schedule: "0 8 * * 1".into(),
                    schedule_text: "cada lunes a las 8".into(),
                    output: Some("file".into()),
                    model: Some("falso-remoto/m1".into()),
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        let sched = Scheduler::start(db.clone(), pool.clone());

        let run = sched.run_now(&r.id, Why::Manual).unwrap();
        assert!(run.unattended && run.permission_mode.as_deref() == Some("mirar"));
        let done = wait_run(&db, &run.id, "cerrada", |r| r.state == RunState::Closed, 90).await;
        assert_eq!(done.denied.iter().map(|d| d.key.as_str()).collect::<Vec<_>>(), vec!["escritura:proyecto"], "{done:?}");
        assert!(!target.exists(), "solo mirar: no escribió");
        let notices = db.routine_open_notices(&r.id).unwrap();
        assert_eq!(notices.len(), 1);
        assert!(crate::inbox::notifies(&notices[0]), "permiso pendiente: llega a Windows");
        let payload: Value = serde_json::from_str(notices[0].payload.as_deref().unwrap()).unwrap();
        assert_eq!((payload["outcome"].as_str(), payload["denied"][0]["key"].as_str()), (Some("denied"), Some("escritura:proyecto")));
        assert!(notices[0].body.starts_with("Sin permiso para modificar archivos del proyecto."), "{}", notices[0].body);
        let task = db.task_get(&done.task_id).unwrap().unwrap();
        assert_eq!((task.source.as_str(), task.status), ("routine", TaskStatus::Done));
        assert!(task.title.starts_with("Precios · "), "{}", task.title);
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while pool.pid_of(&run.id).is_some() {
            assert!(std::time::Instant::now() < deadline, "su proceso se apaga al terminar");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        // «Permitir y repetir».
        db.routine_allow(&r.id, &["escritura:proyecto".into()]).unwrap();
        pool.resolve_routine_notices(&r.id, "permitido");
        let run2 = sched.run_now(&r.id, Why::Retry).unwrap();
        let done2 = wait_run(&db, &run2.id, "cerrada", |r| r.state == RunState::Closed, 90).await;
        assert!(done2.denied.is_empty(), "{:?}", done2.denied);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "MEX-OAX: $1,840\n");
        let notices = db.routine_open_notices(&r.id).unwrap();
        assert_eq!(notices.len(), 1, "un aviso por rutina");
        assert!(!crate::inbox::notifies(&notices[0]), "un resultado normal espera en Inicio");
        assert_eq!(notices[0].body, "Guardé los precios en precios.md.");
        // Aviso + archivo: el resultado también quedó en la carpeta del proyecto.
        let dir = folder.join("Rutinas").join("Precios");
        let files: Vec<_> = std::fs::read_dir(&dir).map(|d| d.flatten().map(|e| e.path()).collect()).unwrap_or_default();
        assert!(!files.is_empty(), "sin archivo en {dir:?}");
        let last = std::fs::read_to_string(files.iter().max().unwrap()).unwrap();
        assert!(last.starts_with("# Precios\n") && last.contains("cada lunes a las 8"), "{last}");
        // Las dos corridas en el historial; la rutina recuerda cuándo corrió.
        assert_eq!(db.routine_runs(&r.id, 10).unwrap().len(), 2);
        assert!(db.routine_get(&r.id).unwrap().unwrap().last_run_at.is_some());
        let routine_events = events.lock().unwrap().iter().filter(|e| matches!(e, AppEvent::InboxChanged { item: Some(i) } if i.kind == "routine")).count();
        assert_eq!(routine_events, 2);
        pool.shutdown();
    });
}

/// F3.5: si la PC estaba apagada a la hora, la rutina con «una vez al abrir» corre una sola vez al
/// abrir (aunque se haya perdido varias veces) y la de «saltar» no corre; las dos quedan con su
/// próxima hora en el futuro. `cargo test --lib -- --ignored rutina_perdida_corre_una_vez --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn rutina_perdida_corre_una_vez() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-perdida-{}", new_id("d"))));
        let fake = fake_server(Duration::from_millis(100), None);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, _events, pool) = test_pool(&tmp, agent, 2);
        let three_days_ago = crate::db::now_ms() - 3 * 86_400_000;
        let mk = |title: &str, missed: &str| {
            db.routine_save(
                &RoutineInput {
                    title: title.into(),
                    prompt: "Resume lo pendiente".into(),
                    schedule: "0 9 * * *".into(),
                    missed: Some(missed.into()),
                    model: Some("falso-remoto/m1".into()),
                    ..Default::default()
                },
                Some(three_days_ago),
            )
            .unwrap()
        };
        let once = mk("Una vez", "once");
        let skip = mk("Saltar", "skip");
        let _sched = Scheduler::start(db.clone(), pool.clone());
        let deadline = std::time::Instant::now() + Duration::from_secs(60);
        let run = loop {
            if let Some(r) = db.routine_runs(&once.id, 5).unwrap().into_iter().next() {
                break r;
            }
            assert!(std::time::Instant::now() < deadline, "la rutina perdida no corrió");
            tokio::time::sleep(Duration::from_millis(250)).await;
        };
        let done = wait_run(&db, &run.id, "cerrada", |r| r.state == RunState::Closed, 90).await;
        assert_eq!(done.state, RunState::Closed);
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(db.routine_runs(&once.id, 5).unwrap().len(), 1, "una sola vez");
        assert!(db.routine_runs(&skip.id, 5).unwrap().is_empty(), "«saltar» no corre");
        let now = crate::db::now_ms();
        for id in [&once.id, &skip.id] {
            let r = db.routine_get(id).unwrap().unwrap();
            assert!(r.next_run_at.is_some_and(|n| n > now), "{r:?}");
        }
        let task = db.task_get(&done.task_id).unwrap().unwrap();
        assert!(task.notes == "Resume lo pendiente");
        pool.shutdown();
    });
}


/// «Tú primero» (F3 con admission.rs y broker.rs): una rutina nunca le gana el lugar a una tarea
/// tuya. 1) Cola: con el único lugar ocupado, llega una corrida de rutina y DESPUÉS una tarea tuya:
/// entra la tuya primero. 2) Turnos: con 3 lugares pero una sola llamada al modelo a la vez, la rutina
/// se pone en fila antes que tu tarea y aun así el turno es para la tuya.
/// `cargo test --lib -- --ignored tus_tareas_antes_que_las_rutinas --nocapture` (sin costo).
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn tus_tareas_antes_que_las_rutinas() {
    tauri::async_runtime::block_on(async {
        let t0 = Instant::now();
        let lap = |what: &str| println!("[{:>5.1}s] {what}", t0.elapsed().as_secs_f32());
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-prioridad-{}", new_id("d"))));
        // En qué orden le llega cada conversación al modelo (por su marca). A1 y A2 tardan en contestar:
        // ocupan el lugar (A1) o el turno del modelo (A2) mientras las demás se forman.
        let order: Arc<StdMutex<Vec<String>>> = Arc::default();
        let seen = order.clone();
        let script: Script = Arc::new(move |body: &Value| {
            let all: String = body["messages"].as_array().map(|m| m.iter().map(text_of).collect()).unwrap_or_default();
            let mark = ["A1", "B1", "R1", "A2", "B2", "R2"].into_iter().find(|m| all.contains(&format!("[marca {m}]"))).unwrap_or("?");
            seen.lock().unwrap().push(mark.to_string());
            match mark {
                "A1" => std::thread::sleep(Duration::from_secs(3)),
                "A2" => std::thread::sleep(Duration::from_secs(10)),
                _ => {}
            }
            Reply::Text("ok".into())
        });
        let fake = fake_server_with(Duration::from_millis(300), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, _events, pool) = test_pool(&tmp, agent, 1);
        let model = Some("falso-remoto/m1".to_string());
        let start = |mark: &str| {
            let task = db.task_create(&NewTask { title: format!("Tarea {mark}"), ..Default::default() }).unwrap();
            pool.start(NewRun { task_id: task.id, model: model.clone(), ..Default::default() }, &format!("[marca {mark}] Responde solo: ok"), false).unwrap()
        };
        let routine = |mark: &str| {
            let input = RoutineInput {
                title: format!("Rutina {mark}"),
                prompt: format!("[marca {mark}] Responde solo: ok"),
                schedule: "0 8 * * 1".into(),
                model: model.clone(),
                ..Default::default()
            };
            db.routine_save(&input, None).unwrap()
        };
        let (r1, r2) = (routine("R1"), routine("R2"));
        let sched = Scheduler::start(db.clone(), pool.clone());

        // 1) Cola: A1 ocupa el único lugar; llega la rutina R1 y después tu tarea B1.
        let a1 = start("A1");
        wait_run(&db, &a1.id, "A1 con el lugar", |r| matches!(r.state, RunState::Starting | RunState::Working), 30).await;
        let r1_run = sched.run_now(&r1.id, Why::Manual).unwrap();
        let b1 = start("B1");
        assert_eq!((r1_run.state, b1.state), (RunState::Queued, RunState::Queued), "{r1_run:?}\n{b1:?}");
        assert!(r1_run.created_at <= b1.created_at, "la rutina llegó primero");
        let b1 = wait_run(&db, &b1.id, "B1 en revisión", |r| r.state == RunState::Review, 90).await;
        let r1_done = wait_run(&db, &r1_run.id, "R1 cerrada", |r| r.state == RunState::Closed, 90).await;
        assert!(b1.started_at.unwrap() < r1_done.started_at.unwrap(), "la rutina entró antes que tu tarea");
        assert!(r1_done.started_at.unwrap() >= b1.ended_at.unwrap(), "con un lugar, la rutina esperó a que terminara B1");
        lap(&format!("cola: {:?} (la rutina llegó antes que B1)", order.lock().unwrap()));

        // 2) Turnos: 3 lugares, una llamada al modelo a la vez. A2 tiene el turno (tarda 10 s); se forma
        //    la rutina R2 y después tu tarea B2.
        wait_run(&db, &a1.id, "sin turnos tomados", |_| pool.turns_idle(), 10).await;
        pool.set_max_active(3);
        pool.set_limits(Limits::from_json(r#"{"falso-remoto/m1": 1}"#));
        let a2 = start("A2");
        let t = Instant::now();
        while !order.lock().unwrap().iter().any(|m| m == "A2") {
            assert!(t.elapsed() < Duration::from_secs(60), "A2 no llegó al modelo");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let r2_run = sched.run_now(&r2.id, Why::Manual).unwrap();
        wait_run(&db, &r2_run.id, "R2 esperando turno", |r| r.state == RunState::Waiting, 30).await;
        let b2 = start("B2");
        wait_run(&db, &b2.id, "B2 esperando turno", |r| r.state == RunState::Waiting, 30).await;
        assert!(!order.lock().unwrap().iter().any(|m| m == "B2" || m == "R2"), "nadie más llamó al modelo mientras A2 tenía el turno");
        wait_run(&db, &a2.id, "A2 en revisión", |r| r.state == RunState::Review, 60).await;
        wait_run(&db, &b2.id, "B2 en revisión", |r| r.state == RunState::Review, 60).await;
        wait_run(&db, &r2_run.id, "R2 cerrada", |r| r.state == RunState::Closed, 60).await;
        let calls = order.lock().unwrap().clone();
        let pos = |m: &str| calls.iter().position(|x| x == m).unwrap_or_else(|| panic!("{m} no llamó al modelo: {calls:?}"));
        assert!(pos("B2") < pos("R2"), "el turno fue para la rutina antes que para tu tarea: {calls:?}");
        assert_eq!(pool.turn_peak("model:falso-remoto/m1"), 1, "cupo 1: nunca dos llamadas a la vez");
        lap(&format!("turnos: {calls:?} (la rutina se formó antes que B2)"));
        pool.shutdown();
    });
}

/// Lo que hace la ventana al abrir: el pool sabe operar Pilas (operate.rs).
fn operable(tmp: &TempDir, db: &Arc<Db>, pool: &Arc<Pool>) -> Arc<Scheduler> {
    let sched = Scheduler::idle(db.clone(), pool.clone());
    pool.set_operator(crate::operate::Operator::new(db.clone(), pool, &sched, tmp.0.join("sessions"), Arc::default()));
    sched
}

/// El permiso abierto de una ejecución: su aviso (título y detalle) y su diálogo.
fn open_ask(db: &Db, run_id: &str) -> Option<(String, String)> {
    let item = db.inbox_list(true, None).unwrap().into_iter().find(|i| i.kind == "permission" && i.run_id.as_deref() == Some(run_id))?;
    let id = serde_json::from_str::<Value>(item.payload.as_deref()?).ok()?["dialogId"].as_str()?.to_string();
    Some((format!("{}\n{}", item.title, item.body), id))
}

/// Operar Pilas desde el chat con Pi real y modelo falso: la rutina que pide el modelo te pregunta (también en
/// «Sin preguntar») y no existe hasta que dices que sí; la tarea nueva se crea sola y empieza en su proyecto; lo de
/// otro proyecto se niega. `cargo test --lib -- --ignored operar_desde_el_chat --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn operar_desde_el_chat() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-operar-{}", new_id("d"))));
        // Hace lo que dice el mensaje (`{tool, args}`) y al final repite lo que contestó la herramienta.
        let script: Script = Arc::new(|body: &Value| {
            let last = body["messages"].as_array().and_then(|m| m.last()).cloned().unwrap_or_default();
            let text = text_of(&last);
            match serde_json::from_str::<Value>(text.trim()) {
                Ok(v) if last["role"] == "user" && v["tool"].is_string() => Reply::Tool(v["tool"].as_str().unwrap().into(), v["args"].clone()),
                _ => Reply::Text(if last["role"] == "tool" { text } else { "hecho".into() }),
            }
        });
        let fake = fake_server_with(Duration::from_millis(30), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, events, pool) = test_pool_env(&tmp, agent, 3, &[("PILAS_PERMISSIONS", "auto".to_string())]);
        let _sched = operable(&tmp, &db, &pool);
        let tienda = db.project_create("Tienda", "", None).unwrap();
        db.project_create("Blog", "", None).unwrap();
        let model = Some("falso-remoto/m1".to_string());
        let task = db.task_create(&NewTask { project_id: Some(tienda.id.clone()), title: "Charla".into(), ..Default::default() }).unwrap();
        let ask = |tool: &str, args: Value| json!({"tool": tool, "args": args}).to_string();

        let create = ask("routine_manage", json!({"action": "create", "title": "Pendientes", "prompt": "Revisa los pendientes", "when": "cada lunes a las 9"}));
        let run = pool.start(NewRun { task_id: task.id, model: model.clone(), ..Default::default() }, &create, false).unwrap();
        wait_run(&db, &run.id, "que te pregunte", |r| r.state == RunState::NeedsYou, 90).await;
        let (shown, dialog) = open_ask(&db, &run.id).expect("su aviso");
        assert!(shown.contains("quiere crear la rutina «Pendientes»") && shown.contains("cada lunes a las 9:00") && shown.contains("Revisa los pendientes"), "{shown}");
        assert!(db.routines_list(None).unwrap().is_empty(), "sin tu sí no existe");
        pool.reply_dialog(&run.id, &dialog, &json!({"value": "Permitir una vez"})).await.unwrap();
        let done = |what: &'static str| move |r: &Run| r.state == RunState::Review && r.summary.as_deref().is_some_and(|s| s.contains(what));
        wait_run(&db, &run.id, "la rutina", done("Rutina creada"), 60).await;
        let r = db.routines_list(Some(&tienda.id)).unwrap().remove(0);
        assert_eq!((r.schedule.as_str(), r.enabled), ("0 9 * * 1", true));
        assert!(events.lock().unwrap().iter().any(|e| matches!(e, AppEvent::RoutinesChanged { .. })));

        // Con el no, sigue igual.
        pool.prompt(&run.id, &ask("routine_manage", json!({"action": "delete", "routine": "Pendientes"})), PromptMode::Prompt).await.unwrap();
        wait_run(&db, &run.id, "que te pregunte", |r| r.state == RunState::NeedsYou, 60).await;
        pool.reply_dialog(&run.id, &open_ask(&db, &run.id).unwrap().1, &json!({"value": "Rechazar"})).await.unwrap();
        wait_run(&db, &run.id, "el no", done("dijo que no"), 60).await;
        assert_eq!(db.routines_list(None).unwrap().len(), 1);

        // Otra tarea: se crea y empieza sola, en su propia conversación.
        pool.prompt(&run.id, &ask("task_manage", json!({"action": "create", "title": "Fotos", "notes": "De los cuadernos", "start": true})), PromptMode::Prompt).await.unwrap();
        wait_run(&db, &run.id, "la tarea", done("Empezó"), 60).await;
        let t = db.tasks_list(&crate::db::TaskFilter { query: Some("Fotos".into()), ..Default::default() }).unwrap().remove(0);
        let other = db.runs_for_task(&t.id).unwrap().remove(0);
        assert_eq!((t.project_id.as_str(), other.origin.as_str()), (tienda.id.as_str(), "chat"));
        wait_run(&db, &other.id, "que termine", |r| r.state == RunState::Review, 90).await;

        // Lo de otro proyecto, no.
        pool.prompt(&run.id, &ask("task_manage", json!({"action": "create", "title": "Ajena", "project": "Blog"})), PromptMode::Prompt).await.unwrap();
        wait_run(&db, &run.id, "que se niegue", done("solo se maneja lo del proyecto «Tienda»"), 60).await;
        assert!(db.tasks_list(&crate::db::TaskFilter { query: Some("Ajena".into()), ..Default::default() }).unwrap().is_empty());
        assert_eq!(spawns(&events, &run.id), 1, "todo con el mismo proceso");
        pool.shutdown();
    });
}

/// Lo mismo con un modelo de verdad (gasta): qué hace con pedidos normales y qué te dice. Imprime cada uno para leerlo;
/// solo falla si algo no termina. `PILAS_PRUEBA_MODELO=zai/glm-5.4 cargo test --lib -- --ignored operar_con_un_modelo_real --nocapture`.
#[test]
#[ignore = "usa un modelo real (gasta)"]
fn operar_con_un_modelo_real() {
    tauri::async_runtime::block_on(async {
        let model = std::env::var("PILAS_PRUEBA_MODELO").expect("PILAS_PRUEBA_MODELO=proveedor/modelo");
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-real-{}", new_id("d"))));
        // Tus credenciales y modelos, más uno falso para las tareas que empiece (no gastan). Nada de tu memoria.
        let fake = fake_server(Duration::from_millis(50), None);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let real = crate::pi::agent_dir().unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(real.join("auth.json"), agent.join("auth.json")).unwrap();
        let mut models: Value = serde_json::from_str(&std::fs::read_to_string(real.join("models.json")).unwrap()).unwrap();
        let own: Value = serde_json::from_str(&std::fs::read_to_string(agent.join("models.json")).unwrap()).unwrap();
        models["providers"]["falso-remoto"] = own["providers"]["falso-remoto"].clone();
        std::fs::write(agent.join("models.json"), models.to_string()).unwrap();
        // Uno local lo sirve un motor aparte, con tus modelos descargados.
        if model.starts_with("local/") {
            crate::local::set_global(crate::local::prepare(&agent));
        }

        let (db, _events, pool) = test_pool_env(&tmp, agent, 3, &[("PILAS_PERMISSIONS", "auto".to_string()), ("PILAS_MEMORY", "0".to_string())]);
        let _sched = operable(&tmp, &db, &pool);
        let project = |name: &str| {
            let p = db.project_create(name, "", None).unwrap();
            db.project_update(&p.id, &crate::db::ProjectPatch { default_model: Some("falso-remoto/m1".into()), ..Default::default() }).unwrap()
        };
        let (tienda, blog) = (project("Tienda"), project("Blog"));
        std::fs::create_dir_all(PathBuf::from(&tienda.folder).join(".git")).unwrap();
        std::fs::write(PathBuf::from(&tienda.folder).join("PENDIENTES.md"), "# Pendientes\n- [ ] Corregir el total del carrito\n- [ ] Fotos de cuadernos\n- [x] Página de contacto\n").unwrap();
        db.task_create(&NewTask { project_id: Some(blog.id.clone()), title: "Escribir sobre la feria".into(), ..Default::default() }).unwrap();

        let yes = "Permitir una vez";
        let en_tienda = [
            ("Programa una rutina para todos los lunes a las 9 de la mañana que revise los pendientes de este proyecto y me deje un resumen.", yes),
            ("Mejor los viernes a las 5 de la tarde.", yes),
            ("Recuérdame el 15 de enero tomar las fotos de los cuadernos.", yes),
            ("Crea en el proyecto Blog una tarea para escribir sobre los descuentos.", yes),
            ("Haz un script que cuente cuántos pendientes siguen abiertos.", yes),
        ];
        let en_general = [
            ("¿Qué tengo pendiente en mis proyectos?", yes),
            ("En Tienda crea una tarea para corregir el total del carrito y empiézala.", yes),
            ("Borra la rutina de Tienda.", "Rechazar"),
            ("Crea un proyecto para organizar mi mudanza.", yes),
            ("Quiero que Pilas me avise por Telegram cuando termine una tarea.", yes),
        ];
        // `PILAS_PRUEBA_RAZONA=high`: con qué nivel (sin ella, el de una carpeta de Pi nueva: apagado).
        // `PILAS_PRUEBA_GENERAL=4`: solo lo de General, esas veces (los modelos chicos no contestan siempre igual).
        let thinking = std::env::var("PILAS_PRUEBA_RAZONA").ok();
        let mut places = vec![(tienda.id.as_str(), &en_tienda), (GENERAL, &en_general)];
        if let Some(n) = std::env::var("PILAS_PRUEBA_GENERAL").ok().and_then(|n| n.parse::<usize>().ok()) {
            places = vec![(GENERAL, &en_general); n];
        }
        for (place, talk) in places {
            let task = db.task_create(&NewTask { project_id: Some(place.into()), title: "Charla".into(), ..Default::default() }).unwrap();
            let mut run: Option<Run> = None;
            for (say, answer) in talk {
                println!("\n══ [{model}] {} › {say}", if place == GENERAL { "General" } else { "Tienda" });
                let t0 = Instant::now();
                let id = match &run {
                    None => pool.start(NewRun { task_id: task.id.clone(), model: Some(model.clone()), thinking: thinking.clone(), ..Default::default() }, say, false).unwrap().id,
                    Some(r) => (pool.prompt(&r.id, say, PromptMode::Prompt).await.unwrap(), r.id.clone()).1,
                };
                tokio::time::sleep(Duration::from_millis(1500)).await;
                loop {
                    let r = wait_run(&db, &id, say, |r| matches!(r.state, RunState::NeedsYou | RunState::Review | RunState::Failed), 300).await;
                    if r.state != RunState::NeedsYou {
                        println!("{} ({} s)\n{}", if r.state == RunState::Failed { "FALLÓ" } else { "CONTESTÓ" }, t0.elapsed().as_secs(), r.error.clone().or(r.summary.clone()).unwrap_or_default());
                        run = Some(r);
                        break;
                    }
                    if let Some((shown, dialog)) = open_ask(&db, &id) {
                        println!("PREGUNTA → {answer}\n  {}", shown.replace('\n', "\n  "));
                        pool.reply_dialog(&id, &dialog, &json!({"value": answer})).await.unwrap();
                    }
                    tokio::time::sleep(Duration::from_millis(800)).await;
                }
            }
            if let Some(f) = run.and_then(|r| r.session_file) {
                println!("\n── herramientas usadas");
                for line in std::fs::read_to_string(f).unwrap_or_default().lines() {
                    let v: Value = serde_json::from_str(line).unwrap_or_default();
                    for b in v["message"]["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "toolCall") {
                        println!("  {} {}", b["name"].as_str().unwrap_or(""), crate::runs::clip(&b["arguments"].to_string(), 260));
                    }
                }
            }
        }
        println!("\n══ [{model}] cómo quedó");
        let names: std::collections::HashMap<String, String> = db.projects_list(true).unwrap().into_iter().map(|p| (p.id, p.name)).collect();
        for r in db.routines_list(None).unwrap() {
            println!("  rutina «{}» · {} · {} · {}\n    {}", r.title, names[&r.project_id], r.schedule_text, r.permission, r.prompt);
        }
        for t in db.tasks_list(&Default::default()).unwrap() {
            println!("  tarea «{}» · {} · {} · {}", t.title, names[&t.project_id], t.status.label(), t.due_date.unwrap_or_default());
        }
        println!("  proyectos: {}", names.values().cloned().collect::<Vec<_>>().join(", "));
        pool.shutdown();
        if let Some(l) = crate::local::global() {
            l.stop();
        }
    });
}

/// F4.3: «Planifica conmigo» con Pi real y modelo falso. Solo la conversación de planeación tiene
/// `plan_propose`; lo que propone queda guardado (y avisa a la ventana) sin tocar la ruta; al
/// aplicarla, el siguiente mensaje de esa conversación lleva la ruta nueva (una vez).
/// `cargo test --lib -- --ignored planifica_conmigo --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn planifica_conmigo() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-ruta-{}", new_id("d"))));
        // Por petición: ¿tenía la herramienta?, el primer mensaje del usuario y el último.
        let seen = Arc::new(StdMutex::new(Vec::<(bool, String, String)>::new()));
        let log = seen.clone();
        let script: Script = Arc::new(move |body: &Value| {
            let has_tool = body["tools"].as_array().is_some_and(|ts| ts.iter().any(|t| t["function"]["name"] == "plan_propose"));
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            let users: Vec<String> = msgs.iter().filter(|m| m["role"] == "user").map(text_of).collect();
            let first = users.first().cloned().unwrap_or_default();
            let last_role = msgs.last().map(|m| m["role"].as_str().unwrap_or("").to_string()).unwrap_or_default();
            log.lock().unwrap().push((has_tool, first.clone(), users.last().cloned().unwrap_or_default()));
            if has_tool && last_role == "user" && users.len() == 1 {
                Reply::Tool(
                    "plan_propose".into(),
                    json!({
                        "summary": "Primero empaquetar; la app móvil después.",
                        "milestones": [
                            {"title": "Empaquetado", "horizon": "now", "tasks": [{"title": "Instalador", "doneWhen": "se instala en otra PC", "next": true}]},
                            {"title": "App móvil", "horizon": "later"}
                        ]
                    }),
                )
            } else if last_role == "tool" {
                Reply::Text("Te propuse dos hitos. ¿Ajusto algo?".into())
            } else {
                Reply::Text("ok".into())
            }
        });
        let fake = fake_server_with(Duration::from_millis(100), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, events, pool) = test_pool(&tmp, agent, 2);
        let project = db.project_create("Pilas", "Asistente propio", None).unwrap();
        let model = Some("falso-remoto/m1".to_string());

        // Una conversación normal del mismo proyecto: sin la herramienta.
        let other = db.task_create(&NewTask { project_id: Some(project.id.clone()), title: "Normal".into(), ..Default::default() }).unwrap();
        let r0 = pool.start(NewRun { task_id: other.id.clone(), model: model.clone(), ..Default::default() }, "Hola normal", false).unwrap();
        let r0 = wait_run(&db, &r0.id, "normal", |r| matches!(r.state, RunState::Review | RunState::Failed), 60).await;
        assert_eq!(r0.state, RunState::Review, "{r0:?}");

        // La de planeación.
        let plan = db
            .task_create(&NewTask { project_id: Some(project.id.clone()), title: "Planear la ruta".into(), kind: Some("planning".into()), ..Default::default() })
            .unwrap();
        let message = crate::roadmap::first_message(&db, &pool, &project, &plan, Some("Quiero empaquetar Pilas")).unwrap();
        let r1 = pool.start(NewRun { task_id: plan.id.clone(), model: model.clone(), ..Default::default() }, &message, false).unwrap();
        let r1 = wait_run(&db, &r1.id, "planeación", |r| matches!(r.state, RunState::Review | RunState::Failed), 90).await;
        assert_eq!(r1.state, RunState::Review, "{r1:?}");
        {
            let s = seen.lock().unwrap();
            assert!(s.iter().filter(|(_, first, _)| first == "Hola normal").all(|(tool, _, _)| !tool), "la normal no tiene plan_propose");
            assert!(s.iter().filter(|(_, first, _)| first.contains("Planifiquemos")).all(|(tool, _, _)| *tool), "la de planeación sí");
        }
        let props = db.proposals_list(None, Some(&plan.id), false).unwrap();
        assert_eq!(props.len(), 1, "{props:?}");
        let p = &props[0];
        assert_eq!((p.state.as_str(), p.project_id.as_str(), p.body.milestones.len()), ("open", project.id.as_str(), 2));
        assert!(db.milestones_list(&project.id).unwrap().is_empty(), "proponer no cambia la ruta");
        assert!(events.lock().unwrap().iter().any(|e| matches!(e, AppEvent::ProposalChanged { task_id, .. } if task_id == &plan.id)));

        // Aplicarla cambia la ruta: el siguiente mensaje la lleva (con sus ids), el que sigue ya no.
        let (_, report) = db.proposal_apply(&p.id, None).unwrap();
        assert_eq!((report.milestones_created, report.tasks_created), (2, 1));
        let m = db.milestones_list(&project.id).unwrap().into_iter().find(|m| m.title == "Empaquetado").unwrap();
        pool.prompt(&r1.id, "Gracias, ¿qué sigue?", PromptMode::Prompt).await.unwrap();
        wait_run(&db, &r1.id, "segundo turno", |r| r.state == RunState::Review && seen.lock().unwrap().iter().any(|(_, _, last)| last.contains("qué sigue")), 60).await;
        pool.prompt(&r1.id, "Nada más", PromptMode::Prompt).await.unwrap();
        wait_run(&db, &r1.id, "tercer turno", |r| r.state == RunState::Review && seen.lock().unwrap().iter().any(|(_, _, last)| last.contains("Nada más")), 60).await;
        let s = seen.lock().unwrap();
        let second = &s.iter().find(|(_, _, last)| last.contains("qué sigue")).unwrap().2;
        assert!(second.starts_with("(Pilas: la ruta cambió") && second.contains(&m.id) && second.ends_with("Gracias, ¿qué sigue?"), "{second}");
        let third = &s.iter().find(|(_, _, last)| last.contains("Nada más")).unwrap().2;
        assert_eq!(third, "Nada más", "sin cambios, el mensaje va tal cual");
        drop(s);
        pool.shutdown();
    });
}

/// F4.4: la revisión semanal con Pi real y modelo falso. Su corrida tiene `plan_propose` con
/// `project` obligatorio (sin él, la herramienta se lo pide), el mensaje lleva la semana y la ruta de
/// cada proyecto, la propuesta llega a la Ruta de ese proyecto y su aviso a Inicio; al aplicarla, el
/// aviso se va. `cargo test --lib -- --ignored revision_semanal --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn revision_semanal() {
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-revision-{}", new_id("d"))));
        // (proyecto, hito, tarea vieja): se conocen después de crear el servidor falso.
        let ids = Arc::new(StdMutex::new((String::new(), String::new(), String::new())));
        let seen = Arc::new(StdMutex::new(Vec::<(bool, bool, String)>::new()));
        let (ids2, log) = (ids.clone(), seen.clone());
        let script: Script = Arc::new(move |body: &Value| {
            let tool = body["tools"].as_array().and_then(|ts| ts.iter().find(|t| t["function"]["name"] == "plan_propose").cloned());
            let required = tool.as_ref().is_some_and(|t| t["function"]["parameters"]["required"].as_array().is_some_and(|r| r.iter().any(|x| x == "project")));
            let msgs = body["messages"].as_array().cloned().unwrap_or_default();
            let first = msgs.iter().find(|m| m["role"] == "user").map(text_of).unwrap_or_default();
            log.lock().unwrap().push((tool.is_some(), required, first));
            let results: Vec<String> = msgs.iter().filter(|m| m["role"] == "tool").map(text_of).collect();
            let (project, milestone, old) = ids2.lock().unwrap().clone();
            let proposal = json!({
                "summary": "Equipaje toca ya; la idea vieja no avanzó en semanas.",
                "milestones": [{"id": milestone, "title": "Equipaje", "horizon": "now"}],
                "archive": [{"id": old, "why": "sin moverse"}]
            });
            match results.len() {
                // Primero sin `project`: la herramienta lo pide.
                0 => Reply::Tool("plan_propose".into(), proposal),
                1 => {
                    let mut p = proposal;
                    p["project"] = json!(project);
                    Reply::Tool("plan_propose".into(), p)
                }
                _ => Reply::Text("Viaje Oaxaca: Equipaje sube a Ahora y propongo archivar una idea vieja.".into()),
            }
        });
        let fake = fake_server_with(Duration::from_millis(100), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        let (db, _events, pool) = test_pool(&tmp, agent, 2);
        let oax = db.project_create("Viaje Oaxaca", "", None).unwrap();
        let equipaje = db
            .milestone_create(&crate::roadmap::NewMilestone { project_id: oax.id.clone(), title: "Equipaje".into(), horizon: Some("later".into()), ..Default::default() })
            .unwrap();
        let old = db.task_create(&NewTask { project_id: Some(oax.id.clone()), title: "Idea vieja".into(), ..Default::default() }).unwrap();
        *ids.lock().unwrap() = (oax.id.clone(), equipaje.id.clone(), old.id.clone());
        let r = db
            .routine_save(
                &RoutineInput {
                    title: "Revisión semanal".into(),
                    prompt: "Revisa la semana.".into(),
                    schedule: "0 17 * * 5".into(),
                    schedule_text: "cada viernes a las 17:00".into(),
                    model: Some("falso-remoto/m1".into()),
                    kind: Some("review".into()),
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        let sched = Scheduler::start(db.clone(), pool.clone());
        let run = sched.run_now(&r.id, Why::Manual).unwrap();
        let done = wait_run(&db, &run.id, "cerrada", |r| r.state == RunState::Closed, 90).await;
        let task = db.task_get(&done.task_id).unwrap().unwrap();
        assert_eq!((task.kind.as_str(), task.source.as_str(), task.project_id.as_str()), ("review", "routine", GENERAL));
        {
            let s = seen.lock().unwrap();
            assert!(s.iter().all(|(tool, required, _)| *tool && *required), "plan_propose con project obligatorio");
            assert!(s[0].2.contains(&format!("## [{}] Viaje Oaxaca", oax.id)) && s[0].2.contains(&format!("[{}] Equipaje", equipaje.id)), "{}", s[0].2);
            assert_eq!(s.len(), 3, "sin project, la herramienta lo pidió y el modelo repitió");
        }
        let props = db.proposals_list(Some(&oax.id), None, true).unwrap();
        assert_eq!(props.len(), 1, "{props:?}");
        assert_eq!((props[0].task_id.as_str(), props[0].body.archive.len()), (task.id.as_str(), 1));
        let notices = db.routine_open_notices(&r.id).unwrap();
        assert_eq!(notices.len(), 1);
        let payload: Value = serde_json::from_str(notices[0].payload.as_deref().unwrap()).unwrap();
        assert_eq!(payload["proposals"], json!([{"id": props[0].id, "projectId": oax.id}]));
        assert!(notices[0].body.starts_with("Viaje Oaxaca: Equipaje sube a Ahora"), "{}", notices[0].body);

        // Aplicarla: Equipaje pasa a Ahora, la vieja se archiva y el aviso se va.
        let (applied, report) = db.proposal_apply(&props[0].id, None).unwrap();
        assert_eq!((report.milestones_updated, report.archived.len()), (1, 1));
        pool.proposal_resolved(&applied);
        assert!(db.routine_open_notices(&r.id).unwrap().is_empty(), "revisada");
        assert_eq!(db.milestone_get(&equipaje.id).unwrap().unwrap().horizon, "now");
        pool.shutdown();
    });
}

/// Adjuntos (attachments.rs) de punta a punta con Pi real: la captura que pegaste se guarda con la tarea y
/// llega AL MODELO dentro del mensaje (un modelo falso que ve imágenes la recibe como `image_url`), con el
/// bloque de rutas en el texto; a un modelo que no ve imágenes no se le manda (solo la ruta, y lo dice).
/// Seguir la conversación con otra imagen (`prompt_with`) también la lleva.
/// `cargo test --lib -- --ignored adjuntos_llegan_al_modelo --nocapture`.
#[test]
#[ignore = "usa Pi real con un modelo falso"]
fn adjuntos_llegan_al_modelo() {
    use crate::attachments::{self, Attachment};
    tauri::async_runtime::block_on(async {
        const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==";
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-adj-{}", new_id("d"))));
        let seen: Arc<StdMutex<Vec<Value>>> = Arc::default();
        let log = seen.clone();
        let script: Script = Arc::new(move |body: &Value| {
            log.lock().unwrap().push(body.clone());
            Reply::Text("ok".into())
        });
        let fake = fake_server_with(Duration::from_millis(20), script);
        let agent = fake_agent(&tmp, "falso-remoto", &format!("http://127.1:{}/v1", fake.port), &[]);
        // Dos modelos: `mv` ve imágenes, `m1` no.
        let cost = json!({"input": FAKE_PRICE_IN, "output": FAKE_PRICE_OUT, "cacheRead": 0, "cacheWrite": 0});
        let models = json!({"providers": {"falso-remoto": {"baseUrl": format!("http://127.1:{}/v1", fake.port), "api": "openai-completions", "apiKey": "falso", "models": [
            {"id": "m1", "name": "Falso", "cost": cost, "input": ["text"]},
            {"id": "mv", "name": "Falso con vista", "cost": cost, "input": ["text", "image"]}
        ]}}});
        std::fs::write(agent.join("models.json"), models.to_string()).unwrap();
        let (db, _events, pool) = test_pool_env(&tmp, agent.clone(), 4, &[("PILAS_PERMISSIONS", "seguro".to_string())]);
        // Por omisión, junto a `agent/` (con PILAS_HOME, dentro de esa carpeta: attachments.rs › root).
        assert_eq!(PoolConfig::new(crate::pi::engine_dir(), agent.clone()).attachments_dir, tmp.0.join("adjuntos"));
        assert_eq!(pool.attachments_dir(), tmp.0.join("adjuntos"));
        let files = || vec![Attachment { name: "Captura de pantalla.png".into(), data: PNG.into() }, Attachment { name: "ventas:2026.pdf".into(), data: "JVBERi0xLjcgaG9sYQ==".into() }];
        let user_of = |body: &Value| body["messages"].as_array().unwrap().iter().filter(|m| m["role"] == "user").last().cloned().unwrap_or(Value::Null);

        // 1. Modelo que ve imágenes: la imagen va dentro; el PDF, por su ruta.
        let task = db.task_create(&NewTask { title: "Con captura".into(), ..Default::default() }).unwrap();
        let msg = attachments::prepare(&pool.attachments_dir(), &task.id, "¿Qué dice la captura?", Some(&files())).unwrap();
        let run = pool.start_with(NewRun { task_id: task.id.clone(), model: Some("falso-remoto/mv".into()), ..Default::default() }, msg, false).unwrap();
        let run = wait_run(&db, &run.id, "revisión", |r| matches!(r.state, RunState::Review | RunState::Failed), 90).await;
        assert_eq!(run.state, RunState::Review, "{run:?}");
        let dir = tmp.0.join("adjuntos").join(&task.id);
        let png = dir.join("Captura de pantalla.png");
        let pdf = dir.join("ventas_2026.pdf");
        assert!(png.is_file() && pdf.is_file(), "guardados con la tarea: {:?}", std::fs::read_dir(&dir).map(|d| d.flatten().map(|e| e.path()).collect::<Vec<_>>()));
        let user = user_of(seen.lock().unwrap().last().unwrap());
        let raw = user.to_string();
        assert!(raw.contains(&format!("data:image/png;base64,{PNG}")), "la imagen llegó al modelo: {raw:.600}");
        let text = text_of(&user);
        assert!(text.starts_with("¿Qué dice la captura?") && text.contains(attachments::HEAD) && text.contains(&pdf.display().to_string()) && text.contains(attachments::NOTE_SEEN), "{text}");
        println!("modelo con vista: imagen dentro + rutas ({} bytes de mensaje)", raw.len());

        // 2. Seguir la conversación con otra captura (prompt_with): también llega.
        let before = seen.lock().unwrap().len();
        let more = attachments::prepare(&pool.attachments_dir(), &task.id, "", Some(&files()[..1])).unwrap();
        pool.prompt_with(&run.id, more, PromptMode::Prompt).await.unwrap();
        wait_run(&db, &run.id, "revisión 2", |r| r.state == RunState::Review && seen.lock().unwrap().len() > before, 90).await;
        let user = user_of(seen.lock().unwrap().last().unwrap());
        let text = text_of(&user);
        assert!(user.to_string().contains(PNG) && text.contains(&dir.join("Captura de pantalla (2).png").display().to_string()), "{text}");

        // 3. Modelo que no ve imágenes: no se le manda la imagen; sí la ruta y el aviso.
        let task2 = db.task_create(&NewTask { title: "Sin vista".into(), ..Default::default() }).unwrap();
        let msg = attachments::prepare(&pool.attachments_dir(), &task2.id, "¿Qué dice?", Some(&files())).unwrap();
        let before = seen.lock().unwrap().len();
        let run2 = pool.start_with(NewRun { task_id: task2.id.clone(), model: Some("falso-remoto/m1".into()), ..Default::default() }, msg, false).unwrap();
        wait_run(&db, &run2.id, "revisión", |r| r.state == RunState::Review && seen.lock().unwrap().len() > before, 90).await;
        let user = user_of(seen.lock().unwrap().last().unwrap());
        let text = text_of(&user);
        assert!(!user.to_string().contains(PNG), "no se le mandó la imagen: {user:.400}");
        assert!(text.contains(attachments::NOTE_BLIND) && text.contains(&tmp.0.join("adjuntos").join(&task2.id).join("Captura de pantalla.png").display().to_string()), "{text}");
        println!("modelo sin vista: solo rutas y el aviso");
        pool.shutdown();
    });
}

/// Corrida REAL con adjuntos (gasta tokens): una captura, un PDF y un Excel en el primer mensaje, con
/// Claude Code (`claude-code/haiku`), Codex (`codex-cli/…`) o un modelo de Pi que ve imágenes. Imprime lo
/// que contestó y las herramientas que usó. Base, sesiones y adjuntos en una carpeta temporal.
/// `PILAS_ADJ_REAL=claude-code/haiku PILAS_ADJ_DIR=<carpeta con captura.png, factura.pdf y ventas.xlsx>
///  cargo test --lib -- --ignored adjuntos_reales --nocapture`. Con un modelo de Pi usa ~/.pilas/agent.
#[test]
#[ignore = "gasta tokens: modelo real"]
fn adjuntos_reales() {
    use crate::attachments::{self, Attachment};
    use base64::Engine;
    let Ok(model) = std::env::var("PILAS_ADJ_REAL") else { return };
    let dir = PathBuf::from(std::env::var("PILAS_ADJ_DIR").expect("PILAS_ADJ_DIR"));
    tauri::async_runtime::block_on(async {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-adjreal-{}", new_id("d"))));
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        let cli = model.starts_with("claude-code/") || model.starts_with("codex-cli/");
        let agent = if cli { fake_agent(&tmp, "falso-remoto", "http://127.1:9/v1", &[]) } else { crate::pi::agent_dir().unwrap() };
        let (db, _events, pool) = test_pool_env(&tmp, agent, 2, &[("PILAS_PERMISSIONS", "seguro".to_string())]);
        let files: Vec<Attachment> = ["captura.png", "factura.pdf", "ventas.xlsx"]
            .iter()
            .filter(|n| dir.join(n).is_file())
            .map(|n| Attachment { name: n.to_string(), data: base64::engine::general_purpose::STANDARD.encode(std::fs::read(dir.join(n)).unwrap()) })
            .collect();
        let task = db.task_create(&NewTask { title: "Adjuntos reales".into(), ..Default::default() }).unwrap();
        let ask = std::env::var("PILAS_ADJ_ASK").unwrap_or_else(|_| {
            "Contesta en tres renglones, sin nada más: 1) el texto exacto de la imagen adjunta; 2) el total que dice factura.pdf; \
             3) las ventas de Febrero según ventas.xlsx. Abre los archivos desde su ruta."
                .into()
        });
        let msg = attachments::prepare(&pool.attachments_dir(), &task.id, &ask, Some(&files)).unwrap();
        println!("── mensaje que va al modelo ──\n{}\n── imágenes dentro: {} ──", msg.text, msg.images.len());
        let cwd = Some(repo.to_string_lossy().into_owned());
        let run = pool.start_with(NewRun { task_id: task.id, model: Some(model.clone()), cwd, ..Default::default() }, msg, false).unwrap();
        let run = wait_run(&db, &run.id, "fin", |r| matches!(r.state, RunState::Review | RunState::Failed | RunState::NeedsYou), 300).await;
        println!("estado: {:?} · error: {:?} · costo: {}", run.state, run.error, run.cost);
        if let Some(f) = run.session_file.as_deref() {
            let view = crate::sessions::read_session(std::path::Path::new(f)).unwrap();
            for m in &view.messages {
                let role = m["role"].as_str().unwrap_or("");
                for b in m["content"].as_array().cloned().unwrap_or_default() {
                    match b["type"].as_str() {
                        Some("text") if role == "assistant" => println!("[asistente] {}", b["text"].as_str().unwrap_or("")),
                        Some("toolCall") => println!("[herramienta] {} {}", b["name"].as_str().unwrap_or(""), b["arguments"].to_string().chars().take(220).collect::<String>()),
                        Some("image") if role == "user" => println!("[usuario] imagen {} ({} caracteres base64)", b["mimeType"], b["data"].as_str().map_or(0, str::len)),
                        _ => {}
                    }
                }
                if role == "toolResult" {
                    println!("[resultado{}] {}", if m["isError"] == true { " ERROR" } else { "" }, text_of(m).chars().take(200).collect::<String>().replace('\n', " ⏎ "));
                }
            }
        }
        pool.shutdown();
    });
}
