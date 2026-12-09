//! Ruta y avance (F4): los hitos de cada proyecto en tres horizontes —Ahora (este mes), Siguiente y
//! Después— y su avance (tareas hechas / tareas del hito, sin las archivadas ni las corridas de
//! rutinas). Una tarea se asigna a un hito con `task_update {milestoneId}` (db.rs); el hito es siempre
//! del mismo proyecto. La ruta también sale en Markdown (Copiar / Guardar `RUTA.md`).

use std::{path::Path, sync::Arc};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::{
    db::{check_date, clean_line, err, get_project, now_ms, Db, Task, TaskFilter, R},
    ids::new_id,
    model::TaskStatus,
};

pub const HORIZONS: [&str; 3] = ["now", "next", "later"];
const CONFIDENCES: [&str; 3] = ["alta", "media", "baja"];
const MAX_TITLE: usize = 120;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Milestone {
    pub id: String,
    pub project_id: String,
    pub title: String,
    /// `now` | `next` | `later`.
    pub horizon: String,
    /// `alta` | `media` | `baja` (opcional: la columna ya sugiere una).
    pub confidence: Option<String>,
    /// `AAAA-MM-DD`, solo si tú la pones.
    pub target_date: Option<String>,
    pub notes: String,
    pub position: f64,
    pub created_at: i64,
    pub updated_at: i64,
    /// Lo cerraste (pasa a «Hechos»). Llegar al 100 % no lo cierra solo.
    pub done_at: Option<i64>,
    /// Tareas del hito, sin las archivadas ni las corridas de rutinas.
    pub total: i64,
    /// De esas, las hechas.
    pub done: i64,
}

const MILESTONE_SELECT: &str = "SELECT m.id, m.project_id, m.title, m.horizon, m.confidence, m.target_date, m.notes, \
     m.position, m.created_at, m.updated_at, m.done_at, \
     (SELECT COUNT(*) FROM tasks t WHERE t.milestone_id = m.id AND t.status <> 'archived' AND t.source <> 'routine'), \
     (SELECT COUNT(*) FROM tasks t WHERE t.milestone_id = m.id AND t.status = 'done' AND t.source <> 'routine') \
     FROM milestones m";

const MILESTONE_ORDER: &str = "ORDER BY CASE m.horizon WHEN 'now' THEN 0 WHEN 'next' THEN 1 ELSE 2 END, m.position, m.created_at";

