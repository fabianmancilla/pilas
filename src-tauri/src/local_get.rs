//! Los modelos recomendados para este equipo (Equipo › Modelos › «En este equipo»): cuáles son, si ya están en
//! el disco y su descarga. Como el motor, van fijados: publicador, commit, tamaño y SHA-256 de cada archivo.
//!
//! Son decenas de GB, así que lo bajado nunca se tira: si se detiene, se cierra Pilas o se va internet, la
//! siguiente vez sigue desde ahí (`.part` + `curl -C -`). Cada archivo toma su nombre cuando su huella coincide,
//! y la primera parte del modelo va al final: «En tu disco» solo lista primeras partes, así que nunca aparece un
//! modelo a medias.

use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

use serde::Serialize;
use sha2::{Digest, Sha256};

/// Otro repositorio del que sale un archivo (el acelerador, o una parte que el publicador del modelo no sube).
#[derive(Clone, Copy)]
pub struct Origen {
    /// `organización/repositorio`.
    pub repo: &'static str,
    pub commit: &'static str,
}

#[derive(Clone, Copy)]
pub struct Archivo {
    /// De dónde sale, si no es del repositorio del modelo. Queda en la carpeta de su propio repositorio, salvo que
    /// tenga `nombre`.
    pub de: Option<Origen>,
    /// Cómo se llama en la carpeta del modelo, si no es como en su repositorio.
    pub nombre: Option<&'static str>,
    /// Ruta dentro del repositorio; en el disco queda solo el nombre.
    pub ruta: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
}

impl Archivo {
    fn nombre(&self) -> &'static str {
        self.nombre.unwrap_or_else(|| self.ruta.rsplit('/').next().unwrap_or(self.ruta))
    }

    /// Dónde queda, dentro de la carpeta de modelos.
    fn destino(&self, modelos: &Path, r: &Recomendado) -> PathBuf {
        let dir = match self.de.filter(|_| self.nombre.is_none()) {
            Some(o) => modelos.join(o.repo),
            None => modelos.join(r.org).join(r.repo),
        };
        dir.join(self.nombre())
    }

    fn url(&self, base: &str, r: &Recomendado) -> String {
        match self.de {
            Some(o) => format!("{base}/{}/resolve/{}/{}", o.repo, o.commit, self.ruta),
            None => format!("{base}/{}/{}/resolve/{}/{}", r.org, r.repo, r.commit, self.ruta),
        }
    }
}

/// Con qué se da de alta un modelo que corre en Splash: lo que se midió.
pub struct ConSplash {
    /// La carpeta del acelerador (DFlash2), como `Origen::repo`.
    pub borrador: &'static str,
    /// El lector de imágenes (`mmproj`), junto al modelo.
    pub imagenes: &'static str,
    pub contexto: u32,
    pub muestreo: &'static [(&'static str, f64)],
    /// Los niveles de razonamiento que acepta su plantilla.
    pub niveles: &'static [&'static str],
}

pub struct Recomendado {
    pub nombre: &'static str,
    pub org: &'static str,
    pub repo: &'static str,
    /// El commit del repositorio: lo que se midió, no lo que haya hoy en `main`.
    pub commit: &'static str,
    pub cuantizacion: &'static str,
    /// En el orden en que se bajan: la primera parte del modelo, al final.
    pub archivos: &'static [Archivo],
    /// La memoria que la GPU de un equipo puede usar para que quepa con margen (ver `para`).
    pub desde_mb: u64,
    /// Lo que ocupa cargado, para decirlo antes de bajarlo.
    pub memoria_gb: u32,
    /// Para qué conviene, en una frase.
    pub para_que: &'static str,
    /// Si corre en Splash; si no, en llama.cpp.
    pub splash: Option<ConSplash>,
}

/// El de los archivos que salen del repositorio del modelo.
const fn propio(ruta: &'static str, bytes: u64, sha256: &'static str) -> Archivo {
    Archivo { de: None, nombre: None, ruta, bytes, sha256 }
}

const fn ajeno(de: Origen, ruta: &'static str, bytes: u64, sha256: &'static str) -> Archivo {
    Archivo { de: Some(de), nombre: None, ruta, bytes, sha256 }
}

const TABLA: Archivo = Archivo {
    de: None,
    nombre: None,
    ruta: "UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf",
    bytes: 11_520_258_240,
    sha256: "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4",
};
const IMAGENES: Archivo = propio("mmproj-F16.gguf", 899_283_200, "3805de49141d2695d7d399ec67766b9f9d9b5f7b00050c1f3e78b3793be77ac6");

const DFLASH2_QWEN4: Origen = Origen { repo: "incoai/Qwen4-35B-A3B-DFlash2", commit: "c5a9152602aa9af9165e518f1df3aa09688217fe" };
const ASISTENTE_MUSE: Origen = Origen { repo: "meta-models/Muse-Glimmer-1.5-30B-INT4-assistant", commit: "1966a87abdb368b106ae19d1382667ecf6d0b928" };

