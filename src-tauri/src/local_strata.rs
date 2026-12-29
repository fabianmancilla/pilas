//! Strata (github.com/Niko1221/Strata, MIT): en Windows, el motor de los modelos que en este equipo rinden más con
//! él que con llama.cpp (medido: docs/MOTORES-LOCALES.md §6 y §9.0.1).
//!
//! Son dos piezas, el **control** (un servidor compatible con OpenAI, con su propio Python) y el **motor** de cada
//! familia de modelos. Cuál se usa de cada una (versión y huellas) está en el manifiesto de motores
//! (`motores.rs`), como los demás. Viven en `~/.pilas/motores/strata`, aparte de un Strata instalado en el
//! equipo, y las baja Pilas: a él se le prohíbe descargar o actualizarse. Solo se piden si hay un modelo dado de
//! alta que las use.
//!
//! Atiende un modelo por proceso: lo enciende y lo apaga el repartidor (`engine/services/motor.ts`). Lo que necesita
//! cada modelo va en su propio archivo, `<agente>/strata/<id>.json`.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::local::{max_razonar, LocalModel};
use crate::motores::EngineBuild;

/// El control de Strata, como se nombra en el manifiesto de motores.
pub const CONTROL: &str = "strata-control";

/// Bajo `~/.pilas/motores`. Dentro, los nombres que él espera: `control/<versión>` y
/// `shapes/<familia>/engine/<versión>-<equipo>`.
const RAIZ: &str = "strata";

/// Una familia de modelos que aquí corre en Strata porque así rinde más.
#[derive(Debug)]
pub struct Familia {
    /// `general.architecture` del GGUF.
    pub arch: &'static str,
    /// Cómo llama Strata a su motor.
    componente: &'static str,
    /// Su motor, como se nombra en el manifiesto de motores.
    pub motor: &'static str,
    /// Con qué acelera, para mostrarlo.
    pub acelera: &'static str,
    /// Los niveles de razonamiento que entiende (`none` = se puede apagar). Strata no tiene cómo preguntárselos.
    pub niveles: &'static [&'static str],
    /// Con cuánto contexto se da de alta.
    pub contexto: u32,
}

const FAMILIAS: [Familia; 1] = [Familia {
    arch: "nemochonk",
    componente: "component:strata-nemochonk",
    motor: "strata-nemochonk",
    acelera: "MTP",
    niveles: &["none", "low", "high", "max"],
    contexto: 65_536,
}];

/// Si Pilas usa Strata en este equipo. En Mac, ese lugar es de Splash.
pub fn here() -> bool {
    cfg!(windows)
}

/// La familia de un GGUF, si es de las que corren en Strata.
pub fn familia(arch: Option<&str>) -> Option<&'static Familia> {
    FAMILIAS.iter().find(|f| Some(f.arch) == arch)
}

/// Con qué acelera `m`, si tiene con qué.
pub fn acelera(m: &LocalModel, arch: Option<&str>) -> Option<&'static str> {
    familia(arch).filter(|_| m.borrador.is_some()).map(|f| f.acelera)
}

/// El lector de imágenes y el acelerador que vengan junto al modelo.
pub fn al_lado(gguf: &Path) -> (Option<PathBuf>, Option<PathBuf>) {
    let mut files: Vec<PathBuf> = gguf.parent().and_then(|d| std::fs::read_dir(d).ok()).map(|d| d.flatten().map(|e| e.path()).collect()).unwrap_or_default();
    files.sort();
    let find = |end: &str| files.iter().find(|p| p.file_name().is_some_and(|n| n.to_string_lossy().to_lowercase().ends_with(end))).cloned();
    (find("-vision.strata"), find("-dmtp5.strata"))
}

/// La configuración de Strata para `m`: qué motor, qué archivos y cómo. `control` es el que se usa (allí vive su
/// Python); `motor`, el de su familia: no va en el archivo porque el control lo busca por nombre de componente y
/// toma el más nuevo que encuentre (por eso solo hay uno a la vista: `local.rs` aparta al anterior). `log` es
/// donde escribe el motor.
pub fn config(m: &LocalModel, f: &Familia, control: &EngineBuild, _motor: &EngineBuild, thinks: bool, engines: &Path, log: &Path) -> Value {
    let mut c = json!({
        "exe": f.componente,
        "arch": f.arch,
        "backend": "hip",
        // No el nombre a secas: si coincide con el que él le da a una familia, lo toma por el suyo.
        "model_name": format!("pilas-{}", m.id),
        "cwd": engines.join(&control.dir),
        "log": log,
        "lib_dirs": [],
        "drafting": "off",
        "open_browser": false,
    });
    c["sampling"] = muestreo(m);
    if thinks {
        c["reasoning_budget_tokens"] = json!(max_razonar(m.contexto));
    }
    match f.arch {
        "nemochonk" => nemochonk(m, &mut c),
        _ => {}
    }
    c
}

