//! Adjuntos: lo que pegas (capturas), sueltas o adjuntas en la caja de una tarea.
//!
//! - Todo se guarda con la tarea, fuera de tu proyecto: `<carpeta de Pilas>/adjuntos/<tarea>/<nombre>`
//!   (junto a `cambios/`; con `PILAS_HOME`, dentro de esa carpeta). El agente lo lee de ahí: leer no
//!   pide permiso en ningún modo (engine/lib/policy.ts › READ_ONLY) y escribir ahí sigue siendo
//!   «escribir fuera del proyecto».
//! - El mensaje lleva al final un bloque con las rutas (`HEAD` + una línea `- <ruta>` por archivo). La
//!   ventana lo reconoce y lo pinta como chips (src/work/attachments.ts › splitAttachments).
//! - Las imágenes, además, van DENTRO del mensaje (`images` del RPC de Pi) si el modelo de la ejecución
//!   ve imágenes (`get_state` › `model.input`); si no, solo como archivo y el bloque lo dice.

use std::path::{Path, PathBuf};

use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

/// Tope por archivo (lo que cabe razonablemente en el IPC de la ventana como base64).
pub const MAX_FILE: usize = 25 * 1024 * 1024;
/// Tope de todo lo de un mensaje.
pub const MAX_TOTAL: usize = 60 * 1024 * 1024;
pub const MAX_COUNT: usize = 10;
/// Imágenes más grandes no van dentro del mensaje (Anthropic rechaza más de 5 MB en base64): quedan
/// como archivo y el agente las lee con su herramienta (Pi y Claude Code las reducen al leerlas).
pub const MAX_INLINE_IMAGE: u64 = 3_750_000;
/// Largo máximo del nombre (en caracteres; Windows admite 255 por componente).
const MAX_NAME: usize = 80;

/// Primera línea del bloque de adjuntos (la misma en src/work/attachments.ts).
pub const HEAD: &str = "[Adjuntos: Pilas los guardó en estas rutas; ábrelos desde ahí]";
pub const NOTE_SEEN: &str = "(Las imágenes también van en este mensaje.)";
pub const NOTE_BLIND: &str = "(Este modelo no ve imágenes: van solo como archivo.)";

/// Lo que manda la ventana por cada archivo.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub name: String,
    /// Contenido en base64.
    pub data: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Saved {
    pub path: PathBuf,
    /// `image/png`… si es una imagen que un modelo puede ver (por su contenido, no por el nombre).
    pub mime: Option<&'static str>,
    pub bytes: u64,
}

/// Un mensaje por mandar: el texto (con su bloque de adjuntos) y las imágenes que pueden ir dentro.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Outgoing {
    pub text: String,
    pub images: Vec<(PathBuf, &'static str)>,
    /// Lo que escribiste tú, sin lo que Pilas le puso antes: es lo que vuelve a la caja si el mensaje no llega.
    pub typed: Option<String>,
}

impl From<&str> for Outgoing {
    fn from(text: &str) -> Self {
        Outgoing { text: text.to_string(), ..Default::default() }
    }
}

/// `<carpeta de Pilas>/adjuntos` (hermana de `agent/` y `cambios/`).
pub fn root(agent_dir: &Path) -> PathBuf {
    agent_dir.parent().unwrap_or(agent_dir).join("adjuntos")
}

/// La carpeta de una tarea. El id viene de Pilas, pero se revisa: nunca sale de `root`.
pub fn task_dir(root: &Path, task_id: &str) -> Result<PathBuf, String> {
    if task_id.is_empty() || task_id.len() > 64 || !task_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(format!("id de tarea inválido para adjuntos: {task_id:?}"));
    }
    Ok(root.join(task_id))
}

