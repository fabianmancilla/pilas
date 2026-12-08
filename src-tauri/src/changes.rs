//! Cola de cambios por archivo (F2.6). Varias tareas trabajan en el mismo repositorio sin copias
//! aisladas; lo que hay que cuidar es que sus cambios no se empalmen ni se descarten:
//!
//! - **No se empalman.** Cada `edit`/`write` toma el turno de su archivo (`broker.rs`,
//!   `Resource::File`) solo mientras lee, modifica y escribe. Lo hace el guardián
//!   (`engine/guard/files.ts`) con las `operations` de las herramientas de Pi.
//! - **No se descartan.** Al conceder ese turno, Pilas le dice al guardián si el último cambio del
//!   archivo es de **otra** tarea (abierta, o posterior al inicio de esta). Si la tarea no ha visto
//!   esa versión, el guardián la hace leerla antes de cambiar nada y le pide conservar esos cambios.
//!   Los comandos que descartan cambios sin commit (`git checkout -- .`, `git stash`…) se frenan si
//!   otra tarea tiene cambios sin aceptar en ese repositorio (`changes_open_in`).
//! - **Nada se pierde.** Cada cambio queda en el diario (`changes`, pilas.db) y el contenido de
//!   antes y de después en `~/.pilas/cambios/<xx>/<sha256>.gz` (lo escribe el guardián; se borra
//!   lo que nadie tocó en 30 días: `gc_blobs`).
use std::{
    path::Path,
    time::{Duration, SystemTime},
};

use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use serde_json::Value;

use crate::db::{err, Db, R};

/// Estados de una ejecución cuyos cambios siguen «sin aceptar».
const OPEN_STATES: [&str; 6] = ["queued", "starting", "working", "waiting", "needs_you", "review"];

/// Clave de un archivo, la misma que arma el guardián: absoluta y, en Windows, en minúsculas y con `\`.
pub fn path_key(p: &str) -> String {
    if cfg!(windows) {
        p.replace('/', "\\").to_lowercase()
    } else {
        p.to_string()
    }
}

/// Lo que el guardián reporta al soltar el turno de un archivo.
#[derive(Clone, Debug, PartialEq)]
pub struct ChangeIn {
    pub path: String,
    pub key: String,
    /// `edit` | `write`
    pub tool: String,
    /// `None` = el archivo no existía.
    pub before: Option<String>,
    pub after: String,
    pub added: i64,
    pub removed: i64,
}

impl ChangeIn {
    pub fn from_json(v: &Value) -> Option<ChangeIn> {
        let s = |k: &str| v.get(k).and_then(Value::as_str).filter(|x| !x.is_empty()).map(String::from);
        let path = s("path")?;
        Some(ChangeIn {
            key: s("key").unwrap_or_else(|| path_key(&path)),
            tool: s("tool").unwrap_or_else(|| "edit".into()),
            before: s("before"),
            after: s("after")?,
            added: v.get("added").and_then(Value::as_i64).unwrap_or(0),
            removed: v.get("removed").and_then(Value::as_i64).unwrap_or(0),
            path,
        })
    }
}

/// El último cambio de un archivo hecho por otra tarea (lo recibe el guardián al tomar el turno).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OtherChange {
    pub run_id: String,
    pub task_id: String,
    pub title: String,
    pub state: String,
    /// Hash del archivo después de ese cambio.
    pub after: String,
    pub at: i64,
}

/// Otra tarea que también cambió un archivo.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OtherRun {
    pub run_id: String,
    pub task_id: String,
    pub title: String,
    pub state: String,
}

/// Un archivo que cambió una ejecución (Tarea › Cambios).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChanges {
    pub path: String,
    pub edits: i64,
    pub added: i64,
    pub removed: i64,
    /// La ejecución lo creó (no existía antes de su primer cambio).
    pub created: bool,
    pub last_at: i64,
    /// Otras tareas que lo cambiaron mientras esta trabajaba, o que tienen cambios sin aceptar en él.
    pub also: Vec<OtherRun>,
}

fn is_open(state: &str) -> bool {
    OPEN_STATES.contains(&state)
}

impl Db {
    pub fn change_record(&self, run_id: &str, c: &ChangeIn) -> R<()> {
        self.lock()
            .execute(
                "INSERT INTO changes (run_id, path, path_key, tool, before_hash, after_hash, added, removed, at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![run_id, c.path, c.key, c.tool, c.before, c.after, c.added, c.removed, crate::db::now_ms()],
            )
            .map(|_| ())
            .map_err(err)
    }