/// Los que corren en Splash (Mac con M3 o posterior), medidos en docs/MOTORES-LOCALES.md §9. Se ofrecen todos los
/// que quepan: sirven para cosas distintas.
pub const DE_SPLASH: [Recomendado; 2] = [
    Recomendado {
        nombre: "Qwen4 35B-A3B",
        org: "ISTA-DASLab",
        repo: "Qwen4-35B-A3B-GSQ-RCO-GGUF",
        commit: "5b8788d17dd22efd7ba0b78c05ac2d02ce35a121",
        cuantizacion: "GSQ-RCO-IQ3_XXS",
        archivos: &[
            // ISTA solo publica la primera parte; la segunda es la tabla de n-gramas, igual para todas las versiones.
            Archivo {
                de: Some(Origen { repo: "unsloth/Qwen4-35B-A3B-GGUF", commit: "3260a77d6f04ad2a5b227b1915b6a1d148140fad" }),
                nombre: Some("Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00002-of-00002.gguf"),
                ..TABLA
            },
            ajeno(DFLASH2_QWEN4, "config.json", 2072, "62812584d0cb5a1824a8141d7996cd546a97df952fe785a8e6e0c07e96a0801f"),
            ajeno(DFLASH2_QWEN4, "model.safetensors", 790_326_328, "9b707b7f542bedc150929ccaa303f1d9a86214d9ea8dabdb24f09189373881a1"),
            propio("mmproj-Qwen4-35B-A3B-BF16.gguf", 902_822_048, "93d26db1c905ea7fe0635cd85ff7622c477b94dc5d6fbe3f9926a14ad123d69a"),
            propio("Qwen4-35B-A3B-GSQ-RCO-IQ3_XXS-00001-of-00002.gguf", 15_537_914_144, "6c9edd5ee7913f23bb57160408b0f9c7acf9d92354b84dcaba7bdbc0a0e5b033"),
        ],
        desde_mb: 27_000,
        memoria_gb: 23,
        para_que: "El más rápido: para programar y para tareas con muchas herramientas",
        splash: Some(ConSplash { borrador: DFLASH2_QWEN4.repo, imagenes: "mmproj-Qwen4-35B-A3B-BF16.gguf", contexto: 262_144, muestreo: &[("temp", 1.0), ("top-p", 0.95), ("top-k", 20.0)], niveles: &["low", "high", "xhigh"] }),
    },
    Recomendado {
        nombre: "Muse Glimmer 1.5 30B",
        org: "ISTA-DASLab",
        repo: "Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF",
        commit: "910b6e20c9764098ef08b708df2e2be98a3c8394",
        cuantizacion: "GSQ-RCO-IQ3_XXS",
        archivos: &[
            ajeno(ASISTENTE_MUSE, "config.json", 1356, "f513e471699003d152b5bebebe8c79eae13847deb014818500339fa0d6b6cf34"),
            ajeno(ASISTENTE_MUSE, "packed_quant_config.json", 1503, "825d068c2cc2506fb5ad0335a963bf6013ee655392c0dea5016e8aa65359714d"),
            ajeno(ASISTENTE_MUSE, "model.safetensors.index.json", 10_047, "7878963f57d684a9d35d4f8685e4af302aa9bdbf9f814bc0b403348ee5af37a4"),
            ajeno(ASISTENTE_MUSE, "model.safetensors", 1_750_416_504, "65247c973f2469b9766c89d3792a57f58977aef0231b0509dab86810ba5d962e"),
            propio("mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf", 2_055_298_080, "8934867026bc5c3a34ae42a2fc56b122c30c4e3e8c6724c3ec5ab598371dc107"),
            propio("Muse-Glimmer-1.5-30B-GSQ-RCO-IQ3_XXS.gguf", 12_627_774_976, "744d7b43e7b256047920671588dc3e6ad6fb23b99f5cc68e512cfc856c620762"),
        ],
        desde_mb: 26_000,
        memoria_gb: 19,
        para_que: "Más lento: una segunda opinión, de otra familia de modelos",
        splash: Some(ConSplash { borrador: ASISTENTE_MUSE.repo, imagenes: "mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf", contexto: 65_536, muestreo: &[("temp", 1.0), ("top-p", 0.95), ("top-k", 64.0)], niveles: &["low", "medium", "high", "xhigh"] }),
    },
];

