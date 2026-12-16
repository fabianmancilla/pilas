//! Proyecto › Notas y skills y Ajustes (F1.13): memoria, skills y retrospectivas leídos del disco,
//! sin depender de que haya un proceso de Pi vivo (antes eran paneles del chat que mostraban lo último
//! que había publicado algún proceso).
//!
//! - Memoria: `<agente>/memory/memory.db`. La escriben las extensiones de Node; aquí solo se lee y se
//!   borra una nota (el trigger de SQLite mantiene el índice FTS; los procesos vivos buscan en SQL, así
//!   que la nota borrada deja de aparecer también en ellos).
//! - Skills: `<agente>/skills` (globales) y `<raíz del proyecto>/.pi/skills`. Borrar = mover a `.trash`;
//!   crear o mejorar pasa por `engine/helpers/skills.ts` (mismas validaciones que dentro de Pi).
//! - Clave de proyecto = la de `engine/lib/project.ts`: la raíz git de la carpeta, o la carpeta.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

use crate::{db::Db, helpers, pi};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteView {
    pub id: String,
    pub kind: String,
    pub scope: String,
    pub project: Option<String>,
    pub text: String,
    pub source: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub uses: i64,
    pub last_used: Option<i64>,
    pub helpful: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillView {
    pub name: String,
    pub description: String,
    pub scope: &'static str,
    /// `pilas` si lo escribió Pilas; si no, `usuario`.
    pub author: String,
    pub uses: i64,
    pub last_used: Option<i64>,
    /// Última modificación de SKILL.md (ms).
    pub updated: i64,
    pub file: String,
    #[serde(skip)]
    pub dir: PathBuf,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetroView {
    pub session_file: String,
    pub at: i64,
    pub model: Option<String>,
    /// Lo que guardó retro.ts (episodio, lecciones, calificaciones, borradores de skill).
    pub result: Value,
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

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Knowledge {
    /// Clave de memoria del proyecto (raíz git o carpeta); `None` en Ajustes (lo global).
    pub key: Option<String>,
    pub notes: Vec<NoteView>,
    pub skills: Vec<SkillView>,
    /// Lo que cuestan las descripciones de los skills visibles en cada prompt (estimado).
    pub skill_tokens: i64,
    pub retros: Vec<RetroView>,
    /// Núcleo de la memoria (`core.md`): solo en Ajustes.
    pub core_path: Option<String>,
    pub core_text: Option<String>,
    /// La memoria no se pudo leer (o aún no existe).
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

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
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

fn note_row(r: &rusqlite::Row) -> rusqlite::Result<NoteView> {
    Ok(NoteView {
        id: r.get("id")?,
        kind: r.get("kind")?,
        scope: r.get("scope")?,
        project: r.get("project")?,
        text: r.get("text")?,
        source: r.get("source")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        uses: r.get("uses").unwrap_or(0),
        last_used: r.get("last_used").unwrap_or(None),
        // Columna agregada después: las bases viejas pueden no tenerla.
        helpful: r.get("helpful").unwrap_or(0),
    })
}

/// Notas globales (`key = None`) o las de un proyecto.
pub fn notes(conn: &Connection, key: Option<&str>) -> Result<Vec<NoteView>, String> {
    let scope = if key.is_some() { "project" } else { "global" };
    let mut stmt = conn
        .prepare("SELECT * FROM notes WHERE scope = ?1 ORDER BY updated_at DESC")
        .map_err(|e| format!("memoria: {e}"))?;
    let rows = stmt
        .query_map([scope], note_row)
        .and_then(|r| r.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|e| format!("memoria: {e}"))?;
    Ok(match key {
        None => rows,
        Some(k) => {
            let k = norm(k);
            rows.into_iter().filter(|n| n.project.as_deref().is_some_and(|p| norm(p) == k)).collect()
        }
    })
}

/// Cambiaste la carpeta de un proyecto: sus notas, que la memoria guarda por carpeta (o por repositorio),
/// pasan a la nueva. Si otro proyecto (`others`, sus carpetas) sigue en la de antes, se quedan ahí.
/// Devuelve cuántas se movieron.
pub fn move_project_notes(agent: &Path, from: &Path, to: &Path, others: &[String]) -> Result<usize, String> {
    let old_key = norm(&project_key(from).to_string_lossy());
    let new_key = project_key(to).to_string_lossy().into_owned();
    if old_key == norm(&new_key) || others.iter().any(|f| norm(&project_key(Path::new(f)).to_string_lossy()) == old_key) {
        return Ok(0);
    }
    let Some(conn) = open_memory(agent)? else { return Ok(0) };
    let ids: Vec<String> = {
        let mut stmt =
            conn.prepare("SELECT id, project FROM notes WHERE scope = 'project'").map_err(|e| format!("memoria: {e}"))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))
            .and_then(|r| r.collect::<rusqlite::Result<Vec<_>>>())
            .map_err(|e| format!("memoria: {e}"))?;
        rows.into_iter().filter(|(_, p)| p.as_deref().is_some_and(|p| norm(p) == old_key)).map(|(id, _)| id).collect()
    };
    for id in &ids {
        conn.execute("UPDATE notes SET project = ?2 WHERE id = ?1", [id, &new_key]).map_err(|e| format!("memoria: {e}"))?;
    }
    Ok(ids.len())
}

pub fn forget(conn: &Connection, id: &str) -> Result<(), String> {
    let n = conn.execute("DELETE FROM notes WHERE id = ?1", [id]).map_err(|e| format!("memoria: {e}"))?;
    if n == 0 {
        return Err(format!("la nota {id} ya no existe"));
    }
    Ok(())
}

/// Retrospectivas recientes que sí corrieron. `sessions` (archivo normalizado → tarea) las ubica;
/// con `only_known`, solo las de esas sesiones (las de un proyecto).
pub fn retros(conn: &Connection, sessions: &HashMap<String, (String, String)>, only_known: bool, limit: usize) -> Vec<RetroView> {
    let Ok(mut stmt) = conn.prepare("SELECT session_file, at, model, result FROM retros WHERE model IS NOT '-' ORDER BY at DESC LIMIT 500") else {
        return vec![]; // memoria de antes de las retrospectivas
    };
    let Ok(rows) = stmt.query_map([], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, Option<String>>(3)?))
    }) else {
        return vec![];
    };
    let mut out = vec![];
    for (session_file, at, model, result) in rows.flatten() {
        let result: Value = result.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
        if !result.is_object() || result.get("skipped").is_some() {
            continue;
        }
        let task = sessions.get(&norm(&session_file));
        if only_known && task.is_none() {
            continue;
        }
        out.push(RetroView {
            session_file,
            at,
            model,
            result,
            task_id: task.map(|t| t.0.clone()),
            task_title: task.map(|t| t.1.clone()),
        });
        if out.len() >= limit {
            break;
        }
    }
    out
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

