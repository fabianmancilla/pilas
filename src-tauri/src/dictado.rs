//! Dictado: hablas, al parar aparece el texto en la caja (docs/DICTADO.md).
//!
//! - **Motor**: whisper.cpp (`whisper-cli`) en un proceso corto por cada dictado, con el build fijo de
//!   Lemonade (lemonade-sdk, la misma organización del motor local de Windows): Metal en Mac con Apple
//!   Silicon, Vulkan en Windows (cualquier GPU; si no hay, CPU). Versión y SHA-256 fijos, como local.rs.
//! - **Modelo**: Whisper large-v3-turbo cuantizado q5_0 (574 MB) de `ggerganov/whisper.cpp` en Hugging Face,
//!   fijado a un commit y con su SHA-256 (el `lfs.oid` publicado). Medido en docs/DICTADO.md.
//! - **Carpeta**: `<motores>/dictado/` (`PILAS_MOTORES_DIR` o `~/.pilas/motores`; `PILAS_HOME` la aparta).
//!   Nada se baja solo: la primera vez la UI muestra el tamaño y el clic del usuario es el permiso.
//! - **Audio**: la página captura el micrófono (getUserMedia) y manda PCM f32 mono a la tasa de su
//!   AudioContext; aquí se pasa a 16 kHz y a WAV de 16 bits, que es lo que lee whisper.
//! - **GPU compartida**: no pide turno al repartidor (un dictado dura 1-2 s y esperar a que un agente suelte
//!   el modelo local lo haría inútil). Si la GPU no tiene ~1 GB libre, transcribe en CPU (más lento, igual de
//!   preciso). Un dictado a la vez.

use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex as StdMutex,
    },
    time::{Duration, Instant},
};

use serde::Serialize;
use sha2::{Digest, Sha256};

/// El build de whisper.cpp de esta plataforma.
pub struct WhisperBuild {
    pub name: &'static str,
    /// Carpeta bajo `<motores>/dictado`.
    pub dir: &'static str,
    pub exe: &'static str,
    pub exe_sha256: &'static str,
    /// Vacío: no hay motor de dictado para este equipo.
    pub url: &'static str,
    pub sha256: &'static str,
    pub bytes: u64,
}

/// Windows: Vulkan (cualquier GPU de AMD, NVIDIA o Intel con su driver; sin GPU, CPU). Digest del zip
/// confirmado con la API de GitHub y descargándolo; el del ejecutable, extraído.
#[cfg(windows)]
pub const BUILD: WhisperBuild = WhisperBuild {
    name: "whisper.cpp Vulkan (Lemonade v1.8.4)",
    dir: "whisper-vulkan/v1.8.4",
    exe: "whisper-cli.exe",
    exe_sha256: "adff6348916cea58c661646ed3b32c74489a5ba1fa436d13399a41c57b4a58d5",
    url: "https://github.com/lemonade-sdk/whisper.cpp-rocm/releases/download/v1.8.4/whisper-v1.8.4-windows-vulkan-x64.zip",
    sha256: "e0d20a0f92e31b98adc0faf71172efc810b701e6391a9d858ca045bff26f77cd",
    bytes: 21_203_995,
};

/// Mac con Apple Silicon: Metal (biblioteca de Metal embebida; las `.dylib` van junto al ejecutable).
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
pub const BUILD: WhisperBuild = WhisperBuild {
    name: "whisper.cpp Metal (Lemonade v1.8.4)",
    dir: "whisper-metal/v1.8.4",
    exe: "whisper-cli",
    exe_sha256: "6d93d8e09b1f8cd35c302fa856f7e806c506139787c019c0c716edfa3df097a7",
    url: "https://github.com/lemonade-sdk/whisper.cpp-rocm/releases/download/v1.8.4/whisper-v1.8.4-darwin-metal-arm64.tar.gz",
    sha256: "64b2a6fde765cd95edfc740817872d27d5122640787e0761a3504e23d4f72af9",
    bytes: 2_030_131,
};

#[cfg(not(any(windows, all(target_os = "macos", target_arch = "aarch64"))))]
pub const BUILD: WhisperBuild = WhisperBuild { name: "sin dictado para este equipo", dir: "sin-motor", exe: "whisper-cli", exe_sha256: "", url: "", sha256: "", bytes: 0 };

/// Un archivo de modelo fijo.
pub struct ModelFile {
    pub name: &'static str,
    pub file: &'static str,
    pub url: &'static str,
    pub sha256: &'static str,
    pub bytes: u64,
}

/// Whisper large-v3-turbo q5_0: 0-1 errores en 84 palabras en español con ruido, ~1.7 s por 30 s de audio
/// en una M4 Pro (docs/DICTADO.md). El q8_0 dio lo mismo y pesa 300 MB más.
pub const MODEL: ModelFile = ModelFile {
    name: "Whisper large-v3-turbo (q5_0)",
    file: "ggml-large-v3-turbo-q5_0.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin",
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
    bytes: 574_041_195,
};

/// Silero VAD (ggml-org): whisper solo oye los tramos con voz. Sin él, la cola en silencio de un dictado (la
/// pausa antes de pulsar «parar») salía como «Gracias por ver el video.» (medido: docs/DICTADO.md §3).
pub const VAD: ModelFile = ModelFile {
    name: "Silero VAD v6.2.0",
    file: "ggml-silero-v6.2.0.bin",
    url: "https://huggingface.co/ggml-org/whisper-vad/resolve/9ffd54a1e1ee413ddf265af9913beaf518d1639b/ggml-silero-v6.2.0.bin",
    sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
    bytes: 885_098,
};

/// Lo que se baja además del motor.
pub const MODELS: [&ModelFile; 2] = [&MODEL, &VAD];

/// Lo que ocupa en la GPU (medido: 573 MB de pesos + ~330 MB de búferes) con margen.
const NEED_MB: u64 = 1024;
/// Lo que se deja libre además (el sistema y las apps crecen).
const MARGIN_MB: u64 = 1024;
/// Menos que esto no es un dictado (un clic sin hablar).
const MIN_SECS: f32 = 0.4;
pub const RATE: u32 = 16_000;

/// `<motores>/dictado`.
pub fn base_dir() -> Option<PathBuf> {
    crate::local::motores_dir().map(|d| d.join("dictado"))
}

fn exe_path(base: &Path, b: &WhisperBuild) -> PathBuf {
    base.join(b.dir).join(b.exe)
}

fn model_path(base: &Path, m: &ModelFile) -> PathBuf {
    base.join("modelos").join(m.file)
}

