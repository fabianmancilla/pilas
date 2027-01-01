//! Pi (`@earendil-works/pi-coding-agent`): dónde está, con qué configuración arranca y qué
//! modelos ofrece. Los procesos `pi --mode rpc` los lanza `proc.rs` y los administra `pool.rs`.

use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex as StdMutex,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

/// Carpeta `engine/` (Pi fijado + extensiones de Pilas).
/// Override: PILAS_ENGINE_DIR. En desarrollo: `<repo>/engine`. Instalada: la que va adentro
/// (`scripts/empaquetar-motor.mjs`), para no depender del repo: `resources/engine` junto al exe en Windows y
/// `Pilas.app/Contents/Resources/engine` en macOS.
pub(crate) fn engine_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("PILAS_ENGINE_DIR") {
        return PathBuf::from(dir);
    }
    RESOLVED
        .get_or_init(|| staged_engine(std::env::current_exe().ok().as_deref(), Path::new(env!("CARGO_MANIFEST_DIR"))).unwrap_or_else(repo_engine))
        .clone()
}

/// El motor empaquetado con el exe, si este es una Pilas instalada. Un exe que corre dentro de
/// `src-tauri/target` (debug, release, pruebas) usa SIEMPRE el motor del repo: cargo también copia ahí
/// los recursos (la foto de la última vez que se empaquetó) y, si se usara, los
/// cambios del motor no se verían hasta volver a empaquetar.
fn staged_engine(exe: Option<&Path>, manifest: &Path) -> Option<PathBuf> {
    let exe = exe?;
    let low = |p: &Path| p.to_string_lossy().replace('/', "\\").to_lowercase();
    let target = format!("{}\\", low(&manifest.join("target")).trim_end_matches('\\'));
    if low(exe).starts_with(&target) {
        return None;
    }
    let dir = exe.parent()?;
    let mac = dir.parent().map(|contents| contents.join("Resources").join("engine"));
    [Some(dir.join("resources").join("engine")), mac].into_iter().flatten().find(|p| p.join("package.json").is_file())
}

/// El Node con el que corre el motor: `PILAS_NODE`; si no, el que viaja con el motor empaquetado (macOS), para
/// que quitar o cambiar el del sistema no deje a Pilas sin arrancar; si no, el del PATH.
pub(crate) fn node() -> PathBuf {
    node_for(&engine_dir(), std::env::var_os("PILAS_NODE"))
}

fn node_for(engine: &Path, chosen: Option<std::ffi::OsString>) -> PathBuf {
    chosen.filter(|n| !n.is_empty()).map(PathBuf::from).or_else(|| packed_node(engine)).unwrap_or_else(|| "node".into())
}

fn packed_node(engine: &Path) -> Option<PathBuf> {
    Some(engine.join("node").join("bin").join("node")).filter(|p| p.is_file())
}

/// Al arrancar, antes de crear hilos: el Node empaquetado queda al final del PATH. Lo que se corre en la terminal
/// de una tarea usa el del usuario; si no tiene, los skills de Pilas (`node …/run.mjs`) siguen funcionando.
pub(crate) fn offer_node() {
    let engine = engine_dir();
    eprintln!("[pilas] motor: {} · Node: {}", engine.display(), node().display());
    let Some(bin) = packed_node(&engine).and_then(|n| n.parent().map(Path::to_path_buf)) else { return };
    let path = std::env::var_os("PATH").unwrap_or_default();
    if let Ok(all) = std::env::join_paths(std::env::split_paths(&path).chain([bin])) {
        // SAFETY: al arrancar, antes de que Tauri o tokio creen hilos (lib.rs › run).
        unsafe { std::env::set_var("PATH", all) };
    }
}

static RESOLVED: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

fn repo_engine() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("src-tauri tiene carpeta padre")
        .join("engine")
}

/// El Pi con el que arrancan los procesos nuevos: el que eligió Ajustes › Pi (`pi_update.rs`) o,
/// si no, el de `engine/`.
pub(crate) fn pi_cli(engine: &Path) -> PathBuf {
    crate::pi_update::active_cli(engine)
}

/// Config propia de Pilas (models.json, auth.json, settings.json, sesiones),
/// separada de cualquier `~/.pi` global.
/// Override para pruebas aisladas: `PILAS_AGENT_DIR` (memoria, skills, permisos y ajustes propios;
/// `scripts/ui/lanzar-prueba.mjs` la arma con enlaces a auth.json y models.json, sin copiar llaves).
pub(crate) fn agent_dir() -> Result<PathBuf, String> {
    let dir = match std::env::var_os("PILAS_AGENT_DIR") {
        Some(d) => PathBuf::from(d),
        None => dirs::home_dir().ok_or("no encontré la carpeta de usuario")?.join(".pilas").join("agent"),
    };
    std::fs::create_dir_all(&dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
    Ok(dir)
}

/// Todas las extensiones `engine/extensions/*.ts` se cargan con `-e`.
pub(crate) fn extension_files(engine: &Path) -> Vec<PathBuf> {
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

/// Skills que trae Pilas (`engine/skills/<nombre>/SKILL.md`), cargados con `--skill`: van con el
/// repositorio (scripts y pruebas versionados) y no se mezclan con los que escribe el usuario o el
/// modelo en `~/.pilas/agent/skills`. Pi solo pone nombre + descripción en el prompt.
pub(crate) fn builtin_skills(engine: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(engine.join("skills"))
        .map(|rd| rd.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.join("SKILL.md").is_file()).collect())
        .unwrap_or_default();
    dirs.sort();
    dirs
}

/// Quien reescribe `settings.json` desde Pilas lo hace de a uno (leer → cambiar → escribir).
static SETTINGS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Escribe completo o nada (temporal + `rename`): varias ejecuciones arrancan a la vez y un proceso
/// Pi que lee `settings.json` en ese instante nunca debe verlo vacío o a medias.
pub(crate) fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    let tmp = path.with_extension(format!("tmp-{}-{:?}", std::process::id(), std::thread::current().id()).replace(['(', ')'], ""));
    std::fs::write(&tmp, text).map_err(|e| format!("no pude escribir {}: {e}", tmp.display()))?;
    rename_retry(&tmp, path, 10).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("no pude escribir {}: {e}", path.display())
    })
}

