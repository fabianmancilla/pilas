//! «En tu disco, sin dar de alta» (Equipo › Modelos): los GGUF que hay en las carpetas de modelos y que
//! todavía no corren en Pilas, y quién los publicó (Hugging Face: organización o cuenta personal).
//!
//! Las piezas de otros modelos no se listan: adaptadores (`general.type = adapter`), lectores de
//! imágenes (`mmproj`, arquitectura `clip`), borradores (DFlash, `general.type` con modelo base) y las
//! partes 2..N de un GGUF partido.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::gguf::{read_gguf, shard_of, shards};
use crate::local::{origin_of, Registry};

/// Un GGUF encontrado.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    pub ruta: String,
    pub nombre: String,
    pub publicador: Option<String>,
    pub repo: Option<String>,
    pub cuantizacion: Option<String>,
    /// Suma de todas sus partes.
    pub bytes: u64,
    pub arquitectura: Option<String>,
    /// Contexto con el que se entrenó.
    pub contexto: Option<u64>,
    /// Lector de imágenes que está junto a él.
    pub proyector: Option<String>,
    /// Trae capas MTP (se puede acelerar sin borrador).
    pub mtp: bool,
    /// Por qué no se puede leer (cabecera rota…).
    pub problema: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub ruta: String,
    pub existe: bool,
}

/// Dónde se buscan modelos.
pub fn folders() -> Vec<PathBuf> {
    let Some(home) = dirs::home_dir() else { return vec![] };
    vec![home.join(".lmstudio").join("models"), home.join(".cache").join("huggingface").join("hub"), home.join(".pilas").join("modelos")]
}

fn norm(p: &Path) -> String {
    p.to_string_lossy().replace('/', "\\").to_lowercase()
}

fn walk(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    if depth > 6 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_lowercase();
        if p.is_dir() {
            if !name.starts_with('.') && name != "blobs" {
                walk(&p, depth + 1, out);
            }
        } else if name.ends_with(".gguf") {
            out.push(p);
        }
    }
}

/// Los GGUF de esas carpetas que todavía no son de un modelo dado de alta.
pub fn scan(dirs: &[PathBuf], registry: &Registry) -> Vec<Found> {
    let mut taken: Vec<String> = vec![];
    for m in &registry.modelos {
        taken.extend(shards(Path::new(&m.archivo)).iter().map(|p| norm(p)));
        taken.extend([&m.proyector, &m.adaptador, &m.borrador].into_iter().flatten().map(|p| norm(Path::new(p))));
    }
    let mut files = vec![];
    for d in dirs {
        walk(d, 0, &mut files);
    }
    files.sort();
    let mut out = vec![];
    for f in files {
        let name = f.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
        if name.to_lowercase().contains("mmproj") || taken.contains(&norm(&f)) {
            continue;
        }
        if let Some((_, part, _)) = shard_of(&name) {
            if part != 1 {
                continue;
            }
        }
        let info = read_gguf(&f);
        if let Ok(i) = &info {
            let piece = matches!(i.general_type.as_deref(), Some("adapter" | "mmproj" | "imatrix")) || matches!(i.architecture.as_deref(), Some("clip" | "dflash" | "eagle3"));
            if piece {
                continue;
            }
        }
        let origin = origin_of(&f);
        let dir = f.parent().unwrap_or(Path::new("."));
        let proyector = std::fs::read_dir(dir)
            .ok()
            .map(|rd| {
                let mut v: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.to_lowercase().contains("mmproj") && n.to_lowercase().ends_with(".gguf"))).collect();
                // El más chico que no pierda: F16/BF16 antes que F32.
                v.sort_by_key(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(u64::MAX));
                v
            })
            .and_then(|v| v.into_iter().next())
            .map(|p| p.to_string_lossy().into_owned());
        let bytes = shards(&f).iter().map(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)).sum();
        let (info, problema) = match info {
            Ok(i) => (Some(i), None),
            Err(e) => (None, Some(e)),
        };
        let nombre = model_name(&f, info.as_ref());
        out.push(Found {
            ruta: f.to_string_lossy().into_owned(),
            nombre,
            publicador: origin.as_ref().map(|o| o.0.clone()),
            repo: origin.map(|o| o.1),
            cuantizacion: crate::gguf::quant_label(&name, info.as_ref()),
            bytes,
            arquitectura: info.as_ref().and_then(|i| i.architecture.clone()),
            contexto: info.as_ref().and_then(|i| i.context_length),
            proyector,
            mtp: info.as_ref().and_then(|i| i.mtp_layers).is_some_and(|n| n > 0),
            problema,
        });
    }
    out
}

/// Nombre para mostrar: el del repositorio (`TwIL-8B-ARA-Abliterated-i1-GGUF` → «TwIL 8B ARA
/// Abliterated»), que es lo que el usuario reconoce; el de la cabecera a veces es basura de la
/// herramienta que lo convirtió.
pub fn model_name(path: &Path, info: Option<&crate::gguf::GgufInfo>) -> String {
    if let Some((_, repo)) = origin_of(path) {
        let mut r = repo.as_str();
        for suffix in ["-GGUF", "-gguf", "_GGUF", "-i1", "-imatrix"] {
            r = r.trim_end_matches(suffix);
        }
        let r = r.trim_end_matches("-GGUF").trim_end_matches("-i1");
        if !r.is_empty() {
            return r.replace(['-', '_'], " ");
        }
    }
    info.and_then(|i| i.name.clone()).filter(|n| !n.starts_with('.')).unwrap_or_else(|| {
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("modelo");
        crate::gguf::strip_shard(stem).to_string()
    })
}

