//! Sesiones de Pi en disco (docs de Pi: session-format.md).
//!
//! - `read_session`: la conversación de la rama activa SIN arrancar Pi (abrir tareas viejas es
//!   instantáneo y no ocupa memoria).
//! - `import_sessions`: las sesiones de antes de los proyectos entran como tareas *hechas* con su
//!   ejecución *cerrada* (se pueden continuar con otra ejecución). Idempotente; omite subagentes.

use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde::Serialize;
use serde_json::Value;

use crate::{
    db::{folder_key, now_ms, Db, Run, Task, GENERAL, R},
    ids::new_id,
    model::{RunState, TaskStatus},
    runs::clip,
};

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub path: String,
    pub id: Option<String>,
    pub cwd: Option<String>,
    pub name: Option<String>,
    pub parent_session: Option<String>,
    pub model: Option<String>,
    /// Mensajes de la rama activa, en orden (mismo formato que `get_messages` de Pi).
    pub messages: Vec<Value>,
    /// Subagentes terminados (entradas `custom` `subagents:record` de pi-subagents), uno por id:
    /// la ventana abre los pasos de cada uno desde su `sessionFile`.
    pub subagents: Vec<Value>,
}

/// Nadie ha dicho nada en ella: Pi crea el archivo hasta que contesta; los otros motores, con su encabezado al abrir.
pub fn is_blank(path: &Path) -> bool {
    let said = |l: String| serde_json::from_str::<Value>(&l).is_ok_and(|e| e["type"] == "message");
    !std::fs::File::open(path).is_ok_and(|f| BufReader::new(f).lines().map_while(Result::ok).any(said))
}

/// Rama activa = desde la última entrada con `id`, subir por `parentId` hasta la raíz.
pub fn read_session(path: &Path) -> R<SessionView> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("no pude leer {}: {e}", path.display()))?;
    let mut view = SessionView { path: path.to_string_lossy().into_owned(), ..Default::default() };
    let mut entries: Vec<Value> = Vec::new();
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(e) = serde_json::from_str::<Value>(line) else { continue };
        match e.get("type").and_then(Value::as_str) {
            Some("session") => {
                view.id = str_field(&e, "id");
                view.cwd = str_field(&e, "cwd");
                view.parent_session = str_field(&e, "parentSession");
            }
            Some("session_info") => view.name = str_field(&e, "name").or(view.name.take()),
            Some("custom") if e.get("customType").and_then(Value::as_str) == Some("subagents:record") => {
                if let Some(d) = e.get("data").filter(|d| d.get("id").and_then(Value::as_str).is_some()) {
                    let id = d.get("id").and_then(Value::as_str);
                    view.subagents.retain(|o| o.get("id").and_then(Value::as_str) != id);
                    view.subagents.push(d.clone());
                }
            }
            _ => {}
        }
        entries.push(e);
    }
    let chain = active_branch(&entries).ok_or_else(|| format!("sesión con ciclo en parentId: {}", path.display()))?;
    for e in chain {
        match e.get("type").and_then(Value::as_str) {
            Some("message") => {
                if let Some(m) = e.get("message") {
                    view.messages.push(m.clone());
                }
            }
            // Dónde la paraste: no va en ningún mensaje, pero los tres motores lo anotan (engine/lib/friction.ts › stopped).
            Some("custom") if e["data"]["kind"] == "turno_abortado" => view.messages.push(serde_json::json!({"role": "stopped", "timestamp": e["data"]["at"]})),
            Some("model_change") => {
                if let (Some(p), Some(m)) = (str_field(e, "provider"), str_field(e, "modelId")) {
                    view.model = Some(format!("{p}/{m}"));
                }
            }
            _ => {}
        }
    }
    Ok(view)
}