/// Nombre seguro en Windows y macOS: sin carpetas, sin `<>:"/\|?*` ni controles, sin punto o espacio
/// al final, sin nombres reservados de Windows (CON, NUL, COM1…) ni ocultos, y corto (con su extensión).
pub fn safe_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let mut s: String = base.chars().map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c }).collect();
    s = s.trim().trim_start_matches('.').trim_end_matches(['.', ' ']).to_string();
    if s.is_empty() {
        s = "adjunto".into();
    }
    let (stem, ext) = match s.rfind('.') {
        Some(i) if i > 0 && s.len() - i <= 12 => (s[..i].to_string(), s[i..].to_string()),
        _ => (s.clone(), String::new()),
    };
    let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&stem.to_ascii_uppercase().as_str())
        || (stem.len() == 4 && ["COM", "LPT"].contains(&stem[..3].to_ascii_uppercase().as_str()) && stem.as_bytes()[3].is_ascii_digit());
    let stem = if reserved { format!("_{stem}") } else { stem };
    let keep = MAX_NAME.saturating_sub(ext.chars().count()).max(1);
    let stem: String = stem.chars().take(keep).collect();
    let stem = stem.trim_end_matches(['.', ' ']).to_string();
    format!("{}{ext}", if stem.is_empty() { "adjunto" } else { &stem })
}

/// Imagen que los modelos aceptan, por su firma (no por la extensión que diga el nombre).
pub fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// Ruta libre: `nombre.ext`, `nombre (2).ext`…
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (2..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

/// Guarda los adjuntos de un mensaje en la carpeta de su tarea. Revisa todo (cuántos, tamaños, base64)
/// antes de escribir nada.
pub fn save(root: &Path, task_id: &str, items: &[Attachment]) -> Result<Vec<Saved>, String> {
    if items.is_empty() {
        return Ok(vec![]);
    }
    if items.len() > MAX_COUNT {
        return Err(format!("son {} archivos: adjunta hasta {MAX_COUNT} por mensaje", items.len()));
    }
    let mut decoded = Vec::with_capacity(items.len());
    let mut total = 0usize;
    for a in items {
        // El tamaño se sabe antes de decodificar (base64: 4 caracteres por cada 3 bytes).
        if a.data.len() / 4 * 3 > MAX_FILE + 3 {
            return Err(format!("«{}» pesa más de {} MB", a.name, MAX_FILE / (1024 * 1024)));
        }
        let bytes = base64::engine::general_purpose::STANDARD.decode(a.data.trim()).map_err(|e| format!("«{}» llegó dañado: {e}", a.name))?;
        if bytes.len() > MAX_FILE {
            return Err(format!("«{}» pesa más de {} MB", a.name, MAX_FILE / (1024 * 1024)));
        }
        total += bytes.len();
        if total > MAX_TOTAL {
            return Err(format!("los adjuntos pesan más de {} MB juntos", MAX_TOTAL / (1024 * 1024)));
        }
        decoded.push((safe_name(&a.name), bytes));
    }
    let dir = task_dir(root, task_id)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("no pude crear {}: {e}", dir.display()))?;
    let mut out = Vec::with_capacity(decoded.len());
    for (name, bytes) in decoded {
        let path = free_path(&dir, &name);
        std::fs::write(&path, &bytes).map_err(|e| format!("no pude guardar {}: {e}", path.display()))?;
        out.push(Saved { path, mime: image_mime(&bytes), bytes: bytes.len() as u64 });
    }
    Ok(out)
}

/// El bloque que va al final del mensaje: una ruta por renglón.
pub fn block(saved: &[Saved]) -> String {
    let mut lines = vec![HEAD.to_string()];
    lines.extend(saved.iter().map(|s| format!("- {}", s.path.display())));
    lines.join("\n")
}

