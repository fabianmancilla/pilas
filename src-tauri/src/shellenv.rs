//! Entorno que heredan Pi y sus comandos de bash en Windows.
//!
//! Git Bash traduce rutas como `/tmp/x.mjs` a `C:\Users\…\Temp\x.mjs` cuando llama a un programa
//! nativo (node, python…). Si Pilas se abre desde una terminal que apaga esa traducción
//! (`MSYS_NO_PATHCONV`, `MSYS2_ARG_CONV_EXCL`) o que pone `TEMP=/tmp`, el modelo escribe un script en
//! `/tmp` con bash y luego `node /tmp/x.mjs` lo busca en `C:\tmp` y falla (medido en el banco del
//! agente, 10 dic). Abierta desde el menú de Windows no pasa; esto deja el entorno igual en ambos casos.
//! Se aplica una vez al arrancar, antes de crear hilos, y todos los procesos hijos lo heredan.

/// Un cambio al entorno: `None` = quitar la variable.
#[derive(Debug, PartialEq)]
pub struct Change {
    pub key: &'static str,
    pub value: Option<String>,
}

const QUITAR: [&str; 2] = ["MSYS_NO_PATHCONV", "MSYS2_ARG_CONV_EXCL"];

fn is_windows_path(p: &str) -> bool {
    let b = p.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')) || p.starts_with(r"\\")
}

/// Decide los cambios a partir de una lectura del entorno (pura, para probarla).
pub fn changes(get: impl Fn(&str) -> Option<String>) -> Vec<Change> {
    let mut out: Vec<Change> = QUITAR.iter().filter(|k| get(k).is_some()).map(|k| Change { key: k, value: None }).collect();
    let temp = get("LOCALAPPDATA")
        .filter(|d| is_windows_path(d))
        .map(|d| format!(r"{}\Temp", d.trim_end_matches(['\\', '/'])))
        .or_else(|| get("USERPROFILE").filter(|d| is_windows_path(d)).map(|d| format!(r"{}\AppData\Local\Temp", d.trim_end_matches(['\\', '/']))));
    if let Some(temp) = temp {
        for key in ["TEMP", "TMP"] {
            if !get(key).is_some_and(|v| is_windows_path(&v)) {
                out.push(Change { key, value: Some(temp.clone()) });
            }
        }
    }
    out
}

/// Aplica los cambios al proceso de Pilas. Llamar al principio de `run()`, con un solo hilo.
pub fn apply() {
    if !cfg!(windows) {
        return;
    }
    for c in changes(|k| std::env::var(k).ok()) {
        // SAFETY: se llama al arrancar, antes de que Tauri o tokio creen hilos.
        unsafe {
            match &c.value {
                Some(v) => std::env::set_var(c.key, v),
                None => std::env::remove_var(c.key),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn with(vars: &[(&str, &str)]) -> Vec<Change> {
        let m: HashMap<String, String> = vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        changes(|k| m.get(k).cloned())
    }

    #[test]
    fn abierta_desde_windows_no_cambia_nada() {
        let t = r"C:\Users\usuario\AppData\Local\Temp";
        assert!(with(&[("LOCALAPPDATA", r"C:\Users\usuario\AppData\Local"), ("TEMP", t), ("TMP", t)]).is_empty());
    }

    #[test]
    fn abierta_desde_una_terminal_que_apaga_la_traduccion() {
        let c = with(&[
            ("LOCALAPPDATA", r"C:\Users\usuario\AppData\Local"),
            ("MSYS_NO_PATHCONV", "1"),
            ("MSYS2_ARG_CONV_EXCL", "*"),
            ("TEMP", "/tmp"),
            ("TMP", r"C:\Users\usuario\AppData\Local\Temp"),
        ]);
        assert_eq!(
            c,
            vec![
                Change { key: "MSYS_NO_PATHCONV", value: None },
                Change { key: "MSYS2_ARG_CONV_EXCL", value: None },
                Change { key: "TEMP", value: Some(r"C:\Users\usuario\AppData\Local\Temp".into()) },
            ]
        );
    }

    #[test]
    fn sin_localappdata_usa_el_perfil_y_sin_ninguno_no_inventa() {
        let c = with(&[("USERPROFILE", r"C:\Users\usuario\"), ("TEMP", "/tmp"), ("TMP", "/tmp")]);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].value.as_deref(), Some(r"C:\Users\usuario\AppData\Local\Temp"));
        assert!(with(&[("TEMP", "/tmp")]).is_empty());
    }
}
