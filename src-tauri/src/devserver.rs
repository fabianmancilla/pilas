//! Build de desarrollo (la Pilas de uso diario, F1 D): la ventana carga la interfaz desde Vite (`devUrl`
//! de tauri.conf.json, :1420). Si Vite no corría (p. ej. después de reiniciar la PC), la ventana se
//! quedaba en «localhost rechazó la conexión». Ahora Pilas lo arranca oculto al abrir, espera a que
//! responda y vuelve a cargar la ventana, que aún no se ve. Como a sus procesos Pi, lo mete en un Job
//! Object: se cierra con la Pilas que lo arrancó, también si esta se cae. Si ya corría (otra Pilas, una
//! terminal o `npm run tauri dev`), lo usa sin tocarlo. Con la interfaz empaquetada no hace nada.
//!
//! Corre en `setup`, que solo llega a la Pilas que se queda: una segunda (otro clic con Pilas abierta)
//! termina antes, en el plugin de «una sola instancia», sin arrancar nada.

use std::{
    fs::File,
    net::{TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use tauri::{Manager, Runtime};

/// En frío (recién encendida la PC) Vite tarda unos segundos; más que esto ya es un problema.
const READY_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug)]
pub enum Outcome {
    /// Interfaz empaquetada, o sin `devUrl`: nada que hacer.
    NotNeeded,
    /// Ya atendía alguien en el puerto.
    AlreadyUp,
    /// Lo arranqué y respondió en este tiempo.
    Started(Duration),
    /// No se pudo: por qué y dónde mirar. La ventana mostrará «no se puede acceder».
    Failed(String),
}

/// Al abrir Pilas: arranca Vite si hace falta y, si lo arrancó, vuelve a cargar la ventana principal
/// (se creó antes de `setup` y ya intentó cargar sin servidor). Lo que pase queda en la consola.
pub fn ensure_for<R: Runtime>(app: &tauri::App<R>) {
    let dev_url = app.config().build.dev_url.clone();
    match ensure(dev_url.as_ref()) {
        Outcome::Started(t) => {
            eprintln!("[pilas] arranqué Vite ({} ms)", t.as_millis());
            if let (Some(url), Some(w)) = (dev_url, app.get_webview_window("main")) {
                if let Err(e) = w.navigate(url) {
                    eprintln!("[pilas] no pude volver a cargar la ventana: {e}");
                }
            }
        }
        Outcome::Failed(why) => eprintln!("[pilas] Vite: {why}"),
        Outcome::NotNeeded | Outcome::AlreadyUp => {}
    }
}

/// Arranca Vite (`node node_modules/vite/bin/vite.js` en la raíz del repo) si nadie atiende en `devUrl`.
pub fn ensure(dev_url: Option<&tauri::Url>) -> Outcome {
    if !tauri::is_dev() {
        return Outcome::NotNeeded;
    }
    let Some(url) = dev_url else { return Outcome::NotNeeded };
    let (Some(host), Some(port)) = (url.host_str(), url.port_or_known_default()) else {
        return Outcome::NotNeeded;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if listening(host, port) {
        return Outcome::AlreadyUp;
    }
    let root = repo_root();
    let vite = root.join("node_modules").join("vite").join("bin").join("vite.js");
    if !vite.is_file() {
        return Outcome::Failed(format!("no encontré {}: corre «npm install» en {}", vite.display(), root.display()));
    }
    let node = std::env::var("PILAS_NODE").unwrap_or_else(|_| "node".into());
    let mut cmd = Command::new(node);
    cmd.arg(&vite).current_dir(&root);
    start_and_wait(cmd, host, port, &std::env::temp_dir().join("pilas-vite.log"), READY_TIMEOUT)
}

/// La raíz del repo (package.json, node_modules): la carpeta padre de src-tauri.
fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().expect("src-tauri tiene carpeta padre").to_path_buf()
}

/// ¿Alguien atiende en `host:port`? `localhost` puede ser ::1 o 127.0.0.1: se prueban todas.
fn listening(host: &str, port: u16) -> bool {
    let Ok(addrs) = (host, port).to_socket_addrs() else { return false };
    addrs.into_iter().any(|a| TcpStream::connect_timeout(&a, Duration::from_millis(300)).is_ok())
}

