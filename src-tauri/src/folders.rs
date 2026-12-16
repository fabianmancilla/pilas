//! Carpetas de trabajo (F5 · «Nuevo proyecto» y «Cambiar carpeta», docs/UX-INICIO-Y-NAVEGACION.md §11):
//! las sugeridas, explorar el equipo sin salir de Pilas y soltar carpetas del Explorador sobre la
//! ventana. Aquí solo se lee; hacer la carpeta de un proyecto nuevo y validar la elegida es de db.rs.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use serde::Serialize;
use tauri::State;

use crate::db::{folder_key, Db};
use crate::knowledge::project_key;

type DbState<'a> = State<'a, Arc<Db>>;

/// Cuántas carpetas sugiere «Nuevo proyecto».
const SUGGESTED: usize = 6;
/// Una carpeta con más subcarpetas se muestra cortada (p. ej. `C:\Windows\WinSxS`).
const LIST_MAX: usize = 400;

/// El proyecto (activo o archivado) que ya trabaja en una carpeta.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Owner {
    pub id: String,
    pub name: String,
    pub archived: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub path: String,
    /// Como se ve: «Documentos» en vez de «Documents», «Disco D:».
    pub name: String,
    /// Es la raíz de un repositorio git.
    pub git: bool,
    pub project: Option<Owner>,
    /// De dónde es (sugeridas: «dev», «Documentos») o qué es (unidades: su etiqueta).
    pub hint: Option<String>,
    /// Una unidad, en «Este equipo».
    pub drive: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Crumb {
    pub name: String,
    pub path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    /// `None` = «Este equipo»: tus carpetas y las unidades.
    pub path: Option<String>,
    pub crumbs: Vec<Crumb>,
    pub folders: Vec<Folder>,
    /// Las que no se muestran (más de `LIST_MAX`).
    pub more: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderInfo {
    #[serde(flatten)]
    pub folder: Folder,
    /// Dentro de un repositorio (aunque no sea su raíz), y en qué rama.
    pub repo: bool,
    pub branch: Option<String>,
    /// Pilas la hizo: está en la carpeta de proyectos (`~/Pilas`).
    pub made: bool,
}

/// «Elegir otra carpeta…»: las subcarpetas de `path` (sin ocultas ni de sistema), o «Este equipo» sin él.
/// `~` es tu carpeta (ahí empieza el explorador).
#[tauri::command]
pub async fn folders_list(db: DbState<'_>, path: Option<String>) -> Result<Listing, String> {
    let db = db.inner().clone();
    blocking(move || {
        let owners = owners(&db)?;
        let names = Names::new();
        match path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
            None => Ok(Listing { path: None, crumbs: vec![], folders: this_pc(&owners, &names), more: 0 }),
            Some("~") => list_dir(&dirs::home_dir().ok_or("no encontré tu carpeta de usuario")?, &owners, &names),
            // «C:» solo sería la carpeta actual de esa unidad, no su raíz.
            Some(p) if p.len() == 2 && p.ends_with(':') => list_dir(Path::new(&format!("{p}\\")), &owners, &names),
            Some(p) => list_dir(Path::new(p), &owners, &names),
        }
    })
    .await
}

/// «Nuevo proyecto» › Sugeridas: donde trabajaste hace poco.
#[tauri::command]
pub async fn folders_suggested(db: DbState<'_>) -> Result<Vec<Folder>, String> {
    let db = db.inner().clone();
    blocking(move || {
        let owners = owners(&db)?;
        Ok(suggest(&suggest_roots(), &owners, &Names::new(), db.projects_dir(), SUGGESTED))
    })
    .await
}

/// Lo que sirve para decidir sobre una carpeta elegida o soltada (y la línea de «Trabaja en» del proyecto).
#[tauri::command]
pub async fn folder_info(db: DbState<'_>, path: String) -> Result<FolderInfo, String> {
    let db = db.inner().clone();
    blocking(move || info(&db, &path)).await
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| format!("carpetas: {e}"))?
}

/// Carpeta (sin mayúsculas ni barra final) → su proyecto, activos y archivados.
fn owners(db: &Db) -> Result<HashMap<String, Owner>, String> {
    Ok(db
        .projects_list(true)?
        .into_iter()
        .map(|p| (folder_key(&p.folder), Owner { id: p.id, name: p.name, archived: p.archived_at.is_some() }))
        .collect())
}

