//! Memoria (docs/UX-MEMORIA.md §16): la ventana lee y cambia la memoria SOLO por aquí. Cada
//! operación lanza el ayudante `engine/helpers/memory.ts` (que usa `MemoryStore`, el mismo almacén de
//! las tareas) con el servicio de embeddings cuando hace falta, y aquí se anota lo que solo sabe
//! Pilas: a qué proyecto corresponde cada clave de memoria y a qué tarea cada conversación.
//!
//! - Lista cerrada de operaciones (`OPS`): la ventana no puede pedir otra cosa.
//! - `memory_stamp`: una marca barata (fecha de la base y su WAL) para refrescar Memoria cuando una
//!   tarea guarda o califica notas mientras la ves.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, UNIX_EPOCH},
};

use serde_json::{json, Value};
use tauri::State;

use crate::{db::Db, helpers, knowledge, pi, pool::Pool};

type DbState<'a> = State<'a, Arc<Db>>;

/// Operación · usa embeddings · tiempo máximo (s).
const OPS: &[(&str, bool, u64)] = &[
    ("overview", false, 30),
    ("note", false, 15),
    // Las notas del último turno de una conversación (la Ficha, con su proceso cerrado).
    ("used", false, 15),
    // Lo que aprendió Claude Code en las carpetas de tus proyectos (solo lectura).
    ("claude", false, 60),
    ("claude-note", false, 15),
    ("claude-search", true, 60),
    ("create", true, 60),
    ("update", true, 60),
    ("state", false, 15),
    ("rate", false, 15),
    ("forget", false, 15),
    ("core", false, 15),
    ("search", true, 60),
    ("probe", true, 90),
    ("merge", true, 60),
    ("export", false, 120),
    ("import-preview", true, 300),
    ("import-apply", true, 900),
    ("import-undo", false, 30),
    ("graph", false, 120),
    ("backfill", true, 300),
    // M6: aplicar una propuesta puede reescribir una nota (su vector); descartarla, no.
    ("suggestion-apply", true, 60),
    ("suggestion-dismiss", false, 15),
    // Varias a la vez (cada una puede calcular un vector) y deshacerlas.
    ("suggestions-apply", true, 180),
    ("suggestions-undo", true, 180),
    // M7: confiar en fuentes de fuera (y aprobar lo que esperaba solo por ellas).
    ("trust", false, 30),
];

