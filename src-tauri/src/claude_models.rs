//! Los modelos de Claude Code, siempre al día y sin lista fija en Pilas (docs/UX-EQUIPO.md › Modelos de
//! Claude al día).
//!
//! Tres pasos, cada uno con su fuente:
//!
//! 1. **Lo que conoce el Claude Code instalado.** `claude -p --input-format stream-json` contesta un
//!    `initialize` con su lista (`value`, `resolvedModel`, `displayName`, `supportedEffortLevels`) sin mandar
//!    nada al modelo. Se pide si cambió el CLI y una vez al día.
//! 2. **Lo que Anthropic ya publicó.** La página oficial de modelos en Markdown (`MODELS_URLS`) trae el
//!    «Claude API ID» de los vigentes y el contexto de todos. Cada 6 h. Un modelo recién salido aparece ahí
//!    el mismo día, y el CLI instalado lo corre por su nombre aunque todavía no lo conozca (medido: 2.1.333
//!    con `claude-opus-5-6`, que llegó en la 2.1.354).
//! 3. **¿Tu cuenta lo tiene?** Antes de mostrar uno que el CLI no lista se prueba UNA vez con una petición
//!    mínima (~560 tokens de entrada). Si contesta, queda; si no existe para tu cuenta (400/403/404) no se
//!    muestra y se vuelve a ver al día siguiente. Sin red o sin cupo no se decide nada.
//!
//! **Los alias siguen al más nuevo.** `opus`, `sonnet`, `haiku` y `fable` los resuelve el CLI; si ya hay uno
//! más nuevo que el suyo, Pilas se lo dice con la variable oficial (`ANTHROPIC_DEFAULT_OPUS_MODEL`…,
//! code.claude.com/docs › Model configuration) al arrancar cada tarea (`alias_env`). Al actualizar Claude Code
//! deja de hacer falta y se quita sola. Los de versión fija («Opus 5.5») quedan para quien los quiera, ocultos
//! mientras no se enciendan.

use std::collections::BTreeMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::pool::{AppEvent, Pool};

/// Lo que se sabe de los modelos (en la carpeta del agente). Solo lo escribe Pilas.
pub const CATALOG_FILE: &str = "claude-catalog.json";
/// La página de modelos de Anthropic en Markdown: la dirección de hoy y la de siempre (redirige).
pub const MODELS_URLS: [&str; 2] = ["https://platform.claude.com/docs/en/models/overview.md", "https://docs.claude.com/en/docs/about-claude/models/overview.md"];

const HOUR_MS: i64 = 3_600_000;
const LIST_EVERY: i64 = 24 * HOUR_MS;
const PUBLISHED_EVERY: i64 = 6 * HOUR_MS;
/// El `initialize` contesta en ~0.2 s; un CLI viejo que no lo entiende se queda esperando un mensaje.
const LIST_TIMEOUT: Duration = Duration::from_secs(15);
const CHECK_TIMEOUT: Duration = Duration::from_secs(60);

/// Alias que el CLI deja mover con `ANTHROPIC_DEFAULT_<ALIAS>_MODEL`; también los que se ofrecen mientras no
/// se sabe qué lista el CLI instalado.
const ALIASES: [&str; 4] = ["opus", "sonnet", "haiku", "fable"];

// ── Nombres ──────────────────────────────────────────────────────────────────────────────────────────

/// `claude-opus-5-5` → («opus», [5, 5]); `claude-haiku-4-5-20251001` → («haiku», [4, 5]). `None` si no es
/// un modelo con esa forma (`claude-3-5-sonnet-…`, otra cosa).
pub fn parse_id(id: &str) -> Option<(String, Vec<u32>)> {
    let mut parts = id.strip_prefix("claude-")?.split('-');
    let family = parts.next().filter(|f| !f.is_empty() && f.chars().all(|c| c.is_ascii_lowercase()))?;
    let rest: Vec<&str> = parts.collect();
    let digits = |p: &str| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit());
    let version: Vec<u32> = rest.iter().take_while(|p| digits(p) && p.len() <= 2).filter_map(|p| p.parse().ok()).collect();
    // Después de la versión, solo la fecha de los de antes.
    let tail = &rest[version.len()..];
    let dated = tail.len() == 1 && tail[0].len() == 8 && digits(tail[0]);
    (!version.is_empty() && version.len() <= 3 && (tail.is_empty() || dated)).then(|| (family.to_string(), version))
}