/// La rama activa, en orden: desde la última entrada con `id`, subiendo por `parentId`. `None` = tiene un ciclo.
fn active_branch(entries: &[Value]) -> Option<Vec<&Value>> {
    let by_id: HashMap<&str, &Value> = entries.iter().filter_map(|e| e.get("id").and_then(Value::as_str).map(|id| (id, e))).collect();
    let mut chain: Vec<&Value> = Vec::new();
    let mut cur = entries.iter().rev().find(|e| e.get("id").is_some() && e.get("type").and_then(Value::as_str) != Some("session"));
    while let Some(e) = cur {
        if chain.len() > entries.len() {
            return None;
        }
        chain.push(e);
        cur = e.get("parentId").and_then(Value::as_str).and_then(|p| by_id.get(p).copied());
    }
    chain.reverse();
    Some(chain)
}

/// «Otro camino»: una copia de la conversación hasta justo antes de uno de tus mensajes, en otro archivo. La
/// original no se toca. `nth`: cuál (0 = el primero), contados como los cuenta la ventana (store.ts ›
/// itemsFromMessages); `said`: su texto, para no cortar en otro lado si la conversación cambió.
///
/// Con Claude Code y Codex el archivo de Pilas es solo el registro: su conversación vive aparte. A Claude se le
/// deja dicho de qué punto de la suya sale (`fork`, claude-rpc.ts); si no se sabe, y con Codex, el trabajador
/// le pasa la transcripción. No lleva `parentSession`: así se marcan los subagentes, que no se buscan.
pub fn fork_before(path: &Path, nth: usize, said: &str) -> R<PathBuf> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("no pude leer {}: {e}", path.display()))?;
    let entries: Vec<Value> = text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let kind = |e: &Value| e.get("type").and_then(Value::as_str).unwrap_or_default().to_string();
    let mut header = entries.iter().find(|e| kind(e) == "session").cloned().ok_or("la conversación no tiene encabezado")?;
    let chain = active_branch(&entries).ok_or("la conversación tiene un ciclo")?;
    let said_by_you = |e: &Value| -> Option<String> {
        let m = e.get("message").filter(|m| kind(e) == "message" && m.get("role").and_then(Value::as_str) == Some("user"))?;
        let t = text_of(m.get("content").unwrap_or(&Value::Null));
        (!t.trim().is_empty() && !t.starts_with("/pilas-")).then_some(t)
    };
    let words = |t: &str| t.split_whitespace().collect::<Vec<_>>().join(" ");
    let (cut, _) = chain
        .iter()
        .enumerate()
        .filter_map(|(i, e)| said_by_you(e).map(|t| (i, t)))
        .nth(nth)
        .filter(|(_, t)| words(t) == words(said))
        .ok_or("la conversación cambió: vuelve a abrirla e inténtalo otra vez")?;

    let id = new_id("r");
    let mut out = String::new();
    header["id"] = Value::from(id.clone());
    header["forkedFrom"] = Value::from(path.to_string_lossy().into_owned());
    out.push_str(&format!("{header}\n"));
    let mut parent = Value::Null;
    let mut from_claude: Option<Value> = None;
    for e in &chain[..cut] {
        let custom = e.get("customType").and_then(Value::as_str);
        if custom == Some("pilas-claude") {
            let d = &e["data"];
            from_claude = match (d.get("sessionId"), d.get("at")) {
                (Some(s), Some(at)) => Some(serde_json::json!({"sessionId": s, "at": at})),
                _ => d.get("fork").cloned(),
            };
        }
        if matches!(custom, Some("pilas-claude" | "pilas-codex")) {
            continue;
        }
        // Lo que se dijo después de ese punto, Claude no lo tendría.
        if kind(e) == "message" {
            from_claude = None;
        }
        let mut e = (*e).clone();
        e["parentId"] = parent;
        parent = e["id"].clone();
        out.push_str(&format!("{e}\n"));
    }
    if let Some(fork) = from_claude {
        let when = chain[..cut].last().and_then(|e| e.get("timestamp").cloned()).unwrap_or(Value::Null);
        let e = serde_json::json!({"id": new_id("f"), "parentId": parent, "timestamp": when, "type": "custom", "customType": "pilas-claude", "data": {"fork": fork}});
        out.push_str(&format!("{e}\n"));
    }
    let stamp = path.file_stem().and_then(|s| s.to_str()).and_then(|s| s.split('_').next()).unwrap_or("bifurcada").to_string();
    let file = path.with_file_name(format!("{stamp}_{id}.jsonl"));
    std::fs::write(&file, out).map_err(|e| format!("no pude escribir {}: {e}", file.display()))?;
    Ok(file)
}

