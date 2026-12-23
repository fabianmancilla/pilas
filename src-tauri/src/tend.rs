//! La memoria se cuida sola (M6, docs/UX-MEMORIA.md §20). Una vez al día, cuando no hay nada
//! trabajando ni en cola (ni retrospectivas), Pilas lanza `engine/helpers/memory-tend.ts`:
//! evidencia, vigencia, lo que lleva mucho en duda y propuestas (unir, para todo, Siempre presente,
//! lecciones de los resúmenes) que esperan tu decisión en Memoria › Por revisar.
//!
//! - Solo un modelo remoto (el barato de Ajustes; si es local, otro con cuenta o ninguno): esto corre
//!   sin nadie mirando y no debe cargar un modelo local pesado.
//! - Una a la vez (`RUNNING`); «Revisar ahora» en Memoria la pide sin esperar (`memory_tend_now`).
//! - Apagada con las retrospectivas (`PILAS_RETRO=0`, pruebas) o sola con `PILAS_TEND=0`.

use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Weak,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde_json::{json, Value};
use tauri::State;

use crate::{db::Db, helpers, knowledge, pool::Pool};

/// Primera revisión después de abrir Pilas (después de la puesta al día de retrospectivas).
const FIRST_AFTER: Duration = Duration::from_secs(10 * 60);
/// Cada cuánto se vuelve a mirar si toca (y si no hay nada trabajando).
const CHECK_EVERY: Duration = Duration::from_secs(30 * 60);
/// Una pasada al día como mucho (la de «Revisar ahora» también cuenta).
const MIN_GAP_MS: i64 = 20 * 3600 * 1000;
const HELPER_TIMEOUT: Duration = Duration::from_secs(300);

static RUNNING: AtomicBool = AtomicBool::new(false);

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Cuándo fue la última pasada (`meta › tend.last` en la memoria); `None` = nunca o base de antes.
pub fn last_tend(agent: &Path) -> Option<i64> {
    let conn = knowledge::open_memory(agent).ok().flatten()?;
    let raw: String = conn.query_row("SELECT value FROM meta WHERE key = 'tend.last'", [], |r| r.get(0)).ok()?;
    serde_json::from_str::<Value>(&raw).ok()?.get("at")?.as_i64()
}

/// ¿Toca? (sin contar si hay algo trabajando: eso lo dice el pool).
pub fn due(last: Option<i64>, now: i64) -> bool {
    last.is_none_or(|t| now - t >= MIN_GAP_MS)
}

/// Una pasada. `with_model` = también las propuestas que necesitan modelo.
pub async fn run(pool: &Pool, db: &Db, with_model: bool) -> Result<Value, String> {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Err("Pilas ya está revisando la memoria".into());
    }
    let ctx = pool.helper_ctx();
    let input = json!({ "model": crate::titles::cheap_model(db), "noModel": !with_model });
    // Embeddings solo para comparar las lecciones propuestas con lo que ya sabe.
    let mut env = if with_model { pool.embed_env().unwrap_or_default() } else { vec![] };
    env.extend(ctx.extra_env);
    let r = helpers::run_env(&ctx.engine, &ctx.agent_dir, "memory-tend", &input, HELPER_TIMEOUT, &env).await;
    RUNNING.store(false, Ordering::SeqCst);
    r
}

/// El ciclo de fondo (lo arranca el pool al crearse).
pub fn spawn(pool: Weak<Pool>, db: Arc<Db>) {
    if std::env::var("PILAS_TEND").is_ok_and(|v| v == "0") {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_AFTER).await;
        loop {
            let Some(p) = pool.upgrade() else { break };
            let ctx = p.helper_ctx();
            if !ctx.enabled {
                break;
            }
            // Los skills que dejaron pendientes los repasos (skills.rs): sin nada pendiente termina al momento.
            if p.quiet() {
                match crate::skills::care(&p, &db).await {
                    Ok(v) if v["calls"].as_i64().unwrap_or(0) > 0 || v["ideas"].as_i64().unwrap_or(0) > 0 => eprintln!("[skills] cuidado: {v}"),
                    Ok(_) => {}
                    Err(e) => eprintln!("[skills] cuidado: error: {e}"),
                }
            }
            if p.quiet() && due(last_tend(&ctx.agent_dir), now_ms()) {
                match run(&p, &db, true).await {
                    Ok(v) => eprintln!("[memoria] cuidado: {v}"),
                    Err(e) => eprintln!("[memoria] cuidado: error: {e}"),
                }
            }
            drop(p);
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}

/// Memoria › «Revisar ahora»: una pasada completa sin esperar al ciclo.
#[tauri::command]
pub async fn memory_tend_now(db: State<'_, Arc<Db>>, pool: State<'_, Arc<Pool>>) -> Result<Value, String> {
    run(&pool, &db, true).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn una_vez_al_dia() {
        let now = 1_000_000_000_000;
        assert!(due(None, now), "nunca se revisó: toca");
        assert!(!due(Some(now - 3600 * 1000), now), "hace una hora: no");
        assert!(due(Some(now - 21 * 3600 * 1000), now), "hace 21 horas: sí");
    }
}