/// `rename` con paciencia, un intento cada 20 ms: en Windows, un antivirus o un lector sin FILE_SHARE_DELETE pueden trabar el
/// archivo un instante.
pub(crate) fn rename_retry(from: &Path, to: &Path, tries: u32) -> std::io::Result<()> {
    for _ in 1..tries {
        if std::fs::rename(from, to).is_ok() {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    std::fs::rename(from, to)
}

/// El guardián (`engine/guard/`) se registra en `settings.json → extensions` y no con `-e`:
/// así Pi también lo carga dentro de cada subagente (las `-e` solo llegan a la sesión principal).
/// Se reescribe antes de cada arranque para que la ruta siga al motor (desarrollo o instalado). TODO lo que lance a Pi
/// con herramientas pasa antes por aquí: si el archivo anotado ya no existe, Pi arranca sin él, o sea sin permisos.
pub(crate) fn ensure_guard_extension(agent_dir: &Path, engine: &Path) -> Result<(), String> {
    let guard = engine.join("guard").join("index.ts");
    if !guard.is_file() {
        return Err(format!("falta el guardián de permisos: {}", guard.display()));
    }
    let path = agent_dir.join("settings.json");
    let _one = SETTINGS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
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
    let mut changed = false;
    if obj.get("extensions") != Some(&Value::Array(list.clone())) {
        obj.insert("extensions".into(), Value::Array(list));
        changed = true;
    }
    // Reintentos más largos que los de Pi (3: 2, 4 y 8 s): con el repartidor un 429/1302 de z.ai es
    // raro (títulos, retrospectivas u otras apps con la misma cuenta) y casi siempre pasa en segundos.
    // Solo si no hay un bloque `retry`: lo que el usuario haya puesto manda.
    if !obj.contains_key("retry") {
        obj.insert("retry".into(), serde_json::json!({ "maxRetries": 5, "baseDelayMs": 2000 }));
        changed = true;
    }
    // `tool_search` siempre activo: carga bajo demanda lo diferido (SubagentWorkflow, el escritorio).
    let mut tools: Vec<Value> = obj.get("defaultTools").and_then(Value::as_array).cloned().unwrap_or_default();
    if !tools.iter().any(|t| t.as_str().is_some_and(|s| s.trim_start_matches('+') == "tool_search")) {
        tools.push(Value::String("+tool_search".into()));
        obj.insert("defaultTools".into(), Value::Array(tools));
        changed = true;
    }
    ensure_subagent_settings(agent_dir)?;
    if !changed {
        return Ok(());
    }
    let text = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    write_atomic(&path, &text)
}

/// pi-subagents: descripciones compactas y SubagentWorkflow diferido (su texto, ~1.5K tokens, ya no
/// va en cada llamada; `pilas-bridge.ts` deja una línea que dice cómo cargarlo). Medido el 11 dic:
/// 6,440 → 4,950 tokens de base; «usa un workflow» lo sigue encontrando con tool_search.
fn ensure_subagent_settings(agent_dir: &Path) -> Result<(), String> {
    let path = agent_dir.join("subagents.json");
    let mut json: Value = match std::fs::read_to_string(&path) {
        Ok(t) => serde_json::from_str(&t).map_err(|e| format!("subagents.json inválido ({}): {e}", path.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Object(Default::default()),
        Err(e) => return Err(format!("no pude leer {}: {e}", path.display())),
    };
    let obj = json.as_object_mut().ok_or("subagents.json no es un objeto")?;
    let mut changed = false;
    for (key, value) in [("toolDescriptionMode", "compact"), ("workflowToolExposure", "deferred")] {
        if obj.get(key).and_then(Value::as_str) != Some(value) {
            obj.insert(key.into(), Value::String(value.into()));
            changed = true;
        }
    }
    if !changed {
        return Ok(());
    }
    let text = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    write_atomic(&path, &text)
}

/// Modelo con el que arrancan las tareas sin modelo propio ni del proyecto (`defaultProvider` +
/// `defaultModel` de Pi). Vale para los procesos que arranquen desde ahora.
#[tauri::command]
pub async fn models_set_default(model: String) -> Result<(), String> {
    let (provider, id) = model
        .trim()
        .split_once('/')
        .filter(|(p, m)| !p.is_empty() && !m.is_empty())
        .ok_or("modelo inválido: usa proveedor/id")?;
    let agent = agent_dir()?;
    let _one = SETTINGS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut json = read_settings(&agent)?;
    let obj = json.as_object_mut().ok_or("settings.json no es un objeto")?;
    obj.insert("defaultProvider".into(), Value::String(provider.to_string()));
    obj.insert("defaultModel".into(), Value::String(id.to_string()));
    let text = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    write_atomic(&agent.join("settings.json"), &text)
}

/// Razonamiento predeterminado de un modelo (Equipo › Modelos; docs/UX-RAZONAMIENTO.md): `modelThinkingLevels`
/// de Pi, que lo aplica al arrancar y al cambiar de modelo. Claude Code y Codex usan la misma lista
/// (`claude-code/opus`), pero eso lo pasa Pilas (pool.rs). `None` = el de siempre.
#[tauri::command]
pub async fn models_set_thinking(model: String, level: Option<String>) -> Result<(), String> {
    let model = model.trim().to_string();
    if !model.contains('/') {
        return Err("modelo inválido: usa proveedor/id".into());
    }
    let level = crate::db::thinking_level(level.as_deref())?;
    let agent = agent_dir()?;
    let _one = SETTINGS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut json = read_settings(&agent)?;
    let obj = json.as_object_mut().ok_or("settings.json no es un objeto")?;
    let map = obj.entry("modelThinkingLevels").or_insert_with(|| Value::Object(Default::default()));
    let map = map.as_object_mut().ok_or("modelThinkingLevels no es un objeto")?;
    match level {
        Some(l) => {
            map.insert(model, Value::String(l));
        }
        None => {
            map.remove(&model);
        }
    }
    if map.is_empty() {
        obj.remove("modelThinkingLevels");
    }
    let text = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    write_atomic(&agent.join("settings.json"), &text)
}

/// El razonamiento guardado para `key` en `modelThinkingLevels` (los CLI no leen los ajustes de Pi).
pub fn thinking_setting(agent_dir: &Path, key: &str) -> Option<String> {
    let s = read_settings(agent_dir).ok()?;
    s.get("modelThinkingLevels")?.get(key)?.as_str().map(String::from).filter(|v| !v.is_empty())
}

/// Qué modelos aparecen en los selectores (Equipo › Modelos): `enabledModels` de Pi, lista explícita
/// `proveedor/id`. Lo que no está queda oculto, también para los subagentes (`scopeModels`). Vacía
/// significaría «todos» para Pi, así que no se acepta.
#[tauri::command]
pub async fn models_set_enabled(models: Vec<String>) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    let list: Vec<String> = models.into_iter().map(|m| m.trim().to_string()).filter(|m| m.contains('/') && seen.insert(m.clone())).collect();
    // Los de Claude Code no son de Pi: van aparte (Pi avisaría «No models match» en cada arranque).
    let (claude, list): (Vec<String>, Vec<String>) = list.into_iter().partition(|m| m.starts_with(crate::worker::CLAUDE_PREFIX));
    let (codex, list): (Vec<String>, Vec<String>) = list.into_iter().partition(|m| m.starts_with(crate::worker::CODEX_PREFIX));
    if list.is_empty() {
        return Err("deja al menos un modelo a la vista".into());
    }
    let agent = agent_dir()?;
    let _one = SETTINGS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut json = read_settings(&agent)?;
    let obj = json.as_object_mut().ok_or("settings.json no es un objeto")?;
    // Sin el CLI de Claude Code la vista no los trae: no se borra lo que el usuario había elegido.
    if !claude.is_empty() || claude_bin().is_some() {
        obj.insert(CLAUDE_VISIBLE_KEY.into(), Value::Array(claude.into_iter().map(Value::String).collect()));
        // Los que existían al elegir: uno que llegue después (otro modelo de Claude) sale a la vista.
        let known = crate::claude_models::current_keys(&agent).into_iter().map(Value::String).collect();
        obj.insert(CLAUDE_KNOWN_KEY.into(), Value::Array(known));
    }
    if !codex.is_empty() || crate::codex::codex_bin().is_some() {
        obj.insert(CODEX_VISIBLE_KEY.into(), Value::Array(codex.into_iter().map(Value::String).collect()));
    }
    obj.insert("enabledModels".into(), Value::Array(list.into_iter().map(Value::String).collect()));
    let text = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    write_atomic(&agent.join("settings.json"), &text)
}

/// Pone a la vista modelos recién dados de alta (modelos locales): si `enabledModels` es una lista
/// explícita, los agrega; sin lista, Pi ya muestra todos.
pub(crate) fn models_show(agent_dir: &Path, models: &[String]) -> Result<(), String> {
    let _one = SETTINGS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut json = read_settings(agent_dir)?;
    let obj = json.as_object_mut().ok_or("settings.json no es un objeto")?;
    let Some(list) = obj.get_mut("enabledModels").and_then(Value::as_array_mut) else {
        return Ok(());
    };
    let before = list.len();
    for m in models {
        if !list.iter().any(|v| v.as_str() == Some(m)) {
            list.push(Value::String(m.clone()));
        }
    }
    if list.len() == before {
        return Ok(());
    }
    let text = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    write_atomic(&agent_dir.join("settings.json"), &text)
}

/// Cuánto dejar libre al resumir lo anterior, por modelo local (`compaction.modelOverrides` de Pi). Reemplaza lo
/// de los modelos locales, que sale de su contexto; lo que haya para otros modelos no se toca.
pub(crate) fn set_local_compaction(agent_dir: &Path, reserve: &[(String, u32)]) -> Result<(), String> {
    let _one = SETTINGS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut json = read_settings(agent_dir)?;
    let before = json.clone();
    let obj = json.as_object_mut().ok_or("settings.json no es un objeto")?;
    let all = obj.entry("compaction").or_insert_with(|| Value::Object(Default::default()));
    let all = all.as_object_mut().ok_or("compaction no es un objeto")?;
    let by_model = all.entry("modelOverrides").or_insert_with(|| Value::Object(Default::default()));
    let by_model = by_model.as_object_mut().ok_or("compaction.modelOverrides no es un objeto")?;
    by_model.retain(|k, _| !k.starts_with("local/"));
    for (model, tokens) in reserve {
        by_model.insert(model.clone(), serde_json::json!({ "reserveTokens": tokens }));
    }
    if by_model.is_empty() {
        all.remove("modelOverrides");
    }
    if all.is_empty() {
        obj.remove("compaction");
    }
    if json == before {
        return Ok(());
    }
    let text = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    write_atomic(&agent_dir.join("settings.json"), &text)
}

fn valid_provider(provider: &str) -> Result<(), String> {
    let ok = !provider.is_empty() && provider.len() <= 40 && provider.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if ok {
        Ok(())
    } else {
        Err("proveedor inválido".into())
    }
}

fn read_auth(agent: &Path) -> Value {
    std::fs::read_to_string(agent.join("auth.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKeyResult {
    /// El modelo con el que se probó la llave (`proveedor/id`).
    model: String,
    /// Cuántos modelos trae ese proveedor.
    models: u64,
    /// No había un predeterminado que sirviera: el probado quedó para tareas nuevas.
    became_default: bool,
    /// La llave quedó pero la prueba falló por otra cosa (sin saldo, límite, caída).
    warning: Option<String>,
}

/// «Conectar» un proveedor con su llave de API, desde Pilas (Equipo › Modelos). La guarda Pi en
/// auth.json con su propio mecanismo (`engine/helpers/provider-key.ts`: la llave va por stdin y no se
/// imprime ni se registra), la prueba con una respuesta de una palabra y, si falla, la quita. Si no
/// había un predeterminado que sirva (primer proveedor), el probado queda para tareas nuevas, a la vista.
#[tauri::command]
pub async fn provider_key(cache: State<'_, ModelsCache>, provider: String, key: String) -> Result<ProviderKeyResult, String> {
    valid_provider(&provider)?;
    let agent = agent_dir()?;
    let v = crate::helpers::run(&engine_dir(), &agent, "provider-key", &serde_json::json!({"op": "set", "provider": provider, "key": key}), std::time::Duration::from_secs(90)).await?;
    cache.clear();
    let model = v.get("model").and_then(Value::as_str).unwrap_or_default().to_string();
    let models = v.get("models").and_then(Value::as_u64).unwrap_or(0);
    let warning = v.get("warning").and_then(Value::as_str).map(String::from);
    let became_default = adopt_if_no_default(&agent, &model).await?;
    Ok(ProviderKeyResult { model, models, became_default, warning })
}

/// Si no había un predeterminado que sirva (primer proveedor), el recién conectado queda para tareas
/// nuevas y a la vista en los selectores.
async fn adopt_if_no_default(agent: &Path, model: &str) -> Result<bool, String> {
    let auth = read_auth(agent);
    let usable = default_model(agent).is_some_and(|m| auth.get(m.split('/').next().unwrap_or("")).is_some() || is_local_model(agent, &m));
    let adopt = !usable && !model.is_empty();
    if adopt {
        models_set_default(model.to_string()).await?;
        models_show(agent, &[model.to_string()])?;
    }
    Ok(adopt)
}

/// Inicios de sesión en curso: proveedor → canal hacia el stdin del ayudante (pegar la dirección final).
/// Soltar el canal (Cancelar) cierra stdin y el ayudante cancela.
static OAUTH_LIVE: StdMutex<Option<std::collections::HashMap<String, tokio::sync::mpsc::UnboundedSender<Value>>>> = StdMutex::new(None);

fn oauth_live<R>(f: impl FnOnce(&mut std::collections::HashMap<String, tokio::sync::mpsc::UnboundedSender<Value>>) -> R) -> R {
    let mut g = OAUTH_LIVE.lock().unwrap_or_else(|p| p.into_inner());
    f(g.get_or_insert_with(Default::default))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderOAuthResult {
    /// Con qué cuenta se entró (correo), si la credencial lo dice.
    account: Option<String>,
    model: String,
    models: u64,
    became_default: bool,
}

/// «Iniciar sesión» con la cuenta del proveedor (OAuth de Pi), en Windows y macOS
/// (`engine/helpers/provider-oauth.ts`). Lo que la UI tiene que mostrar antes de terminar (la página para
/// abrir en el navegador, el código de dispositivo, «pega la dirección final») llega por `on_event`;
/// el navegador lo abre la UI con el opener de Tauri (no el ayudante: en Windows sus hijos van en el Job
/// Object de Pilas). Termina cuando el proveedor responde, se cancela o pasan 16 min.
#[tauri::command]
pub async fn provider_oauth(
    cache: State<'_, ModelsCache>,
    provider: String,
    method: Option<String>,
    domain: Option<String>,
    on_event: tauri::ipc::Channel<Value>,
) -> Result<ProviderOAuthResult, String> {
    valid_provider(&provider)?;
    let agent = agent_dir()?;
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    // Un segundo clic sobre el mismo proveedor reemplaza al anterior (que así se cancela).
    oauth_live(|m| m.insert(provider.clone(), tx));
    let input = serde_json::json!({"op": "login", "provider": provider, "method": method, "domain": domain});
    let r = crate::helpers::run_stream(&engine_dir(), &agent, "provider-oauth", &input, std::time::Duration::from_secs(16 * 60), rx, |e| {
        let _ = on_event.send(e);
    })
    .await;
    oauth_live(|m| {
        if m.get(&provider).is_some_and(|t| t.is_closed()) {
            m.remove(&provider);
        }
    });
    let v = r?;
    cache.clear();
    let model = v.get("model").and_then(Value::as_str).unwrap_or_default().to_string();
    let models = v.get("models").and_then(Value::as_u64).unwrap_or(0);
    let account = v.get("account").and_then(Value::as_str).map(String::from);
    let became_default = adopt_if_no_default(&agent, &model).await?;
    Ok(ProviderOAuthResult { account, model, models, became_default })
}

/// Lo que pegó el usuario cuando el navegador no regresó a Pilas (la dirección final o el código).
#[tauri::command]
pub fn provider_oauth_answer(provider: String, text: String) -> Result<(), String> {
    let tx = oauth_live(|m| m.get(&provider).cloned()).ok_or("no hay un inicio de sesión abierto con ese proveedor")?;
    tx.send(serde_json::json!({"answer": text.trim()})).map_err(|_| "el inicio de sesión ya terminó".to_string())
}

/// Cancelar el inicio de sesión en curso (cierra el servidor local del callback y deja de esperar).
#[tauri::command]
pub fn provider_oauth_cancel(provider: String) {
    oauth_live(|m| m.remove(&provider));
}

#[derive(Serialize)]
pub struct SignedIn {
    provider: String,
    account: Option<String>,
}

/// Proveedores con sesión iniciada (credencial OAuth en auth.json) y con qué cuenta. Los tokens no salen
/// del ayudante.
#[tauri::command]
pub async fn providers_signed_in() -> Result<Vec<SignedIn>, String> {
    let v = crate::helpers::run(&engine_dir(), &agent_dir()?, "provider-oauth", &serde_json::json!({"op": "status"}), std::time::Duration::from_secs(20)).await?;
    Ok(v.get("signedIn")
        .and_then(Value::as_array)
        .map(|l| {
            l.iter()
                .filter_map(|x| Some(SignedIn { provider: x.get("provider")?.as_str()?.to_string(), account: x.get("account").and_then(Value::as_str).map(String::from) }))
                .collect()
        })
        .unwrap_or_default())
}

/// Quitar la llave guardada de un proveedor (no la revoca en el proveedor).
#[tauri::command]
pub async fn provider_forget(cache: State<'_, ModelsCache>, provider: String) -> Result<(), String> {
    valid_provider(&provider)?;
    let agent = agent_dir()?;
    crate::helpers::run(&engine_dir(), &agent, "provider-key", &serde_json::json!({"op": "remove", "provider": provider}), std::time::Duration::from_secs(30)).await?;
    cache.clear();
    Ok(())
}

/// Proveedores con una llave de API guardada en auth.json (solo los nombres; la llave no se lee).
#[tauri::command]
pub fn providers_with_key() -> Result<Vec<String>, String> {
    let auth = read_auth(&agent_dir()?);
    Ok(auth
        .as_object()
        .map(|o| o.iter().filter(|(_, v)| v.get("type").and_then(Value::as_str) == Some("api_key")).map(|(k, _)| k.clone()).collect())
        .unwrap_or_default())
}

/// `proveedor/id` con el que Pi arranca (`defaultProvider` + `defaultModel` de settings.json).
pub(crate) fn default_model(agent_dir: &Path) -> Option<String> {
    let s = read_settings(agent_dir).ok()?;
    let get = |k: &str| s.get(k).and_then(Value::as_str).filter(|v| !v.is_empty()).map(String::from);
    Some(format!("{}/{}", get("defaultProvider")?, get("defaultModel")?))
}

/// Modelo que corre en esta PC: LM Studio, Ollama o un proveedor de `models.json` con `baseUrl`
/// local (el mismo criterio que `isLocalModel` del guardián).
pub(crate) fn is_local_model(agent_dir: &Path, model: &str) -> bool {
    let provider = model.split('/').next().unwrap_or("");
    if matches!(provider, "lmstudio" | "ollama") {
        return true;
    }
    let Ok(text) = std::fs::read_to_string(agent_dir.join("models.json")) else { return false };
    let Ok(v) = serde_json::from_str::<Value>(&text) else { return false };
    v.get("providers")
        .and_then(|p| p.get(provider))
        .and_then(|p| p.get("baseUrl"))
        .and_then(Value::as_str)
        .is_some_and(|u| {
            let u = u.to_lowercase();
            ["//localhost", "//127.0.0.1", "//[::1]"].iter().any(|h| u.contains(h))
        })
}

/// Extensiones (`-e`) del Pi que corre un «Subagente de Pilas» de Claude Code (engine/lib/pi-subagent.ts).
/// Como los subagentes de Pi, nada de lo de la sesión principal salvo `permissions.ts`, que es quien te
/// pregunta los permisos 🔐 (el guardián entra por settings.json, como en todo Pi). Sin `subagents.ts`: el
/// subagente no lanza otros (profundidad 1); sin memoria, retrospectivas ni bloques: su texto es para Claude.
const SUBAGENT_EXTENSIONS: &[&str] = &["permissions.ts"];

/// Lo que necesita Claude Code como quien hace la tarea para lanzar «Subagentes de Pilas»:
/// `PILAS_SUBAGENT_PI` (el CLI de Pi, las `-e` de arriba y los skills de Pilas; el trabajador agrega
/// `--mode rpc`, carpetas y sesión) y `PILAS_SUBAGENT_MODELS` (los modelos del catálogo de Pilas que se le
/// ofrecen). El `bool`: alguno es local (el router de llama.cpp tiene que estar arriba).
pub(crate) fn subagent_env(engine: &Path, agent_dir: &Path) -> (Vec<(String, String)>, bool) {
    let mut args = vec![pi_cli(engine).to_string_lossy().into_owned()];
    for ext in extension_files(engine) {
        if ext.file_name().and_then(|n| n.to_str()).is_some_and(|n| SUBAGENT_EXTENSIONS.contains(&n)) {
            args.push("-e".into());
            args.push(ext.to_string_lossy().into_owned());
        }
    }
    for skill in builtin_skills(engine) {
        args.push("--skill".into());
        args.push(skill.to_string_lossy().into_owned());
    }
    let models = subagent_models(agent_dir);
    let local = models.iter().any(|m| m.get("local").and_then(Value::as_bool) == Some(true));
    let env = vec![
        ("PILAS_SUBAGENT_PI".to_string(), Value::from(args).to_string()),
        ("PILAS_SUBAGENT_MODELS".to_string(), Value::from(models).to_string()),
    ];
    (env, local)
}

/// Los modelos de Pi que están a la vista en Pilas (`enabledModels`, lista explícita `proveedor/id`), sin
/// los de Claude Code ni Codex (no son de Pi). `{"id", "local"?}`. Sin lista, vacío: el trabajador acepta
/// cualquier `proveedor/id` y Pi dice si no existe.
fn subagent_models(agent_dir: &Path) -> Vec<Value> {
    let settings = read_settings(agent_dir).unwrap_or(Value::Null);
    let mut seen = std::collections::HashSet::new();
    settings
        .get("enabledModels")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|m| m.contains('/') && !m.contains('*'))
        .filter(|m| !m.starts_with(crate::worker::CLAUDE_PREFIX) && !m.starts_with(crate::worker::CODEX_PREFIX))
        .filter(|m| seen.insert(m.to_string()))
        .map(|m| {
            if is_local_model(agent_dir, m) {
                serde_json::json!({ "id": m, "local": true })
            } else {
                serde_json::json!({ "id": m })
            }
        })
        .collect()
}

/// `~/.pilas/agent/settings.json` (vacío si no existe).
fn read_settings(agent_dir: &Path) -> Result<Value, String> {
    let path = agent_dir.join("settings.json");
    match std::fs::read_to_string(&path) {
        Ok(t) => serde_json::from_str(&t).map_err(|e| format!("settings.json inválido ({}): {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Object(Default::default())),
        Err(e) => Err(format!("no pude leer {}: {e}", path.display())),
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub provider: String,
    pub id: String,
    pub context: String,
    pub reasoning: bool,
    pub images: bool,
    /// Qué razonamiento se puede elegir (docs/UX-RAZONAMIENTO.md). Falta si no hay nada que elegir.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<Thinking>,
}

/// Razonamiento de un modelo. De Pi: lo que de verdad cambia la petición (engine/lib/thinking.ts, sin
/// mandar nada): `levels` en orden, `switch` si solo es «no»/«sí» y `alias` (nivel de Pi → el que lo
/// representa: en GLM-5-Turbo «medium» manda lo mismo que «high»). De Claude Code y Codex: los de su CLI
/// (`cli`; sin elegir, decide el CLI). `start`: con el que arranca hoy (`None` = lo decide el CLI).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Thinking {
    pub levels: Vec<String>,
    pub switch: bool,
    pub alias: std::collections::BTreeMap<String, String>,
    pub start: Option<String>,
    pub cli: bool,
    /// Codex: el nivel del modelo cuando no eliges (de su catálogo).
    pub cli_default: Option<String>,
}

/// Los niveles de Pi, de menos a más.
pub const THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

fn level_rank(l: &str) -> usize {
    THINKING_LEVELS.iter().position(|x| *x == l).unwrap_or(THINKING_LEVELS.len())
}

/// El elegible más cercano a `want` (empate: el de arriba, como Pi: «medium» → «high» en GLM-5.4).
pub fn nearest_level(levels: &[String], want: &str) -> Option<String> {
    if levels.iter().any(|l| l == want) {
        return Some(want.to_string());
    }
    let w = level_rank(want) as i64;
    levels.iter().min_by_key(|l| ((level_rank(l) as i64 - w).abs(), std::cmp::Reverse(level_rank(l)))).cloned()
}

/// Con qué nivel arranca hoy `key` (ver `Thinking::start`).
pub fn thinking_start(t: &Thinking, settings: &Value, key: &str) -> Option<String> {
    let saved = settings.get("modelThinkingLevels").and_then(|m| m.get(key)).and_then(Value::as_str).filter(|v| !v.is_empty());
    if t.cli {
        return saved.filter(|s| t.levels.iter().any(|l| l == s)).map(String::from).or_else(|| t.cli_default.clone());
    }
    let want = saved.or_else(|| settings.get("defaultThinkingLevel").and_then(Value::as_str)).unwrap_or("medium");
    t.alias.get(want).cloned().or_else(|| nearest_level(&t.levels, want))
}

/// Los niveles de `--effort` que anuncia `claude --help` («(low, medium, high, xhigh, max)»).
pub fn parse_effort_help(help: &str) -> Vec<String> {
    let mut lines = help.lines().skip_while(|l| !l.trim_start().starts_with("--effort"));
    let Some(first) = lines.next() else { return vec![] };
    let mut text = first.to_string();
    for l in lines.take_while(|l| !l.trim_start().starts_with('-')) {
        text.push(' ');
        text.push_str(l.trim());
    }
    let Some(inner) = text.split_once('(').and_then(|(_, r)| r.split_once(')')).map(|(i, _)| i.to_string()) else { return vec![] };
    inner.split(',').map(|w| w.trim().to_string()).filter(|w| !w.is_empty() && w.len() <= 12 && w.chars().all(|c| c.is_ascii_lowercase())).collect()
}

static CLAUDE_EFFORT: StdMutex<Option<(PathBuf, Vec<String>)>> = StdMutex::new(None);

/// Los niveles de `--effort` del Claude Code instalado (se leen una vez por binario).
pub fn claude_effort_levels() -> Vec<String> {
    let Some(bin) = claude_bin() else { return vec![] };
    let mut cache = CLAUDE_EFFORT.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((b, l)) = cache.as_ref().filter(|(b, _)| *b == bin) {
        let _ = b;
        return l.clone();
    }
    let levels = match crate::codex::run(&bin, &["--help"], std::time::Duration::from_secs(15)) {
        Ok((_, out, _)) => parse_effort_help(&out),
        Err(_) => vec![],
    };
    *cache = Some((bin, levels.clone()));
    levels
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalog {
    /// Modelos con credenciales (`pi --list-models`), sin filtrar.
    pub models: Vec<ModelInfo>,
    /// `proveedor/id` con el que Pi arranca (`defaultProvider` + `defaultModel`).
    pub default_model: Option<String>,
    /// Patrones `enabledModels` (vacío = todos); la UI filtra con ellos.
    pub enabled_patterns: Vec<String>,
    /// Proveedores del catálogo que se pagan por uso (billing.rs): solo de ellos se muestran precios.
    pub pay_per_use: Vec<String>,
    /// Nombre con versión de cada modelo de Claude Code (`opus` → «Opus 5.6»; claude_models.rs).
    pub claude_names: std::collections::BTreeMap<String, String>,
}

/// La tabla de `pi --list-models`: `provider  model  context  max-out  thinking  images`.
fn parse_model_table(text: &str) -> Vec<ModelInfo> {
    let mut lines = text.lines().map(str::trim_end).filter(|l| !l.trim().is_empty());
    let Some(head) = lines.next() else { return vec![] };
    let cols: Vec<&str> = head.split_whitespace().collect();
    if cols.first() != Some(&"provider") || cols.get(1) != Some(&"model") {
        return vec![];
    }
    lines
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            (f.len() >= 6).then(|| ModelInfo {
                provider: f[0].to_string(),
                id: f[1].to_string(),
                context: f[2].to_string(),
                reasoning: f[4] == "yes",
                images: f[5] == "yes",
                thinking: None,
            })
        })
        .collect()
}

/// Modelos disponibles sin abrir una sesión (~3 s: arranca Node). Sin extensiones: los
/// proveedores salen de `models.json` y de las credenciales.
pub fn list_models(engine: &Path, agent_dir: &Path) -> Result<Vec<ModelInfo>, String> {
    let cli = pi_cli(engine);
    if !cli.is_file() {
        return Err(format!("no encontré Pi en {}. Ejecuta `npm install` dentro de engine/.", cli.display()));
    }
    let node = node();
    let mut cmd = Command::new(node);
    cmd.arg(&cli).arg("--agent-dir").arg(agent_dir).arg("--list-models").env("PI_SKIP_VERSION_CHECK", "1");
    crate::platform::prepare_std(&mut cmd);
    let child = cmd
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("no pude lanzar Node/Pi: {e}. ¿Está `node` en el PATH?"))?;
    crate::platform::tie_std(&child);
    let out = child.wait_with_output().map_err(|e| format!("Pi --list-models: {e}"))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let models = parse_model_table(&text);
    if models.is_empty() {
        let err = String::from_utf8_lossy(&out.stderr);
        // Sin ningún proveedor conectado (primera vez): lista vacía, no error — Equipo › Modelos tiene
        // que poder abrirse para conectar uno.
        if out.status.success() && format!("{text}{err}").contains("No models available") {
            return Ok(Vec::new());
        }
        return Err(format!("Pi no listó modelos: {}", err.trim().lines().last().unwrap_or("sin salida")));
    }
    Ok(models)
}

/// Catálogo en memoria (se pide una vez por sesión de Pilas o al pulsar «actualizar»).
#[derive(Default)]
pub struct ModelsCache(StdMutex<Option<Vec<ModelInfo>>>);

impl ModelsCache {
    /// Otra versión de Pi puede traer otros modelos: la próxima vez se vuelven a pedir.
    pub fn clear(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }
}

#[tauri::command]
pub async fn models_list(cache: State<'_, ModelsCache>, pool: State<'_, std::sync::Arc<crate::pool::Pool>>, refresh: Option<bool>) -> Result<ModelCatalog, String> {
    let agent = agent_dir()?;
    let cached = cache.0.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let models = match cached.filter(|_| !refresh.unwrap_or(false)) {
        Some(m) => m,
        None => {
            let (engine, agent2) = (engine_dir(), agent.clone());
            let list = tauri::async_runtime::spawn_blocking(move || list_models(&engine, &agent2));
            // A la vez: qué razonamiento se puede elegir en cada modelo (no manda nada a ningún proveedor).
            let (engine3, empty) = (engine_dir(), serde_json::json!({}));
            let opts = crate::helpers::run(&engine3, &agent, "thinking", &empty, std::time::Duration::from_secs(40));
            let (list, opts) = tokio::join!(list, opts);
            let mut m = list.map_err(|e| e.to_string())??;
            if let Ok(o) = opts {
                for info in m.iter_mut() {
                    let key = format!("{}/{}", info.provider, info.id);
                    info.thinking = o.get("models").and_then(|x| x.get(&key)).and_then(|t| serde_json::from_value::<Thinking>(t.clone()).ok()).filter(|t| t.levels.len() > 1);
                }
            }
            *cache.0.lock().unwrap_or_else(|p| p.into_inner()) = Some(m.clone());
            m
        }
    };
    let settings = read_settings(&agent)?;
    let s = |k: &str| settings.get(k).and_then(Value::as_str).filter(|v| !v.is_empty());
    let list = |k: &str| -> Option<Vec<String>> { settings.get(k).and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()) };
    let mut models = models;
    let mut enabled_patterns = list("enabledModels").unwrap_or_default();
    let mut claude_names = std::collections::BTreeMap::new();
    // Claude Code (si está instalado): la tarea entera la hace su CLI (worker.rs), con los modelos que hay
    // hoy (claude_models.rs). A la vista los que guardaste en `pilasClaudeModels` (mientras no elijas, todos
    // menos los de versión fija, que esperan en «Ver ocultos»).
    if let Some(bin) = claude_bin() {
        if enabled_patterns.is_empty() {
            // «Todos», dicho uno por uno: si no, los de versión fija también saldrían.
            enabled_patterns = models.iter().map(|m| format!("{}/{}", m.provider, m.id)).collect();
        }
        let visible = list(CLAUDE_VISIBLE_KEY);
        let known = list(CLAUDE_KNOWN_KEY);
        let (effort, cli) = tauri::async_runtime::spawn_blocking(move || (claude_effort_levels(), crate::claude_update::installed_version(&bin))).await.unwrap_or_default();
        let known_models = crate::claude_models::load(&agent);
        if cli.as_deref().is_some_and(|v| v != known_models.cli) {
            // Primera vez, o Claude Code se actualizó: la lista se pide ya; al llegar, la ventana se repinta.
            let pool = pool.inner().clone();
            tauri::async_runtime::spawn(async move { crate::claude_models::sync(&pool, None).await });
        }
        for e in known_models.entries(cli.as_deref()) {
            let key = format!("{}{}", crate::worker::CLAUDE_PREFIX, e.value);
            if claude_visible(&key, visible.as_deref(), known.as_deref(), e.pinned) {
                enabled_patterns.push(key);
            }
            // Los niveles de ESE modelo; si no se saben, los del `--help` del CLI.
            let levels = e.efforts.unwrap_or_else(|| effort.clone());
            let thinking = (levels.len() > 1).then(|| Thinking { levels, cli: true, ..Default::default() });
            claude_names.insert(e.value.clone(), e.name);
            models.push(ModelInfo { provider: "claude-code".into(), id: e.value, context: e.context, reasoning: true, images: true, thinking });
        }
    }
    // Codex CLI (si está instalado): igual que Claude Code, con los modelos de su catálogo (codex.rs).
    if crate::codex::codex_bin().is_some() {
        let visible = list(CODEX_VISIBLE_KEY);
        for (id, context) in crate::codex::models() {
            let key = format!("{}{id}", crate::worker::CODEX_PREFIX);
            if !enabled_patterns.is_empty() && visible.as_ref().is_none_or(|v| v.contains(&key)) {
                enabled_patterns.push(key);
            }
            let thinking = crate::codex::reasoning_of(&id).filter(|(l, _)| l.len() > 1).map(|(levels, cli_default)| Thinking { levels, cli: true, cli_default, ..Default::default() });
            models.push(ModelInfo { provider: "codex-cli".into(), id, context, reasoning: true, images: true, thinking });
        }
    }
    // Con qué nivel arranca hoy cada uno (cambia con Equipo › Modelos sin volver a preguntar a Pi).
    for m in models.iter_mut() {
        let key = format!("{}/{}", m.provider, m.id);
        if let Some(t) = m.thinking.as_mut() {
            t.start = thinking_start(t, &settings, &key);
        }
    }
    let billing = crate::billing::Billing::load(&agent);
    let mut pay_per_use: Vec<String> = models.iter().map(|m| m.provider.clone()).filter(|p| billing.provider_pays(p)).collect();
    pay_per_use.sort();
    pay_per_use.dedup();
    Ok(ModelCatalog { models, default_model: s("defaultProvider").zip(s("defaultModel")).map(|(p, m)| format!("{p}/{m}")), enabled_patterns, pay_per_use, claude_names })
}

/// Modelos de Claude Code a la vista (en settings.json de Pilas; Pi no lo lee).
const CLAUDE_VISIBLE_KEY: &str = "pilasClaudeModels";
/// Modelos de Claude Code que existían cuando se guardó `pilasClaudeModels`.
const CLAUDE_KNOWN_KEY: &str = "pilasClaudeModelsKnown";
/// Los que había antes de que se anotara `pilasClaudeModelsKnown` (14 dic, al llegar Fable).
const CLAUDE_KNOWN_BEFORE: [&str; 3] = ["claude-code/opus", "claude-code/sonnet", "claude-code/haiku"];

/// ¿Va a la vista este modelo de Claude Code? Sin lista elegida, todos. Con lista, los elegidos y los
/// que no existían cuando se eligió (un modelo nuevo no queda oculto porque nadie lo pudo elegir). Los de
/// versión fija (`pinned`: «Opus 5.5» cuando «Opus» ya es el 5.6), solo si se eligieron.
fn claude_visible(key: &str, visible: Option<&[String]>, known: Option<&[String]>, pinned: bool) -> bool {
    if visible.is_some_and(|v| v.iter().any(|x| x == key)) {
        return true;
    }
    if pinned || visible.is_none() {
        return !pinned;
    }
    match known {
        Some(k) => !k.iter().any(|v| v == key),
        None => !CLAUDE_KNOWN_BEFORE.contains(&key),
    }
}
/// Lo mismo para Codex CLI.
const CODEX_VISIBLE_KEY: &str = "pilasCodexModels";

/// `PILAS_CLAUDE_BIN` / `PILAS_CODEX_BIN`: la ruta de un CLI que existe (pruebas con uno falso) o
/// `ninguno` (como si no estuviera instalado: probar el asistente de primera vez). `None` = buscarlo.
pub(crate) fn bin_override(v: Option<std::ffi::OsString>) -> Option<Option<PathBuf>> {
    let v = v?;
    if v == "ninguno" {
        return Some(None);
    }
    let p = PathBuf::from(v);
    p.is_file().then_some(Some(p))
}

/// El CLI de Claude Code: `PILAS_CLAUDE_BIN` (pruebas) o `claude` en el PATH o en `~/.local/bin`.
pub(crate) fn claude_bin() -> Option<PathBuf> {
    if let Some(p) = bin_override(std::env::var_os("PILAS_CLAUDE_BIN")) {
        return p;
    }
    let names: &[&str] = if cfg!(windows) { &["claude.exe", "claude.cmd"] } else { &["claude"] };
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local").join("bin"));
    }
    dirs.iter().flat_map(|d| names.iter().map(move |n| d.join(n))).find(|p| p.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Razonamiento (docs/UX-RAZONAMIENTO.md): el nivel con el que arranca cada modelo, como lo pone Pi.
    #[test]
    fn razonamiento_con_el_que_arranca() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        // GLM-5.4: bajo · alto · máximo. «medium» (el de Pi por omisión) → alto, «xhigh» → máximo, «off» → bajo.
        assert_eq!(nearest_level(&s(&["low", "high", "max"]), "medium").as_deref(), Some("high"));
        assert_eq!(nearest_level(&s(&["low", "high", "max"]), "xhigh").as_deref(), Some("max"));
        assert_eq!(nearest_level(&s(&["low", "high", "max"]), "off").as_deref(), Some("low"));
        assert_eq!(nearest_level(&[], "high"), None);
        let glm54 = Thinking { levels: s(&["low", "high", "max"]), alias: [("low", "low"), ("high", "high"), ("max", "max")].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(), ..Default::default() };
        let turbo = Thinking {
            levels: s(&["off", "high"]),
            switch: true,
            alias: [("off", "off"), ("minimal", "high"), ("low", "high"), ("medium", "high"), ("high", "high")].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect(),
            ..Default::default()
        };
        let none = serde_json::json!({});
        assert_eq!(thinking_start(&glm54, &none, "zai/glm-5.4").as_deref(), Some("high"));
        assert_eq!(thinking_start(&turbo, &none, "zai/glm-5-turbo").as_deref(), Some("high"), "«medium» manda lo mismo que «high»");
        let saved = serde_json::json!({"defaultThinkingLevel": "low", "modelThinkingLevels": {"zai/glm-5.4": "max", "claude-code/opus": "xhigh"}});
        assert_eq!(thinking_start(&glm54, &saved, "zai/glm-5.4").as_deref(), Some("max"));
        assert_eq!(thinking_start(&turbo, &saved, "zai/glm-5-turbo").as_deref(), Some("high"), "el general «low» también es «sí»");
        // Los CLI: lo guardado si lo admiten; si no, lo que diga el CLI (Codex trae el suyo).
        let claude = Thinking { levels: s(&["low", "medium", "high", "xhigh", "max"]), cli: true, ..Default::default() };
        assert_eq!(thinking_start(&claude, &saved, "claude-code/opus").as_deref(), Some("xhigh"));
        assert_eq!(thinking_start(&claude, &saved, "claude-code/sonnet"), None);
        let codex = Thinking { levels: s(&["low", "medium", "high"]), cli: true, cli_default: Some("medium".into()), ..Default::default() };
        assert_eq!(thinking_start(&codex, &serde_json::json!({"modelThinkingLevels": {"codex-cli/gpt-a": "ultra"}}), "codex-cli/gpt-a").as_deref(), Some("medium"));
    }

    #[test]
    fn niveles_de_effort_de_claude_code() {
        let help = "Options:\n  --disallowedTools <tools...>          Comma\n                                        Edit\")\n  --effort <level>                      Effort level for the current session\n                                        (low, medium, high, xhigh, max)\n  --environment <environment_id>        Create a new cloud session (a, b)\n";
        assert_eq!(parse_effort_help(help), vec!["low", "medium", "high", "xhigh", "max"]);
        assert!(parse_effort_help("Options:\n  --model <m>   (opus, sonnet)\n").is_empty());
        assert!(parse_effort_help("  --effort <level>   Effort level\n  --other (a, b)\n").is_empty(), "sin lista propia no toma la de otra opción");
    }

    #[test]
    fn modelos_de_claude_a_la_vista() {
        let v = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // Sin lista: todos.
        assert!(claude_visible("claude-code/fable", None, None, false));
        // Lista de antes (sin «conocidos»): Fable no existía, sale; Haiku sí existía y no se eligió, no sale.
        let before = v(&["claude-code/opus", "claude-code/sonnet"]);
        assert!(claude_visible("claude-code/fable", Some(&before), None, false));
        assert!(!claude_visible("claude-code/haiku", Some(&before), None, false));
        assert!(claude_visible("claude-code/opus", Some(&before), None, false));
        // Lista con «conocidos»: ocultar Fable a propósito se respeta; uno más nuevo sale.
        let known = v(&["claude-code/opus", "claude-code/sonnet", "claude-code/haiku", "claude-code/fable"]);
        assert!(!claude_visible("claude-code/fable", Some(&before), Some(&known), false));
        assert!(claude_visible("claude-code/otro", Some(&before), Some(&known), false));
        // Los de versión fija, solo si los encendiste (con o sin lista).
        assert!(!claude_visible("claude-code/claude-opus-5-5", None, None, true));
        assert!(!claude_visible("claude-code/claude-opus-5-5", Some(&before), Some(&known), true));
        assert!(claude_visible("claude-code/claude-opus-5-5", Some(&v(&["claude-code/claude-opus-5-5"])), Some(&known), true));
    }

    #[test]
    fn cli_fijado_o_ninguno() {
        assert_eq!(bin_override(None), None);
        assert_eq!(bin_override(Some("ninguno".into())), Some(None));
        // Una ruta que no existe no manda: se busca como siempre.
        assert_eq!(bin_override(Some("/no/existe/claude".into())), None);
        let exe = std::env::current_exe().unwrap();
        assert_eq!(bin_override(Some(exe.clone().into_os_string())), Some(Some(exe)));
    }

    #[test]
    fn tabla_de_modelos() {
        let t = "provider  model                  context  max-out  thinking  images
                 lmstudio  qwen/qwen4-35b-a3b     128K     16.4K    no        no    
                 zai       glm-5.4                1M       131.1K   yes       yes   
";
        let m = parse_model_table(t);
        assert_eq!(m.len(), 2);
        assert_eq!((m[0].provider.as_str(), m[0].id.as_str(), m[0].reasoning), ("lmstudio", "qwen/qwen4-35b-a3b", false));
        assert_eq!((m[1].id.as_str(), m[1].context.as_str(), m[1].reasoning, m[1].images), ("glm-5.4", "1M", true, true));
        assert!(parse_model_table("Error: no models").is_empty());
    }

    /// Lo que traba el archivo un instante no es una falla; lo que no se quita, sí.
    #[test]
    fn renombrar_espera_a_que_se_pueda() {
        let tmp = std::env::temp_dir().join(format!("pilas-pi-renombrar-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let (from, to) = (tmp.join("copia.parte"), tmp.join("luego").join("copia.db"));
        std::fs::write(&from, "completa").unwrap();
        assert!(rename_retry(&from, &to, 2).is_err() && from.is_file(), "todavía no hay a dónde");
        let dir = tmp.join("luego");
        let later = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(60));
            std::fs::create_dir(dir).unwrap();
        });
        rename_retry(&from, &to, 500).unwrap();
        later.join().unwrap();
        assert!(to.is_file() && !from.exists());
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn modelos_locales_y_predeterminado() {
        let tmp = std::env::temp_dir().join(format!("pilas-pi-locales-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(
            tmp.join("models.json"),
            r#"{"providers": {"mi-llama": {"baseUrl": "http://127.0.0.1:8080/v1"}, "nube": {"baseUrl": "https://api.x.ai/v1"}}}"#,
        )
        .unwrap();
        std::fs::write(tmp.join("settings.json"), r#"{"defaultProvider": "zai", "defaultModel": "glm-5.4"}"#).unwrap();
        assert!(is_local_model(&tmp, "lmstudio/qwen3") && is_local_model(&tmp, "ollama/gemma"));
        assert!(is_local_model(&tmp, "mi-llama/x"));
        assert!(!is_local_model(&tmp, "nube/x") && !is_local_model(&tmp, "zai/glm-5.4"));
        assert_eq!(default_model(&tmp).as_deref(), Some("zai/glm-5.4"));
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn subagentes_de_pilas_para_claude_code() {
        let tmp = std::env::temp_dir().join(format!("pilas-pi-subagentes-{}", std::process::id()));
        let engine = tmp.join("engine");
        std::fs::create_dir_all(engine.join("extensions")).unwrap();
        std::fs::create_dir_all(engine.join("skills").join("office")).unwrap();
        std::fs::write(engine.join("skills").join("office").join("SKILL.md"), "x").unwrap();
        for ext in ["permissions.ts", "subagents.ts", "memory.ts", "claude-code.ts"] {
            std::fs::write(engine.join("extensions").join(ext), "").unwrap();
        }
        let agent = tmp.join("agent");
        std::fs::create_dir_all(&agent).unwrap();
        std::fs::write(agent.join("models.json"), r#"{"providers": {"mi-llama": {"baseUrl": "http://127.0.0.1:8080/v1"}}}"#).unwrap();
        std::fs::write(
            agent.join("settings.json"),
            r#"{"enabledModels": ["zai/glm-5.3", "claude-code/opus", "codex-cli/gpt-5", "mi-llama/qwen", "*glm*", "zai/glm-5.3"]}"#,
        )
        .unwrap();
        let (env, local) = subagent_env(&engine, &agent);
        let get = |k: &str| serde_json::from_str::<Value>(&env.iter().find(|(n, _)| n == k).unwrap().1).unwrap();
        // Solo modelos de Pi a la vista, sin repetir; el local va marcado.
        assert_eq!(get("PILAS_SUBAGENT_MODELS"), serde_json::json!([{"id": "zai/glm-5.3"}, {"id": "mi-llama/qwen", "local": true}]));
        assert!(local);
        // El CLI primero; de las extensiones, solo permisos (sin subagentes: profundidad 1); los skills sí.
        let args: Vec<String> = serde_json::from_value(get("PILAS_SUBAGENT_PI")).unwrap();
        assert_eq!(args[0], pi_cli(&engine).to_string_lossy());
        let exts: Vec<&String> = args.windows(2).filter(|w| w[0] == "-e").map(|w| &w[1]).collect();
        assert_eq!(exts.len(), 1);
        assert!(exts[0].ends_with("permissions.ts"));
        assert!(args.windows(2).any(|w| w[0] == "--skill" && w[1].ends_with("office")));
        // Sin lista explícita: ninguno (el trabajador acepta proveedor/id y Pi dice si no existe).
        std::fs::write(agent.join("settings.json"), "{}").unwrap();
        let (env, local) = subagent_env(&engine, &agent);
        assert_eq!(env[1].1, "[]");
        assert!(!local);
        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn ajustes_que_pilas_necesita() {
        let tmp = std::env::temp_dir().join(format!("pilas-pi-{}", std::process::id()));
        let engine = tmp.join("engine");
        std::fs::create_dir_all(engine.join("guard")).unwrap();
        std::fs::write(engine.join("guard").join("index.ts"), "").unwrap();
        let agent = tmp.join("agent");
        std::fs::create_dir_all(&agent).unwrap();
        let read = || serde_json::from_str::<Value>(&std::fs::read_to_string(agent.join("settings.json")).unwrap()).unwrap();
        // Sin settings.json: guardián primero y reintentos de Pilas.
        ensure_guard_extension(&agent, &engine).unwrap();
        let s = read();
        assert!(s["extensions"][0].as_str().unwrap().ends_with("index.ts"));
        assert_eq!(s["retry"]["maxRetries"], 5);
        // Un bloque retry propio no se toca; otra extensión se conserva después del guardián.
        std::fs::write(agent.join("settings.json"), r#"{"retry": {"maxRetries": 1}, "extensions": ["C:\\otra\\ext.ts"]}"#).unwrap();
        ensure_guard_extension(&agent, &engine).unwrap();
        let s = read();
        assert_eq!(s["retry"], serde_json::json!({"maxRetries": 1}));
        assert_eq!(s["extensions"].as_array().unwrap().len(), 2);
        assert!(s["extensions"][1].as_str().unwrap().ends_with("ext.ts"));
        // El motor cambió de lugar: queda solo el guardián del nuevo.
        let moved = tmp.join("Pilas.app").join("Contents").join("Resources").join("engine");
        std::fs::create_dir_all(moved.join("guard")).unwrap();
        std::fs::write(moved.join("guard").join("index.ts"), "").unwrap();
        ensure_guard_extension(&agent, &moved).unwrap();
        let s = read();
        assert_eq!(s["extensions"][0].as_str().unwrap(), moved.join("guard").join("index.ts").to_string_lossy());
        assert_eq!(s["extensions"].as_array().unwrap().len(), 2);
        assert!(ensure_guard_extension(&agent, &tmp.join("sin-motor")).is_err(), "sin guardián no se arranca");
        std::fs::remove_dir_all(&tmp).ok();
    }
}

#[cfg(test)]
mod engine_dir_tests {
    use super::{engine_dir, node_for, staged_engine};
    use std::path::{Path, PathBuf};

    #[test]
    fn en_desarrollo_es_la_del_repo() {
        // El exe de las pruebas corre en target/debug: aunque cargo haya copiado ahí `resources/engine`,
        // se usa el del repo.
        assert!(engine_dir().join("scripts").join("smoke-rpc.mjs").is_file());
    }

    #[test]
    fn el_node_del_motor_antes_que_el_del_sistema() {
        let engine = std::env::temp_dir().join(format!("pilas-node-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&engine);
        assert_eq!(node_for(&engine, None), PathBuf::from("node"), "en desarrollo y en Windows, el del PATH");
        let packed = engine.join("node").join("bin").join("node");
        std::fs::create_dir_all(packed.parent().unwrap()).unwrap();
        std::fs::write(&packed, "").unwrap();
        assert_eq!(node_for(&engine, None), packed);
        assert_eq!(node_for(&engine, Some("".into())), packed, "vacía es como si no estuviera");
        assert_eq!(node_for(&engine, Some("/otro/node".into())), PathBuf::from("/otro/node"));
        let _ = std::fs::remove_dir_all(&engine);
    }

    #[test]
    fn el_motor_empaquetado_solo_fuera_de_target() {
        let base = std::env::temp_dir().join(format!("pilas-engine-dir-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let manifest = base.join("repo").join("src-tauri");
        let installed = base.join("Pilas");
        let in_target = manifest.join("target").join("release");
        for d in [&installed, &in_target] {
            std::fs::create_dir_all(d.join("resources").join("engine")).unwrap();
            std::fs::write(d.join("resources").join("engine").join("package.json"), "{}").unwrap();
        }
        assert_eq!(staged_engine(Some(&installed.join("pilas.exe")), &manifest), Some(installed.join("resources").join("engine")));
        assert_eq!(staged_engine(Some(&in_target.join("pilas.exe")), &manifest), None, "en target: el del repo");
        // Mayúsculas y barras distintas: sigue siendo target.
        let shouted = in_target.to_string_lossy().to_uppercase().replace('\\', "/");
        assert_eq!(staged_engine(Some(&Path::new(&shouted).join("pilas.exe")), &manifest), None);
        assert_eq!(staged_engine(None, &manifest), None);
        // macOS: el motor va en Contents/Resources, no junto al exe.
        let app = base.join("Pilas.app").join("Contents");
        let exe = app.join("MacOS").join("pilas");
        assert_eq!(staged_engine(Some(&exe), &manifest), None, "sin motor adentro");
        std::fs::create_dir_all(app.join("Resources").join("engine")).unwrap();
        std::fs::write(app.join("Resources").join("engine").join("package.json"), "{}").unwrap();
        assert_eq!(staged_engine(Some(&exe), &manifest), Some(app.join("Resources").join("engine")));
        let built = in_target.join("bundle").join("macos").join("Pilas.app").join("Contents");
        std::fs::create_dir_all(built.join("Resources").join("engine")).unwrap();
        std::fs::write(built.join("Resources").join("engine").join("package.json"), "{}").unwrap();
        assert_eq!(staged_engine(Some(&built.join("MacOS").join("pilas")), &manifest), None, "recién compilada: el del repo");
        let _ = std::fs::remove_dir_all(&base);
    }
}
