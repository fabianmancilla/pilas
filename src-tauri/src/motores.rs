//! Los motores que baja Pilas (llama.cpp, Splash y las piezas de Strata): cuáles se conoce, cuál se usa en este
//! equipo y cuál hay nuevo (docs/MOTORES-LOCALES.md §9.2).
//!
//! Hasta ahora versión y huellas iban en constantes: cada versión nueva exigía recompilar e instalar Pilas, y
//! Strata y llama.cpp sacan una casi cada día. Ahora:
//!
//! - **El manifiesto** (`src-tauri/motores.json`): lo que se conoce, cada pieza con su versión, su URL y sus dos
//!   huellas (la del archivo y la del ejecutable). El que trae Pilas va compilado adentro (`base`): es lo que se
//!   midió al sacarla. El mismo archivo en `main` del repo (`MANIFIESTO_URL`) trae lo que salió después; se
//!   consulta a lo más una vez al día (`manifiesto.json`, junto al registro) y solo sirve si habla de las piezas
//!   que esta Pilas ya sabe usar, de los mismos publicadores y con huellas bien formadas.
//! - **Lo que se usa** (`actual.json`): cada pieza, por la huella de su archivo. Sin elección, lo instalado más
//!   nuevo de lo conocido; si no hay nada instalado, el recomendado (el último del manifiesto). Nunca se cambia
//!   solo: la página ofrece «Actualizar» cuando el recomendado no es el que se usa (`local.rs`), y la versión de
//!   antes queda anotada para volver.
//! - Las reglas de siempre siguen: solo publicadores conocidos, versión y SHA-256 fijos en el manifiesto,
//!   Defender antes de usarlo y nada se instala en el sistema.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

use serde::{Deserialize, Serialize};

/// El manifiesto tal como viene en el repo.
const BASE: &str = include_str!("../motores.json");
/// De dónde se entera de lo que salió después de esta Pilas: el mismo archivo, en `main`.
pub const MANIFIESTO_URL: &str = "https://raw.githubusercontent.com/fabianmancilla/pilas/main/src-tauri/motores.json";
/// Los dos archivos, junto al registro (`modelos.json`).
pub const ACTUAL: &str = "actual.json";
pub const BAJADO: &str = "manifiesto.json";
const DIA_MS: i64 = 86_400_000;

/// La de este binario, como la nombra el manifiesto. Vacía: no hay motor para ella (Linux, Mac con Intel).
pub const PLATAFORMA: &str = if cfg!(all(windows, target_arch = "x86_64")) {
    "windows-x86_64"
} else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    "macos-arm64"
} else {
    ""
};

/// Una versión de una pieza de motor: lo que se baja, cómo se comprueba y dónde vive. En el manifiesto y en
/// `actual.json` se escribe con los nombres en español.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineBuild {
    /// `llama`, `splash`, `strata-control`, `strata-nemochonk`… Lo que va antes del guion las agrupa.
    pub id: String,
    #[serde(rename = "nombre")]
    pub name: String,
    /// Para saber qué es más nuevo: `0.1.97`, `b1412`, `1.9.1`.
    pub version: String,
    #[serde(default)]
    pub plataforma: String,
    /// Carpeta bajo la de motores.
    #[serde(rename = "carpeta")]
    pub dir: String,
    /// El ejecutable dentro de esa carpeta.
    pub exe: String,
    /// La huella del ejecutable.
    pub exe_sha256: String,
    /// El archivo que se baja (zip en Windows, tar.gz en macOS). Vacío: no hay motor para este equipo.
    #[serde(rename = "url")]
    pub zip_url: String,
    #[serde(rename = "sha256")]
    pub zip_sha256: String,
    /// Lo que pesa lo que se baja, para decirlo antes.
    #[serde(default)]
    pub bytes: Option<u64>,
    /// Cuándo salió (AAAA-MM-DD).
    #[serde(default)]
    pub fecha: Option<String>,
    #[serde(default)]
    pub notas: Option<String>,
}

