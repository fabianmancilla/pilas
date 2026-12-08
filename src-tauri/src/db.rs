//! Base de trabajo de Pilas (`~/.pilas/pilas.db`): proyectos, tareas, ejecuciones y avisos.
//!
//! - Un solo escritor: este proceso (Rust). Las extensiones de Pi no la tocan.
//! - WAL + `busy_timeout`; migraciones numeradas con `PRAGMA user_version`.
//! - Respaldo diario con `VACUUM INTO` (7 copias).
//! - Las reglas de estado viven en `model.rs`; aquí solo se aplican dentro de una transacción.

use std::{
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::{
    params, params_from_iter,
    types::{FromSql, FromSqlError, FromSqlResult, ToSqlOutput, Value, ValueRef},
    Connection, OptionalExtension, Row, ToSql, Transaction,
};
use serde::{Deserialize, Serialize};

use crate::{
    ids::new_id,
    model::{task_transition, Outcome, RunState, TaskCtx, TaskEvent, TaskStatus},
};

pub type R<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Proyecto que existe siempre: tareas sueltas y conversaciones rápidas.
pub const GENERAL: &str = "general";
const BACKUPS_KEPT: usize = 7;

/// Cada entrada se aplica una sola vez y en orden; nunca editar una ya publicada.
const MIGRATIONS: &[&str] = &[
    // 1 — Fase 1: proyectos, tareas, ejecuciones, avisos, ajustes.
    r#"
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      folder TEXT NOT NULL,
      default_model TEXT,
      permission_mode TEXT,
      position REAL NOT NULL,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      done_when TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('backlog','next','doing','review','done','archived')),
      position REAL NOT NULL,
      due_date TEXT,
      today INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'manual',
      milestone_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      done_at INTEGER
    );
    CREATE INDEX tasks_by_project ON tasks(project_id, status, position);
    CREATE TABLE runs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      attempt INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued','starting','working','waiting','needs_you','review','failed','stopped','closed')),
      model TEXT,
      permission_mode TEXT,
      session_file TEXT,
      cwd TEXT NOT NULL,
      worktree TEXT,
      base_branch TEXT,
      activity TEXT,
      plan_json TEXT,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      cost REAL NOT NULL DEFAULT 0,
      summary TEXT,
      error TEXT,
      origin TEXT NOT NULL DEFAULT 'user',
      routine_id TEXT,
      unattended INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      ended_at INTEGER
    );
    CREATE INDEX runs_by_task ON runs(task_id, attempt);
    CREATE INDEX runs_by_state ON runs(state);
    CREATE TABLE inbox (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('permission','question','review','failure','routine','info')),
      project_id TEXT,
      task_id TEXT,
      run_id TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      payload TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      resolution TEXT
    );
    CREATE INDEX inbox_open ON inbox(resolved_at, created_at);
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    "#,
];

// ─────────────────────────── Tipos ───────────────────────────

