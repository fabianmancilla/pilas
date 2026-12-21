//! Ruta y avance (F4): los hitos de cada proyecto en tres horizontes —Ahora (este mes), Siguiente y
//! Después— y su avance (tareas hechas / tareas del hito, sin las archivadas ni las corridas de
//! rutinas). Una tarea se asigna a un hito con `task_update {milestoneId}` (db.rs); el hito es siempre
//! del mismo proyecto. La ruta también sale en Markdown (Copiar / Guardar `RUTA.md`).
//!
//! «Planifica conmigo» (F4.3): una conversación de planeación (`tasks.kind = planning`) cuyo proceso
//! tiene la herramienta `plan_propose` (`PILAS_PROPOSE=1`; las demás conversaciones no la ven). Lo que
//! propone llega en `tool_execution_end` (runs.rs) y se guarda en `proposals` hasta que lo aplicas
//! (todo o lo que marques) o lo descartas. Su primer mensaje lleva la ruta de hoy con sus ids, y si la
//! ruta cambia (aplicaste, moviste algo) el siguiente mensaje lleva la nueva (`Pool::with_route_update`).
//!
//! Revisión semanal (F4.4): una rutina global (`routines.kind = review`, viernes 17:00) cuyo mensaje
//! lleva la semana de cada proyecto (tareas cerradas, resúmenes de las conversaciones, lo que no se
//! mueve) con su ruta e ids; propone con `plan_propose` (uno por proyecto, con su id en `project`).

