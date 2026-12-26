//! «Ajustar a mano» un modelo local (Equipo › Modelos › el modelo): contexto, aceleración, muestreo,
//! razonamiento y otros argumentos de llama-server, cada opción con lo que se midió al lado.
//!
//! - Las aceleraciones se eligen de una lista armada aquí (sin acelerar, las medidas, la de ahora y
//!   la medida originalmente): la interfaz manda solo la clave, así nunca escribe rutas de archivos.
//! - El primer ajuste guarda lo medido en `medido_con`; volver a eso lo borra («Volver a lo medido»).
//! - Lo que maneja el router (puerto, modelo, contexto, archivos) no se puede pisar desde «Otros».

use crate::gguf::GgufInfo;
use crate::local::{LocalModel, Prueba};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// La parte de un modelo que se ajusta a mano.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    pub contexto: u32,
    #[serde(default)]
    pub ajustes: BTreeMap<String, Value>,
    #[serde(default = "auto")]
    pub pensamiento: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub borrador: Option<String>,
}

fn auto() -> String {
    "auto".into()
}

impl Setup {
    pub fn of(m: &LocalModel) -> Self {
        Setup { contexto: m.contexto, ajustes: m.ajustes.clone(), pensamiento: m.pensamiento.clone(), borrador: m.borrador.clone() }
    }

    fn apply(&self, m: &mut LocalModel) {
        m.contexto = self.contexto;
        m.ajustes = self.ajustes.clone();
        m.pensamiento = self.pensamiento.clone();
        m.borrador = self.borrador.clone();
    }

    /// «64K · MTP» para decir qué era lo medido.
    pub fn label(&self) -> String {
        let accel = accel_name(&spec_of(&self.ajustes), self.borrador.is_some());
        format!("{} · {}", k(self.contexto), accel.to_lowercase())
    }
}

/// Lo que se muestra del muestreo, en este orden.
pub const SAMPLING: [(&str, &str); 5] = [("temp", "Temperatura"), ("top-p", "Top-p"), ("top-k", "Top-k"), ("min-p", "Min-p"), ("repeat-penalty", "Repetición")];

/// Lo que pone el router o la sección de cada modelo: no se escribe desde «Otros».
const RESERVED: [&str; 16] = ["model", "m", "host", "port", "api-key", "alias", "c", "ctx-size", "mmproj", "lora", "model-draft", "md", "ngld", "models-dir", "models-preset", "models-max"];