impl EngineBuild {
    /// Las piezas que se actualizan juntas: `llama`, `splash`, `strata`.
    pub fn grupo(&self) -> &str {
        self.id.split('-').next().unwrap_or(&self.id)
    }

    /// Su nombre corto: «Strata», «llama.cpp», «Splash».
    pub fn corto(&self) -> &str {
        self.name.split(' ').next().unwrap_or(&self.name)
    }
}

/// `0.1.97` → `[0, 1, 97]`, `b1412` → `[1412]`, `v1.9.1` → `[1, 9, 1]`. `None` si no dice.
pub fn numeros(version: &str) -> Option<Vec<u64>> {
    let t = version.trim().trim_start_matches(|c: char| c.is_ascii_alphabetic());
    let core = t.split(['-', '+']).next()?;
    let parts: Option<Vec<u64>> = core.split('.').map(|p| p.parse().ok()).collect();
    parts.filter(|p| !p.is_empty())
}

/// Si `a` es más nueva que `b`, número por número (`0.1.97` > `0.1.96`, `b1422` > `b1412`).
pub fn mas_nueva(a: &str, b: &str) -> bool {
    let (Some(mut a), Some(mut b)) = (numeros(a), numeros(b)) else { return false };
    let n = a.len().max(b.len());
    a.resize(n, 0);
    b.resize(n, 0);
    a > b
}

/// Quién publica el archivo en GitHub (`lemonade-sdk`, `ggml-org`, `incoai`, `Niko1221`).
pub fn org(zip_url: &str) -> &str {
    zip_url.split('/').nth(3).unwrap_or("")
}

#[derive(Deserialize)]
struct Manifiesto {
    version: u32,
    #[serde(default)]
    motores: Vec<EngineBuild>,
}

fn revisar(b: &EngineBuild) -> Result<(), String> {
    let hex = |h: &str| h.len() == 64 && h.chars().all(|c| c.is_ascii_digit() || matches!(c, 'a'..='f'));
    let rel = |p: &str| !p.is_empty() && !p.contains(':') && !p.starts_with(['/', '\\']) && !p.split(['/', '\\']).any(|c| c == "..");
    let bien = !b.id.is_empty()
        && b.id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && hex(&b.exe_sha256)
        && hex(&b.zip_sha256)
        && b.zip_url.starts_with("https://github.com/")
        && rel(&b.dir)
        && rel(&b.exe)
        && numeros(&b.version).is_some();
    bien.then_some(()).ok_or_else(|| format!("{} ({}): le falta algo o trae algo que no cuadra", b.id, b.version))
}

/// Las piezas de `text` (un manifiesto) para esta plataforma, de la más vieja a la más nueva por pieza. `Err` con
/// la razón si alguna no sirve: no se usa nada de un manifiesto que no se entiende completo.
pub fn leer(text: &str) -> Result<Vec<Arc<EngineBuild>>, String> {
    let m: Manifiesto = serde_json::from_str(text).map_err(|e| format!("no es un manifiesto de motores: {e}"))?;
    if m.version != 1 {
        return Err(format!("manifiesto versión {} (esta Pilas sabe la 1)", m.version));
    }
    let mut out: Vec<Arc<EngineBuild>> = vec![];
    for b in m.motores {
        if b.plataforma != PLATAFORMA {
            continue;
        }
        revisar(&b)?;
        if !out.iter().any(|o| o.id == b.id && o.zip_sha256 == b.zip_sha256) {
            out.push(Arc::new(b));
        }
    }
    // De la más vieja a la más nueva, por pieza; a igual versión, como viene.
    out.sort_by(|a, b| a.id.cmp(&b.id).then_with(|| match (numeros(&a.version), numeros(&b.version)) {
        (Some(x), Some(y)) => x.cmp(&y),
        _ => std::cmp::Ordering::Equal,
    }));
    Ok(out)
}