use std::{collections::HashMap, path::Path, sync::Arc};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use crate::{
    db::{
        apply_task_event, check_date, clean_line, err, get_project, get_task, has_active_run, insert_task, next_position, now_ms, Db,
        NewTask, Project, Task, TaskFilter, R, GENERAL,
    },
    ids::new_id,
    model::{TaskEvent, TaskStatus},
    pool::Pool,
    work::RunAndTask,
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

// ─────────────────── Propuestas (F4.3 «Planifica conmigo», F4.4 revisión semanal) ───────────────────

/// La herramienta de las conversaciones de planeación (engine/extensions/roadmap.ts).
pub const PROPOSE_TOOL: &str = "plan_propose";
const MAX_MILESTONES: usize = 15;
const MAX_TASKS: usize = 30;
const MAX_ARCHIVE: usize = 50;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProposedTask {
    /// Una tarea que ya existe (se le pone el hito o pasa a Siguiente); sin id, una nueva.
    pub id: Option<String>,
    pub title: String,
    pub done_when: Option<String>,
    /// A Siguiente (si no, al backlog).
    pub next: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProposedMilestone {
    /// Un hito que ya existe (cambia de horizonte, nombre o fecha); sin id, uno nuevo.
    pub id: Option<String>,
    pub title: String,
    pub horizon: String,
    pub target_date: Option<String>,
    pub tasks: Vec<ProposedTask>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProposedArchive {
    pub id: String,
    pub why: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProposalBody {
    pub summary: String,
    pub milestones: Vec<ProposedMilestone>,
    /// Tareas sin hito: nuevas, o que ya existen y pasan a Siguiente (no les cambia el hito).
    pub tasks: Vec<ProposedTask>,
    pub archive: Vec<ProposedArchive>,
    /// La revisión semanal ve varios proyectos: de cuál es esta propuesta.
    pub project: Option<String>,
}

fn clip_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max - 1).collect();
        out.push('…');
        out
    }
}

fn clean_id(id: &Option<String>) -> Option<String> {
    id.as_deref().map(str::trim).filter(|i| !i.is_empty()).map(String::from)
}

fn normalize_task(t: &mut ProposedTask) {
    t.id = clean_id(&t.id);
    t.title = clip_chars(&clean_line(&t.title), 200);
    t.done_when = t.done_when.as_deref().map(|d| clip_chars(d.trim(), 300)).filter(|d| !d.is_empty());
}

/// Lo que mandó el modelo, ya acotado (títulos de una línea, horizontes válidos, fechas que existen,
/// límites de cantidad). `None` si no propone nada.
pub fn normalize_proposal(raw: &Value) -> Option<ProposalBody> {
    let mut b: ProposalBody = serde_json::from_value(raw.clone()).ok()?;
    b.summary = clip_chars(b.summary.trim(), 600);
    b.project = clean_id(&b.project);
    b.milestones.truncate(MAX_MILESTONES);
    for m in &mut b.milestones {
        m.id = clean_id(&m.id);
        m.title = clip_chars(&clean_line(&m.title), MAX_TITLE);
        m.horizon = if HORIZONS.contains(&m.horizon.trim()) { m.horizon.trim().to_string() } else { "next".into() };
        m.target_date = m.target_date.as_deref().and_then(|d| check_date(Some(d)).ok().flatten());
        m.tasks.iter_mut().for_each(normalize_task);
        m.tasks.retain(|t| !t.title.is_empty());
        m.tasks.truncate(MAX_TASKS);
    }
    b.milestones.retain(|m| !m.title.is_empty());
    b.tasks.iter_mut().for_each(normalize_task);
    b.tasks.retain(|t| !t.title.is_empty());
    b.tasks.truncate(MAX_TASKS);
    for a in &mut b.archive {
        a.id = a.id.trim().to_string();
        a.why = a.why.as_deref().map(|w| clip_chars(&clean_line(w), 200)).filter(|w| !w.is_empty());
    }
    b.archive.retain(|a| !a.id.is_empty());
    b.archive.truncate(MAX_ARCHIVE);
    if b.milestones.is_empty() && b.tasks.is_empty() && b.archive.is_empty() {
        return None;
    }
    Some(b)
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefMilestone {
    pub title: String,
    pub horizon: String,
    pub done: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefTask {
    pub title: String,
    pub status: TaskStatus,
    pub milestone_id: Option<String>,
}

/// Cómo están hoy los hitos y tareas que la propuesta menciona por id (solo los de su proyecto).
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Refs {
    pub milestones: HashMap<String, RefMilestone>,
    pub tasks: HashMap<String, RefTask>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Proposal {
    pub id: String,
    pub project_id: String,
    /// La conversación donde se propuso (la de planeación o la corrida de la revisión semanal).
    pub task_id: String,
    pub run_id: String,
    pub body: ProposalBody,
    /// `open` | `applied` | `dismissed` | `replaced` (llegó una más nueva).
    pub state: String,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
    /// Al aplicarla: lo que hizo (`ApplyReport`).
    pub result: Option<Value>,
    pub refs: Refs,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ApplyReport {
    pub milestones_created: usize,
    pub milestones_updated: usize,
    pub tasks_created: usize,
    pub tasks_updated: usize,
    pub archived: Vec<String>,
    /// Lo que no se pudo (un id que ya no existe, una tarea trabajando…).
    pub skipped: Vec<String>,
    /// Lo que no aceptaste (lo no marcado; al descartarla, todo), en líneas para la próxima revisión
    /// semanal: así no lo vuelve a proponer.
    pub declined: Vec<String>,
}

fn horizon_es(h: &str) -> &'static str {
    match h {
        "now" => "Ahora",
        "later" => "Después",
        _ => "Siguiente",
    }
}

/// Lo no marcado de una propuesta (con `Some(&[])`, todo), como lo leerá el modelo: título e id.
fn declined_lines(p: &Proposal, keys: Option<&[String]>) -> Vec<String> {
    let task_line = |t: &ProposedTask, milestone: Option<&str>| match (t.id.as_deref(), milestone) {
        (Some(id), _) if t.next => format!("subir «{}» [{id}] a Siguiente", t.title),
        (Some(id), Some(m)) => format!("«{}» [{id}] al hito «{m}»", t.title),
        (Some(id), None) => format!("«{}» [{id}]", t.title),
        (None, Some(m)) => format!("tarea nueva «{}» en «{m}»", t.title),
        (None, None) => format!("tarea nueva «{}»", t.title),
    };
    let mut out = Vec::new();
    for (i, m) in p.body.milestones.iter().enumerate() {
        if !picked(keys, &format!("m{i}")) {
            out.push(match m.id.as_deref() {
                Some(id) => format!("hito «{}» [{id}] a {}", m.title, horizon_es(&m.horizon)),
                None => format!("hito nuevo «{}» en {}", m.title, horizon_es(&m.horizon)),
            });
        }
        for (j, t) in m.tasks.iter().enumerate() {
            if !picked(keys, &format!("m{i}.t{j}")) {
                out.push(task_line(t, Some(&m.title)));
            }
        }
    }
    for (j, t) in p.body.tasks.iter().enumerate() {
        if !picked(keys, &format!("t{j}")) {
            out.push(task_line(t, None));
        }
    }
    for (k, a) in p.body.archive.iter().enumerate() {
        if !picked(keys, &format!("a{k}")) {
            match p.refs.tasks.get(&a.id) {
                Some(t) => out.push(format!("archivar «{}» [{}]", t.title, a.id)),
                None => out.push(format!("archivar [{}]", a.id)),
            }
        }
    }
    out
}

const PROPOSAL_COLS: &str = "id, project_id, task_id, run_id, body, state, created_at, resolved_at, result";

fn proposal_row(r: &Row) -> rusqlite::Result<(Proposal, String)> {
    let body: String = r.get(4)?;
    let result: Option<String> = r.get(8)?;
    Ok((
        Proposal {
            id: r.get(0)?,
            project_id: r.get(1)?,
            task_id: r.get(2)?,
            run_id: r.get(3)?,
            body: ProposalBody::default(),
            state: r.get(5)?,
            created_at: r.get(6)?,
            resolved_at: r.get(7)?,
            result: result.and_then(|t| serde_json::from_str(&t).ok()),
            refs: Refs::default(),
        },
        body,
    ))
}

/// La propuesta con su cuerpo y lo que hoy son los ids que menciona.
fn complete(conn: &Connection, (mut p, body): (Proposal, String)) -> R<Proposal> {
    p.body = serde_json::from_str(&body).unwrap_or_default();
    let mut refs = Refs::default();
    let mut task_ids: Vec<&str> = Vec::new();
    for m in &p.body.milestones {
        if let Some(id) = m.id.as_deref() {
            if let Some(x) = get_milestone(conn, id)?.filter(|x| x.project_id == p.project_id) {
                refs.milestones.insert(id.to_string(), RefMilestone { title: x.title, horizon: x.horizon, done: x.done_at.is_some() });
            }
        }
        task_ids.extend(m.tasks.iter().filter_map(|t| t.id.as_deref()));
    }
    task_ids.extend(p.body.tasks.iter().filter_map(|t| t.id.as_deref()));
    task_ids.extend(p.body.archive.iter().map(|a| a.id.as_str()));
    for id in task_ids {
        if let Some(t) = get_task(conn, id)?.filter(|t| t.project_id == p.project_id && t.source != "routine") {
            refs.tasks.insert(id.to_string(), RefTask { title: t.title, status: t.status, milestone_id: t.milestone_id });
        }
    }
    p.refs = refs;
    Ok(p)
}

fn get_proposal(conn: &Connection, id: &str) -> R<Option<Proposal>> {
    let row = conn
        .query_row(&format!("SELECT {PROPOSAL_COLS} FROM proposals WHERE id = ?1"), [id], proposal_row)
        .optional()
        .map_err(err)?;
    row.map(|r| complete(conn, r)).transpose()
}

/// Una tarea de la propuesta: la nueva se crea (origen `plan`); la que existe recibe el hito y, si
/// se pide, pasa de Backlog a Siguiente (su título y notas son tuyos: no se tocan).
fn apply_task(conn: &Connection, project_id: &str, t: &ProposedTask, milestone: Option<&str>, report: &mut ApplyReport) -> R<()> {
    let Some(id) = t.id.as_deref() else {
        let status = if t.next { TaskStatus::Next } else { TaskStatus::Backlog };
        let now = now_ms();
        let task = Task {
            id: new_id("t"),
            project_id: project_id.to_string(),
            title: t.title.clone(),
            notes: String::new(),
            done_when: t.done_when.clone().unwrap_or_default(),
            status,
            position: next_position(conn, project_id, status)?,
            due_date: None,
            today: false,
            source: "plan".into(),
            milestone_id: milestone.map(String::from),
            created_at: now,
            updated_at: now,
            done_at: None,
            kind: "work".into(),
            memory_off: false,
        };
        insert_task(conn, &task)?;
        report.tasks_created += 1;
        return Ok(());
    };
    let Some(x) = get_task(conn, id)?.filter(|x| x.project_id == project_id && x.source != "routine") else {
        report.skipped.push(format!("no encontré la tarea «{}»", t.title));
        return Ok(());
    };
    let mut changed = false;
    if let Some(m) = milestone.filter(|m| x.milestone_id.as_deref() != Some(*m)) {
        conn.execute("UPDATE tasks SET milestone_id = ?2, updated_at = ?3 WHERE id = ?1", params![id, m, now_ms()]).map_err(err)?;
        changed = true;
    }
    if t.next && x.status == TaskStatus::Backlog {
        apply_task_event(conn, id, TaskEvent::MoveTo(TaskStatus::Next), None)?;
        changed = true;
    }
    if changed {
        report.tasks_updated += 1;
    }
    Ok(())
}

/// ¿Esta parte está marcada? Sin lista, todo.
fn picked(keys: Option<&[String]>, key: &str) -> bool {
    keys.is_none_or(|ks| ks.iter().any(|k| k == key))
}

impl Db {
    /// Guarda lo que propuso una ejecución con `plan_propose` (`call_id`: el llamado; repetido = la
    /// misma). Reemplaza la propuesta abierta de esa conversación para ese proyecto (y, en la revisión
    /// semanal, la de la semana anterior). `None` si no propone nada o el proyecto no sirve.
    pub fn proposal_add(&self, run_id: &str, call_id: &str, raw: &Value) -> R<Option<Proposal>> {
        let Some(body) = normalize_proposal(raw) else { return Ok(None) };
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        if let Some(p) = tx
            .query_row(
                &format!("SELECT {PROPOSAL_COLS} FROM proposals WHERE run_id = ?1 AND call_id = ?2"),
                params![run_id, call_id],
                proposal_row,
            )
            .optional()
            .map_err(err)?
        {
            return complete(&tx, p).map(Some);
        }
        let task_id: String = tx.query_row("SELECT task_id FROM runs WHERE id = ?1", [run_id], |r| r.get(0)).map_err(err)?;
        let task = get_task(&tx, &task_id)?.ok_or("la tarea no existe")?;
        let routine = task.source == "routine";
        // De qué proyecto: el de la conversación; la revisión semanal dice cuál.
        let project_id = match (routine, body.project.as_deref()) {
            (true, Some(p)) => p.to_string(),
            _ => task.project_id.clone(),
        };
        let Some(project) = get_project(&tx, &project_id)?.filter(|p| p.archived_at.is_none() && p.id != GENERAL) else {
            return Ok(None);
        };
        let now = now_ms();
        tx.execute(
            "UPDATE proposals SET state = 'replaced', resolved_at = ?3 WHERE project_id = ?2 AND state = 'open' \
             AND (task_id = ?1 OR (?4 AND task_id IN (SELECT id FROM tasks WHERE source = 'routine')))",
            params![task.id, project.id, now, routine],
        )
        .map_err(err)?;
        let id = new_id("pp");
        let body_json = serde_json::to_string(&body).map_err(err)?;
        tx.execute(
            "INSERT INTO proposals (id, project_id, task_id, run_id, call_id, body, state, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'open', ?7)",
            params![id, project.id, task.id, run_id, call_id, body_json, now],
        )
        .map_err(err)?;
        let p = get_proposal(&tx, &id)?;
        tx.commit().map_err(err)?;
        Ok(p)
    }

    #[cfg(test)]
    pub fn proposal_get(&self, id: &str) -> R<Option<Proposal>> {
        get_proposal(&self.lock(), id)
    }

    /// Las de un proyecto o de una conversación (las más nuevas primero). `open_only`: sin aplicar ni descartar.
    pub fn proposals_list(&self, project_id: Option<&str>, task_id: Option<&str>, open_only: bool) -> R<Vec<Proposal>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {PROPOSAL_COLS} FROM proposals WHERE (?1 IS NULL OR project_id = ?1) AND (?2 IS NULL OR task_id = ?2) \
                 AND (?3 = 0 OR state = 'open') ORDER BY created_at DESC LIMIT 20"
            ))
            .map_err(err)?;
        let rows = stmt.query_map(params![project_id, task_id, open_only], proposal_row).map_err(err)?;
        let rows = rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)?;
        rows.into_iter().map(|r| complete(&conn, r)).collect()
    }

    pub fn proposal_dismiss(&self, id: &str) -> R<Proposal> {
        let conn = self.lock();
        let open = get_proposal(&conn, id)?.filter(|p| p.state == "open");
        let result = open
            .map(|p| serde_json::to_string(&ApplyReport { declined: declined_lines(&p, Some(&[])), ..Default::default() }))
            .transpose()
            .map_err(err)?;
        let n = conn
            .execute(
                "UPDATE proposals SET state = 'dismissed', resolved_at = ?2, result = ?3 WHERE id = ?1 AND state = 'open'",
                params![id, now_ms(), result],
            )
            .map_err(err)?;
        let p = get_proposal(&conn, id)?.ok_or("la propuesta no existe")?;
        if n == 0 && p.state != "dismissed" {
            return Err("esa propuesta ya se aplicó o la reemplazó otra".into());
        }
        Ok(p)
    }

    /// Aplica la propuesta (o solo lo marcado: `m0` hito, `m0.t1` su tarea, `t2` tarea sin hito,
    /// `a0` archivar) en una transacción. Las tareas que se archivan salen en el reporte: sus
    /// ejecuciones terminadas se cierran después (`Pool::close_finished_of_task`).
    pub fn proposal_apply(&self, id: &str, keys: Option<&[String]>) -> R<(Proposal, ApplyReport)> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let p = get_proposal(&tx, id)?.ok_or("la propuesta no existe")?;
        if p.state != "open" {
            return Err(match p.state.as_str() {
                "applied" => "esa propuesta ya se aplicó".into(),
                "replaced" => "llegó una propuesta más nueva: aplica esa".into(),
                _ => "esa propuesta se descartó".into(),
            });
        }
        let project = get_project(&tx, &p.project_id)?.ok_or("el proyecto no existe")?;
        if project.archived_at.is_some() {
            return Err(format!("el proyecto «{}» está archivado", project.name));
        }
        let mut report = ApplyReport::default();
        for (i, m) in p.body.milestones.iter().enumerate() {
            let existing = m.id.as_deref().and_then(|id| p.refs.milestones.get(id).map(|_| id.to_string()));
            let target = if picked(keys, &format!("m{i}")) {
                match (&m.id, existing) {
                    (_, Some(id)) => {
                        let x = get_milestone(&tx, &id)?.ok_or("el hito no existe")?;
                        let patch = MilestonePatch {
                            title: (m.title != x.title).then(|| m.title.clone()),
                            horizon: (m.horizon != x.horizon).then(|| m.horizon.clone()),
                            target_date: m.target_date.clone().filter(|d| Some(d) != x.target_date.as_ref()),
                            ..Default::default()
                        };
                        if patch.title.is_some() || patch.horizon.is_some() || patch.target_date.is_some() {
                            update_milestone(&tx, &id, &patch)?;
                            report.milestones_updated += 1;
                        }
                        Some(id)
                    }
                    (Some(_), None) => {
                        report.skipped.push(format!("no encontré el hito «{}»", m.title));
                        None
                    }
                    (None, None) => {
                        let created = create_milestone(
                            &tx,
                            &NewMilestone {
                                project_id: project.id.clone(),
                                title: m.title.clone(),
                                horizon: Some(m.horizon.clone()),
                                target_date: m.target_date.clone(),
                                ..Default::default()
                            },
                        )?;
                        report.milestones_created += 1;
                        Some(created.id)
                    }
                }
            } else {
                existing
            };
            for (j, t) in m.tasks.iter().enumerate() {
                if picked(keys, &format!("m{i}.t{j}")) {
                    apply_task(&tx, &project.id, t, target.as_deref(), &mut report)?;
                }
            }
        }
        for (j, t) in p.body.tasks.iter().enumerate() {
            if picked(keys, &format!("t{j}")) {
                apply_task(&tx, &project.id, t, None, &mut report)?;
            }
        }
        for (k, a) in p.body.archive.iter().enumerate() {
            if !picked(keys, &format!("a{k}")) {
                continue;
            }
            match get_task(&tx, &a.id)?.filter(|t| t.project_id == project.id && t.source != "routine") {
                Some(t) if t.status == TaskStatus::Archived => {}
                Some(t) if has_active_run(&tx, &t.id)? => report.skipped.push(format!("«{}» está trabajando: no la archivé", t.title)),
                Some(t) => {
                    apply_task_event(&tx, &t.id, TaskEvent::MoveTo(TaskStatus::Archived), None)?;
                    report.archived.push(t.id);
                }
                None => report.skipped.push(format!("no encontré la tarea {}", a.id)),
            }
        }
        report.declined = declined_lines(&p, keys);
        let result = serde_json::to_string(&report).map_err(err)?;
        tx.execute("UPDATE proposals SET state = 'applied', resolved_at = ?2, result = ?3 WHERE id = ?1", params![id, now_ms(), result])
            .map_err(err)?;
        let p = get_proposal(&tx, id)?.ok_or("la propuesta no existe")?;
        tx.commit().map_err(err)?;
        Ok((p, report))
    }
}

