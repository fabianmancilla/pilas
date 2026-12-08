//! Revisión de cambios (F2.7). Sin copias aisladas, cada intento cambia los archivos de verdad; para
//! revisarlos, compararlos y deshacerlos se usan el diario (`changes.rs`) y las copias de cada versión:
//!
//! - `diff`: diferencias por líneas para la pantalla de Resultados.
//! - `apply`: aplica (o deshace) un cambio sobre la versión **actual** del archivo, aunque otra tarea
//!   o tú lo hayan cambiado en otra parte después. Funciona como `patch`: cada bloque, con sus líneas
//!   de contexto, tiene que estar tal cual (lo más cerca posible de donde estaba). Si otro cambió una
//!   línea de contexto (p. ej. la de al lado), se prueba con menos contexto («fuzz» hasta 2, como
//!   `patch`), pero el bloque siempre conserva alguna línea propia del cambio, o un vecino de cada
//!   lado si solo agrega o quita líneas. Si aun así no está —alguien cambió esa misma parte—, no se
//!   toca nada y se dice por qué.
//!
//! Puro: sin archivos ni base de datos.
use std::time::Duration;

use serde::Serialize;
use similar::{ChangeTag, TextDiff};

/// Líneas de contexto alrededor de cada cambio (como `diff -u`).
pub const CONTEXT: usize = 3;
/// Al mostrar, una línea más larga se corta (archivos minificados).
const MAX_SHOWN_LINE: usize = 2_000;
/// Un diff con más líneas se corta al mostrarlo (se dice cuántas faltan).
pub const MAX_SHOWN_LINES: usize = 4_000;
/// Líneas de contexto que se pueden ignorar en cada orilla de un bloque (como `patch`).
const MAX_FUZZ: usize = 2;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Line {
    /// `" "` igual · `"-"` quitada · `"+"` agregada
    pub t: &'static str,
    /// Sin el salto de línea.
    pub s: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hunk {
    /// Primera línea (desde 1) del bloque en la versión de antes y en la de después.
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<Line>,
}

/// Un bloque para aplicar: las líneas tal cual (con su salto de línea) de cada lado.
struct Block {
    /// Índice (desde 0) de su primera línea en la versión de antes y en la de después.
    old_start: usize,
    new_start: usize,
    old: Vec<String>,
    new: Vec<String>,
    /// Líneas de contexto (iguales en los dos lados) al principio y al final.
    lead: usize,
    trail: usize,
}

fn blocks(before: &str, after: &str) -> Vec<Block> {
    let diff = TextDiff::configure().timeout(Duration::from_secs(2)).diff_lines(before, after);
    diff.grouped_ops(CONTEXT)
        .iter()
        .filter(|group| !group.is_empty())
        .map(|group| {
            let mut b = Block {
                old_start: group[0].old_range().start,
                new_start: group[0].new_range().start,
                old: Vec::new(),
                new: Vec::new(),
                lead: 0,
                trail: 0,
            };
            let mut changed = false;
            for op in group {
                for ch in diff.iter_changes(op) {
                    let v = ch.value().to_string();
                    match ch.tag() {
                        ChangeTag::Equal => {
                            if changed {
                                b.trail += 1;
                            } else {
                                b.lead += 1;
                            }
                            b.old.push(v.clone());
                            b.new.push(v);
                        }
                        tag => {
                            changed = true;
                            b.trail = 0; // lo igual entre dos cambios no es orilla
                            if tag == ChangeTag::Delete {
                                b.old.push(v);
                            } else {
                                b.new.push(v);
                            }
                        }
                    }
                }
            }
            b
        })
        .collect()
}

fn shown(v: &str) -> String {
    let v = v.strip_suffix('\n').unwrap_or(v);
    let v = v.strip_suffix('\r').unwrap_or(v);
    if v.len() > MAX_SHOWN_LINE && v.chars().count() > MAX_SHOWN_LINE {
        format!("{}…", v.chars().take(MAX_SHOWN_LINE).collect::<String>())
    } else {
        v.to_string()
    }
}

/// Diferencias por líneas con `CONTEXT` líneas alrededor de cada cambio.
pub fn diff(before: &str, after: &str) -> Vec<Hunk> {
    let diff = TextDiff::configure().timeout(Duration::from_secs(2)).diff_lines(before, after);
    diff.grouped_ops(CONTEXT)
        .iter()
        .filter(|group| !group.is_empty())
        .map(|group| {
            let (first, last) = (&group[0], &group[group.len() - 1]);
            let old = first.old_range().start..last.old_range().end;
            let new = first.new_range().start..last.new_range().end;
            let mut lines = Vec::new();
            for op in group {
                for ch in diff.iter_changes(op) {
                    let t = match ch.tag() {
                        ChangeTag::Equal => " ",
                        ChangeTag::Delete => "-",
                        ChangeTag::Insert => "+",
                    };
                    lines.push(Line { t, s: shown(ch.value()) });
                }
            }
            // Como `diff -u`: un lado vacío dice la línea anterior.
            let start = |r: &std::ops::Range<usize>| if r.is_empty() { r.start } else { r.start + 1 };
            Hunk { old_start: start(&old), old_lines: old.len(), new_start: start(&new), new_lines: new.len(), lines }
        })
        .collect()
}

/// Líneas agregadas y quitadas, contadas como `lineDelta` del guardián (engine/guard/files.ts): por
/// conteo de líneas, sin contar el salto de línea final. Solo para mostrar «+12 −3».
pub fn line_delta(before: &str, after: &str) -> (i64, i64) {
    let lines = |s: &str| -> Vec<String> {
        if s.is_empty() {
            return Vec::new();
        }
        s.strip_suffix('\n').unwrap_or(s).split('\n').map(String::from).collect()
    };
    let mut left: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    for l in lines(before) {
        *left.entry(l).or_default() += 1;
    }
    let mut added = 0;
    for l in lines(after) {
        match left.get_mut(&l) {
            Some(n) if *n > 0 => *n -= 1,
            _ => added += 1,
        }
    }
    (added, left.values().sum())
}

/// Dónde está `find` dentro de `lines` (a partir de `min`), lo más cerca posible de `expected`.
fn locate(lines: &[&str], find: &[String], expected: usize, min: usize) -> Option<usize> {
    if find.is_empty() || find.len() > lines.len() {
        return None;
    }
    let last = lines.len() - find.len();
    if min > last {
        return None;
    }
    let fits = |p: usize| find.iter().zip(&lines[p..]).all(|(a, b)| a.as_str() == *b);
    let expected = expected.clamp(min, last);
    for d in 0..=(expected - min).max(last - expected) {
        if d <= expected - min && fits(expected - d) {
            return Some(expected - d);
        }
        if d > 0 && expected + d <= last && fits(expected + d) {
            return Some(expected + d);
        }
    }
    None
}

/// Aplica el cambio `before → after` sobre `current` (o lo deshace si `reverse`). `None` si algún
/// bloque no está tal cual en `current` (alguien cambió esa misma parte): nada se aplica a medias.
pub fn apply(current: &str, before: &str, after: &str, reverse: bool) -> Option<String> {
    let (from, to) = if reverse { (after, before) } else { (before, after) };
    if current == from {
        return Some(to.to_string());
    }
    if before == after {
        return Some(current.to_string());
    }
    let lines: Vec<&str> = current.split_inclusive('\n').collect();
    let mut out = String::with_capacity(current.len() + to.len().saturating_sub(from.len()));
    let mut pos = 0usize;
    // Cuánto se corrió el texto en `current` respecto de `from` (lo que otros agregaron o quitaron antes).
    let mut shift: isize = 0;
    for b in blocks(before, after) {
        let (find, put, start) = if reverse { (&b.new, &b.old, b.new_start) } else { (&b.old, &b.new, b.old_start) };
        // Con menos contexto solo si lo que se busca conserva alguna línea propia del cambio; si solo
        // es contexto (agregar o quitar líneas), queda al menos un vecino de cada lado.
        let keep = usize::from(find.len() == b.lead + b.trail);
        let mut found = None;
        let mut tried: Option<(usize, usize)> = None;
        for fuzz in 0..=MAX_FUZZ {
            let cuts = (fuzz.min(b.lead.saturating_sub(keep)), fuzz.min(b.trail.saturating_sub(keep)));
            if tried == Some(cuts) {
                continue; // igual que con el fuzz anterior
            }
            tried = Some(cuts);
            let (cut_lead, cut_trail) = cuts;
            let f = &find[cut_lead..find.len() - cut_trail];
            let expected = (start as isize + cut_lead as isize + shift).max(pos as isize) as usize;
            let Some(at) = locate(&lines, f, expected, pos) else { continue };
            // Sin nada de contexto, solo justo donde estaba (otra línea igual en otro lado no cuenta).
            let bare = cut_lead == b.lead && cut_trail == b.trail;
            if bare && at != expected.clamp(pos, lines.len().saturating_sub(f.len())) {
                continue;
            }
            found = Some((at, cut_lead, cut_trail, f.len()));
            break;
        }
        let (at, cut_lead, cut_trail, len) = found?;
        for l in &lines[pos..at] {
            out.push_str(l);
        }
        for l in &put[cut_lead..put.len() - cut_trail] {
            out.push_str(l);
        }
        pos = at + len;
        shift = at as isize - (start + cut_lead) as isize;
    }
    for l in &lines[pos..] {
        out.push_str(l);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(lines: &[&str]) -> String {
        lines.iter().map(|l| format!("{l}\n")).collect()
    }

    fn numbered(n: usize) -> Vec<String> {
        (1..=n).map(|i| format!("línea {i}")).collect()
    }

    fn join(v: &[String]) -> String {
        v.iter().map(|l| format!("{l}\n")).collect()
    }

    #[test]
    fn diferencias_con_contexto() {
        let before = join(&numbered(10));
        let mut v = numbered(10);
        v[4] = "línea 5 cambiada".into();
        let after = join(&v);
        let h = diff(&before, &after);
        assert_eq!(h.len(), 1);
        assert_eq!((h[0].old_start, h[0].old_lines, h[0].new_start, h[0].new_lines), (2, 7, 2, 7));
        let marks: String = h[0].lines.iter().map(|l| l.t).collect();
        assert_eq!(marks, "   -+   ");
        assert_eq!(h[0].lines[3].s, "línea 5");
        assert_eq!(h[0].lines[4].s, "línea 5 cambiada");
        assert!(diff(&before, &before).is_empty());
        // Archivo nuevo: todo agregado, el lado de antes vacío.
        let h = diff("", "a\nb\n");
        assert_eq!((h[0].old_start, h[0].old_lines, h[0].new_start, h[0].new_lines), (0, 0, 1, 2));
    }

    #[test]
    fn deshacer_y_rehacer_sin_otros_cambios() {
        let before = text(&["a", "b", "c"]);
        let after = text(&["a", "B", "c", "d"]);
        assert_eq!(apply(&after, &before, &after, true).as_deref(), Some(before.as_str()));
        assert_eq!(apply(&before, &before, &after, false).as_deref(), Some(after.as_str()));
    }

    #[test]
    fn deshace_aunque_otro_cambio_otra_parte_despues() {
        // Mi cambio: la línea 15. Después otra tarea agregó dos líneas arriba y cambió la 40.
        let before = join(&numbered(50));
        let mut mine = numbered(50);
        mine[14] = "línea 15 (mía)".into();
        let after = join(&mine);
        let mut theirs = mine.clone();
        theirs[39] = "línea 40 (de otra tarea)".into();
        theirs.insert(0, "nueva 2".into());
        theirs.insert(0, "nueva 1".into());
        let current = join(&theirs);
        let undone = apply(&current, &before, &after, true).expect("se deshace solo lo mío");
        let mut expected = numbered(50);
        expected[39] = "línea 40 (de otra tarea)".into();
        expected.insert(0, "nueva 2".into());
        expected.insert(0, "nueva 1".into());
        assert_eq!(undone, join(&expected));
        // Y se puede volver a aplicar encima.
        assert_eq!(apply(&undone, &before, &after, false), Some(current));
    }

    #[test]
    fn si_cambiaron_la_misma_parte_no_toca_nada() {
        let before = text(&["a", "b", "c", "d", "e"]);
        let after = text(&["a", "b", "C", "d", "e"]);
        let current = text(&["a", "b", "C!", "d", "e"]);
        assert_eq!(apply(&current, &before, &after, true), None);
        // Si cambiaron la de al lado (su contexto), con menos contexto sí se encuentra.
        let current = text(&["a", "B", "C", "d", "e"]);
        assert_eq!(apply(&current, &before, &after, true), Some(text(&["a", "B", "c", "d", "e"])));
    }

    #[test]
    fn sin_contexto_solo_donde_estaba() {
        // Archivo corto: cambié la «x» del medio; otro cambió los vecinos (todo mi contexto).
        let before = text(&["x", "q", "x", "r", "s"]);
        let after = text(&["x", "q", "X", "r", "s"]);
        // Mi «X» sigue en su lugar: se deshace aunque no quede contexto.
        assert_eq!(apply(&text(&["x", "Q", "X", "R", "s"]), &before, &after, true), Some(text(&["x", "Q", "x", "R", "s"])));
        // Volver a aplicarlo: su «x» ya no está en su lugar y la única otra «x» es la primera línea.
        // Sin contexto no se adivina (antes se habría cambiado la línea equivocada).
        assert_eq!(apply(&text(&["x", "Q", "nueva", "R", "s"]), &before, &after, false), None);
        // Con tres líneas de contexto de cada lado, siempre queda al menos una (como `patch`).
        let before = text(&["a", "b", "c", "x", "d", "e", "f"]);
        let after = text(&["a", "b", "c", "X", "d", "e", "f"]);
        assert_eq!(apply(&text(&["A", "B", "C", "X", "D", "E", "F"]), &before, &after, true), None);
    }

    #[test]
    fn varios_bloques_y_corrimientos() {
        let before = join(&numbered(60));
        let mut mine = numbered(60);
        mine[5] = "seis".into();
        mine.insert(30, "insertada".into());
        mine.remove(50);
        let after = join(&mine);
        // Otra tarea agregó 3 líneas entre mis bloques.
        let mut theirs = mine.clone();
        for k in 0..3 {
            theirs.insert(20 + k, format!("ajena {k}"));
        }
        let current = join(&theirs);
        let undone = apply(&current, &before, &after, true).unwrap();
        let mut expected = numbered(60);
        for k in 0..3 {
            expected.insert(20 + k, format!("ajena {k}"));
        }
        assert_eq!(undone, join(&expected));
    }

    #[test]
    fn crlf_y_ultima_linea_sin_salto() {
        let before = "uno\r\ndos\r\ntres";
        let after = "uno\r\nDOS\r\ntres";
        assert_eq!(apply(after, before, after, true).as_deref(), Some(before));
        // Con algo agregado al principio por otro: se respeta el \r\n de cada línea.
        let current = "cero\r\nuno\r\nDOS\r\ntres";
        assert_eq!(apply(current, before, after, true).as_deref(), Some("cero\r\nuno\r\ndos\r\ntres"));
    }

    #[test]
    fn agregar_al_final_y_deshacerlo() {
        let before = text(&["a", "b"]);
        let after = text(&["a", "b", "c"]);
        let current = text(&["x", "a", "b", "c"]);
        assert_eq!(apply(&current, &before, &after, true), Some(text(&["x", "a", "b"])));
    }

    #[test]
    fn bloques_repetidos_elige_el_mas_cercano() {
        // El mismo bloque de 7 líneas aparece dos veces; mi cambio fue en la segunda aparición.
        let rep = ["r1", "r2", "r3", "r4", "r5", "r6", "r7"];
        let mut before_v: Vec<&str> = rep.to_vec();
        before_v.push("separador");
        before_v.extend(rep);
        let mut after_v = before_v.clone();
        after_v[11] = "R4"; // la r4 de la segunda aparición
        let (before, after) = (text(&before_v), text(&after_v));
        // Volver a aplicarlo con una línea agregada arriba: el lado de antes está DOS veces; va a la
        // segunda (la más cercana a donde estaba), no a la primera.
        let current = format!("nueva\n{before}");
        assert_eq!(apply(&current, &before, &after, false), Some(format!("nueva\n{after}")));
        assert_eq!(apply(&format!("nueva\n{after}"), &before, &after, true), Some(current));
    }

    #[test]
    fn archivo_vaciado() {
        let before = text(&["a", "b"]);
        assert_eq!(apply("", &before, "", true).as_deref(), Some(before.as_str()));
        // Vaciado y luego alguien escribió algo: no se puede saber dónde iba.
        assert_eq!(apply("otra cosa\n", &before, "", true), None);
    }

    #[test]
    fn lineas_vecinas_cambiadas_por_otro() {
        // Mi cambio: «dos». Después otro cambió «tres», la línea de al lado (era mi contexto).
        let before = text(&["# Plan", "", "- uno", "- dos", "- tres"]);
        let after = text(&["# Plan", "", "- uno", "- DOS", "- tres"]);
        let theirs = text(&["# Plan", "", "- uno", "- DOS", "- TRES"]);
        assert_eq!(apply(&theirs, &before, &after, true), Some(text(&["# Plan", "", "- uno", "- dos", "- TRES"])));
        // Y al revés: volver a aplicarlo sobre lo del otro.
        let undone = text(&["# Plan", "", "- uno", "- dos", "- TRES"]);
        assert_eq!(apply(&undone, &before, &after, false), Some(theirs));
    }

    #[test]
    fn sin_contexto_suficiente_no_adivina() {
        // Yo agregué X entre b y c. Sin X, deshacer no debe «encontrarlo» con menos contexto.
        let before = text(&["a", "b", "c"]);
        let after = text(&["a", "b", "X", "c"]);
        assert_eq!(apply(&before, &before, &after, true), None, "no está: deshacerlo no hace nada (el estado lo ve por el hash)");
        let other = text(&["z", "a", "b", "c"]);
        assert_eq!(apply(&other, &before, &after, true), None, "X no está: no hay nada que quitar");
        // Agregar X con su vecino de abajo cambiado por otro: no se sabe si va ahí.
        let before = text(&["a", "b", "c", "d"]);
        let after = text(&["a", "b", "X", "c", "d"]);
        assert_eq!(apply(&text(&["a", "b", "C", "d"]), &before, &after, false), None);
        // Quitar una línea: deshacerlo (volverla a poner) exige sus dos vecinos juntos.
        let before = text(&["a", "b", "X", "c", "d"]);
        let after = text(&["a", "b", "c", "d"]);
        assert_eq!(apply(&text(&["a", "b", "nueva", "c", "d"]), &before, &after, true), None);
    }

    #[test]
    fn lineas_agregadas_y_quitadas_como_el_guardian() {
        assert_eq!(line_delta("a\nb\nc\n", "a\nB\nc\nd\n"), (2, 1));
        assert_eq!(line_delta("", "a\nb\n"), (2, 0));
        assert_eq!(line_delta("a\n", "a"), (0, 0), "el salto de línea final no cuenta");
    }
}