/// Los que corren en llama.cpp, del que mejor trabaja al que menos ocupa.
pub const RECOMENDADOS: [Recomendado; 2] = [
    Recomendado {
        nombre: "Qwen4 35B-A3B",
        org: "unsloth",
        repo: "Qwen4-35B-A3B-GGUF",
        commit: "3260a77d6f04ad2a5b227b1915b6a1d148140fad",
        cuantizacion: "UD-IQ4_XS",
        archivos: &[
            TABLA,
            IMAGENES,
            propio("UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf", 20_516_282_464, "9ac1d6d207656af457571f7acd06896f0af1a71c40cd14ea1c99d2c1d2bd1832"),
        ],
        desde_mb: 33_000,
        memoria_gb: 24,
        para_que: MEJOR,
        splash: None,
    },
    Recomendado {
        nombre: "Qwen4 35B-A3B",
        org: "unsloth",
        repo: "Qwen4-35B-A3B-GGUF",
        commit: "3260a77d6f04ad2a5b227b1915b6a1d148140fad",
        cuantizacion: "UD-IQ2_M",
        archivos: &[
            Archivo { ruta: "UD-IQ2_M/Qwen4-35B-A3B-UD-IQ2_M-00002-of-00002.gguf", ..TABLA },
            IMAGENES,
            propio("UD-IQ2_M/Qwen4-35B-A3B-UD-IQ2_M-00001-of-00002.gguf", 15_092_736_096, "8d1e8959bfc6d8311ddb67caf71b3334fccff0d74550abccf89b92babd1327cd"),
        ],
        desde_mb: 26_000,
        memoria_gb: 19,
        para_que: MEJOR,
        splash: None,
    },
];

const MEJOR: &str = "De los que hemos probado, el que mejor trabaja con la memoria de este equipo";

/// Los que caben en lo que la GPU de este equipo puede usar: con Splash, todos los suyos; si no, el primero de
/// llama.cpp. Ninguno si no cabe ninguno: no se recomienda algo que va a dejar el equipo sin memoria.
pub fn para(gpu_mb: Option<u64>, splash: bool) -> Vec<&'static Recomendado> {
    let Some(mb) = gpu_mb else { return vec![] };
    if splash {
        DE_SPLASH.iter().filter(|r| mb >= r.desde_mb).collect()
    } else {
        RECOMENDADOS.iter().find(|r| mb >= r.desde_mb).into_iter().collect()
    }
}

fn este_equipo() -> Vec<&'static Recomendado> {
    if crate::local::ENGINE.zip_url.is_empty() {
        return vec![]; // sin motor para este equipo no hay qué recomendar
    }
    para(crate::gpumem::main_gpu().map(|g| g.dedicated_mb + g.shared_mb), crate::local::splash_ok())
}

fn carpeta(home: &Path) -> PathBuf {
    home.join(".pilas").join("modelos")
}

/// Cómo se da de alta `modelo` si es uno de los que corren en Splash: por su nombre, con sus archivos completos.
pub fn de_splash(modelo: &Path) -> Option<&'static Recomendado> {
    let r = DE_SPLASH.iter().find(|r| r.archivos.last().is_some_and(|a| modelo.file_name().is_some_and(|n| n == a.nombre())))?;
    let modelos = modelo.parent()?.parent()?.parent()?;
    completo(modelos, r).then_some(r)
}

/// La carpeta de modelos en la que está `modelo` (`<modelos>/<organización>/<repositorio>/<archivo>`).
pub fn carpeta_de(modelo: &Path) -> Option<&Path> {
    modelo.parent()?.parent()?.parent()
}

/// Que cada archivo de `r` sea el fijado. `avisa` recibe cuál y cuántos bytes van.
pub fn comprobar(modelos: &Path, r: &Recomendado, stop: &AtomicBool, avisa: &dyn Fn(&str)) -> Result<(), String> {
    for a in r.archivos {
        avisa(a.nombre());
        if huella(&a.destino(modelos, r), stop)? != a.sha256 {
            return Err(format!("{} no es el archivo esperado: su huella SHA-256 no coincide", a.nombre()));
        }
    }
    Ok(())
}

fn en_partes(dest: &Path) -> PathBuf {
    let mut n = dest.file_name().unwrap_or_default().to_os_string();
    n.push(".part");
    dest.with_file_name(n)
}

