//! Procesos hijos en macOS (y cualquier Unix): el equivalente del Job Object de Windows.
//!
//! Cada hijo nace como líder de su propio grupo de procesos (`prepare`), así una sola señal apaga el árbol
//! entero: él y lo que lance (los comandos de bash de Pi, los modelos del router…).
//! - `Tree` (Pi, embeddings, el router local): soltarlo mata su grupo, como cerrar su Job.
//! - `tie` (ayudantes, descargas, Vite): queda anotado y muere con Pilas.
//! - Si Pilas sale bien, `shutdown_children` mata lo que quede. Si muere de golpe (en Unix no hay un Job
//!   que el sistema cierre), un vigía —un `sh` que espera a que Pilas desaparezca— mata los grupos anotados
//!   en un archivo.
//!
//! Es seguro matar un grupo anotado: POSIX no reutiliza el número de un grupo mientras el grupo exista, y
//! los que se vaciaron se borran de la lista cada 2 s.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

static GROUPS: Mutex<BTreeSet<i32>> = Mutex::new(BTreeSet::new());

fn groups() -> MutexGuard<'static, BTreeSet<i32>> {
    GROUPS.lock().unwrap_or_else(|p| p.into_inner())
}

/// Los grupos vivos, para el vigía (uno por instancia de Pilas).
fn list_file() -> PathBuf {
    std::env::temp_dir().join(format!("pilas-hijos-{}", std::process::id()))
}

fn save(set: &BTreeSet<i32>) {
    let file = list_file();
    let text = set.iter().map(|g| g.to_string()).collect::<Vec<_>>().join(" ");
    let tmp = file.with_extension("tmp");
    if std::fs::write(&tmp, text).and_then(|_| std::fs::rename(&tmp, &file)).is_err() {
        eprintln!("[procesos] no pude anotar los procesos hijos en {}", file.display());
    }
}

/// ¿Queda algún proceso en el grupo?
fn group_alive(g: i32) -> bool {
    g > 1 && unsafe { libc::killpg(g, 0) } == 0
}

fn kill_group(g: i32) {
    // Nunca el grupo 0 (el propio) ni el 1.
    if g > 1 {
        unsafe {
            libc::killpg(g, libc::SIGKILL);
        }
    }
}

fn register(pid: u32) {
    start_guards();
    let mut g = groups();
    g.insert(pid as i32);
    save(&g);
}

fn unregister(pid: i32) {
    let mut g = groups();
    if g.remove(&pid) {
        save(&g);
    }
}

/// Las listas de instancias que ya no existen.
fn dead_lists(dir: &Path) -> BTreeSet<PathBuf> {
    let gone = |pid: i32| unsafe { libc::kill(pid, 0) } != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
    let Ok(dir) = std::fs::read_dir(dir) else { return BTreeSet::new() };
    dir.flatten()
        .filter(|e| e.file_name().to_str().and_then(|n| n.strip_prefix("pilas-hijos-")?.parse().ok()).is_some_and(|pid| pid > 1 && gone(pid)))
        .map(|e| e.path())
        .collect()
}

/// Borra las que su vigía no llegó a borrar. Solo el archivo: no se mata nada, porque esos números de grupo
/// pudieron reutilizarse. Las mira, espera y quita las que sigan ahí: si una instancia se acaba de caer, su
/// vigía todavía tiene que leer la suya para matar a sus hijos.
fn forget_dead_lists(dir: &Path, wait: impl FnOnce()) {
    let dead = dead_lists(dir);
    if dead.is_empty() {
        return;
    }
    wait();
    for list in dead_lists(dir).intersection(&dead) {
        let _ = std::fs::remove_file(list);
    }
}

