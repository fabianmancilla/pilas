//! Base de trabajo de Pilas (`~/.pilas/pilas.db`): proyectos, tareas, ejecuciones y avisos.
//!
//! - Un solo escritor: este proceso (Rust). Las extensiones de Pi no la tocan.
//! - WAL + `busy_timeout`; migraciones numeradas con `PRAGMA user_version`.
//! - Copias completas en `backups/`, con `VACUUM INTO`: la del día y una antes de subir la base de esquema (7 de cada una).
//! - Las reglas de estado viven en `model.rs`; aquí solo se aplican dentro de una transacción.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};

use rusqlite::{
    params, params_from_iter,
    types::{FromSql, FromSqlError, FromSqlResult, ToSqlOutput, Value, ValueRef},
    Connection, OpenFlags, OptionalExtension, Row, ToSql,
};
use serde::{Deserialize, Serialize};

use crate::{
    ids::new_id,
    model::{run_transition, task_transition, Outcome, RunEvent, RunState, TaskCtx, TaskEvent, TaskStatus},
};

pub type R<T> = Result<T, String>;

pub(crate) fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Proyecto que existe siempre: tareas sueltas y conversaciones rápidas.
pub const GENERAL: &str = "general";
const BACKUPS_KEPT: usize = 7;
/// Así empiezan las copias del día y las de antes de actualizar. Éstas no con `pilas-`: una Pilas anterior, que solo conoce las
/// del día, las contaría entre sus 7.
const DAILY: &str = "pilas-";
const BEFORE_UPDATE: &str = "antes-de-actualizar-";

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
    // 2 — Fase 2: cuántas ejecuciones del proyecto a la vez (NULL = automático; admission.rs).
    "ALTER TABLE projects ADD COLUMN max_parallel INTEGER;",
    // 3 — F2.6: diario de cambios por archivo (changes.rs). Hashes SHA-256 del contenido; las copias
    //     van en ~/.pilas/cambios.
    r#"
    CREATE TABLE changes (
      id INTEGER PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id),
      path TEXT NOT NULL,
      path_key TEXT NOT NULL,
      tool TEXT NOT NULL,
      before_hash TEXT,
      after_hash TEXT NOT NULL,
      added INTEGER NOT NULL DEFAULT 0,
      removed INTEGER NOT NULL DEFAULT 0,
      at INTEGER NOT NULL
    );
    CREATE INDEX changes_by_run ON changes(run_id, path_key);
    CREATE INDEX changes_by_path ON changes(path_key, at);
    "#,
    // 4 — F2.7: quién hizo el intento (`via`: NULL = el modelo; `claude_code`) y si empezó desde cero
    //     (sin cambios de intentos anteriores en la carpeta): «quedarme con este intento» sabe así
    //     sobre qué intentos se construyó.
    r#"
    ALTER TABLE runs ADD COLUMN via TEXT;
    ALTER TABLE runs ADD COLUMN from_scratch INTEGER NOT NULL DEFAULT 0;
    "#,
    // 5 — F2.9: costo propio de cada ejecución. Pi reporta lo de TODA la conversación: una ejecución
    //     que continúa otra la incluye; `*_base` es lo que ya llevaba al empezar (lo mide el pool en su
    //     primer arranque). `extra_cost`: Claude Code y subagentes (no salen en las cuentas de Pi).
    //     Las de antes: base = lo que había registrado la ejecución anterior de la misma conversación.
    r#"
    ALTER TABLE runs ADD COLUMN cost_base REAL NOT NULL DEFAULT 0;
    ALTER TABLE runs ADD COLUMN extra_cost REAL NOT NULL DEFAULT 0;
    ALTER TABLE runs ADD COLUMN tokens_in_base INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE runs ADD COLUMN tokens_out_base INTEGER NOT NULL DEFAULT 0;
    UPDATE runs SET
      cost_base = COALESCE((SELECT p.cost FROM runs p WHERE p.session_file = runs.session_file AND p.created_at < runs.created_at ORDER BY p.created_at DESC LIMIT 1), 0),
      tokens_in_base = COALESCE((SELECT p.tokens_in FROM runs p WHERE p.session_file = runs.session_file AND p.created_at < runs.created_at ORDER BY p.created_at DESC LIMIT 1), 0),
      tokens_out_base = COALESCE((SELECT p.tokens_out FROM runs p WHERE p.session_file = runs.session_file AND p.created_at < runs.created_at ORDER BY p.created_at DESC LIMIT 1), 0)
    WHERE session_file IS NOT NULL;
    CREATE INDEX runs_by_created ON runs(created_at);
    "#,
    // 6 — F3: rutinas (scheduler.rs). `schedule`: cron de 5 campos en hora local; `schedule_text`: lo que
    //     escribiste («cada lunes a las 9»). `allowed`: permisos que diste con «Permitir y repetir»
    //     (JSON). Borrar = `deleted_at` (sus corridas siguen en el historial).
    //     `runs.denied`: lo que una rutina sin supervisión no pudo hacer (JSON [{key, reason, detail}]).
    r#"
    CREATE TABLE routines (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule TEXT NOT NULL,
      schedule_text TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      permission TEXT NOT NULL DEFAULT 'mirar' CHECK (permission IN ('mirar','seguro')),
      output TEXT NOT NULL DEFAULT 'inbox' CHECK (output IN ('inbox','file')),
      missed TEXT NOT NULL DEFAULT 'once' CHECK (missed IN ('once','skip')),
      model TEXT,
      allowed TEXT NOT NULL DEFAULT '[]',
      last_run_at INTEGER,
      next_run_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    );
    ALTER TABLE runs ADD COLUMN denied TEXT;
    CREATE INDEX runs_by_routine ON runs(routine_id, created_at);
    "#,
    // 7 — F4: ruta y avance (roadmap.rs). Hitos en tres horizontes; `tasks.milestone_id` ya existía.
    //     `tasks.kind`: `work` | `planning` (conversación de «Planifica conmigo»: sus procesos tienen la
    //     herramienta `plan_propose`) | `review` (corrida de la revisión semanal, F4.4). `proposals`: lo
    //     que propuso el modelo (JSON normalizado por Rust) hasta que lo aplicas o descartas.
    //     `routines.kind`: `prompt` | `review` (la revisión semanal).
    //     `tasks_fts`: búsqueda de texto completo en tareas (sin acentos ni mayúsculas), al día con
    //     disparadores.
    r#"
    CREATE TABLE milestones (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL,
      horizon TEXT NOT NULL CHECK (horizon IN ('now','next','later')),
      confidence TEXT CHECK (confidence IN ('alta','media','baja')),
      target_date TEXT,
      notes TEXT NOT NULL DEFAULT '',
      position REAL NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      done_at INTEGER
    );
    CREATE INDEX milestones_by_project ON milestones(project_id, horizon, position);
    CREATE INDEX tasks_by_milestone ON tasks(milestone_id);
    ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'work';
    ALTER TABLE routines ADD COLUMN kind TEXT NOT NULL DEFAULT 'prompt';
    CREATE TABLE proposals (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT NOT NULL REFERENCES tasks(id),
      run_id TEXT NOT NULL,
      call_id TEXT NOT NULL,
      body TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','applied','dismissed','replaced')),
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      result TEXT,
      UNIQUE (run_id, call_id)
    );
    CREATE INDEX proposals_by_project ON proposals(project_id, state, created_at);
    CREATE INDEX proposals_by_task ON proposals(task_id, created_at);
    CREATE VIRTUAL TABLE tasks_fts USING fts5(
      title, notes, done_when,
      content = 'tasks', content_rowid = 'rowid', tokenize = 'unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER tasks_fts_ins AFTER INSERT ON tasks BEGIN
      INSERT INTO tasks_fts (rowid, title, notes, done_when) VALUES (new.rowid, new.title, new.notes, new.done_when);
    END;
    CREATE TRIGGER tasks_fts_del AFTER DELETE ON tasks BEGIN
      INSERT INTO tasks_fts (tasks_fts, rowid, title, notes, done_when) VALUES ('delete', old.rowid, old.title, old.notes, old.done_when);
    END;
    CREATE TRIGGER tasks_fts_upd AFTER UPDATE OF title, notes, done_when ON tasks BEGIN
      INSERT INTO tasks_fts (tasks_fts, rowid, title, notes, done_when) VALUES ('delete', old.rowid, old.title, old.notes, old.done_when);
      INSERT INTO tasks_fts (rowid, title, notes, done_when) VALUES (new.rowid, new.title, new.notes, new.done_when);
    END;
    INSERT INTO tasks_fts (tasks_fts) VALUES ('rebuild');
    "#,
    // 8 — Buscar dentro de las conversaciones (mejora tras F4; sessions.rs `index_conversations`): lo
    //     que dijeron tú y Pilas en la rama activa de cada sesión con tarea (no corridas de rutina ni
    //     subagentes). Se rehace por archivo cuando cambia su tamaño o su fecha (`messages_indexed`).
    r#"
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY,
      session_file TEXT NOT NULL,
      task_id TEXT NOT NULL,
      role TEXT NOT NULL,
      at INTEGER,
      text TEXT NOT NULL
    );
    CREATE INDEX messages_by_file ON messages(session_file);
    CREATE TABLE messages_indexed (
      session_file TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      text, content = 'messages', content_rowid = 'id', tokenize = 'unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER messages_fts_ins AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TRIGGER messages_fts_del AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    END;
    "#,
    // 9 — M7 de Memoria (docs/UX-MEMORIA.md §21): tarea sin memoria (ni usa ni guarda notas; pool.rs
    //     lo pasa a Pi como PILAS_MEMORY=0 y lo cambia en vivo con /pilas-memory).
    "ALTER TABLE tasks ADD COLUMN memory_off INTEGER NOT NULL DEFAULT 0;",
    // 10 — Razonamiento (docs/UX-RAZONAMIENTO.md): el nivel elegido para un intento (NULL = el de su
    //      modelo, que Pi toma de `modelThinkingLevels`), el del proyecto (va con su modelo) y el de una rutina.
    "ALTER TABLE runs ADD COLUMN thinking TEXT; ALTER TABLE projects ADD COLUMN default_thinking TEXT; ALTER TABLE routines ADD COLUMN thinking TEXT;",
    // 11 — Telegram (telegram.rs, docs/UX-TELEGRAM.md): los chats emparejados. El emparejamiento lo inicia
    //     la ventana (Ajustes › Telegram, un código que vale 10 minutos) y se confirma con `/start <código>`:
    //     por medio del bot se corre un agente con shell, así que solo entra quien vea la pantalla de Pilas.
    //     `project_id` siempre lleva uno (General = "general"); `run_id` es la conversación abierta del chat
    //     (NULL: lo que siga abre una tarea nueva).
    "
    CREATE TABLE telegram_chats (
      chat_id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      project_id TEXT NOT NULL DEFAULT 'general',
      run_id TEXT,
      first_name TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    ",
    // 12 — Deshacer el cierre (`run_reopen`): cómo estaba la ejecución al cerrarse, la cierre quien la cierre.
    //      NULL: se cerró antes de esta versión. Y lo que le escribiste y todavía no lee (`unread`, textos en JSON): si
    //      Pilas se cierra, vuelve a su caja (pool.rs).
    "
    ALTER TABLE runs ADD COLUMN unread TEXT;
    ALTER TABLE runs ADD COLUMN closed_from TEXT;
    CREATE TRIGGER runs_closed AFTER UPDATE OF state ON runs WHEN new.state = 'closed' AND old.state <> 'closed' BEGIN
      UPDATE runs SET closed_from = old.state WHERE id = new.id;
    END;
    ",
];

/// Un nivel de razonamiento (`off` … `max` de Pi; Codex trae alguno más, como `ultra`): `""` = ninguno.
pub fn thinking_level(v: Option<&str>) -> R<Option<String>> {
    let Some(v) = v.map(str::trim).filter(|v| !v.is_empty()) else { return Ok(None) };
    if v.len() > 12 || !v.chars().all(|c| c.is_ascii_lowercase()) {
        return Err(format!("nivel de razonamiento desconocido: {v}"));
    }
    Ok(Some(v.to_string()))
}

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
    /// Ejecuciones a la vez; `None` = automático (sin límite propio; solo el global de Ajustes).
    pub max_parallel: Option<i64>,
    /// Razonamiento de su modelo (`None` = el del modelo). Va con `default_model`: al cambiar el modelo se borra.
    #[serde(default)]
    pub default_thinking: Option<String>,
}

const PROJECT_COLS: &str =
    "id, name, goal, folder, default_model, permission_mode, position, created_at, archived_at, max_parallel, default_thinking";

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
        max_parallel: r.get(9)?,
        default_thinking: r.get(10)?,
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
    /// 1 a 8; `0` = automático.
    pub max_parallel: Option<i64>,
    /// Otra carpeta de trabajo, que ya exista. Las ejecuciones guardan la suya (`runs.cwd`): las que ya
    /// existen terminan donde empezaron y las nuevas trabajan en esta.
    pub folder: Option<String>,
    /// Razonamiento de su modelo; `""` = el del modelo.
    pub default_thinking: Option<String>,
}

/// La carpeta que Pilas le haría a un proyecto nuevo (Proyecto nuevo la muestra mientras escribes).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewFolder {
    /// Dónde se haría: `~/Pilas` u «otra ubicación».
    pub parent: String,
    /// `None` mientras no hay nombre.
    pub path: Option<String>,
    /// El nombre que ya estaba ocupado ahí, cuando la nueva lleva « 2».
    pub taken: Option<String>,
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
    /// `work` | `planning` (F4.3: conversación de «Planifica conmigo»).
    pub kind: String,
    /// Sin memoria (M7): no usa ni guarda notas; su conversación no deja nada aprendido.
    #[serde(default)]
    pub memory_off: bool,
}

const TASK_COLS: &str = "id, project_id, title, notes, done_when, status, position, due_date, today, source, \
                         milestone_id, created_at, updated_at, done_at, kind, memory_off";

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
        kind: r.get(14)?,
        memory_off: r.get::<_, i64>(15)? != 0,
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
    /// Hito del mismo proyecto (F4).
    pub milestone_id: Option<String>,
    /// `work` (por defecto) | `planning`.
    pub kind: Option<String>,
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
    /// Mover a otro proyecto (pierde su hito, salvo que el cambio traiga uno del proyecto nuevo).
    pub project_id: Option<String>,
    /// Hito del proyecto (F4); `""` = sin hito.
    pub milestone_id: Option<String>,
    /// Sin memoria (M7).
    pub memory_off: Option<bool>,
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
    /// Incluir las tareas de las corridas de rutinas (`source = routine`): por defecto no se listan,
    /// viven en Rutinas y en su aviso hasta que se convierten en tarea.
    pub include_routine: bool,
    /// Más recientes primero (por `updated_at`) en vez del orden del tablero.
    pub recent: bool,
    pub limit: Option<i64>,
    /// Solo las que tienen hito (la Ruta pide así las hechas, F4).
    pub in_milestones: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub task_id: String,
    pub attempt: i64,
    pub state: RunState,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    pub session_file: Option<String>,
    pub cwd: String,
    pub worktree: Option<String>,
    pub base_branch: Option<String>,
    pub activity: Option<String>,
    pub plan_json: Option<String>,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub cost: f64,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub origin: String,
    pub routine_id: Option<String>,
    pub unattended: bool,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    /// Quién hace el trabajo: `None` = el modelo; `claude_code` = el modelo se lo pasa a Claude Code.
    pub via: Option<String>,
    /// Empezó sin cambios de intentos anteriores en la carpeta (el primero, o «Otro intento» desde cero).
    pub from_scratch: bool,
    /// Lo que ya llevaba la conversación al empezar esta ejecución (si continúa otra): `cost` y los
    /// tokens son de toda la conversación; lo propio es la diferencia (F2.9).
    pub cost_base: f64,
    /// Claude Code y subagentes: no salen en las cuentas de Pi.
    pub extra_cost: f64,
    pub tokens_in_base: i64,
    pub tokens_out_base: i64,
    /// Rutinas sin supervisión: lo que necesitaba permiso y se negó (queda para «Permitir y repetir»).
    pub denied: Vec<Denied>,
    /// Razonamiento elegido para este intento (`None` = el de su modelo: lo pone Pi o el CLI).
    #[serde(default)]
    pub thinking: Option<String>,
}

/// Un permiso que una rutina sin supervisión no tuvo (`key` como en engine/lib/policy.ts).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Denied {
    pub key: String,
    pub reason: String,
    pub detail: String,
}

fn denied_json(d: &[Denied]) -> Option<String> {
    if d.is_empty() {
        None
    } else {
        serde_json::to_string(d).ok()
    }
}

impl Run {
    /// Lo que costó esta ejecución: su parte de la conversación + Claude Code y subagentes.
    pub fn own_cost(&self) -> f64 {
        (self.cost - self.cost_base).max(0.0) + self.extra_cost
    }
}

/// Lo que se llevó «Eliminar» de una tarea (`Db::task_delete`), para «Deshacer».
#[derive(Debug, Clone, Default)]
pub struct TaskTrash {
    pub task_id: String,
    pub project_id: String,
    pub title: String,
    /// Por tabla, en orden de inserción: nombre, columnas y filas tal cual.
    pub tables: Vec<(String, Vec<String>, Vec<Vec<rusqlite::types::Value>>)>,
    pub run_ids: Vec<String>,
    pub session_files: Vec<PathBuf>,
    /// Archivos que sus intentos cambiaron (los cambios se quedan en la carpeta).
    pub changed_files: usize,
}

const RUN_COLS: &str = "id, task_id, attempt, state, model, permission_mode, session_file, cwd, worktree, base_branch, \
                        activity, plan_json, tokens_in, tokens_out, cost, summary, error, origin, routine_id, unattended, \
                        created_at, started_at, ended_at, via, from_scratch, cost_base, extra_cost, tokens_in_base, tokens_out_base, \
                        denied, thinking";

/// Costo propio de una ejecución en SQL (igual que `Run::own_cost`).
const OWN_COST_SQL: &str = "(MAX(r.cost - r.cost_base, 0) + r.extra_cost)";

fn run_row(r: &Row) -> rusqlite::Result<Run> {
    Ok(Run {
        id: r.get(0)?,
        task_id: r.get(1)?,
        attempt: r.get(2)?,
        state: r.get(3)?,
        model: r.get(4)?,
        permission_mode: r.get(5)?,
        session_file: r.get(6)?,
        cwd: r.get(7)?,
        worktree: r.get(8)?,
        base_branch: r.get(9)?,
        activity: r.get(10)?,
        plan_json: r.get(11)?,
        tokens_in: r.get(12)?,
        tokens_out: r.get(13)?,
        cost: r.get(14)?,
        summary: r.get(15)?,
        error: r.get(16)?,
        origin: r.get(17)?,
        routine_id: r.get(18)?,
        unattended: r.get::<_, i64>(19)? != 0,
        created_at: r.get(20)?,
        started_at: r.get(21)?,
        ended_at: r.get(22)?,
        via: r.get(23)?,
        from_scratch: r.get::<_, i64>(24)? != 0,
        cost_base: r.get(25)?,
        extra_cost: r.get(26)?,
        tokens_in_base: r.get(27)?,
        tokens_out_base: r.get(28)?,
        denied: r.get::<_, Option<String>>(29)?.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default(),
        thinking: r.get(30)?,
    })
}