/// Lo que trae Pilas para esta plataforma, en el orden del manifiesto.
pub fn base() -> &'static [Arc<EngineBuild>] {
    static BASE_OK: OnceLock<Vec<Arc<EngineBuild>>> = OnceLock::new();
    BASE_OK.get_or_init(|| match leer(BASE) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("[motores] el manifiesto que trae Pilas no sirve: {e}");
            vec![]
        }
    })
}

/// Si hay motor de llama.cpp para esta plataforma.
pub fn hay_motor() -> bool {
    base().iter().any(|b| b.id == "llama")
}

/// Lo que se responde cuando no hay pieza: sin nada que bajar (Mac con Intel, Linux).
pub fn sin_motor() -> Arc<EngineBuild> {
    Arc::new(EngineBuild {
        id: String::new(),
        name: "sin motor para este equipo".into(),
        version: String::new(),
        plataforma: PLATAFORMA.into(),
        dir: "sin-motor".into(),
        exe: crate::platform::ENGINE_EXE.into(),
        exe_sha256: String::new(),
        zip_url: String::new(),
        zip_sha256: String::new(),
        bytes: None,
        fecha: None,
        notas: None,
    })
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Catalogo {
    /// Lo que trae Pilas.
    base: Vec<Arc<EngineBuild>>,
    /// Lo último que se bajó del repo y sirvió.
    bajado: Vec<Arc<EngineBuild>>,
    /// Por pieza, la huella del archivo de la que se usa y de la que se dejó.
    en_uso: BTreeMap<String, String>,
    anterior: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize)]
struct Estado {
    version: u32,
    #[serde(default)]
    en_uso: BTreeMap<String, String>,
    #[serde(default)]
    anterior: BTreeMap<String, String>,
}

/// Lo último que se bajó y cuándo.
#[derive(Serialize, Deserialize, Default)]
struct Consulta {
    consultado: i64,
    #[serde(default)]
    texto: Option<String>,
}

impl Catalogo {
    /// Solo lo que trae Pilas, sin elección: lo que hay antes de tocar nada.
    pub fn sin_estado() -> Catalogo {
        Catalogo { base: base().to_vec(), ..Default::default() }
    }

    /// Con las piezas que diga el que llama (las pruebas de `local.rs`).
    #[cfg(test)]
    pub(crate) fn de_prueba(base: Vec<Arc<EngineBuild>>) -> Catalogo {
        Catalogo { base, ..Default::default() }
    }

    /// Lo que se sabe en `dir` (la carpeta del registro): lo que trae Pilas, el último manifiesto que sirvió y lo que
    /// se usa. Lo que no se entiende se ignora, como si no estuviera.
    pub fn cargar(dir: &Path) -> Catalogo {
        let mut c = Catalogo::sin_estado();
        if let Some(t) = leer_json(dir.join(BAJADO)).and_then(|c: Consulta| c.texto) {
            let _ = c.conocer(&t);
        }
        if let Some(e) = leer_json::<Estado>(dir.join(ACTUAL)).filter(|e| e.version == 1) {
            c.en_uso = e.en_uso;
            c.anterior = e.anterior;
        }
        c
    }

    /// Un manifiesto que salió después. Solo acepta las piezas que esta Pilas ya sabe usar y de quien ya las
    /// conocía; las demás no cuentan. Devuelve si cambió lo que se conoce.
    pub fn conocer(&mut self, text: &str) -> Result<bool, String> {
        let mut nuevos = vec![];
        for b in leer(text)? {
            let Some(viejo) = self.base.iter().find(|v| v.id == b.id) else { continue };
            if org(&b.zip_url) != org(&viejo.zip_url) {
                return Err(format!("{} ({}) lo publica {} y no {}", b.name, b.version, org(&b.zip_url), org(&viejo.zip_url)));
            }
            nuevos.push(b);
        }
        if self.bajado == nuevos {
            return Ok(false);
        }
        self.bajado = nuevos;
        Ok(true)
    }

