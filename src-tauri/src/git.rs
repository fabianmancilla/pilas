//! Cerrar el ciclo de git desde Cambios (src/views/GitSection.tsx): commit, rama, subir, PR y su CI.
//!
//! Todo corre con el `git` y el `gh` del usuario, con su nombre y sus permisos; Pilas no firma nada. No mergea,
//! no reescribe historia y no fuerza: si GitHub rechaza algo, se dice y ya. La ventana solo puede nombrar un repo
//! de esa ejecución (`one`), nunca una carpeta cualquiera.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::State;
use tokio::io::AsyncWriteExt;

use crate::db::Db;

type DbState<'a> = State<'a, Arc<Db>>;

const READ: u64 = 30;
/// Un commit corre los ganchos del repo (pruebas, formato), y subir también puede.
const WRITE: u64 = 600;
/// Los que viajan a la ventana, primero los de la tarea; `dirty_total` dice cuántos son.
const MAX_DIRTY: usize = 300;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Dirty {
    pub path: String,
    /// `new`, `changed`, `deleted`, `renamed` o `conflict`.
    pub kind: &'static str,
    /// Lo cambió esta tarea (cualquiera de sus intentos).
    pub mine: bool,
    /// De dónde venía, si cambió de nombre.
    #[serde(skip)]
    pub from: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Repo {
    pub root: String,
    pub name: String,
    /// `None`: suelto en un commit, sin rama.
    pub branch: Option<String>,
    pub head: Option<String>,
    /// La principal de GitHub, si se sabe.
    pub main: Option<String>,
    /// A cuáles se podría abrir un PR: la principal y las de costumbre que existan.
    pub bases: Vec<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub remote: Option<String>,
    pub github: bool,
    pub dirty: Vec<Dirty>,
    pub dirty_total: usize,
    pub mine: usize,
    /// Los títulos de lo que esta rama tiene de más sobre la principal (el más nuevo primero).
    pub commits: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Check {
    pub name: String,
    /// `ok`, `fail`, `run` o `skip`.
    pub state: &'static str,
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pr {
    pub number: i64,
    pub title: String,
    pub url: String,
    /// `OPEN`, `MERGED` o `CLOSED`.
    pub state: String,
    pub draft: bool,
    pub base: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Github {
    pub pr: Option<Pr>,
    pub checks: Vec<Check>,
}

// ── Comandos ───────────────────────────────────────────────────────────────────────────────────────────

/// Los repos que toca una ejecución: el de su carpeta y los de lo que cambió la tarea.
#[tauri::command]
pub async fn git_state(db: DbState<'_>, run_id: String) -> Result<Vec<Repo>, String> {
    let mut out = Vec::new();
    for (root, mine) in repos_of(&db, &run_id)? {
        out.push(read_repo(&root, &mine).await?);
    }
    Ok(out)
}

/// El PR de la rama y su CI; sin PR, el CI de su último commit si ya está arriba.
#[tauri::command]
pub async fn git_github(db: DbState<'_>, run_id: String, root: String) -> Result<Github, String> {
    let (root, mine) = one(&db, &run_id, &root)?;
    let repo = read_repo(&root, &mine).await?;
    let mut found = Github::default();
    let (Some(branch), true) = (&repo.branch, repo.github) else { return Ok(found) };
    if repo.main.as_deref() != Some(branch) {
        let out = run("gh", &root, &["pr", "view", "--json", "number,title,url,state,isDraft,baseRefName,statusCheckRollup"], None, READ).await?;
        if out.ok {
            let v: Value = serde_json::from_str(&out.text).map_err(|e| format!("no entendí a gh: {e}"))?;
            found = read_pr(&v);
        } else if !out.err.contains("no pull requests found") {
            return Err(gh_error(&out));
        }
    }
    if let (None, Some(head), Some(_), 0) = (&found.pr, &repo.head, &repo.upstream, repo.ahead) {
        let out = run("gh", &root, &["run", "list", "--commit", head, "--limit", "30", "--json", "workflowName,status,conclusion,url"], None, READ).await?;
        if !out.ok {
            return Err(gh_error(&out));
        }
        found.checks = read_runs(&serde_json::from_str(&out.text).unwrap_or_default());
    }
    Ok(found)
}

/// `all`: todo lo pendiente del repo; si no, solo lo que cambió la tarea (lo demás se queda como está, también lo
/// que ya estaba preparado). `branch`: antes, crea esa rama y se pasa a ella.
#[tauri::command]
pub async fn git_commit(db: DbState<'_>, run_id: String, root: String, message: String, all: bool, branch: Option<String>) -> Result<(), String> {
    idle(&db, &run_id)?;
    let (root, mine) = one(&db, &run_id, &root)?;
    commit(&root, &mine, &message, all, branch.as_deref()).await
}

#[tauri::command]
pub async fn git_push(db: DbState<'_>, run_id: String, root: String) -> Result<(), String> {
    let (root, mine) = one(&db, &run_id, &root)?;
    push(&root, &mine).await
}

#[tauri::command]
pub async fn git_pr_create(db: DbState<'_>, run_id: String, root: String, title: String, body: String, base: String, draft: bool) -> Result<String, String> {
    let (root, mine) = one(&db, &run_id, &root)?;
    let repo = read_repo(&root, &mine).await?;
    let branch = repo.branch.ok_or("no estás en una rama")?;
    if title.trim().is_empty() {
        return Err("el PR necesita un título".into());
    }
    if !repo.bases.contains(&base) || base == branch {
        return Err(format!("no puedo abrir el PR hacia «{base}»"));
    }
    let mut args = vec!["pr", "create", "--title", title.trim(), "--body-file", "-", "--base", &base, "--head", &branch];
    if draft {
        args.push("--draft");
    }
    let out = run("gh", &root, &args, Some(body), 60).await?;
    if !out.ok {
        return Err(gh_error(&out));
    }
    out.text.lines().rev().find(|l| l.starts_with("http")).map(str::to_string).ok_or_else(|| "GitHub no devolvió la liga del PR".into())
}

// ── De qué repos se trata ──────────────────────────────────────────────────────────────────────────────

/// Raíz del repo → lo que cambió ahí la tarea, relativo a la raíz.
fn repos_of(db: &Db, run_id: &str) -> Result<BTreeMap<PathBuf, HashSet<String>>, String> {
    let run = db.run_get(run_id)?.ok_or("la ejecución no existe")?;
    let mut out: BTreeMap<PathBuf, HashSet<String>> = BTreeMap::new();
    if let Some(root) = root_of(Path::new(&run.cwd)) {
        out.entry(root).or_default();
    }
    for r in db.runs_for_task(&run.task_id)? {
        for f in db.changes_for_run(&r.id)? {
            let path = Path::new(&r.cwd).join(&f.path); // si es absoluta, se queda
            let Some(root) = path.parent().and_then(root_of) else { continue };
            if let Ok(rel) = path.strip_prefix(&root) {
                let rel = rel.to_string_lossy().replace('\\', "/");
                out.entry(root).or_default().insert(rel);
            }
        }
    }
    Ok(out)
}

fn root_of(dir: &Path) -> Option<PathBuf> {
    dir.ancestors().find(|d| d.join(".git").exists()).map(Path::to_path_buf)
}

fn one(db: &Db, run_id: &str, root: &str) -> Result<(PathBuf, HashSet<String>), String> {
    repos_of(db, run_id)?.into_iter().find(|(r, _)| r.to_string_lossy() == root).ok_or_else(|| "ese repo no es de esta tarea".into())
}

/// A medio cambio, el commit se llevaría un archivo a la mitad.
fn idle(db: &Db, run_id: &str) -> Result<(), String> {
    let run = db.run_get(run_id)?.ok_or("la ejecución no existe")?;
    match db.runs_for_task(&run.task_id)?.iter().any(|r| r.state.is_active()) {
        true => Err("la tarea está trabajando: espera a que termine o detenla".into()),
        false => Ok(()),
    }
}

// ── git ────────────────────────────────────────────────────────────────────────────────────────────────

struct Out {
    ok: bool,
    text: String,
    err: String,
}

async fn run(bin: &str, dir: &Path, args: &[&str], stdin: Option<String>, secs: u64) -> Result<Out, String> {
    let mut cmd = tokio::process::Command::new(bin);
    crate::platform::prepare(&mut cmd);
    cmd.args(args)
        .current_dir(dir)
        // Sin terminal: que falle y lo diga, en vez de quedarse esperando una contraseña.
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        // Un archivo que se llama `*.md` o `:algo` es ese archivo, no un patrón.
        .env("GIT_LITERAL_PATHSPECS", "1")
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound if bin == "gh" => "Falta gh, el programa de GitHub (cli.github.com).".to_string(),
        _ => format!("no pude correr {bin}: {e}"),
    })?;
    if let (Some(text), Some(mut pipe)) = (stdin, child.stdin.take()) {
        let _ = pipe.write_all(text.as_bytes()).await;
    }
    let out = tokio::time::timeout(Duration::from_secs(secs), child.wait_with_output())
        .await
        .map_err(|_| format!("{bin} {} no terminó en {secs} s", args.first().unwrap_or(&"")))?
        .map_err(|e| e.to_string())?;
    let s = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
    Ok(Out { ok: out.status.success(), text: s(&out.stdout), err: s(&out.stderr) })
}

/// Lo que git contestó, o su error (las últimas líneas: ahí está lo que falló en un gancho).
async fn git(root: &Path, args: &[&str], stdin: Option<String>, secs: u64) -> Result<String, String> {
    let out = run("git", root, args, stdin, secs).await?;
    if out.ok {
        return Ok(out.text);
    }
    let said = format!("{}\n{}", out.text.trim(), out.err.trim());
    let lines: Vec<&str> = said.trim().lines().collect();
    Err(lines[lines.len().saturating_sub(14)..].join("\n"))
}

async fn git_line(root: &Path, args: &[&str]) -> Option<String> {
    git(root, args, None, READ).await.ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty())
}

async fn read_repo(root: &Path, mine: &HashSet<String>) -> Result<Repo, String> {
    let text = git(root, &["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], None, READ).await?;
    let mut repo = read_status(&text, mine);
    repo.root = root.to_string_lossy().into_owned();
    repo.name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();

    let remotes = git_line(root, &["remote"]).await.unwrap_or_default();
    let from_upstream = repo.upstream.as_deref().and_then(|u| u.split('/').next()).filter(|r| remotes.lines().any(|x| x == *r));
    repo.remote = from_upstream.or_else(|| remotes.lines().find(|r| *r == "origin")).or_else(|| remotes.lines().next()).map(str::to_string);
    let Some(remote) = repo.remote.clone() else { return Ok(repo) };
    repo.github = git_line(root, &["remote", "get-url", &remote]).await.is_some_and(|u| u.contains("github.com"));

    let refs = git_line(root, &["for-each-ref", "--format=%(refname:lstrip=3) %(symref:lstrip=3)", &format!("refs/remotes/{remote}")]).await.unwrap_or_default();
    let named = |n: &str| refs.lines().any(|l| l.split(' ').next() == Some(n));
    repo.main = refs
        .lines()
        .find_map(|l| l.strip_prefix("HEAD ").filter(|m| !m.is_empty()).map(str::to_string))
        .or_else(|| ["main", "master"].into_iter().find(|n| named(n)).map(str::to_string));
    repo.bases = repo.main.iter().map(String::as_str).chain(["develop", "main", "master"]).filter(|n| named(n)).fold(Vec::new(), |mut xs, n| {
        if !xs.iter().any(|x| x == n) {
            xs.push(n.to_string());
        }
        xs
    });
    if repo.head.is_some() {
        // Una rama que nunca se ha subido no dice cuánto le falta: lo que no está en ningún remoto.
        if repo.upstream.is_none() {
            repo.ahead = git_line(root, &["rev-list", "--count", "HEAD", "--not", "--remotes"]).await.and_then(|n| n.parse().ok()).unwrap_or(0);
        }
        if let Some(main) = repo.main.as_deref().filter(|m| Some(*m) != repo.branch.as_deref()) {
            let since = format!("{remote}/{main}..HEAD");
            repo.commits = git_line(root, &["log", "--no-merges", "--format=%s", "-n", "30", &since]).await.map(|t| t.lines().map(str::to_string).collect()).unwrap_or_default();
        }
    }
    Ok(repo)
}

/// `git status --porcelain=v2 --branch -z`.
fn read_status(text: &str, mine: &HashSet<String>) -> Repo {
    let mine: HashSet<String> = mine.iter().map(|p| p.to_lowercase()).collect();
    let is_mine = |p: &str| mine.contains(&p.to_lowercase());
    let mut repo = Repo::default();
    let mut dirty: Vec<Dirty> = Vec::new();
    let mut parts = text.split('\0');
    while let Some(line) = parts.next() {
        let field = |n: usize| line.splitn(n + 1, ' ').nth(n).unwrap_or_default().to_string();
        let kind_of = |xy: &str| match xy {
            _ if xy.contains('D') => "deleted",
            _ if xy.starts_with('A') => "new",
            _ => "changed",
        };
        if let Some(h) = line.strip_prefix("# branch.") {
            let (key, value) = h.split_once(' ').unwrap_or((h, ""));
            match key {
                "oid" => repo.head = Some(value.to_string()).filter(|v| v != "(initial)"),
                "head" => repo.branch = Some(value.to_string()).filter(|v| v != "(detached)"),
                "upstream" => repo.upstream = Some(value.to_string()),
                "ab" => {
                    let n = |i: usize| value.split(' ').nth(i).and_then(|x| x[1..].parse().ok()).unwrap_or(0);
                    (repo.ahead, repo.behind) = (n(0), n(1));
                }
                _ => {}
            }
        } else if line.starts_with("1 ") {
            let path = field(8);
            dirty.push(Dirty { mine: is_mine(&path), kind: kind_of(&field(1)), path, from: None });
        } else if line.starts_with("2 ") {
            let (path, from) = (field(9), parts.next().unwrap_or_default().to_string());
            dirty.push(Dirty { mine: is_mine(&path) || is_mine(&from), kind: "renamed", path, from: Some(from) });
        } else if line.starts_with("u ") {
            let path = field(10);
            dirty.push(Dirty { mine: is_mine(&path), kind: "conflict", path, from: None });
        } else if let Some(path) = line.strip_prefix("? ") {
            dirty.push(Dirty { mine: is_mine(path), kind: "new", path: path.to_string(), from: None });
        }
    }
    dirty.sort_by_key(|d| !d.mine); // estable: cada grupo sigue por ruta
    repo.dirty_total = dirty.len();
    repo.mine = dirty.iter().filter(|d| d.mine).count();
    dirty.truncate(MAX_DIRTY.max(repo.mine));
    repo.dirty = dirty;
    repo
}

async fn commit(root: &Path, mine: &HashSet<String>, message: &str, all: bool, branch: Option<&str>) -> Result<(), String> {
    if message.trim().is_empty() {
        return Err("escribe qué cambió".into());
    }
    let repo = read_repo(root, mine).await?;
    if repo.dirty.iter().any(|d| d.kind == "conflict") {
        return Err("hay archivos en conflicto: primero hay que resolverlos".into());
    }
    let paths: String = repo.dirty.iter().filter(|d| d.mine).flat_map(|d| [Some(&d.path), d.from.as_ref()]).flatten().flat_map(|p| [p.as_str(), "\0"]).collect();
    if if all { repo.dirty_total == 0 } else { paths.is_empty() } {
        return Err("no hay nada pendiente: actualiza y revisa".into());
    }
    if let Some(name) = branch.map(str::trim) {
        if git(root, &["check-ref-format", "--branch", name], None, READ).await.is_err() {
            return Err(format!("«{name}» no sirve como nombre de rama"));
        }
        git(root, &["switch", "--create", name], None, WRITE).await?;
    }
    if all {
        git(root, &["add", "--all"], None, WRITE).await?;
        git(root, &["commit", "--message", message.trim()], None, WRITE).await?;
    } else {
        let list = ["--pathspec-from-file=-", "--pathspec-file-nul"];
        git(root, &["add", "--all", list[0], list[1]], Some(paths.clone()), WRITE).await?;
        git(root, &["commit", "--message", message.trim(), "--only", list[0], list[1]], Some(paths), WRITE).await?;
    }
    Ok(())
}

async fn push(root: &Path, mine: &HashSet<String>) -> Result<(), String> {
    let repo = read_repo(root, mine).await?;
    let branch = repo.branch.ok_or("no estás en una rama")?;
    let remote = repo.remote.ok_or("este repo no tiene a dónde subir")?;
    // Con otro nombre allá arriba, sube a ese.
    let there = repo.upstream.as_deref().and_then(|u| u.strip_prefix(&format!("{remote}/"))).unwrap_or(&branch).to_string();
    let out = run("git", root, &["push", "--set-upstream", &remote, &format!("HEAD:refs/heads/{there}")], None, WRITE).await?;
    if out.ok {
        return Ok(());
    }
    if out.err.contains("fetch first") || out.err.contains("non-fast-forward") {
        return Err(format!("Arriba hay commits en «{there}» que aquí no están. Hay que traerlos primero: pídeselo al agente."));
    }
    let lines: Vec<&str> = out.err.trim().lines().collect();
    Err(lines[lines.len().saturating_sub(14)..].join("\n"))
}

// ── gh ─────────────────────────────────────────────────────────────────────────────────────────────────

fn gh_error(out: &Out) -> String {
    let e = out.err.trim();
    match e.contains("gh auth login") || e.contains("not logged") {
        true => "gh no tiene tu sesión de GitHub: corre `gh auth login` en una terminal.".into(),
        false => e.lines().take(6).collect::<Vec<_>>().join("\n"),
    }
}

fn text(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn state_of(status: &str, conclusion: &str) -> &'static str {
    match (status.to_uppercase().as_str(), conclusion.to_uppercase().as_str()) {
        (_, "SUCCESS") => "ok",
        (_, "SKIPPED" | "NEUTRAL" | "STALE") => "skip",
        ("COMPLETED", _) => "fail",
        _ => "run",
    }
}

fn read_pr(v: &Value) -> Github {
    let checks = v["statusCheckRollup"].as_array().into_iter().flatten().map(|c| match c.get("context").and_then(Value::as_str) {
        // Un servicio de fuera (Vercel, por ejemplo) solo manda su estado.
        Some(name) => {
            let s = text(c, "state");
            let state = match s.as_str() {
                "SUCCESS" => "ok",
                "FAILURE" | "ERROR" => "fail",
                _ => "run",
            };
            Check { name: name.into(), state, url: text(c, "targetUrl") }
        }
        None => Check { name: text(c, "name"), state: state_of(&text(c, "status"), &text(c, "conclusion")), url: text(c, "detailsUrl") },
    });
    Github {
        checks: newest(checks.collect()),
        pr: Some(Pr { number: v["number"].as_i64().unwrap_or(0), title: text(v, "title"), url: text(v, "url"), state: text(v, "state"), draft: v["isDraft"].as_bool().unwrap_or(false), base: text(v, "baseRefName") }),
    }
}

/// `gh run list`: la más nueva primero.
fn read_runs(v: &Value) -> Vec<Check> {
    let mut seen = HashSet::new();
    v.as_array()
        .into_iter()
        .flatten()
        .map(|r| Check { name: text(r, "workflowName"), state: state_of(&text(r, "status"), &text(r, "conclusion")), url: text(r, "url") })
        .filter(|c| seen.insert(c.name.clone()))
        .collect()
}

/// Un trabajo que se repitió sale dos veces en el PR: vale el último.
fn newest(checks: Vec<Check>) -> Vec<Check> {
    let mut out: Vec<Check> = Vec::new();
    for c in checks {
        match out.iter_mut().find(|x| x.name == c.name) {
            Some(x) => *x = c,
            None => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    async fn repo_with_remote() -> (TempDir, PathBuf) {
        let tmp = TempDir(std::env::temp_dir().join(crate::ids::new_id("git")));
        let root = tmp.0.join("repo");
        std::fs::create_dir_all(root.join("src")).unwrap();
        git(&tmp.0, &["init", "-q", "--bare", "-b", "main", "arriba.git"], None, READ).await.unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &["config", "user.name", "Prueba"],
            &["config", "user.email", "prueba@example.com"],
            &["config", "commit.gpgsign", "false"],
            &["config", "core.autocrlf", "false"],
            &["remote", "add", "origin", "../arriba.git"],
        ] {
            git(&root, args, None, READ).await.unwrap();
        }
        for (f, t) in [("a.ts", "1"), ("b.ts", "1"), ("viejo.ts", "uno\ndos\ntres\ncuatro\n")] {
            std::fs::write(root.join(f), t).unwrap();
        }
        commit(&root, &HashSet::new(), "primero", true, None).await.unwrap();
        push(&root, &HashSet::new()).await.unwrap();
        (tmp, root)
    }

    fn set(xs: &[&str]) -> HashSet<String> {
        xs.iter().map(|x| x.to_string()).collect()
    }

    #[tokio::test]
    async fn commit_solo_de_la_tarea_y_subirlo_en_otra_rama() {
        let (_tmp, root) = repo_with_remote().await;
        let mine = set(&["a.ts", "src/con espacio ñ.ts", "nuevo.ts", "viejo.ts", "*.md"]);
        std::fs::write(root.join("a.ts"), "2").unwrap();
        std::fs::write(root.join("src/con espacio ñ.ts"), "x").unwrap();
        #[cfg(unix)]
        std::fs::write(root.join("*.md"), "literal").unwrap();
        std::fs::rename(root.join("viejo.ts"), root.join("nuevo.ts")).unwrap();
        // De otra tarea: uno preparado y uno suelto que el patrón `*.md` se llevaría.
        std::fs::write(root.join("b.ts"), "2").unwrap();
        std::fs::write(root.join("ajeno.md"), "x").unwrap();
        git(&root, &["add", "b.ts"], None, READ).await.unwrap();

        let before = read_repo(&root, &mine).await.unwrap();
        assert_eq!((before.branch.as_deref(), before.upstream.as_deref(), before.ahead), (Some("main"), Some("origin/main"), 0));
        assert_eq!((before.main.as_deref(), before.bases.as_slice()), (Some("main"), &["main".to_string()][..]));
        assert!(before.dirty.iter().take(before.mine).all(|d| d.mine), "primero lo de la tarea");
        assert!(!before.github);

        assert!(commit(&root, &mine, "  ", false, None).await.is_err());
        assert!(commit(&root, &mine, "x", false, Some("no sirve..")).await.unwrap_err().contains("nombre de rama"));
        commit(&root, &mine, "Lo mío", false, Some("tarea/lo-mio")).await.unwrap();

        let after = read_repo(&root, &mine).await.unwrap();
        assert_eq!(after.branch.as_deref(), Some("tarea/lo-mio"));
        assert_eq!((after.mine, after.ahead, after.commits.as_slice()), (0, 1, &["Lo mío".to_string()][..]));
        let left: Vec<&str> = after.dirty.iter().map(|d| d.path.as_str()).collect();
        assert_eq!(left, ["b.ts", "ajeno.md"], "lo ajeno no entró");
        assert_eq!(git(&root, &["diff", "--cached", "--name-only"], None, READ).await.unwrap().trim(), "b.ts", "y sigue preparado");
        assert!(commit(&root, &mine, "otra vez", false, None).await.unwrap_err().contains("no hay nada"));

        push(&root, &mine).await.unwrap();
        let up = read_repo(&root, &mine).await.unwrap();
        assert_eq!((up.upstream.as_deref(), up.ahead), (Some("origin/tarea/lo-mio"), 0));

        commit(&root, &mine, "Todo", true, None).await.unwrap();
        assert_eq!(read_repo(&root, &mine).await.unwrap().dirty_total, 0);
    }

    #[tokio::test]
    async fn lo_que_no_se_puede_se_dice() {
        let (tmp, root) = repo_with_remote().await;
        // Alguien más subió a main.
        git(&tmp.0, &["clone", "-q", "arriba.git", "otro"], None, READ).await.unwrap();
        let other = tmp.0.join("otro");
        for args in [["config", "user.name", "Otra"], ["config", "user.email", "otra@example.com"], ["config", "commit.gpgsign", "false"]] {
            git(&other, &args, None, READ).await.unwrap();
        }
        std::fs::write(other.join("c.ts"), "x").unwrap();
        commit(&other, &HashSet::new(), "de otra persona", true, None).await.unwrap();
        push(&other, &HashSet::new()).await.unwrap();
        std::fs::write(root.join("a.ts"), "2").unwrap();
        commit(&root, &set(&["a.ts"]), "mío", false, None).await.unwrap();
        let e = push(&root, &HashSet::new()).await.unwrap_err();
        assert!(e.contains("Hay que traerlos primero"), "{e}");

        // Un gancho que falla: su mensaje, y nada quedó en la historia.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let hook = root.join(".git/hooks/pre-commit");
            std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
            std::fs::write(&hook, "#!/bin/sh\necho 'faltan pruebas' >&2\nexit 1\n").unwrap();
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::write(root.join("a.ts"), "3").unwrap();
            assert!(commit(&root, &set(&["a.ts"]), "no pasa", false, None).await.unwrap_err().contains("faltan pruebas"));
            assert_eq!(git_line(&root, &["log", "-1", "--format=%s"]).await.as_deref(), Some("mío"));
        }
    }

    #[test]
    fn ci_de_un_pr() {
        let v = serde_json::json!({"number": 7, "title": "T", "url": "u", "state": "OPEN", "isDraft": true, "baseRefName": "develop", "statusCheckRollup": [
            {"__typename": "CheckRun", "name": "build", "status": "COMPLETED", "conclusion": "FAILURE", "detailsUrl": "b1"},
            {"__typename": "CheckRun", "name": "build", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "b2"},
            {"__typename": "CheckRun", "name": "e2e", "status": "IN_PROGRESS", "conclusion": "", "detailsUrl": "e"},
            {"__typename": "CheckRun", "name": "docs", "status": "COMPLETED", "conclusion": "SKIPPED", "detailsUrl": "d"},
            {"__typename": "CheckRun", "name": "lint", "status": "COMPLETED", "conclusion": "TIMED_OUT", "detailsUrl": "l"},
            {"__typename": "StatusContext", "context": "vercel", "state": "PENDING", "targetUrl": "v"}
        ]});
        let got = read_pr(&v);
        assert_eq!(got.checks.iter().map(|c| (c.name.as_str(), c.state)).collect::<Vec<_>>(), [("build", "ok"), ("e2e", "run"), ("docs", "skip"), ("lint", "fail"), ("vercel", "run")]);
        assert!(got.pr.unwrap().draft);
        let runs = serde_json::json!([{"workflowName": "CI", "status": "queued", "conclusion": "", "url": "2"}, {"workflowName": "CI", "status": "completed", "conclusion": "failure", "url": "1"}]);
        assert_eq!(read_runs(&runs), [Check { name: "CI".into(), state: "run", url: "2".into() }]);
    }
}