pub const PENSAMIENTOS: [&str; 5] = ["auto", "qwen", "enable_thinking", "reasoning_effort", "ninguno"];

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CtxOption {
    pub tokens: u32,
    /// Memoria medida con ese contexto (o la que habría necesitado, si no cupo).
    pub memoria_mb: Option<u64>,
    /// `medido`, `no_cabe` o `sin_medir`.
    pub estado: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccelOption {
    /// `sin`, `medida:<nombre>`, `actual`, `original`.
    pub clave: String,
    pub nombre: String,
    pub escribe: Option<f64>,
    /// Como en «Lo que se midió»: `referencia`, `identico`, `empate`, `cambia`; `None` = sin medir.
    pub texto: Option<String>,
    #[serde(skip)]
    pub spec: BTreeMap<String, Value>,
    #[serde(skip)]
    pub borrador: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SampleField {
    pub clave: String,
    pub etiqueta: String,
    pub valor: Option<f64>,
    /// Lo que recomienda el archivo (`general.sampling.*`).
    pub recomendado: Option<f64>,
}

/// Lo que necesita el editor de «Ajustar a mano».
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Editor {
    /// Contexto con el que se entrenó (el máximo que tiene sentido).
    pub contexto_max: Option<u32>,
    pub contextos: Vec<CtxOption>,
    pub aceleraciones: Vec<AccelOption>,
    /// La clave de la aceleración que tiene ahora.
    pub aceleracion: String,
    pub muestreo: Vec<SampleField>,
    pub pensamiento: String,
    /// Lo que «auto» saca de la plantilla: `qwen`, `enable_thinking`, `reasoning_effort` o `ninguno`.
    pub plantilla: String,
    /// El resto de los argumentos, una línea `clave = valor` cada uno.
    pub otros: String,
    /// Si se ajustó a mano: lo medido («64K · sin acelerar») y cuándo se ajustó.
    pub medido_con: Option<String>,
    pub ajustado: Option<String>,
}

fn k(tokens: u32) -> String {
    if tokens % 1024 == 0 {
        format!("{}K", tokens / 1024)
    } else {
        tokens.to_string()
    }
}

fn spec_of(a: &BTreeMap<String, Value>) -> BTreeMap<String, Value> {
    a.iter().filter(|(k, _)| k.starts_with("spec-")).map(|(k, v)| (k.clone(), v.clone())).collect()
}

fn accel_name(spec: &BTreeMap<String, Value>, draft: bool) -> String {
    let t = spec.get("spec-type").and_then(Value::as_str).unwrap_or("");
    let n = spec.get("spec-draft-n-max").and_then(Value::as_u64);
    match t {
        s if s.contains("mtp") => n.map(|n| format!("MTP, {n} por paso")).unwrap_or_else(|| "MTP".into()),
        s if s.contains("dflash") => "DFlash2".into(),
        s if s.contains("ngram") => "n-gramas".into(),
        _ if draft => "Borrador".into(),
        _ => "Sin acelerar".into(),
    }
}

pub fn ngram_args() -> BTreeMap<String, Value> {
    BTreeMap::from([("spec-type".to_string(), json!("ngram-mod")), ("spec-ngram-mod-n-match".into(), json!(24)), ("spec-ngram-mod-n-min".into(), json!(48)), ("spec-ngram-mod-n-max".into(), json!(64))])
}

pub fn mtp_args(n: u32) -> BTreeMap<String, Value> {
    BTreeMap::from([("spec-type".to_string(), json!("draft-mtp")), ("spec-draft-n-max".into(), json!(n))])
}

/// El contexto de una prueba de contexto («Sin acelerar · 32K», «Contexto de 128K»).
fn ctx_of(p: &Prueba) -> Option<u32> {
    if let Some(c) = p.contexto {
        return Some(c);
    }
    if !(p.nombre.starts_with("Sin acelerar") || p.nombre.starts_with("Contexto de")) {
        return None;
    }
    let digits: String = p.nombre.trim_end_matches('K').chars().rev().take_while(|c| c.is_ascii_digit()).collect::<Vec<_>>().into_iter().rev().collect();
    digits.parse::<u32>().ok().filter(|_| p.nombre.ends_with('K')).map(|n| n * 1024)
}

/// Los argumentos de una prueba de aceleración (guardados desde el 11 dic; antes, por el nombre).
fn args_of(p: &Prueba, m: &LocalModel, medido: Option<&Setup>) -> Option<(BTreeMap<String, Value>, Option<String>)> {
    if let Some(a) = &p.ajustes {
        return Some((a.clone(), p.borrador.clone()));
    }
    if p.nombre == "n-gramas" {
        return Some((ngram_args(), None));
    }
    if let Some(n) = p.nombre.strip_prefix("MTP, ").and_then(|r| r.strip_suffix(" por paso")).and_then(|n| n.parse().ok()) {
        return Some((mtp_args(n), None));
    }
    if p.nombre == "Borrador" {
        let from = medido.map(|s| (spec_of(&s.ajustes), s.borrador.clone())).filter(|(_, b)| b.is_some()).unwrap_or_else(|| (spec_of(&m.ajustes), m.borrador.clone()));
        return from.1.is_some().then_some(from);
    }
    None
}

pub fn editor(m: &LocalModel, info: Option<&GgufInfo>) -> Editor {
    let medido = m.medido_con.as_ref();
    let pruebas: &[Prueba] = m.medicion.as_ref().map(|x| x.pruebas.as_slice()).unwrap_or(&[]);
    let contexto_max = info.and_then(|i| i.context_length).map(|c| c.min(u32::MAX as u64) as u32);

    // Contextos: potencias de dos desde 4K hasta el de entrenamiento, más el de ahora y los medidos.
    let top = contexto_max.unwrap_or(131072).max(m.contexto);
    let mut sizes: Vec<u32> = (12..=20).map(|e| 1u32 << e).filter(|c| *c <= top).collect();
    sizes.push(m.contexto);
    if let Some(s) = medido {
        sizes.push(s.contexto);
    }
    sizes.extend(pruebas.iter().filter_map(ctx_of));
    if let Some(c) = contexto_max {
        sizes.push(c);
    }
    sizes.sort_unstable();
    sizes.dedup();
    let contextos = sizes
        .into_iter()
        .map(|c| {
            let p = pruebas.iter().filter(|p| ctx_of(p) == Some(c)).max_by_key(|p| p.texto != "no_cabe");
            match p {
                Some(p) if p.texto == "no_cabe" => CtxOption { tokens: c, memoria_mb: p.memoria_mb, estado: "no_cabe".into() },
                Some(p) => CtxOption { tokens: c, memoria_mb: p.memoria_mb, estado: "medido".into() },
                None => CtxOption { tokens: c, memoria_mb: None, estado: "sin_medir".into() },
            }
        })
        .collect();

    // Aceleraciones. Splash y Strata traen la suya: no se elige.
    let base = pruebas.iter().find(|p| p.texto == "referencia");
    let mut acc = vec![AccelOption { clave: "sin".into(), nombre: "Sin acelerar".into(), escribe: base.and_then(|p| p.escribe), texto: base.map(|_| "referencia".into()), spec: BTreeMap::new(), borrador: None }];
    for p in pruebas.iter().filter(|p| matches!(p.texto.as_str(), "identico" | "empate" | "cambia")) {
        if let Some((spec, borrador)) = args_of(p, m, medido) {
            acc.push(AccelOption { clave: format!("medida:{}", p.nombre), nombre: p.nombre.clone(), escribe: p.escribe, texto: Some(p.texto.clone()), spec, borrador });
        }
    }
    for (clave, s) in [("actual", Some(Setup::of(m))), ("original", medido.cloned())] {
        let Some(s) = s else { continue };
        let spec = spec_of(&s.ajustes);
        if acc.iter().any(|a| a.spec == spec && a.borrador == s.borrador) {
            continue;
        }
        let escribe = if clave == "original" || medido.is_none() { m.medicion.as_ref().and_then(|x| x.escribe) } else { None };
        acc.push(AccelOption { clave: clave.into(), nombre: accel_name(&spec, s.borrador.is_some()), escribe, texto: escribe.map(|_| "identico".into()), spec, borrador: s.borrador });
    }
    if let Some(motor) = m.own_engine() {
        let suya = if m.in_splash() { Some("DFlash2") } else { crate::local_strata::acelera(m, info.and_then(|i| i.architecture.as_deref())) };
        let nombre = suya.map(|s| format!("{s}, la de {motor}")).unwrap_or_else(|| "Sin acelerar".into());
        acc = vec![AccelOption { clave: "actual".into(), nombre, escribe: m.medicion.as_ref().and_then(|x| x.escribe), texto: None, spec: BTreeMap::new(), borrador: m.borrador.clone() }];
    }
    let now_spec = spec_of(&m.ajustes);
    let aceleracion = acc.iter().find(|a| a.spec == now_spec && a.borrador == m.borrador).map(|a| a.clave.clone()).unwrap_or_else(|| "actual".into());

    let rec = |key: &str| -> Option<f64> {
        let i = info?;
        match key {
            "temp" => i.sampling_temp.map(|x| round4(x as f64)),
            "top-p" => i.sampling_top_p.map(|x| round4(x as f64)),
            "top-k" => i.sampling_top_k.map(|x| x as f64),
            "min-p" => i.sampling_min_p.map(|x| round4(x as f64)),
            _ => None,
        }
    };
    let muestreo = SAMPLING
        .iter()
        .filter(|(key, _)| takes(m, key))
        .map(|(key, label)| SampleField { clave: key.to_string(), etiqueta: label.to_string(), valor: m.ajustes.get(*key).and_then(Value::as_f64), recomendado: rec(key) })
        .collect();
    let otros = m
        .ajustes
        .iter()
        .filter(|(key, _)| !key.starts_with("spec-") && !SAMPLING.iter().any(|(s, _)| s == key))
        .map(|(key, v)| if v == &Value::Bool(true) { key.clone() } else { format!("{key} = {}", crate::local::ini_value(v)) })
        .collect::<Vec<_>>()
        .join("\n");
    let plantilla = match info.and_then(|i| i.chat_template.as_deref()).map(crate::local::thinking_from_template) {
        Some(crate::local::Thinking::Qwen) => "qwen",
        Some(crate::local::Thinking::EnableThinking) => "enable_thinking",
        Some(crate::local::Thinking::ReasoningEffort) => "reasoning_effort",
        _ => "ninguno",
    };
    Editor {
        contexto_max,
        contextos,
        aceleraciones: acc,
        aceleracion,
        muestreo,
        pensamiento: m.pensamiento.clone(),
        plantilla: plantilla.into(),
        otros,
        medido_con: medido.map(Setup::label),
        ajustado: m.ajustado.clone(),
    }
}

/// Lo que viene como `f32` trae decimales de más; min-p se usa hasta con tres (0.005).
fn round4(x: f64) -> f64 {
    (x * 10_000.0).round() / 10_000.0
}

/// Si el motor de `m` acepta ese muestreo: con la penalización por repetir, Strata rechaza el pedido.
fn takes(m: &LocalModel, key: &str) -> bool {
    !(m.in_strata() && key == "repeat-penalty")
}

/// Lo que manda la interfaz al guardar.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub contexto: u32,
    pub aceleracion: String,
    #[serde(default)]
    pub muestreo: BTreeMap<String, Option<f64>>,
    pub pensamiento: String,
    #[serde(default)]
    pub otros: String,
}

/// «Otros»: una línea `clave = valor` (o solo `clave`, que vale `true`). Errores con el número de línea.
pub fn parse_others(text: &str) -> Result<BTreeMap<String, Value>, String> {
    let mut out = BTreeMap::new();
    for (i, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        let (key, val) = match line.split_once('=') {
            Some((a, b)) => (a.trim(), Some(b.trim())),
            None => (line, None),
        };
        let key = key.trim_start_matches('-');
        let n = i + 1;
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_') {
            return Err(format!("línea {n}: «{key}» no es un argumento de llama-server (minúsculas, números y guiones)"));
        }
        if RESERVED.contains(&key) || key.starts_with("models-") {
            return Err(format!("línea {n}: «{key}» lo pone Pilas (contexto, archivos, puerto): no se cambia aquí"));
        }
        if key.starts_with("spec-") {
            return Err(format!("línea {n}: «{key}» es de la aceleración: elígela arriba"));
        }
        if SAMPLING.iter().any(|(s, _)| *s == key) {
            return Err(format!("línea {n}: «{key}» va arriba, en el muestreo"));
        }
        let v = match val {
            None => Value::Bool(true),
            Some("") => return Err(format!("línea {n}: a «{key}» le falta el valor")),
            Some("true") => Value::Bool(true),
            Some("false") => Value::Bool(false),
            Some(s) => s.parse::<i64>().map(Value::from).or_else(|_| s.parse::<f64>().map(|f| json!(f))).unwrap_or_else(|_| Value::String(s.to_string())),
        };
        out.insert(key.to_string(), v);
    }
    Ok(out)
}