/// Una tarea cuyo chat dice lo buscado (Ctrl+K › En conversaciones).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationHit {
    pub task_id: String,
    pub title: String,
    pub project_id: String,
    /// Quién lo dijo: `user` | `assistant`.
    pub role: String,
    pub at: Option<i64>,
    /// El pedazo del mensaje donde aparece.
    pub snippet: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NewRun {
    pub task_id: String,
    /// Por defecto, la carpeta del proyecto.
    pub cwd: Option<String>,
    /// `proveedor/id`; por defecto, el del proyecto (o el de Pi).
    pub model: Option<String>,
    /// `seguro` | `estricto` | `auto`; por defecto, el del proyecto (o el global).
    pub permission_mode: Option<String>,
    /// Continuar esta conversación (p. ej. una tarea ya hecha o importada) en vez de empezar una.
    pub session_file: Option<String>,
    /// `user` (por defecto) | `routine` | `chat` (la empezó otra conversación: operate.rs).
    pub origin: Option<String>,
    /// `claude_code`: el modelo le pasa el trabajo a Claude Code (F2.7).
    pub via: Option<String>,
    /// Lo decide Rust al crearla (no la ventana): no hay cambios de intentos anteriores aplicados.
    #[serde(skip)]
    pub from_scratch: bool,
    /// Razonamiento (`off` … `max`); sin él, el del proyecto si el modelo es el del proyecto, si no el del modelo.
    pub thinking: Option<String>,
    /// Corrida de una rutina (scheduler.rs): solo Rust la crea así.
    #[serde(skip)]
    pub routine_id: Option<String>,
    #[serde(skip)]
    pub unattended: bool,
}

/// Quién puede hacer el trabajo de una ejecución además del modelo.
pub const VIAS: [&str; 1] = ["claude_code"];

/// Inicio › «Mientras no estabas» (F2.9).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AwaySummary {
    /// Terminaron su turno y esperan revisión.
    pub done: i64,
    pub failed: i64,
    /// Corridas de rutinas que terminaron (su resultado está en su aviso).
    pub routines: i64,
    /// Preguntas y permisos que llegaron y siguen sin respuesta.
    pub waiting: i64,
    /// Lo que costaron las ejecuciones que terminaron en ese lapso.
    pub cost: f64,
    /// Las que terminaron (hasta 6, las más recientes primero).
    pub tasks: Vec<AwayTask>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AwayTask {
    pub task_id: String,
    pub title: String,
    pub failed: bool,
}

/// Gasto de un proyecto (Ajustes › Gasto, Proyecto).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCost {
    pub project_id: String,
    pub name: String,
    pub total: f64,
    /// Desde la fecha pedida (p. ej. el inicio del mes).
    pub since: f64,
    pub runs: i64,
}

/// Campos que el pool actualiza mientras la ejecución avanza (`None` = no tocar).
#[derive(Clone, Debug, Default)]
pub struct RunPatch {
    pub activity: Option<Option<String>>,
    pub session_file: Option<String>,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    pub tokens: Option<(i64, i64)>,
    pub cost: Option<f64>,
    pub summary: Option<String>,
    pub error: Option<Option<String>>,
    /// Plan de la ejecución (`{steps, done}` en JSON; F2.8, herramienta `task_plan`).
    pub plan_json: Option<Option<String>>,
    /// Razonamiento del intento; `Some(None)` = volver al del modelo.
    pub thinking: Option<Option<String>>,
}

// ─────────────────────────── Rutinas (F3) ───────────────────────────

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Routine {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub prompt: String,
    /// Cron de 5 campos, hora local.
    pub schedule: String,
    /// Lo que escribiste («cada lunes a las 9»).
    pub schedule_text: String,
    pub enabled: bool,
    /// Sin supervisión: `mirar` (solo mirar, por defecto) | `seguro`.
    pub permission: String,
    /// `inbox` (aviso en Inicio) | `file` (aviso + archivo en la carpeta del proyecto).
    pub output: String,
    /// Si la PC estaba apagada a la hora: `once` (corre una vez al abrir) | `skip`.
    pub missed: String,
    pub model: Option<String>,
    /// Permisos que diste con «Permitir y repetir» (claves de engine/lib/policy.ts).
    pub allowed: Vec<String>,
    pub last_run_at: Option<i64>,
    pub next_run_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    /// `prompt` (lo que escribiste) | `review`: la revisión semanal (F4.4), a la que Pilas le agrega la
    /// semana de cada proyecto y su ruta; propone cambios con `plan_propose`.
    pub kind: String,
    /// Razonamiento de su modelo (`None` = el del modelo).
    pub thinking: Option<String>,
}

const ROUTINE_COLS: &str = "id, project_id, title, prompt, schedule, schedule_text, enabled, permission, output, missed, model, \
                            allowed, last_run_at, next_run_at, created_at, updated_at, deleted_at, kind, thinking";

fn routine_row(r: &Row) -> rusqlite::Result<Routine> {
    Ok(Routine {
        id: r.get(0)?,
        project_id: r.get(1)?,
        title: r.get(2)?,
        prompt: r.get(3)?,
        schedule: r.get(4)?,
        schedule_text: r.get(5)?,
        enabled: r.get::<_, i64>(6)? != 0,
        permission: r.get(7)?,
        output: r.get(8)?,
        missed: r.get(9)?,
        model: r.get(10)?,
        allowed: serde_json::from_str(&r.get::<_, String>(11)?).unwrap_or_default(),
        last_run_at: r.get(12)?,
        next_run_at: r.get(13)?,
        created_at: r.get(14)?,
        updated_at: r.get(15)?,
        deleted_at: r.get(16)?,
        kind: r.get(17)?,
        thinking: r.get(18)?,
    })
}

fn get_routine(conn: &Connection, id: &str) -> R<Option<Routine>> {
    conn.query_row(&format!("SELECT {ROUTINE_COLS} FROM routines WHERE id = ?1"), [id], routine_row).optional().map_err(err)
}

/// Crear (sin `id`) o cambiar una rutina. El horario (`schedule`) ya viene validado por schedule.rs.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RoutineInput {
    pub id: Option<String>,
    /// Sin proyecto = General.
    pub project_id: Option<String>,
    pub title: String,
    pub prompt: String,
    pub schedule: String,
    pub schedule_text: String,
    pub enabled: Option<bool>,
    pub permission: Option<String>,
    pub output: Option<String>,
    pub missed: Option<String>,
    pub model: Option<String>,
    /// Solo al crearla: `prompt` (por defecto) | `review` (revisión semanal).
    pub kind: Option<String>,
    /// Razonamiento de su modelo; `None`/`""` = el del modelo.
    pub thinking: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub id: String,
    pub kind: String,
    pub project_id: Option<String>,
    pub task_id: Option<String>,
    pub run_id: Option<String>,
    pub title: String,
    pub body: String,
    pub payload: Option<String>,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
    pub resolution: Option<String>,
}

const INBOX_COLS: &str = "id, kind, project_id, task_id, run_id, title, body, payload, created_at, resolved_at, resolution";

fn inbox_row(r: &Row) -> rusqlite::Result<InboxItem> {
    Ok(InboxItem {
        id: r.get(0)?,
        kind: r.get(1)?,
        project_id: r.get(2)?,
        task_id: r.get(3)?,
        run_id: r.get(4)?,
        title: r.get(5)?,
        body: r.get(6)?,
        payload: r.get(7)?,
        created_at: r.get(8)?,
        resolved_at: r.get(9)?,
        resolution: r.get(10)?,
    })
}

/// Uso de un modelo (Equipo › Modelos).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    pub model: String,
    pub tasks: i64,
    pub last: i64,
}

/// Aviso nuevo para "Necesita tu atención". Lo crea el pool desde una ejecución.
#[derive(Clone, Debug, Default)]
pub struct NewInbox {
    /// `permission` | `question` | `review` | `failure` | `routine` | `info`
    pub kind: String,
    pub run_id: Option<String>,
    pub title: String,
    pub body: String,
    pub payload: Option<serde_json::Value>,
}

// ─────────────────────────── Base ───────────────────────────

/// Un chat de Telegram emparejado (telegram.rs): lo que escribe entra como conversación de `project_id`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TgChat {
    pub chat_id: i64,
    /// Quién lo emparejó; un mensaje de otro usuario en ese chat no se atiende.
    pub user_id: i64,
    /// Siempre lleva uno (General = `GENERAL`).
    pub project_id: String,
    /// La conversación abierta del chat; `None`: la siguiente frase abre una tarea nueva.
    pub run_id: Option<String>,
    pub first_name: String,
    pub created_at: i64,
}

fn tg_chat_row(r: &Row) -> rusqlite::Result<TgChat> {
    Ok(TgChat { chat_id: r.get(0)?, user_id: r.get(1)?, project_id: r.get(2)?, run_id: r.get(3)?, first_name: r.get(4)?, created_at: r.get(5)? })
}

#[derive(Clone, Debug)]
pub struct Paths {
    /// Donde viven las carpetas de proyectos que no traen una propia (`~/Pilas`).
    pub projects_dir: PathBuf,
    /// `None` = sin respaldos (pruebas en memoria).
    pub backups_dir: Option<PathBuf>,
}

pub struct Db {
    conn: Mutex<Connection>,
    file: PathBuf,
    paths: Paths,
}

impl Db {
    /// `~/.pilas/pilas.db`, proyectos en `~/Pilas`, respaldos en `~/.pilas/backups`.
    /// Overrides: `PILAS_DB` (sus respaldos van junto a ella, nunca a los reales), `PILAS_PROJECTS_DIR`.
    pub fn open_default() -> R<Db> {
        let home = dirs::home_dir().ok_or("no encontré la carpeta de usuario")?;
        let pilas = home.join(".pilas");
        let custom = std::env::var_os("PILAS_DB").map(PathBuf::from);
        let backups_dir = match &custom {
            Some(f) => f.parent().map(|d| d.join("backups")).unwrap_or_else(|| PathBuf::from("backups")),
            None => pilas.join("backups"),
        };
        let db_file = custom.unwrap_or_else(|| pilas.join("pilas.db"));
        let projects_dir =
            std::env::var_os("PILAS_PROJECTS_DIR").map(PathBuf::from).unwrap_or_else(|| home.join("Pilas"));
        Db::open(&db_file, Paths { projects_dir, backups_dir: Some(backups_dir) })
    }