fn title(word: &str) -> String {
    let mut c = word.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

/// «Opus 5.5» de `claude-opus-5-5`; «Opus» de `opus`; lo demás, tal cual.
pub fn pretty(id: &str) -> String {
    match parse_id(id) {
        Some((family, v)) => format!("{} {}", title(&family), v.iter().map(u32::to_string).collect::<Vec<_>>().join(".")),
        None if ALIASES.contains(&id) => title(id),
        None => id.to_string(),
    }
}

/// Cómo se llama en las direcciones de la página de modelos: `opus-5-5`.
fn slug(id: &str) -> Option<String> {
    let (family, v) = parse_id(id)?;
    Some(format!("{family}-{}", v.iter().map(u32::to_string).collect::<Vec<_>>().join("-")))
}

// ── Lo que se sabe ───────────────────────────────────────────────────────────────────────────────────

/// Un renglón de la lista del CLI.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Listed {
    /// Lo que se le pide: un alias (`opus`) o un modelo (`claude-opus-5-5`).
    pub value: String,
    /// El modelo que contesta.
    pub id: String,
    pub efforts: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Checked {
    pub ok: bool,
    pub at: i64,
    /// Con qué CLI se probó: con otro se vuelve a ver un «no».
    pub cli: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Catalog {
    /// La versión del CLI que dio `listed`: con otra instalada, no vale.
    pub cli: String,
    pub listed_at: i64,
    pub listed: Vec<Listed>,
    pub published_at: i64,
    /// Los vigentes según Anthropic.
    pub published: Vec<String>,
    /// Contexto de cada modelo (`opus-5-5` → «1M»).
    pub contexts: BTreeMap<String, String>,
    pub checked: BTreeMap<String, Checked>,
    /// Los que ya se avisaron (o ya estaban la primera vez).
    pub seen: Vec<String>,
}

/// Un modelo como se ofrece en Pilas (`claude-code/<value>`).
#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub value: String,
    pub name: String,
    /// El modelo que contesta hoy (`None`: no se sabe con este CLI).
    pub target: Option<String>,
    /// Niveles de `--effort` (`None`: no se sabe; vacío: no tiene).
    pub efforts: Option<Vec<String>>,
    pub context: String,
    /// Versión fija de una familia que ya tiene una más nueva: oculto mientras no se encienda.
    pub pinned: bool,
}

pub fn load(agent_dir: &Path) -> Catalog {
    std::fs::read_to_string(agent_dir.join(CATALOG_FILE)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save(agent_dir: &Path, c: &Catalog) -> Result<(), String> {
    let text = serde_json::to_string_pretty(c).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(agent_dir).map_err(|e| e.to_string())?;
    let tmp = agent_dir.join(format!("{CATALOG_FILE}.{}.tmp", std::process::id()));
    std::fs::write(&tmp, format!("{text}\n")).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, agent_dir.join(CATALOG_FILE)).map_err(|e| e.to_string())
}

impl Catalog {
    fn valid_for(&self, cli: Option<&str>) -> bool {
        !self.listed.is_empty() && cli == Some(self.cli.as_str())
    }

    /// Publicados que el CLI no lista y son más nuevos que todo lo que conoce de su familia (o de una
    /// familia que no conoce): los únicos que vale la pena probar.
    fn newer(&self) -> Vec<String> {
        let mut out: Vec<String> = vec![];
        for id in &self.published {
            let Some((family, version)) = parse_id(id) else { continue };
            if self.listed.iter().any(|l| l.id == *id) || out.contains(id) {
                continue;
            }
            let best = self.listed.iter().filter_map(|l| parse_id(&l.id)).filter(|(f, _)| *f == family).map(|(_, v)| v).max();
            if best.is_none_or(|b| version > b) {
                out.push(id.clone());
            }
        }
        out
    }

    /// De esos, los que falta probar (o cuyo «no» ya es de ayer o de otro CLI).
    fn to_check(&self, now: i64) -> Vec<String> {
        self.newer().into_iter().filter(|id| self.checked.get(id).is_none_or(|c| !c.ok && (c.cli != self.cli || now < c.at || now - c.at >= LIST_EVERY))).collect()
    }

    /// Los más nuevos que tu cuenta sí tiene.
    fn usable(&self) -> Vec<String> {
        self.newer().into_iter().filter(|id| self.checked.get(id).is_some_and(|c| c.ok)).collect()
    }

    fn context_of(&self, id: &str) -> String {
        slug(id).and_then(|s| self.contexts.get(&s).cloned()).unwrap_or_default()
    }

    /// Lo que se ofrece con el CLI `cli`: los alias (con el modelo al que llegan hoy), los de familias sin
    /// alias y, aparte, los de versión fija. Sin lista de ESE CLI, los alias a secas («Opus»): nunca la
    /// versión de otro.
    pub fn entries(&self, cli: Option<&str>) -> Vec<Entry> {
        if !self.valid_for(cli) {
            return ALIASES.iter().map(|a| Entry { value: a.to_string(), name: title(a), target: None, efforts: None, context: String::new(), pinned: false }).collect();
        }
        let usable = self.usable();
        let entry = |value: &str, id: &str, efforts: &[String], pinned: bool| Entry { value: value.into(), name: pretty(id), target: Some(id.into()), efforts: Some(efforts.to_vec()), context: self.context_of(id), pinned };
        let mut out: Vec<Entry> = vec![];
        let mut families: Vec<String> = vec![];
        let mut old: Vec<Entry> = vec![];
        for l in &self.listed {
            // Un alias se llama como la familia de su modelo (`default`, `opusplan`… no lo son).
            let Some((family, _)) = parse_id(&l.id).filter(|(f, _)| *f == l.value) else { continue };
            let next = usable.iter().find(|u| ALIASES.contains(&l.value.as_str()) && parse_id(u).is_some_and(|(f, _)| f == family));
            if next.is_some() {
                old.push(entry(&l.id, &l.id, &l.efforts, true));
            }
            out.push(entry(&l.value, next.unwrap_or(&l.id), &l.efforts, false));
            families.push(family);
        }
        for u in &usable {
            let (Some((family, _)), false) = (parse_id(u), out.iter().any(|e| e.target.as_deref() == Some(u))) else { continue };
            let like = self.listed.iter().find(|l| parse_id(&l.id).is_some_and(|(f, _)| f == family)).or(self.listed.first());
            out.push(entry(u, u, like.map(|l| l.efforts.as_slice()).unwrap_or_default(), false));
            families.push(family);
        }
        for l in self.listed.iter().filter(|l| l.value.starts_with("claude-")) {
            let Some((family, _)) = parse_id(&l.id) else { continue };
            if out.iter().chain(&old).any(|e| e.target.as_deref() == Some(&l.id)) {
                continue;
            }
            // De una familia sin alias, el primero que da el CLI es el vigente.
            if families.contains(&family) {
                old.push(entry(&l.value, &l.id, &l.efforts, true));
            } else {
                out.push(entry(&l.value, &l.id, &l.efforts, false));
                families.push(family);
            }
        }
        out.extend(old);
        out
    }

    /// Alias que este CLI todavía apunta a uno anterior: variable → modelo.
    fn alias_overrides(&self, cli: Option<&str>) -> Vec<(String, String)> {
        self.entries(cli)
            .into_iter()
            .filter(|e| !e.pinned && ALIASES.contains(&e.value.as_str()))
            .filter_map(|e| {
                let target = e.target?;
                (!self.listed.iter().any(|l| l.id == target)).then(|| (format!("ANTHROPIC_DEFAULT_{}_MODEL", e.value.to_uppercase()), target))
            })
            .collect()
    }

    /// Los que se ofrecen y no se habían visto. La primera vez, lo que el CLI ya listaba no es noticia.
    fn take_news(&mut self) -> Vec<Entry> {
        let cli = self.cli.clone();
        if !self.valid_for(Some(&cli)) {
            return vec![];
        }
        if self.seen.is_empty() {
            self.seen = self.listed.iter().map(|l| l.id.clone()).collect();
        }
        let news: Vec<Entry> = self.entries(Some(&cli)).into_iter().filter(|e| !e.pinned && e.target.as_ref().is_some_and(|t| !self.seen.contains(t))).collect();
        self.seen.extend(news.iter().filter_map(|e| e.target.clone()));
        self.seen.sort();
        self.seen.dedup();
        news
    }
}

/// `claude-code/<value>` de los que hoy se ofrecen solos (los que «ya existían» al elegir cuáles ver).
pub fn current_keys(agent_dir: &Path) -> Vec<String> {
    let c = load(agent_dir);
    c.entries(Some(&c.cli)).into_iter().filter(|e| !e.pinned).map(|e| format!("{}{}", crate::worker::CLAUDE_PREFIX, e.value)).collect()
}

/// Variables para que los alias lleguen al más nuevo en una tarea (Claude Code entero o la herramienta
/// `claude_code`). Vacío si el CLI instalado ya lo hace solo.
pub fn alias_env(agent_dir: &Path) -> Vec<(String, String)> {
    let c = load(agent_dir);
    // Lo normal es que no haya nada que mover: sin preguntar la versión del CLI.
    if c.alias_overrides(Some(&c.cli)).is_empty() {
        return vec![];
    }
    let cli = crate::pi::claude_bin().and_then(|b| crate::claude_update::installed_version(&b));
    c.alias_overrides(cli.as_deref())
}

// ── Las tres fuentes ─────────────────────────────────────────────────────────────────────────────────

/// De la respuesta a `initialize` (`response.response`): versión del CLI y su lista. `None` si no la trae
/// (un CLI de antes).
pub fn parse_initialize(resp: &Value) -> Option<(Option<String>, Vec<Listed>)> {
    let version = resp.get("claude_code_version").and_then(Value::as_str).map(String::from);
    let models: Vec<Listed> = resp
        .get("models")?
        .as_array()?
        .iter()
        .filter_map(|m| {
            let value = m.get("value")?.as_str()?.to_string();
            // «claude-opus-5-6[1m]»: el mismo modelo con su contexto largo.
            let id = m.get("resolvedModel")?.as_str()?.split('[').next()?.to_string();
            parse_id(&id)?;
            let efforts = m.get("supportedEffortLevels").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
            Some(Listed { value, id, efforts })
        })
        .collect();
    (!models.is_empty()).then_some((version, models))
}

/// Un `claude` sin la configuración del usuario (`--setting-sources ""`, sin MCP) y sin actualizarse solo.
fn command(bin: &Path, args: &[&str]) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(bin);
    cmd.args(args).args(["--setting-sources", "", "--strict-mcp-config"]).current_dir(std::env::temp_dir()).env("DISABLE_AUTOUPDATER", "1").stdout(Stdio::piped()).kill_on_drop(true);
    crate::platform::prepare(&mut cmd);
    cmd
}

/// La lista del CLI: le manda solo `initialize` (ningún mensaje al modelo: no gasta), lee la respuesta y lo
/// cierra.
pub async fn list(bin: &Path, timeout: Duration) -> Option<(Option<String>, Vec<Listed>)> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    const ID: &str = "pilas-modelos";
    let mut child = command(bin, &["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]).stdin(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let _tree = crate::platform::Tree::new(&child).ok()?;
    let mut stdin = child.stdin.take()?;
    let line = serde_json::json!({"type": "control_request", "request_id": ID, "request": {"subtype": "initialize"}});
    stdin.write_all(format!("{line}\n").as_bytes()).await.ok()?;
    let stdout = child.stdout.take()?;
    let read = async {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(l.trim()) else { continue };
            let r = &v["response"];
            if v["type"] == "control_response" && r["request_id"] == ID {
                return if r["subtype"] == "success" { parse_initialize(&r["response"]) } else { None };
            }
        }
        None
    };
    let got = tokio::time::timeout(timeout, read).await.ok().flatten();
    // Sin stdin, el CLI termina solo; si no, `_tree` lo mata al salir de aquí.
    drop(stdin);
    let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
    got
}

/// De la página de modelos: los «Claude API ID» vigentes y el contexto de cada modelo. `None` si no trae
/// ninguno (cambió de forma, o no es la página): se queda lo que se sabía.
pub fn parse_page(md: &str) -> Option<(Vec<String>, BTreeMap<String, String>)> {
    let mut ids: Vec<String> = vec![];
    let mut contexts = BTreeMap::new();
    for line in md.lines().map(str::trim).filter(|l| l.starts_with('|')) {
        let cells: Vec<&str> = line.trim_matches('|').split('|').map(str::trim).collect();
        if cells[0] == "Claude API ID" {
            ids.extend(cells[1..].iter().map(|c| c.trim_matches('`').to_string()).filter(|c| parse_id(c).is_some()));
        }
        // «| [Claude Opus 5.5](…/models/opus-5-5/overview) | 1M tokens | …»
        let name = cells[0].split_once("/models/").and_then(|(_, r)| r.split_once("/overview)")).map(|(s, _)| s);
        let size = cells[1..].iter().find_map(|c| c.strip_suffix(" tokens")).filter(|s| s.len() <= 5 && s.ends_with(['K', 'M']) && s.starts_with(|c: char| c.is_ascii_digit()));
        if let (Some(s), Some(ctx)) = (name.filter(|s| parse_id(&format!("claude-{s}")).is_some()), size) {
            contexts.insert(s.to_string(), ctx.to_string());
        }
    }
    (!ids.is_empty()).then_some((ids, contexts))
}

/// Baja la página de modelos (curl del sistema, solo https, 10 s por dirección). `None` sin red.
fn fetch_page() -> Option<String> {
    let curl = std::path::PathBuf::from(crate::platform::CURL);
    MODELS_URLS.iter().find_map(|url| match crate::codex::run(&curl, &["-fsSL", "--proto", "=https", "--proto-redir", "=https", "--max-time", "10", url], Duration::from_secs(15)) {
        Ok((Some(0), out, _)) if parse_page(&out).is_some() => Some(out),
        _ => None,
    })
}

/// Qué dijo la prueba de un modelo: lo tienes, no lo tienes, o no se sabe (sin red, sin cupo, sin sesión).
pub fn parse_check(id: &str, out: &str) -> Option<bool> {
    let r = out.lines().filter_map(|l| serde_json::from_str::<Value>(l.trim()).ok()).find_map(|v| match v {
        Value::Array(a) => a.into_iter().find(|x| x["type"] == "result"),
        v if v["type"] == "result" => Some(v),
        _ => None,
    })?;
    if r["is_error"] == false {
        return Some(r["modelUsage"].as_object().is_some_and(|u| u.keys().any(|k| k.split('[').next() == Some(id))));
    }
    matches!(r["api_error_status"].as_i64(), Some(400 | 403 | 404)).then_some(false)
}

/// Una petición mínima al modelo: sin herramientas, sin el prompt de Claude Code y sin guardar la sesión.
async fn check(bin: &Path, id: &str) -> Option<bool> {
    let mut cmd = command(bin, &["-p", "ok", "--model", id, "--output-format", "json", "--max-turns", "1", "--tools", "", "--system-prompt", "Reply only: ok", "--no-session-persistence"]);
    let (_, out, _) = crate::claude_update::run_command(cmd.stdin(Stdio::null()).stderr(Stdio::piped()), CHECK_TIMEOUT).await.ok()?;
    parse_check(id, &out)
}

// ── Ponerse al día ───────────────────────────────────────────────────────────────────────────────────

/// Pone al día lo que se sabe. `max_age`: qué tan viejo se acepta (`None`: lo normal, 6 h y un día).
/// Devuelve lo guardado y los modelos que no se habían visto.
async fn refresh(agent_dir: &Path, bin: &Path, installed: &str, now: i64, max_age: Option<i64>, fetch: impl FnOnce() -> Option<String> + Send + 'static) -> (Catalog, Vec<Entry>) {
    let mut c = load(agent_dir);
    let before = c.clone();
    let stale = |at: i64, every: i64| now < at || now - at >= max_age.unwrap_or(every).min(every);
    if c.cli != installed || c.listed.is_empty() || stale(c.listed_at, LIST_EVERY) {
        if let Some((version, listed)) = list(bin, LIST_TIMEOUT).await {
            c.cli = version.unwrap_or_else(|| installed.to_string());
            c.listed = listed;
            c.listed_at = now;
        }
    }
    if stale(c.published_at, PUBLISHED_EVERY) {
        let page = tauri::async_runtime::spawn_blocking(fetch).await.ok().flatten();
        // Sin red tampoco se insiste hasta la próxima: se queda lo que se sabía.
        c.published_at = now;
        if let Some((ids, contexts)) = page.as_deref().and_then(parse_page) {
            c.published = ids;
            c.contexts = contexts;
        }
    }
    if c.valid_for(Some(installed)) {
        for id in c.to_check(now) {
            if let Some(ok) = check(bin, &id).await {
                eprintln!("[claude] {id}: {}", if ok { "disponible en tu cuenta" } else { "tu cuenta no lo tiene" });
                c.checked.insert(id, Checked { ok, at: now, cli: c.cli.clone() });
            }
        }
    }
    let news = c.take_news();
    if c != before {
        if let Err(e) = save(agent_dir, &c) {
            eprintln!("[claude] no pude guardar los modelos: {e}");
        }
    }
    (c, news)
}

/// «Opus 5.6 y Sonnet 5.6».
fn join(names: &[String]) -> String {
    match names {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} y {last}", rest.join(", ")),
    }
}

