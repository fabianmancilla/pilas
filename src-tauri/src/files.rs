//! Los archivos de la carpeta de una tarea, para mencionarlos con `@` (src/work/at.ts elige y ordena).
//!
//! Donde hay un repo manda git: lo suyo y lo nuevo, sin lo que ignora. Una carpeta que no es repo pero los tiene
//! adentro (una por cliente, por ejemplo) se recorre, y en cada uno vuelve a mandar git.

use std::collections::BTreeSet;
use std::path::Path;
use std::process::Stdio;

/// Más que esto no ayuda a elegir, y viaja entero a la ventana.
const MAX_FILES: usize = 60_000;
const MAX_DIRS: usize = 3_000;
const MAX_DEPTH: usize = 6;
/// Lo que se instala o se genera; además de todo lo oculto. Solo donde no hay repo que lo diga.
const SKIP: [&str; 9] = ["node_modules", "target", "dist", "build", "out", "venv", "__pycache__", "vendor", "coverage"];

#[tauri::command]
pub async fn project_files(cwd: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || list(Path::new(&cwd))).await.map_err(|e| e.to_string())
}

/// Rutas relativas a `root`, con `/` en cualquier sistema, en orden y sin repetir.
pub fn list(root: &Path) -> Vec<String> {
    let mut out = BTreeSet::new();
    let mut dirs = 0;
    collect(root, "", 0, &mut dirs, &mut out);
    out.into_iter().take(MAX_FILES).collect()
}

fn collect(dir: &Path, prefix: &str, depth: usize, dirs: &mut usize, out: &mut BTreeSet<String>) {
    *dirs += 1;
    if depth > MAX_DEPTH || *dirs > MAX_DIRS || out.len() >= MAX_FILES {
        return;
    }
    // En la carpeta de la tarea también vale estar dentro de un repo; más adentro, solo donde empieza uno.
    if depth == 0 || dir.join(".git").exists() {
        if let Some(files) = git_files(dir) {
            for f in files {
                if out.len() >= MAX_FILES {
                    return;
                }
                match f.strip_suffix('/') {
                    // Otro repo adentro: git solo dice su carpeta.
                    Some(inner) => collect(&dir.join(inner), &format!("{prefix}{f}"), depth + 1, dirs, out),
                    // Lo que borraste sigue en el índice, y un submódulo sale como si fuera archivo.
                    None if dir.join(&f).is_file() => drop(out.insert(format!("{prefix}{f}"))),
                    None => {}
                }
            }
            return;
        }
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let (Ok(kind), Ok(name)) = (e.file_type(), e.file_name().into_string()) else { continue };
        if name.starts_with('.') || out.len() >= MAX_FILES {
            continue;
        }
        if kind.is_file() {
            out.insert(format!("{prefix}{name}"));
        } else if kind.is_dir() && !SKIP.contains(&name.as_str()) {
            collect(&e.path(), &format!("{prefix}{name}/"), depth + 1, dirs, out);
        }
    }
}

/// `None`: no es un repo, o no hay git.
fn git_files(dir: &Path) -> Option<Vec<String>> {
    let mut cmd = std::process::Command::new("git");
    crate::platform::prepare_std(&mut cmd);
    let out = cmd
        .args(["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .current_dir(dir)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())?;
    Some(String::from_utf8_lossy(&out.stdout).split('\0').filter(|f| !f.is_empty()).map(str::to_string).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repos_dentro_de_una_carpeta_que_no_lo_es() {
        let root = std::env::temp_dir().join(crate::ids::new_id("archivos"));
        let write = |rel: &str| {
            let p = root.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        };
        for f in ["notas del cliente.md", "node_modules/a/index.js", ".oculto/x", "web/src/app.ts", "web/.gitignore", "web/secreto.env", "web/interno/b.ts"] {
            write(f);
        }
        std::fs::write(root.join("web/.gitignore"), "*.env\n").unwrap();
        for repo in ["web", "web/interno"] {
            assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(root.join(repo)).status().unwrap().success());
        }
        assert_eq!(list(&root), ["notas del cliente.md", "web/.gitignore", "web/interno/b.ts", "web/src/app.ts"]);
        assert_eq!(list(&root.join("web/src")), ["app.ts"], "también vale estar dentro de un repo");
        assert!(list(&root.join("no-existe")).is_empty());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