    /// El último cambio del archivo si es de **otra** ejecución que sigue abierta (trabajando o en
    /// revisión) o que lo hizo después de que esta empezó. `None` si el último cambio es propio o viejo.
    pub fn change_last_other(&self, key: &str, run_id: &str) -> R<Option<OtherChange>> {
        let conn = self.lock();
        let last = conn
            .query_row(
                "SELECT c.run_id, r.task_id, t.title, r.state, c.after_hash, c.at
                 FROM changes c JOIN runs r ON r.id = c.run_id JOIN tasks t ON t.id = r.task_id
                 WHERE c.path_key = ?1 ORDER BY c.at DESC, c.id DESC LIMIT 1",
                [key],
                |row| {
                    Ok(OtherChange {
                        run_id: row.get(0)?,
                        task_id: row.get(1)?,
                        title: row.get(2)?,
                        state: row.get(3)?,
                        after: row.get(4)?,
                        at: row.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(err)?;
        let Some(last) = last.filter(|l| l.run_id != run_id) else { return Ok(None) };
        let mine_since: i64 = conn
            .query_row("SELECT created_at FROM runs WHERE id = ?1", [run_id], |r| r.get(0))
            .optional()
            .map_err(err)?
            .unwrap_or(i64::MAX);
        Ok((is_open(&last.state) || last.at >= mine_since).then_some(last))
    }

    /// Archivos que cambió una ejecución (el último primero), con quién más los tocó.
    pub fn changes_for_run(&self, run_id: &str) -> R<Vec<FileChanges>> {
        let conn = self.lock();
        let Some((since, until)) = conn
            .query_row("SELECT created_at, ended_at FROM runs WHERE id = ?1", [run_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?)))
            .optional()
            .map_err(err)?
        else {
            return Ok(Vec::new());
        };
        let until = until.unwrap_or(i64::MAX);
        let mut stmt = conn
            .prepare(
                "SELECT path_key, MAX(path), COUNT(*), SUM(added), SUM(removed), MAX(at),
                        (SELECT c2.before_hash IS NULL FROM changes c2 WHERE c2.run_id = c.run_id AND c2.path_key = c.path_key ORDER BY c2.id LIMIT 1)
                 FROM changes c WHERE run_id = ?1 GROUP BY path_key ORDER BY MAX(at) DESC",
            )
            .map_err(err)?;
        let rows: Vec<(String, FileChanges)> = stmt
            .query_map([run_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    FileChanges {
                        path: r.get(1)?,
                        edits: r.get(2)?,
                        added: r.get(3)?,
                        removed: r.get(4)?,
                        last_at: r.get(5)?,
                        created: r.get::<_, i64>(6)? == 1,
                        also: Vec::new(),
                    },
                ))
            })
            .map_err(err)?
            .collect::<Result<_, _>>()
            .map_err(err)?;
        let mut others = conn
            .prepare(
                "SELECT DISTINCT c.run_id, r.task_id, t.title, r.state, c.at
                 FROM changes c JOIN runs r ON r.id = c.run_id JOIN tasks t ON t.id = r.task_id
                 WHERE c.path_key = ?1 AND c.run_id <> ?2 ORDER BY c.at",
            )
            .map_err(err)?;
        let mut out = Vec::with_capacity(rows.len());
        for (key, mut f) in rows {
            let list: Vec<(OtherRun, i64)> = others
                .query_map(params![key, run_id], |r| {
                    Ok((OtherRun { run_id: r.get(0)?, task_id: r.get(1)?, title: r.get(2)?, state: r.get(3)? }, r.get::<_, i64>(4)?))
                })
                .map_err(err)?
                .collect::<Result<_, _>>()
                .map_err(err)?;
            for (o, at) in list {
                let overlaps = (since..=until).contains(&at) || is_open(&o.state);
                if overlaps && !f.also.iter().any(|x| x.run_id == o.run_id) {
                    f.also.push(o);
                }
            }
            out.push(f);
        }
        Ok(out)
    }

    /// Cambios sin aceptar de **otras** tareas dentro de una carpeta (`root_key` con separador final):
    /// `[(título de la tarea, [rutas])]`. Sirve para frenar comandos que los descartarían.
    pub fn changes_open_in(&self, root_key: &str, run_id: &str) -> R<Vec<(String, Vec<String>)>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT t.title, c.path, r.state FROM changes c JOIN runs r ON r.id = c.run_id JOIN tasks t ON t.id = r.task_id
                 WHERE c.run_id <> ?2 AND substr(c.path_key, 1, length(?1)) = ?1 ORDER BY t.title, c.path",
            )
            .map_err(err)?;
        let rows: Vec<(String, String, String)> = stmt
            .query_map(params![root_key, run_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(err)?
            .collect::<Result<_, _>>()
            .map_err(err)?;
        let mut out: Vec<(String, Vec<String>)> = Vec::new();
        for (title, path, state) in rows.into_iter().filter(|(_, _, s)| is_open(s)) {
            let _ = state;
            match out.iter_mut().find(|(t, _)| *t == title) {
                Some((_, files)) if !files.contains(&path) => files.push(path),
                Some(_) => {}
                None => out.push((title, vec![path])),
            }
        }
        Ok(out)
    }
}

/// Borra las copias (`<dir>/<xx>/<hash>.gz`) que nadie escribió ni tocó en `max_age` (el guardián
/// actualiza la fecha de una copia que vuelve a usar). Devuelve cuántas borró.
pub fn gc_blobs(dir: &Path, max_age: Duration) -> usize {
    let Ok(subdirs) = std::fs::read_dir(dir) else { return 0 };
    let now = SystemTime::now();
    let mut removed = 0;
    for sub in subdirs.flatten().filter(|e| e.path().is_dir()) {
        let Ok(files) = std::fs::read_dir(sub.path()) else { continue };
        for f in files.flatten() {
            let age = f.metadata().and_then(|m| m.modified()).ok().and_then(|t| now.duration_since(t).ok());
            if age.is_some_and(|a| a > max_age) && std::fs::remove_file(f.path()).is_ok() {
                removed += 1;
            }
        }
        let _ = std::fs::remove_dir(sub.path()); // solo si quedó vacía
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{NewTask, Paths};
    use crate::ids::new_id;
    use serde_json::json;
    use std::path::PathBuf;

    struct TempDir(PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn setup() -> (TempDir, Db) {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-changes-{}", new_id("d"))));
        std::fs::create_dir_all(&tmp.0).unwrap();
        let db = Db::open_in_memory(Paths { projects_dir: tmp.0.join("Pilas"), backups_dir: None }).unwrap();
        (tmp, db)
    }

    /// Una tarea con una ejecución en `state`, creada en `created` (ms).
    fn run(db: &Db, title: &str, state: &str, created: i64) -> String {
        let task = db.task_create(&NewTask { title: title.into(), ..Default::default() }).unwrap();
        let id = new_id("r");
        db.conn_for_tests()
            .execute(
                "INSERT INTO runs (id, task_id, attempt, state, cwd, created_at) VALUES (?1, ?2, 1, ?3, '.', ?4)",
                params![id, task.id, state, created],
            )
            .unwrap();
        id
    }

    fn change(path: &str, before: Option<&str>, after: &str, added: i64, removed: i64) -> ChangeIn {
        ChangeIn { path: path.into(), key: path_key(path), tool: "edit".into(), before: before.map(String::from), after: after.into(), added, removed }
    }

    #[test]
    fn lo_que_manda_el_guardian() {
        let c = ChangeIn::from_json(&json!({"path": r"C:\Dev\Pilas\a.ts", "tool": "write", "before": "", "after": "h1", "added": 3})).unwrap();
        assert_eq!((c.tool.as_str(), c.before, c.after.as_str(), c.added, c.removed), ("write", None, "h1", 3, 0));
        if cfg!(windows) {
            assert_eq!(c.key, r"c:\dev\pilas\a.ts");
            assert_eq!(path_key("C:/Dev/Pilas/b.ts"), r"c:\dev\pilas\b.ts");
        }
        assert!(ChangeIn::from_json(&json!({"path": "a.ts"})).is_none(), "sin hash de después no sirve");
        assert!(ChangeIn::from_json(&json!({"after": "h"})).is_none());
    }

    #[test]
    fn ultimo_cambio_de_otra_tarea() {
        let (_tmp, db) = setup();
        let a = run(&db, "Tarea A", "working", 1_000);
        let b = run(&db, "Tarea B", "working", 2_000);
        let f = r"C:\dev\pilas\README.md";
        assert_eq!(db.change_last_other(&path_key(f), &b).unwrap(), None, "sin cambios");
        db.change_record(&a, &change(f, Some("h0"), "h1", 1, 0)).unwrap();
        let o = db.change_last_other(&path_key(f), &b).unwrap().expect("A cambió el archivo y sigue trabajando");
        assert_eq!((o.title.as_str(), o.after.as_str(), o.state.as_str()), ("Tarea A", "h1", "working"));
        assert_eq!(db.change_last_other(&path_key(f), &a).unwrap(), None, "el propio no cuenta");
        // Si el último cambio es de B, para B no hay nadie más.
        db.change_record(&b, &change(f, Some("h1"), "h2", 1, 0)).unwrap();
        assert_eq!(db.change_last_other(&path_key(f), &b).unwrap(), None);
        assert_eq!(db.change_last_other(&path_key(f), &a).unwrap().map(|o| o.title), Some("Tarea B".into()));
    }

    #[test]
    fn un_cambio_viejo_y_cerrado_no_cuenta() {
        let (_tmp, db) = setup();
        let vieja = run(&db, "Vieja", "closed", 1_000);
        let f = r"C:\dev\pilas\a.ts";
        db.change_record(&vieja, &change(f, None, "h1", 10, 0)).unwrap();
        // Una ejecución que empezó después de ese cambio (aceptado) no tiene que preocuparse.
        let nueva = run(&db, "Nueva", "working", crate::db::now_ms() + 60_000);
        assert_eq!(db.change_last_other(&path_key(f), &nueva).unwrap(), None);
        // Pero si la otra sigue en revisión (sin aceptar), sí cuenta aunque sea anterior.
        let en_revision = run(&db, "En revisión", "review", 1_000);
        db.change_record(&en_revision, &change(f, Some("h1"), "h2", 1, 1)).unwrap();
        assert_eq!(db.change_last_other(&path_key(f), &nueva).unwrap().map(|o| o.title), Some("En revisión".into()));
    }

    #[test]
    fn archivos_de_una_ejecucion_y_quien_mas_los_toco() {
        let (_tmp, db) = setup();
        let a = run(&db, "Tarea A", "review", 0);
        let b = run(&db, "Tarea B", "working", 0);
        let (x, y) = (r"C:\dev\pilas\src\x.ts", r"C:\dev\pilas\src\nuevo.ts");
        db.change_record(&a, &change(x, Some("h0"), "h1", 3, 1)).unwrap();
        db.change_record(&a, &change(x, Some("h1"), "h2", 2, 0)).unwrap();
        db.change_record(&a, &change(y, None, "n1", 20, 0)).unwrap();
        db.change_record(&b, &change(x, Some("h2"), "h3", 1, 1)).unwrap();
        let files = db.changes_for_run(&a).unwrap();
        assert_eq!(files.len(), 2);
        let fx = files.iter().find(|f| f.path == x).unwrap();
        assert_eq!((fx.edits, fx.added, fx.removed, fx.created), (2, 5, 1, false));
        assert_eq!(fx.also.iter().map(|o| o.title.as_str()).collect::<Vec<_>>(), ["Tarea B"]);
        let fy = files.iter().find(|f| f.path == y).unwrap();
        assert!(fy.created && fy.also.is_empty());
        assert!(db.changes_for_run("r-no-existe").unwrap().is_empty());
    }

    #[test]
    fn cambios_sin_aceptar_de_otras_en_un_repositorio() {
        let (_tmp, db) = setup();
        let a = run(&db, "Tarea A", "working", 0);
        let b = run(&db, "Tarea B", "review", 0);
        let c = run(&db, "Tarea C", "closed", 0);
        let yo = run(&db, "Yo", "working", 0);
        db.change_record(&a, &change(r"C:\dev\pilas\a.ts", Some("1"), "2", 1, 0)).unwrap();
        db.change_record(&a, &change(r"C:\dev\pilas\a.ts", Some("2"), "3", 1, 0)).unwrap();
        db.change_record(&b, &change(r"C:\dev\pilas\docs\b.md", Some("1"), "2", 1, 0)).unwrap();
        db.change_record(&c, &change(r"C:\dev\pilas\c.ts", Some("1"), "2", 1, 0)).unwrap();
        db.change_record(&a, &change(r"C:\dev\pilas2\fuera.ts", Some("1"), "2", 1, 0)).unwrap();
        db.change_record(&yo, &change(r"C:\dev\pilas\mio.ts", Some("1"), "2", 1, 0)).unwrap();
        let root = format!("{}{}", path_key(r"C:\dev\pilas"), std::path::MAIN_SEPARATOR);
        let open = db.changes_open_in(&root, &yo).unwrap();
        assert_eq!(
            open,
            [("Tarea A".to_string(), vec![r"C:\dev\pilas\a.ts".to_string()]), ("Tarea B".to_string(), vec![r"C:\dev\pilas\docs\b.md".to_string()])],
            "sin la cerrada, sin otro repositorio con nombre parecido y sin las propias"
        );
    }

    #[test]
    fn copias_viejas_se_borran() {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-blobs-{}", new_id("d"))));
        let sub = tmp.0.join("ab");
        std::fs::create_dir_all(&sub).unwrap();
        let (old, fresh) = (sub.join("ab01.gz"), sub.join("ab02.gz"));
        std::fs::write(&old, b"x").unwrap();
        std::fs::write(&fresh, b"y").unwrap();
        let f = std::fs::File::options().write(true).open(&old).unwrap();
        f.set_modified(SystemTime::now() - Duration::from_secs(40 * 86_400)).unwrap();
        drop(f);
        assert_eq!(gc_blobs(&tmp.0, Duration::from_secs(30 * 86_400)), 1);
        assert!(!old.exists() && fresh.exists());
        assert_eq!(gc_blobs(&tmp.0.join("no-existe"), Duration::from_secs(1)), 0);
    }
}