    /// Las piezas que hay para esta plataforma, en el orden del manifiesto.
    pub fn ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = vec![];
        for b in self.base.iter().chain(&self.bajado) {
            if !ids.contains(&b.id) {
                ids.push(b.id.clone());
            }
        }
        ids
    }

    /// Lo que se conoce de una pieza, de la más vieja a la más nueva.
    pub fn conocidos(&self, id: &str) -> Vec<Arc<EngineBuild>> {
        let mut all: Vec<Arc<EngineBuild>> = self.base.iter().filter(|b| b.id == id).cloned().collect();
        for b in self.bajado.iter().filter(|b| b.id == id) {
            if !all.iter().any(|o| o.zip_sha256 == b.zip_sha256) {
                all.push(b.clone());
            }
        }
        all.sort_by(|a, b| match (numeros(&a.version), numeros(&b.version)) {
            (Some(x), Some(y)) => x.cmp(&y),
            _ => std::cmp::Ordering::Equal,
        });
        all
    }

    /// El recomendado: el más nuevo que se conoce.
    pub fn recomendado(&self, id: &str) -> Arc<EngineBuild> {
        self.conocidos(id).pop().unwrap_or_else(sin_motor)
    }

    /// El que se dejó antes de la versión que se usa, si se anotó y se conoce.
    pub fn anterior(&self, id: &str) -> Option<Arc<EngineBuild>> {
        let sha = self.anterior.get(id)?;
        self.conocidos(id).into_iter().find(|b| &b.zip_sha256 == sha)
    }

    /// El que se usa de `id`: el elegido (`usar`, `volver`); sin elección, lo instalado más nuevo de lo conocido, y si
    /// no hay nada instalado, el recomendado. `instalado` dice si una pieza está en el disco como se espera.
    pub fn activo(&self, id: &str, instalado: &dyn Fn(&EngineBuild) -> bool) -> Arc<EngineBuild> {
        let conocidos = self.conocidos(id);
        if let Some(sha) = self.en_uso.get(id) {
            if let Some(b) = conocidos.iter().find(|b| &b.zip_sha256 == sha) {
                return b.clone();
            }
        }
        conocidos.iter().rev().find(|b| instalado(b)).cloned().unwrap_or_else(|| conocidos.last().cloned().unwrap_or_else(sin_motor))
    }

    /// El que se usa de cada pieza que hay para esta plataforma.
    pub fn resolver(&self, instalado: &dyn Fn(&EngineBuild) -> bool) -> BTreeMap<String, Arc<EngineBuild>> {
        self.ids().into_iter().map(|id| {
            let b = self.activo(&id, instalado);
            (id, b)
        }).collect()
    }

    /// Deja en uso `builds`. Lo que se usaba de cada una (`antes`) queda como el anterior.
    pub fn usar(&mut self, builds: &[Arc<EngineBuild>], antes: &BTreeMap<String, Arc<EngineBuild>>) {
        for b in builds {
            if let Some(v) = antes.get(&b.id).filter(|v| v.zip_sha256 != b.zip_sha256) {
                self.anterior.insert(b.id.clone(), v.zip_sha256.clone());
            }
            self.en_uso.insert(b.id.clone(), b.zip_sha256.clone());
        }
    }

    /// Vuelve al anterior de `id` (que queda donde estaba el que se dejaba). `None` si no lo hay.
    pub fn volver(&mut self, id: &str) -> Option<Arc<EngineBuild>> {
        let destino = self.anterior(id)?;
        if let Some(actual) = self.en_uso.get(id).cloned() {
            self.anterior.insert(id.into(), actual);
        }
        self.en_uso.insert(id.into(), destino.zip_sha256.clone());
        Some(destino)
    }

    /// Guarda lo que se usa y lo que se dejó.
    pub fn guardar(&self, dir: &Path) -> Result<(), String> {
        let e = Estado { version: 1, en_uso: self.en_uso.clone(), anterior: self.anterior.clone() };
        let text = serde_json::to_string_pretty(&e).map_err(|e| e.to_string())? + "\n";
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        crate::pi::write_atomic(&dir.join(ACTUAL), &text)
    }
}