// ─────────────────────── Skills ───────────────────────

pub fn skills_dir(agent: &Path) -> PathBuf {
    agent.join("skills")
}

fn yaml_value(raw: &str) -> String {
    let v = raw.trim();
    if v.starts_with('"') {
        // Pilas escribe las cadenas como JSON (que también es YAML válido).
        serde_json::from_str::<String>(v).unwrap_or_else(|_| v.trim_matches('"').to_string())
    } else {
        v.trim_matches('\'').to_string()
    }
}

/// Frontmatter mínimo, como `parseSkill` de skills-store.ts: `clave: valor` y un nivel de anidado
/// (`metadata:` + `  author: …` → `metadata.author`).
pub fn frontmatter(text: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut lines = text.lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return out;
    }
    let mut parent = String::new();
    for line in lines {
        if line.trim_end() == "---" {
            break;
        }
        let Some((k, v)) = line.split_once(':') else { continue };
        let indented = line.starts_with(' ') || line.starts_with('\t');
        let key = k.trim();
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            continue;
        }
        let value = yaml_value(v);
        if !indented {
            parent = if value.is_empty() { key.to_string() } else { String::new() };
            if !value.is_empty() {
                out.insert(key.to_string(), value);
            }
        } else if !parent.is_empty() {
            out.insert(format!("{parent}.{key}"), value);
        }
    }
    out
}