fn len(p: &Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

/// Lo que ya hay de un archivo: completo, o lo bajado a medias.
fn hecho(modelos: &Path, r: &Recomendado, a: &Archivo) -> u64 {
    let dest = a.destino(modelos, r);
    if len(&dest) == a.bytes { a.bytes } else { len(&en_partes(&dest)).min(a.bytes) }
}

fn completo(modelos: &Path, r: &Recomendado) -> bool {
    r.archivos.iter().all(|a| len(&a.destino(modelos, r)) == a.bytes)
}

// ───────────────────────────── Descarga ─────────────────────────────

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Descarga {
    /// `bajando` · `verificando` · `listo` · `detenida` · `error`.
    pub estado: String,
    pub detalle: Option<String>,
    pub por_segundo: Option<u64>,
}

/// La última descarga y de qué modelo es (una a la vez).
static DESCARGA: Mutex<Option<(String, Descarga)>> = Mutex::new(None);
static DETENER: AtomicBool = AtomicBool::new(false);
const DETENIDA: &str = "detenida";
/// Lo que se deja libre en el disco además de lo que se baja.
const MARGEN: u64 = 5 << 30;

fn avisa(ruta: &str, estado: &str, detalle: Option<String>, por_segundo: Option<u64>) {
    *DESCARGA.lock().unwrap_or_else(|p| p.into_inner()) = Some((ruta.into(), Descarga { estado: estado.into(), detalle, por_segundo }));
}

/// De qué modelo es la descarga en curso.
fn trabajando() -> Option<String> {
    DESCARGA.lock().unwrap_or_else(|p| p.into_inner()).as_ref().filter(|(_, d)| matches!(d.estado.as_str(), "bajando" | "verificando")).map(|(ruta, _)| ruta.clone())
}

/// Bytes por segundo en los últimos ~10 s: el promedio de toda la descarga miente cuando la red cambia.
#[derive(Default)]
struct Ritmo(std::collections::VecDeque<(Instant, u64)>);

impl Ritmo {
    fn suma(&mut self, now: Instant, bytes: u64) -> Option<u64> {
        self.0.push_back((now, bytes));
        while self.0.len() > 2 && now.duration_since(self.0[1].0) > Duration::from_secs(10) {
            self.0.pop_front();
        }
        let (t0, b0) = *self.0.front()?;
        let secs = now.duration_since(t0).as_secs_f64();
        (secs >= 2.0).then(|| (bytes.saturating_sub(b0) as f64 / secs) as u64)
    }
}

fn huella(p: &Path, stop: &AtomicBool) -> Result<String, String> {
    let mut f = File::open(p).map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 4 << 20];
    loop {
        if stop.load(Ordering::SeqCst) {
            return Err(DETENIDA.into());
        }
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect());
        }
        h.update(&buf[..n]);
    }
}

/// Una corrida de `curl` que sigue desde lo que haya en `part`. `Ok(false)`: se cortó y vale la pena seguir.
fn curl(url: &str, part: &Path, tick: &mut dyn FnMut(u64), stop: &AtomicBool) -> Result<bool, String> {
    let mut cmd = std::process::Command::new(crate::platform::CURL);
    crate::platform::prepare_std(&mut cmd);
    // Sin tope de tiempo total; si pasa un minuto casi sin recibir nada, corta y se reintenta desde ahí.
    cmd.args(["-sSL", "--fail", "--connect-timeout", "20", "--speed-limit", "1000", "--speed-time", "60", "-C", "-", "-o"])
        .arg(part)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("no pude lanzar curl: {e}"))?;
    crate::platform::tie_std(&child);
    loop {
        tick(len(part));
        if stop.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(DETENIDA.into());
        }
        if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
            tick(len(part));
            if st.success() {
                return Ok(true);
            }
            let mut err = String::new();
            if let Some(mut s) = child.stderr.take() {
                let _ = s.read_to_string(&mut err);
            }
            // 22 = el servidor contestó con un error (no existe, sin permiso): repetir no lo cambia.
            if st.code() == Some(22) {
                return Err(format!("Hugging Face no entregó el archivo: {}", err.trim()));
            }
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Baja lo que falte de `r` a la carpeta de modelos. `avisa(estado, detalle, bytes por segundo)`.
fn bajar(base: &str, modelos: &Path, r: &Recomendado, libre: Option<u64>, espera: Duration, stop: &AtomicBool, avisa: &dyn Fn(&str, Option<String>, Option<u64>)) -> Result<(), String> {
    let falta: u64 = r.archivos.iter().map(|a| a.bytes - hecho(modelos, r, a)).sum();
    if let Some(libre) = libre.filter(|l| *l < falta + MARGEN) {
        return Err(format!("No hay espacio: faltan por bajar {} y quedan {} libres en el disco (se dejan 5 GB de margen).", gb(falta), gb(libre)));
    }
    let mut ritmo = Ritmo::default();
    let mut base_bytes = 0u64;
    for a in r.archivos {
        let dest = a.destino(modelos, r);
        if len(&dest) != a.bytes {
            let dir = dest.parent().unwrap_or(modelos);
            std::fs::create_dir_all(dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
            let part = en_partes(&dest);
            if len(&part) > a.bytes {
                let _ = std::fs::remove_file(&part);
            }
            let url = a.url(base, r);
            let mut fallos = 0;
            while len(&part) < a.bytes {
                let antes = len(&part);
                let ok = curl(&url, &part, &mut |n| avisa("bajando", None, ritmo.suma(Instant::now(), base_bytes + n)), stop)?;
                // Un corte tras haber avanzado no cuenta: la red va y viene en una descarga larga.
                fallos = if len(&part) > antes { 0 } else { fallos + 1 };
                if ok && len(&part) < a.bytes || fallos >= 5 {
                    return Err("La descarga se cortó varias veces: revisa tu conexión y presiona «Continuar».".into());
                }
                if !ok {
                    avisa("bajando", Some("Se cortó la conexión: reintentando…".into()), None);
                    let t = Instant::now();
                    while t.elapsed() < espera && !stop.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                }
            }
            avisa("verificando", Some(format!("Comprobando la huella de {}…", a.nombre())), None);
            if len(&part) != a.bytes || huella(&part, stop)? != a.sha256 {
                let _ = std::fs::remove_file(&part);
                return Err(format!("{} no es el archivo esperado (la huella SHA-256 no coincide): se borró.", a.nombre()));
            }
            std::fs::rename(&part, &dest).map_err(|e| format!("no pude guardar {}: {e}", dest.display()))?;
            ritmo = Ritmo::default();
        }
        base_bytes += a.bytes;
    }
    Ok(())
}

/// Como los escribe la interfaz (`size` en localFormat.ts).
fn gb(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / (1u64 << 30) as f64)
}