/// La marca de «ya se comprobó la huella» del modelo (no se vuelve a leer 574 MB en cada consulta).
fn model_mark(base: &Path, m: &ModelFile) -> PathBuf {
    base.join("modelos").join(format!("{}.sha256", m.file))
}

fn sha_of(p: &Path) -> Result<String, String> {
    let mut f = File::open(p).map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 4 << 20];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn engine_ready(base: &Path, b: &WhisperBuild) -> bool {
    !b.exe_sha256.is_empty() && sha_of(&exe_path(base, b)).is_ok_and(|s| s == b.exe_sha256)
}

fn model_ready(base: &Path, m: &ModelFile) -> bool {
    std::fs::metadata(model_path(base, m)).is_ok_and(|x| x.len() == m.bytes) && std::fs::read_to_string(model_mark(base, m)).is_ok_and(|s| s.trim() == m.sha256)
}

// ───────────────────────────── Descarga ─────────────────────────────

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Descarga {
    /// `bajando` · `verificando` · `listo` · `error` · `cancelada`.
    pub estado: String,
    pub detalle: String,
    pub hecho_mb: u64,
    pub total_mb: u64,
}

static DESCARGA: StdMutex<Option<Descarga>> = StdMutex::new(None);
static CANCEL: AtomicBool = AtomicBool::new(false);

fn set_descarga(estado: &str, detalle: impl Into<String>, hecho_mb: u64, total_mb: u64) {
    *DESCARGA.lock().unwrap_or_else(|p| p.into_inner()) = Some(Descarga { estado: estado.into(), detalle: detalle.into(), hecho_mb, total_mb });
}

const CANCELADA: &str = "Descarga cancelada.";

/// Baja `url` a `dest` con el `curl` del sistema, avisando lo bajado; comprueba el SHA-256 y, si no coincide
/// o se cancela, borra lo bajado. `done_before` y `total` son para la barra de avance de toda la descarga.
fn fetch(url: &str, dest: &Path, sha256: &str, progress: &dyn Fn(u64), cancel: &AtomicBool) -> Result<(), String> {
    if dest.is_file() && sha_of(dest)? == sha256 {
        return Ok(());
    }
    let part = dest.with_extension("part");
    let _ = std::fs::remove_file(&part);
    if let Some(d) = dest.parent() {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    let mut cmd = std::process::Command::new(crate::platform::CURL);
    crate::platform::prepare_std(&mut cmd);
    cmd.args(["-sL", "--fail", "--max-time", "3600", "-o"]).arg(&part).arg(url).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("no pude lanzar curl: {e}"))?;
    crate::platform::tie_std(&child);
    loop {
        progress(std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0));
        if cancel.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&part);
            return Err(CANCELADA.into());
        }
        if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
            if !st.success() {
                let mut err = String::new();
                if let Some(mut s) = child.stderr.take() {
                    let _ = s.read_to_string(&mut err);
                }
                let _ = std::fs::remove_file(&part);
                return Err(format!("la descarga falló{}", if err.trim().is_empty() { String::new() } else { format!(": {}", err.trim()) }));
            }
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    if sha_of(&part)? != sha256 {
        let _ = std::fs::remove_file(&part);
        return Err("lo descargado no es el archivo esperado (la huella SHA-256 no coincide): se borró".into());
    }
    let _ = std::fs::remove_file(dest);
    std::fs::rename(&part, dest).map_err(|e| e.to_string())
}

/// Baja lo que falte (motor y modelos), lo verifica y lo deja en `base`. Cancelable.
fn download_all(base: &Path, b: &WhisperBuild, models: &[&ModelFile], cancel: &AtomicBool) -> Result<(), String> {
    if b.url.is_empty() {
        return Err("Pilas todavía no tiene dictado para esta computadora: en Mac necesita Apple Silicon".into());
    }
    let need_engine = !engine_ready(base, b);
    let missing: Vec<&ModelFile> = models.iter().copied().filter(|m| !model_ready(base, m)).collect();
    let total = if need_engine { b.bytes } else { 0 } + missing.iter().map(|m| m.bytes).sum::<u64>();
    let total_mb = total.div_ceil(1 << 20);
    let mut done = 0u64;
    if need_engine {
        let archive = base.join("_descargas").join(b.url.rsplit('/').next().unwrap_or("motor"));
        fetch(b.url, &archive, b.sha256, &|n| set_descarga("bajando", "Descargando el motor de dictado (GitHub: lemonade-sdk)…", (done + n) >> 20, total_mb), cancel)?;
        done += b.bytes;
        crate::platform::engine_scan(&archive, &|step| set_descarga("verificando", step, done >> 20, total_mb))?;
        set_descarga("verificando", "Descomprimiendo…", done >> 20, total_mb);
        let tmp = base.join("_descargas").join("extraer");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
        crate::platform::engine_extract(&archive, &tmp)?;
        let mut stack = vec![tmp.clone()];
        let mut root = None;
        while let Some(d) = stack.pop() {
            if d.join(b.exe).is_file() {
                root = Some(d);
                break;
            }
            for x in std::fs::read_dir(&d).map_err(|e| e.to_string())?.flatten() {
                if x.path().is_dir() {
                    stack.push(x.path());
                }
            }
        }
        let root = root.ok_or_else(|| format!("el archivo no trae {}", b.exe))?;
        if sha_of(&root.join(b.exe))? != b.exe_sha256 {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(format!("el {} del archivo no es el esperado", b.exe));
        }
        let target = base.join(b.dir);
        let _ = std::fs::remove_dir_all(&target);
        std::fs::create_dir_all(target.parent().unwrap_or(base)).map_err(|e| e.to_string())?;
        std::fs::rename(&root, &target).map_err(|e| format!("no pude mover el motor a {}: {e}", target.display()))?;
        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_file(&archive);
        crate::platform::engine_trust(&target, &target.join(b.exe));
    }
    for m in missing {
        let dest = model_path(base, m);
        let _ = std::fs::remove_file(model_mark(base, m));
        let org = m.url.split('/').nth(3).unwrap_or("Hugging Face");
        fetch(m.url, &dest, m.sha256, &|n| set_descarga("bajando", format!("Descargando {} (Hugging Face: {org})…", m.name), (done + n) >> 20, total_mb), cancel)?;
        std::fs::write(model_mark(base, m), m.sha256).map_err(|e| e.to_string())?;
        done += m.bytes;
    }
    Ok(())
}

// ───────────────────────────── Audio ─────────────────────────────

/// PCM f32 little-endian (lo que manda la página) → muestras.
pub fn f32le(bytes: &[u8]) -> Vec<f32> {
    bytes.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
}

