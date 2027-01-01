//! Pilas para Windows. Lo exclusivo de Windows vive aquí, movido tal cual desde donde estaba regado en
//! `#[cfg(windows)]` (mismo comportamiento: lo cuida la CI en `windows-latest`).

use std::path::Path;

pub const NAME: &str = "Windows";

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Cuánto hace que nadie toca el teclado ni el ratón, en cualquier app.
pub fn idle() -> Option<std::time::Duration> {
    #[repr(C)]
    struct LastInput {
        size: u32,
        tick: u32,
    }
    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetLastInputInfo(info: *mut LastInput) -> i32;
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetTickCount() -> u32;
    }
    let mut info = LastInput { size: std::mem::size_of::<LastInput>() as u32, tick: 0 };
    // SAFETY: `info` es la estructura LASTINPUTINFO (dos u32) con su tamaño puesto, viva durante la llamada.
    let ok = unsafe { GetLastInputInfo(&mut info) } != 0;
    // SAFETY: sin argumentos. Los dos relojes dan la vuelta juntos cada 49 días: la resta también.
    ok.then(|| std::time::Duration::from_millis(unsafe { GetTickCount() }.wrapping_sub(info.tick) as u64))
}

/// Un cuadro del sistema con un botón, para lo que no deja abrir Pilas cuando todavía no hay ventana que lo diga. Espera a que
/// lo cierren. Va en su propio hilo: el cuadro atiende los mensajes del hilo que lo abre, y el principal está a medio arrancar.
pub fn alert(title: &str, text: &str) {
    use windows::{
        core::HSTRING,
        Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK, MB_SETFOREGROUND},
    };
    let (title, text) = (HSTRING::from(title), HSTRING::from(text));
    // SAFETY: sin ventana dueña; los dos textos viven hasta que regresa.
    let _ = std::thread::spawn(move || unsafe { MessageBoxW(None, &text, &title, MB_OK | MB_ICONERROR | MB_SETFOREGROUND) }).join();
}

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

/// Identificadores que tuvo la app antes del actual (`tauri.conf.json`).
const OLD_IDENTIFIERS: &[&str] = &["com.fabia.pilas"];

/// WebView2 guarda lo de la ventana (paneles, vista de cada proyecto, lo ya visto en cada tarea) en
/// `%LOCALAPPDATA%\<identificador>\EBWebView`. Al cambiar el identificador (12 dic: `com.fabia.pilas` →
/// `com.efeemece.pilas`) esa carpeta quedaría atrás; la primera vez con el nuevo se adopta la del anterior.
/// Antes de crear la ventana. Las instancias de prueba (`.prueba…`) tienen la suya y no se tocan.
pub fn adopt_webview_data(identifier: &str) {
    if identifier.contains(".prueba") {
        return;
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        adopt_from(Path::new(&local), identifier, OLD_IDENTIFIERS);
    }
}

fn adopt_from(local: &Path, identifier: &str, old: &[&str]) {
    let to = local.join(identifier).join("EBWebView");
    if to.exists() {
        return;
    }
    let Some(from) = old.iter().map(|o| local.join(o).join("EBWebView")).find(|p| p.is_dir()) else { return };
    if let Err(e) = std::fs::create_dir_all(local.join(identifier)) {
        return eprintln!("[webview] no pude crear {}: {e}", local.join(identifier).display());
    }
    // Mover es instantáneo y deja una sola copia; si algo la tiene abierta (una Pilas vieja), se copia.
    if std::fs::rename(&from, &to).is_ok() {
        return;
    }
    if let Err(e) = copy_dir(&from, &to) {
        eprintln!("[webview] no pude traer {} a {}: {e}", from.display(), to.display());
        let _ = std::fs::remove_dir_all(&to); // a medias no sirve: WebView2 empieza limpio
    }
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let dest = to.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &dest)?;
        } else {
            std::fs::copy(e.path(), dest)?;
        }
    }
    Ok(())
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

/// Bytes libres para este usuario en el disco donde está `path`.
pub fn disk_free(path: &Path) -> Option<u64> {
    let wide = ::windows::core::HSTRING::from(path.as_os_str());
    let mut free = 0u64;
    // SAFETY: ruta terminada en cero (HSTRING) y un entero propio donde escribir.
    unsafe { ::windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(&wide, Some(&mut free), None, None) }.ok()?;
    Some(free)
}

// ── Motor local (local.rs: «Falta el motor» → Descargar) ───────────────────────────────────────────────
//
// Movido tal cual de local.rs: curl y tar de Windows 10+, y Microsoft Defender sobre el zip.

/// `curl` que trae Windows (sin dependencias HTTPS nuevas en Pilas).
pub const CURL: &str = "curl.exe";

/// El ejecutable del motor.
pub const ENGINE_EXE: &str = "llama-server.exe";

/// Splash solo corre en Mac.
pub fn splash_ok() -> bool {
    false
}