/// La primera vez que hay un hijo: el vigía y la limpieza de grupos vacíos.
fn start_guards() {
    static STARTED: OnceLock<()> = OnceLock::new();
    STARTED.get_or_init(|| {
        // El vigía de la otra mira cada segundo: en 10 ya leyó su lista.
        std::thread::spawn(|| forget_dead_lists(&std::env::temp_dir(), || std::thread::sleep(Duration::from_secs(10))));
        let script = r#"while kill -0 "$1" 2>/dev/null; do sleep 1; done; [ -f "$2" ] && for g in $(cat "$2"); do kill -9 -- "-$g" 2>/dev/null; done; rm -f "$2" "$2.tmp""#;
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.arg("-c")
            .arg(script)
            .arg("pilas-vigia")
            .arg(std::process::id().to_string())
            .arg(list_file())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        // En su propio grupo: no muere con los demás ni con un Ctrl+C a la terminal.
        std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
        match cmd.spawn() {
            Ok(mut child) => {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
            }
            Err(e) => eprintln!("[procesos] sin vigía ({e}): si Pilas se cae, sus procesos hijos seguirán corriendo"),
        }
        std::thread::spawn(|| loop {
            std::thread::sleep(Duration::from_secs(2));
            let mut g = groups();
            let before = g.len();
            g.retain(|p| group_alive(*p));
            if g.len() != before {
                save(&g);
            }
        });
    });
}

/// Antes de lanzar: el hijo encabeza su propio grupo.
pub fn prepare(cmd: &mut tokio::process::Command) {
    cmd.process_group(0);
}

/// Como `prepare`, para un `Command` de std.
pub fn prepare_std(cmd: &mut std::process::Command) {
    std::os::unix::process::CommandExt::process_group(cmd, 0);
}

/// El árbol de un proceso que Pilas apaga por su cuenta: soltarlo mata su grupo.
pub struct Tree(Option<i32>);

impl Tree {
    pub fn new(child: &tokio::process::Child) -> Result<Tree, String> {
        let pid = child.id();
        if let Some(pid) = pid {
            register(pid);
        }
        Ok(Tree(pid.map(|p| p as i32)))
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        if let Some(g) = self.0 {
            kill_group(g);
            unregister(g);
        }
    }
}

/// Que un hijo de tokio muera con Pilas.
pub fn tie(child: &tokio::process::Child) {
    if let Some(pid) = child.id() {
        register(pid);
    }
}

/// Como `tie`, para un hijo de std.
pub fn tie_std(child: &std::process::Child) {
    register(child.id());
}

/// Mata a un hijo de std (atado con `tie_std`) y a todo su grupo.
pub fn kill_tree_std(child: &mut std::process::Child) {
    kill_group(child.id() as i32);
    unregister(child.id() as i32);
}

/// Al salir de Pilas: mata los grupos que queden y borra la lista (el vigía ya no tiene nada que hacer).
pub fn shutdown_children() {
    let mut g = groups();
    for p in g.iter() {
        kill_group(*p);
    }
    g.clear();
    let _ = std::fs::remove_file(list_file());
}

// ── PATH del usuario ───────────────────────────────────────────────────────────────────────────────────

/// Abierta desde Finder o el Dock, la app recibe de launchd un PATH mínimo (`/usr/bin:/bin:/usr/sbin:/sbin`):
/// no ve Homebrew, `~/.local/bin` ni nvm, y no encuentra `node`, `claude` ni `codex`. Se toma el PATH del
/// shell de login del usuario, como hace VS Code. Desde una terminal (`TERM` presente) ya es el suyo.
/// Llamar al arrancar, antes de que haya otros hilos.
pub fn prepare_env() {
    if std::env::var_os("TERM").is_some() {
        return;
    }
    let shell = std::env::var("SHELL").ok().filter(|s| s.starts_with('/')).unwrap_or_else(|| "/bin/zsh".into());
    let Some(login) = login_path(&shell, Duration::from_secs(5)) else {
        eprintln!("[pilas] no pude leer el PATH de {shell}: sigo con el de launchd");
        return;
    };
    let current = std::env::var("PATH").unwrap_or_default();
    let merged = merge_path(&login, &current);
    eprintln!("[pilas] PATH del shell de login ({shell}): {} rutas", merged.split(':').count());
    // SAFETY: al arrancar, antes de que Tauri o tokio creen hilos (el que leyó la salida ya terminó).
    unsafe { std::env::set_var("PATH", merged) };
}

const MARK: &str = "__PILAS_PATH__";

