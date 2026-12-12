//! Títulos automáticos de tareas rápidas (F1.12). Un texto largo de Ctrl+K o del chat queda como
//! primer mensaje (o en las notas) y el título lo pone el modelo barato en segundo plano, con un
//! ayudante de Node fuera del agente: no suma tokens al prompt de ninguna conversación.

use std::{sync::Arc, time::Duration};

use serde_json::{json, Value};

use crate::{
    db::{Db, TaskPatch},
    helpers, pi,
    pool::AppEvent,
    runs::clip,
    work::Subscribers,
};

/// Ajuste con el modelo barato (títulos y retrospectivas); vacío = el predeterminado (y si no hay, los
/// ayudantes eligen el primero con cuenta: engine/lib/fallback-model.ts).
pub const CHEAP_MODEL_KEY: &str = "model:cheap";
/// Lo que valía «sin ajuste» hasta el 12 dic; solo se conserva para quien ya usaba z.ai (`keep_old_cheap`).
const OLD_CHEAP_DEFAULT: &str = "zai/glm-5-turbo";

pub fn cheap_model(db: &Db) -> String {
    db.setting_get(CHEAP_MODEL_KEY)
        .ok()
        .flatten()
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .or_else(|| crate::pi::agent_dir().ok().and_then(|a| crate::pi::default_model(&a)))
        .unwrap_or_default()
}