fn str_field(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from)
}

/// Lo mínimo para importar, leyendo el archivo en una pasada.
#[derive(Debug, Default)]
struct Summary {
    cwd: Option<String>,
    name: Option<String>,
    parent: Option<String>,
    first_user: Option<String>,
    users: usize,
    model: Option<String>,
}

fn summarize(path: &Path) -> R<Summary> {
    let f = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut s = Summary::default();
    for line in BufReader::new(f).lines() {
        let Ok(line) = line else { continue };
        let Ok(e) = serde_json::from_str::<Value>(&line) else { continue };
        match e.get("type").and_then(Value::as_str) {
            Some("session") => {
                s.cwd = str_field(&e, "cwd");
                s.parent = str_field(&e, "parentSession");
            }
            Some("session_info") => s.name = str_field(&e, "name").or(s.name.take()),
            Some("model_change") => {
                if let (Some(p), Some(m)) = (str_field(&e, "provider"), str_field(&e, "modelId")) {
                    s.model = Some(format!("{p}/{m}"));
                }
            }
            Some("message") if e.pointer("/message/role").and_then(Value::as_str) == Some("user") => {
                s.users += 1;
                if s.first_user.is_none() {
                    s.first_user = Some(text_of(e.pointer("/message/content").unwrap_or(&Value::Null)));
                }
            }
            _ => {}
        }
    }
    Ok(s)
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(" "),
        _ => String::new(),
    }
}

/// Nombre de sesión que pone pi-subagents: `Tipo#hexadecimal` (p. ej. `Explore#3c75afd2`).
fn is_subagent_name(name: &str) -> bool {
    match name.split_once('#') {
        Some((kind, id)) => {
            !kind.is_empty()
                && kind.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                && id.len() >= 6
                && id.chars().all(|c| c.is_ascii_hexdigit())
        }
        None => false,
    }
}

/// Raíz del repositorio git que contiene `dir` (busca `.git` hacia arriba).
pub fn git_root(dir: &Path) -> Option<PathBuf> {
    let mut cur = Some(dir);
    while let Some(d) = cur {
        if d.join(".git").exists() {
            return Some(d.to_path_buf());
        }
        cur = d.parent();
    }
    None
}

fn ms_of(t: std::io::Result<std::time::SystemTime>) -> Option<i64> {
    t.ok()?.duration_since(UNIX_EPOCH).ok().map(|d| d.as_millis() as i64)
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub scanned: usize,
    pub imported: usize,
    pub already: usize,
    pub skipped_subagents: usize,
    pub skipped_empty: usize,
    pub projects_created: Vec<String>,
    pub errors: Vec<String>,
}

/// Importa `<sessions_root>/*/*.jsonl` que aún no tengan ejecución.
/// Índice para buscar dentro de las conversaciones (Ctrl+K): los mensajes tuyos y de Pilas (solo su
/// texto: sin herramientas ni razonamiento) de la rama activa de cada sesión con tarea. Un archivo se
/// vuelve a leer solo si cambió su tamaño o su fecha; los subagentes no entran. `task_id`: solo esa
/// tarea (al terminar un turno). Devuelve cuántos archivos indexó.
pub fn index_conversations(db: &Db, task_id: Option<&str>) -> R<usize> {
    let mut n = 0;
    for (file, task, indexed) in db.conversation_files(task_id)? {
        let path = Path::new(&file);
        let Ok(meta) = std::fs::metadata(path) else { continue };
        let version = (meta.len() as i64, ms_of(meta.modified()).unwrap_or(0));
        if indexed == Some(version) {
            continue;
        }
        let Ok(view) = read_session(path) else { continue };
        if view.parent_session.is_some() || view.name.as_deref().is_some_and(is_subagent_name) {
            continue;
        }
        let messages: Vec<(String, Option<i64>, String)> = view
            .messages
            .iter()
            .filter_map(|m| {
                let role = m.get("role").and_then(Value::as_str).filter(|r| *r == "user" || *r == "assistant")?;
                let text = text_of(m.get("content").unwrap_or(&Value::Null));
                let text = text.trim();
                (!text.is_empty()).then(|| (role.to_string(), m.get("timestamp").and_then(Value::as_i64), clip(text, 20_000)))
            })
            .collect();
        db.messages_replace(&file, &task, version.0, version.1, &messages)?;
        n += 1;
    }
    Ok(n)
}