/// Nombres como los muestra Windows en español para las carpetas conocidas («Documents» → «Documentos»),
/// estén donde estén (OneDrive las puede mover).
#[derive(Default)]
struct Names {
    known: Vec<(String, &'static str)>,
}

impl Names {
    fn new() -> Self {
        let known = [
            (dirs::desktop_dir(), "Escritorio"),
            (dirs::document_dir(), "Documentos"),
            (dirs::download_dir(), "Descargas"),
            (dirs::picture_dir(), "Imágenes"),
            (dirs::video_dir(), "Videos"),
            (dirs::audio_dir(), "Música"),
        ];
        Names { known: known.into_iter().filter_map(|(d, n)| Some((folder_key(&d?.to_string_lossy()), n))).collect() }
    }

    fn shown(&self, path: &Path) -> String {
        let key = folder_key(&path.to_string_lossy());
        if let Some((_, n)) = self.known.iter().find(|(k, _)| *k == key) {
            return (*n).to_string();
        }
        match path.file_name() {
            Some(n) => n.to_string_lossy().into_owned(),
            None => drive_name(path),
        }
    }
}

/// «C:\» → «Disco C:»; una ruta de red se queda como es.
fn drive_name(root: &Path) -> String {
    let s = root.to_string_lossy();
    let s = s.trim_end_matches(['\\', '/']);
    if s.len() == 2 && s.ends_with(':') { format!("Disco {}", s.to_uppercase()) } else { s.to_string() }
}

fn folder_at(path: &Path, owners: &HashMap<String, Owner>, names: &Names) -> Folder {
    let s = path.to_string_lossy().into_owned();
    Folder {
        name: names.shown(path),
        git: path.join(".git").exists(),
        project: owners.get(&folder_key(&s)).cloned(),
        hint: None,
        drive: false,
        path: s,
    }
}

/// Las subcarpetas de `dir`, ordenadas como las lee una persona (sin distinguir acentos ni mayúsculas).
fn list_dir(dir: &Path, owners: &HashMap<String, Owner>, names: &Names) -> Result<Listing, String> {
    let dir = std::path::absolute(dir).unwrap_or_else(|_| dir.to_path_buf());
    let entries = std::fs::read_dir(&dir).map_err(|e| format!("no pude abrir {}: {}", dir.display(), why(&e)))?;
    let mut folders: Vec<Folder> = entries.flatten().filter(visible_dir).map(|e| folder_at(&e.path(), owners, names)).collect();
    folders.sort_by_cached_key(|f| sort_key(&f.name));
    let more = folders.len().saturating_sub(LIST_MAX);
    folders.truncate(LIST_MAX);
    Ok(Listing { path: Some(dir.to_string_lossy().into_owned()), crumbs: crumbs(&dir, names), folders, more })
}

fn why(e: &std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::PermissionDenied => "Windows no deja leerla".into(),
        std::io::ErrorKind::NotFound => "ya no existe".into(),
        _ => e.to_string(),
    }
}

fn sort_key(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| match c {
            'á' | 'à' | 'ä' | 'â' => 'a',
            'é' | 'è' | 'ë' | 'ê' => 'e',
            'í' | 'ì' | 'ï' | 'î' => 'i',
            'ó' | 'ò' | 'ö' | 'ô' => 'o',
            'ú' | 'ù' | 'ü' | 'û' => 'u',
            c => c,
        })
        .collect()
}

/// Una carpeta que se ofrece: ni oculta ni de sistema, ni de las que empiezan con «.» o «$»
/// (`.git`, `$Recycle.Bin`). Los enlaces a carpetas (uniones) cuentan.
fn visible_dir(e: &std::fs::DirEntry) -> bool {
    let name = e.file_name();
    let name = name.to_string_lossy();
    if name.starts_with('.') || name.starts_with('$') {
        return false;
    }
    let Ok(ft) = e.file_type() else { return false };
    if !(ft.is_dir() || (ft.is_symlink() && e.path().is_dir())) {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const HIDDEN_OR_SYSTEM: u32 = 0x2 | 0x4;
        if e.metadata().is_ok_and(|m| m.file_attributes() & HIDDEN_OR_SYSTEM != 0) {
            return false;
        }
    }
    true
}

/// «Este equipo › Disco C: › Users › usuario»: cada paso con su ruta.
fn crumbs(dir: &Path, names: &Names) -> Vec<Crumb> {
    let mut out = vec![];
    let mut acc = PathBuf::new();
    for c in dir.components() {
        match c {
            Component::Prefix(_) => acc.push(c.as_os_str()),
            Component::RootDir => {
                acc.push(c.as_os_str());
                out.push(Crumb { name: drive_name(&acc), path: acc.to_string_lossy().into_owned() });
            }
            Component::Normal(_) => {
                acc.push(c.as_os_str());
                out.push(Crumb { name: names.shown(&acc), path: acc.to_string_lossy().into_owned() });
            }
            _ => {}
        }
    }
    out
}

