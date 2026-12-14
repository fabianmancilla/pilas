//! Quién hace una ejecución (Equipo, docs/UX-EQUIPO.md). El selector de «modelo» de una tarea elige
//! en un solo valor:
//!
//! - `proveedor/modelo` → Pi con ese modelo (lo de siempre).
//! - `agente/<nombre>` → Pi como ese agente (src-tauri/src/agents.rs): sus instrucciones se suman al
//!   prompt (`--append-system-prompt`), su pensamiento, sus herramientas y su permiso («Solo mirar» =
//!   modo mirar); su modelo, o el del proyecto, o el predeterminado.
//! - `claude-code/<modelo>` → el CLI oficial de Claude Code hace la tarea entera
//!   (`engine/workers/claude-rpc.ts` habla el mismo RPC que Pi).
//! - `codex-cli/<modelo>` → el CLI oficial de Codex hace la tarea entera (`engine/workers/codex-rpc.ts`;
//!   permisos: engine/lib/codex-policy.ts). `codex-cli/predeterminado` = el modelo que Codex elija.
//!
//! Así el valor viaja por todo lo que ya sabe de modelos (tareas, intentos, rutinas, proyectos) sin
//! columnas nuevas; lo que necesita el modelo REAL (turnos, modelo local) pasa por `resolve`.

use std::path::{Path, PathBuf};

use crate::agents::{self, AgentDef};

pub const AGENT_PREFIX: &str = "agente/";
pub const CLAUDE_PREFIX: &str = "claude-code/";
/// Modelos de Claude Code (alias que entiende `claude --model`; cada uno apunta al más nuevo de su familia).
pub const CLAUDE_MODELS: [(&str, &str); 4] = [("opus", "Opus"), ("sonnet", "Sonnet"), ("haiku", "Haiku"), ("fable", "Fable")];
/// A qué modelo apunta cada alias en Claude Code 2.1.319 (su tabla `opus:{default:"claude-opus-5-5"…}`).
/// Solo mientras no se ha usado: cuando Claude Code arranca con un alias, el trabajador anota el modelo
/// real (su evento `init`) en `<agente>/claude-models.json` y eso manda (`claude_names`).
pub const CLAUDE_DEFAULT_IDS: [(&str, &str); 4] =
    [("opus", "claude-opus-5-5"), ("sonnet", "claude-sonnet-5-5"), ("haiku", "claude-haiku-5-5"), ("fable", "claude-fable-5-1")];
/// Archivo (en la carpeta del agente) donde el trabajador anota a qué modelo apuntó cada alias.
pub const CLAUDE_RESOLVED_FILE: &str = "claude-models.json";

/// «5.5» de `claude-opus-5-5`, «4.5» de `claude-haiku-4-5-20251001` (sin la fecha), «4» de `claude-opus-4`.
pub fn claude_version(id: &str) -> Option<String> {
    let rest = id.strip_prefix("claude-")?;
    let nums: Vec<&str> = rest
        .split('-')
        .skip_while(|p| !p.chars().all(|c| c.is_ascii_digit()))
        .take_while(|p| !p.is_empty() && p.len() <= 2 && p.chars().all(|c| c.is_ascii_digit()))
        .collect();
    (!nums.is_empty()).then(|| nums.join("."))
}

/// Nombre con versión de cada alias: «Opus 5.5». Lo anotado por el trabajador gana a la tabla fija.
pub fn claude_names(agent_dir: &Path) -> Vec<(String, String)> {
    let seen: serde_json::Map<String, serde_json::Value> = std::fs::read_to_string(agent_dir.join(CLAUDE_RESOLVED_FILE))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    CLAUDE_MODELS
        .iter()
        .map(|(alias, name)| {
            let fixed = CLAUDE_DEFAULT_IDS.iter().find(|(a, _)| a == alias).map(|(_, id)| *id);
            let id = seen.get(*alias).and_then(|v| v.as_str()).or(fixed);
            let label = match id.and_then(claude_version) {
                Some(v) => format!("{name} {v}"),
                None => name.to_string(),
            };
            (alias.to_string(), label)
        })
        .collect()
}
/// Distinto de `openai-codex/…` (los modelos de ChatGPT dentro de Pi, C5 camino a).
pub const CODEX_PREFIX: &str = "codex-cli/";

/// `agente/…`, `claude-code/…` o `codex-cli/…`: valores de «quién lo hace» que no son modelos de Pi.
pub fn not_pi_model(m: &str) -> bool {
    m.starts_with(AGENT_PREFIX) || m.starts_with(CLAUDE_PREFIX) || m.starts_with(CODEX_PREFIX)
}

/// Un CLI externo (Claude Code o Codex) hace la tarea entera: no es un modelo de Pi ni un agente.
pub fn is_cli_worker(m: &str) -> bool {
    m.starts_with(CLAUDE_PREFIX) || m.starts_with(CODEX_PREFIX)
}

#[derive(Clone, Debug)]
pub enum Worker {
    Pi { model: Option<String>, agent: Option<AgentDef> },
    Claude { model: String },
    Codex { model: String },
}