/// Limpieza al abrir Pilas: las corridas de rutina de más de `days` días que no pasaste a tarea, con
/// sus conversaciones, y las propuestas ya resueltas de esa edad (db.rs). Primero los archivos: una
/// sesión que quedara sin su tarea volvería como conversación importada. Solo se borran archivos dentro
/// de `sessions_root`; si uno no se puede borrar, esa corrida queda para la próxima vez. Devuelve
/// cuántas corridas y cuántas propuestas se fueron.
pub fn cleanup_old(db: &Db, sessions_root: &Path, days: i64) -> R<(usize, usize)> {
    let key = |p: &Path| p.to_string_lossy().replace('/', "\\").to_lowercase();
    let root = format!("{}\\", key(sessions_root).trim_end_matches('\\'));
    let mut clean = Vec::new();
    for (task_id, files) in db.old_routine_runs(days)? {
        let gone = files.iter().all(|f| {
            if !key(f).starts_with(&root) {
                return true; // fuera de las sesiones de Pilas: no se toca (y la importación no la ve)
            }
            match std::fs::remove_file(f) {
                Ok(()) => true,
                Err(e) => e.kind() == std::io::ErrorKind::NotFound,
            }
        });
        if gone {
            clean.push(task_id);
        }
    }
    Ok((db.cleanup_routine_tasks(&clean)?, db.cleanup_old_proposals(days)?))
}