// ─────────────────── La conversación de planeación ───────────────────

fn status_es(s: TaskStatus) -> &'static str {
    match s {
        TaskStatus::Backlog => "backlog",
        TaskStatus::Next => "siguiente",
        TaskStatus::Doing => "en curso",
        TaskStatus::Review => "en revisión",
        TaskStatus::Done => "hecha",
        TaskStatus::Archived => "archivada",
    }
}

/// La ruta de hoy en texto para el modelo, con los ids de Pilas (para mover o reutilizar lo que ya
/// existe). Las hechas solo dentro de sus hitos; las pendientes sin hito, hasta 40.
pub fn route_digest(db: &Db, project_id: &str) -> R<String> {
    let milestones = db.milestones_list(project_id)?;
    let tasks: Vec<Task> =
        db.tasks_list(&TaskFilter { project_id: Some(project_id.into()), ..Default::default() })?.into_iter().filter(|t| t.kind == "work").collect();
    let mut out = String::new();
    for (h, label) in [("now", "Ahora (este mes)"), ("next", "Siguiente"), ("later", "Después")] {
        let open: Vec<&Milestone> = milestones.iter().filter(|m| m.horizon == h && m.done_at.is_none()).collect();
        if open.is_empty() {
            out.push_str(&format!("{label}: (nada)\n"));
            continue;
        }
        out.push_str(&format!("{label}:\n"));
        for m in open {
            let date = m.target_date.as_deref().map(|d| format!(" · para el {d}")).unwrap_or_default();
            out.push_str(&format!("- [{}] {} · {}/{}{date}\n", m.id, m.title, m.done, m.total));
            let mine: Vec<&Task> = tasks.iter().filter(|t| t.milestone_id.as_deref() == Some(m.id.as_str())).collect();
            for t in mine.iter().take(15) {
                out.push_str(&format!("  - [{}] {} ({})\n", t.id, t.title, status_es(t.status)));
            }
            if mine.len() > 15 {
                out.push_str(&format!("  - …y {} más\n", mine.len() - 15));
            }
        }
    }
    let loose: Vec<&Task> = tasks.iter().filter(|t| t.milestone_id.is_none() && t.status != TaskStatus::Done).collect();
    if loose.is_empty() {
        out.push_str("Sin hito: (nada pendiente)\n");
    } else {
        out.push_str("Sin hito (pendientes):\n");
        for t in loose.iter().take(40) {
            out.push_str(&format!("- [{}] {} ({})\n", t.id, t.title, status_es(t.status)));
        }
        if loose.len() > 40 {
            out.push_str(&format!("- …y {} más\n", loose.len() - 40));
        }
    }
    let closed: Vec<&str> = milestones.iter().filter(|m| m.done_at.is_some()).map(|m| m.title.as_str()).collect();
    if !closed.is_empty() {
        out.push_str(&format!("Hitos cerrados: {}\n", closed.join(", ")));
    }
    Ok(out.trim_end().to_string())
}