/// Lanza el servidor oculto, con su salida en `log`, lo ata a este proceso y espera a que atienda.
fn start_and_wait(mut cmd: Command, host: &str, port: u16, log: &Path, timeout: Duration) -> Outcome {
    cmd.stdin(Stdio::null());
    match File::create(log).and_then(|f| Ok((f.try_clone()?, f))) {
        Ok((out, err)) => {
            cmd.stdout(out).stderr(err);
        }
        Err(_) => {
            cmd.stdout(Stdio::null()).stderr(Stdio::null());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return Outcome::Failed(format!("no pude lanzar Node: {e}. ¿Está `node` en el PATH?")),
    };
    #[cfg(windows)]
    if let Err(e) = tie_to_this_process(&child) {
        eprintln!("[pilas] Vite sin Job Object ({e}): seguirá corriendo al salir");
    }
    let t0 = Instant::now();
    loop {
        if listening(host, port) {
            return Outcome::Started(t0.elapsed());
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Outcome::Failed(format!("terminó al arrancar ({status}); mira {}", log.display()));
        }
        if t0.elapsed() > timeout {
            return Outcome::Failed(format!("no respondió en {} s; mira {}", timeout.as_secs(), log.display()));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Job Object con «matar al cerrar» (como `proc.rs`). Su handle se suelta a propósito: queda abierto
/// mientras viva Pilas y Windows lo cierra al terminar el proceso, aunque sea por una caída.
#[cfg(windows)]
fn tie_to_this_process(child: &std::process::Child) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    let job = win32job::Job::create().map_err(|e| e.to_string())?;
    let mut info = job.query_extended_limit_info().map_err(|e| e.to_string())?;
    info.limit_kill_on_job_close();
    job.set_extended_limit_info(&info).map_err(|e| e.to_string())?;
    job.assign_process(child.as_raw_handle() as isize).map_err(|e| e.to_string())?;
    std::mem::forget(job);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn free_port() -> u16 {
        TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
    }

    fn node(script: String) -> Command {
        let mut cmd = Command::new(std::env::var("PILAS_NODE").unwrap_or_else(|_| "node".into()));
        cmd.args(["-e", &script]);
        cmd
    }

    fn log(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("pilas-devserver-{name}-{}.log", std::process::id()))
    }

    #[test]
    fn ve_quien_atiende_en_localhost() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(listening("localhost", port), "localhost también es 127.0.0.1");
        assert!(listening("127.0.0.1", port));
        drop(l);
        assert!(!listening("localhost", port));
    }

    #[test]
    fn sin_dev_url_no_hace_nada() {
        assert!(matches!(ensure(None), Outcome::NotNeeded));
    }

    /// Arranca un servidor que tarda en abrir el puerto y espera a que atienda; el que termina al
    /// arrancar o nunca atiende se reporta con su registro.
    #[test]
    fn arranca_y_espera_al_servidor() {
        let port = free_port();
        let ok = start_and_wait(
            node(format!("setTimeout(() => require('net').createServer().listen({port}, '127.0.0.1'), 300)")),
            "localhost",
            port,
            &log("ok"),
            Duration::from_secs(15),
        );
        assert!(matches!(ok, Outcome::Started(t) if t >= Duration::from_millis(250)), "{ok:?}");
        assert!(listening("localhost", port));

        let gone = start_and_wait(node("process.exit(3)".into()), "localhost", free_port(), &log("sale"), Duration::from_secs(15));
        assert!(matches!(&gone, Outcome::Failed(why) if why.contains("terminó") && why.contains("pilas-devserver-sale")), "{gone:?}");

        let mute = start_and_wait(node("setTimeout(() => {}, 30000)".into()), "localhost", free_port(), &log("mudo"), Duration::from_secs(1));
        assert!(matches!(&mute, Outcome::Failed(why) if why.contains("no respondió en 1 s")), "{mute:?}");
    }
}