pub fn import_sessions(db: &Db, sessions_root: &Path) -> R<ImportReport> {
    let mut report = ImportReport::default();
    let Ok(dirs) = std::fs::read_dir(sessions_root) else { return Ok(report) };
    let known: HashSet<String> = db.session_file_keys()?;
    let mut files: Vec<PathBuf> = dirs
        .filter_map(|d| d.ok().map(|d| d.path()))
        .filter(|d| d.is_dir())
        .flat_map(|d| std::fs::read_dir(d).into_iter().flatten().filter_map(|f| f.ok().map(|f| f.path())))
        .filter(|f| f.extension().is_some_and(|x| x == "jsonl"))
        .collect();
    files.sort();
    let mut project_for_root: HashMap<String, String> = HashMap::new();
    for file in files {
        report.scanned += 1;
        let file_s = file.to_string_lossy().into_owned();
        if known.contains(&folder_key(&file_s)) {
            report.already += 1;
            continue;
        }
        let s = match summarize(&file) {
            Ok(s) => s,
            Err(e) => {
                report.errors.push(e);
                continue;
            }
        };
        if s.parent.is_some() || s.name.as_deref().is_some_and(is_subagent_name) {
            report.skipped_subagents += 1;
            continue;
        }
        if s.users == 0 {
            report.skipped_empty += 1;
            continue;
        }
        // Proyecto: el del repositorio git de la carpeta de trabajo; si no hay, General.
        let cwd = s.cwd.clone().filter(|c| Path::new(c).is_dir());
        let project_id = match cwd.as_deref().map(Path::new).and_then(git_root) {
            Some(root) => {
                let key = folder_key(&root.to_string_lossy());
                if let Some(id) = project_for_root.get(&key) {
                    id.clone()
                } else {
                    let id = match db.project_by_folder(&root)? {
                        Some(p) => p.id,
                        None => {
                            // Nombre de la carpeta con inicial mayúscula ("pilas" → "Pilas"); se puede renombrar.
                            let folder_name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "Proyecto".into());
                            let mut chars = folder_name.chars();
                            let name: String = chars.next().map(|c| c.to_uppercase().chain(chars).collect()).unwrap_or_default();
                            let p = db.project_create(&name, "", Some(&root.to_string_lossy()))?;
                            report.projects_created.push(p.name.clone());
                            p.id
                        }
                    };
                    project_for_root.insert(key, id.clone());
                    id
                }
            }
            None => GENERAL.to_string(),
        };
        let meta = std::fs::metadata(&file).map_err(|e| e.to_string())?;
        let modified = ms_of(meta.modified()).unwrap_or_else(now_ms);
        let created = ms_of(meta.created()).unwrap_or(modified).min(modified);
        let title_src = s.name.clone().or(s.first_user.clone()).unwrap_or_else(|| "Conversación".into());
        let first_line = title_src.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("Conversación");
        let task = Task {
            id: new_id("t"),
            project_id,
            title: clip(first_line, 80),
            notes: String::new(),
            done_when: String::new(),
            status: TaskStatus::Done,
            position: 0.0,
            due_date: None,
            today: false,
            source: "import".into(),
            milestone_id: None,
            created_at: created,
            updated_at: modified,
            done_at: Some(modified),
            kind: "work".into(),
            memory_off: false,
        };
        let run = Run {
            id: new_id("r"),
            task_id: task.id.clone(),
            attempt: 1,
            state: RunState::Closed,
            model: s.model.clone(),
            permission_mode: None,
            session_file: Some(file_s),
            cwd: s.cwd.clone().unwrap_or_default(),
            worktree: None,
            base_branch: None,
            activity: None,
            plan_json: None,
            tokens_in: 0,
            tokens_out: 0,
            cost: 0.0,
            summary: None,
            error: None,
            origin: "user".into(),
            routine_id: None,
            unattended: false,
            created_at: created,
            started_at: Some(created),
            ended_at: Some(modified),
            via: None,
            from_scratch: true,
            cost_base: 0.0,
            extra_cost: 0.0,
            tokens_in_base: 0,
            tokens_out_base: 0,
            denied: Vec::new(),
            thinking: None,
        };
        db.import_task_with_run(&task, &run)?;
        report.imported += 1;
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Paths, TaskFilter};
    use serde_json::json;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> TempDir {
            let dir = std::env::temp_dir().join(format!("pilas-ses-{}", new_id("d")));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_session(path: &Path, lines: &[Value]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        std::fs::write(path, text).unwrap();
    }

    fn msg(id: &str, parent: Option<&str>, role: &str, text: &str) -> Value {
        json!({"type": "message", "id": id, "parentId": parent, "message": {"role": role, "content": [{"type": "text", "text": text}]}})
    }

    #[test]
    fn otro_camino_desde_un_mensaje_tuyo() {
        let tmp = TempDir::new();
        let file = tmp.0.join("2026-12-17T19-50-04-084Z_r-uno.jsonl");
        let custom = |id: &str, parent: &str, kind: &str, data: Value| json!({"type": "custom", "customType": kind, "id": id, "parentId": parent, "timestamp": "t", "data": data});
        write_session(
            &file,
            &[
                json!({"type": "session", "version": 3, "id": "r-uno", "cwd": "/x"}),
                msg("a", None, "user", "Proyecto: X\nTarea: uno"),
                msg("b", Some("a"), "assistant", "hecho uno"),
                custom("c", "b", "pilas-claude", json!({"sessionId": "S", "at": "u1"})),
                msg("d", Some("c"), "user", "/pilas-retro"),
                msg("e", Some("d"), "user", "segundo"),
                msg("f", Some("e"), "assistant", "hecho dos"),
                custom("g", "f", "pilas-claude", json!({"sessionId": "S", "at": "u2"})),
                msg("h", Some("g"), "user", "tercero"),
            ],
        );
        let before = std::fs::read_to_string(&file).unwrap();
        let texts = |p: &Path| read_session(p).unwrap().messages.iter().map(|m| text_of(&m["content"])).collect::<Vec<_>>();
        let tail = |p: &Path| std::fs::read_to_string(p).unwrap().lines().last().map(|l| serde_json::from_str::<Value>(l).unwrap()).unwrap();

        let third = fork_before(&file, 2, "tercero").unwrap();
        assert_eq!(texts(&third), ["Proyecto: X\nTarea: uno", "hecho uno", "/pilas-retro", "segundo", "hecho dos"]);
        assert_eq!(tail(&third)["data"], json!({"fork": {"sessionId": "S", "at": "u2"}}), "sale del punto exacto de Claude");
        assert!(read_session(&third).unwrap().parent_session.is_none(), "no parece de un subagente: se busca con ⌘K");
        assert_ne!(read_session(&third).unwrap().id.as_deref(), Some("r-uno"));

        // Entre ese punto y el corte hubo algo que Claude no tiene: sin punto, va la transcripción.
        let second = fork_before(&file, 1, "  segundo ").unwrap();
        assert_eq!(texts(&second).last().map(String::as_str), Some("/pilas-retro"));
        assert_eq!(tail(&second)["type"], "message");
        // Desde el primero: empieza vacía.
        assert!(texts(&fork_before(&file, 0, "Proyecto: X Tarea: uno").unwrap()).is_empty());
        assert!(fork_before(&file, 9, "x").is_err());
        assert!(fork_before(&file, 1, "otra cosa").is_err(), "no corta donde no es");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), before, "la original no se toca");
    }

    #[test]
    fn rama_activa_sin_proceso() {
        let tmp = TempDir::new();
        let f = tmp.0.join("s.jsonl");
        write_session(
            &f,
            &[
                json!({"type": "session", "version": 3, "id": "abc", "cwd": "C:\\x"}),
                json!({"type": "session_info", "id": "n1", "parentId": null, "name": "Mi tarea"}),
                json!({"type": "model_change", "id": "m1", "parentId": "n1", "provider": "zai", "modelId": "glm-5.4"}),
                msg("u1", Some("m1"), "user", "hola"),
                msg("a1", Some("u1"), "assistant", "respuesta vieja"),
                // Rama nueva desde u1 (la anterior queda fuera).
                msg("a2", Some("u1"), "assistant", "respuesta buena"),
                msg("u2", Some("a2"), "user", "gracias"),
            ],
        );
        let v = read_session(&f).unwrap();
        assert_eq!(v.id.as_deref(), Some("abc"));
        assert_eq!(v.name.as_deref(), Some("Mi tarea"));
        assert_eq!(v.model.as_deref(), Some("zai/glm-5.4"));
        let texts: Vec<String> = v.messages.iter().map(|m| text_of(&m["content"])).collect();
        assert_eq!(texts, ["hola", "respuesta buena", "gracias"]);
        assert!(v.subagents.is_empty());
    }

    #[test]
    fn dice_donde_la_paraste() {
        let tmp = TempDir::new();
        let f = tmp.0.join("s.jsonl");
        let nota = |id: &str, parent: &str, kind: &str| json!({"type": "custom", "customType": "pilas-friction", "id": id, "parentId": parent, "data": {"kind": kind, "detail": "…", "at": 7}});
        write_session(
            &f,
            &[
                json!({"type": "session", "version": 3, "id": "abc", "cwd": "C:\\x"}),
                msg("u1", None, "user", "hola"),
                nota("f1", "u1", "error_herramienta"),
                nota("f2", "f1", "turno_abortado"),
                msg("u2", Some("f2"), "user", "sigue"),
            ],
        );
        let v = read_session(&f).unwrap();
        let roles: Vec<&str> = v.messages.iter().filter_map(|m| m["role"].as_str()).collect();
        assert_eq!(roles, ["user", "stopped", "user"]);
        assert_eq!(v.messages[1]["timestamp"], 7);
    }

    #[test]
    fn subagentes_guardados_por_id() {
        let tmp = TempDir::new();
        let f = tmp.0.join("s.jsonl");
        let rec = |status: &str| json!({"type": "custom", "customType": "subagents:record", "id": "c1", "parentId": "u1",
            "data": {"id": "ag-1", "type": "Explore", "status": status, "sessionFile": "C:\\x\\sub.jsonl"}});
        write_session(
            &f,
            &[
                json!({"type": "session", "version": 3, "id": "abc", "cwd": "C:\\x"}),
                msg("u1", None, "user", "hola"),
                rec("running"),
                rec("completed"),
                json!({"type": "custom", "customType": "otra-cosa", "id": "c2", "parentId": "u1", "data": {"id": "zz"}}),
            ],
        );
        let v = read_session(&f).unwrap();
        assert_eq!(v.subagents.len(), 1, "uno por id, el último gana");
        assert_eq!(v.subagents[0]["status"], "completed");
        assert_eq!(v.subagents[0]["sessionFile"], "C:\\x\\sub.jsonl");
    }

    #[test]
    #[ignore = "ensayo sobre una copia de ~/.pilas/pilas.db con las sesiones reales"]
    fn ensayo_importacion_real() {
        let home = dirs::home_dir().unwrap();
        let tmp = TempDir::new();
        let copy = tmp.0.join("pilas.db");
        std::fs::copy(home.join(".pilas").join("pilas.db"), &copy).unwrap();
        let db = Db::open(&copy, Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap();
        let root = crate::pi::agent_dir().unwrap().join("sessions");
        let r = import_sessions(&db, &root).unwrap();
        println!("{r:#?}");
        for p in db.projects_list(true).unwrap() {
            let tasks = db.tasks_list(&TaskFilter { project_id: Some(p.id.clone()), include_archived: true, ..Default::default() }).unwrap();
            println!("\n## {} ({}) · {} tareas", p.name, p.folder, tasks.len());
            for t in tasks.iter().take(12) {
                println!("  - [{}] {}", t.status.as_str(), t.title);
            }
        }
    }

    #[test]
    fn nombres_de_subagente() {
        assert!(is_subagent_name("Explore#3c75afd2"));
        assert!(is_subagent_name("general-purpose#51ab09"));
        assert!(!is_subagent_name("Mi tarea #1"));
        assert!(!is_subagent_name("Explore#xyz123"));
    }

    #[test]
    fn importa_por_repositorio_sin_subagentes_ni_duplicados() {
        let tmp = TempDir::new();
        let repo = tmp.0.join("dev").join("pilas");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(repo.join("engine")).unwrap();
        let plain = tmp.0.join("dev");
        let root = tmp.0.join("sessions");
        let cwd = |p: &Path| p.to_string_lossy().into_owned();
        write_session(
            &root.join("--repo--").join("a.jsonl"),
            &[json!({"type": "session", "id": "a", "cwd": cwd(&repo)}), msg("u", None, "user", "Corre las pruebas del guardián\ny dime")],
        );
        write_session(
            &root.join("--engine--").join("b.jsonl"),
            &[json!({"type": "session", "id": "b", "cwd": cwd(&repo.join("engine"))}), json!({"type": "session_info", "id": "i", "parentId": null, "name": "Sonda de extensiones"}), msg("u", Some("i"), "user", "di ok")],
        );
        write_session(
            &root.join("--engine--").join("c.jsonl"),
            &[json!({"type": "session", "id": "c", "cwd": cwd(&repo.join("engine"))}), json!({"type": "session_info", "id": "i", "parentId": null, "name": "Explore#6a698e1d"}), msg("u", Some("i"), "user", "subtarea")],
        );
        write_session(
            &root.join("--engine--").join("d.jsonl"),
            &[json!({"type": "session", "id": "d", "cwd": cwd(&repo), "parentSession": "x.jsonl"}), msg("u", None, "user", "hija")],
        );
        write_session(&root.join("--dev--").join("e.jsonl"), &[json!({"type": "session", "id": "e", "cwd": cwd(&plain)}), msg("u", None, "user", "hola")]);
        write_session(&root.join("--dev--").join("f.jsonl"), &[json!({"type": "session", "id": "f", "cwd": cwd(&plain)})]);

        let db = Db::open_in_memory(Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap();
        let r = import_sessions(&db, &root).unwrap();
        assert_eq!((r.scanned, r.imported, r.skipped_subagents, r.skipped_empty, r.already), (6, 3, 2, 1, 0), "{r:?}");
        assert_eq!(r.projects_created, ["Pilas"]);
        let tasks = db.tasks_list(&TaskFilter { include_archived: true, ..Default::default() }).unwrap();
        let mut titles: Vec<(String, String)> = tasks.iter().map(|t| (t.project_id.clone(), t.title.clone())).collect();
        titles.sort();
        let pilas = db.projects_list(false).unwrap().into_iter().find(|p| p.name == "Pilas").unwrap();
        assert!(titles.contains(&(pilas.id.clone(), "Corre las pruebas del guardián".into())));
        assert!(titles.contains(&(pilas.id.clone(), "Sonda de extensiones".into())));
        assert!(titles.contains(&(GENERAL.into(), "hola".into())));
        assert!(tasks.iter().all(|t| t.status == TaskStatus::Done && t.source == "import" && t.done_at.is_some()));
        let runs = db.runs_for_task(&tasks[0].id).unwrap();
        assert_eq!(runs[0].state, RunState::Closed);
        // Segunda vez: nada nuevo.
        let r2 = import_sessions(&db, &root).unwrap();
        assert_eq!((r2.imported, r2.already), (0, 3), "{r2:?}");
        assert!(r2.projects_created.is_empty());
    }

    /// Buscar dentro de las conversaciones: lo que dijeron tú y Pilas (no herramientas ni subagentes),
    /// una vez por tarea, sin acentos; un archivo se vuelve a leer solo si cambió.
    #[test]
    fn buscar_en_conversaciones() {
        let tmp = TempDir::new();
        let root = tmp.0.join("sessions");
        let cwd = tmp.0.to_string_lossy().into_owned();
        let f = root.join("--x--").join("a.jsonl");
        let tool = json!({"type": "message", "id": "t1", "parentId": "a1", "message": {"role": "toolResult", "content": [{"type": "text", "text": "Oaxaca en la salida de bash"}]}});
        write_session(
            &f,
            &[
                json!({"type": "session", "id": "a", "cwd": cwd}),
                msg("u1", None, "user", "Busca vuelos baratos"),
                msg("a1", Some("u1"), "assistant", "Encontré un vuelo a Oaxaca por $1,840 con Volaris."),
                tool,
                msg("u2", Some("t1"), "user", "¿Y el hotel en Oaxaca?"),
            ],
        );
        write_session(
            &root.join("--x--").join("sub.jsonl"),
            &[json!({"type": "session", "id": "s", "cwd": cwd}), json!({"type": "session_info", "id": "i", "parentId": null, "name": "Explore#6a698e1d"}), msg("u", Some("i"), "user", "Oaxaca subagente")],
        );
        let db = Db::open_in_memory(Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap();
        import_sessions(&db, &root).unwrap();
        assert_eq!(index_conversations(&db, None).unwrap(), 1, "solo la conversación (el subagente no se importa)");
        assert_eq!(index_conversations(&db, None).unwrap(), 0, "sin cambios no se vuelve a leer");
        let hits = db.search_conversations("OAXACA", 6).unwrap();
        assert_eq!(hits.len(), 1, "una vez por tarea: {hits:?}");
        assert_eq!(hits[0].title, "Busca vuelos baratos");
        assert!(hits[0].snippet.contains("Oaxaca"), "{hits:?}");
        assert!(db.search_conversations("salida de bash", 6).unwrap().is_empty(), "las herramientas no cuentan");
        assert_eq!(db.search_conversations("tren", 6).unwrap().len(), 0);
        assert_eq!(db.search_conversations("volari", 6).unwrap().len(), 1, "por prefijo");
        assert_eq!(db.search_conversations("volaris oaxaca", 6).unwrap().len(), 1, "palabras en cualquier orden");
        // Sigue la conversación: el archivo cambió y se vuelve a leer.
        let mut text = std::fs::read_to_string(&f).unwrap();
        text.push_str(&format!("{}\n", msg("a2", Some("u2"), "assistant", "El hotel Casa Antigua está en el centro.")));
        std::fs::write(&f, text).unwrap();
        assert_eq!(index_conversations(&db, None).unwrap(), 1);
        assert_eq!(db.search_conversations("casa antigua", 6).unwrap().len(), 1);
        assert_eq!(db.search_conversations("vuelo", 6).unwrap().len(), 1, "lo de antes sigue");
    }
}