/// La raíz del explorador: tu carpeta, Escritorio, Documentos, Descargas y las unidades.
fn this_pc(owners: &HashMap<String, Owner>, names: &Names) -> Vec<Folder> {
    let mut out = vec![];
    if let Some(home) = dirs::home_dir() {
        let mut f = folder_at(&home, owners, names);
        f.hint = Some("tu carpeta".into());
        out.push(f);
    }
    for dir in [dirs::desktop_dir(), dirs::document_dir(), dirs::download_dir()].into_iter().flatten() {
        if dir.is_dir() {
            out.push(folder_at(&dir, owners, names));
        }
    }
    out.extend(drives());
    out
}

#[cfg(windows)]
fn drives() -> Vec<Folder> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetLogicalDrives() -> u32;
        fn GetDriveTypeW(root: *const u16) -> u32;
        fn GetVolumeInformationW(
            root: *const u16,
            name: *mut u16,
            name_len: u32,
            serial: *mut u32,
            max_component: *mut u32,
            flags: *mut u32,
            fs_name: *mut u16,
            fs_name_len: u32,
        ) -> i32;
    }
    const NO_ROOT: u32 = 1;
    const REMOVABLE: u32 = 2;
    const REMOTE: u32 = 4;
    const CDROM: u32 = 5;
    use std::ptr::null_mut;
    let mask = unsafe { GetLogicalDrives() };
    let mut out = vec![];
    // Sin A: ni B: (disqueteras): preguntarles puede tardar.
    for i in 2..26u32 {
        if mask & (1 << i) == 0 {
            continue;
        }
        let letter = char::from(b'A' + i as u8);
        let root = format!("{letter}:\\");
        let wide: Vec<u16> = root.encode_utf16().chain(Some(0)).collect();
        let kind = unsafe { GetDriveTypeW(wide.as_ptr()) };
        if kind == NO_ROOT {
            continue;
        }
        // Las de red y los CD no se consultan: una desconectada puede tardar en contestar.
        let label = if kind == REMOTE || kind == CDROM {
            None
        } else {
            let mut buf = [0u16; 261];
            let ok = unsafe { GetVolumeInformationW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32, null_mut(), null_mut(), null_mut(), null_mut(), 0) };
            if ok == 0 && kind == REMOVABLE {
                continue; // lector sin tarjeta
            }
            let n = buf.iter().position(|&c| c == 0).unwrap_or(0);
            Some(String::from_utf16_lossy(&buf[..n])).filter(|s| ok != 0 && !s.trim().is_empty())
        };
        let hint = match (kind, label) {
            (REMOTE, _) => Some("en red".to_string()),
            (_, Some(l)) => Some(l),
            (REMOVABLE, None) => Some("USB".to_string()),
            _ => None,
        };
        out.push(Folder { path: root, name: format!("Disco {letter}:"), git: false, project: None, hint, drive: true });
    }
    out
}

#[cfg(not(windows))]
fn drives() -> Vec<Folder> {
    vec![Folder { path: "/".into(), name: "Disco".into(), git: false, project: None, hint: None, drive: true }]
}

/// Donde la gente suele tener su trabajo: repositorios, Documentos y el Escritorio.
fn suggest_roots() -> Vec<PathBuf> {
    let mut roots = vec![];
    if let Some(home) = dirs::home_dir() {
        for sub in ["dev", "source/repos", "repos", "code", "src", "Projects", "Proyectos", "git", "GitHub"] {
            roots.extend(sub.split('/').try_fold(home.clone(), |dir, part| on_disk(&dir, part)));
        }
    }
    if let Some(docs) = dirs::document_dir() {
        roots.extend(on_disk(&docs, "GitHub"));
        roots.push(docs);
    }
    roots.extend(dirs::desktop_dir());
    let mut seen = HashSet::new();
    roots.retain(|r| r.is_dir() && seen.insert(folder_key(&r.to_string_lossy())));
    roots
}