/// El PATH que ve `shell -ilc` (lee .zprofile, .zshrc…). `None` si tarda o no dice nada.
pub(crate) fn login_path(shell: &str, timeout: Duration) -> Option<String> {
    use std::io::Read;
    let mut child = std::process::Command::new(shell)
        .args(["-ilc", &format!("printf '\\n{MARK}%s{MARK}\\n' \"$PATH\"")])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        s
    });
    let t0 = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if t0.elapsed() < timeout => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
    let text = reader.join().ok()?;
    let path = text.split(MARK).nth(1)?.trim().to_string();
    (!path.is_empty()).then_some(path)
}

/// El del shell primero; después lo que solo tenía la app, sin repetir.
pub(crate) fn merge_path(login: &str, current: &str) -> String {
    let mut seen = std::collections::HashSet::new();
    login.split(':').chain(current.split(':')).filter(|p| !p.is_empty() && seen.insert(*p)).collect::<Vec<_>>().join(":")
}

/// Bytes libres para este usuario en el disco donde está `path`.
pub fn disk_free(path: &std::path::Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    // SAFETY: estructura de enteros: en ceros es válida; `c` termina en cero.
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    let ok = unsafe { libc::statvfs(c.as_ptr(), &mut s) } == 0;
    #[allow(clippy::unnecessary_cast)]
    ok.then(|| s.f_bavail as u64 * s.f_frsize as u64)
}

// ── Motor local (local.rs: «Falta el motor» → Descargar) ───────────────────────────────────────────────

/// `curl` del sistema, por ruta absoluta (abierta desde Finder, la app no ve el PATH del usuario).
pub const CURL: &str = "/usr/bin/curl";

/// El ejecutable del motor (las bibliotecas `.dylib` van a su lado: lo busca en `@loader_path`).
pub const ENGINE_EXE: &str = "llama-server";

/// Con la huella ya comprobada no hay otra revisión: en lugar de Defender, la huella fija.
pub fn engine_scan(_archive: &std::path::Path, _step: &dyn Fn(&str)) -> Result<(), String> {
    Ok(())
}