fn leer_json<T: serde::de::DeserializeOwned>(path: PathBuf) -> Option<T> {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok())
}

/// El manifiesto que hay que conocer: el último que se bajó y, a lo más una vez al día, se pregunta si salió
/// otro. Sin red se queda el de antes y no insiste hasta mañana; lo que baja y no sirve no se guarda. `None`
/// si nunca se bajó uno que sirva.
pub fn consultar(dir: &Path, now: i64, fetch: impl FnOnce() -> Option<String>) -> Option<String> {
    let viejo: Option<Consulta> = leer_json(dir.join(BAJADO));
    if let Some(texto) = viejo.as_ref().filter(|c| now >= c.consultado && now - c.consultado < DIA_MS).and_then(|c| c.texto.clone()) {
        return Some(texto);
    }
    let texto = fetch().filter(|t| leer(t).is_ok()).or_else(|| viejo.as_ref().and_then(|c| c.texto.clone()));
    if let Ok(t) = serde_json::to_string_pretty(&Consulta { consultado: now, texto: texto.clone() }) {
        let _ = std::fs::create_dir_all(dir);
        let _ = std::fs::write(dir.join(BAJADO), t);
    }
    texto
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pieza(id: &str, version: &str, sha: &str) -> Arc<EngineBuild> {
        Arc::new(EngineBuild {
            id: id.into(),
            name: format!("Prueba {version}"),
            version: version.into(),
            plataforma: PLATAFORMA.into(),
            dir: format!("{id}/{version}"),
            exe: "x.exe".into(),
            exe_sha256: "a".repeat(64),
            zip_url: format!("https://github.com/{id}/x/releases/download/{version}/x.zip"),
            zip_sha256: sha.repeat(64).chars().take(64).collect(),
            bytes: None,
            fecha: None,
            notas: None,
        })
    }

    fn manifiesto(motores: &[EngineBuild]) -> String {
        serde_json::to_string(&serde_json::json!({ "version": 1, "motores": motores })).unwrap()
    }

    #[test]
    fn el_que_trae_pilas_sirve() {
        let b = leer(BASE).unwrap();
        if PLATAFORMA.is_empty() {
            assert!(b.is_empty(), "sin motor para esta plataforma");
            assert!(!hay_motor() && sin_motor().zip_url.is_empty());
            return;
        }
        assert!(hay_motor(), "siempre hay un llama.cpp para {}", PLATAFORMA);
        for x in &b {
            assert!(x.zip_url.starts_with("https://github.com/") && x.dir.contains('/') && x.version.len() >= 3, "{}", x.name);
            for h in [&x.exe_sha256, &x.zip_sha256] {
                assert!(h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()), "{h}");
            }
            assert_eq!((x.grupo(), x.corto()), (x.id.split('-').next().unwrap(), x.name.split(' ').next().unwrap()));
        }
        // De la más vieja a la más nueva, por pieza.
        for id in base().iter().map(|b| b.id.clone()).collect::<std::collections::BTreeSet<_>>() {
            let v = base().iter().filter(|b| b.id == id).map(|b| b.version.clone()).collect::<Vec<_>>();
            assert!(v.windows(2).all(|w| !mas_nueva(&w[0], &w[1])), "{id}: {v:?}");
        }
        assert_eq!(org("https://github.com/lemonade-sdk/x/releases/download/a/b.zip"), "lemonade-sdk");
    }

    #[test]
    fn versiones_por_numero() {
        assert!(mas_nueva("0.1.97", "0.1.96") && mas_nueva("0.1.100", "0.1.99") && mas_nueva("0.2.0", "0.1.999"));
        assert!(mas_nueva("b1422", "b1412") && mas_nueva("b1000", "b999") && !mas_nueva("b1412", "b1412"));
        assert!(mas_nueva("v1.9.1", "1.9.0") && mas_nueva("2", "1.9.9"));
        assert!(!mas_nueva("0.1.96", "0.1.97") && !mas_nueva("dos", "0.1.97") && !mas_nueva("0.1.97", "") && !mas_nueva("0.1", "0.1.0"));
        assert_eq!(numeros("0.1.97-windows"), Some(vec![0, 1, 97]));
        assert_eq!(numeros("beta"), None);
    }

    /// Un manifiesto que no se entiende no se usa ni en parte ni en todo.
    #[test]
    fn lo_que_no_sirve_se_rechaza() {
        assert!(leer("no es json").unwrap_err().contains("no es un manifiesto"));
        assert!(leer(r#"{"version": 2, "motores": []}"#).unwrap_err().contains("versión 2"));
        let bueno = pieza("llama", "b1422", "1");
        assert_eq!(leer(&manifiesto(&[(*bueno).clone()])).unwrap().len(), 1);
        for (campo, valor) in [("exe_sha256", "corto"), ("sha256", "CAFECAFE"), ("url", "http://github.com/x/y.zip"), ("carpeta", "../fuera"), ("carpeta", "C:/fuera"), ("exe", ""), ("version", "sin números")] {
            let mut m = serde_json::to_value(&*bueno).unwrap();
            m[campo] = valor.into();
            let text = serde_json::to_string(&serde_json::json!({ "version": 1, "motores": [m] })).unwrap();
            let e = leer(&text).unwrap_err();
            assert!(e.contains("llama"), "{campo}: {e}");
        }
        // La misma pieza dos veces cuenta una; la de otra plataforma no cuenta.
        let otra = EngineBuild { plataforma: "sin-plataforma".into(), ..(*pieza("llama", "b1430", "2")).clone() };
        assert_eq!(leer(&manifiesto(&[(*bueno).clone(), (*bueno).clone(), otra])).unwrap().len(), 1);
    }

    #[test]
    fn sin_eleccion_lo_instalado_mas_nuevo() {
        let (v1, v2, v3) = (pieza("llama", "b1412", "1"), pieza("llama", "b1422", "2"), pieza("llama", "b1430", "3"));
        let mut c = Catalogo { base: vec![v1.clone()], ..Default::default() };
        assert!(c.conocer(&manifiesto(&[(*v2).clone(), (*v3).clone()])).unwrap());
        assert!(!c.conocer(&manifiesto(&[(*v3).clone(), (*v2).clone()])).unwrap(), "el mismo, en otro orden, no es un cambio");
        assert_eq!(c.ids(), ["llama"]);
        assert_eq!(c.conocidos("llama").iter().map(|b| b.version.as_str()).collect::<Vec<_>>(), ["b1412", "b1422", "b1430"]);
        // Nada instalado: el recomendado. Instalado el de en medio: ese, hasta que se elija otro.
        assert_eq!(c.activo("llama", &|_| false).version, "b1430");
        assert_eq!(c.activo("llama", &|b| b.version == "b1422").version, "b1422");
        assert_eq!(c.activo("llama", &|b| b.version != "b1430").version, "b1422", "el más nuevo de los instalados");
        assert_eq!(c.activo("splash", &|_| false).id, "", "una pieza que no hay: sin motor");
    }

    #[test]
    fn usar_deja_al_anterior_y_volver_lo_recupera() {
        let (v1, v2, v3) = (pieza("strata-control", "0.1.96", "a"), pieza("strata-control", "0.1.97", "b"), pieza("strata-control", "0.1.98", "c"));
        let mut c = Catalogo { base: vec![v1.clone(), v2.clone()], ..Default::default() };
        let antes = BTreeMap::from([("strata-control".to_string(), v1.clone())]);
        c.usar(&[v2.clone()], &antes);
        let usa = c.activo("strata-control", &|_| false);
        assert_eq!((usa.version.as_str(), c.anterior("strata-control").map(|b| b.version.clone())), ("0.1.97", Some("0.1.96".into())));
        // Otra más: el anterior es la que se dejaba ahora (0.1.97), no la de hace dos.
        c.conocer(&manifiesto(&[(*v3).clone()])).unwrap();
        c.usar(&[v3.clone()], &BTreeMap::from([("strata-control".to_string(), v2.clone())]));
        assert_eq!((&c.en_uso["strata-control"], &c.anterior["strata-control"]), (&v3.zip_sha256, &v2.zip_sha256));
        assert_eq!(c.volver("strata-control").map(|b| b.version.clone()), Some("0.1.97".into()));
        assert_eq!((&c.en_uso["strata-control"], &c.anterior["strata-control"]), (&v2.zip_sha256, &v3.zip_sha256), "volver deja como anterior a la que se deja");
        assert!(c.volver("splash").is_none(), "sin anterior no hay a dónde volver");
        // Se guarda y se lee igual.
        let dir = std::env::temp_dir().join(format!("pilas-motores-estado-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        c.guardar(&dir).unwrap();
        let leido = Catalogo::cargar(&dir);
        assert_eq!((leido.en_uso, leido.anterior, leido.bajado.is_empty()), (c.en_uso.clone(), c.anterior.clone(), true), "solo se guarda la elección: lo bajado vive en su archivo");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn se_consulta_a_lo_mas_una_vez_al_dia() {
        let dir = std::env::temp_dir().join(format!("pilas-motores-consulta-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let texto = manifiesto(&[(*pieza("llama", "b1422", "2")).clone()]);
        let t0 = 1_800_000_000_000;
        assert_eq!(consultar(&dir, t0, || Some(texto.clone())).as_deref(), Some(texto.as_str()));
        // El mismo día: el de la caché, sin preguntar.
        let mut preguntas = 0;
        assert_eq!(consultar(&dir, t0 + DIA_MS - 1, || { preguntas += 1; Some("otro".into()) }).as_deref(), Some(texto.as_str()));
        assert_eq!(preguntas, 0);
        // Al día siguiente: pregunta; si no responde, se queda el de antes.
        assert_eq!(consultar(&dir, t0 + DIA_MS, || None).as_deref(), Some(texto.as_str()));
        assert_eq!(consultar(&dir, t0 + 2 * DIA_MS, || Some("no es un manifiesto".into())).as_deref(), Some(texto.as_str()), "lo que baja y no sirve no se guarda");
        // Un reloj que va para atrás no deja la caché pegada.
        let nuevo = manifiesto(&[(*pieza("llama", "b1430", "3")).clone()]);
        assert_eq!(consultar(&dir, t0 - 5, || Some(nuevo.clone())).as_deref(), Some(nuevo.as_str()));
        // Sin red y sin nada sabido: nada.
        let vacia = dir.join("vacia");
        assert_eq!(consultar(&vacia, t0, || None), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Una pieza desconocida no cuenta; una conocida de otro publicador, tampoco se acepta el manifiesto.
    #[test]
    fn solo_lo_conocido_y_de_quien() {
        let mut c = Catalogo { base: vec![pieza("llama", "b1412", "1")], ..Default::default() };
        let raro = EngineBuild { id: "strata-hy4".into(), ..(*pieza("strata-hy4", "0.1.97", "2")).clone() };
        c.conocer(&manifiesto(&[raro])).unwrap();
        assert!(c.ids() == ["llama"], "una pieza que esta Pilas no sabe usar no se conoce");
        let impostor = EngineBuild { zip_url: "https://github.com/alguien/x/releases/download/a/b.zip".into(), ..(*pieza("llama", "b1422", "2")).clone() };
        assert!(c.conocer(&manifiesto(&[impostor])).unwrap_err().contains("alguien y no llama"));
        assert!(c.conocer(&manifiesto(&[EngineBuild { dir: "../fuera".into(), ..(*pieza("llama", "b1422", "2")).clone() }])).is_err());
        assert!(c.conocer(r#"{"version": 2, "motores": []}"#).is_err());
    }
}