/// Rutas comparables (Windows): mismas barras, sin barra final, sin mayúsculas.
fn norm(p: &str) -> String {
    p.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

fn leaf(p: &str) -> String {
    p.trim_end_matches(['\\', '/']).rsplit(['\\', '/']).next().unwrap_or(p).to_string()
}

/// Proyectos de Pilas por clave de memoria (raíz git de su carpeta, o la carpeta).
struct Places {
    by_key: HashMap<String, (String, String, bool)>,
    list: Vec<Value>,
}

fn places(db: &Db) -> Result<Places, String> {
    let mut by_key = HashMap::new();
    let mut list = vec![];
    for p in db.projects_list(true)? {
        let key = knowledge::project_key(Path::new(&p.folder)).to_string_lossy().into_owned();
        let archived = p.archived_at.is_some();
        // El primero gana: dos proyectos en el mismo repositorio comparten memoria.
        by_key.entry(norm(&key)).or_insert((p.id.clone(), p.name.clone(), archived));
        list.push(json!({ "id": p.id, "name": p.name, "key": key, "archived": archived }));
    }
    Ok(Places { by_key, list })
}

/// Nombre y proyecto de una clave de memoria (o el nombre de su carpeta si ya no es de ningún proyecto).
fn place_of(pl: &Places, key: &str) -> Value {
    match pl.by_key.get(&norm(key)) {
        Some((id, name, archived)) => json!({ "key": key, "id": id, "name": name, "archived": archived }),
        None => json!({ "key": key, "id": null, "name": leaf(key), "archived": false }),
    }
}

/// Agrega `task` ({id, title}) a cada objeto de `arr` cuyo `field` sea una conversación conocida.
fn tag_tasks(arr: Option<&mut Value>, field: &str, sessions: &HashMap<String, (String, String)>) {
    let Some(Value::Array(items)) = arr else { return };
    for it in items {
        let Some(file) = it.get(field).and_then(Value::as_str) else { continue };
        if let Some((id, title)) = sessions.get(&norm(file)) {
            it["task"] = json!({ "id": id, "title": title });
        }
    }
}

fn annotate(db: &Db, op: &str, reply: &mut Value) -> Result<(), String> {
    match op {
        "overview" => {
            let pl = places(db)?;
            let sessions = knowledge::session_map(db, None)?;
            let mut keys: Vec<String> = vec![];
            if let Some(Value::Array(notes)) = reply.get("notes") {
                for n in notes {
                    if let Some(k) = n.get("project").and_then(Value::as_str) {
                        if !keys.iter().any(|x| norm(x) == norm(k)) {
                            keys.push(k.to_string());
                        }
                    }
                }
            }
            reply["places"] = Value::Array(keys.iter().map(|k| place_of(&pl, k)).collect());
            reply["projects"] = Value::Array(pl.list);
            tag_tasks(reply.get_mut("notes"), "source", &sessions);
            tag_tasks(reply.get_mut("retros"), "sessionFile", &sessions);
            tag_tasks(reply.get_mut("retroFailures"), "sessionFile", &sessions);
            if let Some(Value::Array(failures)) = reply.get_mut("retroFailures") {
                for f in failures {
                    let run = f.get("sessionFile").and_then(Value::as_str).and_then(|s| db.run_of_session(s).ok().flatten());
                    f["runId"] = json!(run);
                }
            }
            tag_tasks(reply.get_mut("events"), "session", &sessions);
        }
        "note" => {
            let sessions = knowledge::session_map(db, None)?;
            tag_tasks(reply.get_mut("events"), "session", &sessions);
            if let Some(note) = reply.get_mut("note") {
                if let Some(file) = note.get("source").and_then(Value::as_str).map(str::to_string) {
                    if let Some((id, title)) = sessions.get(&norm(&file)) {
                        note["task"] = json!({ "id": id, "title": title });
                    }
                }
            }
        }
        "import-preview" => {
            // Sugerencia de destino: un proyecto tuyo con el mismo nombre que el alcance que llega.
            let pl = places(db)?;
            if let Some(Value::Array(scopes)) = reply.get_mut("scopes") {
                for s in scopes {
                    let name = s.get("name").and_then(Value::as_str).unwrap_or("").to_lowercase();
                    let hit = pl.list.iter().find(|p| {
                        p["archived"] == json!(false)
                            && (p["name"].as_str().is_some_and(|n| n.to_lowercase() == name)
                                || p["key"].as_str().is_some_and(|k| leaf(k).to_lowercase() == name))
                    });
                    s["suggest"] = hit.map(|p| p["key"].clone()).unwrap_or(Value::Null);
                }
            }
            reply["projects"] = Value::Array(pl.list);
        }
        _ => {}
    }
    Ok(())
}

/// Nombre de cada clave de memoria (para llevar: el paquete dice «Acme», no la ruta de la carpeta).
fn scope_names(db: &Db) -> Result<Value, String> {
    let mut out = serde_json::Map::new();
    for p in db.projects_list(true)? {
        let key = knowledge::project_key(Path::new(&p.folder)).to_string_lossy().into_owned();
        out.entry(key.clone()).or_insert(json!(p.name));
        out.entry(key.to_lowercase()).or_insert(json!(p.name));
    }
    Ok(Value::Object(out))
}

pub async fn run(db: &Db, pool: &Pool, op: &str, args: Option<Value>) -> Result<Value, String> {
    let &(_, embeds, secs) = OPS.iter().find(|(o, _, _)| *o == op).ok_or_else(|| format!("operación de memoria desconocida: {op}"))?;
    let mut input = match args {
        Some(Value::Object(m)) => Value::Object(m),
        _ => json!({}),
    };
    input["op"] = json!(op);
    if op == "export" {
        input["scopes"] = scope_names(db)?;
        input["version"] = json!(env!("CARGO_PKG_VERSION"));
    }
    if matches!(op, "claude" | "claude-search") {
        // Las carpetas salen de tus proyectos, nunca de lo que pida la ventana.
        input["projects"] = db.projects_list(true)?.iter().map(|p| json!({ "id": p.id, "folder": p.folder })).collect();
    }
    let env = if embeds { pool.embed_env().unwrap_or_default() } else { vec![] };
    let agent = pi::agent_dir()?;
    let mut reply = helpers::run_env(&pi::engine_dir(), &agent, "memory", &input, Duration::from_secs(secs), &env).await?;
    annotate(db, op, &mut reply)?;
    if op == "export" {
        if let Some(p) = reply.get("path").and_then(Value::as_str).filter(|p| !p.is_empty()) {
            remember_export(p);
        }
    }
    Ok(reply)
}

/// Memoria o Skills acaban de guardar este archivo: ya se puede mostrar.
pub fn remember_export(path: &str) {
    exported().lock().unwrap_or_else(|e| e.into_inner()).insert(norm(path));
}

/// Archivos que Memoria y Skills guardaron en esta sesión: lo único que `memory_reveal` muestra.
fn exported() -> &'static Mutex<HashSet<String>> {
    static SET: std::sync::OnceLock<Mutex<HashSet<String>>> = std::sync::OnceLock::new();
    SET.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Muestra en el Explorador un archivo que Memoria o Skills acaban de guardar (Llevar › Mostrar).
#[tauri::command]
pub fn memory_reveal(path: String) -> Result<(), String> {
    if !exported().lock().unwrap_or_else(|e| e.into_inner()).contains(&norm(&path)) {
        return Err("ese archivo no lo guardó Pilas".into());
    }
    crate::platform::reveal(Path::new(&path))
}

/// Memoria › todo: una operación del ayudante (`OPS`), con proyectos y tareas anotados.
#[tauri::command]
pub async fn memory(db: DbState<'_>, pool: State<'_, Arc<Pool>>, op: String, args: Option<Value>) -> Result<Value, String> {
    run(&db, &pool, &op, args).await
}

fn memory_files(agent: &Path) -> [PathBuf; 2] {
    let dir = knowledge::memory_dir(agent);
    [dir.join("memory.db"), dir.join("memory.db-wal")]
}

/// Marca de cambios de la memoria: la fecha más nueva de la base y su WAL (ms), y el tamaño del WAL.
#[tauri::command]
pub fn memory_stamp() -> Result<String, String> {
    let agent = pi::agent_dir()?;
    let mut parts = vec![];
    for f in memory_files(&agent) {
        let (ms, len) = std::fs::metadata(&f)
            .map(|m| (m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis()).unwrap_or(0), m.len()))
            .unwrap_or((0, 0));
        parts.push(format!("{ms}:{len}"));
    }
    let core = knowledge::memory_dir(&agent).join("core.md");
    let core_ms = std::fs::metadata(core).ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis()).unwrap_or(0);
    parts.push(core_ms.to_string());
    Ok(parts.join("|"))
}