// ───────────────────────────── Lo que ve la interfaz ─────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Vista {
    pub nombre: &'static str,
    pub publicador: &'static str,
    pub cuantizacion: &'static str,
    pub bytes: u64,
    pub hecho: u64,
    pub memoria_gb: u32,
    pub para_que: &'static str,
    /// La primera parte del modelo: lo que se da de alta.
    pub ruta: String,
    pub descargado: bool,
    pub descarga: Option<Descarga>,
}

/// La primera parte del modelo: con ella se le identifica.
fn ruta_de(home: &Path, r: &Recomendado) -> Option<String> {
    Some(r.archivos.last()?.destino(&carpeta(home), r).to_string_lossy().into_owned())
}

fn vista(home: &Path, r: &'static Recomendado, dados: &[String], descarga: Option<(String, Descarga)>) -> Option<Vista> {
    let modelo = r.archivos.last()?.nombre();
    let ruta = ruta_de(home, r)?;
    // Ya corre en Pilas, esté en la carpeta que esté.
    if dados.iter().any(|p| p.replace('\\', "/").rsplit('/').next() == Some(modelo)) {
        return None;
    }
    let modelos = carpeta(home);
    Some(Vista {
        nombre: r.nombre,
        publicador: r.org,
        cuantizacion: r.cuantizacion,
        bytes: r.archivos.iter().map(|a| a.bytes).sum(),
        hecho: r.archivos.iter().map(|a| hecho(&modelos, r, a)).sum(),
        memoria_gb: r.memoria_gb,
        para_que: r.para_que,
        descargado: completo(&modelos, r),
        descarga: descarga.filter(|(de, _)| *de == ruta).map(|(_, d)| d),
        ruta,
    })
}

/// Los recomendados para este equipo que no están dados de alta.
#[tauri::command]
pub async fn local_recommended() -> Result<Vec<Vista>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let Some(home) = dirs::home_dir() else { return vec![] };
        let dados: Vec<String> = crate::local::global().map(|e| e.registry().modelos.iter().map(|m| m.archivo.clone()).collect()).unwrap_or_default();
        let descarga = DESCARGA.lock().unwrap_or_else(|p| p.into_inner()).clone();
        este_equipo().into_iter().filter_map(|r| vista(&home, r, &dados, descarga.clone())).collect()
    })
    .await
    .map_err(|e| e.to_string())
}

/// «Descargar» o «Continuar» (`ruta`, la de su vista): el clic es el permiso. Una a la vez.
#[tauri::command]
pub fn local_recommended_download(ruta: String) -> Result<(), String> {
    let home = dirs::home_dir().ok_or("no encuentro tu carpeta de usuario")?;
    let r = este_equipo().into_iter().find(|r| ruta_de(&home, r).as_ref() == Some(&ruta)).ok_or("ese modelo no es de los recomendados para la memoria de este equipo")?;
    match trabajando() {
        Some(otra) if otra != ruta => return Err("ya se está descargando otro modelo: espera a que termine o detenlo".into()),
        Some(_) => return Ok(()),
        None => {}
    }
    DETENER.store(false, Ordering::SeqCst);
    avisa(&ruta, "bajando", None, None);
    std::thread::spawn(move || {
        let avisa = |estado: &str, detalle: Option<String>, v: Option<u64>| avisa(&ruta, estado, detalle, v);
        let libre = crate::platform::disk_free(&home);
        match bajar("https://huggingface.co", &carpeta(&home), r, libre, Duration::from_secs(5), &DETENER, &avisa) {
            Ok(()) => avisa("listo", None, None),
            Err(e) if e == DETENIDA => avisa(DETENIDA, None, None),
            Err(e) => avisa("error", Some(e), None),
        }
    });
    Ok(())
}