/// Aplica el cambio al modelo. `info` da el contexto máximo y las aceleraciones posibles.
pub fn apply(m: &mut LocalModel, info: Option<&GgufInfo>, c: &Change, today: &str) -> Result<(), String> {
    let ed = editor(m, info);
    let max = ed.contexto_max.unwrap_or(1 << 20);
    if c.contexto < 2048 || c.contexto > max {
        return Err(format!("el contexto va de 2K a {}", k(max)));
    }
    if !PENSAMIENTOS.contains(&c.pensamiento.as_str()) {
        return Err(format!("razonamiento desconocido: {}", c.pensamiento));
    }
    let accel = ed.aceleraciones.iter().find(|a| a.clave == c.aceleracion).ok_or("esa aceleración ya no está en la lista: recarga la página")?;
    let mut ajustes = accel.spec.clone();
    for (key, v) in &c.muestreo {
        if !SAMPLING.iter().any(|(s, _)| s == key) || !takes(m, key) {
            return Err(format!("muestreo desconocido: {key}"));
        }
        if let Some(x) = v {
            if !x.is_finite() || *x < 0.0 || (key == "top-p" || key == "min-p") && *x > 1.0 || key == "temp" && *x > 5.0 {
                return Err(format!("{key}: {x} está fuera de rango"));
            }
            ajustes.insert(key.clone(), if key == "top-k" { json!(x.round() as i64) } else { json!(round4(*x)) });
        }
    }
    let otros = parse_others(&c.otros)?;
    if let Some(motor) = m.own_engine().filter(|_| !otros.is_empty()) {
        return Err(format!("línea 1: estos argumentos son de llama-server, y este modelo corre en {motor}"));
    }
    ajustes.extend(otros);
    let new = Setup { contexto: c.contexto, ajustes, pensamiento: c.pensamiento.clone(), borrador: accel.borrador.clone() };
    let old = Setup::of(m);
    if new == old {
        return Ok(());
    }
    // Lo medido se guarda la primera vez; volver a eso deja el modelo como medido.
    let measured = m.medido_con.clone().or_else(|| (m.medicion.is_some() || m.alta.is_some()).then_some(old));
    if measured.as_ref() == Some(&new) {
        m.medido_con = None;
        m.ajustado = None;
    } else {
        m.medido_con = measured;
        m.ajustado = Some(today.to_string());
    }
    new.apply(m);
    Ok(())
}