impl Worker {
    /// El modelo de Pi que hay que pedir con `set_model` (Claude Code no lo usa).
    pub fn pi_model(&self) -> Option<&str> {
        match self {
            Worker::Pi { model, .. } => model.as_deref(),
            Worker::Claude { .. } | Worker::Codex { .. } => None,
        }
    }
}

/// El agente `name`: primero el del proyecto (`<carpeta>/.pi/agents`), luego el de todos.
pub fn find_agent(agent_dir: &Path, folder: Option<&str>, name: &str) -> Option<AgentDef> {
    let mut dirs: Vec<PathBuf> = vec![];
    if let Some(f) = folder {
        dirs.push(Path::new(f).join(".pi").join("agents"));
    }
    dirs.push(agent_dir.join("agents"));
    for dir in dirs {
        for d in agents::read_dir_defs(&dir, None) {
            if d.name == name {
                return Some(d);
            }
        }
    }
    None
}

/// `fallback`: el modelo cuando el agente no trae uno (el del proyecto o el predeterminado).
pub fn resolve(agent_dir: &Path, folder: Option<&str>, value: Option<&str>, fallback: Option<String>) -> Result<Worker, String> {
    let plain = |m: Option<String>| m.filter(|m| !not_pi_model(m));
    match value {
        Some(v) if v.starts_with(CODEX_PREFIX) => {
            let model = v[CODEX_PREFIX.len()..].to_string();
            if model.is_empty() {
                return Err("falta el modelo de Codex".into());
            }
            Ok(Worker::Codex { model })
        }
        Some(v) if v.starts_with(CLAUDE_PREFIX) => {
            let model = v[CLAUDE_PREFIX.len()..].to_string();
            if model.is_empty() {
                return Err("falta el modelo de Claude Code".into());
            }
            Ok(Worker::Claude { model })
        }
        Some(v) if v.starts_with(AGENT_PREFIX) => {
            let name = &v[AGENT_PREFIX.len()..];
            let def = find_agent(agent_dir, folder, name).ok_or_else(|| format!("el agente «{name}» ya no existe (Equipo › Agentes)"))?;
            let model = plain(def.model.clone()).or_else(|| plain(fallback));
            Ok(Worker::Pi { model, agent: Some(def) })
        }
        Some(v) => Ok(Worker::Pi { model: Some(v.to_string()), agent: None }),
        // Sin elección: lo que diga el proyecto (que también puede ser un agente o Claude Code).
        None => match fallback {
            Some(f) => resolve(agent_dir, folder, Some(&f), None),
            None => Ok(Worker::Pi { model: None, agent: None }),
        },
    }
}

/// Argumentos de Pi para trabajar como el agente: instrucciones (archivo aparte), pensamiento y
/// herramientas. Sobre las de siempre (read, bash, edit, write): las que faltan con `--tools +x` y
/// las que sobran con `--exclude-tools` (que también quita las que el guardián vuelve a registrar,
/// edit y write); las de las extensiones de Pilas (memoria, plan, subagentes…) siguen.
pub fn agent_args(def: &AgentDef, prompt_file: &Path) -> Vec<String> {
    let mut args = vec![];
    if !def.instructions.trim().is_empty() {
        args.push("--append-system-prompt".into());
        args.push(prompt_file.to_string_lossy().into_owned());
    }
    if let Some(t) = def.thinking.as_deref().and_then(agents::thinking_en) {
        args.push("--thinking".into());
        args.push(t.into());
    }
    let tools = if def.tools.is_empty() { agents::caps_tools(&def.caps) } else { def.tools.clone() };
    if !tools.is_empty() {
        const DEFAULTS: [&str; 4] = ["read", "bash", "edit", "write"];
        let add: Vec<String> = tools.iter().filter(|t| !DEFAULTS.contains(&t.as_str())).map(|t| format!("+{t}")).collect();
        let drop: Vec<&str> = DEFAULTS.iter().copied().filter(|t| !tools.iter().any(|x| x == t)).collect();
        if !add.is_empty() {
            args.push("--tools".into());
            args.push(add.join(","));
        }
        if !drop.is_empty() {
            args.push("--exclude-tools".into());
            args.push(drop.join(","));
        }
    }
    args
}

