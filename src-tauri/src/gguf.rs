//! Cabecera de un GGUF: lo que Pilas necesita saber de un modelo sin cargar sus pesos.
//!
//! Formato (ggml/docs/gguf.md): `GGUF`, versión, nº de tensores, nº de claves y luego cada clave con su
//! tipo. Los arreglos grandes (vocabulario, fusiones) se saltan sin guardarlos en memoria.

use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::Mutex,
};

/// Lo que se lee de la cabecera.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct GgufInfo {
    pub architecture: Option<String>,
    pub context_length: Option<u64>,
    pub chat_template: Option<String>,
    /// `general.type`: `model`, `adapter` (LoRA), `mmproj`…
    pub general_type: Option<String>,
    pub name: Option<String>,
    /// `general.size_label` («35B-A3B»).
    pub size_label: Option<String>,
    /// `general.file_type` (cuantización, enum de llama.cpp).
    pub file_type: Option<u32>,
    /// Capas MTP que trae el propio modelo (`<arq>.nextn_predict_layers`): habilita `--spec-type draft-mtp`.
    pub mtp_layers: Option<u32>,
    /// `general.base_model.0.name` en adaptadores y borradores: para qué modelo son.
    pub base_model: Option<String>,
    /// Muestreo recomendado que trae el archivo (`general.sampling.*`, lo ponen unsloth y otros).
    pub sampling_temp: Option<f32>,
    pub sampling_top_p: Option<f32>,
    pub sampling_top_k: Option<u32>,
    pub sampling_min_p: Option<f32>,
    /// `general.base_model.0.repo_url`: el modelo del que sale (su `generation_config.json`).
    pub base_repo: Option<String>,
}

pub fn read_gguf(path: &Path) -> Result<GgufInfo, String> {
    let f = File::open(path).map_err(|e| format!("no pude abrir {}: {e}", path.display()))?;
    let mut r = BufReader::with_capacity(1 << 16, f);
    header(&mut r).map_err(|e| format!("{}: {e}", path.display()))
}

pub fn header<R: Read + Seek>(r: &mut R) -> Result<GgufInfo, String> {
    let mut magic = [0u8; 4];
    r.read_exact(&mut magic).map_err(|e| e.to_string())?;
    if &magic != b"GGUF" {
        return Err("no es un GGUF".into());
    }
    let version = rd_u32(r)?;
    if version < 2 {
        return Err(format!("GGUF versión {version} no soportada"));
    }
    let _tensors = rd_u64(r)?;
    let kv = rd_u64(r)?;
    let mut info = GgufInfo::default();
    for _ in 0..kv.min(100_000) {
        let key = rd_str(r)?;
        let ty = rd_u32(r)?;
        let arch_key = |suffix: &str| info.architecture.as_ref().is_some_and(|a| key.len() == a.len() + suffix.len() && key.starts_with(a.as_str()) && key.ends_with(suffix));
        let is_ctx = arch_key(".context_length");
        let is_mtp = arch_key(".nextn_predict_layers");
        match (key.as_str(), ty) {
            ("general.architecture", 8) => info.architecture = Some(rd_str(r)?),
            ("tokenizer.chat_template", 8) => info.chat_template = Some(rd_str(r)?),
            ("general.type", 8) => info.general_type = Some(rd_str(r)?),
            ("general.name", 8) => info.name = Some(rd_str(r)?),
            ("general.size_label", 8) => info.size_label = Some(rd_str(r)?),
            ("general.base_model.0.name", 8) => info.base_model = Some(rd_str(r)?),
            ("general.base_model.0.repo_url", 8) => info.base_repo = Some(rd_str(r)?),
            ("general.file_type", 4 | 5) => info.file_type = Some(rd_u32(r)?),
            ("general.sampling.temp", 6) => info.sampling_temp = Some(f32::from_bits(rd_u32(r)?)),
            ("general.sampling.top_p", 6) => info.sampling_top_p = Some(f32::from_bits(rd_u32(r)?)),
            ("general.sampling.top_k", 4 | 5) => info.sampling_top_k = Some(rd_u32(r)?),
            ("general.sampling.min_p", 6) => info.sampling_min_p = Some(f32::from_bits(rd_u32(r)?)),
            (_, 4 | 5) if is_ctx => info.context_length = Some(rd_u32(r)? as u64),
            (_, 10 | 11) if is_ctx => info.context_length = Some(rd_u64(r)?),
            (_, 4 | 5) if is_mtp => info.mtp_layers = Some(rd_u32(r)?),
            _ => skip_value(r, ty)?,
        }
    }
    Ok(info)
}

