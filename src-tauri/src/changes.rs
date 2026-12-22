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
//!
//! Revisión (F2.7): con el diario y las copias se ve lo que hizo cada intento (`file_review`, aunque
//! sus cambios ya no estén en la carpeta) y se deshace o se vuelve a aplicar sobre la versión actual
//! (`revert_file`), sin llevarse lo que otra tarea o tú cambiaron después en otra parte del archivo.
use std::{
    io::{Read, Write},
    path::Path,
    time::{Duration, SystemTime},
};

use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::db::{err, Db, R};
use crate::review::{self, Hunk};

// Las entradas `undo`/`redo` del diario son Pilas deshaciendo o volviendo a aplicar el trabajo de una
// ejecución (F2.7): cambian el archivo (cuentan para «quién lo cambió al último»), pero no son «lo
// que hizo» el intento (no suman en `changes_for_run`).
/// Copias de archivos más grandes no se guardan (igual que el guardián).
const MAX_COPY: usize = 2 * 1024 * 1024;
/// Un archivo nuevo de hasta este tamaño viaja entero a Resultados (para ver documentos).
const MAX_TEXT: usize = 256 * 1024;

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

/// Un archivo que se puede ver y que dejó una tarea del proyecto (Proyecto › Artifacts).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Artifact {
    /// La última ejecución que lo cambió: con ella se abre en el visor.
    pub run_id: String,
    pub task_id: String,
    /// De qué conversación.
    pub title: String,
    /// Su ruta dentro de la carpeta de esa ejecución, con `/`.
    pub rel: String,
    /// `page` | `image` | `doc` | `office` | `pdf` | `video` (visor.rs).
    pub kind: String,
    pub versions: i64,
    pub at: i64,
}

/// La ruta dentro de `cwd`, con `/`; `None` si queda fuera.
fn rel_in(path: &str, cwd: &str) -> Option<String> {
    let root = path_key(cwd).trim_end_matches(['/', '\\']).to_string();
    let rest = path_key(path).strip_prefix(&root)?.len();
    let rel = path.get(path.len().checked_sub(rest)?..)?;
    let inner = rel.strip_prefix(['/', '\\'])?;
    (!root.is_empty() && !inner.is_empty() && !inner.split(['/', '\\']).any(|p| p == "..")).then(|| inner.replace('\\', "/"))
}

/// Un archivo que cambió una ejecución (Tarea › Cambios).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChanges {
    pub path: String,
    /// Clave del archivo (`path_key`) para pedir su revisión o deshacerlo.
    pub key: String,
    pub edits: i64,
    pub added: i64,
    pub removed: i64,
    /// La ejecución lo creó (no existía antes de su primer cambio).
    pub created: bool,
    pub last_at: i64,
    /// Otras tareas que lo cambiaron mientras esta trabajaba, o que tienen cambios sin aceptar en él.
    pub also: Vec<OtherRun>,
    /// Si los cambios de esta ejecución están hoy en el archivo (`review_states`; F2.7).
    pub state: Option<FileState>,
    /// Por qué no se puede deshacer ni volver a aplicar (estado `conflict` o `missing`).
    pub why: Option<String>,
}

/// Dónde quedaron los cambios de una ejecución en un archivo, comparando con su versión actual.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileState {
    /// Están en el archivo (se pueden deshacer).
    Applied,
    /// No están: se deshicieron (se pueden volver a aplicar).
    Undone,
    /// Unos tramos sí y otros no.
    Partial,
    /// Alguien cambió después esa misma parte: ni se deshace ni se aplica solo.
    Conflict,
    /// Falta la copia de alguna versión (más de 2 MB, o de hace más de 30 días).
    Missing,
}

/// Una entrada del diario de un archivo (de cualquier ejecución).
#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub run_id: String,
    pub title: String,
    pub path: String,
    pub tool: String,
    pub before: Option<String>,
    pub after: String,
    pub at: i64,
}

/// Un tramo de trabajo de una ejecución en un archivo: cambios seguidos, cada uno sobre el anterior.
/// Si entre dos cambios suyos alguien más cambió el archivo, son dos tramos.
#[derive(Clone, Debug, PartialEq)]
struct Seg {
    /// `None` = el tramo creó el archivo.
    before: Option<String>,
    after: String,
    edits: usize,
    /// Índices en la historia del archivo de su primer y último cambio.
    first: usize,
    last: usize,
    /// Pilas lo deshizo (y no lo volvió a aplicar): se sabe que no está, aunque después alguien haya
    /// cambiado sus líneas de al lado (sin esto, se vería como «cambió después»).
    undone: bool,
}

fn segments(history: &[Entry], run_id: &str) -> Vec<Seg> {
    let mut out: Vec<Seg> = Vec::new();
    for (i, e) in history.iter().enumerate() {
        if e.run_id != run_id {
            continue;
        }
        match e.tool.as_str() {
            "undo" => out.iter_mut().for_each(|s| s.undone = true),
            "redo" => out.iter_mut().for_each(|s| s.undone = false),
            _ => match out.last_mut() {
                Some(s) if !s.undone && e.before.as_deref() == Some(s.after.as_str()) => {
                    s.after = e.after.clone();
                    s.edits += 1;
                    s.last = i;
                }
                _ => out.push(Seg { before: e.before.clone(), after: e.after.clone(), edits: 1, first: i, last: i, undone: false }),
            },
        }
    }
    out
}

