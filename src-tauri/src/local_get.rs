//! El modelo recomendado para este equipo (Equipo › Modelos › «En este equipo»): cuál es, si ya está en el
//! disco y su descarga. Como el motor, va fijado: publicador, commit, tamaño y SHA-256 de cada archivo.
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

pub struct Archivo {
    /// Ruta dentro del repositorio; en el disco queda solo el nombre.
    pub ruta: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
}

impl Archivo {
    fn nombre(&self) -> &'static str {
        self.ruta.rsplit('/').next().unwrap_or(self.ruta)
    }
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
}

const TABLA: Archivo = Archivo {
    ruta: "UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf",
    bytes: 11_520_258_240,
    sha256: "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4",
};
const IMAGENES: Archivo = Archivo { ruta: "mmproj-F16.gguf", bytes: 899_283_200, sha256: "3805de49141d2695d7d399ec67766b9f9d9b5f7b00050c1f3e78b3793be77ac6" };

/// Los medidos en docs/MOTORES-LOCALES.md, del que mejor trabaja al que menos ocupa.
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
            Archivo { ruta: "UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf", bytes: 20_516_282_464, sha256: "9ac1d6d207656af457571f7acd06896f0af1a71c40cd14ea1c99d2c1d2bd1832" },
        ],
        desde_mb: 33_000,
        memoria_gb: 24,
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
            Archivo { ruta: "UD-IQ2_M/Qwen4-35B-A3B-UD-IQ2_M-00001-of-00002.gguf", bytes: 15_092_736_096, sha256: "8d1e8959bfc6d8311ddb67caf71b3334fccff0d74550abccf89b92babd1327cd" },
        ],
        desde_mb: 26_000,
        memoria_gb: 19,
    },
];

/// El primero que cabe en lo que la GPU de este equipo puede usar. Ninguno si no cabe ninguno: no se
/// recomienda algo que va a dejar el equipo sin memoria.
pub fn para(gpu_mb: Option<u64>) -> Option<&'static Recomendado> {
    let mb = gpu_mb?;
    RECOMENDADOS.iter().find(|r| mb >= r.desde_mb)
}

fn este_equipo() -> Option<&'static Recomendado> {
    if crate::local::ENGINE.zip_url.is_empty() {
        return None; // sin motor para este equipo no hay qué recomendar
    }
    para(crate::gpumem::main_gpu().map(|g| g.dedicated_mb + g.shared_mb))
}