fn read_usage(global: &Path) -> Value {
    std::fs::read_to_string(global.join(".usage.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
}

pub fn list_skills(root: &Path, scope: &'static str, usage: &Value) -> Vec<SkillView> {
    let Ok(entries) = std::fs::read_dir(root) else { return vec![] };
    let mut out = vec![];
    for e in entries.flatten() {
        let dir = e.path();
        let folder = e.file_name().to_string_lossy().into_owned();
        if folder.starts_with('.') || !dir.is_dir() {
            continue;
        }
        let file = dir.join("SKILL.md");
        let Ok(text) = std::fs::read_to_string(&file) else { continue };
        let meta = frontmatter(&text);
        let name = meta.get("name").cloned().filter(|n| !n.is_empty()).unwrap_or(folder);
        let u = &usage[&name];
        let updated = std::fs::metadata(&file)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        out.push(SkillView {
            description: meta.get("description").cloned().unwrap_or_default(),
            scope,
            author: meta.get("metadata.author").cloned().unwrap_or_else(|| "usuario".into()),
            uses: u["uses"].as_i64().unwrap_or(0),
            last_used: u["lastUsed"].as_i64(),
            updated,
            file: file.to_string_lossy().into_owned(),
            dir,
            name,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Lo que pagan las descripciones en cada prompt (misma cuenta que engine/extensions/skills.ts).
pub fn skill_tokens(skills: &[SkillView]) -> i64 {
    let chars: usize = skills.iter().map(|s| s.name.chars().count() + s.description.chars().count() + s.file.chars().count() + 30).sum();
    (chars as f64 / 3.5).round() as i64
}

/// Borra un skill con respaldo: la carpeta se mueve a `.trash/<nombre>-<ms>-deleted`.
pub fn delete_skill(root: &Path, name: &str, usage: &Value) -> Result<PathBuf, String> {
    let skill = list_skills(root, "global", usage).into_iter().find(|s| s.name == name).ok_or_else(|| format!("no existe el skill «{name}»"))?;
    let trash = root.join(".trash").join(format!("{name}-{}-deleted", now_ms()));
    std::fs::create_dir_all(trash.parent().unwrap_or(root)).map_err(|e| format!("no pude crear .trash: {e}"))?;
    std::fs::rename(&skill.dir, &trash).map_err(|e| format!("no pude mover el skill a .trash: {e}"))?;
    Ok(trash)
}

// ─────────────────────── Comandos ───────────────────────

type DbState<'a> = State<'a, Arc<Db>>;

fn load(agent: &Path, k: &mut Knowledge, f: impl FnOnce(&Connection, &mut Knowledge) -> Result<(), String>) {
    match open_memory(agent) {
        Ok(Some(conn)) => {
            if let Err(e) = f(&conn, k) {
                k.memory_error = Some(e);
            }
        }
        Ok(None) => k.memory_error = Some("La memoria aún no existe: se crea con la primera conversación.".into()),
        Err(e) => k.memory_error = Some(e),
    }
}

/// Proyecto › Notas y skills.
#[tauri::command]
pub async fn knowledge_project(db: DbState<'_>, project_id: String) -> Result<Knowledge, String> {
    let project = db.project_get(&project_id)?.ok_or("el proyecto no existe")?;
    let agent = pi::agent_dir()?;
    let key = project_key(Path::new(&project.folder));
    let usage = read_usage(&skills_dir(&agent));
    let skills = list_skills(&key.join(".pi").join("skills"), "project", &usage);
    let mut visible = list_skills(&skills_dir(&agent), "global", &usage);
    visible.extend(skills.iter().cloned());
    let sessions = session_map(&db, Some(&project_id))?;
    let key = key.to_string_lossy().into_owned();
    let mut k = Knowledge { key: Some(key.clone()), skill_tokens: skill_tokens(&visible), skills, ..Default::default() };
    load(&agent, &mut k, |conn, k| {
        k.notes = notes(conn, Some(&key))?;
        k.retros = retros(conn, &sessions, true, 8);
        Ok(())
    });
    Ok(k)
}

/// Tarea › Memoria: la última retrospectiva de la conversación de una ejecución (aunque haya sido
/// antes de abrir la ventana).
#[tauri::command]
pub async fn retro_of_run(db: DbState<'_>, run_id: String) -> Result<Option<RetroView>, String> {
    let run = db.run_get(&run_id)?.ok_or("la ejecución no existe")?;
    let Some(file) = run.session_file else { return Ok(None) };
    let Some(conn) = open_memory(&pi::agent_dir()?)? else { return Ok(None) };
    Ok(retro_of_session(&conn, &file).map(|v| RetroView { task_id: Some(run.task_id), ..v }))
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

/// Ajustes: memoria global, núcleo, skills globales y las últimas retrospectivas de todo.
#[tauri::command]
pub async fn knowledge_global(db: DbState<'_>) -> Result<Knowledge, String> {
    let agent = pi::agent_dir()?;
    let usage = read_usage(&skills_dir(&agent));
    let skills = list_skills(&skills_dir(&agent), "global", &usage);
    let core = memory_dir(&agent).join("core.md");
    let sessions = session_map(&db, None)?;
    let mut k = Knowledge {
        skill_tokens: skill_tokens(&skills),
        skills,
        core_text: std::fs::read_to_string(&core).ok(),
        core_path: Some(core.to_string_lossy().into_owned()),
        ..Default::default()
    };
    load(&agent, &mut k, |conn, k| {
        k.notes = notes(conn, None)?;
        k.retros = retros(conn, &sessions, false, 8);
        Ok(())
    });
    Ok(k)
}

#[tauri::command]
pub async fn memory_forget(id: String) -> Result<(), String> {
    let agent = pi::agent_dir()?;
    let conn = open_memory(&agent)?.ok_or("la memoria aún no existe")?;
    forget(&conn, &id)
}

/// Dónde viven los skills de un ámbito: global, o `.pi/skills` en la raíz del proyecto.
fn skills_root(db: &Db, agent: &Path, project_id: Option<&str>) -> Result<PathBuf, String> {
    match project_id {
        None => Ok(skills_dir(agent)),
        Some(id) => {
            let project = db.project_get(id)?.ok_or("el proyecto no existe")?;
            Ok(project_key(Path::new(&project.folder)).join(".pi").join("skills"))
        }
    }
}

/// Borra un skill (con respaldo en `.trash`). `project_id` = de ese proyecto; sin él, global.
#[tauri::command]
pub async fn skill_delete(db: DbState<'_>, project_id: Option<String>, name: String) -> Result<String, String> {
    let agent = pi::agent_dir()?;
    let root = skills_root(&db, &agent, project_id.as_deref())?;
    let usage = read_usage(&skills_dir(&agent));
    delete_skill(&root, &name, &usage).map(|p| p.to_string_lossy().into_owned())
}

/// Crea o mejora un skill con un borrador de la retrospectiva (mismas reglas que dentro de Pi).
#[tauri::command]
pub async fn skill_apply(db: DbState<'_>, project_id: Option<String>, candidate: Value, source: Option<String>) -> Result<Value, String> {
    let agent = pi::agent_dir()?;
    let project = match project_id.as_deref() {
        Some(id) => Some(db.project_get(id)?.ok_or("el proyecto no existe")?),
        None => None,
    };
    let key = project.map(|p| project_key(Path::new(&p.folder)).to_string_lossy().into_owned());
    let input = json!({ "candidate": candidate, "project": key, "source": source });
    helpers::run(&pi::engine_dir(), &agent, "skills", &input, Duration::from_secs(30)).await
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
    fn frontmatter_como_skills_store() {
        let text = "---\nname: deploy-tauri\ndescription: \"Usa cuando \\\"empaquetas\\\" la app: pasos y trampas\"\nmetadata:\n  author: \"pilas\"\n  created: \"2026-12-08\"\n---\n\n# Cuerpo\n";
        let m = frontmatter(text);
        assert_eq!(m["name"], "deploy-tauri");
        assert_eq!(m["description"], "Usa cuando \"empaquetas\" la app: pasos y trampas");
        assert_eq!(m["metadata.author"], "pilas");
        assert!(frontmatter("# sin frontmatter").is_empty());
    }

    #[test]
    fn las_notas_siguen_a_la_carpeta_del_proyecto() {
        let t = tmp("mover");
        let (old, new, shared) = (t.0.join("Viaje"), t.0.join("D").join("Viaje"), t.0.join("Compartida"));
        for d in [&old, &new, &shared] {
            std::fs::create_dir_all(d).unwrap();
        }
        let agent = t.0.join("agent");
        std::fs::create_dir_all(memory_dir(&agent)).unwrap();
        // Sin memoria todavía: nada que mover.
        assert_eq!(move_project_notes(&agent, &old, &new, &[]).unwrap(), 0);
        let conn = Connection::open(memory_dir(&agent).join("memory.db")).unwrap();
        conn.execute_batch("CREATE TABLE notes (id TEXT PRIMARY KEY, kind TEXT, scope TEXT, project TEXT, text TEXT)").unwrap();
        let add = |id: &str, scope: &str, project: Option<&Path>| {
            let p = project.map(|p| p.to_string_lossy().into_owned());
            conn.execute("INSERT INTO notes VALUES (?1, 'fact', ?2, ?3, 'x')", rusqlite::params![id, scope, p]).unwrap();
        };
        add("n1", "project", Some(&old));
        add("n2", "project", Some(&PathBuf::from(old.to_string_lossy().to_uppercase())));
        add("n3", "global", None);
        add("n4", "project", Some(&shared));
        drop(conn);
        assert_eq!(move_project_notes(&agent, &old, &new, &[]).unwrap(), 2);
        let conn = open_memory(&agent).unwrap().unwrap();
        let project_of = |id: &str| conn.query_row("SELECT project FROM notes WHERE id = ?1", [id], |r| r.get::<_, Option<String>>(0)).unwrap();
        assert_eq!(project_of("n1").as_deref(), Some(&*new.to_string_lossy()));
        assert_eq!(project_of("n2").as_deref(), Some(&*new.to_string_lossy()));
        assert_eq!(project_of("n3"), None);
        // Otro proyecto sigue en la carpeta de antes: sus notas se quedan.
        let elsewhere = t.0.join("Otra");
        std::fs::create_dir_all(&elsewhere).unwrap();
        assert_eq!(move_project_notes(&agent, &shared, &elsewhere, &[shared.to_string_lossy().into_owned()]).unwrap(), 0);
        assert_eq!(project_of("n4").as_deref(), Some(&*shared.to_string_lossy()));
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

    #[test]
    fn memoria_notas_y_olvidar_con_fts() {
        // Mismo esquema que engine/lib/memory-store.ts (con el índice FTS5 y sus triggers).
        let t = tmp("mem");
        let agent = t.0.clone();
        std::fs::create_dir_all(memory_dir(&agent)).unwrap();
        let conn = Connection::open(memory_dir(&agent).join("memory.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE notes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, project TEXT, text TEXT NOT NULL,
               source TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0,
               last_used INTEGER, embedding BLOB, embed_model TEXT);
             CREATE VIRTUAL TABLE notes_fts USING fts5(text, content='notes', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
             CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN INSERT INTO notes_fts(rowid, text) VALUES (new.rowid, new.text); END;
             CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN INSERT INTO notes_fts(notes_fts, rowid, text) VALUES ('delete', old.rowid, old.text); END;
             CREATE TABLE retros (session_file TEXT PRIMARY KEY, at INTEGER NOT NULL, model TEXT, result TEXT);
             INSERT INTO notes (id, kind, scope, project, text, created_at, updated_at) VALUES
               ('n1', 'lesson', 'global', NULL, 'Usa npm, no pnpm', 1, 1),
               ('n2', 'fact', 'project', 'C:\\Users\\usuario\\dev\\pilas', 'El repo usa Tauri 2', 2, 2),
               ('n3', 'fact', 'project', 'C:\\Users\\usuario\\Pilas\\Viaje Oaxaca', 'Hotel con alberca', 3, 3);
             INSERT INTO retros VALUES ('C:\\s\\a.jsonl', 10, 'zai/glm-5-turbo', '{\"lessons\":[],\"skills\":[]}'),
                                       ('C:\\s\\b.jsonl', 11, '-', '{\"skipped\":\"pocos turnos\"}'),
                                       ('C:\\s\\c.jsonl', 12, 'zai/glm-5-turbo', '{\"lessons\":[{\"text\":\"x\"}]}');",
        )
        .unwrap();
        drop(conn);

        let conn = open_memory(&agent).unwrap().unwrap();
        assert_eq!(notes(&conn, None).unwrap().iter().map(|n| n.id.as_str()).collect::<Vec<_>>(), ["n1"]);
        let pilas = notes(&conn, Some("c:/users/usuario/dev/pilas/")).unwrap();
        assert_eq!((pilas.len(), pilas[0].id.as_str(), pilas[0].helpful), (1, "n2", 0));

        forget(&conn, "n2").unwrap();
        assert!(notes(&conn, Some("C:\\Users\\usuario\\dev\\pilas")).unwrap().is_empty());
        assert!(forget(&conn, "n2").is_err());
        let fts: i64 = conn.query_row("SELECT COUNT(*) FROM notes_fts WHERE notes_fts MATCH 'tauri'", [], |r| r.get(0)).unwrap();
        assert_eq!(fts, 0, "el índice FTS también olvidó la nota");

        let known: HashMap<String, (String, String)> = [(norm("c:/s/a.jsonl"), ("t-1".to_string(), "Tarea A".to_string()))].into();
        let mine = retros(&conn, &known, true, 10);
        assert_eq!((mine.len(), mine[0].task_title.as_deref()), (1, Some("Tarea A")));
        assert_eq!(retros(&conn, &known, false, 10).len(), 2, "las omitidas no cuentan");
    }

    #[test]
    fn skills_listar_y_borrar_con_respaldo() {
        let t = tmp("skills");
        let root = t.0.join("skills");
        let one = root.join("deploy-tauri");
        std::fs::create_dir_all(&one).unwrap();
        std::fs::write(one.join("SKILL.md"), "---\nname: deploy-tauri\ndescription: \"Empaquetar la app de escritorio\"\nmetadata:\n  author: \"pilas\"\n---\n\nPasos\n").unwrap();
        std::fs::create_dir_all(root.join(".trash")).unwrap();
        let usage = json!({ "deploy-tauri": { "uses": 3, "lastUsed": 99 } });
        let list = list_skills(&root, "global", &usage);
        assert_eq!(list.len(), 1);
        assert_eq!((list[0].author.as_str(), list[0].uses, list[0].last_used), ("pilas", 3, Some(99)));
        assert!(skill_tokens(&list) > 0);

        let trash = delete_skill(&root, "deploy-tauri", &usage).unwrap();
        assert!(trash.join("SKILL.md").is_file() && !one.exists());
        assert!(delete_skill(&root, "deploy-tauri", &usage).is_err());
    }
}