/// Antes, sin ajuste, el barato era `zai/glm-5-turbo` para todos. Ahora es el predeterminado, que sirve a
/// cualquier proveedor. Para que nada cambie a quien ya tenía z.ai conectado, su ajuste vacío se vuelve
/// explícito una vez al abrir.
pub fn keep_old_cheap(db: &Db, agent_dir: &std::path::Path) {
    let unset = db.setting_get(CHEAP_MODEL_KEY).ok().flatten().is_none_or(|m| m.trim().is_empty());
    let has_zai = std::fs::read_to_string(agent_dir.join("auth.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .is_some_and(|a| a.get("zai").is_some());
    if unset && has_zai {
        let _ = db.setting_set(CHEAP_MODEL_KEY, OLD_CHEAP_DEFAULT);
    }
}

/// Un texto corto de una sola línea ya es buen título (y no cuesta nada pedirlo).
pub fn needs_title(text: &str) -> bool {
    let t = text.trim();
    t.lines().filter(|l| !l.trim().is_empty()).count() > 1 || t.chars().count() > 60
}

/// Título provisional mientras llega el bueno (y el que se queda si el modelo barato nunca contesta): la
/// primera línea con texto; si es larga, su primera frase cuando mide de 12 a 80 letras, o cortada en una
/// palabra (≤ 60) con «…».
pub fn provisional(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("Tarea");
    if line.chars().count() <= 60 {
        return line.to_string();
    }
    // Primera frase: hasta «. », «; » o «: » (sin el signo) o hasta «? » / «! » (con él).
    let end = line.char_indices().find_map(|(i, c)| {
        let next_is_space = line[i + c.len_utf8()..].starts_with(' ');
        match c {
            '.' | ';' | ':' if next_is_space => Some(i),
            '?' | '!' if next_is_space => Some(i + c.len_utf8()),
            _ => None,
        }
    });
    if let Some(end) = end {
        let first = line[..end].trim();
        if (12..=80).contains(&first.chars().count()) {
            return first.to_string();
        }
    }
    let mut out = String::new();
    for w in line.split_whitespace() {
        if out.chars().count() + w.chars().count() + 1 > 58 {
            break;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(w);
    }
    if out.is_empty() {
        return clip(line, 60);
    }
    format!("{}…", out.trim_end_matches([',', ';', ':', '.']))
}

/// Lo que devuelve el modelo, en una línea limpia (el ayudante ya limpia; esto es la red de Rust).
pub fn clean(raw: &str) -> Option<String> {
    let mut t = raw.lines().map(str::trim).find(|l| !l.is_empty())?;
    // Comillas, negritas y punto final en cualquier orden («Título».  →  Título).
    loop {
        let next = t.trim_matches(|c: char| matches!(c, '"' | '\'' | '«' | '»' | '“' | '”' | '*' | '`')).trim_end_matches('.').trim();
        if next == t {
            break;
        }
        t = next;
    }
    (!t.is_empty()).then(|| clip(t, 80))
}

/// Pone el título solo si nadie lo cambió mientras tanto (el usuario manda).
pub fn apply(db: &Db, task_id: &str, provisional: &str, title: &str) -> Result<Option<crate::db::Task>, String> {
    let Some(task) = db.task_get(task_id)? else { return Ok(None) };
    if task.title != provisional || title == provisional {
        return Ok(None);
    }
    db.task_update(task_id, &TaskPatch { title: Some(title.to_string()), ..Default::default() }).map(Some)
}

/// Cuándo se vuelve a pedir un título que no llegó (el modelo barato falló o tardó): al momento, a los
/// 30 s y a los 3 min. Si tampoco, se queda el provisional.
const TITLE_TRIES: [u64; 3] = [0, 30, 180];

/// En segundo plano: pide el título y, si llega y nadie lo tocó, lo cambia y avisa a la UI.
pub fn spawn(db: Arc<Db>, subs: Subscribers, task_id: String, provisional: String, text: String) {
    tauri::async_runtime::spawn(async move {
        let engine = pi::engine_dir();
        let agent = match pi::agent_dir() {
            Ok(a) => a,
            Err(e) => return eprintln!("[títulos] {e}"),
        };
        let mut title = None;
        for (attempt, wait) in TITLE_TRIES.into_iter().enumerate() {
            if wait > 0 {
                tokio::time::sleep(Duration::from_secs(wait)).await;
                // ¿Todavía hace falta? (el usuario pudo cambiarlo o borrar la tarea)
                if !db.task_get(&task_id).ok().flatten().is_some_and(|t| t.title == provisional) {
                    return;
                }
            }
            let input = json!({ "text": clip(text.trim(), 4000), "model": cheap_model(&db) });
            match helpers::run(&engine, &agent, "title", &input, Duration::from_secs(45)).await {
                Ok(v) => title = v.get("title").and_then(Value::as_str).and_then(clean),
                Err(e) => eprintln!("[títulos] {task_id} (intento {}): {e}", attempt + 1),
            }
            if title.is_some() {
                break;
            }
        }
        if let Some(title) = title {
            match apply(&db, &task_id, &provisional, &title) {
                Ok(Some(task)) => subs.send(AppEvent::TaskChanged { task }),
                Ok(None) => {}
                Err(e) => eprintln!("[títulos] {task_id}: {e}"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{NewTask, Paths};

    #[test]
    fn cuando_pedir_titulo() {
        assert!(!needs_title("Comparar 3 hoteles en el Centro"));
        assert!(!needs_title("  Explica en tres frases qué es un mezcal joven  "));
        assert!(needs_title("Revisa el README y propón una sección nueva sobre cómo probar la interfaz con CDP"));
        assert!(needs_title("Hoteles\ncon alberca y desayuno"));
        assert_eq!(provisional("\n  Primera línea  \nsegunda"), "Primera línea");
        // Larga: su primera frase si mide de 12 a 80, o cortada en una palabra.
        assert_eq!(provisional("Usa el escritorio: abre el Bloc de notas, escribe 'Hola desde Pilas' y toma una captura"), "Usa el escritorio");
        assert_eq!(provisional("¿Qué conviene más para Oaxaca en diciembre? Compara hoteles del centro con alberca"), "¿Qué conviene más para Oaxaca en diciembre?");
        assert_eq!(
            provisional("Compara precios de vuelos CDMX a Madrid para marzo con equipaje documentado y escalas cortas"),
            "Compara precios de vuelos CDMX a Madrid para marzo con…"
        );
        assert_eq!(provisional("Ok. Revisa el README y propón una sección nueva sobre cómo probar la interfaz"), "Ok. Revisa el README y propón una sección nueva sobre cómo…");
        assert!(provisional(&"a".repeat(200)).chars().count() <= 60);
        assert_eq!(clean("«Comparar hoteles en Oaxaca».\nextra"), Some("Comparar hoteles en Oaxaca".into()));
        assert_eq!(clean("  \n"), None);
    }

    #[test]
    fn el_titulo_no_pisa_lo_que_cambio_el_usuario() {
        let dir = std::env::temp_dir().join(format!("pilas-titles-{}", std::process::id()));
        let db = Db::open_in_memory(Paths { projects_dir: dir.join("Pilas"), backups_dir: None }).unwrap();
        let text = "Necesito comparar tres hoteles del centro de Oaxaca con alberca y desayuno incluido";
        let new = |title: &str| db.task_create(&NewTask { title: title.into(), source: Some("quick".into()), ..Default::default() }).unwrap();

        let a = new(&provisional(text));
        let got = apply(&db, &a.id, &a.title, "Comparar hoteles en Oaxaca").unwrap().unwrap();
        assert_eq!(got.title, "Comparar hoteles en Oaxaca");

        // El usuario le cambió el nombre antes de que llegara: se queda el suyo.
        let b = new(&provisional(text));
        db.task_update(&b.id, &TaskPatch { title: Some("Hoteles".into()), ..Default::default() }).unwrap();
        assert!(apply(&db, &b.id, &b.title, "Comparar hoteles en Oaxaca").unwrap().is_none());
        assert_eq!(db.task_get(&b.id).unwrap().unwrap().title, "Hoteles");
        let _ = std::fs::remove_dir_all(dir);
    }
}