/// Un tramo en la pantalla de Resultados.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentView {
    pub edits: usize,
    pub at: i64,
    /// Qué pasó entre el tramo anterior y este: otras tareas que cambiaron el archivo, Pilas
    /// deshaciendo, o «cambió fuera de Pilas».
    pub between: Vec<String>,
    pub hunks: Vec<Hunk>,
    /// No hay copia de alguna de las dos versiones: no se puede mostrar la diferencia.
    pub missing: bool,
}

/// Lo que hizo una ejecución en un archivo (Tarea › Resultados).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileReview {
    pub path: String,
    pub key: String,
    pub created: bool,
    pub segments: Vec<SegmentView>,
    /// Contenido final de un archivo que creó (hasta 256 KB), para ver documentos.
    pub text: Option<String>,
    /// Líneas del diff que no se mandan (muy grande).
    pub omitted: usize,
    pub state: FileState,
    pub why: Option<String>,
}

/// Lo que pasó al deshacer o volver a aplicar los cambios de uno o varios intentos.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertReport {
    /// Archivos que cambiaron (rutas completas).
    pub done: Vec<String>,
    /// Los que no se pudieron, con el porqué (no se tocaron).
    pub skipped: Vec<Skipped>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Skipped {
    pub path: String,
    pub why: String,
}

impl RevertReport {
    pub fn merge(&mut self, other: RevertReport) {
        for p in other.done {
            if !self.done.contains(&p) {
                self.done.push(p);
            }
        }
        self.skipped.extend(other.skipped);
    }
}

/// Resultado de deshacer o volver a aplicar un archivo.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reverted {
    pub path: String,
    /// `false` = ya estaba así: no se tocó.
    pub changed: bool,
    pub deleted: bool,
}

// ─────────────────────── Copias (`<dir>/<xx>/<sha256>.gz`) ───────────────────────

/// SHA-256 en hexadecimal, el mismo que usa el guardián.
pub fn sha_hex(data: &[u8]) -> String {
    Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

fn blob_path(dir: &Path, hash: &str) -> Option<std::path::PathBuf> {
    (hash.len() > 2 && hash.chars().all(|c| c.is_ascii_hexdigit())).then(|| dir.join(&hash[..2]).join(format!("{hash}.gz")))
}

/// ¿Hay copia de esa versión? (sin leerla).
pub fn blob_exists(dir: &Path, hash: &str) -> bool {
    blob_path(dir, hash).is_some_and(|p| p.is_file())
}

/// Contenido de una versión por su hash (`None` si no hay copia o no cuadra con el hash).
pub fn blob_read(dir: &Path, hash: &str) -> Option<Vec<u8>> {
    let file = std::fs::File::open(blob_path(dir, hash)?).ok()?;
    let mut data = Vec::new();
    flate2::read::GzDecoder::new(file).read_to_end(&mut data).ok()?;
    (sha_hex(&data) == hash).then_some(data)
}

/// Guarda una versión (si no estaba) y devuelve su hash. Las de más de 2 MB no se guardan.
pub fn blob_write(dir: &Path, data: &[u8]) -> String {
    let hash = sha_hex(data);
    if data.len() > MAX_COPY {
        return hash;
    }
    let Some(file) = blob_path(dir, &hash) else { return hash };
    if file.exists() {
        // Ya estaba: se marca como usada (la limpieza borra lo de 30 días).
        if let Ok(f) = std::fs::File::options().append(true).open(&file) {
            let _ = f.set_modified(SystemTime::now());
        }
        return hash;
    }
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(file.parent().unwrap_or(dir))?;
        let tmp = file.with_extension(format!("{}.tmp", std::process::id()));
        let mut gz = flate2::write::GzEncoder::new(std::fs::File::create(&tmp)?, flate2::Compression::default());
        gz.write_all(data)?;
        gz.finish()?;
        if std::fs::rename(&tmp, &file).is_err() {
            let _ = std::fs::remove_file(&tmp); // otro la escribió a la vez: es el mismo contenido
        }
        Ok(())
    };
    if let Err(e) = write() {
        eprintln!("[cambios] no pude guardar la copia {hash}: {e}");
    }
    hash
}

// ─────────────────────── Deshacer y volver a aplicar ───────────────────────

const NO_COPY: &str = "no hay copia de alguna versión (archivo de más de 2 MB, o de hace más de 30 días)";

/// Lo que hay que hacer con un tramo sobre el contenido actual (`None` = el archivo no existe).
enum Step {
    /// El tramo está aplicado; deshacerlo deja esto.
    Present(Option<Vec<u8>>),
    /// El tramo no está; aplicarlo deja esto.
    Absent(Option<Vec<u8>>),
}

fn text(b: &[u8]) -> Option<&str> {
    std::str::from_utf8(b).ok()
}