/// Texto del usuario + bloque, y las imágenes que podrían ir dentro del mensaje.
pub fn compose(text: &str, saved: &[Saved]) -> Outgoing {
    let text = text.trim();
    if saved.is_empty() {
        return Outgoing::from(text);
    }
    let block = block(saved);
    Outgoing {
        text: if text.is_empty() { block } else { format!("{text}\n\n{block}") },
        images: saved.iter().filter(|s| s.bytes <= MAX_INLINE_IMAGE).filter_map(|s| Some((s.path.clone(), s.mime?))).collect(),
        typed: None,
    }
}

/// Guarda y arma el mensaje en un paso (lo que usan los comandos de work.rs).
pub fn prepare(root: &Path, task_id: &str, text: &str, items: Option<&[Attachment]>) -> Result<Outgoing, String> {
    let saved = save(root, task_id, items.unwrap_or(&[]))?;
    Ok(compose(text, &saved))
}

/// El primero de una tarea: `typed` es lo que escribiste y `text`, eso mismo con lo que Pilas le puso.
pub fn prepare_first(root: &Path, task_id: &str, text: &str, typed: &str, items: Option<&[Attachment]>) -> Result<Outgoing, String> {
    let saved = save(root, task_id, items.unwrap_or(&[]))?;
    Ok(Outgoing { typed: Some(compose(typed, &saved).text).filter(|t| !t.is_empty()), ..compose(text, &saved) })
}

/// ¿El modelo del proceso ve imágenes? De `get_state` (`model.input`, como lo da Pi). Si no lo dice
/// (una versión vieja de un trabajador), se supone que sí: Pi cambia la imagen por un aviso si no.
pub fn sees_images(state: &Value) -> bool {
    match state.get("model").and_then(|m| m.get("input")).and_then(Value::as_array) {
        Some(input) => input.iter().any(|v| v == "image"),
        None => true,
    }
}

/// Un mensaje ya armado, otra vez con las imágenes que nombran sus bloques: así viajan también las de uno que volvió de la
/// fila del motor o que mandas de nuevo, que son solo texto. Solo archivos de la carpeta de adjuntos.
pub fn revive(root: &Path, text: &str) -> Outgoing {
    let text = without_notes(text);
    let mut images = vec![];
    let mut in_block = false;
    for line in text.lines().map(str::trim_end) {
        let path = line.strip_prefix("- ").filter(|_| in_block).map(Path::new);
        in_block = line == HEAD || path.is_some();
        images.extend(path.and_then(|p| Some((p.to_path_buf(), inline_mime(root, p)?))));
    }
    Outgoing { text, images, typed: None }
}

/// `image/png`… si esa ruta es un adjunto de Pilas que puede ir dentro del mensaje.
fn inline_mime(root: &Path, path: &Path) -> Option<&'static str> {
    let real = inside(root, path).ok()?;
    if std::fs::metadata(&real).ok()?.len() > MAX_INLINE_IMAGE {
        return None;
    }
    image_mime(&std::fs::read(&real).ok()?)
}

/// El mensaje sin las notas que `prompt_command` le agrega para el modelo.
pub fn without_notes(text: &str) -> String {
    if !text.contains(HEAD) {
        return text.to_string();
    }
    text.lines().filter(|l| ![NOTE_SEEN, NOTE_BLIND].contains(l)).collect::<Vec<_>>().join("\n")
}

/// El `prompt` del RPC de Pi: con las imágenes dentro si el modelo las ve (y la nota que corresponda en
/// el bloque). Una imagen que ya no se puede leer simplemente no va (la ruta sigue en el texto).
pub fn prompt_command(out: &Outgoing, vision: bool, streaming: Option<&str>) -> Value {
    let mut text = out.text.clone();
    let mut images = Vec::new();
    if !out.images.is_empty() {
        if vision {
            for (path, mime) in &out.images {
                if let Ok(bytes) = std::fs::read(path) {
                    images.push(json!({"type": "image", "data": base64::engine::general_purpose::STANDARD.encode(bytes), "mimeType": mime}));
                }
            }
        }
        // Va con el último bloque, no al final: si son varios mensajes juntos y sigue texto, la ventana la enseñaría.
        let mut lines: Vec<&str> = text.lines().collect();
        let head = lines.iter().rposition(|l| *l == HEAD).map_or(lines.len(), |i| i + 1);
        let end = head + lines[head..].iter().take_while(|l| l.starts_with("- ")).count();
        lines.insert(end, if images.is_empty() { NOTE_BLIND } else { NOTE_SEEN });
        text = lines.join("\n");
    }
    let mut cmd = json!({"type": "prompt", "message": text});
    if !images.is_empty() {
        cmd["images"] = Value::Array(images);
    }
    if let Some(b) = streaming {
        cmd["streamingBehavior"] = json!(b);
    }
    cmd
}