impl ToSql for TaskStatus {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::from(self.as_str()))
    }
}
impl FromSql for TaskStatus {
    fn column_result(v: ValueRef<'_>) -> FromSqlResult<Self> {
        let s = v.as_str()?;
        TaskStatus::parse(s).ok_or_else(|| FromSqlError::Other(format!("estado de tarea desconocido: {s}").into()))
    }
}
impl ToSql for RunState {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::from(self.as_str()))
    }
}
impl FromSql for RunState {
    fn column_result(v: ValueRef<'_>) -> FromSqlResult<Self> {
        let s = v.as_str()?;
        RunState::parse(s).ok_or_else(|| FromSqlError::Other(format!("estado de ejecución desconocido: {s}").into()))
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub goal: String,
    pub folder: String,
    pub default_model: Option<String>,
    pub permission_mode: Option<String>,
    pub position: f64,
    pub created_at: i64,
    pub archived_at: Option<i64>,
}

const PROJECT_COLS: &str =
    "id, name, goal, folder, default_model, permission_mode, position, created_at, archived_at";

fn project_row(r: &Row) -> rusqlite::Result<Project> {
    Ok(Project {
        id: r.get(0)?,
        name: r.get(1)?,
        goal: r.get(2)?,
        folder: r.get(3)?,
        default_model: r.get(4)?,
        permission_mode: r.get(5)?,
        position: r.get(6)?,
        created_at: r.get(7)?,
        archived_at: r.get(8)?,
    })
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectPatch {
    pub name: Option<String>,
    pub goal: Option<String>,
    /// `""` = volver al predeterminado.
    pub default_model: Option<String>,
    /// `seguro` | `estricto` | `auto`; `""` = el global.
    pub permission_mode: Option<String>,
    pub position: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub notes: String,
    pub done_when: String,
    pub status: TaskStatus,
    pub position: f64,
    pub due_date: Option<String>,
    pub today: bool,
    pub source: String,
    pub milestone_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub done_at: Option<i64>,
}

const TASK_COLS: &str = "id, project_id, title, notes, done_when, status, position, due_date, today, source, \
                         milestone_id, created_at, updated_at, done_at";

fn task_row(r: &Row) -> rusqlite::Result<Task> {
    Ok(Task {
        id: r.get(0)?,
        project_id: r.get(1)?,
        title: r.get(2)?,
        notes: r.get(3)?,
        done_when: r.get(4)?,
        status: r.get(5)?,
        position: r.get(6)?,
        due_date: r.get(7)?,
        today: r.get::<_, i64>(8)? != 0,
        source: r.get(9)?,
        milestone_id: r.get(10)?,
        created_at: r.get(11)?,
        updated_at: r.get(12)?,
        done_at: r.get(13)?,
    })
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewTask {
    /// Sin proyecto = General.
    pub project_id: Option<String>,
    pub title: String,
    pub notes: String,
    pub done_when: String,
    /// `backlog` (por defecto) o `next`. "En curso" solo llega al ejecutarla.
    pub status: Option<TaskStatus>,
    pub due_date: Option<String>,
    pub today: bool,
    /// `manual` (por defecto) | `quick` | `routine` | `plan` | `import`.
    pub source: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskPatch {
    pub title: Option<String>,
    pub notes: Option<String>,
    pub done_when: Option<String>,
    /// `AAAA-MM-DD`; `""` = sin fecha.
    pub due_date: Option<String>,
    pub today: Option<bool>,
    /// Mover a otro proyecto.
    pub project_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskFilter {
    pub project_id: Option<String>,
    /// Vacío = todos menos archivadas (salvo `include_archived`).
    pub statuses: Option<Vec<TaskStatus>>,
    /// Fecha local de hoy (`AAAA-MM-DD`): solo "para hoy", con fecha vencida o de hoy; sin hechas ni archivadas.
    pub today: Option<String>,
    /// Busca en título y notas.
    pub query: Option<String>,
    pub include_archived: bool,
    pub limit: Option<i64>,
}

// ─────────────────────────── Base ───────────────────────────

#[derive(Clone, Debug)]
pub struct Paths {
    /// Donde viven las carpetas de proyectos que no traen una propia (`~/Pilas`).
    pub projects_dir: PathBuf,
    /// `None` = sin respaldos (pruebas en memoria).
    pub backups_dir: Option<PathBuf>,
}

pub struct Db {
    conn: Mutex<Connection>,
    paths: Paths,
}

impl Db {
    /// `~/.pilas/pilas.db`, proyectos en `~/Pilas`, respaldos en `~/.pilas/backups`.
    /// Overrides: `PILAS_DB`, `PILAS_PROJECTS_DIR`.
    pub fn open_default() -> R<Db> {
        let home = dirs::home_dir().ok_or("no encontré la carpeta de usuario")?;
        let pilas = home.join(".pilas");
        let db_file = std::env::var_os("PILAS_DB").map(PathBuf::from).unwrap_or_else(|| pilas.join("pilas.db"));
        let projects_dir =
            std::env::var_os("PILAS_PROJECTS_DIR").map(PathBuf::from).unwrap_or_else(|| home.join("Pilas"));
        Db::open(&db_file, Paths { projects_dir, backups_dir: Some(pilas.join("backups")) })
    }

    pub fn open(file: &Path, paths: Paths) -> R<Db> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
        }
        let conn = Connection::open(file).map_err(|e| format!("no pude abrir {}: {e}", file.display()))?;
        Db::init(conn, paths)
    }

    #[cfg(test)]
    pub fn open_in_memory(paths: Paths) -> R<Db> {
        Db::init(Connection::open_in_memory().map_err(err)?, paths)
    }

    fn init(mut conn: Connection, paths: Paths) -> R<Db> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;",
        )
        .map_err(err)?;
        migrate(&mut conn)?;
        let db = Db { conn: Mutex::new(conn), paths };
        db.ensure_general()?;
        Ok(db)
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        // Un pánico con el candado tomado no invalida SQLite: seguir con la conexión.
        self.conn.lock().unwrap_or_else(|p| p.into_inner())
    }

    #[cfg(test)]
    pub fn schema_version(&self) -> R<i64> {
        self.lock().query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(err)
    }

    /// General existe siempre y su carpeta también (la guardada en la base, aunque cambie `PILAS_PROJECTS_DIR`).
    fn ensure_general(&self) -> R<()> {
        let conn = self.lock();
        let folder = match get_project(&conn, GENERAL)? {
            Some(p) => PathBuf::from(p.folder),
            None => {
                let folder = self.paths.projects_dir.join("General");
                std::fs::create_dir_all(&folder).map_err(|e| format!("no pude crear {}: {e}", folder.display()))?;
                let folder = PathBuf::from(normalize_dir(&folder)?);
                conn.execute(
                    "INSERT INTO projects (id, name, goal, folder, position, created_at) VALUES (?1, ?2, ?3, ?4, 0, ?5)",
                    params![GENERAL, "General", "Tareas sueltas y conversaciones rápidas", path_string(&folder), now_ms()],
                )
                .map_err(err)?;
                folder
            }
        };
        drop(conn);
        std::fs::create_dir_all(&folder).map_err(|e| format!("no pude crear {}: {e}", folder.display()))
    }

    /// Copia del día con `VACUUM INTO` (si aún no existe) y deja solo las 7 más recientes.
    pub fn backup_daily(&self) -> R<Option<PathBuf>> {
        let Some(dir) = &self.paths.backups_dir else { return Ok(None) };
        std::fs::create_dir_all(dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
        let target = dir.join(format!("pilas-{}.db", utc_date(now_ms())));
        if target.exists() {
            return Ok(None);
        }
        self.lock()
            .execute("VACUUM INTO ?1", [path_string(&target)])
            .map_err(|e| format!("respaldo fallido: {e}"))?;
        prune_backups(dir, BACKUPS_KEPT)?;
        Ok(Some(target))
    }

    // ─────────────────────── Proyectos ───────────────────────

    pub fn projects_list(&self, include_archived: bool) -> R<Vec<Project>> {
        let conn = self.lock();
        let sql = format!(
            "SELECT {PROJECT_COLS} FROM projects {} ORDER BY position, created_at",
            if include_archived { "" } else { "WHERE archived_at IS NULL" }
        );
        let mut stmt = conn.prepare(&sql).map_err(err)?;
        let rows = stmt.query_map([], project_row).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    pub fn project_get(&self, id: &str) -> R<Option<Project>> {
        get_project(&self.lock(), id)
    }

    /// Sin carpeta: crea `~/Pilas/<Nombre>` (con sufijo si esa ya es de otro proyecto).
    pub fn project_create(&self, name: &str, goal: &str, folder: Option<&str>) -> R<Project> {
        let name = clean_line(name);
        if name.is_empty() {
            return Err("el proyecto necesita un nombre".into());
        }
        if name.chars().count() > 80 {
            return Err("el nombre del proyecto es muy largo (máx. 80 caracteres)".into());
        }
        let conn = self.lock();
        let folder = match folder.map(str::trim).filter(|f| !f.is_empty()) {
            Some(f) => {
                let p = Path::new(f);
                if !p.is_dir() {
                    return Err(format!("la carpeta no existe: {f}"));
                }
                normalize_dir(p)?
            }
            None => {
                let base = folder_name(&name);
                let mut n = 1;
                let dir = loop {
                    let candidate =
                        self.paths.projects_dir.join(if n == 1 { base.clone() } else { format!("{base} {n}") });
                    if folder_owner(&conn, &candidate)?.is_none() {
                        break candidate;
                    }
                    n += 1;
                };
                std::fs::create_dir_all(&dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
                normalize_dir(&dir)?
            }
        };
        if let Some(other) = folder_owner(&conn, Path::new(&folder))? {
            let archived = if other.archived_at.is_some() { " (archivado)" } else { "" };
            return Err(format!("esa carpeta ya es del proyecto «{}»{archived}", other.name));
        }
        let position: f64 = conn
            .query_row("SELECT COALESCE(MAX(position), 0) + 1 FROM projects", [], |r| r.get(0))
            .map_err(err)?;
        let p = Project {
            id: new_id("p"),
            name,
            goal: goal.trim().to_string(),
            folder,
            default_model: None,
            permission_mode: None,
            position,
            created_at: now_ms(),
            archived_at: None,
        };
        conn.execute(
            &format!("INSERT INTO projects ({PROJECT_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"),
            params![p.id, p.name, p.goal, p.folder, p.default_model, p.permission_mode, p.position, p.created_at, p.archived_at],
        )
        .map_err(err)?;
        Ok(p)
    }

    pub fn project_update(&self, id: &str, patch: &ProjectPatch) -> R<Project> {
        let conn = self.lock();
        let mut p = get_project(&conn, id)?.ok_or("el proyecto no existe")?;
        if let Some(name) = &patch.name {
            let name = clean_line(name);
            if name.is_empty() || name.chars().count() > 80 {
                return Err("nombre inválido (1 a 80 caracteres)".into());
            }
            p.name = name;
        }
        if let Some(goal) = &patch.goal {
            p.goal = goal.trim().to_string();
        }
        if let Some(m) = &patch.default_model {
            p.default_model = Some(m.trim().to_string()).filter(|m| !m.is_empty());
        }
        if let Some(mode) = &patch.permission_mode {
            let mode = mode.trim();
            if !mode.is_empty() && !["seguro", "estricto", "auto"].contains(&mode) {
                return Err(format!("modo de permisos desconocido: {mode}"));
            }
            p.permission_mode = Some(mode.to_string()).filter(|m| !m.is_empty());
        }
        if let Some(pos) = patch.position {
            p.position = pos;
        }
        conn.execute(
            "UPDATE projects SET name = ?2, goal = ?3, default_model = ?4, permission_mode = ?5, position = ?6 WHERE id = ?1",
            params![p.id, p.name, p.goal, p.default_model, p.permission_mode, p.position],
        )
        .map_err(err)?;
        Ok(p)
    }

    pub fn project_archive(&self, id: &str, archived: bool) -> R<Project> {
        if id == GENERAL && archived {
            return Err("el proyecto General no se puede archivar".into());
        }
        let conn = self.lock();
        let mut p = get_project(&conn, id)?.ok_or("el proyecto no existe")?;
        if archived {
            let active: bool = conn
                .query_row(
                    &format!(
                        "SELECT EXISTS(SELECT 1 FROM runs JOIN tasks ON tasks.id = runs.task_id \
                         WHERE tasks.project_id = ?1 AND runs.state IN ({}))",
                        RunState::active_sql_list()
                    ),
                    [id],
                    |r| r.get(0),
                )
                .map_err(err)?;
            if active {
                return Err("el proyecto tiene ejecuciones en curso: detenlas primero".into());
            }
        }
        p.archived_at = if archived { Some(p.archived_at.unwrap_or_else(now_ms)) } else { None };
        conn.execute("UPDATE projects SET archived_at = ?2 WHERE id = ?1", params![id, p.archived_at])
            .map_err(err)?;
        Ok(p)
    }

    // ─────────────────────── Tareas ───────────────────────

    pub fn tasks_list(&self, f: &TaskFilter) -> R<Vec<Task>> {
        let mut sql = format!("SELECT {TASK_COLS} FROM tasks WHERE 1 = 1");
        let mut args: Vec<Value> = Vec::new();
        if let Some(p) = &f.project_id {
            sql.push_str(" AND project_id = ?");
            args.push(p.clone().into());
        }
        match &f.statuses {
            Some(list) if !list.is_empty() => {
                sql.push_str(&format!(" AND status IN ({})", vec!["?"; list.len()].join(", ")));
                args.extend(list.iter().map(|s| Value::from(s.as_str().to_string())));
            }
            _ if !f.include_archived => sql.push_str(" AND status <> 'archived'"),
            _ => {}
        }
        if let Some(day) = &f.today {
            sql.push_str(" AND status NOT IN ('done', 'archived') AND (today = 1 OR (due_date IS NOT NULL AND due_date <= ?))");
            args.push(day.clone().into());
        }
        if let Some(q) = f.query.as_deref().map(str::trim).filter(|q| !q.is_empty()) {
            let pattern = format!("%{}%", escape_like(q));
            sql.push_str(" AND (title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\')");
            args.push(pattern.clone().into());
            args.push(pattern.into());
        }
        sql.push_str(
            " ORDER BY CASE status WHEN 'doing' THEN 0 WHEN 'review' THEN 1 WHEN 'next' THEN 2 \
             WHEN 'backlog' THEN 3 WHEN 'done' THEN 4 ELSE 5 END, position, created_at",
        );
        if let Some(n) = f.limit {
            sql.push_str(" LIMIT ?");
            args.push(n.into());
        }
        let conn = self.lock();
        let mut stmt = conn.prepare(&sql).map_err(err)?;
        let rows = stmt.query_map(params_from_iter(args.iter()), task_row).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    pub fn task_get(&self, id: &str) -> R<Option<Task>> {
        get_task(&self.lock(), id)
    }

    pub fn task_create(&self, input: &NewTask) -> R<Task> {
        let title = clean_line(&input.title);
        if title.is_empty() {
            return Err("la tarea necesita un título".into());
        }
        if title.chars().count() > 200 {
            return Err("el título es muy largo (máx. 200 caracteres)".into());
        }
        let status = input.status.unwrap_or(TaskStatus::Backlog);
        if !matches!(status, TaskStatus::Backlog | TaskStatus::Next) {
            return Err("una tarea nueva va al backlog o a siguiente".into());
        }
        let due_date = check_date(input.due_date.as_deref())?;
        let source = input.source.clone().unwrap_or_else(|| "manual".into());
        if !["manual", "quick", "routine", "plan", "import"].contains(&source.as_str()) {
            return Err(format!("origen desconocido: {source}"));
        }
        let project_id = input.project_id.clone().unwrap_or_else(|| GENERAL.into());
        let conn = self.lock();
        let project = get_project(&conn, &project_id)?.ok_or("el proyecto no existe")?;
        if project.archived_at.is_some() {
            return Err(format!("el proyecto «{}» está archivado", project.name));
        }
        let now = now_ms();
        let t = Task {
            id: new_id("t"),
            project_id,
            title,
            notes: input.notes.trim().to_string(),
            done_when: input.done_when.trim().to_string(),
            status,
            position: next_position(&conn, &project.id, status)?,
            due_date,
            today: input.today,
            source,
            milestone_id: None,
            created_at: now,
            updated_at: now,
            done_at: None,
        };
        insert_task(&conn, &t)?;
        Ok(t)
    }

    pub fn task_update(&self, id: &str, patch: &TaskPatch) -> R<Task> {
        let conn = self.lock();
        let mut t = get_task(&conn, id)?.ok_or("la tarea no existe")?;
        if let Some(title) = &patch.title {
            let title = clean_line(title);
            if title.is_empty() || title.chars().count() > 200 {
                return Err("título inválido (1 a 200 caracteres)".into());
            }
            t.title = title;
        }
        if let Some(notes) = &patch.notes {
            t.notes = notes.trim().to_string();
        }
        if let Some(done_when) = &patch.done_when {
            t.done_when = done_when.trim().to_string();
        }
        if let Some(due) = &patch.due_date {
            t.due_date = check_date(Some(due))?;
        }
        if let Some(today) = patch.today {
            t.today = today;
        }
        if let Some(pid) = patch.project_id.as_deref().filter(|p| *p != t.project_id) {
            let project = get_project(&conn, pid)?.ok_or("el proyecto destino no existe")?;
            if project.archived_at.is_some() {
                return Err(format!("el proyecto «{}» está archivado", project.name));
            }
            if has_active_run(&conn, &t.id)? {
                return Err("la tarea tiene una ejecución en curso: detenla antes de moverla de proyecto".into());
            }
            t.position = next_position(&conn, pid, t.status)?;
            t.project_id = pid.to_string();
        }
        t.updated_at = now_ms();
        conn.execute(
            "UPDATE tasks SET title = ?2, notes = ?3, done_when = ?4, due_date = ?5, today = ?6, \
             project_id = ?7, position = ?8, updated_at = ?9 WHERE id = ?1",
            params![t.id, t.title, t.notes, t.done_when, t.due_date, t.today as i64, t.project_id, t.position, t.updated_at],
        )
        .map_err(err)?;
        Ok(t)
    }

    /// Mover a mano. Mismo estado = reordenar dentro de la columna.
    pub fn task_move(&self, id: &str, to: TaskStatus, position: Option<f64>) -> R<Task> {
        {
            let conn = self.lock();
            let t = get_task(&conn, id)?.ok_or("la tarea no existe")?;
            if t.status == to {
                if let Some(pos) = position {
                    conn.execute(
                        "UPDATE tasks SET position = ?2, updated_at = ?3 WHERE id = ?1",
                        params![id, pos, now_ms()],
                    )
                    .map_err(err)?;
                }
                return get_task(&conn, id)?.ok_or_else(|| "la tarea no existe".into());
            }
        }
        self.task_apply(id, TaskEvent::MoveTo(to), position)
    }

    /// Aplica un evento con las reglas de `model.rs`, en una transacción.
    pub fn task_apply(&self, id: &str, ev: TaskEvent, position: Option<f64>) -> R<Task> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let t = get_task(&tx, id)?.ok_or("la tarea no existe")?;
        let ctx = TaskCtx { active_run: has_active_run(&tx, id)? };
        match task_transition(t.status, ev, ctx).map_err(|e| e.to_string())? {
            Outcome::Ignore => {}
            Outcome::To(status) => set_status(&tx, &t, status, position)?,
        }
        let t = get_task(&tx, id)?.ok_or("la tarea no existe")?;
        tx.commit().map_err(err)?;
        Ok(t)
    }

    #[cfg(test)]
    pub(crate) fn conn_for_tests(&self) -> MutexGuard<'_, Connection> {
        self.lock()
    }
}

// ─────────────────────────── Ayudas ───────────────────────────

fn migrate(conn: &mut Connection) -> R<()> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(err)?;
    let target = MIGRATIONS.len() as i64;
    if current > target {
        return Err(format!(
            "pilas.db es de una versión más nueva de Pilas (esquema {current}, esta versión conoce {target})"
        ));
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(current as usize) {
        let tx = conn.transaction().map_err(err)?;
        tx.execute_batch(sql).map_err(|e| format!("migración {}: {e}", i + 1))?;
        tx.pragma_update(None, "user_version", (i + 1) as i64).map_err(err)?;
        tx.commit().map_err(err)?;
    }
    Ok(())
}

fn get_project(conn: &Connection, id: &str) -> R<Option<Project>> {
    conn.query_row(&format!("SELECT {PROJECT_COLS} FROM projects WHERE id = ?1"), [id], project_row)
        .optional()
        .map_err(err)
}

fn get_task(conn: &Connection, id: &str) -> R<Option<Task>> {
    conn.query_row(&format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"), [id], task_row)
        .optional()
        .map_err(err)
}

fn insert_task(conn: &Connection, t: &Task) -> R<()> {
    conn.execute(
        &format!("INSERT INTO tasks ({TASK_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)"),
        params![
            t.id, t.project_id, t.title, t.notes, t.done_when, t.status, t.position, t.due_date,
            t.today as i64, t.source, t.milestone_id, t.created_at, t.updated_at, t.done_at
        ],
    )
    .map_err(err)?;
    Ok(())
}

fn has_active_run(conn: &Connection, task_id: &str) -> R<bool> {
    conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM runs WHERE task_id = ?1 AND state IN ({}))", RunState::active_sql_list()),
        [task_id],
        |r| r.get(0),
    )
    .map_err(err)
}

fn next_position(conn: &Connection, project_id: &str, status: TaskStatus) -> R<f64> {
    conn.query_row(
        "SELECT COALESCE(MAX(position), 0) + 1 FROM tasks WHERE project_id = ?1 AND status = ?2",
        params![project_id, status],
        |r| r.get(0),
    )
    .map_err(err)
}

fn set_status(tx: &Transaction, t: &Task, status: TaskStatus, position: Option<f64>) -> R<()> {
    let position = match position {
        Some(p) => p,
        None => next_position(tx, &t.project_id, status)?,
    };
    let now = now_ms();
    let done_at = if status == TaskStatus::Done { Some(t.done_at.unwrap_or(now)) } else { None };
    tx.execute(
        "UPDATE tasks SET status = ?2, position = ?3, done_at = ?4, updated_at = ?5 WHERE id = ?1",
        params![t.id, status, position, done_at, now],
    )
    .map_err(err)?;
    Ok(())
}

/// Proyecto (activo o archivado) que ya usa esa carpeta. Compara sin distinguir mayúsculas ni `/` vs `\`.
fn folder_owner(conn: &Connection, folder: &Path) -> R<Option<Project>> {
    let key = folder_key(&path_string(folder));
    let mut stmt = conn.prepare(&format!("SELECT {PROJECT_COLS} FROM projects")).map_err(err)?;
    let rows = stmt.query_map([], project_row).map_err(err)?;
    for p in rows {
        let p = p.map_err(err)?;
        if folder_key(&p.folder) == key {
            return Ok(Some(p));
        }
    }
    Ok(None)
}

fn folder_key(path: &str) -> String {
    path.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

fn path_string(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// Ruta absoluta, sin separador final (salvo la raíz de una unidad), sin el prefijo `\\?\`.
fn normalize_dir(p: &Path) -> R<String> {
    let abs = std::path::absolute(p).map_err(|e| format!("ruta inválida {}: {e}", p.display()))?;
    let s = path_string(&abs);
    let s = s.strip_prefix(r"\\?\").unwrap_or(&s).to_string();
    let trimmed = s.trim_end_matches(['\\', '/']);
    Ok(if trimmed.ends_with(':') { format!("{trimmed}\\") } else { trimmed.to_string() })
}

/// Nombre de carpeta válido en Windows a partir del nombre del proyecto.
pub fn folder_name(name: &str) -> String {
    let replaced: String =
        name.chars().map(|c| if c.is_control() || r#"<>:"/\|?*"#.contains(c) { ' ' } else { c }).collect();
    let mut s = replaced.split_whitespace().collect::<Vec<_>>().join(" ");
    s = s.trim_end_matches(['.', ' ']).to_string();
    if s.chars().count() > 60 {
        s = s.chars().take(60).collect::<String>().trim_end_matches(['.', ' ']).to_string();
    }
    if s.is_empty() {
        s = "Proyecto".into();
    }
    let stem = s.split('.').next().unwrap_or("").to_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());
    if reserved {
        s.push('_');
    }
    s
}

/// Una línea: sin saltos ni espacios repetidos.
fn clean_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn check_date(s: Option<&str>) -> R<Option<String>> {
    let Some(s) = s.map(str::trim).filter(|s| !s.is_empty()) else { return Ok(None) };
    let b = s.as_bytes();
    let shape = b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter().enumerate().all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit());
    let valid = shape && {
        let (y, m, d) = (s[0..4].parse::<u32>().unwrap_or(0), s[5..7].parse::<u32>().unwrap_or(0), s[8..10].parse::<u32>().unwrap_or(0));
        let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
        let days = match m {
            1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
            4 | 6 | 9 | 11 => 30,
            2 if leap => 29,
            2 => 28,
            _ => 0,
        };
        y >= 1970 && (1..=days).contains(&d)
    };
    if valid { Ok(Some(s.to_string())) } else { Err(format!("fecha inválida (usa AAAA-MM-DD): {s}")) }
}

fn escape_like(s: &str) -> String {
    s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

/// `AAAA-MM-DD` (UTC) de un instante en ms. Algoritmo de días civiles de H. Hinnant.
pub fn utc_date(ms: i64) -> String {
    let z = ms.div_euclid(86_400_000) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

fn prune_backups(dir: &Path, keep: usize) -> R<()> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .map_err(err)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("pilas-") && n.ends_with(".db"))
        })
        .collect();
    files.sort();
    let excess = files.len().saturating_sub(keep);
    for old in files.into_iter().take(excess) {
        std::fs::remove_file(&old).map_err(|e| format!("no pude borrar {}: {e}", old.display()))?;
    }
    Ok(())
}

// ─────────────────────────── Pruebas ───────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> TempDir {
            let dir = std::env::temp_dir().join(format!("pilas-test-{}", new_id("d")));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn db(tmp: &TempDir) -> Db {
        Db::open_in_memory(Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap()
    }

    fn insert_run(db: &Db, task_id: &str, state: RunState) {
        db.conn_for_tests()
            .execute(
                "INSERT INTO runs (id, task_id, attempt, state, cwd, created_at) VALUES (?1, ?2, 1, ?3, '.', 0)",
                params![new_id("r"), task_id, state],
            )
            .unwrap();
    }

    fn new_task(db: &Db, project: Option<&str>, title: &str) -> Task {
        db.task_create(&NewTask { project_id: project.map(String::from), title: title.into(), ..Default::default() })
            .unwrap()
    }

    #[test]
    fn migraciones_y_general() {
        let tmp = TempDir::new();
        let file = tmp.0.join("pilas.db");
        let paths = Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None };
        {
            let db = Db::open(&file, paths.clone()).unwrap();
            assert_eq!(db.schema_version().unwrap(), MIGRATIONS.len() as i64);
            let ps = db.projects_list(false).unwrap();
            assert_eq!(ps.len(), 1);
            assert_eq!(ps[0].id, GENERAL);
            assert!(tmp.0.join("Pilas").join("General").is_dir());
        }
        // Reabrir no repite migraciones ni duplica General.
        let db = Db::open(&file, paths).unwrap();
        assert_eq!(db.projects_list(true).unwrap().len(), 1);
        assert!(db.project_archive(GENERAL, true).is_err());
    }

    #[test]
    fn rechaza_una_base_de_una_version_futura() {
        let tmp = TempDir::new();
        let file = tmp.0.join("pilas.db");
        {
            let c = Connection::open(&file).unwrap();
            c.pragma_update(None, "user_version", 99).unwrap();
        }
        let e = Db::open(&file, Paths { projects_dir: tmp.0.clone(), backups_dir: None }).err().unwrap();
        assert!(e.contains("más nueva"), "{e}");
    }

    #[test]
    fn proyecto_sin_carpeta_crea_una_y_no_pisa_otra() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let a = db.project_create("Viaje Oaxaca", "Planear el viaje", None).unwrap();
        assert!(Path::new(&a.folder).is_dir());
        assert!(a.folder.ends_with("Viaje Oaxaca"), "{}", a.folder);
        let b = db.project_create("Viaje Oaxaca", "", None).unwrap();
        assert!(b.folder.ends_with("Viaje Oaxaca 2"), "{}", b.folder);
        assert_eq!(db.projects_list(false).unwrap().iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["General", "Viaje Oaxaca", "Viaje Oaxaca"]);
    }