/// Las subcarpetas de `roots` con actividad más reciente (la carpeta o, en un repositorio, su último
/// commit, cambio de rama o `git add`). Sin las que ya son de un proyecto, las que hizo Pilas ni las
/// raíces mismas (Documentos › GitHub es un contenedor, no un proyecto).
fn suggest(roots: &[PathBuf], owners: &HashMap<String, Owner>, names: &Names, pilas_dir: &Path, limit: usize) -> Vec<Folder> {
    let pilas = folder_key(&pilas_dir.to_string_lossy());
    let inside_pilas = format!("{pilas}\\");
    let root_keys: HashSet<String> = roots.iter().map(|r| folder_key(&r.to_string_lossy())).collect();
    let mut seen = HashSet::new();
    let mut found: Vec<(SystemTime, Folder)> = vec![];
    for root in roots {
        let Ok(entries) = std::fs::read_dir(root) else { continue };
        let hint = names.shown(root);
        for e in entries.flatten().filter(visible_dir) {
            let path = e.path();
            let key = folder_key(&path.to_string_lossy());
            if owners.contains_key(&key) || key == pilas || key.starts_with(&inside_pilas) || root_keys.contains(&key) || !seen.insert(key) {
                continue;
            }
            let Some(when) = last_activity(&path) else { continue };
            let mut f = folder_at(&path, owners, names);
            f.hint = Some(hint.clone());
            found.push((when, f));
        }
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().take(limit).map(|(_, f)| f).collect()
}

/// La carpeta como está escrita en el disco («Dev» aunque se busque «dev»): Windows no distingue
/// mayúsculas, pero las rutas que se muestran sí.
fn on_disk(parent: &Path, name: &str) -> Option<PathBuf> {
    let want = name.to_lowercase();
    std::fs::read_dir(parent).ok()?.flatten().find(|e| e.file_name().to_string_lossy().to_lowercase() == want).map(|e| e.path())
}

fn last_activity(dir: &Path) -> Option<SystemTime> {
    let git = dir.join(".git");
    [dir.to_path_buf(), git.join("index"), git.join("HEAD"), git.join("logs").join("HEAD"), git.join("FETCH_HEAD")]
        .iter()
        .filter_map(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok())
        .max()
}

fn info(db: &Db, path: &str) -> Result<FolderInfo, String> {
    let p = Path::new(path.trim());
    if path.trim().is_empty() || !p.is_dir() {
        return Err(format!("no es una carpeta (o ya no existe): {path}"));
    }
    let p = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    let folder = folder_at(&p, &owners(db)?, &Names::new());
    let root = project_key(&p);
    let repo = root.join(".git").exists();
    let inside_pilas = format!("{}\\", folder_key(&db.projects_dir().to_string_lossy()));
    Ok(FolderInfo {
        made: folder_key(&folder.path).starts_with(&inside_pilas),
        branch: if repo { branch_of(&root) } else { None },
        repo,
        folder,
    })
}

/// La rama de un repositorio («main»), o el commit corto si no está en ninguna. Con `.git` como archivo
/// (worktree, submódulo) no se sabe.
fn branch_of(root: &Path) -> Option<String> {
    let head = std::fs::read_to_string(root.join(".git").join("HEAD")).ok()?;
    let head = head.trim();
    match head.strip_prefix("ref: ") {
        Some(r) => Some(r.strip_prefix("refs/heads/").unwrap_or(r).to_string()),
        None => head.get(..7).map(str::to_string),
    }
}

/// Lo que se soltó → las carpetas (con su ruta) y cuántos archivos venían (esos no abren un proyecto).
/// Lo mismo en Windows y en macOS: la página recibe el mismo `folderDropped`.
#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
fn dropped(paths: Vec<String>) -> crate::pool::AppEvent {
    let (folders, files): (Vec<String>, Vec<String>) = paths.into_iter().partition(|p| Path::new(p).is_dir());
    crate::pool::AppEvent::FolderDropped { folders, files: files.len() }
}

/// Soltar carpetas de Finder sobre la ventana: platform/macos.rs lee las rutas del arrastre. A diferencia
/// de Windows, la página no manda nada (`src/work/drop.ts`).
#[cfg(target_os = "macos")]
pub fn install_drop<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    use tauri::Manager;
    let app = window.app_handle().clone();
    crate::platform::on_file_drop(window, move |paths| {
        if let Some(pool) = app.try_state::<Arc<crate::pool::Pool>>() {
            pool.announce(dropped(paths));
        }
    });
}

/// Lo que la página manda al soltar algo del Explorador (`src/work/drop.ts`). Va como cadena JSON: Tauri
/// también recibe el mensaje, no lo entiende y lo reporta con su texto, que la página reconoce y calla.
#[cfg(windows)]
const DROP_MESSAGE: &str = "\"pilas:soltar\"";