/// El número de Memoria en el menú: lo que no se usa hasta que decidas (en espera, en duda y vencidas)
/// y lo que Pilas propone (M6). Una lectura directa y barata (sin ayudante); con una base de antes
/// del esquema v2, 0 (y sin propuestas antes del v3).
#[tauri::command]
pub fn memory_review_count() -> Result<i64, String> {
    let agent = pi::agent_dir()?;
    let Some(conn) = knowledge::open_memory(&agent)? else { return Ok(0) };
    let now = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let notes: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM notes WHERE kind != 'episode' AND state != 'archived' \
             AND (state IN ('pending', 'doubt') OR (expires_at IS NOT NULL AND expires_at <= ?1))",
            [now],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let proposals: i64 = conn.query_row("SELECT COUNT(*) FROM suggestions WHERE status = 'open'", [], |r| r.get(0)).unwrap_or(0);
    Ok(notes + proposals)
}

/// Qué claves cambian cuando un proyecto se va a otra carpeta: `None` si no hay nada que mover (la
/// misma clave, o la carpeta de antes sigue siendo de otro proyecto).
pub fn move_keys(from: &Path, to: &Path, others: &[String]) -> Option<(String, String)> {
    let old_key = knowledge::project_key(from).to_string_lossy().into_owned();
    let new_key = knowledge::project_key(to).to_string_lossy().into_owned();
    if norm(&old_key) == norm(&new_key) || others.iter().any(|f| norm(&knowledge::project_key(Path::new(f)).to_string_lossy()) == norm(&old_key)) {
        return None;
    }
    Some((old_key, new_key))
}