fn milestone_row(r: &Row) -> rusqlite::Result<Milestone> {
    Ok(Milestone {
        id: r.get(0)?,
        project_id: r.get(1)?,
        title: r.get(2)?,
        horizon: r.get(3)?,
        confidence: r.get(4)?,
        target_date: r.get(5)?,
        notes: r.get(6)?,
        position: r.get(7)?,
        created_at: r.get(8)?,
        updated_at: r.get(9)?,
        done_at: r.get(10)?,
        total: r.get(11)?,
        done: r.get(12)?,
    })
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewMilestone {
    pub project_id: String,
    pub title: String,
    /// `now` | `next` | `later` (por defecto `next`).
    pub horizon: Option<String>,
    pub confidence: Option<String>,
    pub target_date: Option<String>,
    pub notes: String,
    /// Orden dentro del horizonte; sin esto, al final.
    pub position: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MilestonePatch {
    pub title: Option<String>,
    /// Cambiar de horizonte sin `position` = al final de la columna nueva.
    pub horizon: Option<String>,
    /// `""` = sin confianza.
    pub confidence: Option<String>,
    /// `AAAA-MM-DD`; `""` = sin fecha.
    pub target_date: Option<String>,
    pub notes: Option<String>,
    pub position: Option<f64>,
    /// Cerrar (`true`) o reabrir (`false`).
    pub done: Option<bool>,
}

/// El hito existe y es de ese proyecto: su id, para guardarlo en la tarea.
pub(crate) fn check_milestone(conn: &Connection, id: &str, project_id: &str) -> R<String> {
    let owner: Option<String> = conn
        .query_row("SELECT project_id FROM milestones WHERE id = ?1", [id], |r| r.get(0))
        .optional()
        .map_err(err)?;
    match owner {
        Some(p) if p == project_id => Ok(id.to_string()),
        Some(_) => Err("ese hito es de otro proyecto".into()),
        None => Err("el hito no existe".into()),
    }
}

pub(crate) fn get_milestone(conn: &Connection, id: &str) -> R<Option<Milestone>> {
    conn.query_row(&format!("{MILESTONE_SELECT} WHERE m.id = ?1"), [id], milestone_row).optional().map_err(err)
}

fn check_title(title: &str) -> R<String> {
    let t = clean_line(title);
    if t.is_empty() {
        return Err("el hito necesita un título".into());
    }
    if t.chars().count() > MAX_TITLE {
        return Err(format!("el título del hito es muy largo (máx. {MAX_TITLE} caracteres)"));
    }
    Ok(t)
}

pub(crate) fn check_horizon(h: &str) -> R<String> {
    let h = h.trim();
    if HORIZONS.contains(&h) {
        Ok(h.to_string())
    } else {
        Err(format!("horizonte desconocido: {h} (now, next o later)"))
    }
}

fn check_confidence(c: Option<&str>) -> R<Option<String>> {
    match c.map(str::trim).filter(|c| !c.is_empty()) {
        None => Ok(None),
        Some(c) if CONFIDENCES.contains(&c) => Ok(Some(c.to_string())),
        Some(c) => Err(format!("confianza desconocida: {c} (alta, media o baja)")),
    }
}

fn last_position(conn: &Connection, project_id: &str, horizon: &str) -> R<f64> {
    conn.query_row(
        "SELECT COALESCE(MAX(position), 0) + 1 FROM milestones WHERE project_id = ?1 AND horizon = ?2",
        params![project_id, horizon],
        |r| r.get(0),
    )
    .map_err(err)
}

/// Crea un hito (también al aplicar una propuesta, dentro de su transacción).
pub(crate) fn create_milestone(conn: &Connection, input: &NewMilestone) -> R<Milestone> {
    let title = check_title(&input.title)?;
    let horizon = check_horizon(input.horizon.as_deref().unwrap_or("next"))?;
    let confidence = check_confidence(input.confidence.as_deref())?;
    let target_date = check_date(input.target_date.as_deref())?;
    let project = get_project(conn, &input.project_id)?.ok_or("el proyecto no existe")?;
    if project.archived_at.is_some() {
        return Err(format!("el proyecto «{}» está archivado", project.name));
    }
    let position = match input.position {
        Some(p) => p,
        None => last_position(conn, &project.id, &horizon)?,
    };
    let id = new_id("m");
    conn.execute(
        "INSERT INTO milestones (id, project_id, title, horizon, confidence, target_date, notes, position, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
        params![id, project.id, title, horizon, confidence, target_date, input.notes.trim(), position, now_ms()],
    )
    .map_err(err)?;
    get_milestone(conn, &id)?.ok_or_else(|| "el hito no existe".into())
}

/// Cambia un hito (también al aplicar una propuesta).
pub(crate) fn update_milestone(conn: &Connection, id: &str, patch: &MilestonePatch) -> R<Milestone> {
    let mut m = get_milestone(conn, id)?.ok_or("el hito no existe")?;
    if let Some(t) = &patch.title {
        m.title = check_title(t)?;
    }
    if let Some(h) = &patch.horizon {
        let h = check_horizon(h)?;
        if h != m.horizon && patch.position.is_none() {
            m.position = last_position(conn, &m.project_id, &h)?;
        }
        m.horizon = h;
    }
    if let Some(p) = patch.position {
        m.position = p;
    }
    if let Some(c) = &patch.confidence {
        m.confidence = check_confidence(Some(c))?;
    }
    if let Some(d) = &patch.target_date {
        m.target_date = check_date(Some(d))?;
    }
    if let Some(n) = &patch.notes {
        m.notes = n.trim().to_string();
    }
    if let Some(done) = patch.done {
        m.done_at = if done { Some(m.done_at.unwrap_or_else(now_ms)) } else { None };
    }
    conn.execute(
        "UPDATE milestones SET title = ?2, horizon = ?3, confidence = ?4, target_date = ?5, notes = ?6, position = ?7, \
         done_at = ?8, updated_at = ?9 WHERE id = ?1",
        params![m.id, m.title, m.horizon, m.confidence, m.target_date, m.notes, m.position, m.done_at, now_ms()],
    )
    .map_err(err)?;
    get_milestone(conn, id)?.ok_or_else(|| "el hito no existe".into())
}

impl Db {
    /// Los hitos del proyecto (abiertos y cerrados) por horizonte y orden, con su avance.
    pub fn milestones_list(&self, project_id: &str) -> R<Vec<Milestone>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(&format!("{MILESTONE_SELECT} WHERE m.project_id = ?1 {MILESTONE_ORDER}")).map_err(err)?;
        let rows = stmt.query_map([project_id], milestone_row).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    #[cfg(test)]
    pub fn milestone_get(&self, id: &str) -> R<Option<Milestone>> {
        get_milestone(&self.lock(), id)
    }

    pub fn milestone_create(&self, input: &NewMilestone) -> R<Milestone> {
        create_milestone(&self.lock(), input)
    }

    pub fn milestone_update(&self, id: &str, patch: &MilestonePatch) -> R<Milestone> {
        update_milestone(&self.lock(), id, patch)
    }

    /// Borra el hito; sus tareas se quedan, sin hito. Devuelve las que lo tenían.
    pub fn milestone_delete(&self, id: &str) -> R<Vec<String>> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let ids = {
            let mut stmt = tx.prepare("SELECT id FROM tasks WHERE milestone_id = ?1").map_err(err)?;
            let rows = stmt.query_map([id], |r| r.get::<_, String>(0)).map_err(err)?;
            rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)?
        };
        tx.execute("UPDATE tasks SET milestone_id = NULL, updated_at = ?2 WHERE milestone_id = ?1", params![id, now_ms()])
            .map_err(err)?;
        if tx.execute("DELETE FROM milestones WHERE id = ?1", [id]).map_err(err)? == 0 {
            return Err("el hito no existe".into());
        }
        tx.commit().map_err(err)?;
        Ok(ids)
    }

    /// La ruta en Markdown: hitos abiertos por horizonte con sus tareas, los cerrados y las tareas
    /// abiertas sin hito. `today`: fecha local `AAAA-MM-DD`.
    pub fn roadmap_markdown(&self, project_id: &str, today: &str) -> R<String> {
        let project = self.project_get(project_id)?.ok_or("el proyecto no existe")?;
        let milestones = self.milestones_list(project_id)?;
        let tasks = self.tasks_list(&TaskFilter { project_id: Some(project_id.into()), ..Default::default() })?;
        let mut out = format!("# Ruta · {}\n\n", project.name);
        if !project.goal.trim().is_empty() {
            out.push_str(&format!("{}\n\n", project.goal.trim()));
        }
        out.push_str(&format!("_Exportada por Pilas el {}._\n", fmt_day(today)));
        for (h, label) in [("now", "Ahora"), ("next", "Siguiente"), ("later", "Después")] {
            out.push_str(&format!("\n## {label}\n"));
            let open: Vec<&Milestone> = milestones.iter().filter(|m| m.horizon == h && m.done_at.is_none()).collect();
            if open.is_empty() {
                out.push_str("\n_(sin hitos)_\n");
            }
            for m in open {
                write_milestone(&mut out, m, &tasks);
            }
        }
        let closed: Vec<&Milestone> = milestones.iter().filter(|m| m.done_at.is_some()).collect();
        if !closed.is_empty() {
            out.push_str("\n## Hechos\n");
            for m in closed {
                write_milestone(&mut out, m, &tasks);
            }
        }
        let loose: Vec<&Task> =
            tasks.iter().filter(|t| t.milestone_id.is_none() && t.status != TaskStatus::Done && t.kind == "work").collect();
        if !loose.is_empty() {
            out.push_str("\n## Sin hito\n\n");
            for t in loose {
                out.push_str(&task_line(t));
            }
        }
        Ok(out)
    }
}

