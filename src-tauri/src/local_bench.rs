//! Dar de alta un modelo local midiendo en este equipo (Equipo › Modelos › «Dar de alta»; también
//! «Medir otra vez» de uno ya dado de alta).
//!
//! Cinco pasos, en un hilo aparte (la UI pregunta el estado con `local_enroll_status`):
//! 1. **De dónde viene**: quién lo publicó en Hugging Face (organización o cuenta personal: esta
//!    pregunta antes de seguir) y si la huella SHA-256 del archivo es la publicada.
//! 2. **Leer el archivo**: arquitectura, contexto de entrenamiento, plantilla (herramientas,
//!    razonamiento), lector de imágenes al lado, capas MTP.
//! 3. **Ajustes recomendados**: los que trae el GGUF (`general.sampling.*`) o el
//!    `generation_config.json` del modelo base; si no, los de llama.cpp.
//! 4. **Medir**: cuánto contexto cabe (memoria real de la GPU a dos tamaños) y cada aceleración que
//!    aplica (n-gramas, MTP del propio archivo a 1–3 por paso, el borrador que tiene o que tuvo —a su
//!    profundidad y, si escribe lo mismo, a 3 y a 7—), comparando el texto con el de sin acelerar en modo
//!    determinista: solo se elige una que escribe lo mismo (o difiere únicamente donde dos tokens eran casi
//!    igual de probables). Sin acelerar y cada aceleración se comparan en la primera vuelta de un servidor
//!    recién abierto: en la segunda, con la pregunta ya leída, algunos modelos (Qwen4) redondean distinto.
//! 5. **Una tarea corta**: pide usar una herramienta y responder con lo que devolvió.
//!
//! Los que corren en un motor para ellos solos no comparan aceleraciones: se encienden como van a correr y se mide
//! cuánto ocupan y qué tan rápido escriben (`measure_as_it_runs`). Son los recomendados de Splash
//! (`local_get::DE_SPLASH`, `run_splash`) y, en Windows, las familias en las que Strata le gana a llama.cpp
//! (`local_strata::familia`, `run_strata`).
//!
//! Mientras mide, ningún otro modelo local corre (toma el mismo turno que las pruebas de agentes y
//! descarga lo que tenga el router): un solo modelo pesado a la vez.

use std::{
    collections::{BTreeMap, VecDeque},
    io::{BufReader, Read},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::gguf::{read_gguf, shards, GgufInfo};
use crate::local::{global, http, origin_of, thinking_from_template, LocalModel, Medicion, Prueba, Thinking, NIVELES};
use crate::local_strata;

// ───────────────────────────── Estado que ve la UI ─────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub titulo: String,
    /// `espera`, `corriendo`, `ok`, `aviso`, `error`, `pregunta`.
    pub estado: String,
    pub detalle: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    pub ruta: String,
    pub nombre: String,
    /// El id del registro si es «Medir otra vez».
    pub remide: Option<String>,
    /// `corriendo`, `pregunta`, `error`, `listo`, `detenido`.
    pub estado: String,
    pub pasos: Vec<Step>,
    /// Lo medido hasta ahora (crece mientras mide).
    pub pruebas: Vec<Prueba>,
    /// Lo que se daría de alta.
    pub propuesta: Option<LocalModel>,
    pub inicio: u64,
}

struct Job {
    view: Mutex<JobView>,
    stop: AtomicBool,
    answer: Mutex<Option<bool>>,
}

static JOB: Mutex<Option<Arc<Job>>> = Mutex::new(None);
static MEASURING: AtomicBool = AtomicBool::new(false);

/// Un modelo se está midiendo (para «Ahora»).
pub fn measuring() -> Option<String> {
    if !MEASURING.load(Ordering::SeqCst) {
        return None;
    }
    current().map(|j| j.view.lock().unwrap_or_else(|p| p.into_inner()).nombre.clone())
}

fn current() -> Option<Arc<Job>> {
    JOB.lock().unwrap_or_else(|p| p.into_inner()).clone()
}

pub fn status() -> Option<JobView> {
    current().map(|j| j.view.lock().unwrap_or_else(|p| p.into_inner()).clone())
}

const TITLES: [&str; 5] = ["De dónde viene", "Leer el archivo", "Ajustes recomendados", "Medir en tu equipo", "Una tarea corta"];