/// Primer mensaje de «Planifica conmigo»: el proyecto, la ruta de hoy y lo que quieres lograr.
pub fn planning_message(project: &Project, digest: &str, user: Option<&str>) -> String {
    let goal = match project.goal.trim() {
        "" => String::new(),
        g => format!(" (objetivo: {g})"),
    };
    let ask = match user.map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) => format!("Lo que quiero lograr:\n{u}"),
        None => "Aún no te dije qué quiero lograr: pregúntame.".into(),
    };
    format!(
        "Planifiquemos juntos la ruta del proyecto «{}»{goal}.\n\n\
         Así está hoy (entre corchetes, los ids de Pilas):\n{digest}\n\n\
         {ask}\n\n\
         Cómo trabajamos:\n\
         - Conversa conmigo en español. Si falta algo que cambie la ruta, pregunta (pocas preguntas a la vez).\n\
         - Cada vez que propongas hitos o tareas (también un borrador), mándalos con plan_propose y no los escribas en \
         el chat: Pilas me los muestra para aplicarlos con un clic, todos o una parte, y si quiero cambios te los pido. \
         En el chat, solo tus preguntas o un resumen corto.\n\
         - Hitos en Ahora (now: este mes), Siguiente (next) o Después (later), cada uno con sus tareas (título corto y \
         «hecho cuando» si ayuda). Lo que ya existe va con su id. Fechas solo si yo las doy. No cambies archivos.",
        project.name
    )
}

/// El primer mensaje de una conversación: el de planeación (con la ruta de hoy, que queda como «vista»)
/// o el de siempre.
pub fn first_message(db: &Db, pool: &Pool, project: &Project, task: &Task, user: Option<&str>) -> R<String> {
    if task.kind != "planning" {
        return Ok(crate::work::compose_first_message(project, task, user));
    }
    let digest = route_digest(db, &project.id)?;
    pool.plan_seen(&task.id, &digest);
    let user = user.filter(|u| !u.trim().is_empty()).or(Some(task.notes.as_str()));
    Ok(planning_message(project, &digest, user))
}

// ─────────────────────────── Revisión semanal (F4.4) ───────────────────────────

const DAY_MS: i64 = 24 * 3600 * 1000;
/// Lo que cubre la revisión: los últimos 7 días.
const WEEK_MS: i64 = 7 * DAY_MS;
/// Pendiente sin moverse así de tiempo: candidata a archivar (o a subir).
const STALE_MS: i64 = 14 * DAY_MS;
/// Proyectos por revisión (los de más movimiento primero).
const REVIEW_PROJECTS: usize = 8;

