//! Conectores (servidores MCP), Ajustes › Conectores: una lista para Claude Code, Codex y los modelos de Pi, y en
//! qué proyectos vale cada uno. El trabajo lo hace `engine/helpers/conectores.ts`; aquí se le pasa el pedido y, si la lista cambió, se apagan los procesos
//! ociosos para que la siguiente vez que les escribas ya la tengan.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use serde_json::Value;
use tauri::State;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

use crate::{helpers, pi, pool::Pool};

/// Probar uno espera hasta 25 s (y se prueban juntos).
const CALL: Duration = Duration::from_secs(45);
const LOGIN: Duration = Duration::from_secs(11 * 60);
const CHANGES: [&str; 6] = ["add", "enable", "scope", "remove", "logout", "bring"];

/// El inicio de sesión abierto: soltarlo cierra el stdin del ayudante, que cancela.
static LOGIN_LIVE: Mutex<Option<UnboundedSender<Value>>> = Mutex::new(None);

fn live(tx: Option<UnboundedSender<Value>>) {
    *LOGIN_LIVE.lock().unwrap_or_else(|p| p.into_inner()) = tx;
}

#[tauri::command]
pub async fn connectors(pool: State<'_, Arc<Pool>>, input: Value) -> Result<Value, String> {
    let op = input.get("op").and_then(Value::as_str).unwrap_or_default().to_string();
    if op == "login" {
        return Err("el inicio de sesión va por connector_login".into());
    }
    let out = helpers::run(&pi::engine_dir(), &pi::agent_dir()?, "conectores", &input, CALL).await?;
    if CHANGES.contains(&op.as_str()) {
        pool.retire_idle(Duration::ZERO);
    }
    Ok(out)
}

/// Iniciar sesión en el navegador: la dirección llega por `on_event` y la abre la ventana. Uno a la vez.
#[tauri::command]
pub async fn connector_login(pool: State<'_, Arc<Pool>>, name: String, on_event: tauri::ipc::Channel<Value>) -> Result<Value, String> {
    let (tx, rx) = unbounded_channel();
    live(Some(tx));
    let input = serde_json::json!({"op": "login", "name": name});
    let out = helpers::run_stream(&pi::engine_dir(), &pi::agent_dir()?, "conectores", &input, LOGIN, rx, |e| {
        let _ = on_event.send(e);
    })
    .await?;
    pool.retire_idle(Duration::ZERO);
    Ok(out)
}

#[tauri::command]
pub fn connector_login_cancel() {
    live(None);
}