/// Las instrucciones del agente, como las lee el modelo principal cuando ES el agente.
pub fn agent_prompt(def: &AgentDef) -> String {
    format!("# Eres «{}»\n\n{}\n", def.label, def.instructions.trim())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_de_los_modelos_de_claude() {
        assert_eq!(claude_version("claude-opus-5-5").as_deref(), Some("5.5"));
        assert_eq!(claude_version("claude-fable-5-1").as_deref(), Some("5.1"));
        assert_eq!(claude_version("claude-haiku-4-5-20251001").as_deref(), Some("4.5"));
        assert_eq!(claude_version("claude-opus-4").as_deref(), Some("4"));
        assert_eq!(claude_version("claude-3-5-sonnet-20241022").as_deref(), Some("3.5"));
        assert_eq!(claude_version("sonnet"), None);
        assert_eq!(claude_version("claude-fable"), None);
    }

    #[test]
    fn nombres_de_claude_con_lo_que_anoto_el_trabajador() {
        let dir = std::env::temp_dir().join(format!("pilas-cnames-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let _ = std::fs::remove_file(dir.join(CLAUDE_RESOLVED_FILE));
        let names: std::collections::HashMap<_, _> = claude_names(&dir).into_iter().collect();
        assert_eq!(names["opus"], "Opus 5.5");
        assert_eq!(names["fable"], "Fable 5.1");
        assert_eq!(names.len(), CLAUDE_MODELS.len());
        // Lo que Claude Code reportó al usarlo gana a la tabla fija; un valor raro no rompe.
        std::fs::write(dir.join(CLAUDE_RESOLVED_FILE), r#"{"opus":"claude-opus-6","sonnet":42}"#).unwrap();
        let names: std::collections::HashMap<_, _> = claude_names(&dir).into_iter().collect();
        assert_eq!(names["opus"], "Opus 6");
        assert_eq!(names["sonnet"], "Sonnet 5.5");
        std::fs::write(dir.join(CLAUDE_RESOLVED_FILE), "no es json").unwrap();
        assert_eq!(claude_names(&dir).len(), CLAUDE_MODELS.len());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn agent(tools: &[&str], caps: &str) -> AgentDef {
        AgentDef {
            name: "revisor".into(),
            label: "Revisor".into(),
            instructions: "Revisa.".into(),
            caps: caps.into(),
            tools: tools.iter().map(|s| s.to_string()).collect(),
            thinking: Some("alto".into()),
            ..Default::default()
        }
    }

    #[test]
    fn argumentos_del_agente() {
        let f = Path::new("x.md");
        let a = agent_args(&agent(&[], "mirar"), f);
        assert_eq!(a, vec!["--append-system-prompt", "x.md", "--thinking", "high", "--tools", "+grep,+find,+ls", "--exclude-tools", "edit,write"]);
        let todo = agent_args(&agent(&[], "todo"), f);
        assert!(!todo.contains(&"--tools".to_string()));
        let uno = agent_args(&agent(&["read"], "mirar"), f);
        assert_eq!(uno.last().unwrap(), "bash,edit,write");
    }

    #[test]
    fn resolver_quien_lo_hace() {
        let dir = std::env::temp_dir().join(format!("pilas-worker-{}", std::process::id()));
        let agents_dir = dir.join("agents");
        std::fs::create_dir_all(&agents_dir).unwrap();
        std::fs::write(agents_dir.join("revisor.md"), "---\nname: revisor\ndescription: x\nmodel: zai/glm-5-turbo\npilas_permisos: mirar\n---\nRevisa.").unwrap();
        std::fs::write(agents_dir.join("libre.md"), "---\nname: libre\ndescription: x\n---\nHaz.").unwrap();
        let fb = Some("zai/glm-5.4".to_string());
        match resolve(&dir, None, Some("agente/revisor"), fb.clone()).unwrap() {
            Worker::Pi { model, agent } => {
                assert_eq!(model.as_deref(), Some("zai/glm-5-turbo"));
                assert_eq!(agent.unwrap().caps, "mirar");
            }
            w => panic!("{w:?}"),
        }
        // Sin modelo propio: el del proyecto / predeterminado (nunca otro agente).
        assert_eq!(resolve(&dir, None, Some("agente/libre"), fb.clone()).unwrap().pi_model(), Some("zai/glm-5.4"));
        assert_eq!(resolve(&dir, None, Some("agente/libre"), Some("agente/revisor".into())).unwrap().pi_model(), None);
        assert!(matches!(resolve(&dir, None, Some("claude-code/sonnet"), None).unwrap(), Worker::Claude { model } if model == "sonnet"));
        assert!(resolve(&dir, None, Some("agente/nadie"), None).is_err());
        assert!(matches!(resolve(&dir, None, None, Some("claude-code/opus".into())).unwrap(), Worker::Claude { .. }));
        assert!(matches!(resolve(&dir, None, Some("codex-cli/gpt-5.6-luna"), None).unwrap(), Worker::Codex { model } if model == "gpt-5.6-luna"));
        assert!(matches!(resolve(&dir, None, None, Some("codex-cli/predeterminado".into())).unwrap(), Worker::Codex { .. }));
        assert!(resolve(&dir, None, Some("codex-cli/"), None).is_err());
        // Un agente sin modelo propio nunca hereda Codex como «modelo» de Pi.
        assert_eq!(resolve(&dir, None, Some("agente/libre"), Some("codex-cli/predeterminado".into())).unwrap().pi_model(), None);
        // `openai-codex/…` (Pi con tu plan de ChatGPT) sigue siendo un modelo de Pi.
        assert_eq!(resolve(&dir, None, Some("openai-codex/gpt-5"), None).unwrap().pi_model(), Some("openai-codex/gpt-5"));
        assert!(not_pi_model("codex-cli/x") && !not_pi_model("openai-codex/x") && is_cli_worker("claude-code/opus") && !is_cli_worker("agente/x"));
        assert_eq!(resolve(&dir, None, None, None).unwrap().pi_model(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