/// Soltar carpetas del Explorador sobre la ventana. La página solo ve nombres, no rutas: manda lo que
/// soltaste con `chrome.webview.postMessageWithAdditionalObjects` y aquí WebView2 da la ruta de cada uno.
/// El soltar de Tauri no sirve: está apagado (`dragDropEnabled: false`) para poder arrastrar tareas
/// dentro de la página.
#[cfg(windows)]
pub fn install_drop<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    use tauri::Manager;
    use webview2_com::{take_pwstr, WebMessageReceivedEventHandler};
    use windows::core::PWSTR;

    let app = window.app_handle().clone();
    let installed = window.with_webview(move |wv| {
        let Ok(core) = (unsafe { wv.controller().CoreWebView2() }) else { return };
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut msg = PWSTR::null();
            if unsafe { args.TryGetWebMessageAsString(&mut msg) }.is_err() || take_pwstr(msg) != DROP_MESSAGE {
                return Ok(());
            }
            if let Some(pool) = app.try_state::<Arc<crate::pool::Pool>>() {
                pool.announce(dropped(dropped_paths(&args)));
            }
            Ok(())
        }));
        let mut token = 0i64;
        if let Err(e) = unsafe { core.add_WebMessageReceived(&handler, &mut token) } {
            eprintln!("[pilas] soltar carpetas: {e}");
        }
    });
    if let Err(e) = installed {
        eprintln!("[pilas] soltar carpetas: {e}");
    }
}