/// El aviso de Inicio: qué llegó y qué cambia para ti.
fn notice(news: &[Entry]) -> (String, String) {
    let names: Vec<String> = news.iter().map(|e| e.name.clone()).collect();
    let moved: Vec<String> = news.iter().filter(|e| ALIASES.contains(&e.value.as_str())).map(|e| format!("«{}»", title(&e.value))).collect();
    let one = names.len() == 1;
    let title = format!("{} de Claude: {}", if one { "Modelo nuevo" } else { "Modelos nuevos" }, join(&names));
    let body = match moved.len() {
        0 => format!("Ya {} en los selectores, en el grupo Claude Code.", if one { "aparece" } else { "aparecen" }),
        n => format!("{} ya {} en las tareas nuevas. Si prefieres una versión anterior, enciéndela en Equipo › Modelos › Ver ocultos.", join(&moved), if n == 1 { "lo usa" } else { "los usan" }),
    };
    (title, body)
}

/// Una a la vez: el arranque, Equipo y «Actualizar» pueden pedirlo juntos.
static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Pone al día los modelos y, si cambió lo que se ofrece, avisa a la ventana (y en Inicio si hay nuevos).
pub async fn sync(pool: &Pool, max_age: Option<i64>) {
    let Ok(agent) = crate::pi::agent_dir() else { return };
    let Some(bin) = crate::pi::claude_bin() else { return };
    let b = bin.clone();
    let Some(cli) = tauri::async_runtime::spawn_blocking(move || crate::claude_update::installed_version(&b)).await.ok().flatten() else { return };
    let _one = ONE.lock().await;
    let old = load(&agent);
    let (now, news) = refresh(&agent, &bin, &cli, crate::db::now_ms(), max_age, fetch_page).await;
    if old.entries(Some(&cli)) != now.entries(Some(&cli)) {
        pool.announce(AppEvent::ModelsChanged);
    }
    if !news.is_empty() {
        let (title, body) = notice(&news);
        pool.notice(&title, &body, serde_json::json!({"open": "team", "tab": "models"}));
    }
}