/// Una ruta que la ventana pide ver o abrir: solo si está dentro de la carpeta de adjuntos.
pub fn inside(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let real = std::fs::canonicalize(path).map_err(|_| "ese adjunto ya no existe".to_string())?;
    let base = std::fs::canonicalize(root).map_err(|_| "no hay adjuntos".to_string())?;
    if real.starts_with(&base) && real.is_file() {
        Ok(real)
    } else {
        Err("esa ruta no es un adjunto de Pilas".into())
    }
}

/// Miniatura de un adjunto de imagen como `data:` URL (hasta 12 MB).
pub fn preview(root: &Path, path: &Path) -> Result<Option<String>, String> {
    let real = inside(root, path)?;
    if std::fs::metadata(&real).map(|m| m.len()).unwrap_or(u64::MAX) > 12 * 1024 * 1024 {
        return Ok(None);
    }
    let bytes = std::fs::read(&real).map_err(|e| e.to_string())?;
    Ok(image_mime(&bytes).map(|m| format!("data:{m};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes))))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("pilas-adjuntos-{tag}-{}", crate::ids::new_id("t")));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDRfalso";
    fn b64(b: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(b)
    }

    #[test]
    fn nombres_seguros_en_windows_y_macos() {
        assert_eq!(safe_name("captura.png"), "captura.png");
        assert_eq!(safe_name("C:\\Users\\yo\\Desktop\\informe final.pdf"), "informe final.pdf");
        assert_eq!(safe_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_name("a<b>c:d\"e|f?g*.xlsx"), "a_b_c_d_e_f_g_.xlsx");
        assert_eq!(safe_name("ventas.  "), "ventas");
        assert_eq!(safe_name(".env"), "env");
        assert_eq!(safe_name("CON.txt"), "_CON.txt");
        assert_eq!(safe_name("com3.log"), "_com3.log");
        assert_eq!(safe_name("console.txt"), "console.txt");
        assert_eq!(safe_name(""), "adjunto");
        assert_eq!(safe_name("..."), "adjunto");
        assert_eq!(safe_name("línea\nnueva\t.txt"), "línea_nueva_.txt");
        let long = format!("{}.docx", "ñ".repeat(300));
        let s = safe_name(&long);
        assert!(s.ends_with(".docx") && s.chars().count() == MAX_NAME, "{s}");
    }

    #[test]
    fn reconoce_imagenes_por_su_contenido() {
        assert_eq!(image_mime(PNG), Some("image/png"));
        assert_eq!(image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(image_mime(b"GIF89a..."), Some("image/gif"));
        assert_eq!(image_mime(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
        assert_eq!(image_mime(b"%PDF-1.7"), None);
        assert_eq!(image_mime(b"<svg"), None);
    }

    #[test]
    fn guarda_en_la_carpeta_de_la_tarea_sin_pisar() {
        let root = tmp("guarda");
        let items = vec![
            Attachment { name: "captura.png".into(), data: b64(PNG) },
            Attachment { name: "informe.pdf".into(), data: b64(b"%PDF-1.7 hola") },
            Attachment { name: "captura.png".into(), data: b64(PNG) },
        ];
        let saved = save(&root, "t_abc-1", &items).unwrap();
        let names: Vec<String> = saved.iter().map(|s| s.path.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["captura.png", "informe.pdf", "captura (2).png"]);
        assert!(saved.iter().all(|s| s.path.parent() == Some(root.join("t_abc-1").as_path())));
        assert_eq!(saved.iter().map(|s| s.mime).collect::<Vec<_>>(), [Some("image/png"), None, Some("image/png")]);
        assert_eq!(std::fs::read(&saved[1].path).unwrap(), b"%PDF-1.7 hola");
        // Otro mensaje con el mismo nombre no pisa el de antes.
        let again = save(&root, "t_abc-1", &items[1..2]).unwrap();
        assert_eq!(again[0].path.file_name().unwrap(), "informe (2).pdf");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn topes_y_errores_antes_de_escribir() {
        let root = tmp("topes");
        let big = Attachment { name: "grande.bin".into(), data: "A".repeat((MAX_FILE + 1024) / 3 * 4) };
        assert!(save(&root, "t1", &[big]).unwrap_err().contains("pesa más de 25 MB"));
        let many: Vec<Attachment> = (0..=MAX_COUNT).map(|i| Attachment { name: format!("{i}.txt"), data: b64(b"x") }).collect();
        assert!(save(&root, "t1", &many).unwrap_err().contains("hasta 10"));
        let bad = vec![Attachment { name: "ok.txt".into(), data: b64(b"bien") }, Attachment { name: "roto.txt".into(), data: "%%%".into() }];
        assert!(save(&root, "t1", &bad).unwrap_err().contains("llegó dañado"));
        assert!(save(&root, "../fuera", &[Attachment { name: "x.txt".into(), data: b64(b"x") }]).unwrap_err().contains("inválido"));
        // Nada quedó a medias.
        assert!(!root.join("t1").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn la_carpeta_sale_de_la_de_pilas_y_respeta_pilas_home() {
        // `agent_dir` = <PILAS_HOME>/agent (home.rs): los adjuntos quedan junto a él, no en ~/.pilas.
        let home = std::env::temp_dir().join("pilas-home-prueba");
        assert_eq!(root(&home.join("agent")), home.join("adjuntos"));
    }

    #[test]
    fn el_mensaje_lleva_el_bloque_y_las_imagenes_segun_el_modelo() {
        let root = tmp("mensaje");
        let saved = save(&root, "t9", &[Attachment { name: "captura.png".into(), data: b64(PNG) }, Attachment { name: "datos.xlsx".into(), data: b64(b"PK\x03\x04") }]).unwrap();
        let out = compose("  ¿Qué dice?  ", &saved);
        let expected = format!("¿Qué dice?\n\n{HEAD}\n- {}\n- {}", saved[0].path.display(), saved[1].path.display());
        assert_eq!(out.text, expected);
        assert_eq!(out.images, vec![(saved[0].path.clone(), "image/png")]);
        // Modelo que ve: la imagen va dentro, en el formato de Pi.
        let cmd = prompt_command(&out, true, None);
        assert_eq!(cmd["type"], "prompt");
        assert_eq!(cmd["message"], format!("{expected}\n{NOTE_SEEN}"));
        assert_eq!(cmd["images"], json!([{"type": "image", "data": b64(PNG), "mimeType": "image/png"}]));
        assert!(cmd.get("streamingBehavior").is_none());
        // Modelo que no ve: solo el archivo, y lo dice.
        let cmd = prompt_command(&out, false, Some("followUp"));
        assert!(cmd.get("images").is_none());
        assert_eq!(cmd["message"], format!("{expected}\n{NOTE_BLIND}"));
        assert_eq!(cmd["streamingBehavior"], "followUp");
        // Solo adjuntos, sin texto: el bloque es el mensaje.
        assert!(compose("", &saved[1..]).text.starts_with(HEAD));
        // Sin adjuntos: el mensaje de siempre.
        assert_eq!(prompt_command(&Outgoing::from("hola"), true, None), json!({"type": "prompt", "message": "hola"}));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn las_imagenes_se_recuperan_del_propio_texto() {
        let root = tmp("revive");
        let png = |name: &str| save(&root, "t7", &[Attachment { name: name.into(), data: b64(PNG) }]).unwrap();
        let a = compose("mira esto", &png("a.png"));
        let mut both = png("b.png");
        both.extend(save(&root, "t7", &[Attachment { name: "datos.csv".into(), data: b64(b"a,b") }]).unwrap());
        let b = compose("y estos dos", &both);
        // Dos mensajes de la fila, juntos y como los tenía el motor (cada uno con su nota), y uno más sin adjuntos.
        let sent = |o: &Outgoing, vision: bool| prompt_command(o, vision, None)["message"].as_str().unwrap().to_string();
        let joined = format!("{}\n\n{}\n\nurge", sent(&a, true), sent(&b, false));
        let back = revive(&root, &joined);
        assert_eq!(back.text, format!("{}\n\n{}\n\nurge", a.text, b.text), "sin las notas");
        assert_eq!(back.images, [a.images.clone(), b.images.clone()].concat());
        // Al mandarlo, la nota va con el último bloque: así la ventana la reconoce y no la enseña.
        let cmd = prompt_command(&back, true, None);
        assert_eq!(cmd["message"], format!("{}\n\n{}\n{NOTE_SEEN}\n\nurge", a.text, b.text));
        assert_eq!(cmd["images"].as_array().unwrap().len(), 2);
        // Solo lo de la carpeta de adjuntos, que quepa y que esté en un bloque.
        let outside = std::env::temp_dir().join(format!("fuera-{}.png", crate::ids::new_id("f")));
        std::fs::write(&outside, PNG).unwrap();
        let big = root.join("t7").join("grande.png");
        std::fs::write(&big, [PNG, &vec![0; MAX_INLINE_IMAGE as usize]].concat()).unwrap();
        for path in [&outside, &big, &root.join("t7").join("no-existe.png")] {
            assert!(revive(&root, &format!("{HEAD}\n- {}", path.display())).images.is_empty(), "{}", path.display());
        }
        let list = format!("- {}", a.images[0].0.display());
        assert_eq!(revive(&root, &list), Outgoing::from(list.as_str()));
        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn imagenes_grandes_van_solo_como_archivo() {
        let s = Saved { path: PathBuf::from("/x/grande.png"), mime: Some("image/png"), bytes: MAX_INLINE_IMAGE + 1 };
        assert!(compose("mira", &[s]).images.is_empty());
    }

    #[test]
    fn vision_segun_get_state() {
        assert!(sees_images(&json!({"model": {"id": "m", "input": ["text", "image"]}})));
        assert!(!sees_images(&json!({"model": {"id": "m", "input": ["text"]}})));
        assert!(sees_images(&json!({"model": {"provider": "claude-code", "id": "haiku"}})));
    }

    #[test]
    fn solo_abre_lo_que_esta_en_la_carpeta_de_adjuntos() {
        let root = tmp("abrir");
        let saved = save(&root, "t2", &[Attachment { name: "c.png".into(), data: b64(PNG) }]).unwrap();
        assert!(inside(&root, &saved[0].path).is_ok());
        assert_eq!(preview(&root, &saved[0].path).unwrap(), Some(format!("data:image/png;base64,{}", b64(PNG))));
        let outside = std::env::temp_dir().join(format!("fuera-{}.png", crate::ids::new_id("f")));
        std::fs::write(&outside, PNG).unwrap();
        assert!(inside(&root, &outside).is_err());
        assert!(inside(&root, &root.join("t2").join("..").join("..").join(outside.file_name().unwrap())).is_err());
        let _ = std::fs::remove_file(&outside);
        let _ = std::fs::remove_dir_all(&root);
    }
}