/// Mata a un hijo de std y a los procesos que abrió, y espera a que devuelvan la memoria: en Strata, el modelo lo
/// tiene uno de esos.
pub fn kill_tree_std(child: &mut std::process::Child) {
    use ::windows::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE},
    };
    // Se abren antes de matar al padre: después, su PID podría ser de otro.
    // SAFETY: handles propios, abiertos aquí y cerrados una vez.
    let opened: Vec<_> = crate::local::descendants(child.id()).into_iter().filter_map(|pid| unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, pid) }.ok()).collect();
    let _ = child.kill();
    for h in opened {
        unsafe {
            let _ = TerminateProcess(h, 1);
            WaitForSingleObject(h, 20_000);
            let _ = CloseHandle(h);
        }
    }
}

/// Lo que dice al terminar bien.
pub const ENGINE_READY: &str = "Motor listo: huella correcta y Defender sin amenazas.";

/// Con la huella ya comprobada: lo revisa con Defender. `step` muestra el paso en la UI.
pub fn engine_scan(archive: &Path, step: &dyn Fn(&str)) -> Result<(), String> {
    step("Revisándolo con Microsoft Defender…");
    let mp = std::path::PathBuf::from(std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".into())).join("Windows Defender").join("MpCmdRun.exe");
    if mp.is_file() {
        let mut cmd = std::process::Command::new(&mp);
        prepare_std(&mut cmd);
        let st = cmd.args(["-Scan", "-ScanType", "3", "-File"]).arg(archive).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().map_err(|e| e.to_string())?;
        if st.code() == Some(2) {
            return Err("Defender encontró una amenaza en lo descargado: no se usa".into());
        }
    }
    Ok(())
}

/// Descomprime el zip con el `tar` de Windows.
pub fn engine_extract(archive: &Path, into: &Path) -> Result<(), String> {
    let mut cmd = std::process::Command::new(r"C:\Windows\System32\tar.exe");
    prepare_std(&mut cmd);
    let st = cmd.arg("-xf").arg(archive).arg("-C").arg(into).status().map_err(|e| format!("no pude descomprimir: {e}"))?;
    if !st.success() {
        return Err("no pude descomprimir el motor".into());
    }
    Ok(())
}

/// Nada que hacer: Windows no marca lo que baja curl.
pub fn engine_trust(_dir: &Path, _exe: &Path) {}

/// Control del escritorio: Windows no pide permisos de Accesibilidad ni de Grabación de pantalla.
pub fn desktop_grants() -> Option<(bool, bool)> {
    None
}

pub fn desktop_grantee() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::adopt_from;
    use std::fs;

    /// El hijo abre otro (como el Python de Strata abre su motor): al terminar no queda ninguno de los dos.
    #[test]
    fn se_van_los_que_abrio() {
        let mut child = std::process::Command::new("cmd").args(["/C", "ping -n 60 127.0.0.1 >NUL"]).spawn().unwrap();
        let t0 = std::time::Instant::now();
        let ping = loop {
            if let Some(p) = crate::local::descendants(child.id()).into_iter().find(|p| crate::gpumem::children(child.id()).contains(p)) {
                break p;
            }
            assert!(t0.elapsed().as_secs() < 10, "ping no arrancó");
            std::thread::sleep(std::time::Duration::from_millis(50));
        };
        super::kill_tree_std(&mut child);
        let _ = child.wait();
        let out = std::process::Command::new("tasklist").args(["/NH", "/FI", &format!("PID eq {ping}")]).output().unwrap();
        assert!(!String::from_utf8_lossy(&out.stdout).to_lowercase().contains("ping"), "quedó ping corriendo");
    }

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("pilas-webview-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn adopta_la_carpeta_del_identificador_anterior() {
        let local = tmp("adopta");
        fs::create_dir_all(local.join("viejo/EBWebView/Default")).unwrap();
        fs::write(local.join("viejo/EBWebView/Default/prefs"), "paneles").unwrap();
        adopt_from(&local, "nuevo", &["viejo"]);
        assert_eq!(fs::read_to_string(local.join("nuevo/EBWebView/Default/prefs")).unwrap(), "paneles");
        let _ = fs::remove_dir_all(&local);
    }

    #[test]
    fn no_pisa_la_del_identificador_actual() {
        let local = tmp("no-pisa");
        fs::create_dir_all(local.join("viejo/EBWebView")).unwrap();
        fs::write(local.join("viejo/EBWebView/prefs"), "vieja").unwrap();
        fs::create_dir_all(local.join("nuevo/EBWebView")).unwrap();
        fs::write(local.join("nuevo/EBWebView/prefs"), "actual").unwrap();
        adopt_from(&local, "nuevo", &["viejo"]);
        assert_eq!(fs::read_to_string(local.join("nuevo/EBWebView/prefs")).unwrap(), "actual");
        assert!(local.join("viejo/EBWebView/prefs").exists());
        let _ = fs::remove_dir_all(&local);
    }

    #[test]
    fn sin_anterior_no_hace_nada() {
        let local = tmp("sin");
        adopt_from(&local, "nuevo", &["viejo"]);
        assert!(!local.join("nuevo").exists());
        let _ = fs::remove_dir_all(&local);
    }
}