    #[test]
    fn proyecto_con_carpeta_existente_y_duplicada() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let p = db.project_create("Repo", "", Some(&format!("{}\\", repo.display()))).unwrap();
        assert!(!p.folder.ends_with('\\'));
        // Misma carpeta con otras mayúsculas y barras: rechazada.
        let other = path_string(&repo).to_uppercase().replace('\\', "/");
        let e = db.project_create("Otro", "", Some(&other)).unwrap_err();
        assert!(e.contains("«Repo»"), "{e}");
        assert!(db.project_create("Nada", "", Some(&path_string(&tmp.0.join("no-existe")))).is_err());
        assert!(db.project_create("   ", "", None).is_err());
    }

    #[test]
    fn nombres_de_carpeta_validos_en_windows() {
        assert_eq!(folder_name("Viaje: Oaxaca / 2027?"), "Viaje Oaxaca 2027");
        assert_eq!(folder_name("CON"), "CON_");
        assert_eq!(folder_name("com1.txt"), "com1.txt_");
        assert_eq!(folder_name("..."), "Proyecto");
        assert_eq!(folder_name("Tesis."), "Tesis");
        assert_eq!(folder_name("Ñandú & café"), "Ñandú & café");
    }

    #[test]
    fn actualizar_y_archivar_proyecto() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let p = db.project_create("Tesis", "", None).unwrap();
        let p = db
            .project_update(&p.id, &ProjectPatch { goal: Some(" Terminar el cap. 3 ".into()), permission_mode: Some("estricto".into()), ..Default::default() })
            .unwrap();
        assert_eq!(p.goal, "Terminar el cap. 3");
        assert_eq!(p.permission_mode.as_deref(), Some("estricto"));
        assert!(db.project_update(&p.id, &ProjectPatch { permission_mode: Some("loco".into()), ..Default::default() }).is_err());
        let p = db.project_update(&p.id, &ProjectPatch { permission_mode: Some(String::new()), ..Default::default() }).unwrap();
        assert_eq!(p.permission_mode, None);

        let t = new_task(&db, Some(&p.id), "Leer artículos");
        insert_run(&db, &t.id, RunState::Working);
        assert!(db.project_archive(&p.id, true).unwrap_err().contains("ejecuciones en curso"));
        db.conn_for_tests().execute("UPDATE runs SET state = 'review'", []).unwrap();
        let p = db.project_archive(&p.id, true).unwrap();
        assert!(p.archived_at.is_some());
        assert_eq!(db.projects_list(false).unwrap().len(), 1);
        assert!(db.task_create(&NewTask { project_id: Some(p.id.clone()), title: "x".into(), ..Default::default() }).is_err());
        assert!(db.project_archive(&p.id, false).unwrap().archived_at.is_none());
    }

    #[test]
    fn crear_y_listar_tareas() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let p = db.project_create("Pilas", "", None).unwrap();
        let a = new_task(&db, Some(&p.id), "  Tests   del guardián ");
        assert_eq!(a.title, "Tests del guardián");
        assert_eq!(a.status, TaskStatus::Backlog);
        let b = db
            .task_create(&NewTask { project_id: Some(p.id.clone()), title: "Empaquetar".into(), status: Some(TaskStatus::Next), due_date: Some("2026-12-10".into()), ..Default::default() })
            .unwrap();
        let c = new_task(&db, None, "Llamar al hotel");
        assert_eq!(c.project_id, GENERAL);
        assert!(db.task_create(&NewTask { title: "x".into(), status: Some(TaskStatus::Doing), ..Default::default() }).is_err());
        assert!(db.task_create(&NewTask { title: "x".into(), due_date: Some("10/12/2026".into()), ..Default::default() }).is_err());
        assert!(db.task_create(&NewTask { title: " ".into(), ..Default::default() }).is_err());

        let all = db.tasks_list(&TaskFilter::default()).unwrap();
        assert_eq!(all.len(), 3);
        // Siguiente antes que backlog.
        let mine = db.tasks_list(&TaskFilter { project_id: Some(p.id.clone()), ..Default::default() }).unwrap();
        assert_eq!(mine.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), [b.id.as_str(), a.id.as_str()]);
        // Hoy: con fecha vencida o "para hoy".
        db.task_update(&c.id, &TaskPatch { today: Some(true), ..Default::default() }).unwrap();
        let today = db.tasks_list(&TaskFilter { today: Some("2026-12-10".into()), ..Default::default() }).unwrap();
        assert_eq!(today.len(), 2);
        let today = db.tasks_list(&TaskFilter { today: Some("2026-12-09".into()), ..Default::default() }).unwrap();
        assert_eq!(today.iter().map(|t| t.title.as_str()).collect::<Vec<_>>(), ["Llamar al hotel"]);
        // Búsqueda (los comodines del usuario no cuentan como comodines).
        let found = db.tasks_list(&TaskFilter { query: Some("guardián".into()), ..Default::default() }).unwrap();
        assert_eq!(found.len(), 1);
        assert!(db.tasks_list(&TaskFilter { query: Some("%".into()), ..Default::default() }).unwrap().is_empty());
    }

    #[test]
    fn mover_tareas_con_reglas() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let t = new_task(&db, None, "Comparar hoteles");
        let t = db.task_move(&t.id, TaskStatus::Next, None).unwrap();
        assert_eq!(t.status, TaskStatus::Next);
        // A revisión no se mueve a mano.
        assert!(db.task_move(&t.id, TaskStatus::Review, None).is_err());
        // Palomita: hecha con fecha; al reabrir se limpia.
        let t = db.task_move(&t.id, TaskStatus::Done, None).unwrap();
        assert!(t.done_at.is_some());
        let t = db.task_move(&t.id, TaskStatus::Next, None).unwrap();
        assert!(t.done_at.is_none());
        // Ciclo con ejecución: arranca → en curso; con ejecución viva no se mueve; termina → revisión → aceptar.
        let t = db.task_apply(&t.id, TaskEvent::RunStarted, None).unwrap();
        assert_eq!(t.status, TaskStatus::Doing);
        insert_run(&db, &t.id, RunState::Working);
        assert!(db.task_move(&t.id, TaskStatus::Backlog, None).unwrap_err().contains("detenla"));
        assert!(db.task_update(&t.id, &TaskPatch { project_id: Some(db.project_create("Otro", "", None).unwrap().id), ..Default::default() }).is_err());
        let t = db.task_apply(&t.id, TaskEvent::RunReachedReview, None).unwrap();
        assert_eq!(t.status, TaskStatus::Review);
        db.conn_for_tests().execute("UPDATE runs SET state = 'review'", []).unwrap();
        let t = db.task_apply(&t.id, TaskEvent::Accept, None).unwrap();
        assert_eq!(t.status, TaskStatus::Done);
        // Evento del sistema que no aplica: sin cambios ni error.
        let same = db.task_apply(&t.id, TaskEvent::RunReachedReview, None).unwrap();
        assert_eq!(same.status, TaskStatus::Done);
    }

    #[test]
    fn reordenar_dentro_de_la_columna() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let a = new_task(&db, None, "A");
        let b = new_task(&db, None, "B");
        let c = new_task(&db, None, "C");
        assert_eq!((a.position, b.position, c.position), (1.0, 2.0, 3.0));
        db.task_move(&c.id, TaskStatus::Backlog, Some(1.5)).unwrap();
        let order: Vec<String> = db.tasks_list(&TaskFilter::default()).unwrap().into_iter().map(|t| t.title).collect();
        assert_eq!(order, ["A", "C", "B"]);
    }

    #[test]
    fn mover_de_proyecto() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let p = db.project_create("Tesis", "", None).unwrap();
        let t = new_task(&db, None, "Resumir capítulo 3");
        let t = db.task_update(&t.id, &TaskPatch { project_id: Some(p.id.clone()), due_date: Some(String::new()), ..Default::default() }).unwrap();
        assert_eq!(t.project_id, p.id);
        assert_eq!(t.due_date, None);
    }

    #[test]
    fn respaldo_diario_y_rotacion() {
        let tmp = TempDir::new();
        let backups = tmp.0.join("backups");
        let db = Db::open(&tmp.0.join("pilas.db"), Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: Some(backups.clone()) }).unwrap();
        new_task(&db, None, "algo que respaldar");
        std::fs::create_dir_all(&backups).unwrap();
        for day in 1..=9 {
            std::fs::write(backups.join(format!("pilas-2026-11-{day:02}.db")), b"viejo").unwrap();
        }
        let made = db.backup_daily().unwrap().expect("debía crear el respaldo de hoy");
        assert!(made.is_file());
        assert!(db.backup_daily().unwrap().is_none(), "el segundo del día no se repite");
        let mut names: Vec<String> = std::fs::read_dir(&backups).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names.len(), 7);
        assert_eq!(names.last().unwrap(), &made.file_name().unwrap().to_string_lossy().into_owned());
        // El respaldo es una base válida con los datos.
        let copy = Connection::open(&made).unwrap();
        let n: i64 = copy.query_row("SELECT COUNT(*) FROM tasks", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn fechas_utc() {
        assert_eq!(utc_date(0), "1970-01-01");
        assert_eq!(utc_date(11_017 * 86_400_000), "2000-03-01");
        assert_eq!(utc_date(19_782 * 86_400_000), "2024-02-29");
        assert_eq!(utc_date(-86_400_000), "1969-12-31");
        assert!(check_date(Some("2026-02-30")).is_err());
        assert!(check_date(Some("2026-13-01")).is_err());
        assert_eq!(check_date(Some("2028-02-29")).unwrap().as_deref(), Some("2028-02-29"));
        assert!(check_date(Some("2027-02-29")).is_err());
        assert_eq!(check_date(Some("  ")).unwrap(), None);
    }
}