    pub fn open(file: &Path, paths: Paths) -> R<Db> {
        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
        }
        let conn = Connection::open(file).map_err(|e| format!("no pude abrir {}: {e}", file.display()))?;
        Db::init(conn, file, paths)
    }

    #[cfg(test)]
    pub fn open_in_memory(paths: Paths) -> R<Db> {
        Db::init(Connection::open_in_memory().map_err(err)?, Path::new(":memory:"), paths)
    }

    fn init(mut conn: Connection, file: &Path, paths: Paths) -> R<Db> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;",
        )
        .map_err(err)?;
        migrate(&mut conn, paths.backups_dir.as_deref())?;
        let db = Db { conn: Mutex::new(conn), file: file.to_path_buf(), paths };
        db.ensure_general()?;
        Ok(db)
    }

    pub(crate) fn lock(&self) -> MutexGuard<'_, Connection> {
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
        self.backup_of(chrono::Local::now().date_naive())
    }

    fn backup_of(&self, day: impl std::fmt::Display) -> R<Option<PathBuf>> {
        let Some(dir) = &self.paths.backups_dir else { return Ok(None) };
        let name = format!("{DAILY}{day}.db");
        if dir.join(&name).exists() {
            return Ok(None);
        }
        // Con su propia conexión: se hace a cualquier hora, y quien use la base mientras tanto no espera.
        let made = Connection::open_with_flags(&self.file, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
            .map_err(err)
            .and_then(|conn| copy_base(&conn, dir, &name))
            .map_err(|e| format!("respaldo fallido: {e}"))?;
        prune_backups(dir, DAILY, BACKUPS_KEPT)?;
        Ok(Some(made))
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

    /// Sin carpeta: crea `~/Pilas/<Nombre>` (con sufijo si esa ya es de otro proyecto o tiene algo).
    pub fn project_create(&self, name: &str, goal: &str, folder: Option<&str>) -> R<Project> {
        self.project_create_in(name, goal, folder, None)
    }

    /// Proyecto nuevo. Con `folder` trabaja en esa carpeta (que ya existe y no es de otro proyecto); sin
    /// ella, Pilas le hace una con su nombre dentro de `parent` (o de `~/Pilas`): la primera libre de
    /// `new_project_dir`, la misma que mostró `project_folder_preview`.
    pub fn project_create_in(&self, name: &str, goal: &str, folder: Option<&str>, parent: Option<&str>) -> R<Project> {
        let name = clean_line(name);
        if name.is_empty() {
            return Err("el proyecto necesita un nombre".into());
        }
        if name.chars().count() > 80 {
            return Err("el nombre del proyecto es muy largo (máx. 80 caracteres)".into());
        }
        let parent = self.parent_dir(parent)?;
        let conn = self.lock();
        let folder = match folder.map(str::trim).filter(|f| !f.is_empty()) {
            Some(f) => existing_dir(f)?,
            None => {
                let (dir, _) = new_project_dir(&conn, &parent, &name)?;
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
            max_parallel: None,
            default_thinking: None,
        };
        conn.execute(
            &format!("INSERT INTO projects ({PROJECT_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)"),
            params![p.id, p.name, p.goal, p.folder, p.default_model, p.permission_mode, p.position, p.created_at, p.archived_at, p.max_parallel, p.default_thinking],
        )
        .map_err(err)?;
        Ok(p)
    }

    /// La carpeta que tendría un proyecto nuevo con ese nombre, sin crearla.
    pub fn project_folder_preview(&self, name: &str, parent: Option<&str>) -> R<NewFolder> {
        let parent = self.parent_dir(parent)?;
        let shown = path_string(&std::path::absolute(&parent).unwrap_or_else(|_| parent.clone()));
        let name = clean_line(name);
        if name.is_empty() {
            return Ok(NewFolder { parent: shown, path: None, taken: None });
        }
        let (dir, taken) = new_project_dir(&self.lock(), &parent, &name)?;
        Ok(NewFolder { parent: shown, path: Some(path_string(&dir)), taken })
    }

    /// Dónde se hacen las carpetas de los proyectos nuevos: la elegida (que ya exista) o `~/Pilas`.
    fn parent_dir(&self, parent: Option<&str>) -> R<PathBuf> {
        match parent.map(str::trim).filter(|p| !p.is_empty()) {
            Some(p) => Ok(PathBuf::from(existing_dir(p)?)),
            None => Ok(self.paths.projects_dir.clone()),
        }
    }

    /// `~/Pilas` (o `PILAS_PROJECTS_DIR`): ahí viven las carpetas que Pilas hace.
    pub fn projects_dir(&self) -> &Path {
        &self.paths.projects_dir
    }

    /// Deshacer «proyecto nuevo» o «abrir carpeta»: lo quita mientras no tenga nada (tareas, avisos,
    /// rutinas, ruta ni propuestas); con algo, lo que toca es archivarlo. La carpeta no se toca aquí.
    pub fn project_discard(&self, id: &str) -> R<Project> {
        if id == GENERAL {
            return Err("el proyecto General no se puede quitar".into());
        }
        let conn = self.lock();
        let p = get_project(&conn, id)?.ok_or("el proyecto no existe")?;
        let used: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM tasks WHERE project_id = ?1) OR EXISTS(SELECT 1 FROM inbox WHERE project_id = ?1) \
                 OR EXISTS(SELECT 1 FROM routines WHERE project_id = ?1) OR EXISTS(SELECT 1 FROM milestones WHERE project_id = ?1) \
                 OR EXISTS(SELECT 1 FROM proposals WHERE project_id = ?1)",
                [id],
                |r| r.get(0),
            )
            .map_err(err)?;
        if used {
            return Err(format!("«{}» ya tiene trabajo: archívalo en lugar de quitarlo", p.name));
        }
        conn.execute("DELETE FROM projects WHERE id = ?1", [id]).map_err(err)?;
        Ok(p)
    }

    pub fn project_update(&self, id: &str, patch: &ProjectPatch) -> R<Project> {
        let conn = self.lock();
        let mut p = get_project(&conn, id)?.ok_or("el proyecto no existe")?;
        if let Some(folder) = &patch.folder {
            if p.id == GENERAL {
                return Err("la carpeta de General no se cambia".into());
            }
            let folder = existing_dir(folder.trim())?;
            if let Some(other) = folder_owner(&conn, Path::new(&folder))?.filter(|o| o.id != p.id) {
                let archived = if other.archived_at.is_some() { " (archivado)" } else { "" };
                return Err(format!("esa carpeta ya es del proyecto «{}»{archived}", other.name));
            }
            p.folder = folder;
        }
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
            let m = Some(m.trim().to_string()).filter(|m| !m.is_empty());
            // El nivel era de ese modelo: con otro, vuelve al del modelo nuevo (salvo que venga uno).
            if m != p.default_model {
                p.default_thinking = None;
            }
            p.default_model = m;
        }
        if let Some(t) = &patch.default_thinking {
            p.default_thinking = thinking_level(Some(t))?;
        }
        if let Some(mode) = &patch.permission_mode {
            let mode = mode.trim();
            if !mode.is_empty() && !["seguro", "estricto", "auto", "mirar"].contains(&mode) {
                return Err(format!("modo de permisos desconocido: {mode}"));
            }
            p.permission_mode = Some(mode.to_string()).filter(|m| !m.is_empty());
        }
        if let Some(pos) = patch.position {
            p.position = pos;
        }
        if let Some(n) = patch.max_parallel {
            if !(0..=8).contains(&n) {
                return Err("a la vez: de 1 a 8 (0 = automático)".into());
            }
            p.max_parallel = Some(n).filter(|n| *n > 0);
        }
        conn.execute(
            "UPDATE projects SET name = ?2, goal = ?3, default_model = ?4, permission_mode = ?5, position = ?6, max_parallel = ?7, folder = ?8, default_thinking = ?9 WHERE id = ?1",
            params![p.id, p.name, p.goal, p.default_model, p.permission_mode, p.position, p.max_parallel, p.folder, p.default_thinking],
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
        // Buscar (F4.5): el índice de texto completo (sin acentos ni mayúsculas, cada palabra como
        // prefijo y en cualquier orden, también en notas y «hecho cuando»), ordenado por relevancia
        // (el título pesa más); también lo que contenga el texto tal cual («xaca» → Oaxaca).
        let query = f.query.as_deref().map(str::trim).filter(|q| !q.is_empty());
        let fts = query.and_then(fts_query);
        let mut sql = format!("SELECT {TASK_COLS} FROM tasks");
        let mut args: Vec<Value> = Vec::new();
        if let Some(m) = &fts {
            sql.push_str(
                " LEFT JOIN (SELECT rowid AS fts_row, bm25(tasks_fts, 10.0, 3.0, 2.0) AS fts_rank FROM tasks_fts WHERE tasks_fts MATCH ?) \
                 ON fts_row = tasks.rowid",
            );
            args.push(m.clone().into());
        }
        sql.push_str(" WHERE 1 = 1");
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
        if !f.include_routine {
            sql.push_str(" AND source <> 'routine'");
        }
        if f.in_milestones {
            sql.push_str(" AND milestone_id IS NOT NULL");
        }
        if let Some(day) = &f.today {
            sql.push_str(" AND status NOT IN ('done', 'archived') AND (today = 1 OR (due_date IS NOT NULL AND due_date <= ?))");
            args.push(day.clone().into());
        }
        if let Some(q) = query {
            let pattern = format!("%{}%", escape_like(q));
            sql.push_str(if fts.is_some() {
                " AND (fts_row IS NOT NULL OR title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\')"
            } else {
                " AND (title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\')"
            });
            args.push(pattern.clone().into());
            args.push(pattern.into());
        }
        sql.push_str(if fts.is_some() {
            " ORDER BY fts_row IS NULL, fts_rank, updated_at DESC"
        } else if f.recent {
            " ORDER BY updated_at DESC, created_at DESC"
        } else {
            " ORDER BY CASE status WHEN 'doing' THEN 0 WHEN 'review' THEN 1 WHEN 'next' THEN 2 \
             WHEN 'backlog' THEN 3 WHEN 'done' THEN 4 ELSE 5 END, position, created_at"
        });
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
        let kind = input.kind.clone().unwrap_or_else(|| "work".into());
        // `planning`: «Planifica conmigo» (F4.3); `review`: corrida de la revisión semanal (F4.4).
        if !["work", "planning", "review"].contains(&kind.as_str()) {
            return Err(format!("tipo de tarea desconocido: {kind}"));
        }
        let project_id = input.project_id.clone().unwrap_or_else(|| GENERAL.into());
        let conn = self.lock();
        let project = get_project(&conn, &project_id)?.ok_or("el proyecto no existe")?;
        if project.archived_at.is_some() {
            return Err(format!("el proyecto «{}» está archivado", project.name));
        }
        let milestone_id = match input.milestone_id.as_deref().filter(|m| !m.is_empty()) {
            Some(m) => Some(crate::roadmap::check_milestone(&conn, m, &project.id)?),
            None => None,
        };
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
            milestone_id,
            created_at: now,
            updated_at: now,
            done_at: None,
            kind,
            memory_off: false,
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
            // Los hitos son de su proyecto.
            t.milestone_id = None;
        }
        if let Some(m) = &patch.milestone_id {
            t.milestone_id = match m.trim() {
                "" => None,
                m => Some(crate::roadmap::check_milestone(&conn, m, &t.project_id)?),
            };
        }
        if let Some(off) = patch.memory_off {
            t.memory_off = off;
        }
        t.updated_at = now_ms();
        conn.execute(
            "UPDATE tasks SET title = ?2, notes = ?3, done_when = ?4, due_date = ?5, today = ?6, \
             project_id = ?7, position = ?8, updated_at = ?9, milestone_id = ?10, memory_off = ?11 WHERE id = ?1",
            params![
                t.id, t.title, t.notes, t.done_when, t.due_date, t.today as i64, t.project_id, t.position, t.updated_at,
                t.milestone_id, t.memory_off as i64
            ],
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
        let t = apply_task_event(&tx, id, ev, position)?;
        tx.commit().map_err(err)?;
        Ok(t)
    }

    // ─────────────────────── Ejecuciones ───────────────────────

    /// Crea la ejecución en cola y pone la tarea "en curso" (reglas de model.rs), todo junto.
    pub fn run_create(&self, input: &NewRun) -> R<(Run, Task)> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let task = get_task(&tx, &input.task_id)?.ok_or("la tarea no existe")?;
        let project = get_project(&tx, &task.project_id)?.ok_or("el proyecto de la tarea no existe")?;
        if project.archived_at.is_some() {
            return Err(format!("el proyecto «{}» está archivado", project.name));
        }
        if has_active_run(&tx, &task.id)? {
            return Err("la tarea ya tiene una ejecución en curso".into());
        }
        let cwd = match input.cwd.as_deref().map(str::trim).filter(|c| !c.is_empty()) {
            Some(c) => c.to_string(),
            None => project.folder.clone(),
        };
        if !Path::new(&cwd).is_dir() {
            return Err(format!("la carpeta de trabajo no existe: {cwd}"));
        }
        let permission_mode = input.permission_mode.clone().or(project.permission_mode.clone()).filter(|m| !m.is_empty());
        if let Some(m) = &permission_mode {
            if !["seguro", "estricto", "auto", "mirar"].contains(&m.as_str()) {
                return Err(format!("modo de permisos desconocido: {m}"));
            }
        }
        let origin = input.origin.clone().unwrap_or_else(|| "user".into());
        if !["user", "routine", "chat"].contains(&origin.as_str()) {
            return Err(format!("origen desconocido: {origin}"));
        }
        let via = input.via.clone().filter(|v| !v.is_empty());
        if let Some(v) = via.as_deref().filter(|v| !VIAS.contains(v)) {
            return Err(format!("no sé hacer un intento con «{v}»"));
        }
        let attempt: i64 = tx
            .query_row("SELECT COALESCE(MAX(attempt), 0) + 1 FROM runs WHERE task_id = ?1", [&task.id], |r| r.get(0))
            .map_err(err)?;
        let model = input.model.clone().or(project.default_model.clone()).filter(|m| !m.is_empty());
        // El nivel del proyecto es de SU modelo: solo vale si la ejecución usa ese modelo.
        let thinking = match thinking_level(input.thinking.as_deref())? {
            Some(t) => Some(t),
            None if model.is_some() && model == project.default_model => project.default_thinking.clone(),
            None => None,
        };
        let run = Run {
            id: new_id("r"),
            task_id: task.id.clone(),
            attempt,
            state: RunState::Queued,
            model,
            permission_mode,
            session_file: input.session_file.clone().filter(|s| !s.trim().is_empty()),
            cwd,
            worktree: None,
            base_branch: None,
            activity: None,
            plan_json: None,
            tokens_in: 0,
            tokens_out: 0,
            cost: 0.0,
            summary: None,
            error: None,
            origin,
            routine_id: input.routine_id.clone(),
            unattended: input.unattended,
            created_at: now_ms(),
            started_at: None,
            ended_at: None,
            via,
            from_scratch: input.from_scratch || attempt == 1,
            cost_base: 0.0,
            extra_cost: 0.0,
            tokens_in_base: 0,
            tokens_out_base: 0,
            denied: Vec::new(),
            thinking,
        };
        insert_run(&tx, &run)?;
        let task = apply_task_event(&tx, &task.id, TaskEvent::RunStarted, None)?;
        tx.commit().map_err(err)?;
        Ok((run, task))
    }

    pub fn run_get(&self, id: &str) -> R<Option<Run>> {
        get_run(&self.lock(), id)
    }

    pub fn runs_for_task(&self, task_id: &str) -> R<Vec<Run>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(&format!("SELECT {RUN_COLS} FROM runs WHERE task_id = ?1 ORDER BY attempt")).map_err(err)?;
        let rows = stmt.query_map([task_id], run_row).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    pub fn runs_in_states(&self, states: &[RunState]) -> R<Vec<Run>> {
        if states.is_empty() {
            return Ok(vec![]);
        }
        let conn = self.lock();
        let sql = format!(
            "SELECT {RUN_COLS} FROM runs WHERE state IN ({}) ORDER BY created_at",
            vec!["?"; states.len()].join(", ")
        );
        let mut stmt = conn.prepare(&sql).map_err(err)?;
        let rows = stmt.query_map(params_from_iter(states.iter()), run_row).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    /// Ejecuciones que ya no trabajan, con conversación, terminadas desde `since` (ms): las más
    /// recientes primero. La puesta al día de las retrospectivas al abrir Pilas (retro.rs).
    pub fn runs_finished_since(&self, since: i64, limit: usize) -> R<Vec<Run>> {
        let conn = self.lock();
        let sql = format!(
            "SELECT {RUN_COLS} FROM runs WHERE session_file IS NOT NULL AND ended_at >= ?1 AND state NOT IN ({}) \
             ORDER BY ended_at DESC LIMIT ?2",
            RunState::active_sql_list()
        );
        let mut stmt = conn.prepare(&sql).map_err(err)?;
        let rows = stmt.query_map(params![since, limit as i64], run_row).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    /// La ejecución de una conversación (la más reciente, si la retomó otra).
    pub fn run_of_session(&self, session_file: &str) -> R<Option<String>> {
        self.lock()
            .query_row("SELECT id FROM runs WHERE session_file = ?1 ORDER BY created_at DESC LIMIT 1", [session_file], |r| r.get(0))
            .optional()
            .map_err(err)
    }

    /// (archivo de sesión, tarea, título) de las ejecuciones con sesión: de un proyecto o de todos.
    /// Sirve para ubicar las retrospectivas (que se guardan por archivo de sesión).
    pub fn session_tasks(&self, project_id: Option<&str>) -> R<Vec<(String, String, String)>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT r.session_file, t.id, t.title FROM runs r JOIN tasks t ON t.id = r.task_id \
                 WHERE r.session_file IS NOT NULL AND (?1 IS NULL OR t.project_id = ?1)",
            )
            .map_err(err)?;
        let rows = stmt.query_map(params![project_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    /// Aplica un evento a la ejecución (reglas de model.rs) y sus efectos en la tarea:
    /// terminar el turno → tarea en revisión; continuar → tarea en curso.
    /// Devuelve la ejecución y, si cambió, la tarea.
    pub fn run_apply(&self, id: &str, ev: RunEvent) -> R<(Run, Option<Task>)> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let run = get_run(&tx, id)?.ok_or("la ejecución no existe")?;
        let to = run_transition(run.state, ev).map_err(|e| e.to_string())?;
        let now = now_ms();
        let started_at = if to == RunState::Working { run.started_at.or(Some(now)) } else { run.started_at };
        let ended_at = match to {
            RunState::Review | RunState::Failed | RunState::Stopped | RunState::Closed => Some(now),
            s if s.is_active() => None,
            _ => run.ended_at,
        };
        tx.execute(
            "UPDATE runs SET state = ?2, started_at = ?3, ended_at = ?4 WHERE id = ?1",
            params![id, to, started_at, ended_at],
        )
        .map_err(err)?;
        let task_event = match ev {
            RunEvent::TurnEnded => Some(TaskEvent::RunReachedReview),
            // Retomó por su cuenta: la tarea vuelve a «haciendo» (como al empezar una ejecución).
            RunEvent::SelfStarted => Some(TaskEvent::RunStarted),
            // Escribirle a una ejecución en revisión = pedir cambios (misma conversación).
            RunEvent::Continue => match get_task(&tx, &run.task_id)?.map(|t| t.status) {
                Some(TaskStatus::Review) => Some(TaskEvent::RequestChanges),
                _ => Some(TaskEvent::RunStarted),
            },
            _ => None,
        };
        let task = match task_event {
            Some(te) => Some(apply_task_event(&tx, &run.task_id, te, None)?),
            None => None,
        };
        let run = get_run(&tx, id)?.ok_or("la ejecución no existe")?;
        tx.commit().map_err(err)?;
        Ok((run, task))
    }

    /// Cierra la ejecución y aplica a la tarea `Accept` (→ hecha) o `Discard` (→ siguiente), juntas.
    pub fn run_close(&self, run_id: &str, task_event: TaskEvent) -> R<(Run, Task)> {
        if !matches!(task_event, TaskEvent::Accept | TaskEvent::Discard) {
            return Err("cerrar una ejecución solo acepta o descarta".into());
        }
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let run = get_run(&tx, run_id)?.ok_or("la ejecución no existe")?;
        let to = run_transition(run.state, RunEvent::Close).map_err(|e| e.to_string())?;
        tx.execute("UPDATE runs SET state = ?2, ended_at = ?3 WHERE id = ?1", params![run_id, to, run.ended_at.unwrap_or_else(now_ms)])
            .map_err(err)?;
        let task = apply_task_event(&tx, &run.task_id, task_event, None)?;
        let run = get_run(&tx, run_id)?.ok_or("la ejecución no existe")?;
        tx.commit().map_err(err)?;
        Ok((run, task))
    }

    /// Deshacer el cierre: la ejecución vuelve a como estaba y su tarea, de hecha a donde le toca, juntas. Lo cerrado antes
    /// de la migración 12 no dice cómo estaba: a revisión. Solo el último intento de la tarea (si ya hay otro, no hay nada
    /// que deshacer). `position`: el lugar que tenía en su columna; sin él, al final.
    pub fn run_reopen(&self, run_id: &str, position: Option<f64>) -> R<(Run, Task)> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let run = get_run(&tx, run_id)?.ok_or("la ejecución no existe")?;
        let last: Option<String> = tx
            .query_row("SELECT id FROM runs WHERE task_id = ?1 ORDER BY attempt DESC LIMIT 1", [&run.task_id], |r| r.get(0))
            .optional()
            .map_err(err)?;
        if last.as_deref() != Some(run_id) {
            return Err("la tarea ya tiene otro intento".into());
        }
        let was: Option<RunState> = tx.query_row("SELECT closed_from FROM runs WHERE id = ?1", [run_id], |r| r.get(0)).map_err(err)?;
        let to = run_transition(run.state, RunEvent::Reopen { was: was.unwrap_or(RunState::Review) }).map_err(|e| e.to_string())?;
        tx.execute("UPDATE runs SET state = ?2 WHERE id = ?1", params![run_id, to]).map_err(err)?;
        let task = apply_task_event(&tx, &run.task_id, TaskEvent::Reopen { delivered: to == RunState::Review }, position)?;
        let run = get_run(&tx, run_id)?.ok_or("la ejecución no existe")?;
        tx.commit().map_err(err)?;
        Ok((run, task))
    }

    /// Cierra una ejecución terminada (revisión, falló, detenida) sin tocar su tarea: cuando el
    /// usuario mueve la tarea a mano, su plan manda.
    pub fn run_close_only(&self, run_id: &str) -> R<Run> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let run = get_run(&tx, run_id)?.ok_or("la ejecución no existe")?;
        let to = run_transition(run.state, RunEvent::Close).map_err(|e| e.to_string())?;
        tx.execute("UPDATE runs SET state = ?2, ended_at = ?3 WHERE id = ?1", params![run_id, to, run.ended_at.unwrap_or_else(now_ms)])
            .map_err(err)?;
        let run = get_run(&tx, run_id)?.ok_or("la ejecución no existe")?;
        tx.commit().map_err(err)?;
        Ok(run)
    }

    /// Otro intento: cierra las ejecuciones terminadas de la tarea (revisión, falló, detenida) y
    /// marca la tarea con `NewAttempt`. Después se crea la ejecución nueva con `run_create`.
    pub fn task_new_attempt(&self, task_id: &str) -> R<Task> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let task = apply_task_event(&tx, task_id, TaskEvent::NewAttempt, None)?;
        tx.execute(
            "UPDATE runs SET state = 'closed', ended_at = COALESCE(ended_at, ?2) WHERE task_id = ?1 AND state IN ('review', 'failed', 'stopped')",
            params![task_id, now_ms()],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(task)
    }

    /// Lo que le escribiste a una ejecución y todavía no lee. No va en `Run`: solo sirve si Pilas se cierra (pool.rs). Si se va
    /// la luz, la base puede perder sus últimos segundos (`synchronous = NORMAL`); esto se asienta en el disco al guardarlo.
    pub fn run_keep_unread(&self, id: &str, texts: &[String]) -> R<()> {
        let json = Some(texts).filter(|t| !t.is_empty()).and_then(|t| serde_json::to_string(t).ok());
        let conn = self.lock();
        conn.execute_batch("PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;").map_err(err)?;
        let saved = conn.execute("UPDATE runs SET unread = ?2 WHERE id = ?1 AND unread IS NOT ?2", params![id, json]);
        conn.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA fullfsync = OFF;").map_err(err)?;
        saved.map(drop).map_err(err)
    }

    /// Lo que quedó sin leer la vez anterior, por ejecución.
    pub fn runs_unread(&self) -> R<HashMap<String, Vec<String>>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT id, unread FROM runs WHERE unread IS NOT NULL").map_err(err)?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get::<_, String>(1)?))).map_err(err)?.collect::<rusqlite::Result<Vec<_>>>().map_err(err)?;
        Ok(rows.into_iter().map(|(id, texts)| (id, serde_json::from_str(&texts).unwrap_or_default())).collect())
    }

    pub fn run_update(&self, id: &str, p: &RunPatch) -> R<Run> {
        let conn = self.lock();
        let mut run = get_run(&conn, id)?.ok_or("la ejecución no existe")?;
        if let Some(a) = &p.activity {
            run.activity = a.clone();
        }
        if let Some(s) = &p.session_file {
            run.session_file = Some(s.clone());
        }
        if let Some(m) = &p.model {
            run.model = Some(m.clone());
        }
        if let Some(m) = &p.permission_mode {
            run.permission_mode = Some(m.clone());
        }
        if let Some((i, o)) = p.tokens {
            run.tokens_in = i;
            run.tokens_out = o;
        }
        if let Some(c) = p.cost {
            run.cost = c;
        }
        if let Some(s) = &p.summary {
            run.summary = Some(s.clone());
        }
        if let Some(e) = &p.error {
            run.error = e.clone();
        }
        if let Some(plan) = &p.plan_json {
            run.plan_json = plan.clone();
        }
        if let Some(t) = &p.thinking {
            run.thinking = thinking_level(t.as_deref())?;
        }
        conn.execute(
            "UPDATE runs SET activity = ?2, session_file = ?3, model = ?4, tokens_in = ?5, tokens_out = ?6, \
             cost = ?7, summary = ?8, error = ?9, permission_mode = ?10, plan_json = ?11, thinking = ?12 WHERE id = ?1",
            params![id, run.activity, run.session_file, run.model, run.tokens_in, run.tokens_out, run.cost, run.summary, run.error, run.permission_mode, run.plan_json, run.thinking],
        )
        .map_err(err)?;
        Ok(run)
    }

    /// Lo que ya llevaba la conversación al empezar esta ejecución (continúa otra; lo mide el pool).
    pub fn run_set_base(&self, id: &str, cost: f64, tokens_in: i64, tokens_out: i64) -> R<Run> {
        let conn = self.lock();
        conn.execute(
            "UPDATE runs SET cost_base = ?2, tokens_in_base = ?3, tokens_out_base = ?4 WHERE id = ?1",
            params![id, cost, tokens_in, tokens_out],
        )
        .map_err(err)?;
        get_run(&conn, id)?.ok_or_else(|| "la ejecución no existe".into())
    }

    /// Suma lo que costaron Claude Code o los subagentes de esta ejecución.
    pub fn run_add_extra_cost(&self, id: &str, usd: f64) -> R<Run> {
        let conn = self.lock();
        conn.execute("UPDATE runs SET extra_cost = extra_cost + ?2 WHERE id = ?1", params![id, usd]).map_err(err)?;
        get_run(&conn, id)?.ok_or_else(|| "la ejecución no existe".into())
    }

    /// Lo que pasó desde `since` (ms): ejecuciones que terminaron (en revisión o con falla), lo que
    /// costaron (solo lo que se paga por uso: `pays(runs.model)`, ver billing.rs) y las preguntas o
    /// permisos que llegaron y siguen abiertos.
    pub fn away_summary(&self, since: i64, pays: &dyn Fn(&str) -> bool) -> R<AwaySummary> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(&format!("SELECT {RUN_COLS} FROM runs WHERE ended_at >= ?1 AND state IN ('review', 'failed') ORDER BY ended_at DESC"))
            .map_err(err)?;
        let runs = stmt.query_map(params![since], run_row).map_err(err)?.collect::<rusqlite::Result<Vec<_>>>().map_err(err)?;
        let waiting: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM inbox WHERE resolved_at IS NULL AND kind IN ('question', 'permission') AND created_at >= ?1",
                params![since],
                |r| r.get(0),
            )
            .map_err(err)?;
        let mut tasks = Vec::new();
        for r in runs.iter().take(6) {
            if let Some(t) = get_task(&conn, &r.task_id)? {
                tasks.push(AwayTask { task_id: t.id, title: t.title, failed: r.state == RunState::Failed });
            }
        }
        let routines: i64 = conn
            .query_row("SELECT COUNT(*) FROM runs WHERE origin = 'routine' AND ended_at >= ?1", params![since], |r| r.get(0))
            .map_err(err)?;
        Ok(AwaySummary {
            done: runs.iter().filter(|r| r.state == RunState::Review).count() as i64,
            failed: runs.iter().filter(|r| r.state == RunState::Failed).count() as i64,
            routines,
            waiting,
            cost: runs.iter().filter(|r| pays(r.model.as_deref().unwrap_or(""))).map(Run::own_cost).sum(),
            tasks,
        })
    }

    /// Costo por proyecto de lo que se paga por uso (`pays(runs.model)`, ver billing.rs): total y desde
    /// `since` (ms; por fecha de la ejecución), los que más gastaron primero. Sin nada por uso, vacío.
    pub fn costs_by_project(&self, since: i64, pays: &dyn Fn(&str) -> bool) -> R<Vec<ProjectCost>> {
        let conn = self.lock();
        let sql = format!(
            "SELECT p.id, p.name, COALESCE(r.model, ''), COALESCE(SUM({OWN_COST_SQL}), 0), \
                    COALESCE(SUM(CASE WHEN r.created_at >= ?1 THEN {OWN_COST_SQL} ELSE 0 END), 0), COUNT(r.id) \
             FROM projects p JOIN tasks t ON t.project_id = p.id JOIN runs r ON r.task_id = t.id \
             GROUP BY p.id, 3"
        );
        let mut stmt = conn.prepare(&sql).map_err(err)?;
        let rows = stmt
            .query_map(params![since], |r| {
                Ok((r.get::<_, String>(2)?, ProjectCost { project_id: r.get(0)?, name: r.get(1)?, total: r.get(3)?, since: r.get(4)?, runs: r.get(5)? }))
            })
            .map_err(err)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(err)?;
        let mut out: Vec<ProjectCost> = Vec::new();
        for (_, c) in rows.into_iter().filter(|(m, _)| pays(m)) {
            match out.iter_mut().find(|o| o.project_id == c.project_id) {
                Some(o) => {
                    o.total += c.total;
                    o.since += c.since;
                    o.runs += c.runs;
                }
                None => out.push(c),
            }
        }
        out.sort_by(|a, b| b.since.total_cmp(&a.since).then(b.total.total_cmp(&a.total)));
        Ok(out)
    }

    /// Uso de cada modelo desde `since` (ms): tareas distintas y la última vez (Equipo › Modelos).
    /// `model` vacío = ejecuciones sin modelo propio (las que usaron el predeterminado de entonces).
    pub fn model_usage(&self, since: i64) -> R<Vec<ModelUsage>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT COALESCE(model, ''), COUNT(DISTINCT task_id), MAX(created_at) FROM runs \
                 WHERE created_at >= ?1 GROUP BY 1 ORDER BY 2 DESC",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map(params![since], |r| Ok(ModelUsage { model: r.get(0)?, tasks: r.get(1)?, last: r.get(2)? }))
            .map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    /// Archivos de sesión que ya tienen ejecución (clave sin mayúsculas ni `/` vs `\\`), para importar sin duplicar.
    pub fn session_file_keys(&self) -> R<std::collections::HashSet<String>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT session_file FROM runs WHERE session_file IS NOT NULL").map_err(err)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(err)?;
        rows.map(|r| r.map(|s| folder_key(&s)).map_err(err)).collect()
    }

    /// Importar historial: tarea y ejecución entran tal cual (hechas y cerradas), sin reglas;
    /// la tarea va al final de su columna.
    pub fn import_task_with_run(&self, task: &Task, run: &Run) -> R<()> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let mut task = task.clone();
        task.position = next_position(&tx, &task.project_id, task.status)?;
        insert_task(&tx, &task)?;
        insert_run(&tx, run)?;
        tx.commit().map_err(err)
    }

    // ─────────────────────── Rutinas (F3) ───────────────────────

    /// Crea (sin `id`) o cambia una rutina. `next_run_at` lo calcula el programador (scheduler.rs).
    pub fn routine_save(&self, input: &RoutineInput, next_run_at: Option<i64>) -> R<Routine> {
        let title = input.title.trim();
        let prompt = input.prompt.trim();
        if prompt.is_empty() {
            return Err("escribe qué debe hacer la rutina".into());
        }
        if title.is_empty() {
            return Err("la rutina necesita un nombre".into());
        }
        if input.schedule.trim().is_empty() {
            return Err("falta cuándo corre".into());
        }
        let pick = |v: &Option<String>, default: &str, ok: &[&str], what: &str| -> R<String> {
            let v = v.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| default.to_string());
            if ok.contains(&v.as_str()) {
                Ok(v)
            } else {
                Err(format!("{what} desconocido: {v}"))
            }
        };
        let permission = pick(&input.permission, "mirar", &["mirar", "seguro"], "permiso")?;
        let output = pick(&input.output, "inbox", &["inbox", "file"], "resultado")?;
        let missed = pick(&input.missed, "once", &["once", "skip"], "qué hacer con las corridas perdidas")?;
        let kind = pick(&input.kind, "prompt", &["prompt", "review"], "tipo de rutina")?;
        let project_id = input.project_id.clone().filter(|p| !p.is_empty()).unwrap_or_else(|| GENERAL.to_string());
        let model = input.model.clone().filter(|m| !m.trim().is_empty());
        let thinking = thinking_level(input.thinking.as_deref())?;
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let project = get_project(&tx, &project_id)?.ok_or("el proyecto no existe")?;
        if project.archived_at.is_some() {
            return Err(format!("el proyecto «{}» está archivado", project.name));
        }
        let now = now_ms();
        let id = match &input.id {
            Some(id) => {
                let old = get_routine(&tx, id)?.ok_or("la rutina no existe")?;
                if old.deleted_at.is_some() {
                    return Err("la rutina se borró".into());
                }
                let enabled = input.enabled.unwrap_or(old.enabled);
                tx.execute(
                    "UPDATE routines SET project_id = ?2, title = ?3, prompt = ?4, schedule = ?5, schedule_text = ?6, enabled = ?7, \
                     permission = ?8, output = ?9, missed = ?10, model = ?11, next_run_at = ?12, updated_at = ?13, thinking = ?14 WHERE id = ?1",
                    params![id, project_id, title, prompt, input.schedule.trim(), input.schedule_text.trim(), enabled as i64, permission, output, missed, model, next_run_at, now, thinking],
                )
                .map_err(err)?;
                id.clone()
            }
            None => {
                let id = new_id("rt");
                let enabled = input.enabled.unwrap_or(true);
                tx.execute(
                    &format!("INSERT INTO routines ({ROUTINE_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, '[]', NULL, ?12, ?13, ?13, NULL, ?14, ?15)"),
                    params![id, project_id, title, prompt, input.schedule.trim(), input.schedule_text.trim(), enabled as i64, permission, output, missed, model, next_run_at, now, kind, thinking],
                )
                .map_err(err)?;
                id
            }
        };
        let r = get_routine(&tx, &id)?.ok_or("la rutina no existe")?;
        tx.commit().map_err(err)?;
        Ok(r)
    }

    pub fn routine_get(&self, id: &str) -> R<Option<Routine>> {
        get_routine(&self.lock(), id)
    }

    /// Las rutinas sin borrar, de un proyecto o todas, por nombre.
    pub fn routines_list(&self, project_id: Option<&str>) -> R<Vec<Routine>> {
        let conn = self.lock();
        let mut sql = format!("SELECT {ROUTINE_COLS} FROM routines WHERE deleted_at IS NULL");
        let mut args: Vec<Value> = Vec::new();
        if let Some(p) = project_id {
            sql.push_str(" AND project_id = ?");
            args.push(p.to_string().into());
        }
        sql.push_str(" ORDER BY title COLLATE NOCASE, created_at");
        let mut stmt = conn.prepare(&sql).map_err(err)?;
        let rows = stmt.query_map(params_from_iter(args.iter()), routine_row).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    /// Lo que anota el programador: cuándo corrió (`None` = no cambia) y cuándo le toca.
    pub fn routine_times(&self, id: &str, last_run_at: Option<i64>, next_run_at: Option<i64>) -> R<()> {
        self.lock()
            .execute("UPDATE routines SET last_run_at = COALESCE(?2, last_run_at), next_run_at = ?3 WHERE id = ?1", params![id, last_run_at, next_run_at])
            .map_err(err)?;
        Ok(())
    }

    pub fn routine_set_enabled(&self, id: &str, enabled: bool, next_run_at: Option<i64>) -> R<Routine> {
        let conn = self.lock();
        let n = conn
            .execute(
                "UPDATE routines SET enabled = ?2, next_run_at = ?3, updated_at = ?4 WHERE id = ?1 AND deleted_at IS NULL",
                params![id, enabled as i64, next_run_at, now_ms()],
            )
            .map_err(err)?;
        if n == 0 {
            return Err("la rutina no existe".into());
        }
        get_routine(&conn, id)?.ok_or_else(|| "la rutina no existe".into())
    }

    /// Borrar: deja de correr y sale de las listas; sus corridas siguen en el historial.
    pub fn routine_delete(&self, id: &str) -> R<()> {
        self.lock()
            .execute("UPDATE routines SET deleted_at = ?2, enabled = 0, next_run_at = NULL WHERE id = ?1", params![id, now_ms()])
            .map_err(err)?;
        Ok(())
    }

    /// «Permitir y repetir»: estos permisos ya no se niegan en las corridas de la rutina.
    pub fn routine_allow(&self, id: &str, keys: &[String]) -> R<Routine> {
        let conn = self.lock();
        let r = get_routine(&conn, id)?.ok_or("la rutina no existe")?;
        let mut allowed = r.allowed;
        for k in keys {
            if !k.is_empty() && !allowed.contains(k) {
                allowed.push(k.clone());
            }
        }
        conn.execute(
            "UPDATE routines SET allowed = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, serde_json::to_string(&allowed).unwrap_or_else(|_| "[]".into()), now_ms()],
        )
        .map_err(err)?;
        get_routine(&conn, id)?.ok_or_else(|| "la rutina no existe".into())
    }

    /// Quitar permisos dados con «Permitir y repetir».
    pub fn routine_disallow(&self, id: &str, keys: &[String]) -> R<Routine> {
        let conn = self.lock();
        let r = get_routine(&conn, id)?.ok_or("la rutina no existe")?;
        let allowed: Vec<String> = r.allowed.into_iter().filter(|k| !keys.contains(k)).collect();
        conn.execute(
            "UPDATE routines SET allowed = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, serde_json::to_string(&allowed).unwrap_or_else(|_| "[]".into()), now_ms()],
        )
        .map_err(err)?;
        get_routine(&conn, id)?.ok_or_else(|| "la rutina no existe".into())
    }

    /// Corridas de una rutina, las más recientes primero.
    pub fn routine_runs(&self, id: &str, limit: i64) -> R<Vec<Run>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(&format!("SELECT {RUN_COLS} FROM runs WHERE routine_id = ?1 ORDER BY created_at DESC LIMIT ?2"))
            .map_err(err)?;
        let rows = stmt.query_map(params![id, limit], run_row).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    /// La corrida de la rutina que sigue en cola o trabajando (una a la vez por rutina).
    pub fn routine_active_run(&self, id: &str) -> R<Option<Run>> {
        let conn = self.lock();
        conn.query_row(
            &format!(
                "SELECT {RUN_COLS} FROM runs WHERE routine_id = ?1 AND state IN ('queued','starting','working','waiting','needs_you') \
                 ORDER BY created_at DESC LIMIT 1"
            ),
            [id],
            run_row,
        )
        .optional()
        .map_err(err)
    }

    /// Un permiso que una rutina sin supervisión no tuvo (una vez por clave). `None` si ya estaba.
    pub fn run_add_denied(&self, run_id: &str, d: &Denied) -> R<Option<Run>> {
        let conn = self.lock();
        let run = get_run(&conn, run_id)?.ok_or("la ejecución no existe")?;
        if run.denied.iter().any(|x| x.key == d.key) {
            return Ok(None);
        }
        let mut denied = run.denied;
        denied.push(d.clone());
        conn.execute("UPDATE runs SET denied = ?2 WHERE id = ?1", params![run_id, denied_json(&denied)]).map_err(err)?;
        get_run(&conn, run_id)
    }

    /// Una corrida de rutina terminó (bien, con permisos pendientes, falló o se detuvo): se cierra y su
    /// tarea, que no se lista, queda hecha. El resultado vive en el aviso de la rutina; si sigues la
    /// conversación o la conviertes en tarea, la tarea pasa a tus listas (`task_promote`).
    pub fn routine_run_finish(&self, run_id: &str) -> R<(Run, Task)> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let run = get_run(&tx, run_id)?.ok_or("la ejecución no existe")?;
        if run.state != RunState::Closed {
            let to = run_transition(run.state, RunEvent::Close).map_err(|e| e.to_string())?;
            tx.execute("UPDATE runs SET state = ?2, ended_at = ?3 WHERE id = ?1", params![run_id, to, run.ended_at.unwrap_or_else(now_ms)])
                .map_err(err)?;
        }
        let now = now_ms();
        tx.execute(
            "UPDATE tasks SET status = 'done', done_at = COALESCE(done_at, ?2), updated_at = ?2 WHERE id = ?1 AND source = 'routine'",
            params![run.task_id, now],
        )
        .map_err(err)?;
        let run = get_run(&tx, run_id)?.ok_or("la ejecución no existe")?;
        let task = get_task(&tx, &run.task_id)?.ok_or("la tarea no existe")?;
        tx.commit().map_err(err)?;
        Ok((run, task))
    }

    /// Limpieza (al abrir Pilas): las corridas de rutina que no pasaste a tarea y terminaron hace más de
    /// `days` días, con los archivos de sesión de sus intentos. Quien llama borra esos archivos y luego
    /// llama `cleanup_routine_tasks` con las que pudo limpiar: una sesión que quedara sin su tarea
    /// volvería como conversación importada. Se salta lo que aún tenga un aviso sin ver o una propuesta
    /// abierta (la revisión semanal). Como mucho 500 por vez.
    pub fn old_routine_runs(&self, days: i64) -> R<Vec<(String, Vec<PathBuf>)>> {
        let cutoff = now_ms() - days * 86_400_000;
        let conn = self.lock();
        let mut st = conn
            .prepare(
                "SELECT t.id FROM tasks t
                 WHERE t.source = 'routine' AND t.created_at < ?1
                   AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.task_id = t.id
                         AND (r.state IN ('queued','starting','working','waiting','needs_you') OR COALESCE(r.ended_at, r.created_at) >= ?1))
                   AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.resolved_at IS NULL
                         AND (i.task_id = t.id OR i.run_id IN (SELECT id FROM runs WHERE task_id = t.id)))
                   AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.task_id = t.id AND p.state = 'open')
                 ORDER BY t.created_at LIMIT 500",
            )
            .map_err(err)?;
        let ids: Vec<String> = st.query_map(params![cutoff], |r| r.get(0)).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
        let mut files = conn.prepare("SELECT session_file FROM runs WHERE task_id = ?1 AND session_file IS NOT NULL").map_err(err)?;
        ids.into_iter()
            .map(|id| {
                let f: Vec<PathBuf> = files.query_map(params![id], |r| r.get::<_, String>(0)).map_err(err)?.filter_map(Result::ok).map(PathBuf::from).collect();
                Ok((id, f))
            })
            .collect()
    }

    /// Borra esas tareas ocultas de rutina con todo lo suyo (intentos, diario de cambios, avisos y
    /// propuestas). Solo de rutina: una tarea tuya nunca se borra por aquí. Devuelve cuántas borró.
    pub fn cleanup_routine_tasks(&self, ids: &[String]) -> R<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let mut n = 0;
        for id in ids {
            let routine: i64 = tx.query_row("SELECT COUNT(*) FROM tasks WHERE id = ?1 AND source = 'routine'", params![id], |r| r.get(0)).map_err(err)?;
            if routine == 0 {
                continue;
            }
            tx.execute("DELETE FROM changes WHERE run_id IN (SELECT id FROM runs WHERE task_id = ?1)", params![id]).map_err(err)?;
            tx.execute("DELETE FROM inbox WHERE task_id = ?1 OR run_id IN (SELECT id FROM runs WHERE task_id = ?1)", params![id]).map_err(err)?;
            tx.execute("DELETE FROM proposals WHERE task_id = ?1", params![id]).map_err(err)?;
            tx.execute("DELETE FROM runs WHERE task_id = ?1", params![id]).map_err(err)?;
            n += tx.execute("DELETE FROM tasks WHERE id = ?1", params![id]).map_err(err)?;
        }
        tx.commit().map_err(err)?;
        Ok(n)
    }

    /// Eliminar una tarea (la eliges tú; no se puede mientras trabaja). Borra la tarea con sus intentos,
    /// su diario de cambios, sus avisos, sus propuestas y lo indexado de sus conversaciones, y devuelve
    /// las filas tal cual para «Deshacer» (`task_restore`). Los archivos de sesión los mueve quien llama:
    /// una sesión que se quedara sin su tarea volvería como conversación importada.
    pub fn task_delete(&self, id: &str) -> R<TaskTrash> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let task = get_task(&tx, id)?.ok_or("la tarea no existe")?;
        let active: bool = tx
            .query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM runs WHERE task_id = ?1 AND state IN ({}))", RunState::active_sql_list()),
                [id],
                |r| r.get(0),
            )
            .map_err(err)?;
        if active {
            return Err("está trabajando: detenla primero".into());
        }
        // En orden de inserción (padres primero); se borran al revés.
        const SETS: [(&str, &str); 5] = [
            ("tasks", "id = ?1"),
            ("runs", "task_id = ?1"),
            ("changes", "run_id IN (SELECT id FROM runs WHERE task_id = ?1)"),
            ("inbox", "task_id = ?1 OR run_id IN (SELECT id FROM runs WHERE task_id = ?1)"),
            ("proposals", "task_id = ?1"),
        ];
        let mut trash = TaskTrash { task_id: task.id.clone(), project_id: task.project_id.clone(), title: task.title.clone(), ..Default::default() };
        for (table, cond) in SETS {
            let mut st = tx.prepare(&format!("SELECT * FROM {table} WHERE {cond}")).map_err(err)?;
            let cols: Vec<String> = st.column_names().into_iter().map(|c| c.to_string()).collect();
            let n = cols.len();
            let rows = st
                .query_map([id], |r| (0..n).map(|i| r.get::<_, rusqlite::types::Value>(i)).collect::<rusqlite::Result<Vec<_>>>())
                .map_err(err)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(err)?;
            trash.tables.push((table.to_string(), cols, rows));
        }
        {
            let mut st = tx.prepare("SELECT id, session_file FROM runs WHERE task_id = ?1").map_err(err)?;
            for row in st.query_map([id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))).map_err(err)? {
                let (run, file) = row.map_err(err)?;
                trash.run_ids.push(run);
                if let Some(f) = file {
                    let f = PathBuf::from(f);
                    if !trash.session_files.contains(&f) {
                        trash.session_files.push(f);
                    }
                }
            }
        }
        trash.changed_files = tx
            .query_row("SELECT COUNT(DISTINCT path_key) FROM changes WHERE run_id IN (SELECT id FROM runs WHERE task_id = ?1)", [id], |r| r.get::<_, i64>(0))
            .map_err(err)? as usize;
        tx.execute("DELETE FROM messages WHERE task_id = ?1", [id]).map_err(err)?;
        tx.execute("DELETE FROM messages_indexed WHERE task_id = ?1", [id]).map_err(err)?;
        for (table, cond) in SETS.iter().rev() {
            tx.execute(&format!("DELETE FROM {table} WHERE {cond}"), [id]).map_err(err)?;
        }
        tx.commit().map_err(err)?;
        Ok(trash)
    }

    /// «Deshacer» de `task_delete`: vuelve a poner las filas tal cual. Lo indexado de sus conversaciones
    /// lo rehace quien llama (`sessions::index_conversations`) cuando sus archivos están de vuelta.
    pub fn task_restore(&self, trash: &TaskTrash) -> R<Task> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        if get_task(&tx, &trash.task_id)?.is_some() {
            return Err("la tarea ya está".into());
        }
        for (table, cols, rows) in &trash.tables {
            let marks = vec!["?"; cols.len()].join(", ");
            let sql = format!("INSERT INTO {table} ({}) VALUES ({marks})", cols.iter().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(", "));
            let mut st = tx.prepare(&sql).map_err(err)?;
            for row in rows {
                st.execute(rusqlite::params_from_iter(row.iter())).map_err(err)?;
            }
        }
        let task = get_task(&tx, &trash.task_id)?.ok_or("la tarea no volvió")?;
        tx.commit().map_err(err)?;
        Ok(task)
    }

    /// Sesiones con tarea (no corridas de rutina), una por archivo, con la versión que ya está en el
    /// índice de conversaciones (tamaño, fecha). `task_id`: solo las de esa tarea.
    pub fn conversation_files(&self, task_id: Option<&str>) -> R<Vec<(String, String, Option<(i64, i64)>)>> {
        let conn = self.lock();
        let mut st = conn
            .prepare(
                "SELECT r.session_file, MAX(r.task_id), mi.size, mi.mtime FROM runs r
                 JOIN tasks t ON t.id = r.task_id
                 LEFT JOIN messages_indexed mi ON mi.session_file = r.session_file
                 WHERE r.session_file IS NOT NULL AND t.source <> 'routine' AND (?1 IS NULL OR r.task_id = ?1)
                 GROUP BY r.session_file",
            )
            .map_err(err)?;
        let rows = st
            .query_map(params![task_id], |r| {
                let size: Option<i64> = r.get(2)?;
                let mtime: Option<i64> = r.get(3)?;
                Ok((r.get(0)?, r.get(1)?, size.zip(mtime)))
            })
            .map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    /// Reemplaza en el índice los mensajes de un archivo de sesión: `(rol, cuándo, texto)`.
    pub fn messages_replace(&self, session_file: &str, task_id: &str, size: i64, mtime: i64, messages: &[(String, Option<i64>, String)]) -> R<()> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        tx.execute("DELETE FROM messages WHERE session_file = ?1", params![session_file]).map_err(err)?;
        {
            let mut ins = tx.prepare("INSERT INTO messages (session_file, task_id, role, at, text) VALUES (?1, ?2, ?3, ?4, ?5)").map_err(err)?;
            for (role, at, text) in messages {
                ins.execute(params![session_file, task_id, role, at, text]).map_err(err)?;
            }
        }
        tx.execute(
            "INSERT INTO messages_indexed (session_file, task_id, size, mtime) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(session_file) DO UPDATE SET task_id = excluded.task_id, size = excluded.size, mtime = excluded.mtime",
            params![session_file, task_id, size, mtime],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
    }

    /// Buscar dentro de las conversaciones (Ctrl+K): las tareas cuyo chat dice lo buscado (sin acentos
    /// ni mayúsculas, por prefijos, en cualquier orden), la más relevante primero y una vez cada una,
    /// con el pedazo del mensaje donde aparece. Sin corridas de rutina; las archivadas también.
    pub fn search_conversations(&self, query: &str, limit: usize) -> R<Vec<ConversationHit>> {
        let Some(q) = fts_query(query) else { return Ok(vec![]) };
        let conn = self.lock();
        let mut st = conn
            .prepare(
                "SELECT m.task_id, t.title, t.project_id, m.role, m.at, snippet(messages_fts, 0, '', '', '…', 14)
                 FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid JOIN tasks t ON t.id = m.task_id
                 WHERE messages_fts MATCH ?1 AND t.source <> 'routine'
                 ORDER BY bm25(messages_fts) LIMIT 300",
            )
            .map_err(err)?;
        let rows = st
            .query_map(params![q], |r| {
                Ok(ConversationHit { task_id: r.get(0)?, title: r.get(1)?, project_id: r.get(2)?, role: r.get(3)?, at: r.get(4)?, snippet: r.get(5)? })
            })
            .map_err(err)?;
        let mut out: Vec<ConversationHit> = Vec::new();
        for h in rows {
            let h = h.map_err(err)?;
            if !out.iter().any(|o| o.task_id == h.task_id) {
                out.push(ConversationHit { snippet: h.snippet.split_whitespace().collect::<Vec<_>>().join(" "), ..h });
                if out.len() >= limit {
                    break;
                }
            }
        }
        Ok(out)
    }

    /// Las propuestas ya resueltas (aplicadas, descartadas o reemplazadas) de hace más de `days` días.
    /// Las abiertas se quedan: esperan tu decisión.
    pub fn cleanup_old_proposals(&self, days: i64) -> R<usize> {
        let cutoff = now_ms() - days * 86_400_000;
        self.lock()
            .execute("DELETE FROM proposals WHERE state <> 'open' AND COALESCE(resolved_at, created_at) < ?1", params![cutoff])
            .map_err(err)
    }

    /// La corrida de una rutina pasa a ser una tarea tuya (aparece en el proyecto). `status`: a dónde
    /// va (por defecto se queda donde está). Si ya era tuya, no cambia nada.
    pub fn task_promote(&self, task_id: &str, status: Option<TaskStatus>) -> R<Task> {
        let mut conn = self.lock();
        let tx = conn.transaction().map_err(err)?;
        let task = get_task(&tx, task_id)?.ok_or("la tarea no existe")?;
        if task.source != "routine" {
            return Ok(task);
        }
        let now = now_ms();
        match status {
            Some(st) => {
                let pos = next_position(&tx, &task.project_id, st)?;
                let done_at = if st == TaskStatus::Done { Some(task.done_at.unwrap_or(now)) } else { None };
                tx.execute(
                    "UPDATE tasks SET source = 'manual', status = ?2, position = ?3, done_at = ?4, updated_at = ?5 WHERE id = ?1",
                    params![task_id, st, pos, done_at, now],
                )
                .map_err(err)?;
            }
            None => {
                tx.execute("UPDATE tasks SET source = 'manual', updated_at = ?2 WHERE id = ?1", params![task_id, now]).map_err(err)?;
            }
        }
        let task = get_task(&tx, task_id)?.ok_or("la tarea no existe")?;
        tx.commit().map_err(err)?;
        Ok(task)
    }

    /// Avisos abiertos de una rutina (el de una corrida nueva reemplaza al anterior).
    pub fn routine_open_notices(&self, routine_id: &str) -> R<Vec<InboxItem>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {INBOX_COLS} FROM inbox WHERE resolved_at IS NULL AND kind = 'routine' AND json_extract(payload, '$.routineId') = ?1"
            ))
            .map_err(err)?;
        let rows = stmt.query_map([routine_id], inbox_row).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    // ─────────────────────── Avisos ───────────────────────

    pub fn inbox_add(&self, n: &NewInbox) -> R<InboxItem> {
        if !["permission", "question", "review", "failure", "routine", "info"].contains(&n.kind.as_str()) {
            return Err(format!("tipo de aviso desconocido: {}", n.kind));
        }
        let conn = self.lock();
        let (project_id, task_id) = match &n.run_id {
            Some(rid) => conn
                .query_row(
                    "SELECT tasks.project_id, tasks.id FROM runs JOIN tasks ON tasks.id = runs.task_id WHERE runs.id = ?1",
                    [rid],
                    |r| Ok((Some(r.get::<_, String>(0)?), Some(r.get::<_, String>(1)?))),
                )
                .optional()
                .map_err(err)?
                .unwrap_or((None, None)),
            None => (None, None),
        };
        let item = InboxItem {
            id: new_id("i"),
            kind: n.kind.clone(),
            project_id,
            task_id,
            run_id: n.run_id.clone(),
            title: n.title.clone(),
            body: n.body.clone(),
            payload: n.payload.as_ref().map(|p| p.to_string()),
            created_at: now_ms(),
            resolved_at: None,
            resolution: None,
        };
        conn.execute(
            &format!("INSERT INTO inbox ({INBOX_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)"),
            params![item.id, item.kind, item.project_id, item.task_id, item.run_id, item.title, item.body, item.payload, item.created_at, item.resolved_at, item.resolution],
        )
        .map_err(err)?;
        Ok(item)
    }

    pub fn inbox_get(&self, id: &str) -> R<Option<InboxItem>> {
        let conn = self.lock();
        conn.query_row(&format!("SELECT {INBOX_COLS} FROM inbox WHERE id = ?1"), [id], inbox_row).optional().map_err(err)
    }

    pub fn inbox_list(&self, open_only: bool, limit: Option<i64>) -> R<Vec<InboxItem>> {
        let conn = self.lock();
        let sql = format!(
            "SELECT {INBOX_COLS} FROM inbox {} ORDER BY created_at DESC LIMIT ?1",
            if open_only { "WHERE resolved_at IS NULL" } else { "" }
        );
        let mut stmt = conn.prepare(&sql).map_err(err)?;
        let rows = stmt.query_map([limit.unwrap_or(200)], inbox_row).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    pub fn inbox_resolve(&self, id: &str, resolution: &str) -> R<bool> {
        let n = self
            .lock()
            .execute(
                "UPDATE inbox SET resolved_at = ?2, resolution = ?3 WHERE id = ?1 AND resolved_at IS NULL",
                params![id, now_ms(), resolution],
            )
            .map_err(err)?;
        Ok(n > 0)
    }

    /// Deshacer la «×» de Inicio: el aviso vuelve a estar abierto. `false` si ya lo estaba.
    pub fn inbox_reopen(&self, id: &str) -> R<bool> {
        let n = self
            .lock()
            .execute("UPDATE inbox SET resolved_at = NULL, resolution = NULL WHERE id = ?1 AND resolved_at IS NOT NULL", [id])
            .map_err(err)?;
        Ok(n > 0)
    }

    /// Vuelve a abrir los avisos de una ejecución que se resolvieron con `resolution` (deshacer «Marcar hecha»).
    pub fn inbox_reopen_for_run(&self, run_id: &str, resolution: &str) -> R<usize> {
        self.lock()
            .execute(
                "UPDATE inbox SET resolved_at = NULL, resolution = NULL WHERE run_id = ?1 AND resolution = ?2 AND resolved_at IS NOT NULL",
                params![run_id, resolution],
            )
            .map_err(err)
    }

    /// Resuelve los avisos abiertos de una ejecución de ciertos tipos (y, si se da, de un diálogo).
    /// Cierra el aviso de un subagente callado (`payload.quiet`), o todos los de esa ejecución.
    pub fn inbox_resolve_quiet(&self, run_id: &str, id: Option<&str>, resolution: &str) -> R<usize> {
        self.lock()
            .execute(
                "UPDATE inbox SET resolved_at = ?1, resolution = ?2 WHERE resolved_at IS NULL AND run_id = ?3 AND kind = 'info'
                 AND json_extract(payload, '$.quiet') IS NOT NULL AND (?4 IS NULL OR json_extract(payload, '$.quiet') = ?4)",
                rusqlite::params![now_ms(), resolution, run_id, id],
            )
            .map_err(err)
    }

    pub fn inbox_resolve_for_run(&self, run_id: &str, kinds: &[&str], dialog_id: Option<&str>, resolution: &str) -> R<usize> {
        if kinds.is_empty() {
            return Ok(0);
        }
        let mut sql = format!(
            "UPDATE inbox SET resolved_at = ?, resolution = ? WHERE resolved_at IS NULL AND run_id = ? AND kind IN ({})",
            vec!["?"; kinds.len()].join(", ")
        );
        let mut args: Vec<Value> = vec![now_ms().into(), resolution.to_string().into(), run_id.to_string().into()];
        args.extend(kinds.iter().map(|k| Value::from(k.to_string())));
        if let Some(d) = dialog_id {
            sql.push_str(" AND json_extract(payload, '$.dialogId') = ?");
            args.push(d.to_string().into());
        }
        self.lock().execute(&sql, params_from_iter(args.iter())).map_err(err)
    }

    // ─────────────────────── Ajustes ───────────────────────

    // ─────────────────────── Telegram (telegram.rs) ───────────────────────

    /// Los chats emparejados, del más reciente al más viejo.
    pub fn telegram_chats(&self) -> R<Vec<TgChat>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT chat_id, user_id, project_id, run_id, first_name, created_at FROM telegram_chats ORDER BY created_at DESC, chat_id").map_err(err)?;
        let rows = stmt.query_map([], tg_chat_row).map_err(err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(err)
    }

    pub fn telegram_chat_get(&self, chat_id: i64) -> R<Option<TgChat>> {
        self.lock()
            .query_row("SELECT chat_id, user_id, project_id, run_id, first_name, created_at FROM telegram_chats WHERE chat_id = ?1", [chat_id], tg_chat_row)
            .optional()
            .map_err(err)
    }

    /// Da de alta el chat (o lo actualiza si ya estaba: otro nombre, otro usuario).
    pub fn telegram_chat_upsert(&self, c: &TgChat) -> R<()> {
        self.lock()
            .execute(
                "INSERT INTO telegram_chats (chat_id, user_id, project_id, run_id, first_name, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)\n                 ON CONFLICT(chat_id) DO UPDATE SET user_id = excluded.user_id, first_name = excluded.first_name",
                params![c.chat_id, c.user_id, c.project_id, c.run_id, c.first_name, c.created_at],
            )
            .map_err(|_| "no pude guardar el chat de Telegram".to_string())?;
        Ok(())
    }

    /// Cambia de proyecto el chat. Su conversación abierta era del otro: se suelta.
    pub fn telegram_chat_set_project(&self, chat_id: i64, project_id: &str) -> R<bool> {
        self.lock().execute("UPDATE telegram_chats SET project_id = ?2, run_id = NULL WHERE chat_id = ?1", params![chat_id, project_id]).map(|n| n > 0).map_err(err)
    }

    /// La conversación abierta del chat (`None`: la siguiente frase abre una tarea nueva).
    pub fn telegram_chat_set_run(&self, chat_id: i64, run_id: Option<&str>) -> R<bool> {
        self.lock().execute("UPDATE telegram_chats SET run_id = ?2 WHERE chat_id = ?1", params![chat_id, run_id]).map(|n| n > 0).map_err(err)
    }

    pub fn telegram_chat_delete(&self, chat_id: i64) -> R<bool> {
        self.lock().execute("DELETE FROM telegram_chats WHERE chat_id = ?1", [chat_id]).map(|n| n > 0).map_err(err)
    }

    // ─────────────────────── Ajustes ───────────────────────

    pub fn setting_get(&self, key: &str) -> R<Option<String>> {
        self.lock()
            .query_row("SELECT value FROM app_settings WHERE key = ?1", [key], |r| r.get(0))
            .optional()
            .map_err(err)
    }

    pub fn setting_set(&self, key: &str, value: &str) -> R<()> {
        self.lock()
            .execute(
                "INSERT INTO app_settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map(|_| ())
            .map_err(err)
    }

    /// Proyecto (activo o archivado) dueño de esa carpeta.
    pub fn project_by_folder(&self, folder: &Path) -> R<Option<Project>> {
        folder_owner(&self.lock(), folder)
    }

    #[cfg(test)]
    pub(crate) fn conn_for_tests(&self) -> MutexGuard<'_, Connection> {
        self.lock()
    }
}