/// ¿Está el tramo en `current`? Y cómo queda al deshacerlo o al aplicarlo. `Err` = alguien cambió
/// esa misma parte, o falta una copia.
fn classify(dir: &Path, seg: &Seg, current: Option<&[u8]>) -> Result<Step, String> {
    let after = blob_read(dir, &seg.after);
    let Some(before_hash) = &seg.before else {
        // El tramo creó el archivo.
        return match current {
            None => after.map(|a| Step::Absent(Some(a))).ok_or_else(|| NO_COPY.to_string()),
            Some(c) if sha_hex(c) == seg.after => Ok(Step::Present(None)),
            Some(_) => Err("lo creó este intento y después alguien más lo cambió".into()),
        };
    };
    let Some(c) = current else { return Err("el archivo ya no existe".into()) };
    let now = sha_hex(c);
    if now == seg.after {
        return blob_read(dir, before_hash).map(|b| Step::Present(Some(b))).ok_or_else(|| NO_COPY.to_string());
    }
    if &now == before_hash {
        return after.map(|a| Step::Absent(Some(a))).ok_or_else(|| NO_COPY.to_string());
    }
    let (Some(before), Some(after)) = (blob_read(dir, before_hash), after) else { return Err(NO_COPY.into()) };
    let (Some(b), Some(a), Some(c)) = (text(&before), text(&after), text(c)) else {
        return Err("no es texto (UTF-8): solo se puede deshacer si nadie lo cambió después".into());
    };
    if let Some(undone) = review::apply(c, b, a, true) {
        return Ok(Step::Present(Some(undone.into_bytes())));
    }
    if let Some(done) = review::apply(c, b, a, false) {
        return Ok(Step::Absent(Some(done.into_bytes())));
    }
    Err("alguien cambió después esa misma parte del archivo".into())
}

/// Estado de los cambios de una ejecución en un archivo, y cómo quedaría al deshacerlos (o al
/// volver a aplicarlos si `redo`). `Ok((estado, None))` = no hay nada que hacer.
fn plan(dir: &Path, segs: &[Seg], current: Option<&[u8]>, redo: bool) -> Result<(FileState, Option<Option<Vec<u8>>>), (FileState, String)> {
    // Para el estado: se deshacen los tramos del último al primero sobre una copia de trabajo.
    let mut running: Option<Vec<u8>> = current.map(<[u8]>::to_vec);
    let (mut present, mut absent) = (0usize, 0usize);
    for seg in segs.iter().rev() {
        if seg.undone {
            absent += 1;
            continue;
        }
        match classify(dir, seg, running.as_deref()) {
            Ok(Step::Present(next)) => {
                present += 1;
                running = next;
            }
            Ok(Step::Absent(_)) => absent += 1,
            Err(why) => return Err((if why == NO_COPY { FileState::Missing } else { FileState::Conflict }, why)),
        }
    }
    let state = match (present, absent) {
        (_, 0) => FileState::Applied,
        (0, _) => FileState::Undone,
        _ => FileState::Partial,
    };
    if !redo {
        return Ok((state, (present > 0).then_some(running)));
    }
    // Volver a aplicar: los tramos que faltan, del primero al último, sobre el contenido actual.
    let mut running: Option<Vec<u8>> = current.map(<[u8]>::to_vec);
    let mut applied = 0;
    for seg in segs {
        match classify(dir, seg, running.as_deref()) {
            Ok(Step::Absent(next)) => {
                applied += 1;
                running = next;
            }
            Ok(Step::Present(_)) => {}
            Err(why) => return Err((if why == NO_COPY { FileState::Missing } else { FileState::Conflict }, why)),
        }
    }
    Ok((state, (applied > 0).then_some(running)))
}