/// La semana de un proyecto.
struct Week {
    project: Project,
    closed: Vec<String>,
    episodes: Vec<String>,
    stale: Vec<String>,
    /// Lo que no aceptaste en revisiones de las últimas 5 semanas (sin repetir).
    declined: Vec<String>,
    has_route: bool,
}

/// Cuánto se recuerda lo que no aceptaste de una revisión semanal.
const DECLINED_MS: i64 = 35 * DAY_MS;

/// Lo que no aceptaste de las revisiones semanales resueltas desde `since` (las de planeación no
/// cuentan: ahí lo no marcado suele ser «después», no «no»).
fn declined_since(db: &Db, project_id: &str, since: i64) -> R<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for p in db.proposals_list(Some(project_id), None, false)? {
        if !matches!(p.state.as_str(), "applied" | "dismissed") || p.resolved_at.is_none_or(|at| at < since) {
            continue;
        }
        if !db.task_get(&p.task_id)?.is_some_and(|t| t.kind == "review") {
            continue;
        }
        let lines = p.result.as_ref().and_then(|r| r.get("declined")).and_then(Value::as_array).cloned().unwrap_or_default();
        for l in lines.iter().filter_map(Value::as_str) {
            if !out.iter().any(|x| x == l) {
                out.push(l.to_string());
            }
        }
    }
    out.truncate(12);
    Ok(out)
}

impl Week {
    fn activity(&self) -> usize {
        self.closed.len() + self.episodes.len()
    }
}

/// «mié 9 dic».
fn day_of(ms: i64) -> String {
    let s = crate::schedule::short_date_ms(ms);
    s.rsplit_once(' ').map(|(d, _)| d.to_string()).unwrap_or(s)
}

fn week_of(db: &Db, memory: Option<&Connection>, project: Project, since: i64, now: i64) -> R<Week> {
    let milestones = db.milestones_list(&project.id)?;
    let in_milestone = |id: &Option<String>| {
        id.as_deref().and_then(|id| milestones.iter().find(|m| m.id == id)).map(|m| format!(" ({})", m.title)).unwrap_or_default()
    };
    let tasks: Vec<Task> =
        db.tasks_list(&TaskFilter { project_id: Some(project.id.clone()), ..Default::default() })?.into_iter().filter(|t| t.kind == "work").collect();
    let closed = tasks
        .iter()
        .filter(|t| t.status == TaskStatus::Done && t.done_at.is_some_and(|d| d >= since))
        .take(20)
        .map(|t| format!("{}{}", t.title, in_milestone(&t.milestone_id)))
        .collect();
    let mut stale: Vec<&Task> =
        tasks.iter().filter(|t| matches!(t.status, TaskStatus::Backlog | TaskStatus::Next) && now - t.updated_at >= STALE_MS).collect();
    stale.sort_by_key(|t| t.updated_at);
    let stale = stale
        .iter()
        .take(10)
        .map(|t| format!("[{}] {}{} · {}, {} días sin moverse", t.id, t.title, in_milestone(&t.milestone_id), status_es(t.status), (now - t.updated_at) / DAY_MS))
        .collect();
    // Los episodios de la retrospectiva: qué se pidió, qué se logró, qué quedó (uno por conversación).
    let episodes = match memory {
        Some(conn) => {
            let key = crate::knowledge::project_key(Path::new(&project.folder)).to_string_lossy().into_owned();
            let sessions = crate::knowledge::session_map(db, Some(&project.id))?;
            crate::knowledge::history(conn, &key, &sessions, 30)?
                .into_iter()
                .filter(|e| e.at >= since)
                .take(6)
                .map(|e| {
                    let task = e.task_title.map(|t| format!(" · «{t}»")).unwrap_or_default();
                    format!("{}{task}: {}", day_of(e.at), clip_chars(&e.text.split_whitespace().collect::<Vec<_>>().join(" "), 320))
                })
                .collect()
        }
        None => vec![],
    };
    let declined = declined_since(db, &project.id, now - DECLINED_MS)?;
    Ok(Week { has_route: milestones.iter().any(|m| m.done_at.is_none()), project, closed, episodes, stale, declined })
}

fn push_list(out: &mut String, title: &str, items: &[String]) {
    if items.is_empty() {
        return;
    }
    out.push_str(&format!("{title}:\n"));
    for i in items {
        out.push_str(&format!("- {i}\n"));
    }
}

