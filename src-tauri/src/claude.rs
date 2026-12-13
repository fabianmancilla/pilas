//! Claude Code (`claude`) visto desde el asistente de primera vez: instalado, versión y sesión, sin gastar
//! nada de la suscripción. `claude auth status --json` (Claude Code 2.x) responde de inmediato y sin
//! llamar al modelo: `{"loggedIn": true, "authMethod": "claude.ai", "email": "…", "subscriptionType": "max", …}`.
//! Nunca se leen las credenciales de `~/.claude`. Un Claude Code de antes sin `auth status` no dice si
//! hay sesión: queda `loggedIn: null` (la primera tarea pedirá iniciar sesión si hace falta).

use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeStatus {
    pub installed: bool,
    pub path: Option<String>,
    /// `2.1.319`
    pub version: Option<String>,
    /// `None`: no se pudo saber (versión sin `auth status`).
    pub logged_in: Option<bool>,
    /// `claude.ai` (tu suscripción) u otro (llave de API, Bedrock…).
    pub method: Option<String>,
    /// El correo de la cuenta, si lo dice.
    pub account: Option<String>,
    /// `pro`, `max`…
    pub plan: Option<String>,
    pub error: Option<String>,
}

/// Lo que importa de `claude auth status --json`. Sin JSON con `loggedIn` (versión de antes, otro error):
/// no se sabe.
pub fn parse_auth(text: &str) -> (Option<bool>, Option<String>, Option<String>, Option<String>) {
    let v = text.find('{').and_then(|i| serde_json::from_str::<Value>(text[i..].trim()).ok());
    let Some(v) = v.filter(|v| v.get("loggedIn").is_some_and(Value::is_boolean)) else {
        return (None, None, None, None);
    };
    let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::trim).filter(|x| !x.is_empty()).map(String::from);
    let logged = v.get("loggedIn").and_then(Value::as_bool);
    if logged != Some(true) {
        return (logged, None, None, None);
    }
    (logged, s("authMethod"), s("email"), s("subscriptionType"))
}

/// Instalado, versión y sesión (bloquea menos de 1 s: corre el CLI dos veces).
pub fn status() -> ClaudeStatus {
    let Some(bin) = crate::pi::claude_bin() else {
        return ClaudeStatus::default();
    };
    let mut s = ClaudeStatus { installed: true, path: Some(bin.to_string_lossy().into_owned()), ..Default::default() };
    match crate::codex::run(&bin, &["--version"], Duration::from_secs(15)) {
        Ok((_, out, err)) => s.version = crate::codex::parse_version(&format!("{out}\n{err}")),
        Err(e) => s.error = Some(e),
    }
    match crate::codex::run(&bin, &["auth", "status", "--json"], Duration::from_secs(15)) {
        Ok((_, out, _)) => (s.logged_in, s.method, s.account, s.plan) = parse_auth(&out),
        Err(e) => s.error = s.error.or(Some(e)),
    }
    s
}

/// ¿Está Claude Code instalado, en qué versión y con sesión? (asistente de primera vez)
#[tauri::command]
pub async fn claude_status() -> Result<ClaudeStatus, String> {
    tauri::async_runtime::spawn_blocking(status).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sesion_de_claude_code() {
        let ok = r#"{"loggedIn": true, "authMethod": "claude.ai", "apiProvider": "firstParty", "email": "ana@ejemplo.mx", "subscriptionType": "max"}"#;
        assert_eq!(parse_auth(ok), (Some(true), Some("claude.ai".into()), Some("ana@ejemplo.mx".into()), Some("max".into())));
        // Sin sesión: no se arrastran datos de la cuenta.
        assert_eq!(parse_auth(r#"{"loggedIn": false, "email": "vieja@ejemplo.mx"}"#), (Some(false), None, None, None));
        // Un aviso antes del JSON no estorba.
        assert_eq!(parse_auth("aviso\n{\"loggedIn\": true}").0, Some(true));
        // Versión sin `auth status` o salida rara: no se sabe.
        assert_eq!(parse_auth("error: unknown command 'auth'"), (None, None, None, None));
        assert_eq!(parse_auth(r#"{"otra": 1}"#).0, None);
        assert_eq!(parse_auth(""), (None, None, None, None));
    }

    #[test]
    fn version_de_claude_code() {
        assert_eq!(crate::codex::parse_version("2.1.319 (Claude Code)\n").as_deref(), Some("2.1.319"));
    }
}
