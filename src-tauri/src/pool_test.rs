//! Nada de lo que escribiste se pierde: detener, fallar, caerse o esperar lugar con algo sin leer. El pool de verdad con un
//! motor falso que cumple el contrato de la fila (tests/fixtures/motor-falso.mjs): sin Pi, sin modelos y sin red.

use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex},
    time::{Duration, Instant},
};

use serde_json::{json, Value};

use crate::{
    attachments::{self, Attachment, HEAD, NOTE_SEEN},
    db::{Db, NewRun, NewTask, Paths, Run, TaskPatch},
    ids::new_id,
    model::{RunState, TaskStatus},
    pool::{Pool, PoolConfig, PromptMode, RECOVERY_PROMPT, RETRY},
    runs::{queued_of, WAITING},
    work::{move_task, quick_start, read_conversation, run_task, QuickStart, Subscribers, TaskRun},
};

/// Una carpeta `engine/` con el motor falso en el lugar de Codex: así lo lanza el pool sin buscar nada instalado.
pub(crate) fn fake_engine(dir: &Path) -> PathBuf {
    let engine = dir.join("engine");
    let files = [
        ("package.json", r#"{"type":"module"}"#),
        ("guard/index.ts", ""),
        ("workers/codex-rpc.ts", include_str!("../tests/fixtures/motor-falso.mjs")),
        ("helpers/retro.ts", FAKE_RETRO),
        ("helpers/title.ts", r#"console.log(JSON.stringify({ title: "Pintar la sala" }));"#),
    ];
    for (name, text) in files {
        let path = engine.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    engine
}

pub(crate) const FAKE_MODEL: &str = "codex-cli/falso";

/// Un repaso de mentira: anota en `repasadas` la conversación que le mandaron y, cuando la prueba deja el archivo `contesta`,
/// dice que terminó; la primera vez de cada una, que le falta una parte.
const FAKE_RETRO: &str = r#"
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const at = (name) => `${process.env.PI_CODING_AGENT_DIR}/${name}`;
let input = "";
for await (const part of process.stdin) input += part;
const { sessionFile } = JSON.parse(input);
const again = existsSync(at("repasadas")) && readFileSync(at("repasadas"), "utf8").includes(sessionFile);
appendFileSync(at("repasadas"), `${sessionFile}\n`);
while (!existsSync(at("contesta"))) await new Promise((ok) => setTimeout(ok, 20));
console.log(JSON.stringify({ status: again ? "hecha" : "sigue" }));
"#;

struct Bench {
    dir: PathBuf,
    db: Arc<Db>,
    events: Arc<StdMutex<Vec<Value>>>,
    cfg: PoolConfig,
    pool: Arc<Pool>,
}

impl Drop for Bench {
    fn drop(&mut self) {
        self.pool.shutdown();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn bench(tweak: impl FnOnce(&mut PoolConfig)) -> Bench {
    let dir = std::env::temp_dir().join(format!("pilas-fila-{}", new_id("d")));
    std::fs::create_dir_all(dir.join("agent")).unwrap();
    let db = Arc::new(Db::open_in_memory(Paths { projects_dir: dir.join("Pilas"), backups_dir: None }).unwrap());
    let events: Arc<StdMutex<Vec<Value>>> = Arc::default();
    let mut cfg = PoolConfig::new(fake_engine(&dir), dir.join("agent"));
    cfg.shared_embeddings = false;
    cfg.extra_env = vec![("PILAS_CODEX_BIN".into(), "falso".into())];
    tweak(&mut cfg);
    let pool = open(&db, &cfg, &events);
    Bench { dir, db, events, cfg, pool }
}

fn open(db: &Arc<Db>, cfg: &PoolConfig, events: &Arc<StdMutex<Vec<Value>>>) -> Arc<Pool> {
    let seen = events.clone();
    Pool::new(db.clone(), cfg.clone(), Arc::new(move |e| seen.lock().unwrap().push(serde_json::to_value(&e).unwrap())))
}

impl Bench {
    fn task(&self, title: &str) -> String {
        self.db.task_create(&NewTask { title: title.into(), ..Default::default() }).unwrap().id
    }

    /// Una tarea nueva con su primer mensaje.
    fn start(&self, text: &str) -> String {
        let run = NewRun { task_id: self.task(text), model: Some(FAKE_MODEL.into()), ..Default::default() };
        self.pool.start(run, text, false).unwrap().id
    }

    /// La misma, ya trabajando: el motor leyó el mensaje (el estado cambia antes de mandárselo).
    async fn working(&self, text: &str) -> String {
        let id = self.start(text);
        self.until("que lo lea", || self.run(&id).activity.as_deref() == Some(WAITING)).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        id
    }

    fn run(&self, id: &str) -> Run {
        self.db.run_get(id).unwrap().unwrap()
    }

    async fn until(&self, what: &str, f: impl Fn() -> bool) {
        let t0 = Instant::now();
        while !f() {
            assert!(t0.elapsed() < Duration::from_secs(8), "esperando {what}: {:#?}", self.db.runs_in_states(&RunState::ALL).unwrap());
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn state(&self, id: &str, state: RunState) {
        self.until(state.label(), || self.run(id).state == state).await;
    }

    async fn say(&self, id: &str, text: &str, mode: PromptMode) {
        self.pool.prompt(id, text, mode).await.unwrap();
    }

    /// Una imagen adjunta: el mensaje como lo guarda Pilas, con su bloque.
    async fn say_with_image(&self, id: &str, text: &str, mode: PromptMode) -> String {
        let png = Attachment { name: "captura.png".into(), data: "iVBORw0KGgoAAAANSUhEUg==".into() };
        let out = attachments::prepare(&self.pool.attachments_dir(), &self.run(id).task_id, text, Some(&[png])).unwrap();
        let sent = out.text.clone();
        self.pool.prompt_with(id, out, mode).await.unwrap();
        sent
    }

    /// Le dice al motor falso qué hacer.
    async fn engine(&self, id: &str, what: Value) {
        let mut cmd = what;
        cmd["type"] = json!("prueba");
        let _ = self.pool.rpc(id, cmd, Duration::from_secs(5)).await;
    }

    /// Lo que leyó el motor: cada mensaje y cuántas imágenes traía.
    fn read(&self, id: &str) -> Vec<(String, u64)> {
        let file = self.run(id).session_file.unwrap_or_default();
        let lines = std::fs::read_to_string(file).unwrap_or_default();
        lines.lines().map(|l| serde_json::from_str::<Value>(l).unwrap()).map(|v| (v["leyo"].as_str().unwrap().into(), v["imagenes"].as_u64().unwrap())).collect()
    }

    fn read_texts(&self, id: &str) -> Vec<String> {
        self.read(id).into_iter().map(|(t, _)| t).collect()
    }

    /// Cuánto tiene en su fila el motor, según lo último que dijo (solo llega de una que se abrió: `attach`).
    fn queued(&self, id: &str) -> usize {
        let all = self.events.lock().unwrap();
        all.iter().rfind(|e| e["runId"] == id && e["data"]["type"] == "queue_update").map_or(0, |e| queued_of(&e["data"]).len())
    }

    /// Lo que volvió a la ventana (`Unread`), junto.
    fn unread(&self, id: &str) -> Vec<String> {
        let all = self.events.lock().unwrap();
        let mine = all.iter().filter(|e| e["kind"] == "unread" && e["runId"] == id && e["taskId"] == self.run(id).task_id.as_str());
        mine.flat_map(|e| e["texts"].as_array().unwrap().clone()).map(|t| t.as_str().unwrap().into()).collect()
    }

    /// ¿Lo último que volvió ni empezó? Entonces reintentar es mandarlo.
    fn resend(&self, id: &str) -> bool {
        let all = self.events.lock().unwrap();
        all.iter().rfind(|e| e["kind"] == "unread" && e["runId"] == id).is_some_and(|e| e["resend"] == true)
    }

    /// El botón Detener de la conversación (`resume`), o «En marcha», Telegram y liberar memoria. Lo que volvió a la caja.
    async fn stop(&self, id: &str, resume: bool) -> Vec<String> {
        self.pool.stop_with(id, resume).await.unwrap().1
    }

    /// Detener sin esperar a que acabe: vuelve en cuanto dice «Detenida».
    async fn stop_meanwhile(&self, id: &str, resume: bool) -> tauri::async_runtime::JoinHandle<Vec<String>> {
        let (pool, run) = (self.pool.clone(), id.to_string());
        let stopping = tauri::async_runtime::spawn(async move { pool.stop_with(&run, resume).await.unwrap().1 });
        self.state(id, RunState::Stopped).await;
        stopping
    }

    /// Una conversación que ya existía: contestó y su proceso se apagó por inactividad.
    async fn old_conversation(&self, text: &str) -> String {
        let id = self.working(text).await;
        self.engine(&id, json!({"haz": "termina"})).await;
        self.state(&id, RunState::Review).await;
        self.pool.retire_for_tests(&id);
        self.until("su proceso apagado", || self.pool.pid_of(&id).is_none()).await;
        id
    }
}

fn block_on<F: std::future::Future>(f: F) -> F::Output {
    tauri::async_runtime::block_on(f)
}

#[test]
fn detener_de_verdad_devuelve_lo_que_no_habia_leido() {
    block_on(async {
        let b = bench(|_| {});
        let id = b.working("uno").await;
        b.say(&id, "corrige esto", PromptMode::Steer).await;
        let with_image = b.say_with_image(&id, "mira", PromptMode::FollowUp).await;
        let back = b.stop(&id, false).await;
        assert_eq!(b.run(&id).state, RunState::Stopped);
        // Como los escribiste, con su bloque de adjuntos y sin la nota para el modelo.
        assert_eq!(b.unread(&id), ["corrige esto".to_string(), with_image]);
        assert_eq!(back, b.unread(&id));
        // Primero se sabe que se detuvo; luego, qué vuelve a la caja.
        let kinds: Vec<Value> = b.events.lock().unwrap().iter().filter(|e| e["kind"] == "unread" || e["run"]["state"] == "stopped").map(|e| e["kind"].clone()).collect();
        assert_eq!(kinds[..2], ["runChanged", "unread"]);
        // Ya no está en la fila del motor: el siguiente mensaje va solo.
        b.say(&id, "otra cosa", PromptMode::Prompt).await;
        b.until("que lea lo nuevo", || b.read(&id).len() == 2).await;
        assert_eq!(b.read_texts(&id), ["uno", "otra cosa"]);
    });
}

#[test]
fn detener_y_seguir_junta_lo_que_falta_con_sus_imagenes() {
    block_on(async {
        let b = bench(|_| {});
        let id = b.working("uno").await;
        let with_image = b.say_with_image(&id, "mira", PromptMode::FollowUp).await;
        // Una ruta de fuera de la carpeta de adjuntos no se manda como imagen, aunque lo sea.
        let outside = b.dir.join("de-fuera.png");
        std::fs::write(&outside, b"\x89PNG\r\n\x1a\n").unwrap();
        let foreign = format!("y esta\n\n{HEAD}\n- {}", outside.display());
        b.say(&id, &foreign, PromptMode::FollowUp).await;
        b.stop(&id, true).await;
        b.until("que siga con lo que faltaba", || b.read(&id).len() == 2).await;
        b.state(&id, RunState::Working).await;
        assert_eq!(b.read(&id)[1], (format!("{with_image}\n\n{foreign}\n{NOTE_SEEN}"), 1));
        assert!(b.unread(&id).is_empty(), "nada vuelve a la caja: siguió con ello");
        // Sin nada en la fila, detener es detener.
        b.stop(&id, true).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!((b.run(&id).state, b.read(&id).len()), (RunState::Stopped, 2));
    });
}

/// Tampoco con un Claude Code viejo o trabado, que no suelta lo que tiene en su fila hasta que cierra el turno.
#[test]
fn seguir_no_pierde_su_lugar_en_la_cola() {
    block_on(async {
        for stuck in [false, true] {
            let b = bench(|c| c.max_active = 1);
            let id = b.working("uno").await;
            if stuck {
                b.engine(&id, json!({"haz": "aferrado"})).await;
            }
            b.say(&id, "dos", PromptMode::FollowUp).await;
            let other = b.start("otra tarea");
            b.stop(&id, true).await;
            b.until("que siga con lo que faltaba", || b.read_texts(&id) == ["uno", "dos"]).await;
            assert_eq!(b.run(&other).state, RunState::Queued);
            // Detener de verdad sí deja pasar a la que esperaba, y devuelve lo que no leyó.
            tokio::time::sleep(Duration::from_millis(50)).await;
            b.say(&id, "tres", PromptMode::FollowUp).await;
            assert_eq!(b.stop(&id, false).await, ["tres"]);
            assert_eq!(b.unread(&id), ["tres"], "aferrado: {stuck}");
            b.state(&other, RunState::Working).await;
        }
    });
}

#[test]
fn si_falla_el_turno_lo_no_leido_vuelve() {
    block_on(async {
        let b = bench(|_| {});
        let id = b.working("uno").await;
        b.say(&id, "dos", PromptMode::FollowUp).await;
        b.engine(&id, json!({"haz": "falla"})).await;
        b.state(&id, RunState::Failed).await;
        b.until("lo no leído", || !b.unread(&id).is_empty()).await;
        assert_eq!((b.unread(&id), b.resend(&id)), (vec!["dos".to_string()], false), "«Reintentar» sigue con lo que hacía, no con «dos»");
        b.say(&id, RETRY, PromptMode::Prompt).await;
        b.until("que lea lo nuevo", || b.read(&id).len() == 2).await;
        assert_eq!(b.read_texts(&id), ["uno", RETRY]);
    });
}

#[test]
fn si_el_vigilante_lo_cancela_lo_no_leido_vuelve() {
    block_on(async {
        for how in ["", "sordo", "aferrado"] {
            let b = bench(|c| {
                c.stall_timeout = Duration::from_millis(1200);
                c.reap_every = Duration::from_millis(100);
                c.cut_timeout = Duration::from_millis(400);
            });
            let id = b.working("uno").await;
            b.say(&id, "dos", PromptMode::Steer).await;
            b.engine(&id, json!({"haz": how})).await;
            b.state(&id, RunState::Failed).await;
            b.until("lo no leído", || !b.unread(&id).is_empty()).await;
            assert_eq!(b.unread(&id), ["dos"], "{how}");
        }
    });
}

#[test]
fn si_se_cae_y_se_recupera_lo_vuelve_a_recibir() {
    block_on(async {
        let b = bench(|_| {});
        let id = b.working("uno").await;
        let with_image = b.say_with_image(&id, "mira", PromptMode::FollowUp).await;
        b.say(&id, "corrige esto", PromptMode::Steer).await;
        b.pool.attach(&id);
        b.engine(&id, json!({"haz": "cae"})).await;
        b.until("que retome, con su fila", || b.read(&id).len() == 2 && b.queued(&id) == 2).await;
        for n in [3, 4] {
            b.engine(&id, json!({"haz": "termina"})).await;
            b.until("lo que faltaba", || b.read(&id).len() == n).await;
        }
        let read = b.read(&id);
        assert_eq!(read[1..3], [(RECOVERY_PROMPT.to_string(), 0), ("corrige esto".to_string(), 0)]);
        assert_eq!(read[3], (format!("{with_image}\n{NOTE_SEEN}"), 1));
        assert!(b.unread(&id).is_empty());
    });
}

#[test]
fn si_se_cae_y_ya_no_se_recupera_vuelve() {
    block_on(async {
        let b = bench(|c| c.recover_max = 0);
        let id = b.working("uno").await;
        b.say(&id, "dos", PromptMode::FollowUp).await;
        b.engine(&id, json!({"haz": "cae"})).await;
        b.state(&id, RunState::Failed).await;
        b.until("lo no leído", || !b.unread(&id).is_empty()).await;
        assert_eq!(b.unread(&id), ["dos"]);
    });
}

/// Se cae justo al recibir el mensaje: se le da otra vez el tuyo, no el de «continúa donde quedaste».
#[test]
fn si_se_cae_al_recibirlo_se_le_da_otra_vez() {
    block_on(async {
        let flag = std::env::temp_dir().join(format!("pilas-cae-{}", new_id("d")));
        let b = bench(|c| c.extra_env.push(("FALSO_CAE_CON".into(), flag.to_string_lossy().into_owned())));
        let id = b.start("uno");
        b.until("que lo lea el segundo proceso", || !b.read(&id).is_empty()).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!((b.read_texts(&id), b.run(&id).state), (vec!["uno".to_string()], RunState::Working));
        let _ = std::fs::remove_file(flag);
    });
}

/// Se cae mientras prepara tu mensaje, y ya le habías escrito otro: el primero se le da otra vez y el de atrás vuelve.
#[test]
fn si_se_cae_preparandolo_lo_de_atras_vuelve() {
    block_on(async {
        let b = bench(|_| {});
        let id = b.old_conversation("uno").await;
        b.engine(&id, json!({"haz": "tarda", "ms": 5000})).await;
        b.say(&id, "dos", PromptMode::Prompt).await;
        b.state(&id, RunState::Working).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        b.say(&id, "tres", PromptMode::FollowUp).await;
        b.engine(&id, json!({"haz": "cae"})).await;
        b.until("que lo lea el segundo proceso", || b.read_texts(&id) == ["uno", "dos"]).await;
        assert_eq!(b.unread(&id), ["tres"]);
    });
}

/// No contesta si aceptó tu mensaje: vuelve a ti y su proceso se cierra. Si no, lo leería después y otra vez cuando lo mandes.
#[test]
fn si_no_contesta_si_lo_acepto_vuelve_una_vez() {
    block_on(async {
        let b = bench(|c| c.accept_timeout = Duration::from_millis(400));
        let id = b.old_conversation("uno").await;
        b.engine(&id, json!({"haz": "tarda", "ms": 900})).await;
        b.say(&id, "dos", PromptMode::Prompt).await;
        b.state(&id, RunState::Failed).await;
        b.until("lo no leído", || !b.unread(&id).is_empty()).await;
        assert_eq!((b.unread(&id), b.resend(&id), b.pool.pid_of(&id)), (vec!["dos".to_string()], true, None));
        tokio::time::sleep(Duration::from_millis(800)).await;
        b.say(&id, "dos", PromptMode::Prompt).await;
        b.until("que lo lea", || b.read(&id).len() == 2).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!((b.read_texts(&id), b.unread(&id).len()), (vec!["uno".to_string(), "dos".to_string()], 1));
    });
}

#[test]
fn si_el_motor_no_lo_acepta_vuelve() {
    block_on(async {
        let b = bench(|_| {});
        let id = b.old_conversation("uno").await;
        // Despierta el proceso sin mandarle nada y rechaza lo que sigue.
        b.engine(&id, json!({"haz": "rechaza"})).await;
        b.say(&id, "dos", PromptMode::Prompt).await;
        b.state(&id, RunState::Failed).await;
        b.until("lo no leído", || !b.unread(&id).is_empty()).await;
        assert_eq!((b.unread(&id), b.resend(&id)), (vec!["dos".to_string()], true));
        // «Reintentar» es dárselo otra vez. Si tampoco lo acepta, no se repite en tu caja: ahí sigue.
        b.engine(&id, json!({"haz": "rechaza"})).await;
        b.say(&id, RETRY, PromptMode::Prompt).await;
        b.state(&id, RunState::Failed).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(b.unread(&id), ["dos"]);
        b.say(&id, RETRY, PromptMode::Prompt).await;
        b.until("que lo lea", || b.read_texts(&id) == ["uno", "dos"]).await;
        // Ya lo leyó: si falla después, se sigue desde donde iba.
        tokio::time::sleep(Duration::from_millis(50)).await;
        b.engine(&id, json!({"haz": "falla"})).await;
        b.state(&id, RunState::Failed).await;
        b.say(&id, RETRY, PromptMode::Prompt).await;
        b.until("que lo lea", || b.read_texts(&id) == ["uno", "dos", RETRY]).await;
    });
}

/// Sin nada conectado, el motor abre y no acepta lo primero: no hay conversación que seguir. Al retomarla le llega lo que
/// llevaba la primera vez (el objetivo, la tarea, sus notas), con lo que digas ahora.
#[test]
fn la_que_no_arranco_empieza_otra_vez() {
    block_on(async {
        let b = bench(|c| c.extra_env.push(("FALSO_RECHAZA".into(), "1".into())));
        let casa = b.db.project_create("Casa", "Que quede lista en enero.", None).unwrap();
        let model = Some(FAKE_MODEL.to_string());
        let new = NewTask { project_id: Some(casa.id.clone()), title: "Arreglar la puerta".into(), notes: "Rechina.".into(), ..Default::default() };
        let input = TaskRun { task_id: b.db.task_create(&new).unwrap().id, model: model.clone(), ..Default::default() };
        let planned = run_task(&b.db, &b.pool, input, None).unwrap().run;
        let input = QuickStart { project_id: Some(casa.id), message: "Pinta la sala".into(), model, ..Default::default() };
        let quick = quick_start(&b.db, &b.pool, &Subscribers::default(), input, false).unwrap().run;
        for (id, back) in [(&planned.id, vec![]), (&quick.id, vec!["Pinta la sala".to_string()])] {
            b.state(id, RunState::Failed).await;
            b.until("lo que vuelve", || b.unread(id) == back).await;
            assert_eq!(b.resend(id), !back.is_empty());
            // Se puede abrir, aunque el motor no haya creado su archivo.
            let file = b.run(id).session_file.unwrap();
            assert!(!Path::new(&file).exists() && read_conversation(&b.db, file).unwrap().messages.is_empty());
        }
        b.say(&planned.id, RETRY, PromptMode::Prompt).await;
        b.say(&quick.id, "Píntala de azul", PromptMode::Prompt).await;
        b.until("que lo lean", || b.read(&planned.id).len() + b.read(&quick.id).len() == 2).await;
        let goal = "Proyecto: Casa — Que quede lista en enero.";
        assert_eq!(b.read_texts(&planned.id), [format!("{goal}\nTarea: Arreglar la puerta\nNotas:\nRechina.\n\nTrabaja en esta tarea.")]);
        assert_eq!(b.read_texts(&quick.id), [format!("{goal}\n\nPíntala de azul")]);
        // Ya empezó: lo que sigue va tal cual. Y si su archivo desaparece, se dice.
        b.engine(&quick.id, json!({"haz": "termina"})).await;
        b.state(&quick.id, RunState::Review).await;
        b.say(&quick.id, "¿Quedó?", PromptMode::Prompt).await;
        b.until("que lo lea", || b.read(&quick.id).len() == 2).await;
        assert_eq!(b.read_texts(&quick.id)[1], "¿Quedó?");
        let file = b.run(&quick.id).session_file.unwrap();
        std::fs::remove_file(&file).unwrap();
        assert!(read_conversation(&b.db, file).is_err());
    });
}

#[test]
fn detener_una_que_esperaba_lugar_devuelve_tu_mensaje() {
    block_on(async {
        let b = bench(|c| c.max_active = 1);
        let old = b.old_conversation("uno").await;
        b.working("ocupa el lugar").await;
        // La continuaste: su mensaje vuelve. Con el botón de la conversación también: seguir con él sería no detenerla.
        for resume in [false, true] {
            b.events.lock().unwrap().clear();
            b.say(&old, "dos", PromptMode::Prompt).await;
            assert_eq!(b.run(&old).state, RunState::Queued);
            b.stop(&old, resume).await;
            assert_eq!((b.run(&old).state, b.unread(&old)), (RunState::Stopped, vec!["dos".to_string()]));
        }
        // De una tarea que ya tenías, sin nada escrito aquí: lo que iba a leer sigue en ella.
        let new = b.start("tarea nueva");
        b.stop(&new, false).await;
        assert_eq!((b.run(&new).state, b.unread(&new)), (RunState::Stopped, vec![]));
    });
}

/// El primer mensaje que escribes en Inicio, en «Nueva tarea» o en una tarea que nunca había corrido: solo está ahí.
#[test]
fn lo_primero_que_escribes_tambien_vuelve() {
    block_on(async {
        let b = bench(|c| c.max_active = 1);
        let casa = b.db.project_create("Casa", "Que quede lista en enero.", None).unwrap();
        b.working("ocupa el lugar").await;
        let png = || Some(vec![Attachment { name: "plano.png".into(), data: "iVBORw0KGgoAAAANSUhEUg==".into() }]);
        let model = Some(FAKE_MODEL.to_string());

        let input = QuickStart { project_id: Some(casa.id.clone()), message: "Pinta la sala\nde blanco".into(), attachments: png(), model: model.clone(), ..Default::default() };
        let quick = quick_start(&b.db, &b.pool, &Subscribers::default(), input, false).unwrap().run;
        let new = NewTask { project_id: Some(casa.id), title: "Arreglar la puerta".into(), notes: "Rechina.".into(), ..Default::default() };
        let task_id = b.db.task_create(&new).unwrap().id;
        let input = TaskRun { task_id, message: Some("Empieza por las bisagras".into()), attachments: png(), model, ..Default::default() };
        let planned = run_task(&b.db, &b.pool, input, None).unwrap().run;

        b.until("su título, del motor de este pool", || b.db.task_get(&quick.task_id).unwrap().unwrap().title == "Pintar la sala").await;
        for (run, typed) in [(quick, "Pinta la sala\nde blanco"), (planned, "Empieza por las bisagras")] {
            assert_eq!(b.run(&run.id).state, RunState::Queued);
            b.stop(&run.id, false).await;
            let back = b.unread(&run.id);
            assert!(b.resend(&run.id));
            assert!(back.len() == 1 && back[0].starts_with(&format!("{typed}\n\n{HEAD}\n- ")), "sin lo que Pilas le puso y con su adjunto: {back:?}");
        }
    });
}

#[test]
fn detener_mientras_arranca_devuelve_tu_mensaje() {
    block_on(async {
        let b = bench(|c| c.extra_env.push(("FALSO_ARRANQUE_MS".into(), "500".into())));
        let old = b.old_conversation("uno").await;
        b.say(&old, "dos", PromptMode::Prompt).await;
        assert_eq!(b.run(&old).state, RunState::Starting);
        b.stop(&old, false).await;
        let new = b.start("tarea nueva");
        b.stop(&new, false).await;
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert_eq!((b.run(&old).state, b.unread(&old)), (RunState::Stopped, vec!["dos".to_string()]));
        assert_eq!((b.run(&new).state, b.unread(&new)), (RunState::Stopped, vec![]));
        assert_eq!((b.read_texts(&old), b.read(&new).len()), (vec!["uno".to_string()], 0), "ya no les llega");
    });
}

/// Aunque el primer arranque siga a medias: el mensaje que detuviste no llega y el nuevo sí, una vez.
#[test]
fn escribir_otra_cosa_a_una_que_detuviste_mientras_arrancaba() {
    block_on(async {
        let b = bench(|c| c.extra_env.push(("FALSO_ARRANQUE_MS".into(), "500".into())));
        let id = b.old_conversation("uno").await;
        b.say(&id, "dos", PromptMode::Prompt).await;
        let stopping = b.stop_meanwhile(&id, false).await;
        b.say(&id, "tres", PromptMode::Prompt).await;
        assert_eq!(stopping.await.unwrap(), ["dos"]);
        b.until("que lea lo nuevo", || b.read(&id).len() == 2).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!((b.read_texts(&id), b.run(&id).state), (vec!["uno".to_string(), "tres".to_string()], RunState::Working));
        assert_eq!(b.unread(&id), ["dos"]);
    });
}

/// «Detenida» se dice al momento, y lo que escribes mientras el motor todavía cierra el turno espera a que acabe.
#[test]
fn lo_que_escribes_mientras_corta_espera_al_cierre() {
    block_on(async {
        let b = bench(|_| {});
        let id = b.working("uno").await;
        b.engine(&id, json!({"haz": "lento", "ms": 1500})).await;
        let t0 = Instant::now();
        let stopping = b.stop_meanwhile(&id, false).await;
        assert!(t0.elapsed() < Duration::from_millis(1000), "no esperó al motor");
        b.say(&id, "dos", PromptMode::Prompt).await;
        stopping.await.unwrap();
        b.until("que lea lo nuevo", || b.read(&id).len() == 2).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!((b.read_texts(&id), b.run(&id).state), (vec!["uno".to_string(), "dos".to_string()], RunState::Working));
    });
}

/// «Detener y seguir» y, mientras corta, otro Detener (en el celular, en «En marcha»): ya no sigue y lo que faltaba vuelve a ti.
#[test]
fn detener_otra_vez_mientras_corta_para_seguir() {
    block_on(async {
        let b = bench(|_| {});
        let id = b.working("uno").await;
        b.say(&id, "dos", PromptMode::FollowUp).await;
        b.engine(&id, json!({"haz": "lento", "ms": 600})).await;
        // Dos veces el mismo botón es un doble clic: sigue.
        let stopping = b.stop_meanwhile(&id, true).await;
        b.stop(&id, true).await;
        assert!(stopping.await.unwrap().is_empty());
        b.until("que siga con lo que faltaba", || b.read_texts(&id) == ["uno", "dos"]).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        b.say(&id, "tres", PromptMode::FollowUp).await;
        let stopping = b.stop_meanwhile(&id, true).await;
        b.stop(&id, false).await;
        assert_eq!(stopping.await.unwrap(), ["tres"]);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!((b.run(&id).state, b.read(&id).len(), b.unread(&id)), (RunState::Stopped, 2, vec!["tres".to_string()]));
    });
}

#[test]
fn forzar_devuelve_lo_que_no_habia_leido() {
    block_on(async {
        let b = bench(|_| {});
        let id = b.working("uno").await;
        b.say(&id, "dos", PromptMode::FollowUp).await;
        b.pool.force(&id).await.unwrap();
        b.until("lo no leído", || !b.unread(&id).is_empty()).await;
        assert_eq!((b.run(&id).state, b.unread(&id)), (RunState::Stopped, vec!["dos".to_string()]));
    });
}

/// Ni suelta su fila ni corta el turno: se cierra su proceso y lo siguiente va a otro, con la misma conversación.
#[test]
fn detener_a_un_motor_que_no_contesta() {
    block_on(async {
        let b = bench(|c| c.cut_timeout = Duration::from_millis(400));
        let id = b.working("uno").await;
        b.say(&id, "dos", PromptMode::FollowUp).await;
        b.engine(&id, json!({"haz": "sordo"})).await;
        assert_eq!(b.stop(&id, false).await, ["dos"], "lo último que dijo tener en su fila");
        assert_eq!(b.pool.pid_of(&id), None);
        b.say(&id, "tres", PromptMode::Prompt).await;
        b.until("que lea lo nuevo", || b.read(&id).len() == 2).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        // Con el botón de la conversación, sigue en el proceso nuevo.
        b.say(&id, "cuatro", PromptMode::FollowUp).await;
        b.engine(&id, json!({"haz": "sordo"})).await;
        assert!(b.stop(&id, true).await.is_empty());
        b.until("que siga con lo que faltaba", || b.read(&id).len() == 3).await;
        assert_eq!(b.read_texts(&id), ["uno", "tres", "cuatro"]);
    });
}

/// Dejó hasta de leer su entrada y le mandas algo que no cabe en el tubo (un texto pegado, una imagen): Detener contesta igual.
#[test]
fn detener_a_un_motor_congelado() {
    block_on(async {
        let b = bench(|c| c.cut_timeout = Duration::from_millis(400));
        let id = b.working("uno").await;
        b.engine(&id, json!({"haz": "congela"})).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let (pool, run) = (b.pool.clone(), id.clone());
        let said = tauri::async_runtime::spawn(async move { pool.prompt(&run, &"x".repeat(300_000), PromptMode::FollowUp).await });
        tokio::time::sleep(Duration::from_millis(200)).await;
        let stopped = tokio::time::timeout(Duration::from_secs(5), b.pool.stop(&id)).await;
        assert!(stopped.is_ok() && b.pool.pid_of(&id).is_none(), "contesta, con su proceso cerrado");
        assert!(said.await.unwrap().is_err(), "y el que se quedó a medias dice que no llegó");
        b.say(&id, "dos", PromptMode::Prompt).await;
        b.until("que lea lo nuevo", || b.read_texts(&id) == ["uno", "dos"]).await;
    });
}

/// Una corrida de rutina que detienes se cierra sin aviso; si le habías escrito algo y sigue con ello, sigue abierta.
#[test]
fn detener_una_corrida_de_rutina() {
    block_on(async {
        let b = bench(|_| {});
        let task = b.db.task_create(&NewTask { title: "Rutina".into(), source: Some("routine".into()), ..Default::default() }).unwrap();
        let run = NewRun { task_id: task.id, model: Some(FAKE_MODEL.into()), origin: Some("routine".into()), ..Default::default() };
        let id = b.pool.start(run, "uno", false).unwrap().id;
        b.until("que lo lea", || b.read(&id).len() == 1).await;
        b.say(&id, "dos", PromptMode::FollowUp).await;
        assert!(b.stop(&id, true).await.is_empty());
        b.until("que siga con lo que faltaba", || b.read(&id).len() == 2).await;
        assert_eq!(b.run(&id).state, RunState::Working);
        b.say(&id, "tres", PromptMode::FollowUp).await;
        assert_eq!(b.stop(&id, false).await, ["tres"]);
        assert_eq!(b.run(&id).state, RunState::Closed);
        b.until("su proceso apagado", || b.pool.pid_of(&id).is_none()).await;
    });
}

/// Cierras Pilas, o se va la luz, con algo que nadie leyó. El aviso lo dice y, al abrir esa conversación, vuelve a su caja una vez.
#[test]
fn lo_que_nadie_leyo_sobrevive_a_cerrar_pilas() {
    block_on(async {
        let mut b = bench(|c| c.max_active = 4);
        let (waiting, taking) = (b.old_conversation("uno").await, b.old_conversation("cinco").await);
        let (busy, idle, cutting) = (b.working("dos").await, b.working("tres").await, b.working("cuatro").await);
        b.engine(&taking, json!({"haz": "tarda", "ms": 5000})).await;
        b.say(&taking, "va en camino", PromptMode::Prompt).await;
        b.state(&taking, RunState::Working).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        b.say(&taking, "y esto detrás", PromptMode::FollowUp).await;
        let with_image = b.say_with_image(&busy, "mira", PromptMode::FollowUp).await;
        b.say(&busy, "corrige esto", PromptMode::Steer).await;
        b.say(&waiting, "cuando haya lugar", PromptMode::Prompt).await;
        b.say(&cutting, "sigue con esto", PromptMode::FollowUp).await;
        b.engine(&cutting, json!({"haz": "lento", "ms": 3000})).await;
        let stopping = b.stop_meanwhile(&cutting, true).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        // Ya está en la base antes de cerrar, así que tampoco se va con la luz.
        let kept = b.db.runs_unread().unwrap();
        b.pool.shutdown();
        stopping.await.unwrap();
        b.until("sus procesos apagados", || b.pool.live_count() == 0).await;
        tokio::time::sleep(Duration::from_millis(600)).await;
        assert_eq!((b.pool.live_count(), b.run(&cutting).state), (0, RunState::Queued), "con Pilas cerrándose ya nada empieza");
        assert_eq!((kept.len(), b.db.runs_unread().unwrap()), (4, kept));
        b.events.lock().unwrap().clear();
        b.pool = open(&b.db, &b.cfg, &b.events);
        let told = "Lo que no alcanzó a leer está en su caja: mándalo para continuar.";
        for (id, texts, next) in [
            (&busy, vec!["corrige esto", &with_image], told),
            (&waiting, vec!["cuando haya lugar"], told),
            (&cutting, vec!["sigue con esto"], told),
            (&taking, vec!["va en camino", "y esto detrás"], told),
            (&idle, vec![], "Escríbele para continuar."),
        ] {
            let notices = b.db.inbox_list(true, None).unwrap().into_iter().filter(|i| i.run_id.as_ref() == Some(id)).map(|i| i.body);
            assert_eq!(notices.collect::<Vec<_>>(), [format!("Se interrumpió porque Pilas se cerró. {next}")]);
            assert_eq!((b.run(id).state, b.unread(id).len()), (RunState::Stopped, 0), "todavía no la abres");
            for _ in 0..2 {
                b.pool.attach(id);
                b.pool.detach(id);
                assert_eq!(b.unread(id), texts);
            }
        }
        assert!(b.db.runs_unread().unwrap().is_empty());
    });
}

/// Le escribiste desde el celular y luego la abres en la ventana, que no vio cuando entró a la fila.
#[test]
fn al_abrirla_se_sabe_lo_que_falta_por_leer() {
    block_on(async {
        let b = bench(|_| {});
        let id = b.working("uno").await;
        b.say(&id, "dos", PromptMode::FollowUp).await;
        assert_eq!(b.queued(&id), 0);
        b.pool.attach(&id);
        assert_eq!(b.queued(&id), 1);
    });
}

/// Un mensaje con imagen volvió a la caja, cierras la conversación y lo mandas desde ahí: sigue en otra ejecución, con su imagen.
#[test]
fn lo_que_volvio_lleva_su_imagen_a_la_que_sigue() {
    block_on(async {
        let b = bench(|_| {});
        let id = b.working("uno").await;
        b.say_with_image(&id, "mira", PromptMode::FollowUp).await;
        let back = b.stop(&id, false).await.join("\n\n");
        let task_id = b.run(&id).task_id;
        move_task(&b.db, &b.pool, &task_id, TaskStatus::Done, None).unwrap();
        let input = TaskRun { task_id, message: Some(back.clone()), model: Some(FAKE_MODEL.into()), continue_last: true, ..Default::default() };
        let next = run_task(&b.db, &b.pool, input, None).unwrap().run.id;
        b.until("que lo lea", || b.read(&next).len() == 2).await;
        assert_eq!(b.read(&next)[1], (format!("{back}\n{NOTE_SEEN}"), 1));
    });
}

/// «Sin memoria» no se repasa por ningún camino, aunque su motor no la haya marcado en la conversación.
#[test]
fn una_tarea_sin_memoria_no_se_repasa() {
    block_on(async {
        let b = bench(|c| {
            c.retro = true;
            (c.retro_catch_up_after, c.tend_after) = (Duration::from_secs(3600), Duration::from_secs(3600));
        });
        let forget = |id: &str| b.db.task_update(&b.run(id).task_id, &TaskPatch { memory_off: Some(true), ..Default::default() }).unwrap();
        let reviewed = || std::fs::read_to_string(b.dir.join("agent/repasadas")).unwrap_or_default().lines().map(String::from).collect::<Vec<_>>();
        // Una se está repasando y otra hace cola cuando les apagas la memoria: la primera ya no sigue con lo que le faltaba.
        let long = b.old_conversation("uno").await;
        b.until("que la repase", || reviewed().len() == 1).await;
        let waiting = b.old_conversation("dos").await;
        b.until("que haga cola", || b.pool.retro_jobs().len() == 2).await;
        forget(&long);
        forget(&waiting);
        std::fs::write(b.dir.join("agent/contesta"), "").unwrap();
        b.until("la cola vacía", || b.pool.retro_jobs().is_empty()).await;
        let in_queue = reviewed().len();
        // Otra ya iba sin memoria: al terminar, en la puesta al día y con el botón.
        let quiet = b.working("tres").await;
        forget(&quiet);
        b.engine(&quiet, json!({"haz": "termina"})).await;
        b.state(&quiet, RunState::Review).await;
        b.pool.close(&quiet, true).unwrap();
        b.until("su proceso apagado", || b.pool.pid_of(&quiet).is_none()).await;
        b.until("la cola vacía", || b.pool.retro_jobs().is_empty()).await;
        let at_the_end = reviewed().len();
        let caught_up = b.pool.retro_catch_up();
        let button = b.pool.retro_now(&quiet);
        let refused = Err("esta tarea va sin memoria: su conversación no se repasa".into());
        assert_eq!((in_queue, at_the_end, caught_up, button), (1, 1, 0, refused), "repasadas en la cola y al terminar, puesta al día y botón");
        assert_eq!(reviewed(), [b.run(&long).session_file.unwrap()]);
        // La ventana sabe que ninguna sigue en cola, y por qué no se repasó.
        let omitted = |e: &&Value| e["kind"] == "retroChanged" && e["state"] == "done" && e["result"] == json!({"status": "omitida", "reason": "sin memoria"});
        b.until("que lo sepa la ventana", || b.events.lock().unwrap().iter().filter(omitted).count() == 3).await;
    });
}

/// Cerrar o archivar, y deshacer, con lo mismo que pide la ventana: vuelve como estaba, a su lugar y con sus avisos, también el de
/// la falla.
#[test]
fn deshacer_regresa_la_conversacion_con_sus_avisos() {
    block_on(async {
        let b = bench(|_| {});
        let mut wrong = Vec::new();
        for (end, state, status, notice) in [
            (json!({"haz": "termina", "texto": "¿Lo publico?"}), RunState::Review, TaskStatus::Review, "question"),
            (json!({"haz": "falla"}), RunState::Failed, TaskStatus::Doing, "failure"),
            (json!(null), RunState::Stopped, TaskStatus::Doing, ""),
        ] {
            for to in [TaskStatus::Done, TaskStatus::Archived] {
                let id = b.working("uno").await;
                let task = b.run(&id).task_id;
                let notices = || b.db.inbox_list(true, None).unwrap().into_iter().filter(|i| i.run_id.as_ref() == Some(&id)).map(|i| i.kind).collect::<String>();
                match state {
                    RunState::Stopped => drop(b.stop(&id, false).await),
                    _ => b.engine(&id, end.clone()).await,
                }
                b.until("cómo terminó y su aviso", || b.run(&id).state == state && notices() == notice).await;
                let place = b.db.task_move(&task, status, Some(0.5)).unwrap().position; // arriba de las demás
                if to == TaskStatus::Done && state == RunState::Review {
                    b.pool.close(&id, true).unwrap();
                } else {
                    move_task(&b.db, &b.pool, &task, to, None).unwrap();
                }
                assert_eq!((b.run(&id).state, notices()), (RunState::Closed, String::new()));
                if to == TaskStatus::Archived {
                    move_task(&b.db, &b.pool, &task, TaskStatus::Done, None).unwrap();
                }
                let (run, task) = b.pool.reopen(&id, Some(place)).unwrap();
                if (run.state, task.status, task.position, notices()) != (state, status, place, notice.to_string()) {
                    wrong.push(format!("{} y {}: volvió {}, su tarea en {} ({} en vez de {place}) y con «{}»", state.label(), to.label(), run.state.label(), task.status.label(), task.position, notices()));
                }
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    });
}

/// Lo mismo en una tarea sin conversación. La que ya estaba cerrada conserva la fecha en que se cerró.
#[test]
fn deshacer_regresa_la_tarea_a_su_lugar() {
    block_on(async {
        let b = bench(|_| {});
        let ids = ["primera", "segunda", "tercera"].map(|t| b.task(t));
        for id in &ids {
            b.db.task_move(id, TaskStatus::Next, None).unwrap();
        }
        let there_and_back = |to| {
            let before = b.db.task_get(&ids[0]).unwrap().unwrap();
            move_task(&b.db, &b.pool, &ids[0], to, None).unwrap();
            std::thread::sleep(Duration::from_millis(5));
            let after = move_task(&b.db, &b.pool, &ids[0], before.status, Some(before.position)).unwrap();
            assert_eq!((after.position, after.done_at), (before.position, before.done_at));
        };
        there_and_back(TaskStatus::Done);
        there_and_back(TaskStatus::Archived);
        move_task(&b.db, &b.pool, &ids[0], TaskStatus::Done, None).unwrap();
        there_and_back(TaskStatus::Archived);
    });
}

/// El aviso dice la pregunta con que terminó, por larga que sea la respuesta, y guarda sus opciones completas.
#[test]
fn el_aviso_dice_la_pregunta() {
    block_on(async {
        let b = bench(|_| {});
        let long = "Revisé los precios de esta semana y los apunté en la tabla de la carpeta. ".repeat(12);
        let options = "- Ágil | cuesta $3,500 menos (recomendada)\n- Del Valle | empacan ellos";
        let says = [
            format!("{long}\n\nQuedan dos.\n\n:::opciones ¿Cuál contrato?\n{options}\n:::"),
            format!("{long}\n\nYa está el borrador. **¿Lo mando hoy?** Dime y sale."),
            format!("{long}\n\n¿Por qué Ágil? Porque incluye el seguro."),
        ];
        let mut notices = Vec::new();
        for text in says {
            let id = b.working("cotiza").await;
            b.engine(&id, json!({"haz": "termina", "texto": text})).await;
            b.until("lo que dijo", || b.run(&id).summary.is_some()).await;
            tokio::time::sleep(Duration::from_millis(250)).await;
            let mine = b.db.inbox_list(true, None).unwrap().into_iter().find(|i| i.run_id.as_ref() == Some(&id));
            notices.push(mine.map(|i| (i.kind, i.body, serde_json::from_str::<Value>(&i.payload.unwrap_or("null".into())).unwrap())));
        }
        let opts = json!([{"label": "Ágil", "hint": "cuesta $3,500 menos", "rec": true}, {"label": "Del Valle", "hint": "empacan ellos", "rec": false}]);
        assert_eq!(
            notices,
            [
                Some(("question".to_string(), "Quedan dos. ¿Cuál contrato?".to_string(), json!({"question": "¿Cuál contrato?", "options": opts}))),
                Some(("question".to_string(), "Ya está el borrador. ¿Lo mando hoy? Dime y sale.".to_string(), json!({"question": "¿Lo mando hoy?", "options": []}))),
                None,
            ]
        );
    });
}