/// La tabla de consulta por token (la de Qwen4 pesa 11 GB): si pasa de 4 GiB, llama.cpp la deja en el disco y
/// lee solo los renglones que usa (`--lazy-mode auto`, lo normal). El archivo está mapeado entero, pero esa parte
/// no ocupa memoria.
const LAZY_TENSOR: &str = "per_layer_token_embd.weight";
const LAZY_MIN: u64 = 4 << 30;

/// Cuántos bytes de este GGUF se quedan en el disco al correrlo. Se lee una vez por archivo.
pub fn on_disk_bytes(path: &Path) -> u64 {
    static SEEN: Mutex<BTreeMap<(PathBuf, u64), u64>> = Mutex::new(BTreeMap::new());
    let len = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if len <= LAZY_MIN {
        return 0;
    }
    let key = (path.to_path_buf(), len);
    if let Some(n) = SEEN.lock().unwrap_or_else(|p| p.into_inner()).get(&key) {
        return *n;
    }
    let n = File::open(path).ok().and_then(|f| lazy_bytes(&mut BufReader::with_capacity(1 << 16, f), len).ok()).unwrap_or(0);
    SEEN.lock().unwrap_or_else(|p| p.into_inner()).insert(key, n);
    n
}

/// Lo que ocupa en memoria un archivo de modelo, sin la tabla que se queda en el disco. Medido también en Windows:
/// Qwen4 (20.5 GB, su tabla de 11.5 y el lector de imágenes de 1.8) ocupa 22.5 GB de la GPU con 32K de contexto.
pub fn in_memory_bytes(path: &Path) -> u64 {
    let len = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    len.saturating_sub(on_disk_bytes(path))
}

/// Tras las claves viene la lista de tensores: nombre, dimensiones, tipo y dónde empieza. Lo que mide uno es la
/// distancia hasta el siguiente (o hasta el final del archivo).
fn lazy_bytes<R: Read + Seek>(r: &mut R, len: u64) -> Result<u64, String> {
    r.seek(SeekFrom::Start(8)).map_err(|e| e.to_string())?;
    let tensors = rd_u64(r)?;
    r.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    header(r)?;
    let (mut starts, mut lazy) = (vec![], None);
    for _ in 0..tensors.min(100_000) {
        let name = rd_str(r)?;
        let dims = rd_u32(r)? as u64;
        skip(r, dims * 8 + 4)?;
        let at = rd_u64(r)?;
        if name == LAZY_TENSOR {
            lazy = Some(at);
        }
        starts.push(at);
    }
    let Some(at) = lazy else { return Ok(0) };
    let data = r.stream_position().map_err(|e| e.to_string())?.next_multiple_of(32);
    let end = starts.into_iter().filter(|s| *s > at).min().unwrap_or(len.saturating_sub(data));
    let size = end.saturating_sub(at);
    Ok(if size > LAZY_MIN { size } else { 0 })
}

/// Nombre de la cuantización según `general.file_type` (llama.cpp `llama_ftype`).
pub fn file_type_name(t: u32) -> Option<&'static str> {
    Some(match t {
        0 => "F32",
        1 => "F16",
        2 => "Q4_0",
        3 => "Q4_1",
        7 => "Q8_0",
        8 => "Q5_0",
        9 => "Q5_1",
        10 => "Q2_K",
        11 => "Q3_K_S",
        12 => "Q3_K_M",
        13 => "Q3_K_L",
        14 => "Q4_K_S",
        15 => "Q4_K_M",
        16 => "Q5_K_S",
        17 => "Q5_K_M",
        18 => "Q6_K",
        19 => "IQ2_XXS",
        20 => "IQ2_XS",
        21 => "Q2_K_S",
        22 => "IQ3_XS",
        23 => "IQ3_XXS",
        24 => "IQ1_S",
        25 => "IQ4_NL",
        26 => "IQ3_S",
        27 => "IQ3_M",
        28 => "IQ2_S",
        29 => "IQ2_M",
        30 => "IQ4_XS",
        31 => "IQ1_M",
        32 => "BF16",
        36 => "TQ1_0",
        37 => "TQ2_0",
        38 => "MXFP4",
        _ => return None,
    })
}