// ─────────────────────────── Ayudas ───────────────────────────

/// Sube la base al esquema de esta versión. Una Pilas anterior ya no abre lo que sale de aquí: antes se guarda una copia como
/// estaba en `backups`, y sin copia no se cambia nada.
fn migrate(conn: &mut Connection, backups: Option<&Path>) -> R<()> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(err)?;
    let target = MIGRATIONS.len() as i64;
    if current > target {
        let copies = backups.map(|d| format!(" Las copias que guarda Pilas están en {}.", d.display())).unwrap_or_default();
        return Err(format!(
            "pilas.db es de una versión más nueva de Pilas (esquema {current}, esta versión conoce {target}).{copies}"
        ));
    }
    // El esquema 0 es una base recién creada: no hay nada que guardar.
    let backups = backups.filter(|_| (1..target).contains(&current));
    if let Some(dir) = backups {
        let name = format!("{BEFORE_UPDATE}{}-esquema-{current}.db", chrono::Local::now().format("%Y-%m-%d-%H%M%S"));
        copy_base(conn, dir, &name).map_err(|e| {
            format!("No pude guardar una copia de tus datos antes de actualizarlos, así que no los cambié. Revisa que haya espacio en el disco y vuelve a abrir Pilas. ({e})")
        })?;
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(current as usize) {
        let tx = conn.transaction().map_err(err)?;
        tx.execute_batch(sql).map_err(|e| format!("migración {}: {e}", i + 1))?;
        tx.pragma_update(None, "user_version", (i + 1) as i64).map_err(err)?;
        tx.commit().map_err(err)?;
    }
    if let Some(Err(e)) = backups.map(|dir| prune_backups(dir, BEFORE_UPDATE, BACKUPS_KEPT)) {
        eprintln!("[pilas] {e}");
    }
    Ok(())
}

