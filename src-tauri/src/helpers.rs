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
    let mut child = spawn(engine, agent_dir, name, env)?;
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

/// Como `run`, para un ayudante que avisa mientras trabaja (p. ej. el código de un inicio de sesión):
/// cada línea JSON con `"event"` va a `on_event` en cuanto llega; lo que llegue por `answers` se le
/// escribe por stdin, una línea JSON cada cosa. Si se cierra `answers` (cancelar), se cierra stdin y el
/// ayudante termina por su cuenta; si se pasa del tiempo, se mata. Devuelve la última línea sin `"event"`.
pub async fn run_stream(
    engine: &Path,
    agent_dir: &Path,
    name: &str,
    input: &Value,
    timeout: Duration,
    mut answers: tokio::sync::mpsc::UnboundedReceiver<Value>,
    on_event: impl Fn(Value),
) -> Result<Value, String> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
    let mut child = spawn(engine, agent_dir, name, &[])?;
    let mut stdin = child.stdin.take().ok_or_else(|| format!("ayudante {name}: sin stdin"))?;
    stdin.write_all(format!("{input}\n").as_bytes()).await.map_err(|e| format!("ayudante {name}: {e}"))?;
    tokio::spawn(async move {
        while let Some(v) = answers.recv().await {
            if stdin.write_all(format!("{v}\n").as_bytes()).await.is_err() {
                return;
            }
        }
        // Se soltó el emisor: stdin se cierra al salir y el ayudante cancela.
    });
    let mut stderr = child.stderr.take().ok_or_else(|| format!("ayudante {name}: sin stderr"))?;
    let err_task = tokio::spawn(async move {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s).await;
        s
    });
    let stdout = child.stdout.take().ok_or_else(|| format!("ayudante {name}: sin stdout"))?;
    let read = async {
        let mut lines = BufReader::new(stdout).lines();
        let mut last = String::new();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(line.trim()) else { continue };
            if v.get("event").is_some() {
                on_event(v);
            } else {
                last = line;
            }
        }
        let _ = child.wait().await;
        last
    };
    // Si se pasa del tiempo, el futuro se suelta con el hijo adentro y `kill_on_drop` lo mata.
    let last = tokio::time::timeout(timeout, read).await.map_err(|_| format!("el ayudante {name} tardó más de {} s", timeout.as_secs()))?;
    let stderr = err_task.await.unwrap_or_default();
    parse_reply(name, &last, &stderr)
}

fn spawn(engine: &Path, agent_dir: &Path, name: &str, env: &[(String, String)]) -> Result<tokio::process::Child, String> {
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
    crate::platform::prepare(&mut cmd);
    let child = cmd.spawn().map_err(|e| format!("no pude lanzar Node: {e}. ¿Está `node` en el PATH?"))?;
    crate::platform::tie(&child);
    Ok(child)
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

    /// Un ayudante falso que avisa, espera una respuesta por stdin y termina; o cancela si se cierra stdin.
    fn eco_engine() -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("pilas-helpers-{}-{}", std::process::id(), crate::db::now_ms()));
        std::fs::create_dir_all(d.join("helpers")).unwrap();
        std::fs::write(d.join("package.json"), r#"{"type":"module"}"#).unwrap();
        std::fs::write(
            d.join("helpers").join("eco.ts"),
            r#"import { createInterface } from "node:readline";
const it = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const first = JSON.parse((await it.next()).value);
console.log(JSON.stringify({ event: "hola", n: first.n }));
const r = await it.next();
if (r.done) { console.log(JSON.stringify({ error: "cancelado" })); process.exit(1); }
console.log(JSON.stringify({ ok: true, answer: JSON.parse(r.value).answer }));
process.exit(0);
"#,
        )
        .unwrap();
        d
    }

    #[tokio::test]
    async fn ayudante_que_avisa_y_espera() {
        let d = eco_engine();
        let t = std::time::Duration::from_secs(30);
        // Responde en cuanto llega el aviso: el aviso salió antes de que el ayudante terminara.
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let s2 = seen.clone();
        let v = super::run_stream(&d, &d, "eco", &serde_json::json!({"n": 7}), t, rx, move |e| {
            s2.lock().unwrap().push(e);
            let _ = tx.send(serde_json::json!({"answer": "listo"}));
        })
        .await
        .unwrap();
        assert_eq!(v["answer"], "listo");
        assert_eq!(seen.lock().unwrap().as_slice(), &[serde_json::json!({"event": "hola", "n": 7})]);
        // Soltar el emisor (Cancelar) cierra stdin y el ayudante termina solo.
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<serde_json::Value>();
        drop(tx);
        let e = super::run_stream(&d, &d, "eco", &serde_json::json!({"n": 1}), t, rx, |_| {}).await.unwrap_err();
        assert_eq!(e, "cancelado");
        let _ = std::fs::remove_dir_all(&d);
    }
}