/// Cambiaste la carpeta de un proyecto: sus notas (guardadas por carpeta o repositorio) la siguen.
pub async fn move_project_notes(from: &Path, to: &Path, others: &[String]) -> Result<u64, String> {
    let Some((old_key, new_key)) = move_keys(from, to, others) else { return Ok(0) };
    let agent = pi::agent_dir()?;
    if !memory_files(&agent)[0].is_file() {
        return Ok(0);
    }
    let input = json!({ "op": "move-project", "from": old_key, "to": new_key });
    let reply = helpers::run(&pi::engine_dir(), &agent, "memory", &input, Duration::from_secs(60)).await?;
    Ok(reply["moved"].as_u64().unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operaciones_cerradas() {
        assert!(OPS.iter().any(|(o, e, _)| *o == "create" && *e), "crear recalcula el vector");
        assert!(OPS.iter().any(|(o, e, _)| *o == "overview" && !*e), "ver no arranca el servicio de embeddings");
        assert!(!OPS.iter().any(|(o, _, _)| *o == "move-project"), "mover notas no se pide desde la ventana");
        assert!(OPS.iter().any(|(o, e, _)| *o == "claude" && !*e), "ver lo de Claude Code no arranca el servicio de embeddings");
    }

    #[test]
    fn mover_notas_solo_cuando_cambia_la_clave() {
        let base = std::env::temp_dir().join(format!("pilas-memory-move-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (old, new, shared) = (base.join("Viaje"), base.join("D").join("Viaje"), base.join("Compartida"));
        for d in [&old, &new, &shared] {
            std::fs::create_dir_all(d).unwrap();
        }
        let keys = move_keys(&old, &new, &[]).unwrap();
        assert_eq!((norm(&keys.0), norm(&keys.1)), (norm(&old.to_string_lossy()), norm(&new.to_string_lossy())));
        assert!(move_keys(&old, &old, &[]).is_none(), "misma carpeta");
        assert!(move_keys(&shared, &new, &[shared.to_string_lossy().into_owned()]).is_none(), "otro proyecto sigue en la de antes");
        // Dentro de un repositorio, la clave es la raíz: mover entre subcarpetas no cambia nada.
        std::fs::create_dir_all(base.join("repo").join(".git")).unwrap();
        std::fs::create_dir_all(base.join("repo").join("a")).unwrap();
        std::fs::create_dir_all(base.join("repo").join("b")).unwrap();
        assert!(move_keys(&base.join("repo").join("a"), &base.join("repo").join("b"), &[]).is_none());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn nombres_y_tareas() {
        assert_eq!(leaf("C:\\Users\\ana\\dev\\tienda\\"), "tienda");
        let pl = Places { by_key: [(norm("C:/Clientes/Acme"), ("p1".into(), "Acme".into(), false))].into(), list: vec![] };
        assert_eq!(place_of(&pl, "c:\\clientes\\acme")["name"], "Acme");
        assert_eq!(place_of(&pl, "C:\\otra\\web")["name"], "web");
        let sessions: HashMap<String, (String, String)> = [(norm("C:/s/a.jsonl"), ("t1".to_string(), "Arreglar el deploy".to_string()))].into();
        let mut v = json!([{ "session": "c:\\s\\A.jsonl" }, { "session": null }]);
        tag_tasks(Some(&mut v), "session", &sessions);
        assert_eq!(v[0]["task"]["title"], "Arreglar el deploy");
        assert!(v[1].get("task").is_none());
    }
}
