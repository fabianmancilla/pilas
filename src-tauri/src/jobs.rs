//! Procesos hijos atados a Pilas: si Pilas termina —aunque sea a la fuerza o por una caída— Windows
//! los mata. Es la forma estándar en Windows (Job Object con `KILL_ON_JOB_CLOSE`, como hacen cargo o
//! Chromium): el sistema cierra el handle del Job al morir el proceso dueño y con él mata a todos sus
//! miembros y a los hijos que lancen. No hace falta un servicio vigilante.
//!
//! Los procesos que Pilas necesita apagar uno por uno (Pi en `proc.rs`, el servicio de embeddings)
//! tienen además su propio Job; este es el de «todo lo demás» (ayudantes, pruebas de agentes,
//! actualizar Pi, la lista de modelos). Un proceso puede estar en varios Jobs (Windows 8+).

#[cfg(windows)]
static APP_JOB: std::sync::OnceLock<Option<win32job::Job>> = std::sync::OnceLock::new();

#[cfg(windows)]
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
#[cfg(windows)]
pub fn tie_handle(handle: isize) {
    if let Some(job) = app_job() {
        if let Err(e) = job.assign_process(handle) {
            eprintln!("[jobs] no pude atar un proceso a Pilas: {e}");
        }
    }
}

/// Como `tie_handle`, para un hijo de tokio.
pub fn tie_tokio(child: &tokio::process::Child) {
    #[cfg(windows)]
    if let Some(h) = child.raw_handle() {
        tie_handle(h as isize);
    }
    #[cfg(not(windows))]
    let _ = child;
}

/// Como `tie_handle`, para un hijo de std.
pub fn tie_std(child: &std::process::Child) {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        tie_handle(child.as_raw_handle() as isize);
    }
    #[cfg(not(windows))]
    let _ = child;
}
