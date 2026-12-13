//! `PILAS_HOME`: una Pilas con su propia carpeta de estado (en vez de `~/.pilas`), para probar la primera
//! vez sin tocar la real. Solo llena, al arrancar, las variables de prueba que ya existían y que no vengan
//! puestas: base (`PILAS_DB`, que además marca la instancia de prueba en tray.rs), agente (cuentas, ajustes,
//! memoria y sesiones), proyectos, versiones de Pi y motores locales. Sin `PILAS_HOME` no cambia nada.
//!
//! Lo que no se aparta: Claude Code y Codex (su sesión es la del usuario en `~/.claude` y `~/.codex`) y las
//! carpetas donde se buscan GGUF (local_found.rs).

use std::ffi::OsString;
use std::path::{Path, PathBuf};

pub const VAR: &str = "PILAS_HOME";

/// Lo que sale de `PILAS_HOME`: cada variable con su ruta dentro de la carpeta.
fn layout(home: &Path) -> [(&'static str, PathBuf); 5] {
    [
        ("PILAS_DB", home.join("pilas.db")),
        ("PILAS_AGENT_DIR", home.join("agent")),
        ("PILAS_PROJECTS_DIR", home.join("Pilas")),
        ("PILAS_PI_DIR", home.join("pi")),
        ("PILAS_MOTORES_DIR", home.join("motores")),
    ]
}

/// Qué variables poner: ninguna sin `PILAS_HOME` (o vacía); las que ya vengan puestas mandan. Una ruta
/// relativa se toma desde `cwd`.
pub fn plan(home: Option<OsString>, cwd: &Path, is_set: impl Fn(&str) -> bool) -> Vec<(&'static str, PathBuf)> {
    let Some(home) = home.filter(|h| !h.is_empty()) else { return vec![] };
    let home = PathBuf::from(home);
    let home = if home.is_absolute() { home } else { cwd.join(home) };
    layout(&home).into_iter().filter(|(k, _)| !is_set(k)).collect()
}

/// Al arrancar, antes de crear hilos (lib.rs › run): los procesos hijos (Pi, ayudantes) las heredan.
pub fn apply_env() {
    let cwd = std::env::current_dir().unwrap_or_default();
    for (k, v) in plan(std::env::var_os(VAR), &cwd, |k| std::env::var_os(k).is_some_and(|v| !v.is_empty())) {
        // SAFETY: se llama al principio de `run`, cuando todavía no hay otros hilos que lean el entorno.
        unsafe { std::env::set_var(k, &v) };
        eprintln!("[pilas] {VAR}: {k}={}", v.display());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sin_pilas_home_no_cambia_nada() {
        assert!(plan(None, Path::new("/x"), |_| false).is_empty());
        assert!(plan(Some(OsString::new()), Path::new("/x"), |_| false).is_empty());
    }

    #[test]
    fn llena_las_variables_de_prueba_dentro_de_la_carpeta() {
        let home = std::env::temp_dir().join("pilas-home-prueba");
        let p = plan(Some(home.clone().into_os_string()), Path::new("/x"), |_| false);
        let get = |k: &str| p.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone());
        assert_eq!(get("PILAS_DB"), Some(home.join("pilas.db")));
        assert_eq!(get("PILAS_AGENT_DIR"), Some(home.join("agent")));
        assert_eq!(get("PILAS_PROJECTS_DIR"), Some(home.join("Pilas")));
        assert_eq!(get("PILAS_PI_DIR"), Some(home.join("pi")));
        assert_eq!(get("PILAS_MOTORES_DIR"), Some(home.join("motores")));
        assert_eq!(p.len(), 5);
    }

    #[test]
    fn las_que_ya_vienen_puestas_mandan() {
        let home = std::env::temp_dir().join("pilas-home-prueba");
        let p = plan(Some(home.into_os_string()), Path::new("/x"), |k| k == "PILAS_DB");
        assert!(p.iter().all(|(k, _)| *k != "PILAS_DB"));
        assert_eq!(p.len(), 4);
    }

    #[test]
    fn una_ruta_relativa_se_toma_desde_la_carpeta_actual() {
        let cwd = std::env::temp_dir();
        let p = plan(Some(OsString::from("prueba-pv")), &cwd, |_| false);
        assert_eq!(p[0].1, cwd.join("prueba-pv").join("pilas.db"));
    }
}