/// «Volver a lo medido».
pub fn reset(m: &mut LocalModel) -> Result<(), String> {
    let s = m.medido_con.take().ok_or("no está ajustado a mano")?;
    s.apply(m);
    m.ajustado = None;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local::Medicion;

    fn modelo() -> LocalModel {
        LocalModel {
            id: "twil".into(),
            nombre: "TwIL".into(),
            archivo: "C:/m/twil.gguf".into(),
            proyector: None,
            adaptador: None,
            borrador: None,
            motor: None,
            contexto: 65536,
            ajustes: BTreeMap::from([("temp".to_string(), json!(1.0)), ("top-p".into(), json!(0.95)), ("cache-reuse".into(), json!(256))]),
            pensamiento: "auto".into(),
            niveles: None,
            medido: None,
            alta: Some("2026-12-11".into()),
            medicion: Some(Medicion {
                fecha: "2026-12-11".into(),
                motor: "b1404".into(),
                escribe: Some(36.4),
                pruebas: vec![
                    Prueba { nombre: "Sin acelerar · 32K".into(), escribe: Some(37.0), memoria_mb: Some(10782), texto: "referencia".into(), ..Default::default() },
                    Prueba { nombre: "Contexto de 128K".into(), memoria_mb: Some(26394), texto: "no_cabe".into(), ..Default::default() },
                    Prueba { nombre: "Contexto de 64K".into(), escribe: Some(36.4), memoria_mb: Some(15986), texto: "identico".into(), elegida: true, ..Default::default() },
                    Prueba { nombre: "n-gramas".into(), escribe: Some(36.2), texto: "identico".into(), ..Default::default() },
                    Prueba { nombre: "MTP, 2 por paso".into(), escribe: Some(50.0), texto: "cambia".into(), ..Default::default() },
                ],
                ..Default::default()
            }),
            medido_con: None,
            ajustado: None,
        }
    }

    fn info() -> GgufInfo {
        GgufInfo { context_length: Some(131072), sampling_temp: Some(0.6), ..Default::default() }
    }

    #[test]
    fn en_splash_la_aceleracion_no_se_elige() {
        let mut m = LocalModel { motor: Some("splash".into()), borrador: Some("/m/acelerador".into()), ..modelo() };
        m.ajustes.remove("cache-reuse");
        let e = editor(&m, Some(&info()));
        assert_eq!((e.aceleraciones.len(), e.aceleracion.as_str()), (1, "actual"));
        let c = |otros: &str| Change { contexto: 32768, aceleracion: "actual".into(), muestreo: BTreeMap::from([("temp".to_string(), Some(0.6))]), pensamiento: "auto".into(), otros: otros.into() };
        assert!(apply(&mut m, Some(&info()), &c("cache-reuse = 256"), "2026-12-23").unwrap_err().contains("corre en Splash"));
        apply(&mut m, Some(&info()), &c(""), "2026-12-23").unwrap();
        assert_eq!((m.contexto, m.borrador.as_deref()), (32768, Some("/m/acelerador")), "ajustar no le quita su acelerador");
        reset(&mut m).unwrap();
        assert_eq!(m.contexto, 65536);
    }

    #[test]
    fn en_strata_igual_y_sin_lo_que_rechaza() {
        let mut m = LocalModel { motor: Some("strata".into()), borrador: Some("/m/d.strata".into()), ..modelo() };
        m.ajustes = BTreeMap::from([("temp".to_string(), json!(1.0)), ("min-p".into(), json!(0.005))]);
        let nemo = GgufInfo { architecture: Some("nemochonk".into()), sampling_min_p: Some(0.005), ..info() };
        let e = editor(&m, Some(&nemo));
        assert_eq!(e.aceleraciones.iter().map(|a| a.nombre.as_str()).collect::<Vec<_>>(), ["MTP, la de Strata"]);
        assert!(!e.muestreo.iter().any(|s| s.clave == "repeat-penalty"));
        assert_eq!(e.muestreo.iter().find(|s| s.clave == "min-p").map(|s| (s.valor, s.recomendado)), Some((Some(0.005), Some(0.005))));
        let c = |muestreo: &[(&str, f64)], otros: &str| Change { contexto: 65536, aceleracion: "actual".into(), muestreo: muestreo.iter().map(|(k, v)| (k.to_string(), Some(*v))).collect(), pensamiento: "auto".into(), otros: otros.into() };
        assert!(apply(&mut m, Some(&nemo), &c(&[], "no-mmap"), "x").unwrap_err().contains("corre en Strata"));
        assert!(apply(&mut m, Some(&nemo), &c(&[("repeat-penalty", 1.1)], ""), "x").is_err());
        apply(&mut m, Some(&nemo), &c(&[("temp", 0.8), ("min-p", 0.005)], ""), "2026-12-25").unwrap();
        assert_eq!((m.ajustes["min-p"].as_f64(), m.borrador.as_deref()), (Some(0.005), Some("/m/d.strata")), "guardar no redondea min-p ni le quita su acelerador");
    }

    #[test]
    fn el_editor_pone_lo_medido_al_lado() {
        let e = editor(&modelo(), Some(&info()));
        assert_eq!(e.contexto_max, Some(131072));
        let ctx: Vec<(u32, &str, Option<u64>)> = e.contextos.iter().map(|c| (c.tokens / 1024, c.estado.as_str(), c.memoria_mb)).collect();
        assert_eq!(ctx, vec![(4, "sin_medir", None), (8, "sin_medir", None), (16, "sin_medir", None), (32, "medido", Some(10782)), (64, "medido", Some(15986)), (128, "no_cabe", Some(26394))]);
        let acc: Vec<&str> = e.aceleraciones.iter().map(|a| a.clave.as_str()).collect();
        assert_eq!(acc, vec!["sin", "medida:n-gramas", "medida:MTP, 2 por paso"]);
        assert_eq!(e.aceleracion, "sin");
        assert_eq!(e.muestreo[0].valor, Some(1.0));
        assert_eq!(e.muestreo[0].recomendado, Some(0.6));
        assert_eq!(e.otros, "cache-reuse = 256");
        assert_eq!(e.plantilla, "ninguno");
    }

    #[test]
    fn ajustar_guarda_lo_medido_y_volver_lo_restaura() {
        let mut m = modelo();
        let before = Setup::of(&m);
        let mut c = Change { contexto: 32768, aceleracion: "medida:n-gramas".into(), muestreo: BTreeMap::from([("temp".to_string(), Some(0.7)), ("top-p".into(), None)]), pensamiento: "ninguno".into(), otros: "cache-reuse = 256\nno-warmup".into() };
        apply(&mut m, Some(&info()), &c, "2026-12-12").unwrap();
        assert_eq!(m.contexto, 32768);
        assert_eq!(m.ajustes.get("spec-type"), Some(&json!("ngram-mod")));
        assert_eq!(m.ajustes.get("temp"), Some(&json!(0.7)));
        assert!(!m.ajustes.contains_key("top-p"), "vacío = sin fijar");
        assert_eq!(m.ajustes.get("no-warmup"), Some(&json!(true)));
        assert_eq!(m.medido_con.as_ref(), Some(&before));
        assert_eq!(m.ajustado.as_deref(), Some("2026-12-12"));
        // Un segundo ajuste no pisa lo medido.
        c.contexto = 16384;
        apply(&mut m, Some(&info()), &c, "2026-12-13").unwrap();
        assert_eq!(m.medido_con.as_ref(), Some(&before));
        assert_eq!(editor(&m, Some(&info())).medido_con.as_deref(), Some("64K · sin acelerar"));
        reset(&mut m).unwrap();
        assert_eq!(Setup::of(&m), before);
        assert!(m.medido_con.is_none() && m.ajustado.is_none());
    }

    #[test]
    fn volver_a_mano_a_lo_medido_lo_deja_como_medido() {
        let mut m = modelo();
        let c = Change { contexto: 32768, aceleracion: "sin".into(), muestreo: BTreeMap::from([("temp".to_string(), Some(1.0)), ("top-p".into(), Some(0.95))]), pensamiento: "auto".into(), otros: "cache-reuse = 256".into() };
        apply(&mut m, Some(&info()), &c, "2026-12-12").unwrap();
        assert!(m.ajustado.is_some());
        let back = Change { contexto: 65536, ..c };
        apply(&mut m, Some(&info()), &back, "2026-12-12").unwrap();
        assert!(m.medido_con.is_none() && m.ajustado.is_none());
    }

    #[test]
    fn lo_que_no_se_puede() {
        let mut m = modelo();
        let ok = Change { contexto: 65536, aceleracion: "sin".into(), muestreo: BTreeMap::new(), pensamiento: "auto".into(), otros: String::new() };
        assert!(apply(&mut m, Some(&info()), &Change { contexto: 262144, ..ok.clone() }, "x").unwrap_err().contains("128K"));
        assert!(apply(&mut m, Some(&info()), &Change { aceleracion: "C:/malo.gguf".into(), ..ok.clone() }, "x").is_err());
        assert!(apply(&mut m, Some(&info()), &Change { pensamiento: "siempre".into(), ..ok.clone() }, "x").is_err());
        assert!(apply(&mut m, Some(&info()), &Change { muestreo: BTreeMap::from([("top-p".to_string(), Some(3.0))]), ..ok.clone() }, "x").is_err());
        for (bad, why) in [("port = 1", "lo pone Pilas"), ("model-draft = C:/x.gguf", "lo pone Pilas"), ("spec-type = draft", "aceleración"), ("temp = 1", "muestreo"), ("Hola mundo", "no es un argumento"), ("ctx-size = 9", "lo pone Pilas"), ("batch-size =", "falta el valor")] {
            let e = parse_others(bad).unwrap_err();
            assert!(e.contains(why), "{bad}: {e}");
        }
        assert_eq!(parse_others("# nota\n--cache-reuse = 256\nflash-attn = on\nmlock").unwrap(), BTreeMap::from([("cache-reuse".to_string(), json!(256)), ("flash-attn".into(), json!("on")), ("mlock".into(), json!(true))]));
        assert_eq!(m.medido_con, None, "nada cambió");
    }
}
