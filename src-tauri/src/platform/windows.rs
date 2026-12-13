//! Pilas para Windows. Lo exclusivo de Windows vive aquí, movido tal cual desde donde estaba regado en
//! `#[cfg(windows)]` (mismo comportamiento: lo cuida la CI en `windows-latest`).

use std::path::Path;

pub const NAME: &str = "Windows";

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

// ── Procesos hijos ─────────────────────────────────────────────────────────────────────────────────────
//
// Job Object con `KILL_ON_JOB_CLOSE` (la forma estándar en Windows, como cargo o Chromium): el sistema
// cierra el handle del Job al morir el proceso dueño —aunque sea a la fuerza o por una caída— y con él mata
// a todos sus miembros y a los hijos que lancen. No hace falta un vigía.

/// Antes de lanzar: sin ventana de consola.
pub fn prepare(cmd: &mut tokio::process::Command) {
    cmd.creation_flags(CREATE_NO_WINDOW);
}

/// Como `prepare`, para un `Command` de std.
pub fn prepare_std(cmd: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

/// El árbol de un proceso que Pilas apaga por su cuenta (Pi, embeddings, el router local): su propio Job.
/// Soltarlo mata al proceso y a todo lo que lanzó.
pub struct Tree {
    _job: win32job::Job,
}

impl Tree {
    pub fn new(child: &tokio::process::Child) -> Result<Tree, String> {
        let job = win32job::Job::create().map_err(|e| format!("Job Object: {e}"))?;
        let mut info = job.query_extended_limit_info().map_err(|e| format!("Job Object: {e}"))?;
        info.limit_kill_on_job_close();
        job.set_extended_limit_info(&info).map_err(|e| format!("Job Object: {e}"))?;
        if let Some(handle) = child.raw_handle() {
            job.assign_process(handle as isize).map_err(|e| format!("Job Object: {e}"))?;
        }
        Ok(Tree { _job: job })
    }
}

/// El Job de «todo lo demás» (ayudantes, pruebas de agentes, actualizar Pi, la lista de modelos, Vite).
/// Un proceso puede estar en varios Jobs (Windows 8+).
static APP_JOB: std::sync::OnceLock<Option<win32job::Job>> = std::sync::OnceLock::new();

fn app_job() -> Option<&'static win32job::Job> {
    APP_JOB
        .get_or_init(|| {
            let make = || -> Result<win32job::Job, win32job::JobError> {
                let job = win32job::Job::create()?;
                let mut info = job.query_extended_limit_info()?;
                info.limit_kill_on_job_close();
                job.set_extended_limit_info(&info)?;
                Ok(job)
            };
            make().map_err(|e| eprintln!("[jobs] no pude crear el Job Object de Pilas: {e}")).ok()
        })
        .as_ref()
}

/// Ata un proceso (por su handle) al Job de Pilas. Llamarlo justo después de lanzarlo: los hijos que
/// cree desde entonces quedan dentro también.
fn tie_handle(handle: isize) {
    if let Some(job) = app_job() {
        if let Err(e) = job.assign_process(handle) {
            eprintln!("[jobs] no pude atar un proceso a Pilas: {e}");
        }
    }
}

/// Que un hijo de tokio muera con Pilas.
pub fn tie(child: &tokio::process::Child) {
    if let Some(h) = child.raw_handle() {
        tie_handle(h as isize);
    }
}

/// Como `tie`, para un hijo de std.
pub fn tie_std(child: &std::process::Child) {
    use std::os::windows::io::AsRawHandle;
    tie_handle(child.as_raw_handle() as isize);
}

/// Al salir: nada que hacer, el sistema cierra los Jobs.
pub fn shutdown_children() {}

// ── Entorno y escritorio ───────────────────────────────────────────────────────────────────────────────

/// Al arrancar, con un solo hilo: el entorno que heredan Pi y bash (rutas /tmp de Git Bash, shellenv.rs).
pub fn prepare_env() {
    crate::shellenv::apply();
}

/// Plugins que solo usa Windows: ninguno (los avisos son toasts de WinRT, en inbox.rs).
pub fn with_plugins<R: tauri::Runtime>(b: tauri::Builder<R>) -> tauri::Builder<R> {
    b
}

/// «Mostrar en carpeta»: el Explorador con el archivo marcado.
pub fn reveal(p: &Path) -> Result<(), String> {
    std::process::Command::new("explorer.exe").arg(format!("/select,{}", p.display())).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// En Windows no hay «reabrir» (clic en el Dock): la ventana se abre desde la bandeja.
pub fn reopened(_event: &tauri::RunEvent) -> bool {
    false
}