fn write_milestone(out: &mut String, m: &Milestone, tasks: &[Task]) {
    let pct = if m.total > 0 { format!(" ({} %)", m.done * 100 / m.total) } else { String::new() };
    out.push_str(&format!("\n### {} · {}/{}{pct}\n", m.title, m.done, m.total));
    let mut meta = Vec::new();
    if let Some(c) = &m.confidence {
        meta.push(format!("confianza {c}"));
    }
    if let Some(d) = &m.target_date {
        meta.push(format!("para el {}", fmt_day(d)));
    }
    if !meta.is_empty() {
        out.push_str(&format!("\n_{}_\n", capitalize(&meta.join(" · "))));
    }
    if !m.notes.trim().is_empty() {
        out.push_str(&format!("\n{}\n", m.notes.trim()));
    }
    let mine: Vec<&Task> = tasks.iter().filter(|t| t.milestone_id.as_deref() == Some(m.id.as_str())).collect();
    if !mine.is_empty() {
        out.push('\n');
        for t in mine {
            out.push_str(&task_line(t));
        }
    }
}

fn task_line(t: &Task) -> String {
    let state = match t.status {
        TaskStatus::Doing => " _(en curso)_",
        TaskStatus::Review => " _(en revisión)_",
        TaskStatus::Next => " _(siguiente)_",
        _ => "",
    };
    let mark = if t.status == TaskStatus::Done { "x" } else { " " };
    let when = if t.done_when.trim().is_empty() || t.status == TaskStatus::Done {
        String::new()
    } else {
        format!(" — hecho cuando: {}", t.done_when.trim())
    };
    format!("- [{mark}] {}{state}{when}\n", t.title)
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

/// `AAAA-MM-DD` → «9 dic 2026».
pub fn fmt_day(day: &str) -> String {
    const MONTHS: [&str; 12] = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
    let parts: Vec<&str> = day.split('-').collect();
    match (parts.first(), parts.get(1).and_then(|m| m.parse::<usize>().ok()), parts.get(2).and_then(|d| d.parse::<u32>().ok())) {
        (Some(y), Some(m), Some(d)) if (1..=12).contains(&m) => format!("{d} {} {y}", MONTHS[m - 1]),
        _ => day.to_string(),
    }
}

// ─────────────────────────── Comandos ───────────────────────────

type DbState<'a> = State<'a, Arc<Db>>;

#[tauri::command]
pub async fn milestones_list(db: DbState<'_>, project_id: String) -> Result<Vec<Milestone>, String> {
    db.milestones_list(&project_id)
}

#[tauri::command]
pub async fn milestone_create(db: DbState<'_>, input: NewMilestone) -> Result<Milestone, String> {
    db.milestone_create(&input)
}

#[tauri::command]
pub async fn milestone_update(db: DbState<'_>, id: String, patch: MilestonePatch) -> Result<Milestone, String> {
    db.milestone_update(&id, &patch)
}

/// Devuelve las tareas que quedaron sin hito.
#[tauri::command]
pub async fn milestone_delete(db: DbState<'_>, id: String) -> Result<Vec<String>, String> {
    db.milestone_delete(&id)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoadmapExport {
    pub markdown: String,
    /// Con `save`: dónde quedó `RUTA.md` (en la carpeta del proyecto).
    pub path: Option<String>,
}

#[tauri::command]
pub async fn roadmap_export(db: DbState<'_>, project_id: String, save: Option<bool>) -> Result<RoadmapExport, String> {
    let today = chrono::Local::now().format("%Y-%m-%d").to_string();
    let markdown = db.roadmap_markdown(&project_id, &today)?;
    let path = if save.unwrap_or(false) {
        let project = db.project_get(&project_id)?.ok_or("el proyecto no existe")?;
        let file = Path::new(&project.folder).join("RUTA.md");
        std::fs::write(&file, &markdown).map_err(|e| format!("no pude guardar {}: {e}", file.display()))?;
        Some(file.to_string_lossy().into_owned())
    } else {
        None
    };
    Ok(RoadmapExport { markdown, path })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{NewTask, Paths, TaskPatch};

    fn db() -> Db {
        let dir = std::env::temp_dir().join(format!("pilas-test-{}", new_id("d")));
        Db::open_in_memory(Paths { projects_dir: dir, backups_dir: None }).unwrap()
    }

    fn milestone(db: &Db, project: &str, title: &str, horizon: &str) -> Milestone {
        db.milestone_create(&NewMilestone {
            project_id: project.into(),
            title: title.into(),
            horizon: Some(horizon.into()),
            ..Default::default()
        })
        .unwrap()
    }

    fn task(db: &Db, project: &str, title: &str, milestone: Option<&str>) -> Task {
        db.task_create(&NewTask {
            project_id: Some(project.into()),
            title: title.into(),
            milestone_id: milestone.map(String::from),
            ..Default::default()
        })
        .unwrap()
    }

    #[test]
    fn hitos_y_avance() {
        let db = db();
        let p = db.project_create("Pilas", "Asistente propio", None).unwrap();
        let guard = milestone(&db, &p.id, "Guardián v2", "now");
        let skills = milestone(&db, &p.id, "Skills propios", "now");
        let pack = milestone(&db, &p.id, "Empaquetado", "next");
        assert_eq!((guard.position, skills.position, pack.position), (1.0, 2.0, 1.0));
        assert_eq!((guard.total, guard.done), (0, 0));

        let a = task(&db, &p.id, "Tests", Some(&guard.id));
        let b = task(&db, &p.id, "Política", Some(&guard.id));
        let c = task(&db, &p.id, "Viejo", Some(&guard.id));
        db.task_move(&a.id, TaskStatus::Done, None).unwrap();
        db.task_move(&c.id, TaskStatus::Archived, None).unwrap();
        // Una corrida de rutina no cuenta aunque tuviera hito.
        let r = db
            .task_create(&NewTask { project_id: Some(p.id.clone()), title: "corrida".into(), source: Some("routine".into()), milestone_id: Some(guard.id.clone()), ..Default::default() })
            .unwrap();
        db.task_move(&r.id, TaskStatus::Done, None).unwrap();
        let g = db.milestone_get(&guard.id).unwrap().unwrap();
        assert_eq!((g.done, g.total), (1, 2), "archivadas y rutinas fuera");

        // El avance cambia al cerrar tareas (en la ruta: primero lo pendiente, luego lo hecho).
        db.task_move(&b.id, TaskStatus::Done, None).unwrap();
        assert_eq!(db.milestone_get(&guard.id).unwrap().unwrap().done, 2);

        // Cambiar de horizonte sin posición = al final de la otra columna; con posición, ahí.
        let moved = db.milestone_update(&skills.id, &MilestonePatch { horizon: Some("next".into()), ..Default::default() }).unwrap();
        assert_eq!((moved.horizon.as_str(), moved.position), ("next", 2.0));
        let first = db
            .milestone_update(&skills.id, &MilestonePatch { position: Some(0.5), ..Default::default() })
            .unwrap();
        let order: Vec<String> = db.milestones_list(&p.id).unwrap().into_iter().map(|m| m.title).collect();
        assert_eq!(order, vec!["Guardián v2", "Skills propios", "Empaquetado"]);
        assert_eq!(first.position, 0.5);

        // Cerrar y reabrir; fecha y confianza se validan y se quitan con "".
        let closed = db.milestone_update(&guard.id, &MilestonePatch { done: Some(true), ..Default::default() }).unwrap();
        assert!(closed.done_at.is_some());
        let again = db.milestone_update(&guard.id, &MilestonePatch { done: Some(true), ..Default::default() }).unwrap();
        assert_eq!(again.done_at, closed.done_at, "cerrar dos veces no cambia la fecha");
        assert!(db.milestone_update(&guard.id, &MilestonePatch { done: Some(false), ..Default::default() }).unwrap().done_at.is_none());
        let dated = db
            .milestone_update(&pack.id, &MilestonePatch { target_date: Some("2026-12-20".into()), confidence: Some("media".into()), ..Default::default() })
            .unwrap();
        assert_eq!((dated.target_date.as_deref(), dated.confidence.as_deref()), (Some("2026-12-20"), Some("media")));
        let cleared = db
            .milestone_update(&pack.id, &MilestonePatch { target_date: Some(String::new()), confidence: Some(String::new()), ..Default::default() })
            .unwrap();
        assert_eq!((cleared.target_date, cleared.confidence), (None, None));
        assert!(db.milestone_update(&pack.id, &MilestonePatch { target_date: Some("20/12/2026".into()), ..Default::default() }).is_err());
        assert!(db.milestone_update(&pack.id, &MilestonePatch { confidence: Some("total".into()), ..Default::default() }).is_err());
        assert!(db.milestone_update(&pack.id, &MilestonePatch { horizon: Some("ayer".into()), ..Default::default() }).is_err());
        assert!(db.milestone_update(&pack.id, &MilestonePatch { title: Some("  ".into()), ..Default::default() }).is_err());
        assert!(db.milestone_create(&NewMilestone { project_id: "no-existe".into(), title: "x".into(), ..Default::default() }).is_err());
    }

    #[test]
    fn hitos_de_su_proyecto() {
        let db = db();
        let p = db.project_create("Pilas", "", None).unwrap();
        let q = db.project_create("Viaje", "", None).unwrap();
        let m = milestone(&db, &p.id, "Guardián v2", "now");
        let other = milestone(&db, &q.id, "Vuelos", "now");

        // Crear o asignar con un hito de otro proyecto: no.
        assert!(db.task_create(&NewTask { project_id: Some(p.id.clone()), title: "x".into(), milestone_id: Some(other.id.clone()), ..Default::default() }).is_err());
        let t = task(&db, &p.id, "Tests", None);
        assert!(db.task_update(&t.id, &TaskPatch { milestone_id: Some(other.id.clone()), ..Default::default() }).is_err());
        let t = db.task_update(&t.id, &TaskPatch { milestone_id: Some(m.id.clone()), ..Default::default() }).unwrap();
        assert_eq!(t.milestone_id.as_deref(), Some(m.id.as_str()));
        let t = db.task_update(&t.id, &TaskPatch { milestone_id: Some(String::new()), ..Default::default() }).unwrap();
        assert_eq!(t.milestone_id, None);

        // Moverla de proyecto le quita el hito (salvo que el cambio traiga uno del proyecto nuevo).
        let t = db.task_update(&t.id, &TaskPatch { milestone_id: Some(m.id.clone()), ..Default::default() }).unwrap();
        let t = db.task_update(&t.id, &TaskPatch { project_id: Some(q.id.clone()), ..Default::default() }).unwrap();
        assert_eq!(t.milestone_id, None);
        let t = db
            .task_update(&t.id, &TaskPatch { project_id: Some(p.id.clone()), milestone_id: Some(m.id.clone()), ..Default::default() })
            .unwrap();
        assert_eq!(t.milestone_id.as_deref(), Some(m.id.as_str()));

        // Borrar el hito deja sus tareas sin hito.
        let u = task(&db, &p.id, "Política", Some(&m.id));
        let mut freed = db.milestone_delete(&m.id).unwrap();
        freed.sort();
        let mut expected = vec![t.id.clone(), u.id.clone()];
        expected.sort();
        assert_eq!(freed, expected);
        assert_eq!(db.task_get(&u.id).unwrap().unwrap().milestone_id, None);
        assert!(db.milestone_get(&m.id).unwrap().is_none());
        assert!(db.milestone_delete(&m.id).is_err());
        assert_eq!(db.task_get(&u.id).unwrap().unwrap().kind, "work");
        assert!(db.task_create(&NewTask { title: "x".into(), kind: Some("otra".into()), ..Default::default() }).is_err());
    }

    #[test]
    fn ruta_en_markdown() {
        let db = db();
        let p = db.project_create("Pilas", "Un asistente propio.", None).unwrap();
        let g = milestone(&db, &p.id, "Guardián v2", "now");
        db.milestone_update(&g.id, &MilestonePatch { confidence: Some("alta".into()), target_date: Some("2026-12-20".into()), ..Default::default() }).unwrap();
        let s = milestone(&db, &p.id, "Skills propios", "later");
        db.milestone_update(&s.id, &MilestonePatch { done: Some(true), ..Default::default() }).unwrap();
        let a = task(&db, &p.id, "Tests del guardián", Some(&g.id));
        db.task_move(&a.id, TaskStatus::Done, None).unwrap();
        let b = task(&db, &p.id, "Política de mirar", Some(&g.id));
        db.task_update(&b.id, &TaskPatch { done_when: Some("203 casos pasan".into()), ..Default::default() }).unwrap();
        db.task_move(&b.id, TaskStatus::Next, None).unwrap();
        task(&db, &p.id, "Suelta", None);
        db.task_create(&NewTask { project_id: Some(p.id.clone()), title: "Planear la ruta".into(), kind: Some("planning".into()), ..Default::default() }).unwrap();

        let md = db.roadmap_markdown(&p.id, "2026-12-09").unwrap();
        assert!(md.starts_with("# Ruta · Pilas\n\nUn asistente propio.\n\n_Exportada por Pilas el 9 dic 2026._\n"), "{md}");
        assert!(md.contains("## Ahora\n\n### Guardián v2 · 1/2 (50 %)\n\n_Confianza alta · para el 20 dic 2026_\n\n- [ ] Política de mirar _(siguiente)_ — hecho cuando: 203 casos pasan\n- [x] Tests del guardián\n"), "{md}");
        assert!(md.contains("## Siguiente\n\n_(sin hitos)_\n"), "{md}");
        assert!(md.contains("## Hechos\n\n### Skills propios · 0/0\n"), "{md}");
        assert!(md.contains("## Sin hito\n\n- [ ] Suelta\n"), "{md}");
        assert!(!md.contains("Planear la ruta"), "la conversación de planeación no es parte de la ruta");
        assert_eq!(fmt_day("2027-01-05"), "5 ene 2027");
        assert_eq!(fmt_day("raro"), "raro");
    }
}
