//! Prueba de integración del pool con Pi real (punto de control B de la Fase 1).
//!
//! `cargo test --lib -- --ignored pool_con_pi_real --nocapture`
//! Usa el motor de `engine/`, la configuración real de `~/.pilas/agent` (credenciales) y el
//! modelo barato `zai/glm-5-turbo` (~8 prompts cortos). Base y sesiones van a una carpeta temporal.

use std::{
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex},
    time::{Duration, Instant},
};

use crate::{
    broker::Limits,
    db::{Db, NewRun, NewTask, Paths, Run, GENERAL},
    ids::new_id,
    model::{RunState, TaskStatus},
    pool::{AppEvent, Pool, PoolConfig, PromptMode, Sink},
};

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
        cfg.idle_timeout = Duration::from_secs(3);
        cfg.reap_every = Duration::from_secs(1);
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
        assert!(db.inbox_list(true, None).unwrap().iter().any(|i| i.kind == "review" && i.run_id.as_deref() == Some(ra.id.as_str())));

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
        let ra_opts = pool.set_options(&ra.id, None, Some("estricto".into())).await.unwrap();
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
        pool.set_options(&ra.id, None, Some("auto".into())).await.unwrap();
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
        let rb_new = pool.new_attempt(NewRun { task_id: b.id.clone(), model: model.clone(), ..Default::default() }, "Responde solo: dos").unwrap();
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

/// Repartidor de turnos con procesos reales (F2.1; criterio 5 de la Fase 2).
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
        wait_run(&db, &d.id, "D trabajando", |r| r.state == RunState::Working && r.activity.as_deref() == Some("escribiendo"), 90).await;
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
        let total: f64 = runs.iter().map(|r| r.id.as_str()).chain([d.id.as_str(), e.id.as_str()]).map(|id| db.run_get(id).unwrap().unwrap().cost).sum();
        lap(&format!("D recuperada; costo total ${total:.4}"));
        pool.shutdown();
    });
}