/// Descomprime el tar.gz con el `tar` del sistema (conserva los enlaces de las bibliotecas).
pub fn engine_extract(archive: &std::path::Path, into: &std::path::Path) -> Result<(), String> {
    let mut cmd = std::process::Command::new("/usr/bin/tar");
    prepare_std(&mut cmd);
    let st = cmd.arg("-xf").arg(archive).arg("-C").arg(into).stdin(std::process::Stdio::null()).status().map_err(|e| format!("no pude descomprimir: {e}"))?;
    if !st.success() {
        return Err("no pude descomprimir el motor".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_del_shell_primero_y_sin_repetir() {
        assert_eq!(merge_path("/opt/homebrew/bin:/usr/bin:/bin", "/usr/bin:/bin:/usr/sbin:/sbin"), "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin");
        assert_eq!(merge_path("", "/usr/bin"), "/usr/bin");
    }

    #[test]
    fn lee_el_path_de_un_shell_de_login() {
        let path = login_path("/bin/sh", Duration::from_secs(5)).expect("sh -ilc respondió");
        assert!(path.contains("/usr/bin") || path.contains("/bin"), "{path}");
    }

    #[test]
    fn soltar_el_arbol_mata_al_hijo_y_a_sus_nietos() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            // sh lanza un nieto (sleep) y espera: los dos en el grupo del hijo.
            let mut cmd = tokio::process::Command::new("/bin/sh");
            cmd.args(["-c", "sleep 60 & echo $!; wait"]).stdout(std::process::Stdio::piped());
            prepare(&mut cmd);
            let mut child = cmd.spawn().unwrap();
            let pid = child.id().unwrap() as i32;
            let mut out = tokio::io::BufReader::new(child.stdout.take().unwrap());
            let mut line = String::new();
            tokio::io::AsyncBufReadExt::read_line(&mut out, &mut line).await.unwrap();
            let grandchild: i32 = line.trim().parse().unwrap();
            assert!(groups().is_empty() || !groups().contains(&pid));
            let tree = Tree::new(&child).unwrap();
            assert!(groups().contains(&pid) && group_alive(pid));
            drop(tree);
            // Muere ya (sin el grupo, `sh` esperaría los 60 s de su nieto).
            tokio::time::timeout(Duration::from_secs(3), child.wait()).await.expect("el hijo sigue vivo tras soltar el árbol").unwrap();
            assert!(!groups().contains(&pid));
            // El nieto también murió (si no, `kill -0` lo encontraría).
            for _ in 0..50 {
                if unsafe { libc::kill(grandchild, 0) } != 0 {
                    return;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            panic!("el nieto {grandchild} sigue vivo");
        });
    }

    /// «Pilas» de mentira para las pruebas de abajo: lanza un hijo que dura 60 s, dice su pid y se cae
    /// (`caida`) o sale bien (`salida`). Solo corre si la lanza una de ellas.
    #[test]
    #[ignore = "la lanzan las pruebas del vigía"]
    fn pilas_de_prueba() {
        let Ok(modo) = std::env::var("PILAS_PRUEBA_VIGIA") else { return };
        let mut cmd = std::process::Command::new("/bin/sleep");
        // Sin heredar la salida: si no, la prueba esperaría a que se cierre antes de recoger a esta «Pilas».
        cmd.arg("60").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        prepare_std(&mut cmd);
        let child = cmd.spawn().unwrap();
        tie_std(&child);
        println!("HIJO {}", child.id());
        use std::io::Write;
        std::io::stdout().flush().unwrap();
        if modo == "caida" {
            // Que su vigía ya esté esperando, como el de una Pilas que llevaba rato abierta.
            std::thread::sleep(Duration::from_millis(300));
            // SIGKILL y no `abort()`: con abort, macOS arma un informe de fallo (~4 s) antes de soltar el
            // proceso y en la CI se pasaba de la ventana de la prueba.
            unsafe { libc::kill(std::process::id() as i32, libc::SIGKILL) };
            // La señal tarda un instante, y lo que sigue es la salida normal: mataría al hijo en lugar del vigía.
            loop {
                std::thread::park();
            }
        }
        shutdown_children();
        std::process::exit(0);
    }

    /// Corre una de ésas hasta que termina y devuelve el pid de su hijo.
    fn corre_pilas(modo: &str) -> i32 {
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "platform::unix::tests::pilas_de_prueba", "--ignored", "--nocapture", "--test-threads=1"])
            .env("PILAS_PRUEBA_VIGIA", modo)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        text.lines().find_map(|l| l.split("HIJO ").nth(1)).and_then(|p| p.trim().parse().ok()).expect(&format!("sin pid del hijo:\n{text}"))
    }

    fn debe_morir(pid: i32) {
        // El vigía revisa cada segundo; lo demás es margen para una CI ocupada.
        for _ in 0..100 {
            if unsafe { libc::kill(pid, 0) } != 0 {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        unsafe { libc::kill(pid, libc::SIGKILL) };
        panic!("el hijo {pid} siguió vivo después de que Pilas terminó");
    }

    #[test]
    fn si_pilas_se_cae_el_vigia_mata_a_sus_hijos() {
        debe_morir(corre_pilas("caida"));
    }

    /// La que abre enseguida no le borra su lista antes de que la lea.
    #[test]
    fn si_abre_otra_enseguida_el_vigia_los_mata_igual() {
        let hijo = corre_pilas("caida");
        corre_pilas("salida");
        debe_morir(hijo);
    }

    /// Si su vigía no llegó a borrarla (se apagó la Mac), la borra la siguiente, pero no de inmediato; y la de una
    /// que se cae mientras tanto, tampoco.
    #[test]
    fn la_lista_de_una_muerta_se_borra_con_calma() {
        let dir = std::env::temp_dir().join(format!("pilas-listas-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let muerto = || {
            let mut p = std::process::Command::new("/usr/bin/true").spawn().unwrap();
            p.wait().unwrap();
            p.id().to_string()
        };
        let [muerta, recien, viva, otra] = [muerto(), muerto(), std::process::id().to_string(), "sin-pid".into()].map(|n| dir.join(format!("pilas-hijos-{n}")));
        for lista in [&muerta, &viva, &otra] {
            std::fs::write(lista, "123").unwrap();
        }
        forget_dead_lists(&dir, || {
            assert!(muerta.exists(), "su vigía puede estar por leerla");
            std::fs::write(&recien, "123").unwrap();
        });
        assert_eq!([muerta, recien, viva, otra].map(|l| l.exists()), [false, true, true, true]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn si_pilas_sale_bien_no_deja_hijos() {
        debe_morir(corre_pilas("salida"));
    }
}