pub(crate) fn get_project(conn: &Connection, id: &str) -> R<Option<Project>> {
    conn.query_row(&format!("SELECT {PROJECT_COLS} FROM projects WHERE id = ?1"), [id], project_row)
        .optional()
        .map_err(err)
}

pub(crate) fn get_task(conn: &Connection, id: &str) -> R<Option<Task>> {
    conn.query_row(&format!("SELECT {TASK_COLS} FROM tasks WHERE id = ?1"), [id], task_row)
        .optional()
        .map_err(err)
}

pub(crate) fn insert_task(conn: &Connection, t: &Task) -> R<()> {
    conn.execute(
        &format!("INSERT INTO tasks ({TASK_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)"),
        params![
            t.id, t.project_id, t.title, t.notes, t.done_when, t.status, t.position, t.due_date,
            t.today as i64, t.source, t.milestone_id, t.created_at, t.updated_at, t.done_at, t.kind, t.memory_off as i64
        ],
    )
    .map_err(err)?;
    Ok(())
}

fn get_run(conn: &Connection, id: &str) -> R<Option<Run>> {
    conn.query_row(&format!("SELECT {RUN_COLS} FROM runs WHERE id = ?1"), [id], run_row)
        .optional()
        .map_err(err)
}

fn insert_run(conn: &Connection, r: &Run) -> R<()> {
    conn.execute(
        &format!(
            "INSERT INTO runs ({RUN_COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, \
             ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31)"
        ),
        params![
            r.id, r.task_id, r.attempt, r.state, r.model, r.permission_mode, r.session_file, r.cwd, r.worktree,
            r.base_branch, r.activity, r.plan_json, r.tokens_in, r.tokens_out, r.cost, r.summary, r.error, r.origin,
            r.routine_id, r.unattended as i64, r.created_at, r.started_at, r.ended_at, r.via, r.from_scratch as i64,
            r.cost_base, r.extra_cost, r.tokens_in_base, r.tokens_out_base, denied_json(&r.denied), r.thinking
        ],
    )
    .map_err(err)?;
    Ok(())
}

/// Evento de tarea con las reglas de model.rs, dentro de una transacción ya abierta.
pub(crate) fn apply_task_event(tx: &Connection, id: &str, ev: TaskEvent, position: Option<f64>) -> R<Task> {
    let t = get_task(tx, id)?.ok_or("la tarea no existe")?;
    let ctx = TaskCtx { active_run: has_active_run(tx, id)? };
    match task_transition(t.status, ev, ctx).map_err(|e| e.to_string())? {
        Outcome::Ignore => {}
        Outcome::To(status) => set_status(tx, &t, status, position)?,
    }
    get_task(tx, id)?.ok_or_else(|| "la tarea no existe".into())
}

pub(crate) fn has_active_run(conn: &Connection, task_id: &str) -> R<bool> {
    conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM runs WHERE task_id = ?1 AND state IN ({}))", RunState::active_sql_list()),
        [task_id],
        |r| r.get(0),
    )
    .map_err(err)
}

pub(crate) fn next_position(conn: &Connection, project_id: &str, status: TaskStatus) -> R<f64> {
    conn.query_row(
        "SELECT COALESCE(MAX(position), 0) + 1 FROM tasks WHERE project_id = ?1 AND status = ?2",
        params![project_id, status],
        |r| r.get(0),
    )
    .map_err(err)
}