fn read_current(path: &str) -> Result<Option<Vec<u8>>, String> {
    match std::fs::read(path) {
        Ok(b) => Ok(Some(b)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("no pude leer {path}: {e}")),
    }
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

    /// Lo que dejaron las tareas de un proyecto y se puede ver (Proyecto › Artifacts), lo último primero:
    /// uno por archivo, con la última conversación que lo cambió. Solo lo que está en la carpeta de su
    /// tarea y sigue en disco (fuera de ella, un agente escribe sus propias notas).
    pub fn project_artifacts(&self, project_id: &str) -> R<Vec<Artifact>> {
        type Row = (String, String, String, String, String, String, i64);
        let rows: Vec<Row> = {
            let conn = self.lock();
            let mut stmt = conn
                .prepare(
                    "SELECT c.path_key, c.path, c.after_hash, r.id, r.cwd, t.id || char(10) || t.title, c.at
                     FROM changes c JOIN runs r ON r.id = c.run_id JOIN tasks t ON t.id = r.task_id
                     WHERE t.project_id = ?1 ORDER BY c.at DESC, c.id DESC",
                )
                .map_err(err)?;
            let rows = stmt
                .query_map([project_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))
                .map_err(err)?
                .collect::<Result<_, _>>()
                .map_err(err)?;
            rows
        };
        let mut out: Vec<Artifact> = Vec::new();
        let mut seen: std::collections::HashMap<String, (Option<usize>, std::collections::HashSet<String>)> = std::collections::HashMap::new();
        for (key, path, after, run_id, cwd, task, at) in rows {
            if let Some((i, hashes)) = seen.get_mut(&key) {
                if hashes.insert(after) {
                    if let Some(i) = i {
                        out[*i].versions += 1;
                    }
                }
                continue;
            }
            let kind = crate::visor::kind_of(Path::new(&path));
            let rel = rel_in(&path, &cwd);
            let shown = match (kind, rel) {
                (Some(kind), Some(rel)) if Path::new(&path).is_file() => {
                    let (task_id, title) = task.split_once('\n').unwrap_or((&task, ""));
                    out.push(Artifact { run_id, task_id: task_id.into(), title: title.into(), rel, kind: kind.into(), versions: 1, at });
                    Some(out.len() - 1)
                }
                _ => None,
            };
            seen.insert(key, (shown, std::collections::HashSet::from([after])));
        }
        Ok(out)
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
                        (SELECT c2.before_hash IS NULL FROM changes c2 WHERE c2.run_id = c.run_id AND c2.path_key = c.path_key
                           AND c2.tool NOT IN ('undo', 'redo') ORDER BY c2.id LIMIT 1)
                 FROM changes c WHERE run_id = ?1 AND tool NOT IN ('undo', 'redo') GROUP BY path_key ORDER BY MAX(at) DESC",
            )
            .map_err(err)?;
        let rows: Vec<(String, FileChanges)> = stmt
            .query_map([run_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    FileChanges {
                        path: r.get(1)?,
                        key: r.get(0)?,
                        edits: r.get(2)?,
                        added: r.get(3)?,
                        removed: r.get(4)?,
                        last_at: r.get(5)?,
                        created: r.get::<_, i64>(6)? == 1,
                        also: Vec::new(),
                        state: None,
                        why: None,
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
                 WHERE c.path_key = ?1 AND c.run_id <> ?2 AND c.tool NOT IN ('undo', 'redo')
                   AND r.task_id <> (SELECT task_id FROM runs WHERE id = ?2) ORDER BY c.at",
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

    /// Todo el diario de un archivo, del primer cambio al último, con el título de cada tarea.
    pub fn change_history(&self, key: &str) -> R<Vec<Entry>> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                "SELECT c.run_id, t.title, c.path, c.tool, c.before_hash, c.after_hash, c.at
                 FROM changes c JOIN runs r ON r.id = c.run_id JOIN tasks t ON t.id = r.task_id
                 WHERE c.path_key = ?1 ORDER BY c.at, c.id",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map([key], |r| {
                Ok(Entry { run_id: r.get(0)?, title: r.get(1)?, path: r.get(2)?, tool: r.get(3)?, before: r.get(4)?, after: r.get(5)?, at: r.get(6)? })
            })
            .map_err(err)?
            .collect::<Result<_, _>>()
            .map_err(err);
        rows
    }

    /// Ejecuciones que cambiaron alguno de estos archivos (para avisar a sus pantallas).
    pub fn runs_touching(&self, keys: &[String]) -> R<Vec<String>> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT DISTINCT run_id FROM changes WHERE path_key = ?1").map_err(err)?;
        let mut out: Vec<String> = Vec::new();
        for k in keys {
            for id in stmt.query_map([k], |r| r.get::<_, String>(0)).map_err(err)? {
                let id = id.map_err(err)?;
                if !out.contains(&id) {
                    out.push(id);
                }
            }
        }
        Ok(out)
    }

    /// Llena `state`/`why` de cada archivo comparando con su versión actual (lee las copias).
    pub fn review_states(&self, dir: &Path, run_id: &str, files: &mut [FileChanges]) {
        for f in files.iter_mut() {
            let segs = match self.change_history(&f.key) {
                Ok(h) => segments(&h, run_id),
                Err(_) => continue,
            };
            let outcome = read_current(&f.path).map_err(|e| (FileState::Conflict, e)).and_then(|cur| plan(dir, &segs, cur.as_deref(), false));
            (f.state, f.why) = match outcome {
                Ok((state, _)) => (Some(state), None),
                Err((state, why)) => (Some(state), Some(why)),
            };
        }
    }

    /// Lo que hizo una ejecución en un archivo: sus tramos con las diferencias, y su estado hoy.
    pub fn file_review(&self, dir: &Path, run_id: &str, key: &str) -> R<FileReview> {
        let history = self.change_history(key)?;
        let segs = segments(&history, run_id);
        let Some(last) = segs.last() else { return Err("ese archivo no lo cambió esta ejecución".into()) };
        let path = history[last.last].path.clone();
        let mut budget = review::MAX_SHOWN_LINES;
        let mut omitted = 0usize;
        let mut views = Vec::with_capacity(segs.len());
        for (k, seg) in segs.iter().enumerate() {
            let mut between: Vec<String> = Vec::new();
            if k > 0 {
                for e in &history[segs[k - 1].last + 1..seg.first] {
                    let what = if e.run_id != run_id {
                        format!("«{}» lo cambió", e.title)
                    } else if e.tool == "undo" {
                        "Pilas deshizo estos cambios".to_string()
                    } else if e.tool == "redo" {
                        "Pilas los volvió a aplicar".to_string()
                    } else {
                        continue;
                    };
                    if !between.contains(&what) {
                        between.push(what);
                    }
                }
                if between.is_empty() {
                    between.push("cambió fuera de Pilas (editor, comando…)".into());
                }
            }
            let after = blob_read(dir, &seg.after);
            let before = match &seg.before {
                Some(h) => blob_read(dir, h),
                None => Some(Vec::new()),
            };
            let (hunks, missing) = match (before, after) {
                (Some(b), Some(a)) => {
                    let mut hunks = review::diff(&String::from_utf8_lossy(&b), &String::from_utf8_lossy(&a));
                    // Lo muy grande se corta (se dice cuántas líneas faltan).
                    let mut kept = Vec::with_capacity(hunks.len());
                    for h in hunks.drain(..) {
                        if h.lines.len() <= budget {
                            budget -= h.lines.len();
                            kept.push(h);
                        } else {
                            omitted += h.lines.len();
                        }
                    }
                    (kept, false)
                }
                _ => (Vec::new(), true),
            };
            views.push(SegmentView { edits: seg.edits, at: history[seg.last].at, between, hunks, missing });
        }
        let created = segs[0].before.is_none();
        let text = created
            .then(|| blob_read(dir, &last.after))
            .flatten()
            .filter(|b| b.len() <= MAX_TEXT)
            .and_then(|b| String::from_utf8(b).ok());
        let (state, why) = match read_current(&path).map_err(|e| (FileState::Conflict, e)).and_then(|cur| plan(dir, &segs, cur.as_deref(), false)) {
            Ok((s, _)) => (s, None),
            Err((s, why)) => (s, Some(why)),
        };
        Ok(FileReview { path, key: key.to_string(), created, segments: views, text, omitted, state, why })
    }
}