/// Las rutas de lo que vino con el mensaje: archivos y carpetas soltados (`File` o `FileSystemHandle`).
#[cfg(windows)]
fn dropped_paths(args: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2WebMessageReceivedEventArgs) -> Vec<String> {
    use webview2_com::take_pwstr;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2File, ICoreWebView2FileSystemHandle, ICoreWebView2WebMessageReceivedEventArgs2,
    };
    use windows::core::{Interface, PWSTR};

    let mut out = vec![];
    let Ok(args) = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>() else { return out };
    let Ok(objects) = (unsafe { args.AdditionalObjects() }) else { return out };
    let mut n = 0u32;
    if unsafe { objects.Count(&mut n) }.is_err() {
        return out;
    }
    for i in 0..n {
        let Ok(obj) = (unsafe { objects.GetValueAtIndex(i) }) else { continue };
        let mut path = PWSTR::null();
        let ok = if let Ok(f) = obj.cast::<ICoreWebView2File>() {
            unsafe { f.Path(&mut path) }.is_ok()
        } else if let Ok(h) = obj.cast::<ICoreWebView2FileSystemHandle>() {
            unsafe { h.Path(&mut path) }.is_ok()
        } else {
            false
        };
        if ok {
            out.push(take_pwstr(path));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    struct Tmp(PathBuf);
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tmp(tag: &str) -> Tmp {
        let d = std::env::temp_dir().join(format!("pilas-carpetas-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        Tmp(d)
    }
    /// Fecha de modificación de un archivo o una carpeta (en Windows, abrir una carpeta pide
    /// FILE_FLAG_BACKUP_SEMANTICS; en macOS una carpeta no se abre para escribir, pero el dueño puede
    /// cambiarle la fecha abierta solo para leer).
    fn touch(p: &Path, t: SystemTime) {
        let mut o = std::fs::OpenOptions::new();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            o.write(true);
            o.custom_flags(0x0200_0000);
        }
        #[cfg(not(windows))]
        if p.is_dir() {
            o.read(true);
        } else {
            o.write(true);
        }
        o.open(p).unwrap().set_modified(t).unwrap();
    }
    fn owner(path: &Path, name: &str) -> (String, Owner) {
        (folder_key(&path.to_string_lossy()), Owner { id: format!("p-{name}"), name: name.into(), archived: false })
    }

    #[test]
    fn listar_sin_ocultas_y_con_lo_que_sirve_para_decidir() {
        let t = tmp("lista");
        for d in ["b", "Árbol", "A", ".oculta", "repo/.git", "$papelera", "Escondida"] {
            std::fs::create_dir_all(t.0.join(d)).unwrap();
        }
        std::fs::write(t.0.join("notas.txt"), "x").unwrap();
        #[cfg(windows)]
        assert!(std::process::Command::new("attrib").arg("+h").arg(t.0.join("Escondida")).status().unwrap().success());
        let owners = HashMap::from([owner(&t.0.join("A"), "Alfa")]);
        let l = list_dir(&t.0, &owners, &Names::default()).unwrap();
        let names: Vec<&str> = l.folders.iter().map(|f| f.name.as_str()).collect();
        #[cfg(windows)]
        assert_eq!(names, ["A", "Árbol", "b", "repo"]);
        assert!(l.folders.iter().find(|f| f.name == "repo").unwrap().git);
        assert_eq!(l.folders[0].project.as_ref().unwrap().name, "Alfa");
        assert_eq!(l.crumbs.last().unwrap().path, t.0.to_string_lossy());
        assert!(list_dir(&t.0.join("no-existe"), &owners, &Names::default()).unwrap_err().contains("ya no existe"));
    }

    #[cfg(windows)]
    #[test]
    fn migas_de_una_ruta() {
        let c = crumbs(Path::new(r"C:\Users\usuario\dev"), &Names::default());
        assert_eq!(c.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["Disco C:", "Users", "usuario", "dev"]);
        assert_eq!(c.iter().map(|c| c.path.as_str()).collect::<Vec<_>>(), [r"C:\", r"C:\Users", r"C:\Users\usuario", r"C:\Users\usuario\dev"]);
        assert_eq!(drive_name(Path::new(r"d:\")), "Disco D:");
    }

    #[test]
    fn sugeridas_por_su_ultima_actividad() {
        let t = tmp("sugeridas");
        let (dev, docs) = (t.0.join("dev"), t.0.join("Docs"));
        for d in ["viejo/.git", "nuevo/.git", "suelta", "propia", "Pilas/General"] {
            std::fs::create_dir_all(dev.join(d)).unwrap();
        }
        std::fs::create_dir_all(docs.join("Facturas")).unwrap();
        let now = SystemTime::now();
        let ago = |h: u64| now - Duration::from_secs(h * 3600);
        for (repo, h) in [("viejo", 72), ("nuevo", 1)] {
            let index = dev.join(repo).join(".git").join("index");
            std::fs::write(&index, "x").unwrap();
            touch(&index, ago(h));
            touch(&dev.join(repo), ago(240));
        }
        touch(&dev.join("suelta"), ago(48));
        touch(&dev.join("propia"), now);
        touch(&dev.join("Pilas"), now);
        touch(&docs.join("Facturas"), ago(5));
        let owners = HashMap::from([owner(&dev.join("propia"), "Propia")]);
        let s = suggest(&[dev.clone(), docs.clone()], &owners, &Names::default(), &dev.join("Pilas"), 3);
        assert_eq!(s.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(), ["nuevo", "Facturas", "suelta"]);
        assert_eq!(s.iter().map(|f| f.hint.as_deref().unwrap()).collect::<Vec<_>>(), ["dev", "Docs", "dev"]);
        assert!(s[0].git && !s[1].git);
    }

    #[test]
    fn rama_de_un_repositorio() {
        let t = tmp("rama");
        std::fs::create_dir_all(t.0.join(".git")).unwrap();
        std::fs::write(t.0.join(".git").join("HEAD"), "ref: refs/heads/main\n").unwrap();
        assert_eq!(branch_of(&t.0).as_deref(), Some("main"));
        std::fs::write(t.0.join(".git").join("HEAD"), "3f89fca7a704cee10dcb3654c1dbb8941d178313\n").unwrap();
        assert_eq!(branch_of(&t.0).as_deref(), Some("3f89fca"));
        assert_eq!(branch_of(&t.0.join("nada")), None);
    }

    /// Lo soltado (Windows y macOS) → carpetas con su ruta y cuántos archivos; lo que ya no existe
    /// cuenta como archivo, como antes.
    #[test]
    fn soltar_separa_carpetas_y_archivos() {
        let t = tmp("soltar");
        std::fs::create_dir_all(t.0.join("Proyecto con espacios")).unwrap();
        std::fs::write(t.0.join("notas.txt"), "x").unwrap();
        let p = |n: &str| t.0.join(n).to_string_lossy().into_owned();
        let crate::pool::AppEvent::FolderDropped { folders, files } = dropped(vec![p("notas.txt"), p("Proyecto con espacios"), p("no-existe")]) else {
            panic!("otro evento")
        };
        assert_eq!(folders, [p("Proyecto con espacios")]);
        assert_eq!(files, 2);
        let crate::pool::AppEvent::FolderDropped { folders, files } = dropped(vec![]) else { panic!("otro evento") };
        assert!(folders.is_empty() && files == 0);
    }
}