/// «Detener»: lo bajado se queda para continuar.
#[tauri::command]
pub fn local_recommended_stop() {
    DETENER.store(true, Ordering::SeqCst);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Write, net::TcpListener, sync::Arc};

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pilas-recomendado-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn fijo<T>(v: T) -> &'static T {
        Box::leak(Box::new(v))
    }

    fn sha(b: &[u8]) -> &'static str {
        fijo(Sha256::digest(b).iter().map(|b| format!("{b:02x}")).collect::<String>())
    }

    /// Un Hugging Face falso que entiende `Range` y corta la conexión tras `corta` bytes en los primeros
    /// `cortes` pedidos. Anota desde dónde le pidieron cada vez.
    fn servidor(files: Vec<(&'static str, Vec<u8>)>, corta: usize, cortes: usize) -> (String, Arc<Mutex<Vec<(String, usize)>>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let pedidos: Arc<Mutex<Vec<(String, usize)>>> = Default::default();
        let log = pedidos.clone();
        std::thread::spawn(move || {
            for mut s in l.incoming().flatten() {
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                let from = req.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("range: bytes=").and_then(|r| r.split('-').next()?.parse::<usize>().ok())).unwrap_or(0);
                let vez = {
                    let mut p = log.lock().unwrap();
                    p.push((path.clone(), from));
                    p.len()
                };
                let Some((_, body)) = files.iter().find(|(p, _)| path.ends_with(p)) else {
                    let _ = write!(s, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    continue;
                };
                let rest = &body[from.min(body.len())..];
                let head = if from > 0 { format!("206 Partial Content\r\nContent-Range: bytes {from}-{}/{}", body.len() - 1, body.len()) } else { "200 OK".into() };
                let _ = write!(s, "HTTP/1.1 {head}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", rest.len());
                let _ = s.write_all(if vez <= cortes { &rest[..corta.min(rest.len())] } else { rest });
            }
        });
        (url, pedidos)
    }

    fn modelo(a: &'static [u8], b: &'static [u8]) -> &'static Recomendado {
        fijo(Recomendado {
            nombre: "Prueba",
            org: "org",
            repo: "Prueba-GGUF",
            commit: "abc",
            cuantizacion: "Q",
            archivos: fijo([propio("Q/p-00002-of-00002.gguf", b.len() as u64, sha(b)), propio("Q/p-00001-of-00002.gguf", a.len() as u64, sha(a))]),
            desde_mb: 1,
            memoria_gb: 1,
            para_que: "",
            splash: None,
        })
    }

    const YA: Duration = Duration::from_millis(1);

    #[test]
    fn tabla_fijada_y_la_primera_parte_al_final() {
        let modelos = Path::new("modelos");
        for r in RECOMENDADOS.iter().chain(&DE_SPLASH) {
            assert!(r.commit.len() == 40);
            for a in r.archivos {
                assert!(a.sha256.len() == 64 && a.bytes > 1000 && a.de.is_none_or(|o| o.commit.len() == 40 && o.repo.split('/').count() == 2), "{}", a.ruta);
            }
            let (ultimo, antes) = r.archivos.split_last().unwrap();
            assert!(ultimo.de.is_none() && ultimo.nombre().contains(r.cuantizacion) && !ultimo.nombre().contains("-00002-of-"), "{}", r.cuantizacion);
            // Lo que va antes no aparece como un modelo en «En tu disco»: ni primeras partes ni GGUF sueltos.
            assert!(antes.iter().all(|a| !a.nombre().contains("-00001-of-") && (!a.nombre().ends_with(".gguf") || a.nombre().contains("-00002-of-") || a.nombre().starts_with("mmproj"))));
            // Todas las partes juntas, o el motor no las encuentra.
            for p in crate::gguf::shards(&ultimo.destino(modelos, r)) {
                assert!(r.archivos.iter().any(|a| a.destino(modelos, r) == p), "falta {}", p.display());
            }
            // El acelerador y el lector de imágenes quedan donde los busca el alta.
            if let Some(s) = &r.splash {
                assert!(r.archivos.iter().any(|a| a.destino(modelos, r) == ultimo.destino(modelos, r).with_file_name(s.imagenes)), "{}", s.imagenes);
                assert!(r.archivos.iter().any(|a| a.destino(modelos, r) == modelos.join(s.borrador).join("model.safetensors")), "{}", s.borrador);
            }
        }
        assert!(DE_SPLASH.iter().all(|r| r.splash.is_some()) && RECOMENDADOS.iter().all(|r| r.splash.is_none()));
        assert!(RECOMENDADOS.windows(2).all(|w| w[0].desde_mb > w[1].desde_mb), "del que más pide al que menos");
    }

    #[test]
    fn solo_lo_que_cabe() {
        let cuales = |mb, splash| para(mb, splash).iter().map(|r| format!("{} {}", r.nombre.split(' ').next().unwrap(), r.cuantizacion)).collect::<Vec<_>>().join(", ");
        assert_eq!(cuales(Some(38_338), true), "Qwen4 GSQ-RCO-IQ3_XXS, Muse GSQ-RCO-IQ3_XXS", "Mac de 48 GB con Splash");
        assert_eq!(cuales(Some(38_338), false), "Qwen4 UD-IQ4_XS", "la misma memoria, sin Splash");
        assert_eq!(cuales(Some(27_648), false), "Qwen4 UD-IQ2_M", "Mac de 36 GB");
        assert_eq!(cuales(Some(10_922), true) + &cuales(Some(10_922), false), "", "Mac de 16 GB");
        assert_eq!(cuales(None, true), "");
    }

    #[test]
    fn sigue_desde_donde_se_corto() {
        let a: &'static [u8] = fijo(b"primera parte ".repeat(9000));
        let b: &'static [u8] = fijo(b"segunda parte ".repeat(5000));
        let (url, pedidos) = servidor(vec![("p-00001-of-00002.gguf", a.to_vec()), ("p-00002-of-00002.gguf", b.to_vec())], 30_000, 2);
        let dir = temp("cortes");
        let r = modelo(a, b);
        bajar(&url, &dir, r, Some(u64::MAX / 2), YA, &AtomicBool::new(false), &|_, _, _| {}).unwrap();
        assert_eq!(std::fs::read(dir.join("org/Prueba-GGUF/p-00001-of-00002.gguf")).unwrap(), a);
        assert_eq!(std::fs::read(dir.join("org/Prueba-GGUF/p-00002-of-00002.gguf")).unwrap(), b);
        assert!(completo(&dir, r));
        let p = pedidos.lock().unwrap().clone();
        assert!(p[0].0.ends_with("/org/Prueba-GGUF/resolve/abc/Q/p-00002-of-00002.gguf"), "la primera parte, al final: {p:?}");
        assert!(p[0].1 == 0 && p[1].1 > 0 && p[2].1 > p[1].1, "cada pedido sigue desde lo bajado: {p:?}");
        // Otra vez: no pide nada.
        bajar(&url, &dir, r, None, YA, &AtomicBool::new(false), &|_, _, _| {}).unwrap();
        assert_eq!(pedidos.lock().unwrap().len(), p.len());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn detener_conserva_lo_bajado_y_la_vista_lo_cuenta() {
        let a: &'static [u8] = fijo(vec![1u8; 200_000]);
        let b: &'static [u8] = fijo(vec![2u8; 100_000]);
        let home = temp("detener");
        let r = modelo(a, b);
        let modelos = carpeta(&home);
        let dir = modelos.join("org/Prueba-GGUF");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("p-00002-of-00002.gguf"), b).unwrap();
        std::fs::write(dir.join("p-00001-of-00002.gguf.part"), &a[..50_000]).unwrap();
        let (url, _) = servidor(vec![("p-00001-of-00002.gguf", a.to_vec())], 0, 99);
        let e = bajar(&url, &modelos, r, None, YA, &AtomicBool::new(true), &|_, _, _| {}).unwrap_err();
        assert_eq!(e, DETENIDA);
        let otra = ("otro.gguf".to_string(), Descarga { estado: "bajando".into(), ..Default::default() });
        let v = vista(&home, r, &[], Some(otra)).unwrap();
        assert_eq!(v.descarga, None, "la descarga de otro modelo no se muestra en este");
        assert_eq!((v.hecho, v.bytes, v.descargado), (150_000, 300_000, false));
        assert!(v.ruta.replace('\\', "/").ends_with(".pilas/modelos/org/Prueba-GGUF/p-00001-of-00002.gguf"));
        // Dado de alta desde otra carpeta: ya no se recomienda.
        assert!(vista(&home, r, &["C:\\Users\\x\\.lmstudio\\models\\o\\r\\p-00001-of-00002.gguf".into()], None).is_none());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn lo_que_no_coincide_se_borra_y_lo_que_no_existe_se_dice() {
        let a: &'static [u8] = fijo(vec![1u8; 5000]);
        let b: &'static [u8] = fijo(vec![2u8; 5000]);
        let dir = temp("huella");
        let r = modelo(a, b);
        let (url, _) = servidor(vec![("p-00002-of-00002.gguf", vec![9u8; 5000])], 0, 0);
        let e = bajar(&url, &dir, r, None, YA, &AtomicBool::new(false), &|_, _, _| {}).unwrap_err();
        assert!(e.contains("huella SHA-256 no coincide"), "{e}");
        assert_eq!(std::fs::read_dir(dir.join("org/Prueba-GGUF")).unwrap().count(), 0, "no queda nada de lo que no coincide");
        let (url, pedidos) = servidor(vec![], 0, 0);
        let e = bajar(&url, &dir, r, None, YA, &AtomicBool::new(false), &|_, _, _| {}).unwrap_err();
        assert!(e.starts_with("Hugging Face no entregó el archivo"), "{e}");
        assert_eq!(pedidos.lock().unwrap().len(), 1, "un 404 no se reintenta");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Una parte de otro repositorio que va junto al modelo, y un acelerador que va en su propia carpeta.
    #[test]
    fn cada_archivo_de_su_repositorio() {
        let (a, b, c): (&'static [u8], &'static [u8], &'static [u8]) = (fijo(vec![1u8; 3000]), fijo(vec![2u8; 2000]), fijo(vec![3u8; 1500]));
        let otro = Origen { repo: "otra/Tabla", commit: "def" };
        let r = fijo(Recomendado {
            archivos: fijo([
                Archivo { de: Some(otro), nombre: Some("p-00002-of-00002.gguf"), ruta: "Z/tabla.gguf", bytes: 2000, sha256: sha(b) },
                ajeno(Origen { repo: "alguien/Acelerador", commit: "ghi" }, "model.safetensors", 1500, sha(c)),
                propio("p-00001-of-00002.gguf", 3000, sha(a)),
            ]),
            ..modelo_base()
        });
        let (url, pedidos) = servidor(vec![("tabla.gguf", b.to_vec()), ("model.safetensors", c.to_vec()), ("p-00001-of-00002.gguf", a.to_vec())], 0, 0);
        let dir = temp("origenes");
        bajar(&url, &dir, r, None, YA, &AtomicBool::new(false), &|_, _, _| {}).unwrap();
        let p: Vec<String> = pedidos.lock().unwrap().iter().map(|(p, _)| p.clone()).collect();
        assert_eq!(p, ["/otra/Tabla/resolve/def/Z/tabla.gguf", "/alguien/Acelerador/resolve/ghi/model.safetensors", "/org/Prueba-GGUF/resolve/abc/p-00001-of-00002.gguf"]);
        assert_eq!(std::fs::read(dir.join("org/Prueba-GGUF/p-00002-of-00002.gguf")).unwrap(), b);
        assert_eq!(std::fs::read(dir.join("alguien/Acelerador/model.safetensors")).unwrap(), c);
        comprobar(&dir, r, &AtomicBool::new(false), &|_| {}).unwrap();
        std::fs::write(dir.join("alguien/Acelerador/model.safetensors"), vec![9u8; 1500]).unwrap();
        assert!(comprobar(&dir, r, &AtomicBool::new(false), &|_| {}).unwrap_err().contains("model.safetensors"), "un archivo cambiado se nota");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sin_espacio_no_empieza() {
        let dir = temp("espacio");
        let e = bajar("http://127.0.0.1:1", &dir, &RECOMENDADOS[0], Some(20_000_000_000), YA, &AtomicBool::new(false), &|_, _, _| {}).unwrap_err();
        assert!(e.contains("No hay espacio") && e.contains("30.7 GB") && e.contains("18.6 GB"), "{e}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Contra Hugging Face de verdad (0.9 GB a una carpeta temporal): se detiene a la mitad y continúa.
    #[test]
    #[ignore = "baja 0.9 GB de Hugging Face"]
    fn descarga_real() {
        let dir = temp("real");
        let r = fijo(Recomendado { archivos: fijo([IMAGENES]), org: "unsloth", repo: "Qwen4-35B-A3B-GGUF", commit: RECOMENDADOS[0].commit, ..modelo_base() });
        let part = dir.join("unsloth/Qwen4-35B-A3B-GGUF/mmproj-F16.gguf.part");
        let stop = AtomicBool::new(false);
        let e = bajar("https://huggingface.co", &dir, r, crate::platform::disk_free(&dir), YA, &stop, &|estado, _, v| {
            if len(&part) > 200 << 20 {
                stop.store(true, Ordering::SeqCst);
            }
            if v.is_some() {
                eprintln!("{estado} {v:?}");
            }
        });
        assert_eq!(e.unwrap_err(), DETENIDA);
        let antes = len(&part);
        assert!(antes > 200 << 20 && antes < IMAGENES.bytes, "{antes}");
        let menor = Mutex::new(u64::MAX);
        bajar("https://huggingface.co", &dir, r, None, YA, &AtomicBool::new(false), &|estado, _, _| {
            if estado == "bajando" {
                let n = len(&part);
                let mut m = menor.lock().unwrap();
                *m = (*m).min(n);
            }
        })
        .unwrap();
        assert!(completo(&dir, r) && *menor.lock().unwrap() >= antes, "siguió desde {antes}");
        eprintln!("detenida en {} MB y completa con su huella", antes >> 20);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn modelo_base() -> Recomendado {
        Recomendado { nombre: "Prueba", org: "org", repo: "Prueba-GGUF", commit: "abc", cuantizacion: "Q", archivos: &[], desde_mb: 1, memoria_gb: 1, para_que: "", splash: None }
    }

    #[test]
    fn ritmo_de_los_ultimos_segundos() {
        let (t, mut r) = (Instant::now(), Ritmo::default());
        assert_eq!(r.suma(t, 0), None);
        assert_eq!(r.suma(t + Duration::from_secs(1), 100), None, "muy pronto para decirlo");
        assert_eq!(r.suma(t + Duration::from_secs(4), 400), Some(100));
        for s in 5..40 {
            r.suma(t + Duration::from_secs(s), 400 + (s - 4) * 1000);
        }
        assert_eq!(r.suma(t + Duration::from_secs(40), 36_400), Some(1000), "olvida lo viejo");
    }
}