/// El muestreo con sus nombres. Con un valor que no acepta, Strata no enciende: en top-k y top-p, 0 («sin límite») se
/// dice dejándolo fuera, y top-k llega a 64.
fn muestreo(m: &LocalModel) -> Value {
    let n = |k: &str| m.ajustes.get(k).and_then(Value::as_f64);
    let mut s = serde_json::Map::new();
    let mut put = |k: &str, v: Option<Value>| v.map(|v| s.insert(k.into(), v));
    put("temperature", n("temp").map(|x| json!(x)));
    put("top_p", n("top-p").filter(|x| *x > 0.0).map(|x| json!(x)));
    put("top_k", n("top-k").filter(|x| *x >= 1.0).map(|x| json!(x.min(64.0) as u32)));
    put("min_p", n("min-p").map(|x| json!(x)));
    Value::Object(s)
}

/// NemoChonk: el lector de imágenes va en el procesador (en esta GPU se cae). Con su DMTP-5 adivina hasta tres palabras
/// por paso, también con temperatura: lo trae encendido. Su tokenizador es la carpeta `tokenizer-serve`, junto al modelo.
fn nemochonk(m: &LocalModel, c: &mut Value) {
    let mut args = vec!["--model".to_string(), m.archivo.clone(), "--ctx".into(), m.contexto.to_string()];
    let mut add = |pairs: &[(&str, &str)]| args.extend(pairs.iter().flat_map(|(k, v)| [k.to_string(), v.to_string()]));
    if let Some(p) = &m.proyector {
        add(&[("--vision", p), ("--vision-mode", "cpu"), ("--mmproj", p)]);
        c["nemochonk_vision"] = json!(p);
        c["nemochonk_vision_device"] = json!("cpu");
        c["nemochonk_vision_ram_gib"] = json!(1.62);
    }
    if let Some(d) = &m.borrador {
        add(&[("--dmtp5", d)]);
        c["nemochonk_dmtp5"] = json!(d);
    }
    c["args"] = json!(args);
    c["family"] = json!("nemochonk");
    c["tokenizer"] = json!(Path::new(&m.archivo).with_file_name("tokenizer-serve"));
    c["reasoning_effort"] = json!("low"); // el de quien no lo pida; Pi siempre lo pide
}

/// Dónde va la configuración de `id`, y al lado el registro de su motor.
pub fn config_path(agent_dir: &Path, id: &str) -> PathBuf {
    agent_dir.join("strata").join(format!("{id}.json"))
}

/// Deja la configuración en su archivo. El registro del motor crece con cada encendido: al pasar de 4 MB, empieza de nuevo.
pub fn write_config(path: &Path, c: &Value) -> Result<(), String> {
    std::fs::create_dir_all(path.parent().ok_or("sin carpeta")?).map_err(|e| e.to_string())?;
    let log = path.with_extension("log");
    if std::fs::metadata(&log).is_ok_and(|m| m.len() > 4 << 20) {
        let _ = std::fs::remove_file(&log);
    }
    crate::pi::write_atomic(path, &(serde_json::to_string_pretty(c).map_err(|e| e.to_string())? + "\n"))
}