fn carpeta(home: &Path, r: &Recomendado) -> PathBuf {
    home.join(".pilas").join("modelos").join(r.org).join(r.repo)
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
fn hecho(dir: &Path, a: &Archivo) -> u64 {
    let dest = dir.join(a.nombre());
    if len(&dest) == a.bytes { a.bytes } else { len(&en_partes(&dest)).min(a.bytes) }
}

fn completo(dir: &Path, r: &Recomendado) -> bool {
    r.archivos.iter().all(|a| len(&dir.join(a.nombre())) == a.bytes)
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

static DESCARGA: Mutex<Option<Descarga>> = Mutex::new(None);
static DETENER: AtomicBool = AtomicBool::new(false);
const DETENIDA: &str = "detenida";
/// Lo que se deja libre en el disco además de lo que se baja.
const MARGEN: u64 = 5 << 30;

fn avisa(estado: &str, detalle: Option<String>, por_segundo: Option<u64>) {
    *DESCARGA.lock().unwrap_or_else(|p| p.into_inner()) = Some(Descarga { estado: estado.into(), detalle, por_segundo });
}

fn trabajando() -> bool {
    DESCARGA.lock().unwrap_or_else(|p| p.into_inner()).as_ref().is_some_and(|d| matches!(d.estado.as_str(), "bajando" | "verificando"))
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

/// Baja lo que falte de `r` a `dir`. `avisa(estado, detalle, bytes por segundo)`.
fn bajar(base: &str, dir: &Path, r: &Recomendado, libre: Option<u64>, espera: Duration, stop: &AtomicBool, avisa: &dyn Fn(&str, Option<String>, Option<u64>)) -> Result<(), String> {
    let falta: u64 = r.archivos.iter().map(|a| a.bytes - hecho(dir, a)).sum();
    if let Some(libre) = libre.filter(|l| *l < falta + MARGEN) {
        return Err(format!("No hay espacio: faltan por bajar {} y quedan {} libres en el disco (se dejan 5 GB de margen).", gb(falta), gb(libre)));
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
    let mut ritmo = Ritmo::default();
    let mut base_bytes = 0u64;
    for a in r.archivos {
        let dest = dir.join(a.nombre());
        if len(&dest) != a.bytes {
            let part = en_partes(&dest);
            if len(&part) > a.bytes {
                let _ = std::fs::remove_file(&part);
            }
            let url = format!("{base}/{}/{}/resolve/{}/{}", r.org, r.repo, r.commit, a.ruta);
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
    /// La primera parte del modelo: lo que se da de alta.
    pub ruta: String,
    pub descargado: bool,
    pub descarga: Option<Descarga>,
}

fn vista(home: &Path, r: &'static Recomendado, dados: &[String], descarga: Option<Descarga>) -> Option<Vista> {
    let modelo = r.archivos.last()?.nombre();
    // Ya corre en Pilas, esté en la carpeta que esté.
    if dados.iter().any(|p| p.replace('\\', "/").rsplit('/').next() == Some(modelo)) {
        return None;
    }
    let dir = carpeta(home, r);
    Some(Vista {
        nombre: r.nombre,
        publicador: r.org,
        cuantizacion: r.cuantizacion,
        bytes: r.archivos.iter().map(|a| a.bytes).sum(),
        hecho: r.archivos.iter().map(|a| hecho(&dir, a)).sum(),
        memoria_gb: r.memoria_gb,
        ruta: dir.join(modelo).to_string_lossy().into_owned(),
        descargado: completo(&dir, r),
        descarga,
    })
}

/// El recomendado para este equipo, o nada si ya está dado de alta o ninguno cabe.
#[tauri::command]
pub async fn local_recommended() -> Result<Option<Vista>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let (home, r) = (dirs::home_dir()?, este_equipo()?);
        let dados: Vec<String> = crate::local::global().map(|e| e.registry().modelos.iter().map(|m| m.archivo.clone()).collect()).unwrap_or_default();
        vista(&home, r, &dados, DESCARGA.lock().unwrap_or_else(|p| p.into_inner()).clone())
    })
    .await
    .map_err(|e| e.to_string())
}

/// «Descargar» o «Continuar»: el clic es el permiso.
#[tauri::command]
pub fn local_recommended_download() -> Result<(), String> {
    let home = dirs::home_dir().ok_or("no encuentro tu carpeta de usuario")?;
    let r = este_equipo().ok_or("no hay un modelo recomendado para la memoria de este equipo")?;
    if trabajando() {
        return Ok(());
    }
    DETENER.store(false, Ordering::SeqCst);
    avisa("bajando", None, None);
    std::thread::spawn(move || {
        let dir = carpeta(&home, r);
        let libre = crate::platform::disk_free(&home);
        match bajar("https://huggingface.co", &dir, r, libre, Duration::from_secs(5), &DETENER, &avisa) {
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
            archivos: fijo([Archivo { ruta: "Q/p-00002-of-00002.gguf", bytes: b.len() as u64, sha256: sha(b) }, Archivo { ruta: "Q/p-00001-of-00002.gguf", bytes: a.len() as u64, sha256: sha(a) }]),
            desde_mb: 1,
            memoria_gb: 1,
        })
    }

    const YA: Duration = Duration::from_millis(1);

    #[test]
    fn tabla_fijada_y_la_primera_parte_al_final() {
        for r in &RECOMENDADOS {
            assert!(r.commit.len() == 40 && r.commit != "main");
            for a in r.archivos {
                assert!(a.sha256.len() == 64 && a.bytes > 1 << 20, "{}", a.ruta);
            }
            assert!(r.archivos.last().unwrap().ruta.contains(&format!("{}-00001-of-", r.cuantizacion)), "{}", r.cuantizacion);
            assert!(r.archivos[..r.archivos.len() - 1].iter().all(|a| !a.ruta.contains("-00001-of-")));
        }
        assert!(RECOMENDADOS.windows(2).all(|w| w[0].desde_mb > w[1].desde_mb), "del que más pide al que menos");
    }

    #[test]
    fn solo_lo_que_cabe() {
        assert_eq!(para(Some(38_338)).map(|r| r.cuantizacion), Some("UD-IQ4_XS"), "Mac de 48 GB");
        assert_eq!(para(Some(27_648)).map(|r| r.cuantizacion), Some("UD-IQ2_M"), "Mac de 36 GB");
        assert!(para(Some(10_922)).is_none(), "Mac de 16 GB");
        assert!(para(None).is_none());
    }

    #[test]
    fn sigue_desde_donde_se_corto() {
        let a: &'static [u8] = fijo(b"primera parte ".repeat(9000));
        let b: &'static [u8] = fijo(b"segunda parte ".repeat(5000));
        let (url, pedidos) = servidor(vec![("p-00001-of-00002.gguf", a.to_vec()), ("p-00002-of-00002.gguf", b.to_vec())], 30_000, 2);
        let dir = temp("cortes");
        let r = modelo(a, b);
        bajar(&url, &dir, r, Some(u64::MAX / 2), YA, &AtomicBool::new(false), &|_, _, _| {}).unwrap();
        assert_eq!(std::fs::read(dir.join("p-00001-of-00002.gguf")).unwrap(), a);
        assert_eq!(std::fs::read(dir.join("p-00002-of-00002.gguf")).unwrap(), b);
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
        let dir = carpeta(&home, r);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("p-00002-of-00002.gguf"), b).unwrap();
        std::fs::write(dir.join("p-00001-of-00002.gguf.part"), &a[..50_000]).unwrap();
        let (url, _) = servidor(vec![("p-00001-of-00002.gguf", a.to_vec())], 0, 99);
        let e = bajar(&url, &dir, r, None, YA, &AtomicBool::new(true), &|_, _, _| {}).unwrap_err();
        assert_eq!(e, DETENIDA);
        let v = vista(&home, r, &[], None).unwrap();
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
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "no queda nada de lo que no coincide");
        let (url, pedidos) = servidor(vec![], 0, 0);
        let e = bajar(&url, &dir, r, None, YA, &AtomicBool::new(false), &|_, _, _| {}).unwrap_err();
        assert!(e.starts_with("Hugging Face no entregó el archivo"), "{e}");
        assert_eq!(pedidos.lock().unwrap().len(), 1, "un 404 no se reintenta");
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
        let r = fijo(Recomendado { archivos: fijo([IMAGENES]), ..copia(&RECOMENDADOS[0]) });
        let stop = AtomicBool::new(false);
        let e = bajar("https://huggingface.co", &dir, r, crate::platform::disk_free(&dir), YA, &stop, &|estado, _, v| {
            if len(&dir.join("mmproj-F16.gguf.part")) > 200 << 20 {
                stop.store(true, Ordering::SeqCst);
            }
            if v.is_some() {
                eprintln!("{estado} {v:?}");
            }
        });
        assert_eq!(e.unwrap_err(), DETENIDA);
        let antes = len(&dir.join("mmproj-F16.gguf.part"));
        assert!(antes > 200 << 20 && antes < IMAGENES.bytes, "{antes}");
        let menor = Mutex::new(u64::MAX);
        bajar("https://huggingface.co", &dir, r, None, YA, &AtomicBool::new(false), &|estado, _, _| {
            if estado == "bajando" {
                let n = len(&dir.join("mmproj-F16.gguf.part"));
                let mut m = menor.lock().unwrap();
                *m = (*m).min(n);
            }
        })
        .unwrap();
        assert!(completo(&dir, r) && *menor.lock().unwrap() >= antes, "siguió desde {antes}");
        eprintln!("detenida en {} MB y completa con su huella", antes >> 20);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn copia(r: &Recomendado) -> Recomendado {
        Recomendado { nombre: r.nombre, org: r.org, repo: r.repo, commit: r.commit, cuantizacion: r.cuantizacion, archivos: r.archivos, desde_mb: r.desde_mb, memoria_gb: r.memoria_gb }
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