/// A 16 kHz. Al bajar la tasa, cada muestra es el promedio de lo que cubre en el original (filtro de caja:
/// evita que lo agudo se doble en voz falsa); al subirla, interpolación lineal.
pub fn to_16k(input: &[f32], rate: u32) -> Vec<f32> {
    if rate == RATE || input.is_empty() || rate == 0 {
        return input.to_vec();
    }
    let ratio = rate as f64 / RATE as f64;
    let out_len = ((input.len() as f64) / ratio).floor() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        if ratio > 1.0 {
            let a = pos.floor() as usize;
            let b = ((pos + ratio).floor() as usize).clamp(a + 1, input.len());
            let s: f32 = input[a..b].iter().sum();
            out.push(s / (b - a) as f32);
        } else {
            let a = pos.floor() as usize;
            let t = (pos - a as f64) as f32;
            let x0 = input[a];
            let x1 = *input.get(a + 1).unwrap_or(&x0);
            out.push(x0 + (x1 - x0) * t);
        }
    }
    out
}

/// WAV PCM de 16 bits, mono, 16 kHz.
pub fn wav16(samples: &[f32]) -> Vec<u8> {
    let data = (samples.len() * 2) as u32;
    let mut w = Vec::with_capacity(44 + data as usize);
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36 + data).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes()); // PCM
    w.extend_from_slice(&1u16.to_le_bytes()); // mono
    w.extend_from_slice(&RATE.to_le_bytes());
    w.extend_from_slice(&(RATE * 2).to_le_bytes());
    w.extend_from_slice(&2u16.to_le_bytes());
    w.extend_from_slice(&16u16.to_le_bytes());
    w.extend_from_slice(b"data");
    w.extend_from_slice(&data.to_le_bytes());
    for s in samples {
        w.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes());
    }
    w
}

fn rms(s: &[f32]) -> f32 {
    if s.is_empty() {
        return 0.0;
    }
    (s.iter().map(|x| x * x).sum::<f32>() / s.len() as f32).sqrt()
}

// ───────────────────────────── Transcripción ─────────────────────────────

