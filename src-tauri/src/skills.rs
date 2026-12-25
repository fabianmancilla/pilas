//! Skills (docs/UX-SKILLS.md): la ventana los ve y los cambia SOLO por aquí. Cada operación lanza el ayudante
//! `engine/helpers/skills.ts`, que usa las mismas reglas que una conversación (engine/lib/skills-store.ts), y aquí
//! se agrega lo que solo sabe Pilas: tus proyectos.
//!
//! - Lista cerrada de operaciones (`OPS`): la ventana no puede pedir otra cosa.
//! - El cuidado (`care`) escribe los borradores que dejaron pendientes los repasos. Lo lanza el ciclo de fondo de
//!   la memoria (tend.rs) cuando no hay nada trabajando, o tú con «Revisar ahora». Uno a la vez.
//! - `skills_review_count`: cuántos borradores te esperan, leído directo del disco (el número del menú).

use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use serde_json::{json, Value};
use tauri::State;

use crate::{db::Db, helpers, pi, pool::Pool};

/// Operación · tiempo máximo (s).
const OPS: &[(&str, u64)] = &[
    ("overview", 30),
    ("apply", 30),
    ("discard", 15),
    ("undo", 30),
    ("delete", 30),
    ("restore", 30),
    ("adopt", 30),
    ("place", 30),
    ("export", 60),
    ("import", 60),
    ("file", 15),
];
/// El ayudante deja de empezar borradores a los 200 s; esto es por si uno tarda de más.
const CARE_TIMEOUT: Duration = Duration::from_secs(420);

static CARING: AtomicBool = AtomicBool::new(false);

fn projects(db: &Db) -> Result<Value, String> {
    Ok(db.projects_list(true)?.iter().map(|p| json!({ "id": p.id, "name": p.name, "folder": p.folder })).collect())
}

pub async fn run(db: &Db, op: &str, args: Option<Value>) -> Result<Value, String> {
    let &(_, secs) = OPS.iter().find(|(o, _)| *o == op).ok_or_else(|| format!("operación de skills desconocida: {op}"))?;
    let mut input = match args {
        Some(Value::Object(m)) => Value::Object(m),
        _ => json!({}),
    };
    input["op"] = json!(op);
    input["projects"] = projects(db)?;
    let reply = helpers::run(&pi::engine_dir(), &pi::agent_dir()?, "skills", &input, Duration::from_secs(secs)).await?;
    if op == "export" {
        if let Some(p) = reply["path"].as_str().filter(|p| !p.is_empty()) {
            crate::memory::remember_export(p);
        }
    }
    Ok(reply)
}

/// Skills › todo.
#[tauri::command]
pub async fn skills(db: State<'_, Arc<Db>>, op: String, args: Option<Value>) -> Result<Value, String> {
    run(&db, &op, args).await
}

/// Una pasada del cuidado. Sin nada pendiente termina en un momento y no llama a ningún modelo.
pub async fn care(pool: &Pool, db: &Db) -> Result<Value, String> {
    if CARING.swap(true, Ordering::SeqCst) {
        return Err("Pilas ya está escribiendo los borradores".into());
    }
    let ctx = pool.helper_ctx();
    let r = match projects(db) {
        Ok(projects) => {
            // Sin `embed_env`: no compara textos, y pedirlo cargaría el modelo de embeddings cada media hora para nada.
            helpers::run_env(&ctx.engine, &ctx.agent_dir, "skills", &json!({ "op": "care", "projects": projects }), CARE_TIMEOUT, &ctx.extra_env).await
        }
        Err(e) => Err(e),
    };
    CARING.store(false, Ordering::SeqCst);
    r
}

/// Skills › «Revisar ahora».
#[tauri::command]
pub async fn skills_care_now(db: State<'_, Arc<Db>>, pool: State<'_, Arc<Pool>>) -> Result<Value, String> {
    care(&pool, &db).await
}

/// Cambiaste la carpeta de un proyecto: los skills que le guarda Pilas y sus borradores lo siguen (los de su
/// `.pi/skills` son archivos de esa carpeta y se quedan ahí). Mismas reglas que sus notas (`memory::move_keys`).
pub async fn move_project(from: &Path, to: &Path, others: &[String]) -> Result<u64, String> {
    let Some((old_key, new_key)) = crate::memory::move_keys(from, to, others) else { return Ok(0) };
    let input = json!({ "op": "move-project", "from": old_key, "to": new_key });
    let reply = helpers::run(&pi::engine_dir(), &pi::agent_dir()?, "skills", &input, Duration::from_secs(30)).await?;
    Ok(reply["moved"].as_u64().unwrap_or(0))
}

pub(crate) fn open_drafts(agent: &Path) -> i64 {
    let Ok(entries) = std::fs::read_dir(agent.join("skill-drafts")) else { return 0 };
    entries
        .flatten()
        .filter_map(|e| std::fs::read_to_string(e.path().join("draft.json")).ok())
        .filter_map(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(|d| d["state"] == "open")
        .count() as i64
}

/// El número de Skills en el menú: borradores que esperan tu decisión.
#[tauri::command]
pub fn skills_review_count() -> Result<i64, String> {
    Ok(open_drafts(&pi::agent_dir()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuenta_solo_los_que_esperan() {
        let dir = std::env::temp_dir().join(format!("pilas-borradores-{}", std::process::id()));
        assert_eq!(open_drafts(&dir), 0, "sin carpeta");
        for (id, state) in [("a", "open"), ("b", "raw"), ("c", "applied"), ("d", "open")] {
            let d = dir.join("skill-drafts").join(id);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("draft.json"), format!("{{\"state\":\"{state}\"}}")).unwrap();
        }
        std::fs::write(dir.join("skill-drafts").join("care.json"), "{}").unwrap();
        std::fs::write(dir.join("skill-drafts").join("a").join("draft.json.tmp"), "x").unwrap();
        assert_eq!(open_drafts(&dir), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn operaciones_cerradas() {
        assert!(!OPS.iter().any(|(o, _)| *o == "care"), "el cuidado va por su comando, uno a la vez");
        assert!(!OPS.iter().any(|(o, _)| *o == "move-project"), "mover skills no se pide desde la ventana");
    }
}