/// La cuantización tal como la escribe quien publicó el archivo (`UD-IQ4_XS`, `i1-Q4_K_M`), si el
/// nombre la trae; si no, la de la cabecera.
pub fn quant_label(file_name: &str, info: Option<&GgufInfo>) -> Option<String> {
    let stem = file_name.trim_end_matches(".gguf");
    let stem = strip_shard(stem);
    let upper = stem.to_ascii_uppercase();
    let tokens: Vec<&str> = upper.split(['-', '.', '_']).collect();
    // Busca desde el final el primer token que parezca una cuantización y junta su cola (`Q4_K_M`).
    let starts = |t: &str| {
        let t = t.trim_start_matches('I');
        (t.starts_with('Q') && t[1..].chars().next().is_some_and(|c| c.is_ascii_digit())) || matches!(t, "F16" | "BF16" | "F32" | "MXFP4")
    };
    if let Some(i) = tokens.iter().rposition(|t| starts(t)) {
        // Lo que sigue a ese token mientras sea parte de la cuantización (Q4 K M → Q4_K_M; no `-mtp`).
        let tail = tokens[i + 1..].iter().take_while(|t| matches!(**t, "K" | "S" | "M" | "L" | "XS" | "XXS" | "XL" | "NL") || (t.len() == 1 && t.chars().all(|c| c.is_ascii_digit()))).count();
        let mut q = tokens[i..=i + tail].join("_");
        if i > 0 && tokens[i - 1] == "UD" {
            q = format!("UD-{q}");
        } else if i > 0 && tokens[i - 1] == "I1" {
            q = format!("i1-{q}");
        }
        return Some(q);
    }
    info.and_then(|i| i.file_type).and_then(file_type_name).map(String::from)
}

/// `nombre-00001-of-00002` → `nombre`.
pub fn strip_shard(stem: &str) -> &str {
    shard_of(stem).map(|(base, _, _)| base).unwrap_or(stem)
}

/// `nombre-00001-of-00002` → (`nombre`, 1, 2).
pub fn shard_of(stem: &str) -> Option<(&str, u32, u32)> {
    let stem = stem.trim_end_matches(".gguf");
    let (head, total) = stem.rsplit_once("-of-")?;
    let (base, part) = head.rsplit_once('-')?;
    if part.len() != 5 || total.len() != 5 {
        return None;
    }
    Some((base, part.parse().ok()?, total.parse().ok()?))
}

/// Todas las partes de un GGUF partido, a partir de la primera (o solo él).
pub fn shards(first: &Path) -> Vec<std::path::PathBuf> {
    let name = first.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let Some((base, 1, total)) = shard_of(name) else { return vec![first.to_path_buf()] };
    let dir = first.parent().unwrap_or(Path::new("."));
    (1..=total).map(|n| dir.join(format!("{base}-{n:05}-of-{total:05}.gguf"))).collect()
}

fn rd_u32<R: Read>(r: &mut R) -> Result<u32, String> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u32::from_le_bytes(b))
}

fn rd_u64<R: Read>(r: &mut R) -> Result<u64, String> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u64::from_le_bytes(b))
}

fn rd_str<R: Read>(r: &mut R) -> Result<String, String> {
    let n = rd_u64(r)?;
    if n > 64 << 20 {
        return Err("cadena demasiado larga en la cabecera".into());
    }
    let mut b = vec![0u8; n as usize];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&b).into_owned())
}

fn scalar_size(ty: u32) -> Option<u64> {
    match ty {
        0 | 1 | 7 => Some(1),
        2 | 3 => Some(2),
        4..=6 => Some(4),
        10..=12 => Some(8),
        _ => None,
    }
}