/// Deshace (o vuelve a aplicar, si `redo`) lo que `run_id` cambió en un archivo, sobre su versión
/// actual: escribe el archivo (o lo borra, si este intento lo creó), guarda las copias y lo anota en
/// el diario (`undo`/`redo`). Quien llama cuida que nadie más lo esté escribiendo (su turno).
pub fn revert_file(db: &Db, dir: &Path, run_id: &str, key: &str, redo: bool) -> Result<Reverted, String> {
    let history = db.change_history(key)?;
    let segs = segments(&history, run_id);
    let Some(last) = segs.last() else { return Err("ese archivo no lo cambió esta ejecución".into()) };
    let path = history[last.last].path.clone();
    let current = read_current(&path)?;
    let next = match plan(dir, &segs, current.as_deref(), redo) {
        Ok((_, Some(next))) => next,
        Ok((_, None)) => return Ok(Reverted { path, changed: false, deleted: false }),
        Err((_, why)) => return Err(why),
    };
    match &next {
        Some(data) => {
            if let Some(parent) = Path::new(&path).parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("no pude crear la carpeta de {path}: {e}"))?;
            }
            std::fs::write(&path, data).map_err(|e| format!("no pude escribir {path}: {e}"))?;
        }
        None => std::fs::remove_file(&path).map_err(|e| format!("no pude borrar {path}: {e}"))?,
    }
    // Copias de las dos versiones (para volver atrás) y la entrada del diario.
    let before = current.as_deref().map(|c| blob_write(dir, c));
    let after = next.as_deref().map(|n| blob_write(dir, n)).unwrap_or_default();
    let (added, removed) = review::line_delta(
        &String::from_utf8_lossy(current.as_deref().unwrap_or_default()),
        &String::from_utf8_lossy(next.as_deref().unwrap_or_default()),
    );
    let tool = if redo { "redo" } else { "undo" };
    let change = ChangeIn { path: path.clone(), key: key.to_string(), tool: tool.into(), before, after, added, removed };
    if let Err(e) = db.change_record(run_id, &change) {
        eprintln!("[cambios] no pude anotar {tool} de {path}: {e}");
    }
    Ok(Reverted { path, changed: true, deleted: next.is_none() })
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
    fn artifacts_del_proyecto() {
        let (tmp, db) = setup();
        let cwd = tmp.0.join("repo");
        std::fs::create_dir_all(cwd.join("docs")).unwrap();
        let p = |r: &str| cwd.join(r).to_string_lossy().into_owned();
        for r in ["docs/panel.html", "notas.md", "a.rs"] {
            std::fs::write(cwd.join(r), "x").unwrap();
        }
        std::fs::write(tmp.0.join("fuera.md"), "x").unwrap();
        std::fs::create_dir_all(tmp.0.join("repo-2")).unwrap();
        std::fs::write(tmp.0.join("repo-2/otro.md"), "x").unwrap();
        let a = run(&db, "Panel", "closed", 1_000);
        let b = run(&db, "Ajustes al panel", "review", 2_000);
        db.conn_for_tests().execute("UPDATE runs SET cwd = ?1", [cwd.to_string_lossy()]).unwrap();
        db.change_record(&a, &change(&p("notas.md"), None, "n1", 1, 0)).unwrap();
        db.change_record(&a, &change(&p("docs/panel.html"), None, "h1", 1, 0)).unwrap();
        db.change_record(&b, &change(&p("docs/panel.html"), Some("h1"), "h2", 1, 0)).unwrap();
        db.change_record(&b, &change(&p("docs/panel.html"), Some("h2"), "h2", 0, 0)).unwrap();
        db.change_record(&b, &change(&p("a.rs"), None, "r1", 1, 0)).unwrap();
        db.change_record(&b, &change(&p("borrado.html"), None, "z1", 1, 0)).unwrap();
        db.change_record(&b, &change(&tmp.0.join("fuera.md").to_string_lossy(), None, "f1", 1, 0)).unwrap();
        db.change_record(&b, &change(&tmp.0.join("repo-2/otro.md").to_string_lossy(), None, "o1", 1, 0)).unwrap();
        db.conn_for_tests().execute("UPDATE changes SET at = id", []).unwrap();

        let got = db.project_artifacts(crate::db::GENERAL).unwrap();
        let short: Vec<_> = got.iter().map(|x| (x.rel.as_str(), x.kind.as_str(), x.title.as_str(), x.versions)).collect();
        assert_eq!(short, [("docs/panel.html", "page", "Ajustes al panel", 2), ("notas.md", "doc", "Panel", 1)], "ni código, ni lo borrado, ni lo de fuera (ni «repo-2», que empieza igual)");
        assert_eq!(got[0].run_id, b);
        assert!(db.project_artifacts("otro").unwrap().is_empty());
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
        // Rutas como las de cada sistema: `C:\dev\pilas\…` en Windows, `/dev/pilas/…` en macOS.
        let dev = if cfg!(windows) { r"C:\dev" } else { "/dev" };
        let p = |rel: &str| format!("{dev}{s}{}", rel.replace('/', &std::path::MAIN_SEPARATOR.to_string()), s = std::path::MAIN_SEPARATOR);
        db.change_record(&a, &change(&p("pilas/a.ts"), Some("1"), "2", 1, 0)).unwrap();
        db.change_record(&a, &change(&p("pilas/a.ts"), Some("2"), "3", 1, 0)).unwrap();
        db.change_record(&b, &change(&p("pilas/docs/b.md"), Some("1"), "2", 1, 0)).unwrap();
        db.change_record(&c, &change(&p("pilas/c.ts"), Some("1"), "2", 1, 0)).unwrap();
        db.change_record(&a, &change(&p("pilas2/fuera.ts"), Some("1"), "2", 1, 0)).unwrap();
        db.change_record(&yo, &change(&p("pilas/mio.ts"), Some("1"), "2", 1, 0)).unwrap();
        let root = format!("{}{}", path_key(&p("pilas")), std::path::MAIN_SEPARATOR);
        let open = db.changes_open_in(&root, &yo).unwrap();
        assert_eq!(
            open,
            [("Tarea A".to_string(), vec![p("pilas/a.ts")]), ("Tarea B".to_string(), vec![p("pilas/docs/b.md")])],
            "sin la cerrada, sin otro repositorio con nombre parecido y sin las propias"
        );
    }

    // ── Revisión (F2.7): deshacer y volver a aplicar sobre archivos de verdad ──

    /// Como el guardián: copia de antes y de después, entrada en el diario y el archivo escrito.
    fn edit(db: &Db, dir: &Path, run_id: &str, path: &Path, content: &str) {
        let p = path.to_string_lossy().into_owned();
        let before = std::fs::read(path).ok();
        let before_hash = before.as_deref().map(|b| blob_write(dir, b));
        let after_hash = blob_write(dir, content.as_bytes());
        let (added, removed) = review::line_delta(&String::from_utf8_lossy(before.as_deref().unwrap_or_default()), content);
        db.change_record(run_id, &ChangeIn { key: path_key(&p), path: p, tool: "edit".into(), before: before_hash, after: after_hash, added, removed }).unwrap();
        std::fs::write(path, content).unwrap();
    }

    fn lines(n: usize, changed: &[(usize, &str)]) -> String {
        (1..=n).map(|i| changed.iter().find(|(k, _)| *k == i).map(|(_, s)| format!("{s}\n")).unwrap_or_else(|| format!("línea {i}\n"))).collect()
    }

    fn state_of(db: &Db, dir: &Path, run_id: &str) -> Vec<(FileState, Option<String>)> {
        let mut files = db.changes_for_run(run_id).unwrap();
        db.review_states(dir, run_id, &mut files);
        files.into_iter().map(|f| (f.state.unwrap(), f.why)).collect()
    }

    #[test]
    fn deshacer_y_volver_a_aplicar_un_intento() {
        let (tmp, db) = setup();
        let (dir, file) = (tmp.0.join("cambios"), tmp.0.join("notas.md"));
        std::fs::write(&file, lines(10, &[])).unwrap();
        let a = run(&db, "Tarea A", "review", 0);
        edit(&db, &dir, &a, &file, &lines(10, &[(3, "tres")]));
        edit(&db, &dir, &a, &file, &lines(10, &[(3, "tres"), (9, "nueve")]));
        assert_eq!(state_of(&db, &dir, &a), [(FileState::Applied, None)]);
        let key = path_key(&file.to_string_lossy());
        // Resultados: un tramo (dos cambios seguidos) con sus diferencias.
        let rev = db.file_review(&dir, &a, &key).unwrap();
        assert_eq!((rev.segments.len(), rev.segments[0].edits, rev.created, rev.state), (1, 2, false, FileState::Applied));
        let marks: String = rev.segments[0].hunks.iter().flat_map(|h| h.lines.iter().map(|l| l.t)).collect();
        assert_eq!(marks.matches('-').count(), 2);
        assert_eq!(marks.matches('+').count(), 2);
        // Deshacer: vuelve a como estaba, y queda en el diario sin contar como trabajo del intento.
        let r = revert_file(&db, &dir, &a, &key, false).unwrap();
        assert!(r.changed && !r.deleted);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), lines(10, &[]));
        assert_eq!(state_of(&db, &dir, &a), [(FileState::Undone, None)]);
        let f = &db.changes_for_run(&a).unwrap()[0];
        assert_eq!((f.edits, f.added, f.removed), (2, 2, 2), "deshacer no suma al trabajo del intento");
        assert!(!revert_file(&db, &dir, &a, &key, false).unwrap().changed, "deshacer dos veces no hace nada");
        // Y volver a aplicarlo.
        assert!(revert_file(&db, &dir, &a, &key, true).unwrap().changed);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), lines(10, &[(3, "tres"), (9, "nueve")]));
        assert_eq!(state_of(&db, &dir, &a), [(FileState::Applied, None)]);
        // Otra tarea que lo cambie ahora ve el último cambio de A (el «volver a aplicar»).
        let b = run(&db, "Tarea B", "working", crate::db::now_ms() + 60_000);
        assert_eq!(db.change_last_other(&key, &b).unwrap().map(|o| o.title), Some("Tarea A".into()));
    }

    #[test]
    fn deshacer_no_se_lleva_lo_que_otra_cambio_despues() {
        let (tmp, db) = setup();
        let (dir, file) = (tmp.0.join("cambios"), tmp.0.join("a.ts"));
        std::fs::write(&file, lines(40, &[])).unwrap();
        let a = run(&db, "Tarea A", "review", 0);
        let b = run(&db, "Tarea B", "review", 0);
        edit(&db, &dir, &a, &file, &lines(40, &[(5, "cinco (A)")]));
        edit(&db, &dir, &b, &file, &lines(40, &[(5, "cinco (A)"), (30, "treinta (B)")]));
        // Y tú después cambiaste otra línea en tu editor.
        std::fs::write(&file, lines(40, &[(5, "cinco (A)"), (30, "treinta (B)"), (20, "veinte (yo)")])).unwrap();
        let key = path_key(&file.to_string_lossy());
        assert_eq!(state_of(&db, &dir, &a), [(FileState::Applied, None)]);
        revert_file(&db, &dir, &a, &key, false).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), lines(40, &[(30, "treinta (B)"), (20, "veinte (yo)")]), "solo se fue lo de A");
        assert_eq!(state_of(&db, &dir, &a), [(FileState::Undone, None)]);
        assert_eq!(state_of(&db, &dir, &b), [(FileState::Applied, None)], "lo de B sigue");
        revert_file(&db, &dir, &a, &key, true).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), lines(40, &[(5, "cinco (A)"), (30, "treinta (B)"), (20, "veinte (yo)")]));
    }

    #[test]
    fn tramos_cuando_otra_cambia_en_medio() {
        let (tmp, db) = setup();
        let (dir, file) = (tmp.0.join("cambios"), tmp.0.join("b.md"));
        std::fs::write(&file, lines(30, &[])).unwrap();
        let a = run(&db, "Tarea A", "review", 0);
        let b = run(&db, "Tarea B", "review", 0);
        edit(&db, &dir, &a, &file, &lines(30, &[(2, "dos (A)")]));
        edit(&db, &dir, &b, &file, &lines(30, &[(2, "dos (A)"), (15, "quince (B)")]));
        edit(&db, &dir, &a, &file, &lines(30, &[(2, "dos (A)"), (15, "quince (B)"), (28, "veintiocho (A)")]));
        let key = path_key(&file.to_string_lossy());
        let rev = db.file_review(&dir, &a, &key).unwrap();
        assert_eq!(rev.segments.len(), 2);
        assert_eq!(rev.segments[1].between, ["«Tarea B» lo cambió"]);
        revert_file(&db, &dir, &a, &key, false).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), lines(30, &[(15, "quince (B)")]));
        // Un cambio de afuera entre dos tramos propios también se dice.
        let c = run(&db, "Tarea C", "review", 0);
        let other = tmp.0.join("c.md");
        std::fs::write(&other, lines(20, &[])).unwrap();
        edit(&db, &dir, &c, &other, &lines(20, &[(1, "uno")]));
        std::fs::write(&other, lines(20, &[(1, "uno"), (10, "diez (editor)")])).unwrap();
        edit(&db, &dir, &c, &other, &lines(20, &[(1, "uno"), (10, "diez (editor)"), (19, "diecinueve")]));
        let rev = db.file_review(&dir, &c, &path_key(&other.to_string_lossy())).unwrap();
        assert_eq!(rev.segments[1].between, ["cambió fuera de Pilas (editor, comando…)"]);
    }

    #[test]
    fn archivo_nuevo_se_borra_y_vuelve() {
        let (tmp, db) = setup();
        let (dir, file) = (tmp.0.join("cambios"), tmp.0.join("docs").join("informe.md"));
        let a = run(&db, "Tarea A", "review", 0);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        edit(&db, &dir, &a, &file, "# Informe\n\nTodo bien.\n");
        let key = path_key(&file.to_string_lossy());
        let rev = db.file_review(&dir, &a, &key).unwrap();
        assert!(rev.created);
        assert_eq!(rev.text.as_deref(), Some("# Informe\n\nTodo bien.\n"), "el documento completo, para verlo");
        let r = revert_file(&db, &dir, &a, &key, false).unwrap();
        assert!(r.deleted && !file.exists());
        assert_eq!(state_of(&db, &dir, &a), [(FileState::Undone, None)]);
        revert_file(&db, &dir, &a, &key, true).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "# Informe\n\nTodo bien.\n");
        // Si alguien lo cambia después, ya no se borra solo.
        std::fs::write(&file, "# Informe\n\nTodo bien.\nY algo más.\n").unwrap();
        assert_eq!(state_of(&db, &dir, &a)[0].0, FileState::Conflict);
        assert!(revert_file(&db, &dir, &a, &key, false).is_err());
        assert!(file.exists());
    }

    #[test]
    fn conflicto_y_copia_que_falta() {
        let (tmp, db) = setup();
        let (dir, file) = (tmp.0.join("cambios"), tmp.0.join("x.ts"));
        std::fs::write(&file, lines(10, &[])).unwrap();
        let a = run(&db, "Tarea A", "review", 0);
        edit(&db, &dir, &a, &file, &lines(10, &[(4, "cuatro (A)")]));
        // Tú cambiaste esa misma línea después.
        std::fs::write(&file, lines(10, &[(4, "cuatro (yo)")])).unwrap();
        let key = path_key(&file.to_string_lossy());
        let (state, why) = state_of(&db, &dir, &a).remove(0);
        assert_eq!(state, FileState::Conflict);
        assert!(why.unwrap().contains("misma parte"));
        let err = revert_file(&db, &dir, &a, &key, false).unwrap_err();
        assert!(err.contains("misma parte"), "{err}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), lines(10, &[(4, "cuatro (yo)")]), "no se tocó");
        // Sin copias (más de 2 MB o borradas): se dice.
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::write(&file, lines(10, &[(4, "cuatro (A)")])).unwrap();
        assert_eq!(state_of(&db, &dir, &a)[0].0, FileState::Missing);
    }

    #[test]
    fn lo_que_pilas_deshizo_sigue_deshecho() {
        // Como en la prueba de la UI: el intento 1 cambia «dos», se deshace; el 2 cambia «tres» (la de
        // al lado), se deshace; vuelve el 1. El 2 sigue «deshecho» aunque su vecino cambió.
        let (tmp, db) = setup();
        let (dir, file) = (tmp.0.join("cambios"), tmp.0.join("plan.md"));
        let original = "# Plan\n\n- uno\n- dos\n- tres\n- cuatro\n";
        std::fs::write(&file, original).unwrap();
        let task = db.task_create(&NewTask { title: "Plan".into(), ..Default::default() }).unwrap();
        let attempt = |n: i64| {
            let id = new_id("r");
            db.conn_for_tests()
                .execute("INSERT INTO runs (id, task_id, attempt, state, cwd, created_at) VALUES (?1, ?2, ?3, 'review', '.', 0)", params![id, task.id, n])
                .unwrap();
            id
        };
        let (a1, a2) = (attempt(1), attempt(2));
        let key = path_key(&file.to_string_lossy());
        edit(&db, &dir, &a1, &file, "# Plan\n\n- uno\n- dos (A1)\n- tres\n- cuatro\n");
        revert_file(&db, &dir, &a1, &key, false).unwrap();
        edit(&db, &dir, &a2, &file, "# Plan\n\n- uno\n- dos\n- tres (A2)\n- cuatro\n");
        revert_file(&db, &dir, &a2, &key, false).unwrap();
        revert_file(&db, &dir, &a1, &key, true).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "# Plan\n\n- uno\n- dos (A1)\n- tres\n- cuatro\n");
        assert_eq!(state_of(&db, &dir, &a2), [(FileState::Undone, None)]);
        assert!(!revert_file(&db, &dir, &a2, &key, false).unwrap().changed, "deshacerlo otra vez no hace nada ni falla");
        // Los intentos de la misma tarea no salen como «también lo cambió otra tarea».
        assert!(db.changes_for_run(&a1).unwrap()[0].also.is_empty());
        // Volver al 2: se deshace el 1 y se aplica el 2 sobre el original.
        revert_file(&db, &dir, &a1, &key, false).unwrap();
        revert_file(&db, &dir, &a2, &key, true).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "# Plan\n\n- uno\n- dos\n- tres (A2)\n- cuatro\n");
        assert_eq!(state_of(&db, &dir, &a1), [(FileState::Undone, None)]);
        assert_eq!(state_of(&db, &dir, &a2), [(FileState::Applied, None)]);
    }

    #[test]
    fn copias_con_hash() {
        let tmp = TempDir(std::env::temp_dir().join(format!("pilas-copias-{}", new_id("d"))));
        let h = blob_write(&tmp.0, "hola\n".as_bytes());
        assert_eq!(h, sha_hex(b"hola\n"));
        // El mismo hash que el guardián (Node: createHash("sha256")).
        assert_eq!(h, "133ee989293f92736301280c6f14c89d521200c17dcdcecca30cd20705332d44");
        assert_eq!(blob_read(&tmp.0, &h).as_deref(), Some("hola\n".as_bytes()));
        assert_eq!(blob_read(&tmp.0, "abcd"), None);
        assert_eq!(blob_read(&tmp.0, "../../etc"), None, "solo hashes");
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