/// Mientras Pilas esté abierta (también en la bandeja): al arrancar y cada hora se ve si ya toca.
pub fn start(pool: Arc<Pool>) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(10)).await;
        loop {
            sync(&pool, None).await;
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
    });
}

/// Abriste Equipo › Modelos: que lo que se ve sea de hace menos de 10 minutos.
#[tauri::command]
pub async fn claude_models_refresh(pool: tauri::State<'_, Arc<Pool>>) -> Result<(), String> {
    sync(&pool, Some(HOUR_MS / 6)).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE: &str = include_str!("../tests/fixtures/claude-models-overview.md");
    const T0: i64 = 1_800_000_000_000;

    fn l(value: &str, id: &str) -> Listed {
        Listed { value: value.into(), id: id.into(), efforts: if id.contains("haiku-4") { vec![] } else { ["low", "medium", "high"].map(String::from).to_vec() } }
    }

    /// Lo que lista Claude Code 2.1.333 (21 dic 2026), sin Opus 5.6 ni Sonnet 5.6.
    fn old_cli() -> Catalog {
        Catalog {
            cli: "2.1.333".into(),
            listed_at: T0,
            listed: vec![
                l("default", "claude-opus-5-5"),
                l("opus", "claude-opus-5-5"),
                l("fable", "claude-fable-5-2"),
                l("sonnet", "claude-sonnet-5-5"),
                l("haiku", "claude-haiku-5-5"),
                l("claude-fable-5-1", "claude-fable-5-1"),
                l("claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001"),
                l("claude-opus-5", "claude-opus-5"),
            ],
            ..Default::default()
        }
    }

    fn with_page(mut c: Catalog, ok: &[&str]) -> Catalog {
        (c.published, c.contexts) = parse_page(PAGE).unwrap();
        for id in ok {
            c.checked.insert(id.to_string(), Checked { ok: true, at: T0, cli: c.cli.clone() });
        }
        c
    }

    fn view(c: &Catalog) -> Vec<(String, String, bool)> {
        c.entries(Some(&c.cli)).into_iter().map(|e| (e.value, e.name, e.pinned)).collect()
    }
    fn row(v: &str, n: &str, p: bool) -> (String, String, bool) {
        (v.into(), n.into(), p)
    }

    #[test]
    fn nombres_y_versiones() {
        assert_eq!(parse_id("claude-opus-5-6"), Some(("opus".into(), vec![5, 6])));
        assert_eq!(parse_id("claude-haiku-4-5-20251001"), Some(("haiku".into(), vec![4, 5])));
        assert_eq!(parse_id("claude-opus-6"), Some(("opus".into(), vec![6])));
        for raro in ["claude-3-5-sonnet-20241022", "opus", "claude-", "claude-opus", "claude-opus-5-6-preview", "claude-opus-latest", "gpt-5", "claude-opus-5-6; rm", "--model"] {
            assert_eq!(parse_id(raro), None, "{raro}");
        }
        assert_eq!(pretty("claude-opus-5-6"), "Opus 5.6");
        assert_eq!(pretty("claude-haiku-4-5-20251001"), "Haiku 4.5");
        assert_eq!(pretty("fable"), "Fable");
        assert_eq!(pretty("otra-cosa"), "otra-cosa");
    }

    #[test]
    fn pagina_de_modelos() {
        let (ids, ctx) = parse_page(PAGE).unwrap();
        assert_eq!(ids, ["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]);
        assert_eq!((ctx["opus-5-6"].as_str(), ctx["haiku-4-5"].as_str()), ("1M", "200K"));
        // Mythos es de acceso limitado: sale en la tabla de todos, no entre los vigentes.
        assert!(ctx.contains_key("mythos-5-2") && !ids.iter().any(|i| i.contains("mythos")));
        // Otra página, HTML o vacío: no se sabe.
        assert!(parse_page("<html>Not found</html>").is_none());
        assert!(parse_page("| Claude API ID | `gpt-5` | `rm -rf` |").is_none());
        assert!(parse_page("").is_none());
    }

    #[test]
    fn respuesta_de_initialize() {
        let r = serde_json::json!({"claude_code_version": "2.1.354", "models": [
            {"value": "default", "resolvedModel": "claude-opus-5-6[1m]", "supportedEffortLevels": ["low", "high"]},
            {"value": "opus", "resolvedModel": "claude-opus-5-6"},
            {"value": "sonnet", "resolvedModel": 7},
            {"value": "haiku"},
            {"value": "raro", "resolvedModel": "gpt-5"}
        ]});
        let (v, m) = parse_initialize(&r).unwrap();
        assert_eq!(v.as_deref(), Some("2.1.354"));
        assert_eq!(m.iter().map(|x| (x.value.as_str(), x.id.as_str())).collect::<Vec<_>>(), [("default", "claude-opus-5-6"), ("opus", "claude-opus-5-6")]);
        assert_eq!(m[0].efforts, ["low", "high"]);
        assert!(parse_initialize(&serde_json::json!({"commands": []})).is_none(), "un CLI de antes");
        assert!(parse_initialize(&serde_json::json!({"models": []})).is_none());
    }

    #[test]
    fn lo_que_se_ofrece_con_un_cli_que_no_conoce_los_nuevos() {
        // Sin la página (o sin probarlos): lo del CLI, con los de versión fija aparte.
        let solo = old_cli();
        assert_eq!(
            view(&solo),
            [
                row("opus", "Opus 5.5", false),
                row("fable", "Fable 5.2", false),
                row("sonnet", "Sonnet 5.5", false),
                row("haiku", "Haiku 5.5", false),
                row("claude-fable-5-1", "Fable 5.1", true),
                row("claude-haiku-4-5-20251001", "Haiku 4.5", true),
                row("claude-opus-5", "Opus 5", true),
            ]
        );
        assert!(solo.alias_overrides(Some("2.1.333")).is_empty());
        let sin_probar = with_page(old_cli(), &[]);
        assert_eq!(view(&sin_probar), view(&solo), "publicado pero sin probar: no se muestra");
        assert_eq!(sin_probar.to_check(T0), ["claude-opus-5-6", "claude-sonnet-5-6"], "solo los que el CLI no conoce");
        // Tu cuenta tiene Opus 5.6 y no Sonnet 5.6: «Opus» pasa al nuevo y el 5.5 queda de versión fija.
        let mut c = with_page(old_cli(), &["claude-opus-5-6"]);
        c.checked.insert("claude-sonnet-5-6".into(), Checked { ok: false, at: T0, cli: "2.1.333".into() });
        let v = view(&c);
        assert!(v.contains(&row("opus", "Opus 5.6", false)) && v.contains(&row("sonnet", "Sonnet 5.5", false)) && v.contains(&row("claude-opus-5-5", "Opus 5.5", true)), "{v:?}");
        assert!(!v.iter().any(|x| x.1 == "Sonnet 5.6"));
        assert_eq!(c.alias_overrides(Some("2.1.333")), [("ANTHROPIC_DEFAULT_OPUS_MODEL".to_string(), "claude-opus-5-6".to_string())]);
        let opus = &c.entries(Some("2.1.333"))[0];
        assert_eq!((opus.context.as_str(), opus.efforts.as_ref().unwrap().len()), ("1M", 3));
        // El «no» se vuelve a ver al día siguiente o con otro CLI; el «sí», nunca.
        assert!(c.to_check(T0 + HOUR_MS).is_empty());
        assert_eq!(c.to_check(T0 + LIST_EVERY), ["claude-sonnet-5-6"]);
        // Con otro CLI instalado, lo anotado no vale: los alias a secas y nada que mover.
        assert_eq!(c.entries(Some("2.1.354")).iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["Opus", "Sonnet", "Haiku", "Fable"]);
        assert!(c.alias_overrides(Some("2.1.354")).is_empty() && c.alias_overrides(None).is_empty());
    }

    #[test]
    fn familias_sin_alias_y_cli_actualizado() {
        // El CLI nuevo ya los trae: nada que mover ni que probar.
        let mut c = with_page(old_cli(), &["claude-opus-5-6"]);
        c.cli = "2.1.354".into();
        c.listed = vec![l("opus", "claude-opus-5-6"), l("claude-opus-5-5", "claude-opus-5-5"), l("sonnet", "claude-sonnet-5-6"), l("haiku", "claude-haiku-5-5"), l("fable", "claude-fable-5-2"), l("opusplan", "claude-opus-5-6")];
        assert_eq!(view(&c), [row("opus", "Opus 5.6", false), row("sonnet", "Sonnet 5.6", false), row("haiku", "Haiku 5.5", false), row("fable", "Fable 5.2", false), row("claude-opus-5-5", "Opus 5.5", true)]);
        assert!(c.alias_overrides(Some("2.1.354")).is_empty() && c.to_check(T0).is_empty());
        // Una familia que el CLI no conoce entra con su nombre completo, a la vista.
        c.published.push("claude-cantar-1".into());
        assert_eq!(c.to_check(T0), ["claude-cantar-1"]);
        c.checked.insert("claude-cantar-1".into(), Checked { ok: true, at: T0, cli: c.cli.clone() });
        assert!(view(&c).contains(&row("claude-cantar-1", "Cantar 1", false)));
        assert!(c.alias_overrides(Some("2.1.354")).is_empty(), "sin alias no hay variable");
        // Uno publicado más viejo que lo que ya conoce el CLI no se prueba.
        c.published = vec!["claude-opus-4-1".into()];
        assert!(c.to_check(T0).is_empty());
    }

    #[test]
    fn solo_avisa_lo_que_no_habias_visto() {
        // Primera vez: lo que el CLI ya listaba no es noticia; lo recién salido sí.
        let mut c = with_page(old_cli(), &["claude-opus-5-6", "claude-sonnet-5-6"]);
        let news = c.take_news();
        assert_eq!(news.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["Opus 5.6", "Sonnet 5.6"]);
        assert!(c.take_news().is_empty(), "una sola vez");
        let (t, b) = notice(&news);
        assert_eq!(t, "Modelos nuevos de Claude: Opus 5.6 y Sonnet 5.6");
        assert!(b.starts_with("«Opus» y «Sonnet» ya los usan en las tareas nuevas."), "{b}");
        // Actualizas Claude Code y ahora los lista él: ya se habían avisado.
        c.cli = "2.1.354".into();
        c.listed = vec![l("opus", "claude-opus-5-6"), l("sonnet", "claude-sonnet-5-6"), l("haiku", "claude-haiku-5-5"), l("fable", "claude-fable-5-2")];
        assert!(c.take_news().is_empty());
        // El CLI cambia un alias a uno que no se había visto: también es noticia.
        c.listed[2] = l("haiku", "claude-haiku-6");
        let news = c.take_news();
        assert_eq!(notice(&news).0, "Modelo nuevo de Claude: Haiku 6");
        assert!(notice(&news).1.starts_with("«Haiku» ya lo usa"));
        assert!(Catalog::default().take_news().is_empty());
        assert_eq!(join(&["a", "b", "c"].map(String::from)), "a, b y c");
    }

    #[test]
    fn prueba_de_un_modelo() {
        let ok = r#"{"type":"result","is_error":false,"modelUsage":{"claude-opus-5-6":{"inputTokens":2}}}"#;
        assert_eq!(parse_check("claude-opus-5-6", &format!("[aviso] algo\n{ok}\n")), Some(true));
        assert_eq!(parse_check("claude-opus-5-6", &format!("[{{\"type\":\"system\"}},{ok}]")), Some(true));
        assert_eq!(parse_check("claude-opus-9", ok), Some(false), "contestó otro");
        let e = |s: &str| format!(r#"{{"type":"result","is_error":true,"api_error_status":{s}}}"#);
        assert_eq!(parse_check("x", &e("404")), Some(false));
        assert_eq!(parse_check("x", &e("403")), Some(false));
        // Sin cupo, saturado, sin red o sin sesión: no se decide.
        for s in ["429", "529", "401", "null"] {
            assert_eq!(parse_check("x", &e(s)), None, "{s}");
        }
        assert_eq!(parse_check("x", "no es json"), None);
    }

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("pilas-cmod-{name}-{}-{}", std::process::id(), crate::db::now_ms()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// Todo junto con un CLI falso (un script de Node): lista, página, prueba, guardado y cuándo se repite.
    #[tokio::test]
    async fn al_dia_con_un_cli_falso() {
        let d = tmp("sync");
        let agent = d.join("agent");
        let log = d.join("usos.log");
        let js = d.join("claude.mjs");
        std::fs::write(
            &js,
            r#"import { appendFileSync } from "node:fs";
const a = process.argv.slice(2);
const model = a[a.indexOf("--model") + 1];
appendFileSync(process.env.PILAS_FALSO_LOG ?? new URL("./usos.log", import.meta.url), (a.includes("--model") ? `prueba ${model}` : "lista") + "\n");
if (a.includes("--model")) {
  const ok = model === "claude-opus-5-6";
  console.log(JSON.stringify(ok ? { type: "result", is_error: false, modelUsage: { [model]: {} } } : { type: "result", is_error: true, api_error_status: 404 }));
  process.exit(ok ? 0 : 1);
}
process.stdin.once("data", () => {
  const m = (value, resolvedModel) => ({ value, resolvedModel, supportedEffortLevels: ["low", "high"] });
  console.log(JSON.stringify({ type: "system", subtype: "aviso" }));
  console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "pilas-modelos", response: { claude_code_version: "2.1.333", models: [m("opus", "claude-opus-5-5"), m("sonnet", "claude-sonnet-5-5"), m("haiku", "claude-haiku-5-5"), m("fable", "claude-fable-5-2")] } } }));
  process.exit(0);
});
"#,
        )
        .unwrap();
        let bin = if cfg!(windows) { d.join("claude.cmd") } else { d.join("claude") };
        std::fs::write(&bin, if cfg!(windows) { format!("@node \"{}\" %*\r\n", js.display()) } else { format!("#!/bin/sh\nexec node \"{}\" \"$@\"\n", js.display()) }).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let page = || Some(PAGE.to_string());
        let uses = || std::fs::read_to_string(&log).unwrap_or_default().lines().map(str::trim).map(String::from).collect::<Vec<_>>();

        let (c, news) = refresh(&agent, &bin, "2.1.333", T0, None, page).await;
        assert_eq!(uses(), ["lista", "prueba claude-opus-5-6", "prueba claude-sonnet-5-6"]);
        assert_eq!(news.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(), ["Opus 5.6"], "Sonnet 5.6 no está en la cuenta");
        assert_eq!(load(&agent), c, "queda guardado");
        assert!(current_keys(&agent).contains(&"claude-code/opus".to_string()));
        // A la hora: nada que preguntar. Con «Equipo abierto» (10 min): lista y página, sin volver a probar.
        let (_, news) = refresh(&agent, &bin, "2.1.333", T0 + HOUR_MS, None, || panic!("no toca")).await;
        assert!(news.is_empty() && uses().len() == 3);
        refresh(&agent, &bin, "2.1.333", T0 + HOUR_MS, Some(HOUR_MS / 6), page).await;
        assert_eq!(uses()[3..], ["lista"]);
        // Sin red: se queda lo que se sabía y se espera a la próxima.
        let (c2, _) = refresh(&agent, &bin, "2.1.333", T0 + 8 * HOUR_MS, None, || None).await;
        assert_eq!((c2.published.len(), c2.published_at), (4, T0 + 8 * HOUR_MS));
        assert_eq!(view(&c2), view(&c));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Con el Claude Code y la página reales (no gasta: no prueba ningún modelo).
    ///   cargo test --lib modelos_reales -- --ignored --nocapture
    #[tokio::test]
    #[ignore = "lanza el Claude Code real (sin mandar mensajes) y lee la página de Anthropic"]
    async fn modelos_reales() {
        let bin = std::env::var_os("PILAS_PRUEBA_CLAUDE").map(std::path::PathBuf::from).or_else(crate::pi::claude_bin).expect("sin Claude Code");
        let (v, listed) = list(&bin, LIST_TIMEOUT).await.expect("no contestó initialize");
        assert_eq!(v, crate::claude_update::installed_version(&bin));
        let (published, contexts) = parse_page(&fetch_page().expect("sin la página")).unwrap();
        let c = Catalog { cli: v.unwrap(), listed, published, contexts, ..Default::default() };
        println!("CLI {}: por probar {:?}", c.cli, c.to_check(T0));
        for e in c.entries(Some(&c.cli)) {
            println!("  {}{} · {} · {} · {:?}", if e.pinned { "(fija) " } else { "" }, e.value, e.name, e.context, e.efforts.unwrap_or_default());
        }
        assert!(ALIASES.iter().all(|a| c.listed.iter().any(|l| l.value == *a)));
    }
}