/// Lo que imprime whisper-cli con `-nt -np` → el texto, sin marcas de «sin voz» (`[BLANK_AUDIO]`, `[Música]`).
pub fn clean_text(stdout: &str) -> String {
    let joined = stdout.lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    let mut depth = 0;
    for ch in joined.chars() {
        match ch {
            '[' => depth += 1,
            ']' if depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// ¿Cabe en la GPU? Sin datos, sí (el motor cae solo a CPU si no hay GPU).
pub fn gpu_fits(total_mb: Option<u64>, used_mb: Option<u64>) -> bool {
    match (total_mb, used_mb) {
        (Some(t), Some(u)) => t.saturating_sub(u) >= NEED_MB + MARGIN_MB,
        _ => true,
    }
}

fn gpu_now() -> bool {
    let Some(g) = crate::gpumem::main_gpu() else { return true };
    let used = crate::gpumem::gpu_usage_mb(&g).map(|(d, s)| d + s);
    gpu_fits(Some(g.dedicated_mb + g.shared_mb), used)
}

/// Los argumentos de whisper-cli.
pub fn args(model: &Path, vad: Option<&Path>, wav: &Path, lang: &str, gpu: bool, threads: usize) -> Vec<std::ffi::OsString> {
    let mut a: Vec<std::ffi::OsString> = vec!["-m".into(), model.into(), "-f".into(), wav.into(), "-l".into(), lang.into(), "-nt".into(), "-np".into(), "-sns".into(), "-t".into(), threads.to_string().into()];
    if let Some(v) = vad {
        a.extend(["--vad".into(), "-vm".into(), v.into()]);
    }
    if !gpu {
        a.push("-ng".into());
    }
    a
}

/// Corre whisper-cli sobre `wav` y devuelve el texto. Con tope de tiempo: si se pasa, lo mata.
pub fn transcribe_file(exe: &Path, model: &Path, vad: Option<&Path>, wav: &Path, lang: &str, gpu: bool, limit: Duration) -> Result<String, String> {
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 8);
    let out_path = wav.with_extension("txt");
    let err_path = wav.with_extension("log");
    let mut cmd = std::process::Command::new(exe);
    crate::platform::prepare_std(&mut cmd);
    if let Some(d) = exe.parent() {
        cmd.current_dir(d);
    }
    cmd.args(args(model, vad, wav, lang, gpu, threads))
        .stdin(Stdio::null())
        .stdout(File::create(&out_path).map_err(|e| e.to_string())?)
        .stderr(File::create(&err_path).map_err(|e| e.to_string())?);
    let mut child = cmd.spawn().map_err(|e| format!("no pude lanzar el motor de dictado: {e}"))?;
    crate::platform::tie_std(&child);
    let start = Instant::now();
    let st = loop {
        if let Some(st) = child.try_wait().map_err(|e| e.to_string())? {
            break st;
        }
        if start.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("el motor de dictado no terminó en {} s", limit.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(30));
    };
    let text = String::from_utf8_lossy(&std::fs::read(&out_path).unwrap_or_default()).into_owned();
    let log = String::from_utf8_lossy(&std::fs::read(&err_path).unwrap_or_default()).into_owned();
    let _ = std::fs::remove_file(&out_path);
    let _ = std::fs::remove_file(&err_path);
    if !st.success() {
        let tail: Vec<&str> = log.lines().rev().filter(|l| !l.trim().is_empty()).take(3).collect();
        return Err(format!("el motor de dictado falló ({st}){}", if tail.is_empty() { String::new() } else { format!(": {}", tail.into_iter().rev().collect::<Vec<_>>().join(" · ")) }));
    }
    Ok(clean_text(&text))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transcripcion {
    pub texto: String,
    pub audio_seg: f32,
    pub tardo_seg: f32,
    pub gpu: bool,
}

static UNO_A_LA_VEZ: StdMutex<()> = StdMutex::new(());

/// Audio (f32 mono a `rate`) → texto con el motor y el modelo de `base`.
pub fn transcribe_pcm(base: &Path, b: &WhisperBuild, m: &ModelFile, vad: Option<&ModelFile>, pcm: &[f32], rate: u32, lang: &str, gpu: bool) -> Result<Transcripcion, String> {
    let samples = to_16k(pcm, rate);
    let secs = samples.len() as f32 / RATE as f32;
    if secs < MIN_SECS {
        return Err("Muy corto: mantén el micrófono encendido mientras hablas.".into());
    }
    if rms(&samples) < 0.0005 {
        return Err("No se oyó nada: revisa que el micrófono correcto esté activo y no esté silenciado.".into());
    }
    let exe = exe_path(base, b);
    let model = model_path(base, m);
    let vad = vad.map(|v| model_path(base, v));
    if !exe.is_file() || !model.is_file() || vad.as_ref().is_some_and(|v| !v.is_file()) {
        return Err("falta-descarga".into());
    }
    let _turno = UNO_A_LA_VEZ.lock().unwrap_or_else(|p| p.into_inner());
    let dir = base.join("_tmp");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let wav = dir.join(format!("dictado-{}.wav", std::process::id()));
    std::fs::write(&wav, wav16(&samples)).map_err(|e| e.to_string())?;
    let start = Instant::now();
    let limit = Duration::from_secs(60) + Duration::from_secs_f32(secs * 4.0);
    let r = transcribe_file(&exe, &model, vad.as_deref(), &wav, lang, gpu, limit);
    let _ = std::fs::remove_file(&wav);
    Ok(Transcripcion { texto: r?, audio_seg: secs, tardo_seg: start.elapsed().as_secs_f32(), gpu })
}

/// Cuánto dura un WAV (RIFF), con `fmt ` y `data` estén donde estén. `None` si no es un WAV.
pub fn wav_seconds(path: &Path) -> Option<f32> {
    let b = std::fs::read(path).ok()?;
    if b.len() < 12 || &b[..4] != b"RIFF" || &b[8..12] != b"WAVE" {
        return None;
    }
    let u32at = |i: usize| -> Option<u32> { Some(u32::from_le_bytes(b.get(i..i + 4)?.try_into().ok()?)) };
    let u16at = |i: usize| -> Option<u16> { Some(u16::from_le_bytes(b.get(i..i + 2)?.try_into().ok()?)) };
    let (mut i, mut fmt, mut data) = (12usize, None, None);
    while i + 8 <= b.len() {
        let id = &b[i..i + 4];
        let n = u32at(i + 4)? as usize;
        if id == b"fmt " && n >= 16 {
            // canales (2), tasa (4) y bits (14) dentro de `fmt `.
            fmt = Some((u16at(i + 10)?, u32at(i + 12)?, u16at(i + 22)?));
        } else if id == b"data" {
            data = Some(n);
        }
        i += 8 + n + (n & 1);
    }
    let (ch, rate, bits) = fmt?;
    let per_sec = rate as usize * ch as usize * (bits as usize / 8);
    (per_sec > 0).then(|| data.unwrap_or(0) as f32 / per_sec as f32)
}

/// Un archivo de audio ya en disco (WAV de 16 kHz) → texto, con el motor y el modelo de `base`. Lo usa
/// Telegram con las notas de voz que decodifica (telegram.rs). Igual que `transcribe_pcm`: uno a la vez,
/// en la GPU si cabe, y `Err("falta-descarga")` si falta el motor o el modelo.
pub fn transcribe_wav(base: &Path, wav: &Path, lang: &str) -> Result<Transcripcion, String> {
    let secs = wav_seconds(wav).ok_or("no es un archivo de audio WAV")?;
    if secs < MIN_SECS {
        return Err("Muy corto: no alcanza a ser un audio.".into());
    }
    let (exe, model, vad) = (exe_path(base, &BUILD), model_path(base, &MODEL), model_path(base, &VAD));
    if !exe.is_file() || !model.is_file() || !vad.is_file() {
        return Err("falta-descarga".into());
    }
    let gpu = gpu_now();
    let _turno = UNO_A_LA_VEZ.lock().unwrap_or_else(|p| p.into_inner());
    let start = Instant::now();
    let limit = Duration::from_secs(60) + Duration::from_secs_f32(secs * 4.0);
    let texto = transcribe_file(&exe, &model, Some(&vad), wav, lang, gpu, limit)?;
    Ok(Transcripcion { texto, audio_seg: secs, tardo_seg: start.elapsed().as_secs_f32(), gpu })
}

// ───────────────────────────── Comandos ─────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Estado {
    /// Hay motor para este equipo.
    pub disponible: bool,
    pub listo: bool,
    pub motor_listo: bool,
    pub modelo_listo: bool,
    /// Lo que falta por bajar (MB).
    pub falta_mb: u64,
    pub motor: &'static str,
    pub modelo: &'static str,
    pub descarga: Option<Descarga>,
}

fn estado_en(base: &Path, b: &WhisperBuild, models: &[&ModelFile]) -> Estado {
    let motor_listo = engine_ready(base, b);
    let faltan: Vec<&&ModelFile> = models.iter().filter(|m| !model_ready(base, m)).collect();
    let modelo_listo = faltan.is_empty();
    let falta = if motor_listo { 0 } else { b.bytes } + faltan.iter().map(|m| m.bytes).sum::<u64>();
    Estado {
        disponible: !b.url.is_empty(),
        listo: motor_listo && modelo_listo,
        motor_listo,
        modelo_listo,
        falta_mb: falta.div_ceil(1 << 20),
        motor: b.name,
        modelo: models.first().map_or("", |m| m.name),
        descarga: DESCARGA.lock().unwrap_or_else(|p| p.into_inner()).clone(),
    }
}

#[tauri::command]
pub async fn dictado_estado() -> Result<Estado, String> {
    let base = base_dir().ok_or("no encuentro la carpeta de Pilas")?;
    tauri::async_runtime::spawn_blocking(move || estado_en(&base, &BUILD, &MODELS)).await.map_err(|e| e.to_string())
}

/// «Descargar» en el aviso del micrófono: el clic es el permiso.
#[tauri::command]
pub fn dictado_descargar() -> Result<(), String> {
    let base = base_dir().ok_or("no encuentro la carpeta de Pilas")?;
    {
        let mut d = DESCARGA.lock().unwrap_or_else(|p| p.into_inner());
        if d.as_ref().is_some_and(|d| matches!(d.estado.as_str(), "bajando" | "verificando")) {
            return Ok(());
        }
        *d = Some(Descarga { estado: "bajando".into(), detalle: "Empezando…".into(), hecho_mb: 0, total_mb: 0 });
    }
    CANCEL.store(false, Ordering::SeqCst);
    std::thread::spawn(move || match download_all(&base, &BUILD, &MODELS, &CANCEL) {
        Ok(()) => set_descarga("listo", "Dictado listo.", 0, 0),
        Err(e) if e == CANCELADA => set_descarga("cancelada", e, 0, 0),
        Err(e) => set_descarga("error", e, 0, 0),
    });
    Ok(())
}

#[tauri::command]
pub fn dictado_cancelar() {
    CANCEL.store(true, Ordering::SeqCst);
}

/// El audio llega crudo (PCM f32 LE); la tasa y el idioma, en las cabeceras `x-rate` y `x-idioma`.
#[tauri::command]
pub async fn dictado_transcribir(request: tauri::ipc::Request<'_>) -> Result<Transcripcion, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("el audio debe llegar como bytes".into());
    };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let rate: u32 = header("x-rate").and_then(|r| r.parse().ok()).unwrap_or(48_000);
    let lang = header("x-idioma").filter(|l| l == "auto" || (l.len() == 2 && l.chars().all(|c| c.is_ascii_lowercase()))).unwrap_or_else(|| "es".into());
    let pcm = f32le(bytes);
    let base = base_dir().ok_or("no encuentro la carpeta de Pilas")?;
    tauri::async_runtime::spawn_blocking(move || transcribe_pcm(&base, &BUILD, &MODEL, Some(&VAD), &pcm, rate, &lang, gpu_now())).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    fn temp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pilas-dictado-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn sha(bytes: &[u8]) -> String {
        Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Servidor HTTP falso en 127.0.0.1: sirve `files` (ruta → bytes), lento si `slow`.
    fn serve(files: Vec<(&'static str, Vec<u8>)>, slow: bool) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let h = hits.clone();
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let files = files.clone();
                let h = h.clone();
                std::thread::spawn(move || {
                    let mut s = s;
                    let mut buf = [0u8; 2048];
                    let n = s.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                    h.fetch_add(1, Ordering::SeqCst);
                    match files.iter().find(|(p, _)| *p == path) {
                        Some((_, body)) => {
                            let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                            for c in body.chunks(if slow { 4096 } else { 1 << 20 }) {
                                if s.write_all(c).is_err() {
                                    return;
                                }
                                if slow {
                                    std::thread::sleep(Duration::from_millis(20));
                                }
                            }
                        }
                        None => {
                            let _ = write!(s, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        }
                    }
                });
            }
        });
        (url, hits)
    }

    fn leak(s: String) -> &'static str {
        Box::leak(s.into_boxed_str())
    }

    #[test]
    fn tabla_de_motores_y_modelo() {
        #[cfg(windows)]
        assert!(BUILD.url.contains("/lemonade-sdk/whisper.cpp-rocm/") && BUILD.url.ends_with("-windows-vulkan-x64.zip") && BUILD.exe == "whisper-cli.exe");
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        assert!(BUILD.url.contains("/lemonade-sdk/whisper.cpp-rocm/") && BUILD.url.ends_with("-darwin-metal-arm64.tar.gz") && BUILD.exe == "whisper-cli");
        for h in [BUILD.exe_sha256, BUILD.sha256, MODEL.sha256, VAD.sha256] {
            assert!(h.is_empty() || (h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit())), "{h}");
        }
        assert!(MODEL.url.starts_with("https://huggingface.co/ggerganov/whisper.cpp/resolve/") && MODEL.url.ends_with(MODEL.file));
        assert!(VAD.url.starts_with("https://huggingface.co/ggml-org/whisper-vad/resolve/") && VAD.url.ends_with(VAD.file));
        // Fijados a un commit, no a `main`.
        assert!(!MODEL.url.contains("/resolve/main/") && !VAD.url.contains("/resolve/main/"));
    }

    #[test]
    fn descarga_verifica_la_huella_y_borra_lo_que_no_coincide() {
        let body = b"modelo de prueba".repeat(1000);
        let (url, _) = serve(vec![("/m.bin", body.clone())], false);
        let dir = temp("huella");
        let dest = dir.join("m.bin");
        let seen = std::sync::Mutex::new(0u64);
        let never = AtomicBool::new(false);
        // Huella correcta: queda el archivo, sin `.part`.
        fetch(&format!("{url}/m.bin"), &dest, &sha(&body), &|n| *seen.lock().unwrap() = n, &never).unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), body);
        assert!(!dest.with_extension("part").exists());
        assert_eq!(*seen.lock().unwrap(), body.len() as u64, "el avance llega al total");
        // Huella distinta: error y nada en disco.
        let dest2 = dir.join("otro.bin");
        let e = fetch(&format!("{url}/m.bin"), &dest2, &"0".repeat(64), &|_| {}, &never).unwrap_err();
        assert!(e.contains("huella SHA-256 no coincide"), "{e}");
        assert!(!dest2.exists() && !dest2.with_extension("part").exists());
        // 404: error de curl, nada en disco.
        let e = fetch(&format!("{url}/no-existe"), &dest2, &sha(&body), &|_| {}, &never).unwrap_err();
        assert!(e.starts_with("la descarga falló"), "{e}");
        assert!(!dest2.with_extension("part").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn descarga_cancelable() {
        let body = vec![7u8; 4 << 20];
        let (url, _) = serve(vec![("/lento.bin", body.clone())], true);
        let dir = temp("cancelar");
        let dest = dir.join("lento.bin");
        let cancel = AtomicBool::new(false);
        let t = Instant::now();
        let e = fetch(&format!("{url}/lento.bin"), &dest, &sha(&body), &|n| {
            if n > 0 {
                cancel.store(true, Ordering::SeqCst);
            }
        }, &cancel)
        .unwrap_err();
        assert_eq!(e, CANCELADA);
        assert!(t.elapsed() < Duration::from_secs(15), "se detuvo a medio camino");
        assert!(!dest.exists() && !dest.with_extension("part").exists(), "no deja lo bajado a medias");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Un archivo como el del motor (con el ejecutable en una subcarpeta), hecho con el `tar` del sistema.
    fn fake_archive(dir: &Path, exe: &str, exe_body: &[u8]) -> (Vec<u8>, &'static str) {
        let src = dir.join("src").join("whisper-x");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::write(src.join(exe), exe_body).unwrap();
        std::fs::write(src.join("libwhisper.txt"), b"biblioteca").unwrap();
        #[cfg(windows)]
        let (name, tar, flags) = ("motor.zip", r"C:\Windows\System32\tar.exe", ["-a", "-cf"]);
        #[cfg(not(windows))]
        let (name, tar, flags) = ("motor.tar.gz", "/usr/bin/tar", ["-z", "-cf"]);
        let out = dir.join(name);
        let st = std::process::Command::new(tar).args(flags).arg(&out).arg("-C").arg(dir.join("src")).arg("whisper-x").status().unwrap();
        assert!(st.success());
        (std::fs::read(out).unwrap(), name)
    }

    #[test]
    fn descarga_completa_con_servidor_falso() {
        let dir = temp("completa");
        let exe_name = if cfg!(windows) { "whisper-cli.exe" } else { "whisper-cli" };
        let exe_body = b"ejecutable falso".to_vec();
        let (archive, name) = fake_archive(&dir, exe_name, &exe_body);
        let model_body = b"pesos".repeat(5000);
        let (url, hits) = serve(vec![(leak(format!("/{name}")), archive.clone()), ("/modelo.bin", model_body.clone()), ("/vad.bin", b"vad".repeat(300))], false);
        let b = WhisperBuild { name: "falso", dir: "falso/v1", exe: exe_name, exe_sha256: leak(sha(&exe_body)), url: leak(format!("{url}/{name}")), sha256: leak(sha(&archive)), bytes: archive.len() as u64 };
        let m = ModelFile { name: "Modelo falso", file: "modelo.bin", url: leak(format!("{url}/modelo.bin")), sha256: leak(sha(&model_body)), bytes: model_body.len() as u64 };
        let vad_body = b"vad".repeat(300);
        let v = ModelFile { name: "VAD falso", file: "vad.bin", url: leak(format!("{url}/vad.bin")), sha256: leak(sha(&vad_body)), bytes: vad_body.len() as u64 };
        let models = [&m, &v];
        let base = dir.join("dictado");
        let e0 = estado_en(&base, &b, &models);
        assert!(e0.disponible && !e0.listo && !e0.motor_listo && !e0.modelo_listo);
        assert_eq!(e0.falta_mb, (archive.len() as u64 + model_body.len() as u64 + 900).div_ceil(1 << 20));
        download_all(&base, &b, &models, &AtomicBool::new(false)).unwrap();
        assert_eq!(std::fs::read(model_path(&base, &v)).unwrap(), b"vad".repeat(300), "también el VAD");
        assert_eq!(std::fs::read(base.join("falso/v1").join(exe_name)).unwrap(), exe_body);
        assert!(base.join("falso/v1/libwhisper.txt").is_file(), "las bibliotecas van junto al ejecutable");
        let e1 = estado_en(&base, &b, &models);
        assert!(e1.listo && e1.falta_mb == 0, "{e1:?}");
        // Ya listo: no vuelve a bajar nada.
        let before = hits.load(Ordering::SeqCst);
        download_all(&base, &b, &models, &AtomicBool::new(false)).unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), before);
        // Sin la marca de huella del modelo (p. ej. se cortó al escribirla): vuelve a contar como faltante.
        std::fs::remove_file(model_mark(&base, &v)).unwrap();
        assert!(!estado_en(&base, &b, &models).modelo_listo);
        download_all(&base, &b, &models, &AtomicBool::new(false)).unwrap();
        assert!(estado_en(&base, &b, &models).listo);
        // Un ejecutable alterado deja de contar como listo.
        std::fs::write(base.join("falso/v1").join(exe_name), b"otro").unwrap();
        assert!(!estado_en(&base, &b, &models).motor_listo);
        // Un ejecutable distinto dentro del archivo: no se instala.
        let mal = WhisperBuild { exe_sha256: leak("0".repeat(64)), ..b };
        let base2 = dir.join("dictado2");
        let e = download_all(&base2, &mal, &models, &AtomicBool::new(false)).unwrap_err();
        assert!(e.contains("no es el esperado"), "{e}");
        assert!(!base2.join("falso/v1").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn remuestreo_a_16k() {
        let tone = |rate: u32, hz: f32, secs: f32| (0..(rate as f32 * secs) as usize).map(|i| (2.0 * std::f32::consts::PI * hz * i as f32 / rate as f32).sin() * 0.5).collect::<Vec<f32>>();
        let crossings = |s: &[f32]| s.windows(2).filter(|w| (w[0] < 0.0) != (w[1] < 0.0)).count();
        for rate in [48_000, 44_100, 8_000, 16_000] {
            let input = tone(rate, 440.0, 1.0);
            let out = to_16k(&input, rate);
            assert!((out.len() as i64 - 16_000).abs() <= 1, "{rate}: {} muestras", out.len());
            // Misma frecuencia (≈ 880 cruces por cero en 1 s) y casi la misma energía.
            let c = crossings(&out) as i64;
            assert!((c - 880).abs() <= 4, "{rate}: {c} cruces");
            assert!((rms(&out) - rms(&input)).abs() < 0.02, "{rate}: rms {} vs {}", rms(&out), rms(&input));
        }
        // Lo agudo que no cabe en 16 kHz se apaga (no se dobla en un tono falso audible).
        let hiss = to_16k(&tone(48_000, 15_000.0, 1.0), 48_000);
        assert!(rms(&hiss) < 0.05, "15 kHz a 16 kHz: rms {}", rms(&hiss));
        assert!(to_16k(&[], 48_000).is_empty());
    }

    #[test]
    fn pcm_y_wav() {
        let pcm: Vec<u8> = [0.5f32, -1.5, 0.0].iter().flat_map(|x| x.to_le_bytes()).collect();
        assert_eq!(f32le(&pcm), vec![0.5, -1.5, 0.0]);
        let w = wav16(&f32le(&pcm));
        assert_eq!(&w[0..4], b"RIFF");
        assert_eq!(&w[8..16], b"WAVEfmt ");
        assert_eq!(u32::from_le_bytes(w[24..28].try_into().unwrap()), 16_000);
        assert_eq!(u16::from_le_bytes(w[22..24].try_into().unwrap()), 1, "mono");
        assert_eq!(u32::from_le_bytes(w[40..44].try_into().unwrap()), 6);
        assert_eq!(w.len(), 50);
        assert_eq!(i16::from_le_bytes([w[44], w[45]]), 16384);
        assert_eq!(i16::from_le_bytes([w[46], w[47]]), -32767, "recorta lo que se pasa de 1");
    }

    #[test]
    fn texto_limpio() {
        assert_eq!(clean_text("\n Hola Pilas, revisa\n el archivo.\n"), "Hola Pilas, revisa el archivo.");
        assert_eq!(clean_text(" [BLANK_AUDIO]\n"), "");
        assert_eq!(clean_text("[Música] Hola [risas] ya"), "Hola ya");
    }

    #[test]
    fn gpu_o_cpu() {
        assert!(gpu_fits(Some(40_000), Some(10_000)));
        assert!(!gpu_fits(Some(40_000), Some(39_000)), "con la GPU llena, CPU");
        assert!(gpu_fits(None, None) && gpu_fits(Some(1), None));
        let a = args(Path::new("m.bin"), Some(Path::new("vad.bin")), Path::new("a.wav"), "es", false, 8);
        let a: Vec<String> = a.iter().map(|x| x.to_string_lossy().into_owned()).collect();
        assert_eq!(a, ["-m", "m.bin", "-f", "a.wav", "-l", "es", "-nt", "-np", "-sns", "-t", "8", "--vad", "-vm", "vad.bin", "-ng"]);
        let b = args(Path::new("m"), None, Path::new("a"), "es", true, 4);
        assert!(!b.iter().any(|x| x == "-ng" || x == "--vad"));
    }

    /// Un whisper-cli falso: anota sus argumentos y contesta como el real (`-nt -np`: solo el texto).
    fn fake_engine(base: &Path, b: &WhisperBuild, reply: &str, code: i32) {
        let dir = base.join(b.dir);
        std::fs::create_dir_all(&dir).unwrap();
        let log = base.join("args.txt");
        #[cfg(windows)]
        {
            // Windows corre `.cmd` con cmd.exe; el nombre real (`whisper-cli.exe`) no puede ser un script.
            let body = format!("@echo off\r\necho %* > \"{}\"\r\necho  {reply}\r\nexit /b {code}\r\n", log.display());
            std::fs::write(dir.join(b.exe), body).unwrap();
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.join(b.exe);
            std::fs::write(&p, format!("#!/bin/sh\necho \"$@\" > '{}'\necho ' {reply}'\necho 'whisper_init: cargando' >&2\nexit {code}\n", log.display())).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn fake_build() -> WhisperBuild {
        WhisperBuild { name: "falso", dir: "falso/v1", exe: if cfg!(windows) { "whisper-cli.cmd" } else { "whisper-cli" }, exe_sha256: "", url: "x", sha256: "", bytes: 0 }
    }

    #[test]
    fn transcribe_con_motor_falso() {
        let dir = temp("falso");
        let b = fake_build();
        let m = ModelFile { name: "m", file: "m.bin", url: "", sha256: "", bytes: 0 };
        let v = ModelFile { name: "v", file: "v.bin", url: "", sha256: "", bytes: 0 };
        std::fs::create_dir_all(dir.join("modelos")).unwrap();
        std::fs::write(model_path(&dir, &m), b"pesos").unwrap();
        // 1 s de voz simulada a 48 kHz.
        let pcm: Vec<f32> = (0..48_000).map(|i| (i as f32 * 0.05).sin() * 0.3).collect();
        // Sin motor: lo dice para que la UI ofrezca la descarga.
        assert_eq!(transcribe_pcm(&dir, &b, &m, Some(&v), &pcm, 48_000, "es", true).unwrap_err(), "falta-descarga");
        fake_engine(&dir, &b, "Hola Pilas, revisa el archivo.", 0);
        // Falta el VAD: también es «falta descargar».
        assert_eq!(transcribe_pcm(&dir, &b, &m, Some(&v), &pcm, 48_000, "es", true).unwrap_err(), "falta-descarga");
        std::fs::write(model_path(&dir, &v), b"vad").unwrap();
        let t = transcribe_pcm(&dir, &b, &m, Some(&v), &pcm, 48_000, "es", false).unwrap();
        assert_eq!(t.texto, "Hola Pilas, revisa el archivo.");
        assert!((t.audio_seg - 1.0).abs() < 0.01 && !t.gpu);
        let a = std::fs::read_to_string(dir.join("args.txt")).unwrap();
        assert!(a.contains("-l es") && a.contains("-nt") && a.contains("-ng") && a.contains("m.bin") && a.contains("--vad") && a.contains("v.bin"), "{a}");
        assert!(std::fs::read_dir(dir.join("_tmp")).unwrap().next().is_none(), "no deja el WAV ni la salida");
        // Muy corto o en silencio: no llama al motor (Whisper inventa frases sobre el silencio).
        assert!(transcribe_pcm(&dir, &b, &m, Some(&v), &pcm[..4000], 48_000, "es", true).unwrap_err().starts_with("Muy corto"));
        assert!(transcribe_pcm(&dir, &b, &m, Some(&v), &vec![0.0; 48_000], 48_000, "es", true).unwrap_err().starts_with("No se oyó nada"));
        // El motor falla: error legible.
        fake_engine(&dir, &b, "", 3);
        let e = transcribe_pcm(&dir, &b, &m, Some(&v), &pcm, 48_000, "es", true).unwrap_err();
        assert!(e.starts_with("el motor de dictado falló"), "{e}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Errores de palabra (sustituciones + faltantes + sobrantes): la distancia de edición.
    fn word_errors(r: &[String], h: &[String]) -> usize {
        let mut prev: Vec<usize> = (0..=h.len()).collect();
        for (i, rw) in r.iter().enumerate() {
            let mut cur = vec![i + 1; h.len() + 1];
            for (j, hw) in h.iter().enumerate() {
                cur[j + 1] = (prev[j + 1] + 1).min(cur[j] + 1).min(prev[j] + usize::from(rw != hw));
            }
            prev = cur;
        }
        prev[h.len()]
    }

    #[test]
    fn errores_de_palabra() {
        let w = |s: &str| s.split(' ').map(str::to_string).collect::<Vec<_>>();
        assert_eq!(word_errors(&w("hola pilas revisa"), &w("hola pilas revisa")), 0);
        assert_eq!(word_errors(&w("hola pilas revisa"), &w("hola pilas revisa gracias por ver el video")), 5, "lo inventado cuenta");
        assert_eq!(word_errors(&w("hola pilas revisa"), &w("hola revisa")), 1);
        assert_eq!(word_errors(&w("hola pilas revisa"), &w("ola pilas revisa")), 1);
    }

    /// Real, con el motor y el modelo de verdad (`<motores>/dictado`; con `PILAS_PRUEBA_DESCARGAR=1` los baja,
    /// ~576 MB en Mac y ~595 MB en Windows). El audio: `PILAS_DICTADO_WAV` (WAV 16 kHz mono, 16 bits) y su texto
    /// en `PILAS_DICTADO_TEXTO`; en Mac, si no vienen, se genera con `say` (voz Paulina).
    ///   cargo test --lib dictado::tests::real -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real() {
        let base = base_dir().unwrap();
        if std::env::var_os("PILAS_PRUEBA_DESCARGAR").is_some() {
            download_all(&base, &BUILD, &MODELS, &AtomicBool::new(false)).unwrap();
        }
        let e = estado_en(&base, &BUILD, &MODELS);
        assert!(e.listo, "falta bajar el motor o el modelo (PILAS_PRUEBA_DESCARGAR=1): {e:?}");
        // WAV de 16 kHz, mono, 16 bits (lo que da `afconvert … LEI16@16000`) → muestras.
        let read = |p: &Path| -> Vec<f32> { std::fs::read(p).unwrap()[44..].chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0).collect() };
        // Ruido de fondo de un micrófono en un cuarto callado (~-48 dBFS).
        let mut seed = 12345u32;
        let mut noise = |secs: f32| -> Vec<f32> {
            (0..(secs * RATE as f32) as usize)
                .map(|_| {
                    seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                    ((seed >> 16) as f32 / 32768.0 - 1.0) * 0.004
                })
                .collect()
        };
        let cases: Vec<(String, Vec<f32>, String)> = match (std::env::var_os("PILAS_DICTADO_WAV"), std::env::var("PILAS_DICTADO_TEXTO")) {
            (Some(w), Ok(t)) => vec![(PathBuf::from(&w).display().to_string(), read(Path::new(&w)), t)],
            _ => {
                let dir = temp("real");
                let texts = [
                    "Hola Pilas, revisa el archivo de configuración del proyecto y dime por qué la prueba de descarga falla en Windows desde ayer en la tarde, por favor.",
                    "Necesito que actualices la tabla de clientes con los pagos de noviembre. Primero revisa que las fechas estén en formato de día, mes y año, luego compara los montos con el estado de cuenta del banco y marca en rojo los que no coincidan. Si encuentras algún cliente duplicado, no lo borres: déjame una nota con su nombre y el número de póliza para revisarlo mañana por la mañana. Al final, mándame un resumen corto con el total cobrado y cuántos pagos quedaron pendientes.",
                ];
                let said: Vec<Vec<f32>> = texts
                    .iter()
                    .enumerate()
                    .map(|(i, t)| {
                        let aiff = dir.join(format!("{i}.aiff"));
                        let wav = dir.join(format!("{i}.wav"));
                        assert!(std::process::Command::new("say").args(["-v", "Paulina", "-o"]).arg(&aiff).arg(t).status().unwrap().success());
                        assert!(std::process::Command::new("afconvert").args(["-f", "WAVE", "-d", "LEI16@16000", "-c", "1"]).arg(&aiff).arg(&wav).status().unwrap().success());
                        read(&wav)
                    })
                    .collect();
                // Como dicta una persona: una pausa en medio y otra antes de pulsar «parar» (sin VAD, Whisper
                // rellenaba esas colas con «Gracias.» / «Gracias por ver el video.»).
                let pausas: Vec<f32> = [noise(1.5), said[0].clone(), noise(4.0), said[0].clone(), noise(5.0)].concat();
                vec![
                    ("10 s".into(), said[0].clone(), texts[0].into()),
                    ("30 s".into(), said[1].clone(), texts[1].into()),
                    ("30 s + 3 s de ruido al final".into(), [said[1].clone(), noise(3.0)].concat(), texts[1].into()),
                    ("dos frases con pausas".into(), pausas, format!("{} {}", texts[0], texts[0])),
                ]
            }
        };
        let words = |s: &str| s.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_string).collect::<Vec<_>>();
        for (name, pcm, expected) in cases {
            // Como lo manda la página: a 48 kHz.
            let pcm48: Vec<f32> = pcm.iter().flat_map(|x| [*x, *x, *x]).collect();
            for gpu in [true, false] {
                let t = transcribe_pcm(&base, &BUILD, &MODEL, Some(&VAD), &pcm48, 48_000, "es", gpu).unwrap();
                let (r, h) = (words(&expected), words(&t.texto));
                let errors = word_errors(&r, &h);
                println!("{name} · {:.1} s de audio en {:.2} s ({}) · {errors} errores en {} palabras\n  {}", t.audio_seg, t.tardo_seg, if gpu { "GPU" } else { "CPU" }, r.len(), t.texto);
                assert!(errors * 20 <= r.len(), "WER de más de 5 % (cuenta también lo que inventa, como «Gracias por ver el video»)");
            }
        }
    }

    #[test]
    fn un_wav_dice_cuanto_dura() {
        let dir = temp("wav-secs");
        let wav = dir.join("a.wav");
        std::fs::write(&wav, wav16(&vec![0.0f32; 16_000 * 3])).unwrap();
        assert_eq!(wav_seconds(&wav), Some(3.0));
        // Como escribe afconvert: un pedazo antes de `fmt ` (aquí un LIST) y `data` no al final.
        let data = 16_000usize * 2;
        let mut b = b"RIFF".to_vec();
        b.extend_from_slice(&((4 + (8 + 6) + (8 + 16) + (8 + data) + (8 + 2)) as u32).to_le_bytes());
        b.extend_from_slice(b"WAVE");
        b.extend_from_slice(b"LIST"); b.extend_from_slice(&6u32.to_le_bytes()); b.extend_from_slice(b"hola\0\0");
        b.extend_from_slice(b"fmt "); b.extend_from_slice(&16u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes()); b.extend_from_slice(&2u16.to_le_bytes());
        b.extend_from_slice(&48_000u32.to_le_bytes()); b.extend_from_slice(&(48_000u32 * 4).to_le_bytes());
        b.extend_from_slice(&4u16.to_le_bytes()); b.extend_from_slice(&16u16.to_le_bytes());
        b.extend_from_slice(b"data"); b.extend_from_slice(&(data as u32).to_le_bytes()); b.extend(std::iter::repeat(0u8).take(data));
        b.extend_from_slice(b"fact"); b.extend_from_slice(&2u32.to_le_bytes()); b.extend_from_slice(&[0, 0]);
        let raro = dir.join("raro.wav");
        std::fs::write(&raro, &b).unwrap();
        // 32,000 bytes de PCM estéreo a 48 kHz y 16 bits = 1/6 de segundo.
        assert!((wav_seconds(&raro).unwrap() - 32_000.0 / 192_000.0).abs() < 1e-4);
        std::fs::write(dir.join("x.txt"), "hola").unwrap();
        assert_eq!(wav_seconds(&dir.join("x.txt")), None);
        assert!(wav_seconds(&dir.join("no-existe.wav")).is_none());
    }

    #[test]
    fn transcribe_wav_sin_motor_dice_falta_descarga() {
        let dir = temp("wav-sin-motor");
        let wav = dir.join("a.wav");
        std::fs::write(&wav, wav16(&vec![0.1f32; 16_000])).unwrap();
        assert_eq!(transcribe_wav(&dir, &wav, "es").unwrap_err(), "falta-descarga");
        // Antes de mirar el motor: un audio que no alcanza o un archivo que no es WAV.
        std::fs::write(&wav, wav16(&vec![0.1f32; 1_600])).unwrap();
        assert!(transcribe_wav(&dir, &wav, "es").unwrap_err().starts_with("Muy corto"));
        std::fs::write(&wav, "hola").unwrap();
        assert_eq!(transcribe_wav(&dir, &wav, "es").unwrap_err(), "no es un archivo de audio WAV");
    }
}
