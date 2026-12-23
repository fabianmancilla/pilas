//! El Historial de un proyecto y el último repaso de una conversación (F1.13), leídos del disco sin depender de
//! que haya un proceso de Pi vivo. Memoria tiene lo suyo en memory.rs y Skills en skills.rs.
//!
//! - Memoria: `<agente>/memory/memory.db`. La escriben las extensiones de Node; aquí solo se lee.
//! - Clave de proyecto = la de `engine/lib/project.ts`: la raíz git de la carpeta, o la carpeta.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

use crate::{db::Db, pi};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetroView {
    pub session_file: String,
    pub at: i64,
    pub model: Option<String>,
    /// Lo que guardó retro.ts (episodio, lecciones, calificaciones, borradores de skill).
    pub result: Value,
    /// Por qué no salió la última vez que se intentó (`retro_failures`), si después no ha salido.
    pub failed: Option<String>,
    pub task_id: Option<String>,
    pub task_title: Option<String>,
}

/// Proyecto › Historial (F2.4): un episodio por conversación terminada, con su tarea y lo que dejó.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub note_id: String,
    pub text: String,
    /// Cuándo se escribió (o se actualizó, si la conversación siguió después).
    pub at: i64,
    pub session_file: Option<String>,
    pub task_id: Option<String>,
    pub task_title: Option<String>,
    /// Lo demás que dejó esa retrospectiva (lecciones, notas calificadas, skills propuestos).
    pub retro: Option<Value>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub entries: Vec<HistoryEntry>,
    pub memory_error: Option<String>,
}

/// Igual que `engine/lib/project.ts`: la raíz git de la carpeta, o la carpeta misma.
pub fn project_key(folder: &Path) -> PathBuf {
    let mut dir = folder;
    loop {
        if dir.join(".git").exists() {
            return dir.to_path_buf();
        }
        match dir.parent() {
            Some(up) => dir = up,
            None => return folder.to_path_buf(),
        }
    }
}

/// Rutas de Windows comparables: mismas barras, sin barra final y sin mayúsculas.
fn norm(p: &str) -> String {
    p.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

// ─────────────────────── Memoria ───────────────────────

pub fn memory_dir(agent: &Path) -> PathBuf {
    agent.join("memory")
}

/// La base de la memoria si ya existe (la crea la primera conversación, no Rust).
pub fn open_memory(agent: &Path) -> Result<Option<Connection>, String> {
    let file = memory_dir(agent).join("memory.db");
    if !file.is_file() {
        return Ok(None);
    }
    let conn = Connection::open_with_flags(&file, OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| format!("memoria: {e}"))?;
    conn.busy_timeout(Duration::from_secs(5)).map_err(|e| format!("memoria: {e}"))?;
    Ok(Some(conn))
}

/// Los episodios de un proyecto (clave de memoria `key`), los más recientes primero, con su tarea
/// (`sessions`) y el resultado de su retrospectiva.
pub fn history(conn: &Connection, key: &str, sessions: &HashMap<String, (String, String)>, limit: usize) -> Result<Vec<HistoryEntry>, String> {
    let k = norm(key);
    let mut stmt = conn
        .prepare("SELECT id, text, source, project, updated_at FROM notes WHERE kind = 'episode' AND scope = 'project' ORDER BY updated_at DESC")
        .map_err(|e| format!("memoria: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, i64>(4)?))
        })
        .and_then(|r| r.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|e| format!("memoria: {e}"))?;
    // Resultado de la retrospectiva por sesión (puede no existir: memoria de antes de F1.13).
    let retro_of = |file: &str| -> Option<Value> {
        conn.query_row("SELECT result FROM retros WHERE session_file = ?1", [file], |r| r.get::<_, Option<String>>(0))
            .ok()
            .flatten()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .filter(|v| v.get("skipped").is_none())
    };
    let mut out = vec![];
    for (id, text, source, project, at) in rows {
        if project.as_deref().map(norm).as_deref() != Some(k.as_str()) {
            continue;
        }
        let task = source.as_deref().and_then(|s| sessions.get(&norm(s)));
        out.push(HistoryEntry {
            retro: source.as_deref().and_then(retro_of),
            note_id: id,
            text,
            at,
            task_id: task.map(|t| t.0.clone()),
            task_title: task.map(|t| t.1.clone()),
            session_file: source,
        });
        if out.len() >= limit {
            break;
        }
    }
    Ok(out)
}

/// La retrospectiva guardada de una sesión (también las omitidas: `{"skipped": …}`), comparando la
/// ruta sin distinguir mayúsculas ni el tipo de barra.
pub fn retro_of_session(conn: &Connection, file: &str) -> Option<RetroView> {
    conn.query_row(
        "SELECT session_file, at, model, result FROM retros \
         WHERE lower(replace(session_file, '/', '\\')) = lower(replace(?1, '/', '\\')) ORDER BY at DESC LIMIT 1",
        [file],
        |r| {
            let result: Option<String> = r.get(3)?;
            Ok(RetroView {
                session_file: r.get(0)?,
                at: r.get(1)?,
                model: r.get(2)?,
                result: result.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null),
                failed: None,
                task_id: None,
                task_title: None,
            })
        },
    )
    .ok()
}