// ───────────────────────────── Quién publica ─────────────────────────────

/// Lo que dice Hugging Face de quien publicó un archivo.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Publisher {
    /// `organizacion` o `cuenta` (personal).
    pub tipo: String,
    #[serde(default)]
    pub modelos: Option<u64>,
    /// Desde cuándo existe la cuenta (AAAA-MM), del id de Hugging Face.
    #[serde(default)]
    pub desde: Option<String>,
}

static PUB_LOCK: Mutex<()> = Mutex::new(());

fn pub_path(registry_dir: &Path) -> PathBuf {
    registry_dir.join("publicadores.json")
}

pub fn publishers(registry_dir: &Path) -> BTreeMap<String, Publisher> {
    std::fs::read_to_string(pub_path(registry_dir)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

/// Pregunta en segundo plano por los que no se conocen (una vez; se guardan en `publicadores.json`).
pub fn learn_publishers(registry_dir: PathBuf, names: Vec<String>) {
    let known = publishers(&registry_dir);
    let missing: Vec<String> = names.into_iter().filter(|n| !known.contains_key(n) && valid_name(n)).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
    if missing.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        for n in missing {
            let Some(p) = ask_hf(&n) else { continue };
            let _one = PUB_LOCK.lock().unwrap_or_else(|p| p.into_inner());
            let mut all = publishers(&registry_dir);
            all.insert(n, p);
            if let Ok(t) = serde_json::to_string_pretty(&all) {
                let _ = crate::pi::write_atomic(&pub_path(&registry_dir), &t);
            }
        }
    });
}

fn valid_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 96 && n.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// `curl` de Windows (viene con el sistema): sin dependencias HTTPS nuevas en Pilas.
pub(crate) fn curl_json(url: &str) -> Option<(u16, Value)> {
    let mut cmd = std::process::Command::new("curl.exe");
    cmd.args(["-s", "--max-time", "10", "-w", "\n%{http_code}", url]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).stdin(std::process::Stdio::null());
    let child = cmd.spawn().ok()?;
    crate::jobs::tie_std(&child);
    let out = child.wait_with_output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let (body, code) = text.rsplit_once('\n')?;
    Some((code.trim().parse().ok()?, serde_json::from_str(body).unwrap_or(Value::Null)))
}

pub(crate) fn ask_hf(name: &str) -> Option<Publisher> {
    if let Some((200, v)) = curl_json(&format!("https://huggingface.co/api/organizations/{name}/overview")) {
        return Some(Publisher { tipo: "organizacion".into(), modelos: v.get("numModels").and_then(Value::as_u64), desde: None });
    }
    let (code, v) = curl_json(&format!("https://huggingface.co/api/users/{name}/overview"))?;
    if code != 200 {
        return None;
    }
    // Los ids de Hugging Face son ObjectId de MongoDB: los primeros 8 hex son los segundos de creación.
    let desde = v.get("_id").and_then(Value::as_str).and_then(|id| i64::from_str_radix(id.get(..8)?, 16).ok()).and_then(|secs| chrono::DateTime::from_timestamp(secs, 0)).map(|d| d.format("%Y-%m").to_string());
    Some(Publisher { tipo: "cuenta".into(), modelos: v.get("numModels").and_then(Value::as_u64), desde })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn piezas_y_partes_no_se_listan() {
        let dir = std::env::temp_dir().join(format!("pilas-disco-{}", std::process::id()));
        let repo = dir.join(".lmstudio").join("models").join("org").join("Modelo-GGUF");
        std::fs::create_dir_all(&repo).unwrap();
        let model = crate::gguf::tests::fake_gguf("{{ enable_thinking }}");
        std::fs::write(repo.join("Modelo-Q4_K_M-00001-of-00002.gguf"), &model).unwrap();
        std::fs::write(repo.join("Modelo-Q4_K_M-00002-of-00002.gguf"), b"resto").unwrap();
        std::fs::write(repo.join("mmproj-F16.gguf"), b"GGUF").unwrap();
        let mut adapter = b"GGUF".to_vec();
        adapter.extend(3u32.to_le_bytes());
        adapter.extend(0u64.to_le_bytes());
        adapter.extend(1u64.to_le_bytes());
        crate::gguf::tests::kv_str(&mut adapter, "general.type", "adapter");
        std::fs::write(repo.join("lora.gguf"), &adapter).unwrap();
        std::fs::write(repo.join("Otro-Q8_0.gguf"), &model).unwrap();
        let reg: Registry = serde_json::from_value(serde_json::json!({ "modelos": [{ "id": "otro", "nombre": "Otro", "archivo": repo.join("Otro-Q8_0.gguf").to_string_lossy().replace('\\', "/"), "contexto": 4096 }] })).unwrap();
        let found = scan(&[dir.join(".lmstudio").join("models")], &reg);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(found.len(), 1, "{found:?}");
        let f = &found[0];
        assert_eq!(f.publicador.as_deref(), Some("org"));
        assert_eq!(f.nombre, "Modelo");
        assert_eq!(f.cuantizacion.as_deref(), Some("Q4_K_M"));
        assert_eq!(f.bytes, model.len() as u64 + 5, "suma sus dos partes");
        assert!(f.proyector.as_deref().is_some_and(|p| p.ends_with("mmproj-F16.gguf")));
        assert!(f.mtp);
        assert_eq!(f.contexto, Some(262_144));
    }
}