fn set_status(tx: &Connection, t: &Task, status: TaskStatus, position: Option<f64>) -> R<()> {
    let position = match position {
        Some(p) => p,
        None => next_position(tx, &t.project_id, status)?,
    };
    let now = now_ms();
    let done_at = match status {
        TaskStatus::Done => Some(t.done_at.unwrap_or(now)),
        TaskStatus::Archived => t.done_at, // si la sacas de ahí, se cerró cuando se cerró
        _ => None,
    };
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

pub(crate) fn folder_key(path: &str) -> String {
    path.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

fn path_string(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// Ruta absoluta, sin separador final (salvo la raíz de una unidad), sin el prefijo `\\?\`.
pub(crate) fn normalize_dir(p: &Path) -> R<String> {
    let abs = std::path::absolute(p).map_err(|e| format!("ruta inválida {}: {e}", p.display()))?;
    let s = path_string(&abs);
    let s = s.strip_prefix(r"\\?\").unwrap_or(&s).to_string();
    let trimmed = s.trim_end_matches(['\\', '/']);
    Ok(if trimmed.ends_with(':') { format!("{trimmed}\\") } else { trimmed.to_string() })
}

/// Una carpeta que ya existe, normalizada como se guarda.
fn existing_dir(f: &str) -> R<String> {
    let p = Path::new(f);
    if f.is_empty() || !p.is_dir() {
        return Err(format!("la carpeta no existe: {f}"));
    }
    normalize_dir(p)
}

/// Primera carpeta libre para un proyecto nuevo: `<parent>/<Nombre>`, luego « 2», « 3»… Ocupada = de
/// otro proyecto o con algo adentro: un proyecto nuevo nunca se mezcla con lo que ya había ahí. Devuelve
/// también el nombre ocupado cuando lleva sufijo.
fn new_project_dir(conn: &Connection, parent: &Path, name: &str) -> R<(PathBuf, Option<String>)> {
    let base = folder_name(name);
    let mut n = 1;
    loop {
        let candidate = parent.join(if n == 1 { base.clone() } else { format!("{base} {n}") });
        if folder_owner(conn, &candidate)?.is_none() && !has_content(&candidate) {
            return Ok((candidate, (n > 1).then(|| base.clone())));
        }
        n += 1;
    }
}

/// Existe y no es una carpeta vacía (un archivo con ese nombre, o una carpeta que no se puede leer, cuenta).
fn has_content(p: &Path) -> bool {
    match std::fs::read_dir(p) {
        Ok(mut entries) => entries.next().is_some(),
        Err(_) => p.exists(),
    }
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
pub(crate) fn clean_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn check_date(s: Option<&str>) -> R<Option<String>> {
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

/// Lo que se escribió en el buscador, como consulta FTS5: cada palabra como prefijo («oax» → Oaxaca),
/// todas a la vez y en cualquier orden; la palabra completa cuenta doble («escrito» antes que
/// «escritorio»). Sin operadores ni comillas del usuario (no hay consulta que falle). `None` si no
/// queda ninguna palabra.
pub(crate) fn fts_query(q: &str) -> Option<String> {
    let words: Vec<String> =
        q.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).take(8).map(|w| format!("(\"{w}\" OR \"{w}\"*)")).collect();
    (!words.is_empty()).then(|| words.join(" AND "))
}

/// Copia la base completa a un solo archivo de `dir`, con lo que siga en el WAL. Toma su nombre hasta que está terminada: si
/// Pilas se cierra a la mitad, no queda una copia rota que parezca buena.
fn copy_base(conn: &Connection, dir: &Path, name: &str) -> R<PathBuf> {
    std::fs::create_dir_all(dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
    let (part, file) = (dir.join("copia.parte"), dir.join(name));
    // `VACUUM INTO` no escribe sobre lo que ya existe: fuera la que se haya quedado a medias.
    let _ = std::fs::remove_file(&part);
    let made = conn.execute("VACUUM INTO ?1", [path_string(&part)]).map_err(err);
    // Hasta un segundo: por un antivirus que la está revisando no vale la pena dejar de abrir Pilas.
    let made = made.and_then(|_| crate::pi::rename_retry(&part, &file, 50).map_err(err));
    if made.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    made.map(|_| file)
}

/// Deja solo las `keep` copias más nuevas de las que empiezan con `prefix` (llevan la fecha en el nombre).
fn prune_backups(dir: &Path, prefix: &str, keep: usize) -> R<()> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .map_err(err)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(prefix) && n.ends_with(".db"))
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

    /// Una base como la dejó la Pilas de ese esquema.
    fn old_base(file: &Path, version: usize) -> Connection {
        let conn = Connection::open(file).unwrap();
        for sql in &MIGRATIONS[..version] {
            conn.execute_batch(sql).unwrap();
        }
        conn.pragma_update(None, "user_version", version as i64).unwrap();
        conn
    }

    /// Una base de la Fase 3 (esquema 6) con tareas sube a la 7: hitos, `kind` y la búsqueda con lo que
    /// ya había (así migra tu `pilas.db` al abrir la Pilas nueva).
    #[test]
    fn migracion_7_sobre_una_base_de_la_fase_3() {
        let tmp = TempDir::new();
        let file = tmp.0.join("v6.db");
        {
            let conn = old_base(&file, 6);
            conn.execute(
                "INSERT INTO projects (id, name, goal, folder, position, created_at) VALUES ('general', 'General', '', ?1, 0, 0)",
                [tmp.0.to_string_lossy()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tasks (id, project_id, title, notes, done_when, status, position, today, source, created_at, updated_at) \
                 VALUES ('t-vieja', 'general', 'Revisión del guardián', 'política de comandos', '', 'backlog', 1, 0, 'manual', 0, 0)",
                [],
            )
            .unwrap();
        }
        let db = Db::open(&file, Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap();
        assert_eq!(db.schema_version().unwrap(), MIGRATIONS.len() as i64);
        let t = db.task_get("t-vieja").unwrap().unwrap();
        assert_eq!((t.kind.as_str(), t.milestone_id.as_deref()), ("work", None));
        // Lo que ya estaba se encuentra sin acentos ni mayúsculas; lo nuevo y lo cambiado, también.
        let hits = |q: &str| -> i64 {
            db.conn_for_tests().query_row("SELECT COUNT(*) FROM tasks_fts WHERE tasks_fts MATCH ?1", [q], |r| r.get(0)).unwrap()
        };
        assert_eq!(hits("revision"), 1);
        assert_eq!(hits("POLITICA"), 1);
        let nueva = new_task(&db, None, "Exportar la ruta");
        assert_eq!(hits("ruta"), 1);
        db.task_update(&nueva.id, &TaskPatch { title: Some("Exportar el mapa".into()), ..Default::default() }).unwrap();
        assert_eq!((hits("ruta"), hits("mapa")), (0, 1));
    }

    /// Lo que se cerró antes de que se recordara cómo estaba vuelve a revisión, como entonces; lo que cierres después, a lo suyo.
    #[test]
    fn migracion_12_sobre_ejecuciones_ya_cerradas() {
        let tmp = TempDir::new();
        let file = tmp.0.join("v11.db");
        old_base(&file, 11)
            .execute_batch(
                "INSERT INTO projects (id, name, goal, folder, position, created_at) VALUES ('general', 'General', '', '.', 0, 0);
                 INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES ('t', 'general', 'Vieja', 'done', 1, 0, 0);
                 INSERT INTO runs (id, task_id, attempt, state, cwd, created_at) VALUES ('r', 't', 1, 'closed', '.', 0);",
            )
            .unwrap();
        let db = Db::open(&file, Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap();
        let (run, task) = db.run_reopen("r", None).unwrap();
        assert_eq!((run.state, task.status), (RunState::Review, TaskStatus::Review));
        for ev in [RunEvent::Continue, RunEvent::Stop] {
            db.run_apply("r", ev).unwrap();
        }
        db.task_move("t", TaskStatus::Done, None).unwrap();
        db.run_close_only("r").unwrap();
        let (run, task) = db.run_reopen("r", None).unwrap();
        assert_eq!((run.state, task.status), (RunState::Stopped, TaskStatus::Doing));
    }

    fn new_task(db: &Db, project: Option<&str>, title: &str) -> Task {
        db.task_create(&NewTask { project_id: project.map(String::from), title: title.into(), ..Default::default() })
            .unwrap()
    }

    /// Razonamiento (docs/UX-RAZONAMIENTO.md): el del proyecto va con SU modelo, el del intento se guarda y
    /// se puede borrar, y al cambiar el modelo del proyecto el nivel vuelve al del modelo.
    #[test]
    fn razonamiento_del_intento_y_del_proyecto() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let p = db.project_create("Razona", "", None).unwrap();
        let p = db.project_update(&p.id, &ProjectPatch { default_model: Some("zai/glm-5.4".into()), default_thinking: Some("max".into()), ..Default::default() }).unwrap();
        assert_eq!(p.default_thinking.as_deref(), Some("max"));
        let t = new_task(&db, Some(&p.id), "Pensar mucho");
        let (r, _) = db.run_create(&NewRun { task_id: t.id.clone(), ..Default::default() }).unwrap();
        assert_eq!((r.model.as_deref(), r.thinking.as_deref()), (Some("zai/glm-5.4"), Some("max")), "con el modelo del proyecto, su nivel");
        let r = db.run_update(&r.id, &RunPatch { thinking: Some(Some("low".into())), ..Default::default() }).unwrap();
        assert_eq!(db.run_get(&r.id).unwrap().unwrap().thinking.as_deref(), Some("low"));
        let r = db.run_update(&r.id, &RunPatch { thinking: Some(None), ..Default::default() }).unwrap();
        assert_eq!(r.thinking, None);
        assert!(db.run_update(&r.id, &RunPatch { thinking: Some(Some("MAX; drop".into())), ..Default::default() }).is_err());
        // Otro modelo en el intento: el nivel del proyecto no aplica.
        let t2 = new_task(&db, Some(&p.id), "Otro");
        let (r2, _) = db.run_create(&NewRun { task_id: t2.id.clone(), model: Some("zai/glm-5-turbo".into()), ..Default::default() }).unwrap();
        assert_eq!(r2.thinking, None);
        // Cambiar el modelo del proyecto borra su nivel (era del anterior).
        let p = db.project_update(&p.id, &ProjectPatch { default_model: Some("zai/glm-5-turbo".into()), ..Default::default() }).unwrap();
        assert_eq!(p.default_thinking, None);
    }

    /// Tarea sin memoria (Memoria M7): empieza con memoria, el cambio se guarda y lo demás no se toca.
    #[test]
    fn tarea_sin_memoria() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let t = new_task(&db, None, "Probar algo de un cliente");
        assert!(!t.memory_off);
        let off = db.task_update(&t.id, &TaskPatch { memory_off: Some(true), ..Default::default() }).unwrap();
        assert!(off.memory_off && off.title == t.title);
        assert!(db.task_get(&t.id).unwrap().unwrap().memory_off, "queda guardado");
        let renamed = db.task_update(&t.id, &TaskPatch { title: Some("Otro título".into()), ..Default::default() }).unwrap();
        assert!(renamed.memory_off, "cambiar otra cosa no la vuelve a encender");
    }

    /// Limpieza: se borran las corridas de rutina de hace más de 30 días que no pasaste a tarea (con sus
    /// intentos, cambios, avisos vistos y propuestas), salvo las que tengan un aviso sin ver o una
    /// propuesta abierta; nunca una tarea tuya. Y las propuestas resueltas de esa edad.
    #[test]
    fn limpieza_de_rutinas_y_propuestas() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let day = 86_400_000;
        let old = now_ms() - 40 * day;
        let recent = now_ms() - 10 * day;
        let corrida = |title: &str, source: &str, ended: i64| {
            let t = db.task_create(&NewTask { title: title.into(), source: Some(source.into()), ..Default::default() }).unwrap();
            let origin = (source == "routine").then(|| "routine".to_string());
            let (run, _) = db.run_create(&NewRun { task_id: t.id.clone(), origin, ..Default::default() }).unwrap();
            db.run_apply(&run.id, RunEvent::Stop).unwrap();
            let conn = db.lock();
            conn.execute("UPDATE tasks SET created_at = ?2 WHERE id = ?1", params![t.id, old]).unwrap();
            conn.execute(
                "UPDATE runs SET state = 'closed', ended_at = ?2, session_file = ?3 WHERE id = ?1",
                params![run.id, ended, format!("C:\\sesiones\\{}.jsonl", run.id)],
            )
            .unwrap();
            (t.id, run.id)
        };
        let proposal = |task: &str, run: &str, state: &str, at: i64| {
            db.lock()
                .execute(
                    "INSERT INTO proposals (id, project_id, task_id, run_id, call_id, body, state, created_at, resolved_at)
                     VALUES (?1, ?2, ?3, ?4, ?1, '{}', ?5, ?6, CASE WHEN ?5 = 'open' THEN NULL ELSE ?6 END)",
                    params![new_id("pp"), GENERAL, task, run, state, at],
                )
                .unwrap();
        };
        let notice = |run: &str, seen: bool| {
            let n = db.inbox_add(&NewInbox { kind: "routine".into(), run_id: Some(run.into()), title: "Rutina".into(), body: "x".into(), payload: None }).unwrap();
            if seen {
                db.inbox_resolve(&n.id, "visto").unwrap();
            }
        };
        // Vieja y vista: se va con todo lo suyo.
        let (vieja, run_vieja) = corrida("Precios · 30 oct", "routine", old);
        notice(&run_vieja, true);
        proposal(&vieja, &run_vieja, "applied", old);
        db.lock()
            .execute("INSERT INTO changes (run_id, path, path_key, tool, after_hash, at) VALUES (?1, 'a.md', 'a.md', 'write', 'h', ?2)", params![run_vieja, old])
            .unwrap();
        // Se quedan: reciente, con aviso sin ver, con propuesta abierta, y una tarea tuya vieja.
        let (reciente, _) = corrida("Precios · 29 nov", "routine", recent);
        let (sin_ver, run_sin_ver) = corrida("Precios · 31 oct", "routine", old);
        notice(&run_sin_ver, false);
        let (abierta, run_abierta) = corrida("Revisión semanal · 30 oct", "routine", old);
        proposal(&abierta, &run_abierta, "open", old);
        let (tuya, run_tuya) = corrida("Mía, vieja", "manual", old);
        proposal(&tuya, &run_tuya, "dismissed", old);
        proposal(&tuya, &run_tuya, "applied", recent);

        let found = db.old_routine_runs(30).unwrap();
        assert_eq!(found.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>(), vec![vieja.clone()]);
        assert_eq!(found[0].1, vec![PathBuf::from(format!("C:\\sesiones\\{run_vieja}.jsonl"))]);
        assert_eq!(db.cleanup_routine_tasks(&[vieja.clone(), tuya.clone()]).unwrap(), 1, "una tarea tuya nunca se borra por aquí");
        assert!(db.task_get(&vieja).unwrap().is_none() && db.run_get(&run_vieja).unwrap().is_none());
        let left = |sql: &str, id: &str| db.lock().query_row(sql, params![id], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(left("SELECT COUNT(*) FROM inbox WHERE run_id = ?1", &run_vieja), 0);
        assert_eq!(left("SELECT COUNT(*) FROM changes WHERE run_id = ?1", &run_vieja), 0);
        assert_eq!(left("SELECT COUNT(*) FROM proposals WHERE task_id = ?1", &vieja), 0);
        for id in [&reciente, &sin_ver, &abierta, &tuya] {
            assert!(db.task_get(id).unwrap().is_some(), "{id} se queda");
        }
        // Propuestas: la resuelta de hace 40 días se va; la abierta y la reciente se quedan.
        assert_eq!(db.cleanup_old_proposals(30).unwrap(), 1);
        assert_eq!(left("SELECT COUNT(*) FROM proposals WHERE task_id = ?1", &tuya), 1);
        assert_eq!(left("SELECT COUNT(*) FROM proposals WHERE task_id = ?1", &abierta), 1);
        // De punta a punta (sessions.rs): primero el archivo de la conversación, luego la corrida; un
        // archivo fuera de las sesiones de Pilas no se toca.
        let sesiones = tmp.0.join("sessions");
        std::fs::create_dir_all(sesiones.join("general")).unwrap();
        let (otra, run_otra) = corrida("Precios · 1 nov", "routine", old);
        let file = sesiones.join("general").join(format!("{run_otra}.jsonl"));
        std::fs::write(&file, "{}\n").unwrap();
        db.lock().execute("UPDATE runs SET session_file = ?2 WHERE id = ?1", params![run_otra, file.to_string_lossy()]).unwrap();
        let ajeno = tmp.0.join("ajeno.jsonl");
        std::fs::write(&ajeno, "{}\n").unwrap();
        let (fuera, run_fuera) = corrida("Precios · 2 nov", "routine", old);
        db.lock().execute("UPDATE runs SET session_file = ?2 WHERE id = ?1", params![run_fuera, ajeno.to_string_lossy()]).unwrap();
        assert_eq!(crate::sessions::cleanup_old(&db, &sesiones, 30).unwrap(), (2, 0));
        assert!(!file.exists(), "su conversación se borró");
        assert!(ajeno.exists(), "lo de fuera no se toca");
        assert!(db.task_get(&otra).unwrap().is_none() && db.task_get(&fuera).unwrap().is_none());
    }

    /// F4.5: buscar sin acentos ni mayúsculas, por prefijos y en cualquier orden, también en notas y
    /// «hecho cuando»; el título pesa más; lo que contiene el texto tal cual también sale; sin archivadas
    /// (salvo que se pidan); lo que escriba el usuario nunca rompe la consulta.
    #[test]
    fn buscar_tareas() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let task = |title: &str, notes: &str, done_when: &str| {
            db.task_create(&NewTask { title: title.into(), notes: notes.into(), done_when: done_when.into(), ..Default::default() }).unwrap()
        };
        let guardian = task("Revisión del guardián", "", "");
        let vuelos = task("Comprar vuelos CDMX–Oaxaca", "", "");
        let mudanza = task("Contratar mudanza", "", "tres cotizaciones por escrito");
        let en_notas = task("Ordenar pendientes", "Revisar la política de comandos", "");
        let en_titulo = task("Política de viajes", "", "");
        let vieja = task("Política archivada", "", "");
        let escritorio = task("Usa el escritorio", "", "");
        let escrito = task("Dejar por escrito qué incluye el servicio de la mudanza a Puebla", "", "");
        db.task_move(&vieja.id, TaskStatus::Archived, None).unwrap();
        let find = |q: &str| -> Vec<String> {
            db.tasks_list(&TaskFilter { query: Some(q.into()), ..Default::default() }).unwrap().into_iter().map(|t| t.id).collect()
        };
        assert_eq!(find("REVISION"), vec![guardian.id.clone()], "sin acentos ni mayúsculas (en notas dice «Revisar»)");
        assert_eq!(find("oax vuel"), vec![vuelos.id.clone()], "prefijos, en cualquier orden");
        assert_eq!(find("cotizaciones"), vec![mudanza.id.clone()], "en «hecho cuando»");
        assert_eq!(find("xaca"), vec![vuelos.id.clone()], "lo que contiene el texto tal cual");
        assert_eq!(find("politica"), vec![en_titulo.id.clone(), en_notas.id.clone()], "el título pesa más; sin archivadas");
        assert_eq!(find("escrito"), vec![escrito.id.clone(), mudanza.id.clone(), escritorio.id.clone()], "la palabra completa antes que el prefijo");
        let all = db.tasks_list(&TaskFilter { query: Some("politica".into()), include_archived: true, ..Default::default() }).unwrap();
        assert_eq!(all.len(), 3);
        for q in ["\"oax", "oax OR", "NEAR(", "*", "-vuelos", "a:b", "😀"] {
            db.tasks_list(&TaskFilter { query: Some(q.into()), ..Default::default() }).unwrap();
        }
        assert_eq!(find("\"vuelos\" - ("), vec![vuelos.id.clone()], "las comillas y los signos del usuario no cuentan");
    }

    #[test]
    fn limite_de_ejecuciones_del_proyecto() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let p = db.project_create("Pilas", "", None).unwrap();
        assert_eq!(p.max_parallel, None, "automático por defecto");
        let p = db.project_update(&p.id, &ProjectPatch { max_parallel: Some(2), ..Default::default() }).unwrap();
        assert_eq!(db.project_get(&p.id).unwrap().unwrap().max_parallel, Some(2));
        assert!(db.project_update(&p.id, &ProjectPatch { max_parallel: Some(9), ..Default::default() }).is_err());
        let p = db.project_update(&p.id, &ProjectPatch { max_parallel: Some(0), ..Default::default() }).unwrap();
        assert_eq!(p.max_parallel, None, "0 vuelve a automático");
    }

    #[test]
    fn la_ejecucion_hereda_modelo_y_permisos_del_proyecto() {
        // Lo que el encabezado del proyecto promete («sus tareas usan…») vale al ejecutar, sin que la
        // tarea elija nada; lo que la tarea elige gana; y el proyecto sin valor deja el global (None).
        let tmp = TempDir::new();
        let db = db(&tmp);
        let p = db.project_create("Novela", "", None).unwrap();
        db.project_update(&p.id, &ProjectPatch { default_model: Some("zai/glm-5-turbo".into()), permission_mode: Some("estricto".into()), ..Default::default() })
            .unwrap();
        let t = new_task(&db, Some(&p.id), "Capítulo 3");
        let (r, _) = db.run_create(&NewRun { task_id: t.id.clone(), ..Default::default() }).unwrap();
        assert_eq!((r.model.as_deref(), r.permission_mode.as_deref()), (Some("zai/glm-5-turbo"), Some("estricto")));
        db.run_apply(&r.id, RunEvent::Stop).unwrap();
        db.run_apply(&r.id, RunEvent::Close).unwrap();
        let (r, _) = db
            .run_create(&NewRun { task_id: t.id.clone(), model: Some("zai/glm-5.4".into()), permission_mode: Some("auto".into()), ..Default::default() })
            .unwrap();
        assert_eq!((r.model.as_deref(), r.permission_mode.as_deref()), (Some("zai/glm-5.4"), Some("auto")));
        let g = new_task(&db, None, "En General");
        let (r, _) = db.run_create(&NewRun { task_id: g.id.clone(), ..Default::default() }).unwrap();
        assert_eq!((r.model, r.permission_mode), (None, None));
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

    /// F2.9: una base de la versión 4 con una conversación continuada en otro intento: al migrar, el
    /// segundo intento cuenta solo lo suyo; el gasto por proyecto suma Claude Code y subagentes.
    #[test]
    fn costo_propio_al_migrar_y_por_proyecto() {
        let tmp = TempDir::new();
        let file = tmp.0.join("pilas.db");
        {
            let mut c = Connection::open(&file).unwrap();
            let tx = c.transaction().unwrap();
            for sql in &MIGRATIONS[..4] {
                tx.execute_batch(sql).unwrap();
            }
            tx.pragma_update(None, "user_version", 4).unwrap();
            tx.execute_batch(
                "INSERT INTO projects (id, name, folder, position, created_at) VALUES ('p1', 'Tesis', 'C:/t', 1, 0);
                 INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES ('t1', 'p1', 'Capítulo 3', 'done', 1, 0, 0);
                 INSERT INTO runs (id, task_id, attempt, state, session_file, cwd, tokens_in, tokens_out, cost, created_at)
                   VALUES ('r1', 't1', 1, 'closed', 'C:/s/a.jsonl', 'C:/t', 1000, 100, 0.50, 10),
                          ('r2', 't1', 2, 'closed', 'C:/s/a.jsonl', 'C:/t', 1600, 150, 0.80, 20),
                          ('r3', 't1', 3, 'closed', 'C:/s/b.jsonl', 'C:/t', 300, 30, 0.05, 30);",
            )
            .unwrap();
            tx.commit().unwrap();
        }
        let db = Db::open(&file, Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap();
        let r = |id: &str| db.run_get(id).unwrap().unwrap();
        assert_eq!((r("r1").cost_base, r("r1").tokens_in_base), (0.0, 0));
        assert_eq!((r("r2").cost_base, r("r2").tokens_in_base, r("r2").tokens_out_base), (0.50, 1000, 100), "r2 continuó la conversación de r1");
        assert!((r("r2").own_cost() - 0.30).abs() < 1e-9);
        assert_eq!(r("r3").cost_base, 0.0, "otra conversación");
        // Claude Code en r3 y la base que mide el pool en un intento nuevo que continúa.
        db.run_add_extra_cost("r3", 0.25).unwrap();
        db.run_add_extra_cost("r3", 0.10).unwrap();
        assert!((r("r3").own_cost() - 0.40).abs() < 1e-9);
        let costs = db.costs_by_project(25, &|_| true).unwrap();
        assert_eq!(costs.len(), 1);
        assert_eq!((costs[0].name.as_str(), costs[0].runs), ("Tesis", 3));
        assert!((costs[0].total - (0.50 + 0.30 + 0.40)).abs() < 1e-9, "{costs:?}");
        assert!((costs[0].since - 0.40).abs() < 1e-9, "solo r3 es de después de `since`: {costs:?}");
        assert!(db.costs_by_project(25, &|_| false).unwrap().is_empty(), "con planes no hay gasto que mostrar");
        let base = db.run_set_base("r3", 0.01, 50, 5).unwrap();
        assert_eq!((base.cost_base, base.tokens_in_base, base.tokens_out_base), (0.01, 50, 5));
    }

    #[test]
    fn mientras_no_estabas() {
        let tmp = TempDir::new();
        let db = Db::open(&tmp.0.join("pilas.db"), Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap();
        let mk = |title: &str| {
            let t = db.task_create(&NewTask { title: title.into(), ..Default::default() }).unwrap();
            db.run_create(&NewRun { task_id: t.id, ..Default::default() }).unwrap().0
        };
        let (a, b, c) = (mk("Antes"), mk("Lista"), mk("Rota"));
        for r in [&a, &b, &c] {
            db.run_apply(&r.id, RunEvent::Admitted).unwrap();
            db.run_apply(&r.id, RunEvent::Ready).unwrap();
        }
        db.run_apply(&a.id, RunEvent::TurnEnded).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let since = now_ms();
        std::thread::sleep(std::time::Duration::from_millis(5));
        db.run_update(&b.id, &RunPatch { cost: Some(0.02), ..Default::default() }).unwrap();
        db.run_apply(&b.id, RunEvent::TurnEnded).unwrap();
        db.run_apply(&c.id, RunEvent::Failed).unwrap();
        db.inbox_add(&NewInbox { kind: "question".into(), run_id: Some(b.id.clone()), title: "¿cuál?".into(), ..Default::default() }).unwrap();
        let s = db.away_summary(since, &|_| true).unwrap();
        assert_eq!((s.done, s.failed, s.waiting), (1, 1, 1), "{s:?}");
        assert!((s.cost - 0.02).abs() < 1e-9);
        assert_eq!(db.away_summary(since, &|_| false).unwrap().cost, 0.0, "con planes no se cuenta precio");
        let titles: Vec<(&str, bool)> = s.tasks.iter().map(|t| (t.title.as_str(), t.failed)).collect();
        assert_eq!(titles, vec![("Rota", true), ("Lista", false)], "sin «Antes» (terminó antes de irse), la más reciente primero");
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
        // Con el separador final del sistema (en macOS, `\` es un carácter válido de un nombre).
        let sep = std::path::MAIN_SEPARATOR;
        let p = db.project_create("Repo", "", Some(&format!("{}{sep}", repo.display()))).unwrap();
        assert!(!p.folder.ends_with(sep));
        // Misma carpeta con otras mayúsculas y barras: rechazada.
        let other = path_string(&repo).to_uppercase().replace('\\', "/");
        let e = db.project_create("Otro", "", Some(&other)).unwrap_err();
        assert!(e.contains("«Repo»"), "{e}");
        assert!(db.project_create("Nada", "", Some(&path_string(&tmp.0.join("no-existe")))).is_err());
        assert!(db.project_create("   ", "", None).is_err());
    }

    #[test]
    fn carpeta_de_un_proyecto_nuevo_y_otra_ubicacion() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        // Sin nombre todavía no hay carpeta; con nombre, la que se haría (sin crearla).
        assert!(db.project_folder_preview("  ", None).unwrap().path.is_none());
        let v = db.project_folder_preview("Viaje: Chiapas", None).unwrap();
        let path = v.path.unwrap();
        assert!(path.ends_with("Viaje Chiapas") && v.taken.is_none(), "{path}");
        assert!(!Path::new(&path).exists());
        assert_eq!(db.project_create("Viaje: Chiapas", "", None).unwrap().folder, path);
        // Otra ubicación: una carpeta con algo adentro no se reutiliza (« 2»); una vacía, sí.
        let otra = tmp.0.join("Proyectos");
        std::fs::create_dir_all(otra.join("Tesis")).unwrap();
        std::fs::write(otra.join("Tesis").join("notas.txt"), "x").unwrap();
        let otra_s = path_string(&otra);
        let v = db.project_folder_preview("Tesis", Some(&otra_s)).unwrap();
        assert!(v.path.as_deref().unwrap().ends_with("Tesis 2"));
        assert_eq!(v.taken.as_deref(), Some("Tesis"));
        let p = db.project_create_in("Tesis", "", None, Some(&otra_s)).unwrap();
        assert!(p.folder.ends_with("Tesis 2") && Path::new(&p.folder).is_dir());
        std::fs::create_dir_all(otra.join("Vacía")).unwrap();
        assert!(db.project_create_in("Vacía", "", None, Some(&otra_s)).unwrap().folder.ends_with("Vacía"));
        // La ubicación tiene que existir.
        assert!(db.project_create_in("X", "", None, Some(&path_string(&tmp.0.join("no-existe")))).is_err());
        assert!(db.project_folder_preview("X", Some(&path_string(&tmp.0.join("no-existe")))).is_err());
    }

    #[test]
    fn cambiar_la_carpeta_y_quitar_un_proyecto_nuevo() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let a = db.project_create("Tesis", "", None).unwrap();
        let b = db.project_create("Novela", "", None).unwrap();
        let repo = tmp.0.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let to = |f: &Path| ProjectPatch { folder: Some(path_string(f)), ..Default::default() };
        let a2 = db.project_update(&a.id, &to(&repo)).unwrap();
        assert_eq!(folder_key(&a2.folder), folder_key(&path_string(&repo)));
        assert_eq!(db.project_get(&a.id).unwrap().unwrap().folder, a2.folder);
        // La de otro proyecto, una que no existe o la de General: no.
        assert!(db.project_update(&b.id, &to(&repo)).unwrap_err().contains("«Tesis»"));
        assert!(db.project_update(&b.id, &to(&tmp.0.join("nada"))).is_err());
        assert!(db.project_update(GENERAL, &to(&repo)).is_err());
        // Volver a la suya: sin problema.
        db.project_update(&a.id, &to(&repo)).unwrap();
        // Quitar (deshacer «proyecto nuevo»): sin nada adentro se va; con una tarea, no.
        assert_eq!(db.project_discard(&b.id).unwrap().name, "Novela");
        assert!(db.project_get(&b.id).unwrap().is_none());
        new_task(&db, Some(&a.id), "Capítulo 3");
        assert!(db.project_discard(&a.id).unwrap_err().contains("archívalo"));
        assert!(db.project_discard(GENERAL).is_err());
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

    /// Los archivos de una carpeta, por nombre y en orden.
    fn names_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir).map(|d| d.map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default();
        names.sort();
        names
    }

    fn with_backups(tmp: &TempDir) -> Paths {
        Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: Some(tmp.0.join("backups")) }
    }

    /// Una base del esquema 11 con una tarea que todavía está solo en el WAL, como la deja Pilas al cerrarse. Su conexión
    /// queda abierta para que SQLite no lo vacíe.
    fn base_11_with_wal(tmp: &TempDir) -> Connection {
        let file = tmp.0.join("pilas.db");
        let old = old_base(&file, 11);
        old.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA wal_checkpoint(TRUNCATE);
             INSERT INTO projects (id, name, goal, folder, position, created_at) VALUES ('general', 'General', '', '.', 0, 0);
             INSERT INTO tasks (id, project_id, title, status, position, created_at, updated_at) VALUES ('t', 'general', 'Lo último que hice', 'done', 1, 0, 0);",
        )
        .unwrap();
        assert!(std::fs::metadata(tmp.0.join("pilas.db-wal")).unwrap().len() > 0, "lo último sigue en el WAL");
        old
    }

    fn version_and_tasks(file: &Path) -> (i64, Vec<String>) {
        let c = Connection::open(file).unwrap();
        let titles = c.prepare("SELECT title FROM tasks").unwrap().query_map([], |r| r.get(0)).unwrap().map(|t| t.unwrap()).collect();
        (c.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap(), titles)
    }

    /// Con Pilas abierta varios días hay una por día, cada una con lo que había al hacerla.
    #[test]
    fn cada_dia_tiene_su_respaldo_sin_cerrar_pilas() {
        let tmp = TempDir::new();
        let db = Db::open(&tmp.0.join("pilas.db"), with_backups(&tmp)).unwrap();
        new_task(&db, None, "del lunes");
        let monday = db.backup_of("2026-11-09").unwrap().expect("la del lunes");
        new_task(&db, None, "del martes");
        assert!(db.backup_of("2026-11-09").unwrap().is_none(), "la del lunes ya está");
        let tuesday = db.backup_of("2026-11-10").unwrap().expect("la del martes");
        assert_eq!(version_and_tasks(&monday).1, ["del lunes"]);
        assert_eq!(version_and_tasks(&tuesday).1, ["del lunes", "del martes"]);
    }

    /// Se hace a cualquier hora: ni espera a quien usa la base ni lo hace esperar.
    #[test]
    fn el_respaldo_no_toma_el_candado_de_la_base() {
        let tmp = TempDir::new();
        let db = std::sync::Arc::new(Db::open(&tmp.0.join("pilas.db"), with_backups(&tmp)).unwrap());
        new_task(&db, None, "guardada");
        let busy = db.lock();
        busy.execute_batch("BEGIN IMMEDIATE; UPDATE tasks SET title = 'a medias'").unwrap();
        let (done, made) = std::sync::mpsc::channel();
        let other = db.clone();
        std::thread::spawn(move || done.send(other.backup_daily()));
        let made = made.recv_timeout(std::time::Duration::from_secs(5)).expect("se quedó esperando el candado").unwrap().unwrap();
        assert_eq!(version_and_tasks(&made).1, ["guardada"], "sin lo que está a medias");
    }

    /// Una Pilas anterior no abre la base que ya subió de esquema: antes de subirla queda una copia que sí abre, con todo.
    #[test]
    fn antes_de_subir_la_base_guarda_una_copia() {
        let tmp = TempDir::new();
        let backups = tmp.0.join("backups");
        // Una que se quedó a medias la vez pasada no estorba.
        std::fs::create_dir_all(&backups).unwrap();
        std::fs::write(backups.join("copia.parte"), b"a medias").unwrap();
        let _old = base_11_with_wal(&tmp);
        let db = Db::open(&tmp.0.join("pilas.db"), with_backups(&tmp)).unwrap();
        assert_eq!(db.schema_version().unwrap(), MIGRATIONS.len() as i64);
        let names = names_in(&backups);
        assert_eq!(names.len(), 1, "una sola, y sin pedazos: {names:?}");
        assert!(names[0].starts_with("antes-de-actualizar-") && names[0].ends_with("-esquema-11.db"), "{names:?}");
        assert_eq!(version_and_tasks(&backups.join(&names[0])), (11, vec!["Lo último que hice".to_string()]));
        drop(db);
        // Al volver a abrir ya no hay nada que subir: ni otra copia ni cambios en ésa.
        Db::open(&tmp.0.join("pilas.db"), with_backups(&tmp)).unwrap();
        assert_eq!(names_in(&backups), names);
    }

    #[test]
    fn una_base_nueva_no_deja_copia() {
        let tmp = TempDir::new();
        Db::open(&tmp.0.join("pilas.db"), with_backups(&tmp)).unwrap();
        assert_eq!(names_in(&tmp.0.join("backups")), Vec::<String>::new());
    }

    /// Sin copia no se toca la base: se queda como estaba, con lo suyo, y dice por qué. Arreglado el motivo, sube.
    #[test]
    fn si_no_se_puede_copiar_la_base_no_cambia() {
        let tmp = TempDir::new();
        let file = tmp.0.join("pilas.db");
        let _old = base_11_with_wal(&tmp);
        // Donde va la carpeta de los respaldos hay un archivo.
        std::fs::write(tmp.0.join("backups"), b"estorbo").unwrap();
        let e = Db::open(&file, with_backups(&tmp)).err().unwrap();
        assert!(e.contains("copia") && e.contains("backups"), "{e}");
        assert_eq!(version_and_tasks(&file), (11, vec!["Lo último que hice".to_string()]));
        std::fs::remove_file(tmp.0.join("backups")).unwrap();
        assert_eq!(Db::open(&file, with_backups(&tmp)).unwrap().schema_version().unwrap(), MIGRATIONS.len() as i64);
        assert_eq!(names_in(&tmp.0.join("backups")).len(), 1);
    }

    /// Cada tipo de copia guarda sus 7 más nuevas y no cuenta ni borra las del otro.
    #[test]
    fn las_copias_de_antes_de_actualizar_y_las_del_dia_no_se_estorban() {
        let tmp = TempDir::new();
        let backups = tmp.0.join("backups");
        std::fs::create_dir_all(&backups).unwrap();
        for day in 1..=9 {
            std::fs::write(backups.join(format!("antes-de-actualizar-2026-11-{day:02}-120000-esquema-{day}.db")), b"viejo").unwrap();
            std::fs::write(backups.join(format!("pilas-2026-11-{day:02}.db")), b"viejo").unwrap();
        }
        let _old = base_11_with_wal(&tmp);
        let count = |prefix: &str| names_in(&backups).into_iter().filter(|n| n.starts_with(prefix)).collect::<Vec<_>>();
        let db = Db::open(&tmp.0.join("pilas.db"), with_backups(&tmp)).unwrap();
        let before = count("antes-de-actualizar-");
        assert_eq!((before.len(), count("pilas-").len()), (7, 9), "{before:?}");
        assert!(before[0].starts_with("antes-de-actualizar-2026-11-04"), "se van las más viejas: {before:?}");
        assert!(before[6].ends_with("-esquema-11.db"), "y queda la de hoy: {before:?}");
        db.backup_daily().unwrap().expect("la del día");
        assert_eq!((count("antes-de-actualizar-"), count("pilas-").len()), (before, 7));
    }

    #[test]
    fn ejecucion_con_efectos_en_la_tarea() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let t = new_task(&db, None, "Resumir notas");
        let (run, task) = db.run_create(&NewRun { task_id: t.id.clone(), ..Default::default() }).unwrap();
        assert_eq!(run.state, RunState::Queued);
        assert_eq!(run.attempt, 1);
        assert_eq!(task.status, TaskStatus::Doing);
        assert!(run.cwd.ends_with("General"), "{}", run.cwd);
        // Una sola ejecución activa por tarea.
        assert!(db.run_create(&NewRun { task_id: t.id.clone(), ..Default::default() }).unwrap_err().contains("ya tiene"));
        for ev in [RunEvent::Admitted, RunEvent::Ready, RunEvent::DialogOpened, RunEvent::DialogsResolved] {
            db.run_apply(&run.id, ev).unwrap();
        }
        let (r, task) = db.run_apply(&run.id, RunEvent::TurnEnded).unwrap();
        assert_eq!(r.state, RunState::Review);
        assert!(r.started_at.is_some() && r.ended_at.is_some());
        assert_eq!(task.unwrap().status, TaskStatus::Review);
        // Pedir cambios: la misma ejecución vuelve a la cola y la tarea a "en curso".
        let (r, task) = db.run_apply(&run.id, RunEvent::Continue).unwrap();
        assert_eq!(r.state, RunState::Queued);
        assert_eq!(r.ended_at, None);
        assert_eq!(task.unwrap().status, TaskStatus::Doing);
        assert!(db.run_apply(&run.id, RunEvent::TurnEnded).unwrap_err().contains("no se puede"));
        db.run_apply(&run.id, RunEvent::Stop).unwrap();
        let (r, _) = db.run_apply(&run.id, RunEvent::Close).unwrap();
        assert_eq!(r.state, RunState::Closed);
        // Otro intento = otra ejecución con número siguiente.
        let (r2, _) = db.run_create(&NewRun { task_id: t.id.clone(), model: Some("zai/glm-5-turbo".into()), ..Default::default() }).unwrap();
        assert_eq!(r2.attempt, 2);
        assert_eq!(db.runs_for_task(&t.id).unwrap().len(), 2);
        assert_eq!(db.runs_in_states(&[RunState::Queued]).unwrap().len(), 1);
        let r2 = db
            .run_update(&r2.id, &RunPatch { activity: Some(Some("leyendo a.rs".into())), tokens: Some((100, 20)), cost: Some(0.01), session_file: Some("C:/x/s.jsonl".into()), ..Default::default() })
            .unwrap();
        assert_eq!((r2.tokens_in, r2.tokens_out, r2.activity.as_deref()), (100, 20, Some("leyendo a.rs")));
        assert!(db.session_file_keys().unwrap().contains(&folder_key("c:\\X\\S.jsonl")));
        // Tarea archivada no arranca.
        let t2 = new_task(&db, None, "Otra");
        db.task_move(&t2.id, TaskStatus::Archived, None).unwrap();
        assert!(db.run_create(&NewRun { task_id: t2.id.clone(), ..Default::default() }).is_err());
    }

    #[test]
    fn revisar_aceptar_descartar_y_otro_intento() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let to_review = |task: &Task| {
            let (run, _) = db.run_create(&NewRun { task_id: task.id.clone(), ..Default::default() }).unwrap();
            for ev in [RunEvent::Admitted, RunEvent::Ready, RunEvent::TurnEnded] {
                db.run_apply(&run.id, ev).unwrap();
            }
            run
        };
        // Aceptar: ejecución cerrada, tarea hecha.
        let t = new_task(&db, None, "Aceptable");
        let run = to_review(&t);
        let (r, task) = db.run_close(&run.id, TaskEvent::Accept).unwrap();
        assert_eq!((r.state, task.status), (RunState::Closed, TaskStatus::Done));
        assert!(task.done_at.is_some());
        // Pedir cambios desde revisión (escribirle): tarea en curso, misma ejecución.
        let t = new_task(&db, None, "Con cambios");
        let run = to_review(&t);
        let (r, task) = db.run_apply(&run.id, RunEvent::Continue).unwrap();
        assert_eq!((r.state, task.unwrap().status), (RunState::Queued, TaskStatus::Doing));
        // Con la ejecución activa no se acepta ni se descarta.
        assert!(db.run_close(&run.id, TaskEvent::Accept).is_err());
        // Descartar tras detener: tarea a siguiente.
        db.run_apply(&run.id, RunEvent::Stop).unwrap();
        let (r, task) = db.run_close(&run.id, TaskEvent::Discard).unwrap();
        assert_eq!((r.state, task.status), (RunState::Closed, TaskStatus::Next));
        // Otro intento: la anterior se cierra y la nueva es el intento 2.
        let t = new_task(&db, None, "Dos intentos");
        let first = to_review(&t);
        let task = db.task_new_attempt(&t.id).unwrap();
        assert_eq!(task.status, TaskStatus::Doing);
        assert_eq!(db.run_get(&first.id).unwrap().unwrap().state, RunState::Closed);
        let (second, _) = db.run_create(&NewRun { task_id: t.id.clone(), ..Default::default() }).unwrap();
        assert_eq!(second.attempt, 2);
        // Con una ejecución activa no hay otro intento.
        assert!(db.task_new_attempt(&t.id).unwrap_err().contains("detenla"));
        assert!(db.run_close(&second.id, TaskEvent::RunStarted).is_err());
    }

    /// Deshacer en Inicio: «Marcar hecha» vuelve a revisión (ejecución y tarea) con su aviso abierto, y
    /// la «×» vuelve a abrir el aviso. Solo lo que se puede deshacer: el último intento de una tarea hecha.
    #[test]
    fn deshacer_marcar_hecha_y_la_x() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let t = new_task(&db, None, "Aceptada por error");
        let (run, _) = db.run_create(&NewRun { task_id: t.id.clone(), ..Default::default() }).unwrap();
        for ev in [RunEvent::Admitted, RunEvent::Ready, RunEvent::TurnEnded] {
            db.run_apply(&run.id, ev).unwrap();
        }
        let item = db.inbox_add(&NewInbox { kind: "review".into(), run_id: Some(run.id.clone()), title: "listo".into(), ..Default::default() }).unwrap();
        db.run_close(&run.id, TaskEvent::Accept).unwrap();
        assert_eq!(db.inbox_resolve_for_run(&run.id, &["review"], None, "aceptada").unwrap(), 1);
        let (r, task) = db.run_reopen(&run.id, None).unwrap();
        assert_eq!((r.state, task.status), (RunState::Review, TaskStatus::Review));
        assert!(task.done_at.is_none());
        assert_eq!(db.inbox_reopen_for_run(&run.id, "aceptada").unwrap(), 1);
        assert_eq!(db.inbox_list(true, None).unwrap().iter().map(|i| i.id.clone()).collect::<Vec<_>>(), [item.id.clone()]);
        // Ya está en revisión: no hay nada que deshacer.
        assert!(db.run_reopen(&run.id, None).is_err());
        // Descartada (la tarea pasa a siguiente): no se reabre como hecha.
        db.run_close(&run.id, TaskEvent::Discard).unwrap();
        assert!(db.run_reopen(&run.id, None).is_err());
        // Aceptada y con otro intento después: tampoco.
        let t2 = new_task(&db, None, "Con otro intento");
        let (r1, _) = db.run_create(&NewRun { task_id: t2.id.clone(), ..Default::default() }).unwrap();
        for ev in [RunEvent::Admitted, RunEvent::Ready, RunEvent::TurnEnded] {
            db.run_apply(&r1.id, ev).unwrap();
        }
        db.run_close(&r1.id, TaskEvent::Accept).unwrap();
        db.run_create(&NewRun { task_id: t2.id.clone(), ..Default::default() }).unwrap();
        assert!(db.run_reopen(&r1.id, None).is_err());
        // La «×»: se quita y se deshace una vez.
        assert!(db.inbox_resolve(&item.id, "archivado").unwrap());
        assert!(db.inbox_reopen(&item.id).unwrap());
        assert!(!db.inbox_reopen(&item.id).unwrap());
        assert_eq!(db.inbox_list(true, None).unwrap().len(), 1);
    }

    /// Deshacer regresa la conversación a como estaba, se cerrara como se cerrara: en revisión si entregó; si falló o la
    /// detuviste, así mismo y con su tarea en curso.
    #[test]
    fn deshacer_la_regresa_a_como_estaba() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let to = |r: &Run, st: TaskStatus| db.task_move(&r.task_id, st, None).unwrap();
        type Way<'a> = &'a dyn Fn(&Run);
        let ways: [(&str, Way); 4] = [
            ("la cierras", &|r| {
                to(r, TaskStatus::Done);
                db.run_close_only(&r.id).unwrap();
            }),
            ("la archivas", &|r| {
                to(r, TaskStatus::Archived);
                db.run_close_only(&r.id).unwrap();
                to(r, TaskStatus::Done);
            }),
            ("otro intento que no arrancó", &|r| {
                db.task_new_attempt(&r.task_id).unwrap();
                to(r, TaskStatus::Done);
            }),
            ("corrida de rutina", &|r| {
                db.routine_run_finish(&r.id).unwrap();
                to(r, TaskStatus::Done);
            }),
        ];
        let ends = [
            (RunEvent::TurnEnded, RunState::Review, TaskStatus::Review),
            (RunEvent::Failed, RunState::Failed, TaskStatus::Doing),
            (RunEvent::Stop, RunState::Stopped, TaskStatus::Doing),
        ];
        let mut wrong = Vec::new();
        for (way, close) in ways {
            for (end, state, status) in ends {
                let t = new_task(&db, None, way);
                let (run, _) = db.run_create(&NewRun { task_id: t.id, ..Default::default() }).unwrap();
                for ev in [RunEvent::Admitted, RunEvent::Ready, end] {
                    db.run_apply(&run.id, ev).unwrap();
                }
                // Dos veces: la segunda no se queda con lo de la primera.
                for _ in 0..2 {
                    close(&run);
                    assert_eq!(db.run_get(&run.id).unwrap().unwrap().state, RunState::Closed);
                    let (r, t) = db.run_reopen(&run.id, None).unwrap();
                    if (r.state, t.status) != (state, status) {
                        wrong.push(format!("{way}: estaba {} y volvió {} con su tarea en {}", state.label(), r.state.label(), t.status.label()));
                    }
                }
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn avisos() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let t = new_task(&db, None, "Con permiso");
        let (run, _) = db.run_create(&NewRun { task_id: t.id.clone(), ..Default::default() }).unwrap();
        let a = db
            .inbox_add(&NewInbox { kind: "permission".into(), run_id: Some(run.id.clone()), title: "borrar".into(), body: "rm -r x".into(), payload: Some(serde_json::json!({"dialogId": "d1"})) })
            .unwrap();
        assert_eq!(a.task_id.as_deref(), Some(t.id.as_str()));
        assert_eq!(a.project_id.as_deref(), Some(GENERAL));
        db.inbox_add(&NewInbox { kind: "review".into(), run_id: Some(run.id.clone()), title: "listo".into(), ..Default::default() }).unwrap();
        assert!(db.inbox_add(&NewInbox { kind: "raro".into(), ..Default::default() }).is_err());
        assert_eq!(db.inbox_list(true, None).unwrap().len(), 2);
        // Resolver por diálogo: solo el de ese id.
        assert_eq!(db.inbox_resolve_for_run(&run.id, &["permission"], Some("otro"), "x").unwrap(), 0);
        assert_eq!(db.inbox_resolve_for_run(&run.id, &["permission"], Some("d1"), "permitido").unwrap(), 1);
        assert_eq!(db.inbox_list(true, None).unwrap().len(), 1);
        let rest = db.inbox_list(true, None).unwrap();
        assert!(db.inbox_resolve(&rest[0].id, "visto").unwrap());
        assert!(!db.inbox_resolve(&rest[0].id, "otra vez").unwrap());
        assert!(db.inbox_list(true, None).unwrap().is_empty());
        assert_eq!(db.inbox_list(false, None).unwrap().len(), 2);
        // Ajustes.
        assert_eq!(db.setting_get("x").unwrap(), None);
        db.setting_set("x", "1").unwrap();
        db.setting_set("x", "2").unwrap();
        assert_eq!(db.setting_get("x").unwrap().as_deref(), Some("2"));
    }

    #[test]
    fn rutinas_y_sus_corridas() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let p = db.project_create("Viaje", "", None).unwrap();
        // Crear: por defecto solo mirar, aviso en Inicio y una vez al abrir; sin proyecto, General.
        let input = |title: &str| RoutineInput {
            title: title.into(),
            prompt: "Revisa precios".into(),
            schedule: "0 8 * * 1,4".into(),
            schedule_text: "lunes y jueves a las 8".into(),
            project_id: Some(p.id.clone()),
            ..Default::default()
        };
        let r = db.routine_save(&input("Precios"), Some(123)).unwrap();
        assert_eq!((r.permission.as_str(), r.output.as_str(), r.missed.as_str(), r.enabled, r.next_run_at), ("mirar", "inbox", "once", true, Some(123)));
        let g = db.routine_save(&RoutineInput { project_id: None, ..input("Resumen") }, None).unwrap();
        assert_eq!(g.project_id, GENERAL);
        assert!(db.routine_save(&RoutineInput { permission: Some("auto".into()), ..input("x") }, None).is_err(), "sin supervisión: mirar o seguro");
        assert!(db.routine_save(&RoutineInput { prompt: " ".into(), ..input("x") }, None).is_err());
        assert_eq!(db.routines_list(Some(&p.id)).unwrap().len(), 1);
        assert_eq!(db.routines_list(None).unwrap().len(), 2);
        let r = db.routine_save(&RoutineInput { id: Some(r.id.clone()), ..input("Precios de vuelos") }, Some(456)).unwrap();
        assert_eq!((r.title.as_str(), r.enabled, r.next_run_at), ("Precios de vuelos", true, Some(456)));

        // Una corrida: tarea que no se lista + ejecución sin supervisión.
        let t = db
            .task_create(&NewTask { project_id: Some(p.id.clone()), title: "Precios · lun 14 dic 08:00".into(), source: Some("routine".into()), ..Default::default() })
            .unwrap();
        let (run, _) = db
            .run_create(&NewRun {
                task_id: t.id.clone(),
                permission_mode: Some("mirar".into()),
                origin: Some("routine".into()),
                routine_id: Some(r.id.clone()),
                unattended: true,
                ..Default::default()
            })
            .unwrap();
        assert!(run.unattended && run.routine_id.as_deref() == Some(r.id.as_str()));
        assert!(db.tasks_list(&TaskFilter { project_id: Some(p.id.clone()), ..Default::default() }).unwrap().is_empty(), "no se lista");
        assert_eq!(db.tasks_list(&TaskFilter { project_id: Some(p.id.clone()), include_routine: true, ..Default::default() }).unwrap().len(), 1);
        assert_eq!(db.routine_active_run(&r.id).unwrap().map(|x| x.id), Some(run.id.clone()));
        // Permisos negados: una vez por clave.
        let d = Denied { key: "escritura:proyecto".into(), reason: "modificar archivos del proyecto".into(), detail: "notas.md".into() };
        assert_eq!(db.run_add_denied(&run.id, &d).unwrap().unwrap().denied.len(), 1);
        assert!(db.run_add_denied(&run.id, &d).unwrap().is_none());
        // Termina: se cierra y su tarea queda hecha (sigue sin listarse).
        db.run_apply(&run.id, RunEvent::Stop).unwrap();
        let (closed, task) = db.routine_run_finish(&run.id).unwrap();
        assert_eq!((closed.state, task.status), (RunState::Closed, TaskStatus::Done));
        assert!(db.routine_active_run(&r.id).unwrap().is_none());
        let hist = db.routine_runs(&r.id, 10).unwrap();
        assert_eq!((hist.len(), hist[0].denied.clone()), (1, vec![d.clone()]));
        // Su aviso se encuentra por la rutina.
        let n = db
            .inbox_add(&NewInbox {
                kind: "routine".into(),
                run_id: Some(run.id.clone()),
                title: "Precios".into(),
                body: "x".into(),
                payload: Some(serde_json::json!({"routineId": r.id, "outcome": "denied"})),
            })
            .unwrap();
        assert_eq!(db.routine_open_notices(&r.id).unwrap().into_iter().map(|i| i.id).collect::<Vec<_>>(), vec![n.id.clone()]);
        assert!(db.routine_open_notices(&g.id).unwrap().is_empty());
        // «Crear tarea»: pasa a Siguiente y ya se lista.
        let promoted = db.task_promote(&t.id, Some(TaskStatus::Next)).unwrap();
        assert_eq!((promoted.source.as_str(), promoted.status, promoted.done_at), ("manual", TaskStatus::Next, None));
        assert_eq!(db.tasks_list(&TaskFilter { project_id: Some(p.id.clone()), ..Default::default() }).unwrap().len(), 1);
        // «Permitir y repetir» suma permisos sin repetirlos; quitar los quita.
        db.routine_allow(&r.id, &["escritura:proyecto".into(), "comando:npm audit".into()]).unwrap();
        let r3 = db.routine_allow(&r.id, &["escritura:proyecto".into()]).unwrap();
        assert_eq!(r3.allowed, vec!["escritura:proyecto", "comando:npm audit"]);
        assert_eq!(db.routine_disallow(&r.id, &["escritura:proyecto".into()]).unwrap().allowed, vec!["comando:npm audit"]);
        // Pausar y borrar (el historial queda).
        let off = db.routine_set_enabled(&r.id, false, None).unwrap();
        assert!(!off.enabled && off.next_run_at.is_none());
        db.routine_delete(&g.id).unwrap();
        assert_eq!(db.routines_list(None).unwrap().len(), 1);
        assert!(db.routine_get(&g.id).unwrap().unwrap().deleted_at.is_some());
        // «Mientras no estabas» cuenta las corridas de rutinas aparte.
        assert_eq!(db.away_summary(0, &|_| true).unwrap().routines, 1);
    }

    #[test]
    fn fechas_que_existen() {
        assert!(check_date(Some("2026-02-30")).is_err());
        assert!(check_date(Some("2026-13-01")).is_err());
        assert_eq!(check_date(Some("2028-02-29")).unwrap().as_deref(), Some("2028-02-29"));
        assert!(check_date(Some("2027-02-29")).is_err());
        assert_eq!(check_date(Some("  ")).unwrap(), None);
    }
    #[test]
    fn eliminar_una_tarea_y_deshacer() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let t = new_task(&db, None, "Borrarme");
        let (run, _) = db.run_create(&NewRun { task_id: t.id.clone(), ..Default::default() }).unwrap();
        // En cola (activa): no se puede.
        assert!(db.task_delete(&t.id).unwrap_err().contains("trabajando"));
        db.run_apply(&run.id, RunEvent::Stop).unwrap();
        db.lock().execute("UPDATE runs SET session_file = 'C:\\s\\x.jsonl' WHERE id = ?1", [&run.id]).unwrap();
        db.inbox_add(&NewInbox { kind: "review".into(), run_id: Some(run.id.clone()), title: "t".into(), ..Default::default() }).unwrap();
        let trash = db.task_delete(&t.id).unwrap();
        assert!(db.task_get(&t.id).unwrap().is_none());
        assert!(db.run_get(&run.id).unwrap().is_none());
        assert_eq!(trash.run_ids, vec![run.id.clone()]);
        assert_eq!(trash.session_files, vec![PathBuf::from("C:\\s\\x.jsonl")]);
        let inbox_rows = |db: &Db| db.lock().query_row("SELECT COUNT(*) FROM inbox", [], |r| r.get::<_, i64>(0)).unwrap();
        assert_eq!(inbox_rows(&db), 0);
        let back = db.task_restore(&trash).unwrap();
        assert_eq!(back.title, "Borrarme");
        assert_eq!(db.run_get(&run.id).unwrap().unwrap().session_file.as_deref(), Some("C:\\s\\x.jsonl"));
        assert_eq!(inbox_rows(&db), 1);
        assert!(db.task_restore(&trash).is_err(), "dos veces no");
    }

    #[test]
    fn uso_de_los_modelos() {
        let tmp = TempDir::new();
        let db = db(&tmp);
        let a = new_task(&db, None, "A");
        let b = new_task(&db, None, "B");
        for (t, m) in [(&a, Some("zai/glm-5.4")), (&a, Some("zai/glm-5.4")), (&b, Some("zai/glm-5.4")), (&b, None)] {
            let (run, _) = db.run_create(&NewRun { task_id: t.id.clone(), model: m.map(String::from), ..Default::default() }).unwrap();
            db.run_apply(&run.id, RunEvent::Stop).unwrap();
        }
        let u = db.model_usage(0).unwrap();
        let glm = u.iter().find(|x| x.model == "zai/glm-5.4").unwrap();
        assert_eq!(glm.tasks, 2, "tareas distintas, no intentos");
        assert!(u.iter().any(|x| x.model.is_empty() && x.tasks == 1));
        assert!(db.model_usage(now_ms() + 60_000).unwrap().is_empty());
    }
}