/// Cómo se enciende: el servidor de su control, directo, con el Python que trae. `key` vacía: sin llave (al medir).
/// `c` es lo que dice el archivo: su huella va en las variables para que el repartidor note un ajuste.
pub fn command(engines: &Path, control: &EngineBuild, path: &Path, c: &Value, port: &str, key: &str) -> (Vec<String>, BTreeMap<String, String>) {
    let text = |p: PathBuf| p.to_string_lossy().into_owned();
    let (root, dir) = (engines.join(RAIZ), engines.join(&control.dir));
    let mut cmd = vec![text(dir.join("python/python.exe")), "-u".into(), text(dir.join(&control.exe))];
    cmd.extend(["--engine", "strata", "--config"].map(String::from));
    cmd.push(text(path.to_path_buf()));
    cmd.extend(["--host", "127.0.0.1", "--port", port, "--offline"].map(String::from));
    let own = root.join("datos");
    let mut env = BTreeMap::from(
        [
            ("STRATA_COMPONENTS_DIR", text(root)),
            // Ni baja, ni se actualiza, ni le pasa el turno a otra versión que encuentre.
            ("STRATA_NO_ACQUIRE", "1".into()),
            ("STRATA_NO_HANDOVER", "1".into()),
            ("STRATA_PROFILE_DIR", text(own.join("perfiles"))),
            ("STRATA_RUNTIME_DIR", text(own.join("ejecucion"))),
            ("STRATA_STATE_DIR", text(own.join("estado"))),
            ("PYTHONUTF8", "1".into()),
            ("PYTHONNOUSERSITE", "1".into()),
            ("PILAS_AJUSTES", Sha256::digest(c.to_string())[..8].iter().map(|b| format!("{b:02x}")).collect()),
        ]
        .map(|(k, v)| (k.to_string(), v)),
    );
    if !key.is_empty() {
        env.insert("STRATA_API_KEY".into(), key.into());
    }
    (cmd, env)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    pub(crate) fn nemo() -> LocalModel {
        LocalModel {
            id: "nemochonk-nano".into(),
            nombre: "NemoChonk Nano".into(),
            archivo: "C:/m/nemo/n.gguf".into(),
            motor: Some("strata".into()),
            proyector: Some("C:/m/nemo/v.strata".into()),
            borrador: Some("C:/m/nemo/d.strata".into()),
            contexto: 65_536,
            ajustes: BTreeMap::from([("temp".to_string(), json!(1.0)), ("min-p".into(), json!(0.005)), ("repeat-penalty".into(), json!(1.1))]),
            ..Default::default()
        }
    }

    /// Una pieza de prueba (estas pruebas corren también donde no hay Strata: no dependen del manifiesto).
    fn pieza(id: &str, nombre: &str, version: &str, dir: &str, exe: &str) -> Arc<EngineBuild> {
        Arc::new(EngineBuild {
            id: id.into(),
            name: format!("{nombre} {version}"),
            version: version.into(),
            plataforma: "prueba".into(),
            dir: dir.into(),
            exe: exe.into(),
            exe_sha256: "a".repeat(64),
            zip_url: format!("https://github.com/Niko1221/Strata/releases/download/v0.2.44/{id}-{version}.zip"),
            zip_sha256: "b".repeat(64),
            bytes: None,
            fecha: None,
            notas: None,
        })
    }

    /// El control y el motor de NemoChonk.
    fn piezas() -> (Arc<EngineBuild>, Arc<EngineBuild>) {
        (
            pieza(CONTROL, "Strata", "0.1.96", "strata/control/0.1.96", "serve/server.py"),
            pieza("strata-nemochonk", "Strata para NemoChonk", "0.1.96", "strata/shapes/nemochonk/engine/0.1.96-windows-x86_64-hip", "strata-nemochonk.exe"),
        )
    }

    #[test]
    fn configuracion_de_nemochonk() {
        let (control, motor) = piezas();
        let f = familia(Some("nemochonk")).unwrap();
        let c = config(&nemo(), f, &control, &motor, true, Path::new("/motores"), Path::new("/a/strata/n.log"));
        let args: Vec<&str> = c["args"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        for pair in [["--model", "C:/m/nemo/n.gguf"], ["--ctx", "65536"], ["--vision-mode", "cpu"], ["--dmtp5", "C:/m/nemo/d.strata"]] {
            assert!(args.windows(2).any(|w| w == pair), "falta {pair:?} en {args:?}");
        }
        assert_eq!(c["sampling"], json!({ "temperature": 1.0, "min_p": 0.005 }), "la penalización por repetir la rechaza");
        let raro = LocalModel { ajustes: BTreeMap::from([("top-k".to_string(), json!(0)), ("top-p".into(), json!(0))]), ..nemo() };
        assert_eq!(muestreo(&raro), json!({}), "«sin límite» se dice sin decirlo");
        assert_eq!(muestreo(&LocalModel { ajustes: BTreeMap::from([("top-k".to_string(), json!(100))]), ..nemo() }), json!({ "top_k": 64 }));
        assert_eq!((c["reasoning_budget_tokens"].as_u64(), c["model_name"].as_str()), (Some(16_384), Some("pilas-nemochonk-nano")));
        assert!(c["tokenizer"].as_str().unwrap().replace('\\', "/").ends_with("/nemo/tokenizer-serve"));
        // Su Python es el del control que se usa.
        assert!(c["cwd"].as_str().unwrap().replace('\\', "/").ends_with(&format!("/motores/strata/control/{}", control.version)));
        // Solo lo que Strata entiende: una clave de más y no enciende.
        for k in c.as_object().unwrap().keys() {
            assert!(!k.starts_with("pilas"), "{k}");
        }
        // Sin imágenes ni acelerador, sus argumentos no aparecen.
        let c = config(&LocalModel { proyector: None, borrador: None, ..nemo() }, f, &control, &motor, false, Path::new("/motores"), Path::new("/a/n.log"));
        assert_eq!(c["args"].as_array().unwrap().len(), 4);
        assert!(c.get("nemochonk_vision").is_none() && c.get("nemochonk_dmtp5").is_none() && c.get("reasoning_budget_tokens").is_none());
    }

    #[test]
    fn se_enciende_aparte_y_sin_descargar() {
        let (control, motor) = piezas();
        let f = familia(Some("nemochonk")).unwrap();
        let path = config_path(Path::new("/a"), "nemochonk-nano");
        let c = config(&nemo(), f, &control, &motor, true, Path::new("/motores"), &path.with_extension("log"));
        let (cmd, env) = command(Path::new("/motores"), &control, &path, &c, "{puerto}", "{llave}");
        assert!(cmd[0].replace('\\', "/").ends_with(&format!("/motores/strata/control/{}/python/python.exe", control.version)));
        assert!(cmd[2].replace('\\', "/").ends_with(&format!("/control/{}/serve/server.py", control.version)), "{}", cmd[2]);
        assert!(cmd.windows(2).any(|w| w == ["--port", "{puerto}"]) && cmd.contains(&"--offline".to_string()));
        assert!(!cmd.iter().any(|a| a.contains("{llave}")), "la llave va en una variable: los argumentos los ve cualquiera");
        assert_eq!((env["STRATA_API_KEY"].as_str(), env["STRATA_NO_ACQUIRE"].as_str()), ("{llave}", "1"));
        assert!(env["STRATA_COMPONENTS_DIR"].replace('\\', "/").ends_with("/motores/strata"));
        // Un ajuste cambia el archivo, no el comando: el repartidor lo nota por la huella.
        let otro = config(&LocalModel { contexto: 32_768, ..nemo() }, f, &control, &motor, true, Path::new("/motores"), &path.with_extension("log"));
        assert_ne!(command(Path::new("/motores"), &control, &path, &otro, "1", "").1["PILAS_AJUSTES"], env["PILAS_AJUSTES"]);
        assert!(!command(Path::new("/motores"), &control, &path, &c, "1", "").1.contains_key("STRATA_API_KEY"));
        // Con otro control (una versión nueva), todo apunta a él.
        let nuevo = pieza(CONTROL, "Strata", "0.1.97", "strata/control/0.1.97", "serve/server.py");
        let c2 = config(&nemo(), f, &nuevo, &motor, true, Path::new("/motores"), &path.with_extension("log"));
        assert_ne!(c2["cwd"], c["cwd"], "cada control en su carpeta");
        assert!(command(Path::new("/motores"), &nuevo, &path, &c2, "1", "").0[0].replace('\\', "/").contains("/control/0.1.97/"));
    }

    #[test]
    fn lo_que_viene_junto_al_modelo() {
        let dir = std::env::temp_dir().join(format!("pilas-strata-lado-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let gguf = dir.join("NemoChonk-IQ3_XXS.gguf");
        assert_eq!(al_lado(&gguf), (None, None));
        for f in ["NemoChonk-Vision.strata", "NemoChonk-DMTP5.strata", "NemoChonk-Compact.strata"] {
            std::fs::write(dir.join(f), "x").unwrap();
        }
        assert_eq!(al_lado(&gguf), (Some(dir.join("NemoChonk-Vision.strata")), Some(dir.join("NemoChonk-DMTP5.strata"))));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Cada familia tiene su motor en el manifiesto que trae Pilas, donde Strata lo espera, y su componente es su nombre.
    #[cfg(windows)]
    #[test]
    fn las_familias_tienen_motor_en_el_manifiesto() {
        assert!(familia(Some("qwen3")).is_none() && familia(None).is_none());
        let cat = crate::motores::Catalogo::sin_estado();
        for f in &FAMILIAS {
            for b in cat.conocidos(f.motor).into_iter().chain(cat.conocidos(CONTROL)) {
                assert!(b.dir.starts_with("strata/") && b.zip_url.starts_with("https://github.com/Niko1221/Strata/releases/download/v"), "{}", b.name);
            }
            assert!(cat.conocidos(f.motor)[0].dir.contains("/engine/") && f.componente.starts_with("component:strata-"), "{}", f.arch);
        }
    }
}
