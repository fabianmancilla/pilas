//! Ayudantes de Node de una sola llamada (`engine/helpers/*.ts`): JSON por stdin → una línea JSON
//! por stdout (`{"error": …}` si algo falla). Sirven para lo que necesita el registro de modelos o
//! las reglas de Pilas escritas en TS (títulos, aplicar un skill) sin abrir una conversación de Pi.

use std::{path::Path, process::Stdio, time::Duration};

use serde_json::Value;
use tokio::{io::AsyncWriteExt, process::Command};

use crate::runs::clip;

pub async fn run(engine: &Path, agent_dir: &Path, name: &str, input: &Value, timeout: Duration) -> Result<Value, String> {
    run_env(engine, agent_dir, name, input, timeout, &[]).await
}

/// Como `run`, con variables de entorno de más (p. ej. el servicio de embeddings compartido).
pub async fn run_env(engine: &Path, agent_dir: &Path, name: &str, input: &Value, timeout: Duration, env: &[(String, String)]) -> Result<Value, String> {
    let script = engine.join("helpers").join(format!("{name}.ts"));
    if !script.is_file() {
        return Err(format!("falta el ayudante {}", script.display()));
    }
    let node = std::env::var("PILAS_NODE").unwrap_or_else(|_| "node".into());
    // Un ayudante puede usar un modelo local (el barato de Ajustes): el router tiene que estar.
    if let Some(l) = crate::local::global() {
        l.ensure();
    }
    let mut cmd = Command::new(node);
    cmd.arg(&script)
        .current_dir(engine)
        .env("PI_CODING_AGENT_DIR", agent_dir)
        .env("PI_SKIP_VERSION_CHECK", "1")
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = cmd.spawn().map_err(|e| format!("no pude lanzar Node: {e}. ¿Está `node` en el PATH?"))?;
    crate::jobs::tie_tokio(&child);
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(input.to_string().as_bytes()).await.map_err(|e| format!("ayudante {name}: {e}"))?;
        // Al soltar stdin el ayudante recibe fin de entrada.
    }
    // Si se pasa del tiempo, el futuro se suelta y `kill_on_drop` mata al proceso.
    let out = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| format!("el ayudante {name} tardó más de {} s", timeout.as_secs()))?
        .map_err(|e| format!("ayudante {name}: {e}"))?;
    parse_reply(name, &String::from_utf8_lossy(&out.stdout), &String::from_utf8_lossy(&out.stderr))
}

/// La respuesta es la última línea JSON de stdout; `{"error": …}` se vuelve `Err`.
fn parse_reply(name: &str, stdout: &str, stderr: &str) -> Result<Value, String> {
    let line = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{'))
        .ok_or_else(|| format!("el ayudante {name} no respondió: {}", clip(stderr.trim(), 300)))?;
    let v: Value = serde_json::from_str(line.trim()).map_err(|e| format!("ayudante {name}: respuesta inválida ({e})"))?;
    match v.get("error").and_then(Value::as_str) {
        Some(e) => Err(e.to_string()),
        None => Ok(v),
    }
}

#[cfg(test)]
mod tests {
    use super::parse_reply;

    #[test]
    fn respuesta_de_ayudante() {
        let ok = parse_reply("title", "aviso de node\n{\"title\":\"Hola\"}\n", "").unwrap();
        assert_eq!(ok["title"], "Hola");
        assert_eq!(parse_reply("title", "{\"error\":\"sin texto\"}\n", "").unwrap_err(), "sin texto");
        let none = parse_reply("title", "", "SyntaxError: algo").unwrap_err();
        assert!(none.contains("no respondió") && none.contains("SyntaxError"), "{none}");
    }
}