impl Job {
    fn set(&self, i: usize, estado: &str, detalle: Option<String>) {
        let mut v = self.view.lock().unwrap_or_else(|p| p.into_inner());
        v.pasos[i].estado = estado.into();
        if detalle.is_some() || estado == "corriendo" {
            v.pasos[i].detalle = detalle;
        }
    }
    fn state(&self, s: &str) {
        self.view.lock().unwrap_or_else(|p| p.into_inner()).estado = s.into();
    }
    fn push(&self, p: Prueba) {
        self.view.lock().unwrap_or_else(|p| p.into_inner()).pruebas.push(p);
    }
    fn stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }
    fn check(&self) -> Result<(), String> {
        if self.stopped() {
            Err("detenido".into())
        } else {
            Ok(())
        }
    }
    /// Espera la respuesta de la UI («Seguir de todos modos» / «Mejor no»).
    fn ask(&self, i: usize, question: String) -> Result<bool, String> {
        self.set(i, "pregunta", Some(question));
        self.state("pregunta");
        loop {
            self.check()?;
            if let Some(a) = self.answer.lock().unwrap_or_else(|p| p.into_inner()).take() {
                self.state("corriendo");
                return Ok(a);
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

// ───────────────────────────── Comandos ─────────────────────────────

/// Empieza a dar de alta `ruta` (un GGUF encontrado) o a medir otra vez el modelo `remeasure`.
#[tauri::command]
pub fn local_enroll(pool: tauri::State<'_, Arc<crate::pool::Pool>>, ruta: Option<String>, remeasure: Option<String>) -> Result<JobView, String> {
    let engine = global().ok_or("el motor local no está listo")?;
    if engine.exe().is_none() {
        return Err("falta el motor de Pilas: descárgalo primero".into());
    }
    if let Some(j) = current() {
        let v = j.view.lock().unwrap_or_else(|p| p.into_inner()).clone();
        if matches!(v.estado.as_str(), "corriendo" | "pregunta") {
            return Err(format!("ya se está midiendo {}", v.nombre));
        }
    }
    let (path, existing) = match (&ruta, &remeasure) {
        (_, Some(id)) => {
            let m = engine.registry().modelos.into_iter().find(|m| &m.id == id).ok_or_else(|| format!("{id} no está dado de alta"))?;
            (PathBuf::from(&m.archivo), Some(m))
        }
        (Some(r), None) => (PathBuf::from(r), None),
        _ => return Err("falta el archivo".into()),
    };
    if !path.is_file() {
        return Err(format!("no encuentro {}", path.display()));
    }
    let nombre = existing.as_ref().map(|m| m.nombre.clone()).unwrap_or_else(|| crate::local_found::model_name(&path, read_gguf(&path).ok().as_ref()));
    let job = Arc::new(Job {
        view: Mutex::new(JobView {
            ruta: path.to_string_lossy().into_owned(),
            nombre,
            remide: existing.as_ref().map(|m| m.id.clone()),
            estado: "corriendo".into(),
            pasos: TITLES.iter().map(|t| Step { titulo: (*t).into(), estado: "espera".into(), detalle: None }).collect(),
            pruebas: vec![],
            propuesta: None,
            inicio: chrono::Utc::now().timestamp_millis() as u64,
        }),
        stop: AtomicBool::new(false),
        answer: Mutex::new(None),
    });
    *JOB.lock().unwrap_or_else(|p| p.into_inner()) = Some(job.clone());
    let pool = pool.inner().clone();
    let view = job.view.lock().unwrap_or_else(|p| p.into_inner()).clone();
    std::thread::spawn(move || {
        let result = run_in_its_engine(&job, &pool, &path, existing);
        MEASURING.store(false, Ordering::SeqCst);
        match result {
            Ok(()) => job.state("listo"),
            Err(e) if job.stopped() => {
                let _ = e;
                job.state("detenido")
            }
            Err(e) => {
                let mut v = job.view.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(s) = v.pasos.iter_mut().find(|s| matches!(s.estado.as_str(), "corriendo" | "pregunta")) {
                    s.estado = "error".into();
                    s.detalle = Some(e);
                } else if let Some(s) = v.pasos.iter_mut().rev().find(|s| s.estado != "espera") {
                    s.estado = "error".into();
                    s.detalle = Some(e);
                }
                v.estado = "error".into();
            }
        }
    });
    Ok(view)
}

#[tauri::command]
pub fn local_enroll_status() -> Option<JobView> {
    status()
}

#[tauri::command]
pub fn local_enroll_answer(go_on: bool) -> Result<(), String> {
    let j = current().ok_or("no hay nada midiéndose")?;
    *j.answer.lock().unwrap_or_else(|p| p.into_inner()) = Some(go_on);
    Ok(())
}

/// Detiene lo que esté midiendo, o (si ya terminó) olvida el resultado.
#[tauri::command]
pub fn local_enroll_stop() {
    if let Some(j) = current() {
        j.stop.store(true, Ordering::SeqCst);
        let done = !matches!(j.view.lock().unwrap_or_else(|p| p.into_inner()).estado.as_str(), "corriendo" | "pregunta");
        if done {
            *JOB.lock().unwrap_or_else(|p| p.into_inner()) = None;
        }
    }
}

/// Guarda la propuesta en el registro («Dar de alta» / «Guardar la medición»).
#[tauri::command]
pub async fn local_enroll_accept() -> Result<String, String> {
    let j = current().ok_or("no hay nada medido")?;
    let model = j.view.lock().unwrap_or_else(|p| p.into_inner()).propuesta.clone().ok_or("todavía no termina de medir")?;
    let engine = global().ok_or("el motor local no está listo")?;
    let id = model.id.clone();
    tauri::async_runtime::spawn_blocking(move || engine.add(model)).await.map_err(|e| e.to_string())??;
    *JOB.lock().unwrap_or_else(|p| p.into_inner()) = None;
    Ok(id)
}

// ───────────────────────────── El trabajo ─────────────────────────────

fn slug(name: &str, taken: &[String]) -> String {
    let mut s: String = name.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' { c } else { '-' }).collect();
    while s.contains("--") {
        s = s.replace("--", "-");
    }
    let base = s.trim_matches('-').chars().take(48).collect::<String>();
    let base = if base.is_empty() { "modelo".to_string() } else { base };
    let mut id = base.clone();
    let mut n = 2;
    while taken.contains(&id) {
        id = format!("{base}-{n}");
        n += 1;
    }
    id
}

fn gb(mb: u64) -> String {
    format!("{:.1} GB", mb as f64 / 1024.0)
}

/// En Splash si es uno de sus recomendados y en Strata si es de las familias que ahí rinden más. Uno que ya está dado
/// de alta se mide otra vez en el motor que tiene.
fn run_in_its_engine(job: &Job, pool: &Arc<crate::pool::Pool>, path: &Path, existing: Option<LocalModel>) -> Result<(), String> {
    let splash = if crate::local::splash_ok() && existing.as_ref().is_none_or(|m| m.in_splash()) { crate::local_get::de_splash(path) } else { None };
    let strata = if local_strata::here() && existing.as_ref().is_none_or(|m| m.in_strata()) { local_strata::familia(read_gguf(path)?.architecture.as_deref()) } else { None };
    match (splash, strata, existing) {
        (Some(r), _, existing) => run_splash(job, pool, path, existing, r),
        (_, Some(f), existing) => run_strata(job, pool, path, existing, f),
        (_, _, Some(m)) if m.in_splash() => Err("faltan archivos de este modelo (el modelo o su acelerador): descárgalo otra vez".into()),
        (_, _, existing) => run(job, pool, path, existing),
    }
}

fn run(job: &Job, pool: &Arc<crate::pool::Pool>, path: &Path, existing: Option<LocalModel>) -> Result<(), String> {
    let engine = global().ok_or("el motor local no está listo")?;
    let exe = engine.exe().ok_or("falta el motor")?;
    let files = shards(path);

    // 1. De dónde viene
    job.set(0, "corriendo", Some("preguntando a Hugging Face quién lo publicó…".into()));
    if existing.is_some() {
        job.set(0, "ok", Some("ya está dado de alta".into()));
    } else {
        origin_step(job, &files)?;
    }
    job.check()?;

    // 2. Leer el archivo
    job.set(1, "corriendo", Some("leyendo la cabecera del GGUF…".into()));
    let info = read_gguf(path)?;
    let template = info.chat_template.clone().ok_or("el archivo no trae plantilla de chat: no sirve para conversar")?;
    let thinking = existing.as_ref().map(|m| crate::local::thinking_for(m, Some(&template))).unwrap_or_else(|| thinking_from_template(&template));
    let tools = template.contains("tool");
    let projector = existing.as_ref().and_then(|m| m.proyector.clone()).or_else(|| sibling_projector(path));
    let train = info.context_length.unwrap_or(4096);
    let mut facts = vec![];
    facts.push(info.architecture.clone().unwrap_or_else(|| "arquitectura desconocida".into()));
    if let Some(s) = &info.size_label {
        facts.push(format!("{s} parámetros"));
    }
    facts.push(format!("aprendió con {}K de contexto", train / 1024));
    facts.push(if tools { "su plantilla sabe usar herramientas".into() } else { "su plantilla no menciona herramientas".into() });
    let thinks = facts.len();
    facts.push(match thinking {
        Thinking::None => "no razona aparte".into(),
        Thinking::ReasoningEffort => "razona aparte, por niveles".into(),
        _ => "razona aparte (se puede apagar)".to_string(),
    });
    facts.push(if projector.is_some() { "lee imágenes".into() } else { "sin imágenes".into() });
    if info.mtp_layers.is_some_and(|n| n > 0) {
        facts.push("trae capas MTP".into());
    }
    job.set(1, "ok", Some(facts.join(" · ")));
    job.check()?;

    // 3. Ajustes recomendados
    job.set(2, "corriendo", Some("buscando los ajustes que recomienda quien lo hizo…".into()));
    let (sampling, source) = match &existing {
        Some(m) => (m.ajustes.iter().filter(|(k, _)| matches!(k.as_str(), "temp" | "top-p" | "top-k" | "min-p")).map(|(k, v)| (k.clone(), v.clone())).collect(), "los que ya tenía".to_string()),
        None => recommended_sampling(&info),
    };
    let shown: Vec<String> = sampling.iter().map(|(k, v)| format!("{} {}", label(k), crate::local::ini_value(v))).collect();
    job.set(2, "ok", Some(format!("{} ({source})", if shown.is_empty() { "los de llama.cpp".into() } else { shown.join(" · ") })));
    job.check()?;

    // 4. Medir: primero el turno de modelo local (nadie más usa la GPU mientras).
    job.set(3, "corriendo", Some("esperando el turno: un modelo local a la vez…".into()));
    let file_mb = files.iter().map(|f| crate::gguf::in_memory_bytes(f)).sum::<u64>() * 11 / 10 >> 20;
    let _turn = take_turn(job, pool, &engine, file_mb)?;
    let _ = engine.unload_all();
    wait_commit(job, file_mb)?;
    // Lo que la GPU puede usar: dedicada + la compartida que Windows le deja (memoria unificada); en Mac,
    // el tope de Metal (platform/macos.rs). Los 16 GB solo si el sistema no lo dice.
    let total_mb = crate::gpumem::main_gpu().map(|g| g.dedicated_mb + g.shared_mb).or_else(crate::gpumem::dedicated_total_mb).unwrap_or(16 * 1024);
    // Lo que se le deja a un modelo: 3/4 de la memoria de la GPU (el resto, para el sistema y lo que
    // corra a la par; con memoria unificada, pasarse congela el equipo).
    let budget = total_mb * 3 / 4;
    let mut base = Base {
        exe,
        model: path.to_path_buf(),
        projector: projector.clone(),
        adapter: existing.as_ref().and_then(|m| m.adaptador.clone()),
        thinking,
        niveles: None,
    };
    let log_dir = std::env::temp_dir();

    // Contexto: memoria a 8K y a 32K → cuánto cuesta cada token de contexto → el más grande que cabe.
    let c_small = 8192.min(train as u32);
    let c_ref = 32768.min(train as u32);
    job.set(3, "corriendo", Some(format!("cargando el modelo para medir cuánto ocupa ({}K de contexto)…", c_small / 1024)));
    let m_small = {
        let s = Server::start(&base, c_small, &BTreeMap::new(), None, &log_dir, job)?;
        if thinking != Thinking::None && template.contains("reasoning_effort") {
            base.niveles = s.effort_levels();
            if let Some(n) = &base.niveles {
                let named: Vec<&str> = n.iter().map(String::as_str).filter(|x| *x != "none").collect();
                let range = format!("de «{}» a «{}»", named.first().unwrap_or(&"none"), named.last().unwrap_or(&"none"));
                facts[thinks] = if crate::local::always_thinks(thinking, Some(n)) { format!("siempre razona: {range}") } else { format!("razona aparte: {range} (se puede apagar)") };
                job.set(1, "ok", Some(facts.join(" · ")));
            }
        }
        s.memory_mb()
    };
    job.check()?;
    job.set(3, "corriendo", Some(format!("sin acelerar, {}K de contexto: escribiendo dos veces 3 respuestas de prueba…", c_ref / 1024)));
    let ref_server = Server::start(&base, c_ref, &BTreeMap::new(), None, &log_dir, job)?;
    let m_ref = ref_server.memory_mb();
    // La referencia con la que se juzga cada aceleración es la primera vuelta de un servidor recién abierto,
    // como la de cada aceleración. En la segunda vuelta la pregunta ya está leída y algunos modelos redondean
    // distinto (Qwen4 cambia una respuesta donde dudaba 0.78: sin acelerar no pasaba su propia prueba; con
    // `"cache_prompt": false` pasa igual). Pedir probabilidades no cambia el texto, pero baja la rapidez
    // medida (un 10 %): la de escribir sale de la segunda vuelta, sin ellas; la de leer, de la primera,
    // porque la segunda reutiliza lo leído.
    let ref_probs = ref_server.generate(job, true)?;
    let ref_run = ref_server.generate(job, false)?;
    drop(ref_server);
    job.push(Prueba { nombre: format!("Sin acelerar · {}K", c_ref / 1024), escribe: Some(ref_run.speed), memoria_mb: Some(m_ref), texto: "referencia".into(), contexto: Some(c_ref), ..Default::default() });
    let per_token = (m_ref.saturating_sub(m_small)) as f64 / (c_ref.saturating_sub(c_small)).max(1) as f64;
    let mut context = c_ref;
    for c in [131072u32, 65536] {
        if c <= c_ref || c as u64 > train {
            continue;
        }
        let predicted = m_ref as f64 + per_token * (c - c_ref) as f64;
        if predicted <= budget as f64 {
            context = c;
            break;
        }
        job.push(Prueba { nombre: format!("Contexto de {}K", c / 1024), escribe: None, memoria_mb: Some(predicted as u64), texto: "no_cabe".into(), nota: Some(format!("necesitaría unos {} de {}", gb(predicted as u64), gb(total_mb))), contexto: Some(c), ..Default::default() });
    }
    job.check()?;

    // La referencia al contexto elegido (con probabilidades, para juzgar las diferencias).
    let (reference, base_speed, base_mem, read_speed) = if context != c_ref {
        job.set(3, "corriendo", Some(format!("sin acelerar, {}K de contexto…", context / 1024)));
        let s = Server::start(&base, context, &BTreeMap::new(), None, &log_dir, job)?;
        let mem = s.memory_mb();
        if mem > budget {
            return Err(format!("con {}K de contexto ocupa {}: no deja memoria para {}", context / 1024, gb(mem), crate::platform::NAME));
        }
        let probs = s.generate(job, true)?;
        let r = s.generate(job, false)?;
        let read = probs.read;
        // Contra la primera vuelta de 32K: la segunda redondea distinto.
        job.push(Prueba { nombre: format!("Contexto de {}K", context / 1024), escribe: Some(r.speed), memoria_mb: Some(mem), texto: compare_with_probs(&ref_probs, &probs), contexto: Some(context), ..Default::default() });
        (probs, r.speed, mem, read)
    } else {
        let read = ref_probs.read;
        (ref_probs, ref_run.speed, m_ref, read)
    };

    // Aceleraciones que aplican a este modelo.
    let mut candidates: Vec<(String, BTreeMap<String, Value>, Option<String>)> = vec![];
    candidates.push(("n-gramas".into(), crate::local_adjust::ngram_args(), None));
    if info.mtp_layers.is_some_and(|n| n > 0) {
        for n in 1..=3 {
            candidates.push((format!("MTP, {n} por paso"), crate::local_adjust::mtp_args(n), None));
        }
    }
    if let Some(m) = &existing {
        if let Some((draft, a)) = draft_to_try(m) {
            candidates.push(("Borrador".into(), a, Some(draft)));
        }
    }
    let mut best: (String, BTreeMap<String, Value>, Option<String>, f64, u64) = ("Sin acelerar".into(), BTreeMap::new(), None, base_speed, base_mem);
    let mut queue: VecDeque<_> = candidates.into();
    while let Some((name, args, draft)) = queue.pop_front() {
        job.check()?;
        job.set(3, "corriendo", Some(format!("probando {name}…")));
        // Las n-gramas proponen a partir de lo que el servidor ya leyó: en la segunda vuelta su caché tiene
        // la respuesta anterior y aciertan de más (Qwen4: 50 → 62 → 110 t/s; `cache_prompt: false` no la
        // limpia). Su rapidez se mide en un servidor recién abierto; los borradores no dependen de eso.
        let reopen = args.get("spec-type").and_then(Value::as_str).is_some_and(|t| t.contains("ngram"));
        let start = || Server::start(&base, context, &args, draft.as_deref(), &log_dir, job);
        let (mem, probs, r) = match two_passes(reopen, start, Server::memory_mb, |s, probs| s.generate(job, probs))? {
            Ok(measured) => measured,
            Err(e) => {
                if job.stopped() {
                    return Err(e);
                }
                job.push(did_not_open(name, &e, args, draft));
                continue;
            }
        };
        let verdict = compare_with_probs(&reference, &probs);
        let ok = matches!(verdict.as_str(), "identico" | "empate");
        let nota = (!ok).then(|| "escribe distinto: se descarta".to_string());
        job.push(Prueba { nombre: name.clone(), escribe: Some(r.speed), memoria_mb: Some(mem), texto: verdict, nota, contexto: Some(context), ajustes: Some(args.clone()), borrador: draft.clone(), ..Default::default() });
        // Con el borrador aceptado, otras dos profundidades: la que más rinde depende del borrador y del equipo
        // (DFlash2 propone como máximo 7). Cada una se juzga por su texto y solo desplaza a la elegida si es
        // 5 % más rápida.
        if ok && name == "Borrador" {
            let n = args.get("spec-draft-n-max").and_then(Value::as_u64).unwrap_or(0);
            for other in [3u64, 7] {
                if other != n {
                    let mut a = args.clone();
                    a.insert("spec-draft-n-max".into(), json!(other));
                    queue.push_back((format!("Borrador, {other} por paso"), a, draft.clone()));
                }
            }
        }
        if ok && r.speed > best.3 * 1.05 && mem <= budget {
            best = (name, args, draft, r.speed, mem);
        }
    }
    drop(reference);
    // Marca la elegida en la tabla.
    {
        let mut v = job.view.lock().unwrap_or_else(|p| p.into_inner());
        let chosen = if best.0 == "Sin acelerar" { if context != c_ref { format!("Contexto de {}K", context / 1024) } else { format!("Sin acelerar · {}K", c_ref / 1024) } } else { best.0.clone() };
        for p in v.pruebas.iter_mut() {
            p.elegida = p.nombre == chosen;
        }
    }
    let gain = if best.0 != "Sin acelerar" { ((best.3 / base_speed - 1.0) * 100.0).round() as i64 } else { 0 };
    job.set(
        3,
        "ok",
        Some(if best.0 == "Sin acelerar" {
            format!("{}K de contexto · sin aceleración que le gane sin cambiar el texto · escribe {:.0} t/s · {}", context / 1024, best.3, gb(best.4))
        } else {
            format!("{}K de contexto · {}: {:.0} t/s ({gain:+}% sin cambiar el texto) · {}", context / 1024, best.0, best.3, gb(best.4))
        }),
    );
    job.check()?;

    // 5. Una tarea corta con herramientas.
    job.set(4, "corriendo", Some("pidiéndole que use una herramienta y responda con lo que devolvió…".into()));
    let server = Server::start(&base, context, &best.1, best.2.as_deref(), &log_dir, job)?;
    let t0 = Instant::now();
    let tool = server.tool_test();
    drop(server);
    match tool {
        Ok(()) => job.set(4, "ok", Some(format!("usó la herramienta y respondió bien · {:.0} s", t0.elapsed().as_secs_f64()))),
        Err(e) => job.set(4, "aviso", Some(format!("{e}: para tareas con herramientas no conviene; para conversar sí"))),
    }

    // Propuesta.
    let taken: Vec<String> = engine.registry().modelos.iter().map(|m| m.id.clone()).filter(|id| existing.as_ref().is_none_or(|m| &m.id != id)).collect();
    let nombre = job.view.lock().unwrap_or_else(|p| p.into_inner()).nombre.clone();
    let mut ajustes: BTreeMap<String, Value> = existing.as_ref().map(|m| m.ajustes.iter().filter(|(k, _)| !k.starts_with("spec-")).map(|(k, v)| (k.clone(), v.clone())).collect()).unwrap_or_default();
    ajustes.extend(sampling);
    ajustes.extend(best.1.clone());
    let resumen = if best.0 == "Sin acelerar" {
        format!("Ninguna aceleración le ganó sin cambiar lo que escribe: corre sin acelerar a {:.0} t/s con {}K de contexto.", best.3, context / 1024)
    } else {
        format!("Con {} escribe {:.0} t/s, {gain} % más rápido que sin acelerar y con el mismo texto; caben {}K de contexto.", best.0, best.3, context / 1024)
    };
    let pruebas = job.view.lock().unwrap_or_else(|p| p.into_inner()).pruebas.clone();
    let model = LocalModel {
        id: existing.as_ref().map(|m| m.id.clone()).unwrap_or_else(|| slug(&nombre, &taken)),
        nombre,
        archivo: path.to_string_lossy().replace('\\', "/"),
        proyector: projector.map(|p| p.replace('\\', "/")),
        adaptador: existing.as_ref().and_then(|m| m.adaptador.clone()),
        motor: None,
        borrador: best.2.clone(),
        contexto: context,
        ajustes,
        pensamiento: existing.as_ref().map(|m| m.pensamiento.clone()).unwrap_or_else(|| "auto".into()),
        niveles: base.niveles.clone(),
        medido: None,
        alta: existing.as_ref().and_then(|m| m.alta.clone()).or_else(|| Some(chrono::Local::now().format("%Y-%m-%d").to_string())),
        medicion: Some(Medicion {
            fecha: chrono::Local::now().format("%Y-%m-%d").to_string(),
            motor: engine.activo("llama").name.clone(),
            escribe: Some((best.3 * 10.0).round() / 10.0),
            lee: Some(read_speed.round()),
            memoria_mb: Some(best.4),
            pruebas,
            resumen: Some(resumen),
        }),
        // Medir otra vez deja el modelo como se midió: lo ajustado a mano se descarta.
        medido_con: None,
        ajustado: None,
    };
    job.view.lock().unwrap_or_else(|p| p.into_inner()).propuesta = Some(model);
    Ok(())
}

/// Dar de alta (o medir otra vez) uno de los recomendados que corren en Splash.
fn run_splash(job: &Job, pool: &Arc<crate::pool::Pool>, path: &Path, existing: Option<LocalModel>, r: &crate::local_get::Recomendado) -> Result<(), String> {
    let engine = global().ok_or("el motor local no está listo")?;
    engine.exe().ok_or("falta el motor")?;
    let conf = r.splash.as_ref().ok_or("no corre en Splash")?;
    let modelos = crate::local_get::carpeta_de(path).ok_or("no encuentro la carpeta de modelos")?;

    job.set(0, "corriendo", Some("comprobando la huella de cada archivo…".into()));
    crate::local_get::comprobar(modelos, r, &job.stop, &|n| job.set(0, "corriendo", Some(format!("comprobando la huella de {n}…"))))?;
    job.set(0, "ok", Some(format!("{}: los archivos que Pilas recomienda, con su huella SHA-256 correcta", r.org)));
    job.check()?;

    job.set(1, "corriendo", Some("leyendo la cabecera del GGUF…".into()));
    let info = read_gguf(path)?;
    let template = info.chat_template.clone().ok_or("el archivo no trae plantilla de chat: no sirve para conversar")?;
    let taken: Vec<String> = engine.registry().modelos.iter().map(|m| m.id.clone()).collect();
    let mut model = LocalModel {
        id: existing.as_ref().map(|m| m.id.clone()).unwrap_or_else(|| slug(r.nombre, &taken)),
        nombre: existing.as_ref().map(|m| m.nombre.clone()).unwrap_or_else(|| r.nombre.into()),
        archivo: path.to_string_lossy().into_owned(),
        motor: Some("splash".into()),
        proyector: Some(path.with_file_name(conf.imagenes).to_string_lossy().into_owned()),
        borrador: Some(modelos.join(conf.borrador).to_string_lossy().into_owned()),
        contexto: conf.contexto.min(info.context_length.unwrap_or(u64::MAX).min(u32::MAX as u64) as u32),
        ajustes: conf.muestreo.iter().map(|(k, v)| (k.to_string(), if v.fract() == 0.0 && *k == "top-k" { json!(*v as i64) } else { json!(v) })).collect(),
        pensamiento: "auto".into(),
        niveles: Some(conf.niveles.iter().map(|n| n.to_string()).collect()),
        alta: existing.as_ref().and_then(|m| m.alta.clone()).or_else(|| Some(today())),
        ..Default::default()
    };
    let thinking = crate::local::thinking_for(&model, Some(&template));
    let range = format!("de «{}» a «{}»", conf.niveles[0], conf.niveles[conf.niveles.len() - 1]);
    let facts = [
        info.architecture.clone().unwrap_or_else(|| "arquitectura desconocida".into()),
        format!("aprendió con {}K de contexto", info.context_length.unwrap_or(0) / 1024),
        format!("siempre razona: {range}"), // trae niveles con nombre: apagarlo no se ofrece (local.rs › always_thinks)
        if model.proyector.is_some() { "lee imágenes".into() } else { "sin imágenes".into() },
    ];
    job.set(1, "ok", Some(facts.join(" · ")));

    let shown: Vec<String> = model.ajustes.iter().map(|(k, v)| format!("{} {}", label(k), crate::local::ini_value(v))).collect();
    job.set(2, "ok", Some(format!("{} (los de quien lo hizo)", shown.join(" · "))));

    let own = OwnEngine { motor: engine.activo("splash").name.clone(), corto: "Splash", acelera: Some("DFlash2"), aviso: "encendiendo Splash; la primera vez prepara el modelo y puede tardar unos 4 minutos…" };
    model.medicion = Some(measure_as_it_runs(job, pool, &model, thinking, r.memoria_gb as u64 * 1024, &own, |port| {
        Ok(crate::local::splash_command(&model, thinking != Thinking::None, &engine.activo("splash"), engine.engines_dir(), port, ""))
    })?);
    job.view.lock().unwrap_or_else(|p| p.into_inner()).propuesta = Some(model);
    Ok(())
}

/// Dar de alta (o medir otra vez) uno de los que corren en Strata. Sus imágenes y su acelerador son archivos `.strata`
/// al lado del modelo; si no están, corre sin ellos.
fn run_strata(job: &Job, pool: &Arc<crate::pool::Pool>, path: &Path, existing: Option<LocalModel>, f: &'static local_strata::Familia) -> Result<(), String> {
    let engine = global().ok_or("el motor local no está listo")?;
    if existing.is_some() {
        job.set(0, "ok", Some("ya está dado de alta".into()));
    } else {
        job.set(0, "corriendo", Some("preguntando a Hugging Face quién lo publicó…".into()));
        origin_step(job, &shards(path))?;
    }
    job.check()?;

    job.set(1, "corriendo", Some("leyendo la cabecera del GGUF…".into()));
    let info = read_gguf(path)?;
    let template = info.chat_template.clone().ok_or("el archivo no trae plantilla de chat: no sirve para conversar")?;
    let (proyector, borrador) = local_strata::al_lado(path);
    let train = info.context_length.unwrap_or(4096);
    let nombre = job.view.lock().unwrap_or_else(|p| p.into_inner()).nombre.clone();
    let taken: Vec<String> = engine.registry().modelos.iter().map(|m| m.id.clone()).collect();
    let (sampling, source) = match &existing {
        Some(m) => (m.ajustes.clone(), "los que ya tenía".to_string()),
        None => recommended_sampling(&info),
    };
    let text = |p: &Path| p.to_string_lossy().replace('\\', "/");
    let mut model = LocalModel {
        id: existing.as_ref().map(|m| m.id.clone()).unwrap_or_else(|| slug(&nombre, &taken)),
        nombre,
        archivo: text(path),
        motor: Some("strata".into()),
        proyector: existing.as_ref().and_then(|m| m.proyector.clone()).or(proyector.as_deref().map(text)),
        borrador: existing.as_ref().and_then(|m| m.borrador.clone()).or(borrador.as_deref().map(text)),
        contexto: existing.as_ref().map(|m| m.contexto).unwrap_or(f.contexto).min(train.min(u32::MAX as u64) as u32),
        ajustes: sampling,
        pensamiento: existing.as_ref().map(|m| m.pensamiento.clone()).unwrap_or_else(|| "auto".into()),
        niveles: Some(f.niveles.iter().map(|n| n.to_string()).collect()),
        alta: existing.as_ref().and_then(|m| m.alta.clone()).or_else(|| Some(today())),
        ..Default::default()
    };
    let thinking = crate::local::thinking_for(&model, Some(&template));
    let named: Vec<&str> = f.niveles.iter().copied().filter(|n| *n != "none").collect();
    let range = format!("de «{}» a «{}»", named[0], named[named.len() - 1]);
    let facts = [
        format!("{}, que en este equipo rinde más con Strata", f.arch),
        format!("aprendió con {}K de contexto", train / 1024),
        if f.niveles.contains(&"none") { format!("razona aparte: {range} (se puede apagar)") } else { format!("siempre razona: {range}") },
        if model.proyector.is_some() { "lee imágenes".into() } else { "sin imágenes".into() },
        if model.borrador.is_some() { format!("trae su acelerador ({})", f.acelera) } else { "sin acelerador".into() },
    ];
    job.set(1, "ok", Some(facts.join(" · ")));
    let shown: Vec<String> = model.ajustes.iter().map(|(k, v)| format!("{} {}", label(k), crate::local::ini_value(v))).collect();
    job.set(2, "ok", Some(format!("{} ({source})", if shown.is_empty() { "los de Strata".into() } else { shown.join(" · ") })));
    job.check()?;

    fetch_strata(job, &engine, f)?;

    // Lo que ya se le midió, o lo que pesa.
    let need = existing.as_ref().and_then(|m| m.medicion.as_ref()?.memoria_mb).unwrap_or_else(|| shards(path).iter().map(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)).sum::<u64>() >> 20);
    let own = OwnEngine { motor: engine.activo(local_strata::CONTROL).name.clone(), corto: "Strata", acelera: local_strata::acelera(&model, Some(f.arch)), aviso: "encendiendo Strata y cargando el modelo…" };
    model.medicion = Some(measure_as_it_runs(job, pool, &model, thinking, need, &own, |port| {
        let file = std::env::temp_dir().join(format!("pilas-medir-{port}.json"));
        let [control, motor] = engine.piezas(f);
        let c = local_strata::config(&model, f, &control, &motor, thinking != Thinking::None, engine.engines_dir(), &file.with_extension("log"));
        local_strata::write_config(&file, &c)?;
        Ok(local_strata::command(engine.engines_dir(), &control, &file, &c, port, ""))
    })?);
    job.view.lock().unwrap_or_else(|p| p.into_inner()).propuesta = Some(model);
    Ok(())
}

/// Las piezas de Strata que falten: como las publica una cuenta personal, antes de bajarlas se pregunta.
fn fetch_strata(job: &Job, engine: &Arc<crate::local::LocalEngine>, f: &'static local_strata::Familia) -> Result<(), String> {
    let piezas = engine.piezas(f);
    let falta = || crate::local::first_bad(engine.engines_dir(), &piezas).is_some();
    if !falta() {
        return Ok(());
    }
    let go = job.ask(3, format!("Falta su motor, {}. Es código abierto y lo publica Niko1221 en GitHub, una cuenta personal. Pesa menos de 1 GB; antes de usarlo, Pilas comprueba su huella SHA-256 y lo revisa con Defender.", engine.activo(local_strata::CONTROL).name))?;
    if !go {
        return Err("no se dio de alta: le falta su motor".into());
    }
    crate::local::start_download(engine.clone(), piezas.to_vec());
    loop {
        job.check()?;
        let Some(d) = crate::local::local_engine_status() else { break };
        match d.estado.as_str() {
            "error" => return Err(d.detalle),
            "listo" => break,
            _ => {
                let mb = if d.hecho_mb > 0 { format!(" {}{} MB", d.hecho_mb, d.total_mb.map(|t| format!(" de {t}")).unwrap_or_default()) } else { String::new() };
                job.set(3, "corriendo", Some(format!("{}{mb}", d.detalle)));
            }
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    if falta() {
        return Err("su motor no quedó completo: inténtalo otra vez".into());
    }
    Ok(())
}

/// Un motor que atiende un solo modelo, y cómo se cuenta lo que se midió en él.
struct OwnEngine {
    /// El nombre del motor con el que se midió (el que se usa: `local.rs`).
    motor: String,
    corto: &'static str,
    acelera: Option<&'static str>,
    aviso: &'static str,
}

/// Pasos 4 y 5 de un modelo con motor propio: lo enciende como va a correr, mide memoria y rapidez y le pide una tarea
/// corta. `command` recibe el puerto y da el comando y sus variables.
fn measure_as_it_runs(job: &Job, pool: &Arc<crate::pool::Pool>, model: &LocalModel, thinking: Thinking, need_mb: u64, own: &OwnEngine, command: impl FnOnce(&str) -> Result<(Vec<String>, BTreeMap<String, String>), String>) -> Result<Medicion, String> {
    let engine = global().ok_or("el motor local no está listo")?;
    job.set(3, "corriendo", Some("esperando el turno: un modelo local a la vez…".into()));
    let _turn = take_turn(job, pool, &engine, need_mb)?;
    let _ = engine.unload_all();
    job.set(3, "corriendo", Some(own.aviso.into()));
    let t0 = Instant::now();
    let port = crate::embed::free_port().ok_or("no hay un puerto libre")?;
    let (args, env) = command(&port.to_string())?;
    let mut cmd = Command::new(&args[0]);
    cmd.args(&args[1..]).envs(env);
    let effort = match (&model.niveles, thinking) {
        (Some(n), Thinking::ReasoningEffort) if !n.is_empty() => n[0].clone(),
        _ => "none".into(),
    };
    let server = Server::launch(cmd, port, thinking, effort, &std::env::temp_dir(), job, false)?;
    let took = t0.elapsed().as_secs();
    job.set(3, "corriendo", Some(format!("encendió en {took} s; escribiendo 3 respuestas de prueba…")));
    let result = server.generate(job, false)?;
    let mem = server.memory_mb();
    let con = own.acelera.map(|a| format!(" con {a}")).unwrap_or_default();
    job.push(Prueba { nombre: format!("{}{con} · {}K", own.corto, model.contexto / 1024), escribe: Some(result.speed), memoria_mb: Some(mem), texto: "sin_comparar".into(), contexto: Some(model.contexto), elegida: true, ..Default::default() });
    job.set(3, "ok", Some(format!("{}K de contexto · escribe {:.0} t/s · {}", model.contexto / 1024, result.speed, gb(mem))));
    job.check()?;

    job.set(4, "corriendo", Some("pidiéndole que use una herramienta y responda con lo que devolvió…".into()));
    let t0 = Instant::now();
    match server.tool_test() {
        Ok(()) => job.set(4, "ok", Some(format!("usó la herramienta y respondió bien · {:.0} s", t0.elapsed().as_secs_f64()))),
        Err(e) => job.set(4, "aviso", Some(format!("{e}: para tareas con herramientas no conviene; para conversar sí"))),
    }
    drop(server);

    let acelerado = own.acelera.map(|_| (" con su acelerador", " No se comparó con correrlo sin acelerar.")).unwrap_or_default();
    Ok(Medicion {
        fecha: today(),
        motor: own.motor.clone(),
        escribe: Some((result.speed * 10.0).round() / 10.0),
        lee: Some(result.read.round()),
        memoria_mb: Some(mem),
        pruebas: job.view.lock().unwrap_or_else(|p| p.into_inner()).pruebas.clone(),
        resumen: Some(format!("Corre en {}{}: escribe {:.0} t/s con {}K de contexto.{}", own.corto, acelerado.0, result.speed, model.contexto / 1024, acelerado.1)),
    })
}

fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

/// Espera el turno de modelo local: que quepa y que ninguna tarea ni prueba use otro.
fn take_turn(job: &Job, pool: &Arc<crate::pool::Pool>, engine: &crate::local::LocalEngine, need_mb: u64) -> Result<Turn, String> {
    if let Some(e) = never_fits(need_mb, crate::local::gpu_room_mb()) {
        return Err(e);
    }
    loop {
        job.check()?;
        let users = pool.local_users();
        if let Some(free) = engine.gpu_free_mb().filter(|free| *free < need_mb) {
            job.set(3, "corriendo", Some(format!("esperando lugar en la GPU: otro programa la ocupa ({} libres; para medir hacen falta unos {})…", gb(free), gb(need_mb))));
            std::thread::sleep(Duration::from_secs(3));
            continue;
        }
        if users.is_empty() && crate::agents::take_local_test() {
            MEASURING.store(true, Ordering::SeqCst);
            return Ok(Turn(pool.clone()));
        }
        let who = users.first().map(|u| format!("«{}»", u.title)).unwrap_or_else(|| "una prueba de agente".into());
        job.set(3, "corriendo", Some(format!("esperando a que termine {who} (un modelo local a la vez)…")));
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// El borrador que hay que probar y sus ajustes `spec-*`: el que tiene el modelo, o el que tuvo. Si una medición anterior
/// lo descartó o no pudo abrirlo, «Medir otra vez» vuelve a probarlo con lo que anotó su renglón de aquella medición.
fn draft_to_try(m: &LocalModel) -> Option<(String, BTreeMap<String, Value>)> {
    let spec = |a: &BTreeMap<String, Value>| a.iter().filter(|(k, _)| k.starts_with("spec-")).map(|(k, v)| (k.clone(), v.clone())).collect::<BTreeMap<_, _>>();
    let (draft, mut a) = match &m.borrador {
        Some(d) => (d.clone(), spec(&m.ajustes)),
        None => {
            let had = m.medicion.as_ref()?.pruebas.iter().find(|p| p.borrador.is_some())?;
            (had.borrador.clone()?, had.ajustes.as_ref().map(spec).unwrap_or_default())
        }
    };
    a.entry("spec-type".into()).or_insert(json!("draft"));
    Some((draft, a))
}

/// El renglón de una aceleración que no abrió. Guarda con qué se intentó: pudo faltar memoria solo en ese momento, y sin
/// eso `draft_to_try` no sabría qué borrador volver a probar.
fn did_not_open(name: String, why: &str, args: BTreeMap<String, Value>, draft: Option<String>) -> Prueba {
    Prueba { nombre: name, texto: "no_hay".into(), nota: Some(short(why)), ajustes: Some(args), borrador: draft, ..Default::default() }
}

/// Las dos vueltas de una aceleración: memoria, respuestas de la primera (con probabilidades, para comparar token por token
/// con la referencia, que también es una primera vuelta) y de la segunda (sin ellas: pedirlas baja un 10 % la rapidez).
/// `reopen`: la segunda, en otro servidor recién abierto. `Ok(Err(…))`: alguno no abrió; se descarta esta aceleración y lo
/// ya medido sigue valiendo.
#[allow(clippy::type_complexity)]
fn two_passes<S>(reopen: bool, start: impl Fn() -> Result<S, String>, memory: impl Fn(&S) -> u64, generate: impl Fn(&S, bool) -> Result<RunResult, String>) -> Result<Result<(u64, RunResult, RunResult), String>, String> {
    let mut server = match start() {
        Ok(s) => s,
        Err(e) => return Ok(Err(e)),
    };
    let mem = memory(&server);
    let probs = generate(&server, true)?;
    if reopen {
        // Primero se cierra: dos a la vez no caben.
        drop(server);
        server = match start() {
            Ok(s) => s,
            Err(e) => return Ok(Err(e)),
        };
    }
    let speed = generate(&server, false)?;
    Ok(Ok((mem, probs, speed)))
}

/// Por qué no tiene caso esperar: ni con la GPU desocupada cabría (`room_mb`; `None` = no se sabe).
fn never_fits(need_mb: u64, room_mb: Option<u64>) -> Option<String> {
    let room = room_mb.filter(|room| need_mb > *room)?;
    Some(format!("no cabe en este equipo: necesita unos {} y la GPU, desocupada, le deja {} a un modelo. Prueba una versión más comprimida", gb(need_mb), gb(room)))
}

/// Lo que se le deja a Windows por repartir al cargar un modelo (lo mismo que pide bench/motores/banco.mjs).
const COMMIT_ROOM_MB: u64 = 8 * 1024;
/// Con menos que esto mientras carga, se apaga: la ventana de Pilas ya se congeló con 0 (31 dic, Flash-Next de 39 GB).
const COMMIT_MIN_MB: u64 = 2 * 1024;

/// Por qué no se carga un modelo de `need_mb` con `free_mb` por repartir (`None` = sí se puede, o no se sabe).
fn commit_short(need_mb: u64, free_mb: Option<u64>) -> Option<String> {
    let free = free_mb.filter(|free| *free < need_mb + COMMIT_ROOM_MB)?;
    Some(format!("no lo cargo porque {name} se quedaría sin memoria y Pilas podría congelarse: con su margen hacen falta {} y quedan {} (RAM más archivo de paginación). Cierra programas, amplía el archivo de paginación o prueba una versión más comprimida", gb(need_mb + COMMIT_ROOM_MB), gb(free), name = crate::platform::NAME))
}

/// Revisa `commit_short`, con unos segundos para que se suelte el modelo que se acaba de descargar.
fn wait_commit(job: &Job, need_mb: u64) -> Result<(), String> {
    let t0 = Instant::now();
    while let Some(e) = commit_short(need_mb, crate::gpumem::commit_free_mb()) {
        job.check()?;
        if t0.elapsed() > Duration::from_secs(15) {
            return Err(e);
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    Ok(())
}

/// Suelta el turno de modelo local al terminar (también si falla o se detiene).
struct Turn(Arc<crate::pool::Pool>);

impl Drop for Turn {
    fn drop(&mut self) {
        MEASURING.store(false, Ordering::SeqCst);
        crate::agents::release_local_test(&self.0);
    }
}

/// 75395 → «75,395».
fn thousands(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

fn short(e: &str) -> String {
    e.lines().next().unwrap_or(e).chars().take(140).collect()
}

fn label(k: &str) -> &str {
    match k {
        "temp" => "temperatura",
        "top-p" => "top-p",
        "top-k" => "top-k",
        "min-p" => "min-p",
        other => other,
    }
}

fn sibling_projector(path: &Path) -> Option<String> {
    let dir = path.parent()?;
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.to_lowercase().contains("mmproj") && n.to_lowercase().ends_with(".gguf"))).collect();
    v.sort_by_key(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(u64::MAX));
    v.into_iter().next().map(|p| p.to_string_lossy().into_owned())
}

// ── Paso 1 ──

fn origin_step(job: &Job, files: &[PathBuf]) -> Result<(), String> {
    let Some((org, repo)) = origin_of(&files[0]) else {
        let go = job.ask(0, "Su carpeta no dice quién lo publicó (en la de Pilas, los modelos van en «publicador/repositorio»). Pilas solo carga sus pesos (no corre código suyo).".into())?;
        if !go {
            return Err("no se dio de alta".into());
        }
        job.set(0, "aviso", Some("origen desconocido · seguiste de todos modos".into()));
        return Ok(());
    };
    let publisher = crate::local_found::ask_hf(&org);
    let mut detail = vec![];
    match &publisher {
        Some(p) if p.tipo == "organizacion" => detail.push(format!("{org}: organización en Hugging Face{}", p.modelos.map(|n| format!(", {} modelos", thousands(n))).unwrap_or_default())),
        Some(p) => {
            let desde = p.desde.clone().map(|d| format!(" desde {d}")).unwrap_or_default();
            let n = p.modelos.map(|n| format!(", {} modelos publicados", thousands(n))).unwrap_or_default();
            let go = job.ask(0, format!("{org} es una cuenta personal de Hugging Face{desde}{n}, sin organización detrás. Pilas solo carga sus pesos (no corre código suyo), pero no hay quién responda por el archivo."))?;
            if !go {
                return Err("no se dio de alta".into());
            }
            detail.push(format!("{org}: cuenta personal{desde} · seguiste de todos modos"));
        }
        None => {
            let go = job.ask(0, format!("No pude confirmar en Hugging Face quién es {org} (sin conexión o ya no existe)."))?;
            if !go {
                return Err("no se dio de alta".into());
            }
            detail.push(format!("{org}: sin confirmar"));
        }
    }
    job.set(0, "corriendo", Some(format!("{} · comparando la huella del archivo con la publicada…", detail.join(" · "))));
    // Huellas publicadas (LFS) de los archivos del repositorio.
    let tree = crate::local_found::curl_json(&format!("https://huggingface.co/api/models/{org}/{repo}/tree/main?recursive=1"));
    let published: BTreeMap<String, String> = match &tree {
        Some((200, Value::Array(list))) => list
            .iter()
            .filter_map(|e| Some((e.get("path")?.as_str()?.rsplit('/').next()?.to_string(), e.pointer("/lfs/oid")?.as_str()?.to_string())))
            .collect(),
        _ => BTreeMap::new(),
    };
    if published.is_empty() {
        detail.push(format!("no encontré {org}/{repo} en Hugging Face: no se pudo comprobar la huella"));
        job.set(0, "aviso", Some(detail.join(" · ")));
        return Ok(());
    }
    let total: u64 = files.iter().map(|f| std::fs::metadata(f).map(|m| m.len()).unwrap_or(0)).sum();
    let mut done = 0u64;
    for f in files {
        let name = f.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let Some(want) = published.get(name) else {
            detail.push(format!("{name} no está en {org}/{repo}: no se pudo comprobar"));
            job.set(0, "aviso", Some(detail.join(" · ")));
            return Ok(());
        };
        let got = sha256_file(f, job, &mut done, total, &detail.join(" · "))?;
        if &got != want {
            return Err(format!("{name} no es el que publicó {org}: su huella SHA-256 no coincide. No lo des de alta."));
        }
    }
    detail.push("huella SHA-256 igual a la publicada".into());
    job.set(0, "ok", Some(detail.join(" · ")));
    Ok(())
}

fn sha256_file(path: &Path, job: &Job, done: &mut u64, total: u64, prefix: &str) -> Result<String, String> {
    let f = std::fs::File::open(path).map_err(|e| format!("no pude abrir {}: {e}", path.display()))?;
    let mut r = BufReader::with_capacity(4 << 20, f);
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 4 << 20];
    let mut last = Instant::now();
    loop {
        let n = r.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
        *done += n as u64;
        if last.elapsed() > Duration::from_millis(500) {
            job.check()?;
            job.set(0, "corriendo", Some(format!("{prefix} · comprobando la huella: {} de {}", gb(*done >> 20), gb(total >> 20))));
            last = Instant::now();
        }
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

// ── Paso 3 ──

fn recommended_sampling(info: &GgufInfo) -> (BTreeMap<String, Value>, String) {
    let mut m = BTreeMap::new();
    if let Some(t) = info.sampling_temp {
        m.insert("temp".to_string(), json!(round2(t as f64)));
    }
    if let Some(p) = info.sampling_top_p {
        m.insert("top-p".to_string(), json!(round2(p as f64)));
    }
    if let Some(k) = info.sampling_top_k {
        m.insert("top-k".to_string(), json!(k));
    }
    if let Some(p) = info.sampling_min_p {
        m.insert("min-p".to_string(), json!((p as f64 * 10_000.0).round() / 10_000.0));
    }
    if !m.is_empty() {
        return (m, "vienen en el archivo".into());
    }
    if let Some(repo) = info.base_repo.as_deref().and_then(|u| u.strip_prefix("https://huggingface.co/")) {
        if let Some((200, v)) = crate::local_found::curl_json(&format!("https://huggingface.co/{repo}/resolve/main/generation_config.json")) {
            for (k, key) in [("temperature", "temp"), ("top_p", "top-p"), ("top_k", "top-k"), ("min_p", "min-p")] {
                if let Some(x) = v.get(k).filter(|x| x.is_number()) {
                    m.insert(key.to_string(), x.clone());
                }
            }
            if !m.is_empty() {
                return (m, format!("de {repo}"));
            }
        }
    }
    (m, "no publica recomendados: los de llama.cpp".into())
}

fn round2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

// ── Paso 4: un llama-server de un solo modelo ──

struct Base {
    exe: PathBuf,
    model: PathBuf,
    projector: Option<String>,
    adapter: Option<String>,
    thinking: Thinking,
    /// Los niveles que acepta su plantilla (`Server::effort_levels`).
    niveles: Option<Vec<String>>,
}

struct Server {
    child: Child,
    port: u16,
    thinking: Thinking,
    /// El razonamiento más bajo que acepta: `none`, o el primero de sus niveles.
    effort: String,
}

impl Drop for Server {
    fn drop(&mut self) {
        // Splash y Strata abren su motor en otro proceso: se van los dos.
        crate::platform::kill_tree_std(&mut self.child);
        let _ = self.child.wait();
    }
}

/// Lo que escribió en las respuestas de prueba.
struct RunResult {
    speed: f64,
    read: f64,
    /// Por respuesta: lo que razonó y lo que contestó.
    texts: Vec<[String; 2]>,
    /// Por respuesta: (texto de cada token, diferencia de logprob entre el 1.º y el 2.º).
    tokens: Vec<Vec<(String, f64)>>,
}

const PROMPTS: [&str; 3] = [
    "Agrega validación de entradas y comentarios breves en español a este archivo. Devuelve el archivo completo, sin explicar nada más.\n\n```js\nexport function total(items) {\n  let sum = 0;\n  for (const item of items) {\n    sum += item.precio * item.cantidad;\n  }\n  return Math.round(sum * 100) / 100;\n}\n\nexport function descuento(total, codigo) {\n  if (codigo === \"HOLA10\") return total * 0.9;\n  if (codigo === \"HOLA20\") return total * 0.8;\n  return total;\n}\n\nexport function envio(total, destino) {\n  if (destino === \"local\") return total >= 500 ? 0 : 49;\n  if (destino === \"nacional\") return total >= 1000 ? 0 : 129;\n  return 349;\n}\n\nexport function resumen(items, codigo, destino) {\n  const t = total(items);\n  const d = descuento(t, codigo);\n  const e = envio(d, destino);\n  return { subtotal: t, conDescuento: d, envio: e, total: d + e };\n}\n```",
    "Explica en cinco viñetas qué es una condición de carrera y cómo evitarla en Node.js.",
    "Escribe una función de Python que agrupe una lista de palabras por sus anagramas, con dos pruebas usando assert.",
];

impl Server {
    fn start(base: &Base, ctx: u32, args: &BTreeMap<String, Value>, draft: Option<&str>, log_dir: &Path, job: &Job) -> Result<Server, String> {
        let port = crate::embed::free_port().ok_or("no hay un puerto libre")?;
        let mut cmd = Command::new(&base.exe);
        cmd.arg("-m").arg(&base.model).args(["-c", &ctx.to_string(), "-ngl", "99", "-fa", "on", "-np", "1", "--jinja", "--host", "127.0.0.1", "--port", &port.to_string(), "--no-webui"]);
        if let Some(p) = &base.projector {
            cmd.arg("--mmproj").arg(p);
        }
        if let Some(a) = &base.adapter {
            cmd.arg("--lora").arg(a);
        }
        if let Some(d) = draft {
            cmd.arg("-md").arg(d).args(["-ngld", "99"]);
        }
        for (k, v) in args {
            cmd.arg(format!("--{k}")).arg(crate::local::ini_value(v));
        }
        cmd.current_dir(base.exe.parent().unwrap_or(Path::new(".")));
        let effort = base.niveles.as_ref().and_then(|n| n.first().cloned()).unwrap_or_else(|| "none".into());
        Self::launch(cmd, port, base.thinking, effort, log_dir, job, true)
    }

    /// Enciende `cmd` y espera a que conteste. `guard`: lo apaga si deja a Windows sin memoria mientras carga.
    fn launch(mut cmd: Command, port: u16, thinking: Thinking, effort: String, log_dir: &Path, job: &Job, guard: bool) -> Result<Server, String> {
        let log = std::fs::File::create(log_dir.join(format!("pilas-medir-{port}.log"))).map_err(|e| e.to_string())?;
        let log2 = log.try_clone().map_err(|e| e.to_string())?;
        cmd.stdin(Stdio::null()).stdout(Stdio::from(log)).stderr(Stdio::from(log2));
        crate::platform::prepare_std(&mut cmd);
        let child = cmd.spawn().map_err(|e| format!("no pude lanzar el motor: {e}"))?;
        crate::platform::tie_std(&child);
        let mut s = Server { child, port, thinking, effort };
        let t0 = Instant::now();
        loop {
            if job.stopped() {
                return Err("detenido".into());
            }
            if let Ok(Some(status)) = s.child.try_wait() {
                let tail = std::fs::read_to_string(log_dir.join(format!("pilas-medir-{port}.log"))).unwrap_or_default();
                let why = why_failed(&tail);
                return Err(format!("el motor no pudo cargarlo (código {:?}){}", status.code(), if why.is_empty() { String::new() } else { format!(": {why}") }));
            }
            if let Ok((200, _)) = http(port, "", "GET", "/health", None, Duration::from_secs(2)) {
                break;
            }
            if t0.elapsed() > Duration::from_secs(600) {
                return Err("el modelo tardó más de 10 min en cargar".into());
            }
            if let Some(free) = crate::gpumem::commit_free_mb().filter(|free| guard && *free < COMMIT_MIN_MB) {
                return Err(format!("detuve la carga: dejaba a {} con {} de memoria por repartir, y así se congelan los programas. Prueba una versión más comprimida", crate::platform::NAME, gb(free)));
            }
            std::thread::sleep(Duration::from_millis(400));
        }
        Ok(s)
    }

    fn memory_mb(&self) -> u64 {
        let pid = self.child.id();
        let mut all = crate::local::descendants(pid);
        all.push(pid);
        crate::gpumem::usage_mb(&all).map(|(d, s)| d + s).unwrap_or(0)
    }

    fn kwargs(&self) -> Value {
        match self.thinking {
            Thinking::Qwen | Thinking::EnableThinking => json!({ "enable_thinking": false }),
            Thinking::ReasoningEffort => json!({ "reasoning_effort": self.effort }),
            Thinking::None => json!({}),
        }
    }

    /// Qué niveles de `reasoning_effort` acepta su plantilla: se le pide armar un mensaje con cada uno (no
    /// genera nada). `None` si no revisa el nivel, porque entonces los acepta todos.
    fn effort_levels(&self) -> Option<Vec<String>> {
        let accepts = |n: &str| {
            let body = json!({ "messages": [{ "role": "user", "content": "hola" }], "chat_template_kwargs": { "reasoning_effort": n } }).to_string();
            http(self.port, "", "POST", "/apply-template", Some(&body), Duration::from_secs(20)).is_ok_and(|(code, _)| code == 200)
        };
        if accepts("pilas-no-existe") {
            return None;
        }
        let ok: Vec<String> = NIVELES.iter().filter(|n| accepts(n)).map(|n| n.to_string()).collect();
        (!ok.is_empty()).then_some(ok)
    }

    fn chat(&self, body: Value, timeout: Duration) -> Result<Value, String> {
        let (code, text) = http(self.port, "", "POST", "/v1/chat/completions", Some(&body.to_string()), timeout)?;
        if code != 200 {
            return Err(format!("el motor respondió {code}: {}", short(&text)));
        }
        serde_json::from_str(&text).map_err(|e| e.to_string())
    }

    /// Las tres respuestas de prueba en modo determinista.
    fn generate(&self, job: &Job, probs: bool) -> Result<RunResult, String> {
        let (mut gen_n, mut gen_ms, mut read) = (0.0, 0.0, 0.0);
        let mut texts = vec![];
        let mut tokens = vec![];
        for (i, p) in PROMPTS.iter().enumerate() {
            job.check()?;
            let mut body = json!({
                "messages": [{ "role": "user", "content": p }],
                "max_tokens": 256, "temperature": 0, "top_k": 1, "seed": 7,
                "chat_template_kwargs": self.kwargs(),
            });
            if probs {
                body["logprobs"] = json!(true);
                body["top_logprobs"] = json!(2);
            }
            let v = self.chat(body, Duration::from_secs(600))?;
            let part = |k: &str| v.pointer(&format!("/choices/0/message/{k}")).and_then(Value::as_str).unwrap_or("").to_string();
            let text = [part("reasoning_content"), part("content")];
            gen_n += v.pointer("/timings/predicted_n").and_then(Value::as_f64).unwrap_or(0.0);
            gen_ms += v.pointer("/timings/predicted_ms").and_then(Value::as_f64).unwrap_or(0.0);
            if i == 0 {
                read = v.pointer("/timings/prompt_per_second").and_then(Value::as_f64).unwrap_or(0.0);
            }
            if probs {
                let list = v.pointer("/choices/0/logprobs/content").and_then(Value::as_array).cloned().unwrap_or_default();
                tokens.push(
                    list.iter()
                        .map(|t| {
                            let tok = t.get("token").and_then(Value::as_str).unwrap_or("").to_string();
                            let top: Vec<f64> = t.get("top_logprobs").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.get("logprob").and_then(Value::as_f64)).collect()).unwrap_or_default();
                            let margin = if top.len() >= 2 { top[0] - top[1] } else { f64::INFINITY };
                            (tok, margin)
                        })
                        .collect(),
                );
            }
            texts.push(text);
        }
        let speed = if gen_ms > 0.0 { gen_n / gen_ms * 1000.0 } else { 0.0 };
        Ok(RunResult { speed, read, texts, tokens })
    }

    /// ¿Usa una herramienta y responde con lo que le devolvió?
    fn tool_test(&self) -> Result<(), String> {
        let tools = json!([{ "type": "function", "function": { "name": "leer_archivo", "description": "Lee un archivo de texto y devuelve su contenido.", "parameters": { "type": "object", "properties": { "ruta": { "type": "string", "description": "Ruta del archivo" } }, "required": ["ruta"] } } }]);
        let ask = json!({ "role": "user", "content": "Lee el archivo notas.txt con la herramienta y dime qué número contiene. Responde solo el número." });
        let v = self.chat(json!({ "messages": [ask], "tools": tools, "max_tokens": 1024, "temperature": 0, "chat_template_kwargs": self.kwargs() }), Duration::from_secs(300))?;
        let call = v.pointer("/choices/0/message/tool_calls/0").cloned().ok_or("no usó la herramienta")?;
        let name = call.pointer("/function/name").and_then(Value::as_str).unwrap_or("");
        let args: Value = call.pointer("/function/arguments").and_then(Value::as_str).and_then(|a| serde_json::from_str(a).ok()).unwrap_or(Value::Null);
        if name != "leer_archivo" || !args.get("ruta").and_then(Value::as_str).is_some_and(|r| r.contains("notas")) {
            return Err("llamó mal a la herramienta".into());
        }
        let id = call.get("id").and_then(Value::as_str).unwrap_or("llamada-1").to_string();
        let msgs = json!([ask, { "role": "assistant", "content": "", "tool_calls": [call] }, { "role": "tool", "tool_call_id": id, "content": "El número guardado es 4721." }]);
        let v = self.chat(json!({ "messages": msgs, "tools": tools, "max_tokens": 1024, "temperature": 0, "chat_template_kwargs": self.kwargs() }), Duration::from_secs(300))?;
        let text = v.pointer("/choices/0/message/content").and_then(Value::as_str).unwrap_or("");
        if text.contains("4721") {
            Ok(())
        } else {
            Err("usó la herramienta pero no respondió con lo que devolvió".into())
        }
    }
}

/// La causa en el registro de llama.cpp: el primer error con detalle («unknown projector type: …»); los de
/// después («exiting due to model loading error») solo dicen que no arrancó.
fn why_failed(log: &str) -> String {
    let is = |l: &&str, words: &[&str]| words.iter().any(|w| l.contains(w));
    let line = log.lines().find(|l| is(l, &["error: ", "unknown ", "unsupported "])).or_else(|| log.lines().rev().find(|l| is(l, &["error", "failed"]))).unwrap_or("");
    line.rsplit("error: ").next().unwrap_or(line).trim().to_string()
}

/// Casi empate: el 1.º y el 2.º token estaban a menos de esto (logprob) en la referencia. Es lo que
/// docs/MOTORES-LOCALES.md («Calidad») da por ruido del motor al activar MTP o cambiar de ROCm a Vulkan:
/// ahí las divergencias midieron hasta 0.24 (IQ4) y solo en IQ3_XXS llegaron a 0.63. Con 0.15, « un»
/// contra « una» (0.27) salía «cambia».
const NEAR_TIE: f64 = 0.3;

/// En qué token se separan dos respuestas y cuánto dudaba la referencia ahí (su 1.º token contra su 2.º).
/// `None` si escribieron lo mismo; si una se queda al inicio de la otra, se separa donde una acaba (duda
/// infinita: cambia).
fn divergence(reference: &[(String, f64)], other: &[(String, f64)]) -> Option<(usize, f64)> {
    for (i, (r, o)) in reference.iter().zip(other).enumerate() {
        if r.0 != o.0 {
            return Some((i, r.1));
        }
    }
    (reference.len() != other.len()).then_some((reference.len().min(other.len()), f64::INFINITY))
}

/// `identico`, `empate` (se separa justo donde la referencia dudaba entre dos tokens) o `cambia`. Compara token
/// por token, con los tokens de las dos: por letras, « un» + « archivo» contra « una» + « …» parece que
/// cambió « archivo» (donde la referencia estaba segura), cuando quien cambió fue « un».
fn compare_with_probs(reference: &RunResult, other: &RunResult) -> String {
    let mut tie = false;
    for (i, (a, b)) in reference.texts.iter().zip(&other.texts).enumerate() {
        if a == b {
            continue;
        }
        let (Some(ra), Some(rb)) = (reference.tokens.get(i), other.tokens.get(i)) else { return "cambia".into() };
        // Lo primero que cambia: lo que sigue es consecuencia.
        match divergence(ra, rb) {
            Some((_, m)) if m < NEAR_TIE => tie = true,
            _ => return "cambia".into(),
        }
    }
    if tie {
        "empate".into()
    } else {
        "identico".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(texts: &[&str], tokens: Vec<Vec<(&str, f64)>>) -> RunResult {
        RunResult { speed: 1.0, read: 1.0, texts: texts.iter().map(|s| s.split_once('|').map(|(r, c)| [r.to_string(), c.to_string()]).unwrap_or_else(|| [String::new(), s.to_string()])).collect(), tokens: tokens.into_iter().map(|v| v.into_iter().map(|(t, m)| (t.to_string(), m)).collect()).collect() }
    }

    /// Un borrador que no abrió (pudo faltar memoria en ese momento) se vuelve a probar al medir otra vez, aunque hayas
    /// aceptado la medición y el modelo ya no lo tenga.
    #[test]
    fn un_borrador_que_no_abrio_se_vuelve_a_probar() {
        let spec = BTreeMap::from([("spec-type".to_string(), json!("draft-dflash2")), ("spec-draft-n-max".into(), json!(5))]);
        let mut m = LocalModel { borrador: Some("C:/m/d.gguf".into()), ajustes: spec.clone(), ..Default::default() };
        m.ajustes.insert("temp".into(), json!(0.7));
        let (draft, args) = draft_to_try(&m).expect("el que tiene");
        assert_eq!((draft.as_str(), &args), ("C:/m/d.gguf", &spec), "solo sus ajustes spec-*");

        let row = did_not_open("Borrador".into(), "detuve la carga", args, Some(draft));
        assert_eq!((row.texto.as_str(), row.nota.as_deref(), row.elegida), ("no_hay", Some("detuve la carga"), false));
        let after = LocalModel { medicion: Some(Medicion { pruebas: vec![did_not_open("n-gramas".into(), "x", BTreeMap::new(), None), row], ..Default::default() }), ..Default::default() };
        // Como queda en modelos.json.
        let after: LocalModel = serde_json::from_str(&serde_json::to_string(&after).unwrap()).unwrap();
        assert_eq!(draft_to_try(&after), Some(("C:/m/d.gguf".into(), spec)));
        assert_eq!(draft_to_try(&LocalModel::default()), None);
    }

    /// Si un servidor no abre, sea el primero o el segundo, se descarta esa aceleración y la medición sigue.
    #[test]
    fn si_no_reabre_la_medicion_sigue() {
        use std::cell::{Cell, RefCell};
        /// Abre hasta `limit` servidores y apunta cada vuelta: en qué servidor y si pidió probabilidades.
        fn go(reopen: bool, limit: u32) -> (Result<Result<u64, String>, String>, Vec<(u32, bool)>) {
            let (opened, passes) = (Cell::new(0), RefCell::new(vec![]));
            let start = || {
                if opened.get() == limit {
                    return Err("sin memoria".to_string());
                }
                opened.set(opened.get() + 1);
                Ok(opened.get())
            };
            let r = two_passes(reopen, start, |_| 7, |s, probs| {
                passes.borrow_mut().push((*s, probs));
                Ok(run(&["hola"], vec![]))
            });
            (r.map(|r| r.map(|(mem, _, _)| mem)), passes.into_inner())
        }
        assert_eq!(go(true, 2), (Ok(Ok(7)), vec![(1, true), (2, false)]), "n-gramas: cada vuelta en su servidor");
        assert_eq!(go(false, 1), (Ok(Ok(7)), vec![(1, true), (1, false)]), "las demás, en el mismo");
        assert_eq!(go(true, 0), (Ok(Err("sin memoria".into())), vec![]));
        assert_eq!(go(true, 1), (Ok(Err("sin memoria".into())), vec![(1, true)]), "no reabrió: no tira lo ya medido");
    }

    #[test]
    fn lo_que_nunca_cabe_no_espera() {
        assert_eq!(never_fits(41_000, Some(46_000)), None, "cabe: si está ocupada, espera");
        assert_eq!(never_fits(71_000, None), None, "sin medición de la GPU no se rechaza");
        let e = never_fits(71_000, Some(46_000)).expect("ni desocupada");
        assert!(e.starts_with("no cabe en este equipo") && e.contains("69.3 GB") && e.contains("44.9 GB"), "{e}");
    }

    #[test]
    fn no_deja_a_windows_sin_memoria() {
        assert!(commit_short(41_150, Some(44_184)).is_some_and(|e| e.contains("48.2 GB") && e.contains("43.1 GB")), "lo que congeló a Pilas");
        assert_eq!(commit_short(26_074, Some(44_184)), None, "Qwen4 cabe con margen");
        assert_eq!(commit_short(41_150, None), None, "donde no hay tope no se rechaza");
        assert_eq!(crate::gpumem::commit_free_mb().is_some(), cfg!(windows));
    }

    #[test]
    fn juzgar_diferencias() {
        let reference = run(&["hola mundo", "dos"], vec![vec![("hola", 5.0), (" mundo", 0.05)], vec![("dos", 3.0)]]);
        assert_eq!(compare_with_probs(&reference, &run(&["hola mundo", "dos"], vec![])), "identico");
        assert_eq!(compare_with_probs(&reference, &run(&["hola gente", "dos"], vec![vec![("hola", 5.0), (" gente", 0.02)], vec![("dos", 3.0)]])), "empate", "difiere donde la referencia dudaba");
        assert_eq!(compare_with_probs(&reference, &run(&["adios", "dos"], vec![vec![("adios", 6.0)], vec![("dos", 3.0)]])), "cambia", "difiere donde estaba segura");
        // Con razonamiento y marcas del modelo: se comparan los tokens, no las letras.
        let thinks = run(&["pienso algo|digo esto"], vec![vec![("<|channel|>", 9.0), ("pienso", 5.0), (" algo", 0.05), ("<|message|>", 9.0), ("digo", 4.0), (" esto", 0.02)]]);
        assert_eq!(compare_with_probs(&thinks, &run(&["pienso algo|digo esto"], vec![])), "identico");
        assert_eq!(compare_with_probs(&thinks, &run(&["pienso mucho|digo otra cosa"], vec![vec![("<|channel|>", 9.0), ("pienso", 5.0), (" mucho", 0.02), ("<|message|>", 9.0), ("digo", 4.0), (" otra", 0.02), (" cosa", 0.03)]])), "empate", "dudaba al razonar");
        assert_eq!(compare_with_probs(&thinks, &run(&["pienso algo|digo aquello"], vec![vec![("<|channel|>", 9.0), ("pienso", 5.0), (" algo", 0.05), ("<|message|>", 9.0), ("digo", 4.0), (" aquello", 0.02)]])), "empate", "dudaba al contestar");
        assert_eq!(compare_with_probs(&thinks, &run(&["pienso algo|callo"], vec![vec![("<|channel|>", 9.0), ("pienso", 5.0), (" algo", 0.05), ("<|message|>", 9.0), ("callo", 4.0)]])), "cambia");
        // « un» contra « una»: una es el comienzo de la otra. Por letras la diferencia caía en « archivo»
        // (segura, 8.35); por token cae en « un», donde dudaba (0.27).
        let un = run(&["busca un archivo"], vec![vec![("busca", 5.0), (" un", 0.27), (" archivo", 8.35)]]);
        let una = run(&["busca una carpeta"], vec![vec![("busca", 5.0), (" una", 0.27), (" carpeta", 8.35)]]);
        assert_eq!(divergence(&un.tokens[0], &una.tokens[0]), Some((1, 0.27)));
        assert_eq!(compare_with_probs(&un, &una), "empate");
        // Que el token anterior dudara no disculpa que cambie el siguiente, donde estaba segura.
        assert_eq!(compare_with_probs(&un, &run(&["busca un carpeta"], vec![vec![("busca", 5.0), (" un", 0.27), (" carpeta", 8.35)]])), "cambia");
        // Una respuesta que se queda corta donde la otra sigue: cambia.
        assert_eq!(compare_with_probs(&un, &run(&["busca un"], vec![vec![("busca", 5.0), (" un", 0.27)]])), "cambia");
    }

    #[test]
    fn la_causa_y_no_la_consecuencia() {
        let log = "0.04 E mtmd_get_memory_usage: error: load_hparams: unknown projector type: muse-glimmer-1.5\n0.04 E srv load_model: failed to load multimodal model\n0.18 E srv server_run_i: exiting due to model loading error";
        assert_eq!(why_failed(log), "load_hparams: unknown projector type: muse-glimmer-1.5");
        assert_eq!(why_failed("todo bien\nE failed to allocate buffer"), "E failed to allocate buffer");
        assert_eq!(why_failed("nada"), "");
    }

    #[test]
    fn nombres_del_registro() {
        assert_eq!(slug("TwIL 8B ARA Abliterated", &[]), "twil-8b-ara-abliterated");
        assert_eq!(slug("Qwen3.8 27B", &["qwen3.8-27b".into()]), "qwen3.8-27b-2");
        assert_eq!(slug("¡!", &[]), "modelo");
        assert_eq!(thousands(75395), "75,395");
        assert_eq!(thousands(444), "444");
    }

    /// «Dar de alta» completo con el motor real y un GGUF chico (`PILAS_PRUEBA_GGUF`, idealmente en una
    /// carpeta `models--<org>--<repo>` para que compruebe su origen y su huella en Hugging Face). El motor
    /// sale de `PILAS_MOTORES_DIR`; el registro y el agente, de una carpeta temporal. Al final no queda
    /// ningún llama-server.
    /// `PILAS_PRUEBA_GGUF=… PILAS_MOTORES_DIR=… cargo test --lib -- --ignored dar_de_alta_real --nocapture`
    #[test]
    #[ignore = "usa el motor real y un modelo (PILAS_PRUEBA_GGUF)"]
    fn dar_de_alta_real() {
        use crate::db::{Db, Paths};
        use crate::pool::{Pool, PoolConfig, Sink};
        let gguf = PathBuf::from(std::env::var_os("PILAS_PRUEBA_GGUF").expect("falta PILAS_PRUEBA_GGUF"));
        assert!(gguf.is_file(), "falta {}", gguf.display());
        assert_eq!(crate::local::tests::llama_servers(), 0, "cierra los llama-server que estén corriendo antes de la prueba");
        let tmp = std::env::temp_dir().join(format!("pilas-alta-{}", std::process::id()));
        let (agent, registry) = (tmp.join("agent"), tmp.join("registro"));
        std::fs::create_dir_all(&agent).unwrap();
        std::fs::create_dir_all(&registry).unwrap();
        let engines = crate::local::motores_dir().unwrap();
        tauri::async_runtime::block_on(async {
            let eng = crate::local::prepare_with(&agent, &registry, &engines);
            assert!(eng.exe().is_some(), "falta el motor en {}: corre antes motor_local_real con PILAS_PRUEBA_DESCARGAR=1", engines.display());
            crate::local::set_global(eng.clone());
            let db = Arc::new(Db::open_in_memory(Paths { projects_dir: tmp.join("Pilas"), backups_dir: None }).unwrap());
            let sink: Sink = Arc::new(|_| {});
            let pool = Pool::new(db, PoolConfig::new(crate::pi::engine_dir(), agent.clone()), sink);
            let job = Arc::new(Job {
                view: Mutex::new(JobView {
                    ruta: gguf.to_string_lossy().into_owned(),
                    nombre: crate::local_found::model_name(&gguf, read_gguf(&gguf).ok().as_ref()),
                    remide: None,
                    estado: "corriendo".into(),
                    pasos: TITLES.iter().map(|t| Step { titulo: (*t).into(), estado: "espera".into(), detalle: None }).collect(),
                    pruebas: vec![],
                    propuesta: None,
                    inicio: 0,
                }),
                stop: AtomicBool::new(false),
                answer: Mutex::new(None),
            });
            let t0 = Instant::now();
            let (j, p, g) = (job.clone(), pool.clone(), gguf.clone());
            let result = tokio::task::spawn_blocking(move || super::run_in_its_engine(&j, &p, &g, None)).await.unwrap();
            let v = job.view.lock().unwrap().clone();
            for s in &v.pasos {
                eprintln!("[{}] {}: {}", s.estado, s.titulo, s.detalle.as_deref().unwrap_or(""));
            }
            for t in &v.pruebas {
                eprintln!("  prueba: {} · {:?} t/s · {:?} MB · {}{}", t.nombre, t.escribe.map(|x| (x * 10.0).round() / 10.0), t.memoria_mb, t.texto, if t.elegida { " (elegida)" } else { "" });
            }
            eprintln!("midió en {:.0} s", t0.elapsed().as_secs_f64());
            result.unwrap();
            assert!(v.pasos[..4].iter().all(|s| s.estado == "ok"), "los cuatro primeros pasos, bien");
            assert!(matches!(v.pasos[4].estado.as_str(), "ok" | "aviso"), "la tarea corta: {:?}", v.pasos[4]);
            let model = v.propuesta.clone().expect("propuesta");
            let own = model.own_engine();
            assert_eq!(model.medicion.as_ref().map(|m| m.motor.as_str()), Some(if model.in_splash() { "Splash" } else if model.in_strata() { "Strata" } else { "llama.cpp" }));
            if let Some(out) = std::env::var_os("PILAS_PRUEBA_SALIDA") {
                std::fs::write(PathBuf::from(out).join(format!("{}.json", model.id)), serde_json::to_string_pretty(&model).unwrap()).unwrap();
            }
            eprintln!("propuesta: {} · {}K · {:?}", model.id, model.contexto / 1024, model.medicion.as_ref().and_then(|m| m.resumen.clone()));
            eng.add(model.clone()).unwrap();
            assert!(eng.registry().modelos.iter().any(|m| m.id == model.id), "quedó dado de alta");
            assert_eq!(crate::local::tests::llama_servers() + crate::local::tests::own_engines(), 0, "no quedó ningún motor midiendo");
            if own.is_some() {
                // Como lo usa una tarea: por el puerto de Pilas, con su llave, y luego «Liberar memoria».
                let provider: Value = serde_json::from_str(&std::fs::read_to_string(agent.join("models.json")).unwrap()).unwrap();
                let local = &provider["providers"]["local"];
                let key = local["apiKey"].as_str().unwrap().to_string();
                let port: u16 = local["baseUrl"].as_str().unwrap().trim_end_matches("/v1").rsplit(':').next().unwrap().parse().unwrap();
                assert!(eng.ensure());
                let t0 = Instant::now();
                while http(port, &key, "GET", "/health", None, Duration::from_secs(2)).is_err() {
                    assert!(t0.elapsed() < Duration::from_secs(20), "el repartidor no contestó");
                    std::thread::sleep(Duration::from_millis(200));
                }
                assert_eq!(crate::local::tests::own_engines(), 0, "encender el repartidor no carga ningún modelo");
                let body = json!({ "model": model.id, "messages": [{ "role": "user", "content": "¿Cuánto es 17 por 23? Responde solo el número." }], "max_tokens": 2000 }).to_string();
                assert_eq!(http(port, "otra-llave", "POST", "/v1/chat/completions", Some(&body), Duration::from_secs(5)).unwrap().0, 401);
                let t0 = Instant::now();
                let (code, text) = http(port, &key, "POST", "/v1/chat/completions", Some(&body), Duration::from_secs(400)).unwrap();
                let v: Value = serde_json::from_str(&text).unwrap_or_default();
                let said = v.pointer("/choices/0/message/content").and_then(Value::as_str).unwrap_or("");
                eprintln!("con el modelo apagado contestó {said:?} en {:.1} s", t0.elapsed().as_secs_f64());
                assert!(code == 200 && said.contains("391"), "{code} {text}");
                let t0 = Instant::now();
                http(port, &key, "POST", "/v1/chat/completions", Some(&body), Duration::from_secs(400)).unwrap();
                eprintln!("ya encendido, en {:.1} s", t0.elapsed().as_secs_f64());
                let live = eng.live();
                eprintln!("ahora: {:?} · {:?} MB de {:?} MB · libres para otro {:?} MB", live.models, live.used_mb, live.total_mb, eng.gpu_free_mb());
                assert!(live.models.iter().any(|m| m.id == model.id && m.status == "loaded") && live.used_mb.is_some_and(|mb| mb > 8000), "{live:?}");
                assert_eq!(eng.unload_all().unwrap(), [model.id.clone()]);
                assert_eq!(crate::local::tests::own_engines(), 0, "«Liberar memoria» lo apaga del todo");
                // Se cierra Pilas con el modelo encendido.
                http(port, &key, "POST", "/v1/chat/completions", Some(&body), Duration::from_secs(400)).unwrap();
                assert!(crate::local::tests::own_engines() > 0);
            }
            eng.stop();
            let t0 = Instant::now();
            while eng.running() || crate::local::tests::own_engines() > 0 {
                assert!(t0.elapsed() < Duration::from_secs(25), "quedó un motor encendido");
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// «Medir otra vez» con el motor real y un modelo ya dado de alta (`PILAS_PRUEBA_MODELO`: su id en el registro).
    /// Copia el registro de `PILAS_MOTORES_DIR` (o `~/.pilas/motores`) a una carpeta temporal: el de verdad no
    /// cambia. Escribe la propuesta a `PILAS_PRUEBA_SALIDA/<id>.json`, con sus renglones. Comprueba que un
    /// borrador que la medición guardada probó (aunque el modelo ya no lo tenga) se vuelve a probar, que se elige
    /// si escribe lo mismo, y que ningún renglón de contexto sale «cambia».
    /// `PILAS_PRUEBA_MODELO=… PILAS_PRUEBA_SALIDA=… cargo test --lib -- --ignored remedir_real --nocapture`
    #[test]
    #[ignore = "usa el motor real y un modelo (PILAS_PRUEBA_MODELO)"]
    fn remedir_real() {
        use crate::db::{Db, Paths};
        use crate::pool::{Pool, PoolConfig, Sink};
        let id = std::env::var("PILAS_PRUEBA_MODELO").expect("falta PILAS_PRUEBA_MODELO");
        let motores = crate::local::motores_dir().expect("falta la carpeta de motores");
        assert_eq!(crate::local::tests::llama_servers(), 0, "cierra los llama-server que estén corriendo antes de la prueba");
        let tmp = std::env::temp_dir().join(format!("pilas-remide-{}", std::process::id()));
        let (agent, registry) = (tmp.join("agent"), tmp.join("registro"));
        std::fs::create_dir_all(&agent).unwrap();
        std::fs::create_dir_all(&registry).unwrap();
        for f in ["modelos.json", "manifiesto.json", "actual.json"] {
            std::fs::copy(motores.join(f), registry.join(f)).unwrap_or_else(|e| panic!("copiar {f}: {e}"));
        }
        tauri::async_runtime::block_on(async {
            let eng = crate::local::prepare_with(&agent, &registry, &motores);
            assert!(eng.exe().is_some(), "falta el motor en {}", motores.display());
            crate::local::set_global(eng.clone());
            let existing = eng.registry().modelos.into_iter().find(|m| m.id == id).unwrap_or_else(|| panic!("{id} no está dado de alta"));
            let had = existing.medicion.as_ref().and_then(|c| c.pruebas.iter().find(|p| p.borrador.is_some())).expect("la medición guardada no tiene borrador que volver a probar");
            let fecha = existing.medicion.as_ref().map(|c| c.fecha.as_str()).unwrap_or("?");
            eprintln!("{}: hoy {} borrador; la medición del {} probó {}", existing.nombre, if existing.borrador.is_some() { "tiene" } else { "no tiene" }, fecha, had.borrador.as_deref().unwrap_or("?"));
            let db = Arc::new(Db::open_in_memory(Paths { projects_dir: tmp.join("Pilas"), backups_dir: None }).unwrap());
            let sink: Sink = Arc::new(|_| {});
            let pool = Pool::new(db, PoolConfig::new(crate::pi::engine_dir(), agent.clone()), sink);
            let job = Arc::new(Job {
                view: Mutex::new(JobView {
                    ruta: existing.archivo.clone(),
                    nombre: existing.nombre.clone(),
                    remide: Some(id.clone()),
                    estado: "corriendo".into(),
                    pasos: TITLES.iter().map(|t| Step { titulo: (*t).into(), estado: "espera".into(), detalle: None }).collect(),
                    pruebas: vec![],
                    propuesta: None,
                    inicio: 0,
                }),
                stop: AtomicBool::new(false),
                answer: Mutex::new(None),
            });
            let t0 = Instant::now();
            let (j, p, m) = (job.clone(), pool.clone(), existing.clone());
            let path = PathBuf::from(&m.archivo);
            let result = tokio::task::spawn_blocking(move || super::run_in_its_engine(&j, &p, &path, Some(m))).await.unwrap();
            let v = job.view.lock().unwrap().clone();
            for s in &v.pasos {
                eprintln!("[{}] {}: {}", s.estado, s.titulo, s.detalle.as_deref().unwrap_or(""));
            }
            for t in &v.pruebas {
                eprintln!("  prueba: {} · {:?} t/s · {:?} MB · {}{}{}", t.nombre, t.escribe.map(|x| (x * 10.0).round() / 10.0), t.memoria_mb, t.texto, if t.elegida { " (elegida)" } else { "" }, t.ajustes.as_ref().map(|a| format!(" {}", a.iter().map(|(k, v)| format!("{k}={}", crate::local::ini_value(v))).collect::<Vec<_>>().join(" "))).unwrap_or_default());
            }
            eprintln!("midió en {:.0} s", t0.elapsed().as_secs_f64());
            result.unwrap();
            assert!(v.pasos[..4].iter().all(|s| s.estado == "ok"), "los cuatro primeros pasos, bien: {:?}", v.pasos);
            let model = v.propuesta.clone().expect("propuesta");
            if let Some(out) = std::env::var_os("PILAS_PRUEBA_SALIDA") {
                std::fs::write(PathBuf::from(out).join(format!("{}.json", model.id)), serde_json::to_string_pretty(&model).unwrap()).unwrap();
            }
            let pruebas = model.medicion.as_ref().expect("medición").pruebas.clone();
            let borrador = pruebas.iter().find(|p| p.nombre == "Borrador").expect("volvió a probar el borrador");
            assert!(matches!(borrador.texto.as_str(), "identico" | "empate"), "el borrador escribe distinto: {}", borrador.texto);
            assert!(borrador.elegida, "no eligió el borrador: {:?}", pruebas.iter().map(|p| (&p.nombre, &p.texto, p.elegida)).collect::<Vec<_>>());
            assert!(model.borrador.is_some() && model.ajustes.contains_key("spec-type"), "la propuesta no conserva el borrador y sus ajustes");
            for p in pruebas.iter().filter(|p| p.nombre.starts_with("Contexto de")) {
                assert_ne!(p.texto, "cambia", "{} salió «cambia»", p.nombre);
            }
            eprintln!("propuesta: {} · {}K · {:?} t/s · {:?}", model.id, model.contexto / 1024, model.medicion.as_ref().and_then(|m| m.escribe), model.medicion.as_ref().and_then(|m| m.resumen.clone()));
            assert_eq!(crate::local::tests::llama_servers() + crate::local::tests::own_engines(), 0, "no quedó ningún motor midiendo");
            eng.stop();
            let t0 = Instant::now();
            while eng.running() || crate::local::tests::own_engines() > 0 {
                assert!(t0.elapsed() < Duration::from_secs(25), "quedó un motor encendido");
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        });
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
