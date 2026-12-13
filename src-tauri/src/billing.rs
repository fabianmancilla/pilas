//! Qué se paga por uso. Pilas solo muestra precios de lo que se cobra por uso (una API con llave);
//! con un plan (z.ai Coding Plan, la suscripción de Claude Code, un proveedor con OAuth salvo OpenRouter) o un
//! modelo local el «costo» que calcula Pi es teórico y no se muestra en ningún lado. Las métricas
//! (tokens, tiempo, pasos) se muestran siempre.
//!
//! Decide, en este orden: `pilasBilling` de settings.json (`{"proveedor": "plan" | "uso"}`, para
//! corregir a mano un caso que las reglas no adivinen), Claude Code y locales = no, credencial OAuth
//! en auth.json = plan (menos `OAUTH_PAYS`), proveedores de plan conocidos = plan; lo demás (llave de
//! API) = por uso.

use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::worker::{self, Worker, AGENT_PREFIX};

/// Proveedores de Pi que, con llave, son un plan y no pago por uso (`zai` = Z.AI Coding Plan;
/// `zai-coding-cn` = el mismo plan en China, open.bigmodel.cn).
const PLAN_PROVIDERS: &[&str] = &["zai", "zai-coding-cn"];
/// Con OAuth pero por uso: el inicio de sesión de OpenRouter crea una llave de API normal (en Pi no es
/// suscripción, `isSubscription` vacío), así que se sigue cobrando cada petición.
const OAUTH_PAYS: &[&str] = &["openrouter"];
/// Corrección a mano por proveedor en `~/.pilas/agent/settings.json`.
pub const SETTING_KEY: &str = "pilasBilling";

pub struct Billing {
    agent_dir: PathBuf,
    overrides: HashMap<String, bool>,
    oauth: Vec<String>,
    default_model: Option<String>,
}

impl Billing {
    pub fn load(agent_dir: &Path) -> Billing {
        let read = |name: &str| std::fs::read_to_string(agent_dir.join(name)).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
        let settings = read("settings.json").unwrap_or(Value::Null);
        let overrides = settings
            .get(SETTING_KEY)
            .and_then(Value::as_object)
            .map(|o| o.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()? == "uso"))).collect())
            .unwrap_or_default();
        // Solo el tipo de credencial; la llave no se toca.
        let oauth = read("auth.json")
            .and_then(|a| a.as_object().map(|o| o.iter().filter(|(_, v)| v.get("type").and_then(Value::as_str) == Some("oauth")).map(|(k, _)| k.clone()).collect()))
            .unwrap_or_default();
        let s = |k: &str| settings.get(k).and_then(Value::as_str).filter(|v| !v.is_empty()).map(String::from);
        let default_model = match (s("defaultProvider"), s("defaultModel")) {
            (Some(p), Some(m)) => Some(format!("{p}/{m}")),
            _ => None,
        };
        Billing { agent_dir: agent_dir.to_path_buf(), overrides, oauth, default_model }
    }

    /// ¿Este proveedor de Pi cobra por uso?
    pub fn provider_pays(&self, provider: &str) -> bool {
        if let Some(&pays) = self.overrides.get(provider) {
            return pays;
        }
        // Claude Code y Codex CLI van por su propia cuenta (Codex no dice cuánto costó): no se cuentan aquí.
        if provider.is_empty() || provider == "claude-code" || provider == "codex-cli" || crate::pi::is_local_model(&self.agent_dir, &format!("{provider}/x")) {
            return false;
        }
        let oauth_plan = self.oauth.iter().any(|p| p == provider) && !OAUTH_PAYS.contains(&provider);
        !(oauth_plan || PLAN_PROVIDERS.contains(&provider))
    }

    /// ¿Lo que hizo una ejecución con este «quién lo hace» (`runs.model`) se cobra por uso? Vacío =
    /// el predeterminado; un agente cuenta con su modelo; Claude Code va por su suscripción.
    pub fn model_pays(&self, model: &str) -> bool {
        let real = if worker::is_cli_worker(model) {
            return false;
        } else if model.starts_with(AGENT_PREFIX) {
            match worker::resolve(&self.agent_dir, None, Some(model), self.default_model.clone()) {
                Ok(Worker::Pi { model: m, .. }) => m.or_else(|| self.default_model.clone()),
                _ => self.default_model.clone(),
            }
        } else if model.is_empty() {
            self.default_model.clone()
        } else {
            Some(model.to_string())
        };
        real.as_deref().and_then(|m| m.split_once('/')).is_some_and(|(p, _)| self.provider_pays(p))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(settings: &str, auth: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pilas-billing-{}-{}", std::process::id(), crate::db::now_ms()));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("settings.json"), settings).unwrap();
        std::fs::write(d.join("auth.json"), auth).unwrap();
        d
    }

    #[test]
    fn planes_locales_y_por_uso() {
        let d = dir(
            r#"{"defaultProvider": "zai", "defaultModel": "glm-5.4", "pilasBilling": {"anthropic": "plan"}}"#,
            r#"{"zai": {"type": "api_key"}, "zai-coding-cn": {"type": "api_key"}, "openrouter": {"type": "oauth"}, "openai-codex": {"type": "oauth"}, "anthropic": {"type": "api_key"}}"#,
        );
        let b = Billing::load(&d);
        assert!(!b.model_pays("zai/glm-5-turbo"), "z.ai Coding Plan");
        assert!(!b.model_pays(""), "el predeterminado es zai");
        assert!(!b.model_pays("claude-code/sonnet"));
        assert!(!b.model_pays("codex-cli/predeterminado") && !b.provider_pays("codex-cli"));
        assert!(!b.model_pays("lmstudio/qwen"));
        assert!(!b.model_pays("openai-codex/gpt-5"), "OAuth = suscripción");
        assert!(!b.model_pays("anthropic/claude"), "corregido a mano a plan");
        assert!(!b.model_pays("zai-coding-cn/glm-5.4"), "z.ai Coding Plan de China");
        assert!(b.model_pays("openrouter/x"), "OpenRouter con OAuth sigue siendo por uso");
        assert!(!b.model_pays("agente/ya-no-existe"), "agente sin archivo: el predeterminado");
        let _ = std::fs::remove_dir_all(&d);
    }
}