/// Saltar sin perder el búfer: los saltos cortos (cada cadena del vocabulario) se leen y tiran; solo
/// los largos usan `seek` (que en `BufReader` vacía el búfer y cuesta una llamada al sistema).
fn skip<R: Read + Seek>(r: &mut R, n: u64) -> Result<(), String> {
    if n <= 1 << 16 {
        let copied = io::copy(&mut r.by_ref().take(n), &mut io::sink()).map_err(|e| e.to_string())?;
        if copied != n {
            return Err("la cabecera se corta".into());
        }
        Ok(())
    } else {
        r.seek(SeekFrom::Current(n as i64)).map(|_| ()).map_err(|e| e.to_string())
    }
}

fn skip_value<R: Read + Seek>(r: &mut R, ty: u32) -> Result<(), String> {
    if let Some(n) = scalar_size(ty) {
        return skip(r, n);
    }
    match ty {
        8 => {
            let n = rd_u64(r)?;
            skip(r, n)
        }
        9 => {
            let elem = rd_u32(r)?;
            let n = rd_u64(r)?;
            if let Some(size) = scalar_size(elem) {
                return skip(r, size * n);
            }
            for _ in 0..n {
                skip_value(r, elem)?;
            }
            Ok(())
        }
        t => Err(format!("tipo {t} desconocido en la cabecera")),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Cursor;

    pub fn kv_str(out: &mut Vec<u8>, k: &str, v: &str) {
        out.extend((k.len() as u64).to_le_bytes());
        out.extend(k.as_bytes());
        out.extend(8u32.to_le_bytes());
        out.extend((v.len() as u64).to_le_bytes());
        out.extend(v.as_bytes());
    }

    fn kv_u32(out: &mut Vec<u8>, k: &str, v: u32) {
        out.extend((k.len() as u64).to_le_bytes());
        out.extend(k.as_bytes());
        out.extend(4u32.to_le_bytes());
        out.extend(v.to_le_bytes());
    }

    /// Una cabecera como la de llama.cpp: arquitectura, tipo, un arreglo de cadenas (el vocabulario),
    /// un arreglo de números, el contexto, capas MTP, la cuantización y la plantilla al final.
    pub fn fake_gguf(template: &str) -> Vec<u8> {
        fake_arch("qwen4exp", template)
    }

    /// La misma, de otra arquitectura.
    pub fn fake_arch(arch: &str, template: &str) -> Vec<u8> {
        let mut b = b"GGUF".to_vec();
        b.extend(3u32.to_le_bytes());
        b.extend(0u64.to_le_bytes());
        b.extend(8u64.to_le_bytes());
        kv_str(&mut b, "general.architecture", arch);
        kv_str(&mut b, "general.type", "model");
        let k = "tokenizer.ggml.tokens";
        b.extend((k.len() as u64).to_le_bytes());
        b.extend(k.as_bytes());
        b.extend(9u32.to_le_bytes());
        b.extend(8u32.to_le_bytes());
        b.extend(3u64.to_le_bytes());
        for t in ["a", "bb", "<think>"] {
            b.extend((t.len() as u64).to_le_bytes());
            b.extend(t.as_bytes());
        }
        let k = "tokenizer.ggml.scores";
        b.extend((k.len() as u64).to_le_bytes());
        b.extend(k.as_bytes());
        b.extend(9u32.to_le_bytes());
        b.extend(6u32.to_le_bytes());
        b.extend(2u64.to_le_bytes());
        b.extend([0u8; 8]);
        kv_u32(&mut b, &format!("{arch}.context_length"), 262_144);
        kv_u32(&mut b, &format!("{arch}.nextn_predict_layers"), 1);
        kv_u32(&mut b, "general.file_type", 30);
        kv_str(&mut b, "tokenizer.chat_template", template);
        b
    }

    /// PILAS_GGUF=<archivo>: cuánto de un GGUF de verdad ocupa memoria y cuánto se queda en el disco.
    #[test]
    #[ignore = "necesita un GGUF de verdad"]
    fn memoria_de_un_archivo_real() {
        let p = PathBuf::from(std::env::var("PILAS_GGUF").expect("PILAS_GGUF"));
        eprintln!("{}: {} bytes en memoria, {} en el disco", p.display(), in_memory_bytes(&p), on_disk_bytes(&p));
    }

    #[test]
    fn la_tabla_que_se_queda_en_el_disco() {
        let with = |tensors: &[(&str, u64)]| {
            let mut b = fake_gguf("{{ messages }}");
            b[8..16].copy_from_slice(&(tensors.len() as u64).to_le_bytes());
            for (name, at) in tensors {
                b.extend((name.len() as u64).to_le_bytes());
                b.extend(name.as_bytes());
                b.extend(2u32.to_le_bytes());
                b.extend([1u8; 16]);
                b.extend(20u32.to_le_bytes());
                b.extend(at.to_le_bytes());
            }
            b
        };
        let gib = 1u64 << 30;
        let read = |b: Vec<u8>, data: u64| {
            let len = (b.len() as u64).next_multiple_of(32) + data;
            lazy_bytes(&mut Cursor::new(b), len).unwrap()
        };
        assert_eq!(read(with(&[("a.weight", 0), (LAZY_TENSOR, 2 * gib), ("b.weight", 13 * gib)]), 14 * gib), 11 * gib, "hasta el siguiente");
        assert_eq!(read(with(&[(LAZY_TENSOR, 0)]), 11 * gib), 11 * gib, "sola en su parte: hasta el final");
        assert_eq!(read(with(&[(LAZY_TENSOR, 0), ("b.weight", 3 * gib)]), 9 * gib), 0, "chica: se carga en memoria");
        assert_eq!(read(with(&[("a.weight", 0)]), 11 * gib), 0);
    }

    #[test]
    fn cabecera() {
        let info = header(&mut Cursor::new(fake_gguf("{{ enable_thinking }}"))).unwrap();
        assert_eq!(info.architecture.as_deref(), Some("qwen4exp"));
        assert_eq!(info.general_type.as_deref(), Some("model"));
        assert_eq!(info.context_length, Some(262_144));
        assert_eq!(info.mtp_layers, Some(1));
        assert_eq!(info.file_type.and_then(file_type_name), Some("IQ4_XS"));
        assert_eq!(info.chat_template.as_deref(), Some("{{ enable_thinking }}"));
        assert!(header(&mut Cursor::new(b"NOPE....".to_vec())).is_err());
    }

    #[test]
    fn cuantizacion_del_nombre() {
        assert_eq!(quant_label("Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf", None).as_deref(), Some("UD-IQ4_XS"));
        assert_eq!(quant_label("Inkling-2-Mini-3D-Coder.i1-Q4_K_M.gguf", None).as_deref(), Some("i1-Q4_K_M"));
        assert_eq!(quant_label("LFM3-1.7B-q4_k_m.gguf", None).as_deref(), Some("Q4_K_M"));
        assert_eq!(quant_label("GLM-4.7-Flash-Q6_K.gguf", None).as_deref(), Some("Q6_K"));
        assert_eq!(quant_label("mmproj-F16.gguf", None).as_deref(), Some("F16"));
        assert_eq!(quant_label("Ternary-Bonsai-2.5-27B-Q2_0-mtp.gguf", None).as_deref(), Some("Q2_0"));
        assert_eq!(quant_label("Qwen3.8-27B-UD-Q4_K_XL.gguf", None).as_deref(), Some("UD-Q4_K_XL"));
        let info = GgufInfo { file_type: Some(7), ..Default::default() };
        assert_eq!(quant_label("modelo.gguf", Some(&info)).as_deref(), Some("Q8_0"), "sin pista en el nombre, la cabecera");
    }

    #[test]
    fn partes() {
        assert_eq!(shard_of("Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf"), Some(("Qwen4-35B-A3B-UD-IQ4_XS", 1, 2)));
        assert_eq!(shard_of("modelo.gguf"), None);
        let all = shards(Path::new("C:/m/x-00001-of-00003.gguf"));
        assert_eq!(all.len(), 3);
        assert!(all[2].ends_with("x-00003-of-00003.gguf"));
        assert_eq!(shards(Path::new("C:/m/y.gguf")).len(), 1);
    }
}