pub(crate) fn session_map(db: &Db, project_id: Option<&str>) -> Result<HashMap<String, (String, String)>, String> {
    Ok(db.session_tasks(project_id)?.into_iter().map(|(file, id, title)| (norm(&file), (id, title))).collect())
}

// ─────────────────────── Comandos ───────────────────────

type DbState<'a> = State<'a, Arc<Db>>;

/// Tarea › Memoria: la última retrospectiva de la conversación de una ejecución (aunque haya sido
/// antes de abrir la ventana).
#[tauri::command]
pub async fn retro_of_run(db: DbState<'_>, run_id: String) -> Result<Option<RetroView>, String> {
    let run = db.run_get(&run_id)?.ok_or("la ejecución no existe")?;
    let Some(file) = run.session_file else { return Ok(None) };
    let Some(conn) = open_memory(&pi::agent_dir()?)? else { return Ok(None) };
    // Sin la tabla (memoria de antes del esquema v5), sin fallos.
    let failed = conn.query_row("SELECT error, at FROM retro_failures WHERE session_file = ?1", [&file], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).ok();
    let view = retro_of_session(&conn, &file)
        .or_else(|| failed.as_ref().map(|f| RetroView { session_file: file, at: f.1, model: None, result: json!({}), failed: None, task_id: None, task_title: None }));
    Ok(view.map(|v| RetroView { task_id: Some(run.task_id), failed: failed.map(|f| f.0), ..v }))
}

/// Proyecto › Historial: los episodios de la retrospectiva (qué se pidió, qué se logró, qué quedó).
#[tauri::command]
pub async fn project_history(db: DbState<'_>, project_id: String) -> Result<History, String> {
    let project = db.project_get(&project_id)?.ok_or("el proyecto no existe")?;
    let agent = pi::agent_dir()?;
    let key = project_key(Path::new(&project.folder)).to_string_lossy().into_owned();
    let sessions = session_map(&db, Some(&project_id))?;
    let mut h = History::default();
    match open_memory(&agent) {
        Ok(Some(conn)) => match history(&conn, &key, &sessions, 200) {
            Ok(entries) => h.entries = entries,
            Err(e) => h.memory_error = Some(e),
        },
        Ok(None) => {}
        Err(e) => h.memory_error = Some(e),
    }
    Ok(h)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tmp(tag: &str) -> Tmp {
        let d = std::env::temp_dir().join(format!("pilas-knowledge-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Tmp(d)
    }

    #[test]
    fn clave_de_proyecto_es_la_raiz_git() {
        let t = tmp("key");
        let repo = t.0.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(repo.join("engine").join("lib")).unwrap();
        assert_eq!(project_key(&repo.join("engine").join("lib")), repo);
        let loose = t.0.join("Viaje Oaxaca");
        std::fs::create_dir_all(&loose).unwrap();
        assert_eq!(project_key(&loose), loose);
        assert_eq!(norm("C:/Users/Usuario/Pilas/"), norm("c:\\users\\usuario\\pilas"));
    }
}