/// El mensaje de la revisión semanal: lo que escribiste + la semana de cada proyecto con ruta o con
/// movimiento (los de más movimiento primero) y su ruta con ids + cómo proponer. `agent`: dónde está
/// la memoria (sin ella no van los resúmenes de las conversaciones).
pub fn review_message(db: &Db, agent: Option<&Path>, r: &crate::db::Routine, why: crate::scheduler::Why, now: i64) -> R<String> {
    let since = now - WEEK_MS;
    let memory = agent.and_then(|a| crate::knowledge::open_memory(a).ok().flatten());
    let mut weeks = vec![];
    for p in db.projects_list(false)? {
        if p.id == GENERAL || p.archived_at.is_some() {
            continue;
        }
        let w = week_of(db, memory.as_ref(), p, since, now)?;
        if w.has_route || w.activity() > 0 {
            weeks.push(w);
        }
    }
    weeks.sort_by(|a, b| b.activity().cmp(&a.activity()).then(b.has_route.cmp(&a.has_route)));
    let left_out = weeks.len().saturating_sub(REVIEW_PROJECTS);
    weeks.truncate(REVIEW_PROJECTS);
    let mut out = format!("{}\n\n", r.prompt.trim());
    if weeks.is_empty() {
        out.push_str("Esta semana no hubo movimiento y ningún proyecto tiene ruta: no hay nada que proponer. Dilo en una línea.\n\n");
    } else {
        out.push_str(&format!("La semana (del {} al {}) en cada proyecto; entre corchetes, los ids de Pilas.\n", day_of(since), day_of(now)));
        for w in &weeks {
            let goal = match w.project.goal.trim() {
                "" => String::new(),
                g => format!(" — objetivo: {g}"),
            };
            out.push_str(&format!("\n## [{}] {}{goal}\n", w.project.id, w.project.name));
            push_list(&mut out, "Cerradas esta semana", &w.closed);
            push_list(&mut out, "Conversaciones de la semana (resumen de cada una)", &w.episodes);
            if w.activity() == 0 {
                out.push_str("Sin movimiento esta semana.\n");
            }
            push_list(&mut out, "Pendientes sin moverse en 2 semanas o más", &w.stale);
            push_list(&mut out, "No lo aceptaste en revisiones anteriores (no lo vuelvas a proponer, salvo que algo haya cambiado)", &w.declined);
            out.push_str(&format!("Ruta de hoy:\n{}\n", route_digest(db, &w.project.id)?));
        }
        if left_out > 0 {
            out.push_str(&format!("\n(Hay {left_out} proyectos más, con menos movimiento: esta vez no van.)\n"));
        }
        out.push_str(
            "\nCómo responder:\n\
             - Por cada proyecto donde convenga cambiar algo, llama a plan_propose con su id en `project` y solo los cambios: \
             hitos o tareas que suben a Ahora (con su id), tareas nuevas que hagan falta y qué archivar (lo que ya no aplica o \
             lleva semanas sin moverse). En `summary`, el porqué. Si un proyecto va bien, no propongas nada para él.\n\
             - No hace falta abrir archivos: lo que necesitas está aquí.\n\
             - Tu respuesta final: solo una línea por proyecto revisado (qué pasó y qué propones), sin títulos ni secciones.\n\n",
        );
    }
    out.push_str(&crate::scheduler::routine_context(r, why));
    Ok(out)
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

/// «Planifica conmigo»: una conversación de planeación nueva con lo que quieres lograr (puede ir vacío:
/// Pilas pregunta). Se abre en la ventana.
#[tauri::command]
pub async fn plan_start(db: DbState<'_>, pool: State<'_, Arc<Pool>>, project_id: String, text: String, model: Option<String>) -> Result<RunAndTask, String> {
    let project = db.project_get(&project_id)?.ok_or("el proyecto no existe")?;
    if project.id == GENERAL {
        return Err("General no tiene ruta: crea un proyecto para planear".into());
    }
    let text = text.trim();
    let task = db.task_create(&NewTask {
        project_id: Some(project.id.clone()),
        title: "Planear la ruta".into(),
        notes: text.to_string(),
        kind: Some("planning".into()),
        ..Default::default()
    })?;
    let message = first_message(&db, &pool, &project, &task, Some(text))?;
    let run = pool.start(crate::db::NewRun { task_id: task.id.clone(), model, ..Default::default() }, &message, true)?;
    let task = db.task_get(&task.id)?.unwrap_or(task);
    Ok(RunAndTask { run, task, reverted: None })
}

#[tauri::command]
pub async fn proposals_list(db: DbState<'_>, project_id: Option<String>, task_id: Option<String>, open_only: Option<bool>) -> Result<Vec<Proposal>, String> {
    db.proposals_list(project_id.as_deref(), task_id.as_deref(), open_only.unwrap_or(false))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    pub proposal: Proposal,
    pub report: ApplyReport,
}

/// Aplicar (todo o lo marcado). Lo que se archiva cierra sus ejecuciones terminadas, como al moverla a mano.
#[tauri::command]
pub async fn proposal_apply(db: DbState<'_>, pool: State<'_, Arc<Pool>>, id: String, keys: Option<Vec<String>>) -> Result<Applied, String> {
    let (proposal, report) = db.proposal_apply(&id, keys.as_deref())?;
    for task_id in &report.archived {
        pool.close_finished_of_task(task_id, "archivada al aplicar la propuesta")?;
    }
    pool.proposal_resolved(&proposal);
    Ok(Applied { proposal, report })
}

#[tauri::command]
pub async fn proposal_dismiss(db: DbState<'_>, pool: State<'_, Arc<Pool>>, id: String) -> Result<Proposal, String> {
    let proposal = db.proposal_dismiss(&id)?;
    pool.proposal_resolved(&proposal);
    Ok(proposal)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Paths, TaskPatch};
    use serde_json::json;

    /// Una ejecución mínima de la tarea (para colgarle propuestas).
    fn run_of(db: &Db, task: &Task) -> String {
        let id = new_id("r");
        db.conn_for_tests()
            .execute("INSERT INTO runs (id, task_id, attempt, state, cwd, created_at) VALUES (?1, ?2, 1, 'review', '.', 0)", params![id, task.id])
            .unwrap();
        id
    }

    #[test]
    fn propuesta_acotada() {
        assert_eq!(normalize_proposal(&json!({"summary": "nada"})), None);
        assert_eq!(normalize_proposal(&json!("no es objeto")), None);
        let long = "x".repeat(300);
        let b = normalize_proposal(&json!({
            "summary": "  Ruta  ",
            "milestones": [
                {"title": "  Guardián   v2 ", "horizon": "ahora", "targetDate": "2026-02-30", "tasks": [{"title": long, "doneWhen": "  "}, {"title": "  "}]},
                {"title": "   ", "horizon": "now"},
                {"id": " m-1 ", "title": "Existe", "horizon": "later", "targetDate": "2026-12-20"}
            ],
            "tasks": [{"id": "", "title": "Suelta", "next": true}],
            "archive": [{"id": " t-9 ", "why": " vieja \n ya no "}, {"id": "  "}],
            "project": " "
        }))
        .unwrap();
        assert_eq!(b.summary, "Ruta");
        assert_eq!(b.project, None);
        assert_eq!(b.milestones.len(), 2, "sin título no es hito");
        let g = &b.milestones[0];
        assert_eq!((g.title.as_str(), g.horizon.as_str(), g.target_date.clone()), ("Guardián v2", "next", None), "horizonte y fecha inválidos");
        assert_eq!(g.tasks.len(), 1);
        assert_eq!(g.tasks[0].title.chars().count(), 200);
        assert_eq!(g.tasks[0].done_when, None);
        assert_eq!((b.milestones[1].id.as_deref(), b.milestones[1].target_date.as_deref()), (Some("m-1"), Some("2026-12-20")));
        assert_eq!((b.tasks[0].id.clone(), b.tasks[0].next), (None, true));
        assert_eq!(b.archive, vec![ProposedArchive { id: "t-9".into(), why: Some("vieja ya no".into()) }]);
    }

    #[test]
    fn aplicar_la_propuesta() {
        let db = db();
        let p = db.project_create("Pilas", "", None).unwrap();
        let later = milestone(&db, &p.id, "Empaquetado", "later");
        let a = task(&db, &p.id, "Política de mirar", None);
        let b = task(&db, &p.id, "Lecciones a subagentes", None);
        let c = task(&db, &p.id, "Idea vieja", None);
        let plan = db
            .task_create(&NewTask { project_id: Some(p.id.clone()), title: "Planear la ruta".into(), kind: Some("planning".into()), ..Default::default() })
            .unwrap();
        let run = run_of(&db, &plan);
        let raw = json!({
            "summary": "Guardián primero; empaquetar después.",
            "milestones": [
                {"title": "Guardián v2", "horizon": "now", "tasks": [{"title": "Tests del guardián", "doneWhen": "pasan", "next": true}, {"id": a.id, "title": "Política"}]},
                {"id": later.id, "title": "Empaquetado", "horizon": "next"},
                {"id": "m-no-existe", "title": "Fantasma", "horizon": "now", "tasks": [{"title": "Va sin hito"}]}
            ],
            "tasks": [{"title": "Suelta nueva"}, {"id": b.id, "title": "Lecciones", "next": true}],
            "archive": [{"id": c.id, "why": "vieja"}, {"id": "t-otro-proyecto"}]
        });
        let first = db.proposal_add(&run, "c1", &raw).unwrap().unwrap();
        assert_eq!((first.state.as_str(), first.project_id.as_str(), first.task_id.as_str()), ("open", p.id.as_str(), plan.id.as_str()));
        assert_eq!(first.refs.milestones.len(), 1, "el fantasma no está");
        assert_eq!(first.refs.tasks.len(), 3);
        // El mismo llamado otra vez: la misma propuesta; otro llamado: reemplaza a la anterior.
        assert_eq!(db.proposal_add(&run, "c1", &raw).unwrap().unwrap().id, first.id);
        let second = db.proposal_add(&run, "c2", &raw).unwrap().unwrap();
        assert_eq!(db.proposal_get(&first.id).unwrap().unwrap().state, "replaced");
        assert!(db.proposal_apply(&first.id, None).is_err(), "la reemplazada no se aplica");
        assert_eq!(db.proposals_list(Some(&p.id), None, true).unwrap().len(), 1);

        // Todo menos la tarea suelta nueva («t0»).
        let keys: Vec<String> = ["m0", "m0.t0", "m0.t1", "m1", "m2", "m2.t0", "t1", "a0", "a1"].iter().map(|k| k.to_string()).collect();
        let (applied, report) = db.proposal_apply(&second.id, Some(&keys)).unwrap();
        assert_eq!(applied.state, "applied");
        assert_eq!((report.milestones_created, report.milestones_updated, report.tasks_created, report.tasks_updated), (1, 1, 2, 2));
        assert_eq!(report.archived, vec![c.id.clone()]);
        assert_eq!(report.skipped.len(), 2, "{:?}", report.skipped);
        let ms = db.milestones_list(&p.id).unwrap();
        let guard = ms.iter().find(|m| m.title == "Guardián v2").unwrap();
        assert_eq!((guard.horizon.as_str(), guard.total), ("now", 2));
        assert_eq!(ms.iter().find(|m| m.id == later.id).unwrap().horizon, "next");
        let all = db.tasks_list(&TaskFilter { project_id: Some(p.id.clone()), include_archived: true, ..Default::default() }).unwrap();
        let by = |title: &str| all.iter().find(|t| t.title == title).unwrap().clone();
        let tests = by("Tests del guardián");
        assert_eq!((tests.status, tests.source.as_str(), tests.done_when.as_str()), (TaskStatus::Next, "plan", "pasan"));
        assert_eq!(tests.milestone_id.as_deref(), Some(guard.id.as_str()));
        assert_eq!(by("Política de mirar").milestone_id.as_deref(), Some(guard.id.as_str()));
        assert_eq!(by("Va sin hito").milestone_id, None);
        let lessons = by("Lecciones a subagentes");
        assert_eq!((lessons.status, lessons.milestone_id), (TaskStatus::Next, None));
        assert_eq!(by("Idea vieja").status, TaskStatus::Archived);
        assert!(all.iter().all(|t| t.title != "Suelta nueva"), "no estaba marcada");
        assert!(db.proposal_apply(&second.id, None).is_err(), "ya aplicada");
        assert!(db.proposal_dismiss(&second.id).is_err());
        assert_eq!(serde_json::from_value::<ApplyReport>(applied.result.unwrap()).unwrap(), report);

        // Una propuesta vacía no se guarda; descartar una abierta sí.
        assert!(db.proposal_add(&run, "c3", &json!({"summary": "nada"})).unwrap().is_none());
        let third = db.proposal_add(&run, "c4", &json!({"summary": "x", "tasks": [{"title": "Una"}]})).unwrap().unwrap();
        assert_eq!(db.proposal_dismiss(&third.id).unwrap().state, "dismissed");
    }

    #[test]
    fn ruta_para_el_modelo() {
        let db = db();
        let p = db.project_create("Viaje", "Vacaciones en familia", None).unwrap();
        assert_eq!(route_digest(&db, &p.id).unwrap(), "Ahora (este mes): (nada)\nSiguiente: (nada)\nDespués: (nada)\nSin hito: (nada pendiente)");
        let m = milestone(&db, &p.id, "Reservas", "now");
        db.milestone_update(&m.id, &MilestonePatch { target_date: Some("2026-12-20".into()), ..Default::default() }).unwrap();
        let t = task(&db, &p.id, "Hotel", Some(&m.id));
        db.task_move(&t.id, TaskStatus::Next, None).unwrap();
        let loose = task(&db, &p.id, "Maletas", None);
        let closed = milestone(&db, &p.id, "Ideas", "later");
        db.milestone_update(&closed.id, &MilestonePatch { done: Some(true), ..Default::default() }).unwrap();
        db.task_create(&NewTask { project_id: Some(p.id.clone()), title: "Planear la ruta".into(), kind: Some("planning".into()), ..Default::default() }).unwrap();
        let d = route_digest(&db, &p.id).unwrap();
        assert_eq!(
            d,
            format!(
                "Ahora (este mes):\n- [{}] Reservas · 0/1 · para el 2026-12-20\n  - [{}] Hotel (siguiente)\nSiguiente: (nada)\nDespués: (nada)\n\
                 Sin hito (pendientes):\n- [{}] Maletas (backlog)\nHitos cerrados: Ideas",
                m.id, t.id, loose.id
            )
        );
        let msg = planning_message(&p, &d, Some("  Ir en diciembre  "));
        assert!(msg.starts_with("Planifiquemos juntos la ruta del proyecto «Viaje» (objetivo: Vacaciones en familia)."), "{msg}");
        assert!(msg.contains(&d) && msg.contains("Lo que quiero lograr:\nIr en diciembre") && msg.contains("plan_propose"), "{msg}");
        assert!(planning_message(&p, &d, Some(" ")).contains("pregúntame"));
    }

    /// F4.4: la revisión lleva los proyectos con ruta o con movimiento (los de más movimiento primero):
    /// lo cerrado en la semana, los resúmenes de la semana (no los viejos), lo que no se mueve y la ruta
    /// con ids; los proyectos quietos y sin ruta no van.
    #[test]
    fn revision_semanal_mensaje() {
        let empty = db();
        let db = db();
        let now = now_ms();
        let oax = db.project_create("Viaje Oaxaca", "Ir en diciembre", None).unwrap();
        let reservas = milestone(&db, &oax.id, "Reservas", "now");
        let hotel = task(&db, &oax.id, "Reservar hotel", Some(&reservas.id));
        let vieja = task(&db, &oax.id, "Idea vieja", None);
        let antes = task(&db, &oax.id, "Cerrada hace un mes", None);
        let conn = db.conn_for_tests();
        conn.execute("UPDATE tasks SET status = 'done', done_at = ?2 WHERE id = ?1", params![hotel.id, now - DAY_MS]).unwrap();
        conn.execute("UPDATE tasks SET status = 'done', done_at = ?2 WHERE id = ?1", params![antes.id, now - 30 * DAY_MS]).unwrap();
        conn.execute("UPDATE tasks SET updated_at = ?2 WHERE id = ?1", params![vieja.id, now - 20 * DAY_MS]).unwrap();
        drop(conn);
        let mudanza = db.project_create("Mudanza", "", None).unwrap();
        db.project_create("Tesis", "", None).unwrap();

        // La memoria (mismo esquema que engine/lib/memory-store.ts): episodios de esta semana y uno viejo.
        let agent = std::env::temp_dir().join(format!("pilas-test-{}", new_id("a")));
        std::fs::create_dir_all(crate::knowledge::memory_dir(&agent)).unwrap();
        let key = |p: &Project| crate::knowledge::project_key(Path::new(&p.folder)).to_string_lossy().into_owned();
        let mem = Connection::open(crate::knowledge::memory_dir(&agent).join("memory.db")).unwrap();
        mem.execute_batch(
            "CREATE TABLE notes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, project TEXT, text TEXT NOT NULL,
               source TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0,
               last_used INTEGER, embedding BLOB, embed_model TEXT);
             CREATE TABLE retros (session_file TEXT PRIMARY KEY, at INTEGER NOT NULL, model TEXT, result TEXT);",
        )
        .unwrap();
        for (id, project, text, at) in [
            ("e1", key(&oax), "Pidió reservar hotel en el centro.\n  Se reservó el Casa Antigua.", now - 2 * DAY_MS),
            ("e2", key(&oax), "Episodio viejo", now - 10 * DAY_MS),
            ("e3", key(&mudanza), "Cotizó tres mudanzas", now - 3 * DAY_MS),
        ] {
            mem.execute(
                "INSERT INTO notes (id, kind, scope, project, text, created_at, updated_at) VALUES (?1, 'episode', 'project', ?2, ?3, ?4, ?4)",
                params![id, project, text, at],
            )
            .unwrap();
        }
        drop(mem);

        // Revisiones anteriores: de Oaxaca aplicaste solo el hito (la tarea nueva y archivar «Idea
        // vieja» no); la de Mudanza la descartaste. Lo no marcado en una planeación no cuenta.
        let revision = db
            .task_create(&NewTask { title: "Revisión semanal · vie 4 dic".into(), source: Some("routine".into()), kind: Some("review".into()), ..Default::default() })
            .unwrap();
        let rr = run_of(&db, &revision);
        let p1 = db
            .proposal_add(
                &rr,
                "c1",
                &json!({"summary": "Oaxaca", "project": oax.id, "milestones": [{"id": reservas.id, "title": "Reservas", "horizon": "now"}],
                        "tasks": [{"title": "Comprar maletas"}], "archive": [{"id": vieja.id}]}),
            )
            .unwrap()
            .unwrap();
        let (_, rep) = db.proposal_apply(&p1.id, Some(&["m0".to_string()])).unwrap();
        assert_eq!(rep.declined, vec!["tarea nueva «Comprar maletas»".to_string(), format!("archivar «Idea vieja» [{}]", vieja.id)]);
        let p2 = db.proposal_add(&rr, "c2", &json!({"summary": "Mudanza", "project": mudanza.id, "tasks": [{"title": "Cotizar seguro"}]})).unwrap().unwrap();
        let dismissed = db.proposal_dismiss(&p2.id).unwrap();
        assert_eq!(dismissed.result.as_ref().and_then(|r| r.get("declined")).cloned(), Some(json!(["tarea nueva «Cotizar seguro»"])));
        let plan = db.task_create(&NewTask { project_id: Some(oax.id.clone()), title: "Planear la ruta".into(), kind: Some("planning".into()), ..Default::default() }).unwrap();
        let pr = run_of(&db, &plan);
        let p3 = db.proposal_add(&pr, "c1", &json!({"summary": "x", "tasks": [{"title": "Tarea de planeación"}, {"title": "Otra"}]})).unwrap().unwrap();
        db.proposal_apply(&p3.id, Some(&["t1".to_string()])).unwrap();

        let r = db
            .routine_save(
                &crate::db::RoutineInput {
                    title: "Revisión semanal".into(),
                    prompt: "Revisa la semana.".into(),
                    schedule: "0 17 * * 5".into(),
                    schedule_text: "cada viernes a las 17:00".into(),
                    kind: Some("review".into()),
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        assert_eq!((r.kind.as_str(), r.project_id.as_str()), ("review", GENERAL));
        let m = review_message(&db, Some(&agent), &r, crate::scheduler::Why::Manual, now).unwrap();
        let _ = std::fs::remove_dir_all(&agent);

        assert!(m.starts_with("Revisa la semana.\n\nLa semana (del "), "{m}");
        let oax_at = m.find(&format!("## [{}] Viaje Oaxaca — objetivo: Ir en diciembre", oax.id)).expect(&m);
        let mud_at = m.find(&format!("## [{}] Mudanza\n", mudanza.id)).expect(&m);
        assert!(oax_at < mud_at, "más movimiento primero");
        assert!(!m.contains("Tesis"), "quieto y sin ruta: no va");
        assert!(m.contains("Cerradas esta semana:\n- Reservar hotel (Reservas)\n") && !m.contains("hace un mes"), "{m}");
        assert!(m.contains(": Pidió reservar hotel en el centro. Se reservó el Casa Antigua.\n") && !m.contains("viejo"), "{m}");
        assert!(m.contains(&format!("- [{}] Idea vieja · backlog, 20 días sin moverse", vieja.id)), "{m}");
        assert!(m.contains(&format!("- [{}] Reservas · 1/1", reservas.id)), "la ruta con ids: {m}");
        assert!(m.contains("Cotizó tres mudanzas"));
        assert!(m.contains("llama a plan_propose con su id en `project`"));
        assert!(m.trim_end().ends_with("si algo no se pudo, dilo.)") && m.contains("(Rutina «Revisión semanal», prueba que pediste ahora."), "{m}");
        let no = "No lo aceptaste en revisiones anteriores (no lo vuelvas a proponer, salvo que algo haya cambiado):\n";
        assert!(m.contains(&format!("{no}- tarea nueva «Comprar maletas»\n- archivar «Idea vieja» [{}]\n", vieja.id)), "{m}");
        assert!(m[mud_at..].contains(&format!("{no}- tarea nueva «Cotizar seguro»\n")), "{m}");
        assert!(!m.contains("Tarea de planeación"), "lo de una planeación no cuenta: {m}");

        // Sin nada que revisar, lo dice (y no lista proyectos).
        let m = review_message(&empty, None, &r, crate::scheduler::Why::Manual, now).unwrap();
        assert!(m.contains("no hay nada que proponer") && !m.contains("##"), "{m}");
    }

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
