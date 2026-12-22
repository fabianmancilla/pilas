//! Horarios de las rutinas (F3.2): una frase en español («cada lunes a las 9», «de lunes a viernes
//! 8:30», «cada 2 horas», «el día 1 de cada mes») → cron de 5 campos en hora local, más cómo lo
//! entendió Pilas en palabras y avisos (hora ambigua, palabras que no usó). Intérprete local, sin
//! modelo ni red; un cron escrito tal cual también vale. Las fechas las calcula `croner`, el mismo
//! que usa el programador (scheduler.rs).

use std::collections::BTreeSet;

use chrono::{DateTime, Local};
use croner::{
    parser::{CronParser, Seconds},
    Cron,
};
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    /// Cron de 5 campos (minuto hora día-del-mes mes día-de-la-semana), hora local.
    pub cron: String,
    /// Cómo lo entendió Pilas («de lunes a viernes a las 8:30»).
    pub text: String,
    /// Aviso que no impide guardar: hora ambigua, palabras que no usó, valores supuestos.
    pub hint: Option<String>,
}

const EXAMPLES: &str = "Prueba: «cada lunes a las 9», «de lunes a viernes 8:30», «cada 2 horas», «el día 1 de cada mes».";

pub fn parse_cron(expr: &str) -> Result<Cron, String> {
    CronParser::builder()
        .seconds(Seconds::Disallowed)
        .build()
        .parse(expr.trim())
        .map_err(|e| format!("horario inválido: {e}"))
}

/// Las próximas `n` fechas estrictamente después de `after`.
pub fn next_times(cron: &str, after: DateTime<Local>, n: usize) -> Result<Vec<DateTime<Local>>, String> {
    let c = parse_cron(cron)?;
    let mut out = Vec::with_capacity(n);
    let mut t = after;
    for _ in 0..n {
        t = c.find_next_occurrence(&t, false).map_err(|e| format!("sin próximas fechas: {e}"))?;
        out.push(t);
    }
    Ok(out)
}

/// La próxima corrida después de `after_ms` (milisegundos Unix), en milisegundos.
pub fn next_after_ms(cron: &str, after_ms: i64) -> Option<i64> {
    let after = DateTime::from_timestamp_millis(after_ms)?.with_timezone(&Local);
    next_times(cron, after, 1).ok()?.first().map(|t| t.timestamp_millis())
}

// ─────────────────────────── Fechas en palabras ───────────────────────────

const DAY_NAMES: [&str; 7] = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const DAY_SHORT: [&str; 7] = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
const MONTH_SHORT: [&str; 12] = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

/// «lun 15 dic 09:00» (para títulos y mensajes).
pub fn short_date(t: &DateTime<Local>) -> String {
    use chrono::{Datelike, Timelike};
    format!(
        "{} {} {} {:02}:{:02}",
        DAY_SHORT[t.weekday().num_days_from_sunday() as usize],
        t.day(),
        MONTH_SHORT[t.month0() as usize],
        t.hour(),
        t.minute()
    )
}

pub fn short_date_ms(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms).map(|t| short_date(&t.with_timezone(&Local))).unwrap_or_default()
}

// ─────────────────────────── Intérprete ───────────────────────────

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    W(String),
    N(u32),
    /// Hora con minutos escrita así: 9:30, 09:30, 9.30.
    T(u32, u32),
    Comma,
}

fn fold(c: char) -> char {
    match c {
        'á' | 'à' | 'ä' => 'a',
        'é' | 'è' | 'ë' => 'e',
        'í' | 'ì' | 'ï' => 'i',
        'ó' | 'ò' | 'ö' => 'o',
        'ú' | 'ù' | 'ü' => 'u',
        'ñ' => 'n',
        c => c,
    }
}

fn number_word(w: &str) -> Option<u32> {
    Some(match w {
        "dos" => 2,
        "tres" => 3,
        "cuatro" => 4,
        "cinco" => 5,
        "seis" => 6,
        "siete" => 7,
        "ocho" => 8,
        "nueve" => 9,
        "diez" => 10,
        "once" => 11,
        "doce" => 12,
        "quince" => 15,
        "veinte" => 20,
        "treinta" => 30,
        _ => return None,
    })
}

fn ordinal_word(n: u32) -> &'static str {
    match n {
        1 => "primer",
        2 => "segundo",
        3 => "tercer",
        4 => "cuarto",
        _ => "quinto",
    }
}

fn tokenize(input: &str) -> Vec<Tok> {
    let mut s: String = input.to_lowercase().chars().map(fold).collect();
    for (from, to) in [("a. m.", " am "), ("p. m.", " pm "), ("a.m.", " am "), ("p.m.", " pm "), ("a.m", " am "), ("p.m", " pm ")] {
        s = s.replace(from, to);
    }
    let mut clean = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            ',' | ';' => clean.push_str(" , "),
            c if c.is_alphanumeric() || c == ':' || c == '.' => clean.push(c),
            _ => clean.push(' '),
        }
    }
    let mut out = Vec::new();
    for piece in clean.split_whitespace() {
        let piece = piece.trim_matches('.');
        if piece.is_empty() {
            continue;
        }
        if piece == "," {
            out.push(Tok::Comma);
            continue;
        }
        // 9:30 · 09:30 · 9.30
        if let Some((h, m)) = piece.split_once(|c| c == ':' || c == '.') {
            if let (Ok(h), Ok(m)) = (h.parse::<u32>(), m.parse::<u32>()) {
                if h < 24 && m < 60 && m.to_string().len() <= 2 {
                    out.push(Tok::T(h, m));
                    continue;
                }
            }
        }
        let digits: String = piece.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            let n: u32 = digits.parse().unwrap_or(u32::MAX);
            let rest = &piece[digits.len()..];
            match rest {
                "" => out.push(Tok::N(n)),
                // 1er, 1ro, 2do, 3er, 4to… = ordinal
                "er" | "ro" | "o" | "do" | "to" | "vo" | "no" | "mo" | "a" => out.push(Tok::W(ordinal_word(n).into())),
                // 9am, 18h, 18hrs
                _ => {
                    out.push(Tok::N(n));
                    out.push(Tok::W(rest.into()));
                }
            }
            continue;
        }
        let w = piece.replace('.', "");
        match number_word(&w) {
            Some(n) => out.push(Tok::N(n)),
            None => out.push(Tok::W(w)),
        }
    }
    out
}

fn day_of(w: &str) -> Option<u32> {
    Some(match w {
        "domingo" | "domingos" | "dom" => 0,
        "lunes" | "lun" => 1,
        "martes" | "mar" => 2,
        "miercoles" | "mie" | "mier" | "mi" => 3,
        "jueves" | "jue" => 4,
        "viernes" | "vie" => 5,
        "sabado" | "sabados" | "sab" => 6,
        _ => return None,
    })
}

/// Palabras de relleno: no cuentan como «no entendí».
const FILLER: &[&str] = &[
    "a", "al", "las", "la", "los", "el", "lo", "de", "del", "y", "e", "o", "en", "cada", "todos", "todas", "todo", "toda",
    "por", "que", "corre", "correr", "ejecuta", "ejecutar", "ejecutala", "hazlo", "haz", "hacerlo", "repite", "repetir", "rutina",
    "punto", "partir", "empezando", "comenzando", "solo", "nada", "mas", "hrs", "hr", "hs", "h", "horas", "hora", "semana",
    "dia", "dias", "mes", "vez", "veces", "una", "un", "uno",
];

#[derive(Default, Debug)]
struct Parsed {
    every_min: Option<u32>,
    every_hour: Option<u32>,
    every_day: Option<u32>,
    every_month: Option<u32>,
    window: Option<((u32, u32), u32)>,
    dow: BTreeSet<u32>,
    /// `1#1` (primer lunes), `5#L` (último viernes).
    dow_nth: Option<(u32, Option<u32>)>,
    dom: BTreeSet<u32>,
    dom_last: bool,
    daily: bool,
    weekly: bool,
    monthly: bool,
    times: Vec<(u32, u32)>,
    ambiguous: Option<u32>,
    one_off: bool,
}

struct Scan {
    t: Vec<Tok>,
    used: Vec<bool>,
}

impl Scan {
    fn w(&self, i: usize) -> Option<&str> {
        match self.t.get(i) {
            Some(Tok::W(w)) if !self.used[i] => Some(w.as_str()),
            _ => None,
        }
    }
    fn is(&self, i: usize, words: &[&str]) -> bool {
        self.w(i).is_some_and(|w| words.contains(&w))
    }
    fn n(&self, i: usize) -> Option<u32> {
        match self.t.get(i) {
            Some(Tok::N(n)) if !self.used[i] => Some(*n),
            _ => None,
        }
    }
    fn comma(&self, i: usize) -> bool {
        matches!(self.t.get(i), Some(Tok::Comma)) && !self.used[i]
    }
    fn mark(&mut self, from: usize, to: usize) {
        for i in from..to.min(self.used.len()) {
            self.used[i] = true;
        }
    }
    fn len(&self) -> usize {
        self.t.len()
    }
    /// «de cada mes» · «del mes» · «cada mes» · «al mes» · «de mes» a partir de `i`: cuántos tokens.
    fn month_suffix(&self, i: usize) -> usize {
        if self.is(i, &["de", "del", "al", "por"]) {
            if self.is(i + 1, &["cada"]) && self.is(i + 2, &["mes"]) {
                return 3;
            }
            if self.is(i + 1, &["mes"]) {
                return 2;
            }
        }
        if self.is(i, &["cada"]) && self.is(i + 1, &["mes"]) {
            return 2;
        }
        0
    }

    /// Una hora en `i`: `9`, `9:30`, `una`, `mediodia`. Devuelve ((h, m), tokens, ¿llevaba minutos?).
    fn hour_at(&self, i: usize) -> Option<((u32, u32), usize, bool)> {
        match self.t.get(i) {
            Some(Tok::T(h, m)) if !self.used[i] => Some(((*h, *m), 1, true)),
            Some(Tok::N(h)) if !self.used[i] && *h < 24 => Some(((*h, 0), 1, false)),
            Some(Tok::W(w)) if !self.used[i] && (w == "una" || w == "uno") => Some(((1, 0), 1, false)),
            Some(Tok::W(w)) if !self.used[i] && w == "mediodia" => Some(((12, 0), 1, true)),
            Some(Tok::W(w)) if !self.used[i] && w == "medianoche" => Some(((0, 0), 1, true)),
            _ => None,
        }
    }

    /// Minutos y «de la tarde» después de una hora. Devuelve ((h, m), tokens, ¿calificada?).
    fn hour_tail(&self, i: usize, (mut h, mut m): (u32, u32), had_minutes: bool) -> ((u32, u32), usize, bool) {
        let mut k = i;
        if !had_minutes {
            if self.is(k, &["y"]) && self.is(k + 1, &["media"]) {
                m = 30;
                k += 2;
            } else if self.is(k, &["y"]) && self.is(k + 1, &["cuarto"]) {
                m = 15;
                k += 2;
            } else if self.is(k, &["menos"]) && self.is(k + 1, &["cuarto"]) {
                h = (h + 23) % 24;
                m = 45;
                k += 2;
            } else if self.is(k, &["y"]) && self.n(k + 1).is_some_and(|n| n > 0 && n < 60) && !self.is(k + 2, &["de", "del"]) {
                // «a las 9 y 15» = 9:15 (para dos horas: «a las 9 y a las 15»)
                m = self.n(k + 1).unwrap_or(0);
                k += 2;
            }
        }
        if self.is(k, &["en"]) && self.is(k + 1, &["punto"]) {
            k += 2;
        }
        let mut qualified = false;
        let pm = |h: u32| if h < 12 { h + 12 } else { h };
        if self.is(k, &["am"]) {
            h = if h == 12 { 0 } else { h };
            k += 1;
            qualified = true;
        } else if self.is(k, &["pm"]) {
            h = pm(h);
            k += 1;
            qualified = true;
        } else if self.is(k, &["hrs", "hr", "hs", "h", "horas"]) {
            k += 1;
            qualified = true;
        } else if self.is(k, &["de", "en", "por"]) && self.is(k + 1, &["la"]) {
            match self.w(k + 2) {
                Some("manana" | "madrugada") => {
                    h = if h == 12 { 0 } else { h };
                    k += 3;
                    qualified = true;
                }
                Some("tarde") => {
                    h = pm(h);
                    k += 3;
                    qualified = true;
                }
                Some("noche") => {
                    h = if h == 12 { 0 } else { pm(h) };
                    k += 3;
                    qualified = true;
                }
                _ => {}
            }
        }
        ((h, m), k - i, qualified)
    }
}

fn err_unknown() -> String {
    format!("No entendí el horario. {EXAMPLES}")
}

/// Frase en español (o cron de 5 campos) → horario.
pub fn interpret(input: &str) -> Result<Schedule, String> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err(format!("Escribe cuándo. {EXAMPLES}"));
    }
    if looks_like_cron(raw) {
        // «9 pm lunes y jueves» también tiene 5 palabras: si no es un cron válido y no trae `*` o `/`,
        // se interpreta como frase.
        match parse_cron(raw) {
            Ok(_) => {
                let cron = raw.split_whitespace().collect::<Vec<_>>().join(" ");
                return Ok(Schedule { text: format!("según el cron «{cron}»"), cron, hint: None });
            }
            Err(e) if raw.contains('*') || raw.contains('/') => return Err(e),
            Err(_) => {}
        }
    }
    let mut s = Scan { used: vec![false; 0], t: tokenize(raw) };
    s.used = vec![false; s.len()];
    let mut p = Parsed::default();
    let mut hints: Vec<String> = Vec::new();

    // Una sola vez (no es una rutina).
    for i in 0..s.len() {
        let after_la = i >= 1 && s.is(i - 1, &["la"]);
        if s.is(i, &["hoy", "pasado"])
            || (s.is(i, &["manana"]) && !after_la)
            || s.w(i).is_some_and(|w| MONTHS.contains(&w)) && !(i >= 1 && s.is(i - 1, &["cada"]))
        {
            p.one_off = true;
        }
    }
    if p.one_off {
        return Err("Las rutinas se repiten («cada lunes», «diario»…). Para una sola vez, crea una tarea con fecha.".into());
    }

    // Palabras compuestas.
    for i in 0..s.len() {
        if s.is(i, &["medio"]) && s.is(i + 1, &["dia"]) {
            s.t[i] = Tok::W("mediodia".into());
            s.used[i + 1] = true;
        }
        if s.is(i, &["media"]) && s.is(i + 1, &["noche"]) {
            s.t[i] = Tok::W("medianoche".into());
            s.used[i + 1] = true;
        }
    }

    // «una vez al mes / a la semana / al día»
    for i in 0..s.len() {
        if s.is(i, &["una", "un"]) && s.is(i + 1, &["vez"]) {
            let k = i + 2;
            let (span, what) = if s.is(k, &["al", "por"]) && s.is(k + 1, &["mes"]) {
                (4, 'm')
            } else if s.is(k, &["a", "por"]) && s.is(k + 1, &["la"]) && s.is(k + 2, &["semana"]) {
                (5, 'w')
            } else if s.is(k, &["por"]) && s.is(k + 1, &["semana"]) {
                (4, 'w')
            } else if s.is(k, &["al", "por"]) && s.is(k + 1, &["dia"]) {
                (4, 'd')
            } else {
                (0, ' ')
            };
            match what {
                'm' => p.monthly = true,
                'w' => p.weekly = true,
                'd' => p.daily = true,
                _ => {}
            }
            s.mark(i, i + span);
        }
    }

    // Intervalos: «cada 2 horas», «cada media hora», «cada 15 min», «cada 3 días», «cada mes».
    for i in 0..s.len() {
        if !s.is(i, &["cada"]) {
            continue;
        }
        let (n, k) = if s.is(i + 1, &["media"]) && s.is(i + 2, &["hora"]) {
            p.every_min = Some(30);
            s.mark(i, i + 3);
            continue;
        } else if let Some(n) = s.n(i + 1) {
            (n, i + 2)
        } else if s.is(i + 1, &["un", "una"]) {
            (1, i + 2)
        } else {
            (1, i + 1)
        };
        let explicit = k > i + 1;
        // «el 15 de cada mes»: ese «cada mes» es del día del mes (se ve abajo), no un intervalo.
        if !explicit && s.is(k, &["mes"]) && i >= 1 && s.is(i - 1, &["de", "del"]) {
            continue;
        }
        match s.w(k) {
            Some("minuto" | "minutos" | "min" | "mins" | "m") => p.every_min = Some(n),
            Some("hora" | "horas" | "hr" | "hrs" | "h" | "hs") => p.every_hour = Some(n),
            Some("dia" | "dias") if n == 1 => p.daily = true,
            Some("dia" | "dias") => p.every_day = Some(n),
            Some("semana" | "semanas") if n == 1 => p.weekly = true,
            Some("semana" | "semanas") => {
                return Err(format!("«Cada {n} semanas» no se puede con un horario fijo. Usa «los días 1 y 15» o un día de la semana."))
            }
            Some("mes" | "meses") if n == 1 => p.monthly = true,
            Some("mes" | "meses") if n <= 12 => p.every_month = Some(n),
            Some("quincena") => {
                p.dom.extend([1, 15]);
            }
            _ => {
                if explicit {
                    // «cada 2» sin unidad
                    return Err(format!("«cada {n}» ¿qué? Escribe «cada {n} horas» o «cada {n} minutos»."));
                }
                continue;
            }
        }
        s.mark(i, k + 1);
    }

    // Ventana de horas para los intervalos: «de 9 a 18», «entre las 9 y las 18», «desde las 8»,
    // «a partir de las 7», «hasta las 20».
    for i in 0..s.len() {
        if !s.is(i, &["de", "desde", "entre", "hasta"]) {
            continue;
        }
        let from = s.is(i, &["desde"]) || (s.is(i, &["de"]) && i >= 1 && s.is(i - 1, &["partir"]));
        let until = s.is(i, &["hasta"]);
        let mut k = i + 1;
        if s.is(k, &["las", "la"]) {
            k += 1;
        }
        let Some((start, n1, had1)) = s.hour_at(k) else { continue };
        let (start, n1t, _) = s.hour_tail(k + n1, start, had1);
        let j = k + n1 + n1t;
        if until {
            p.window = Some(((0, 0), start.0));
            s.mark(i, j);
            continue;
        }
        if s.is(j, &["a", "y", "hasta", "al"]) {
            let mut j2 = j + 1;
            if s.is(j2, &["las", "la"]) {
                j2 += 1;
            }
            if let Some((end, n2, had2)) = s.hour_at(j2) {
                let (mut end, n2t, q2) = s.hour_tail(j2 + n2, end, had2);
                if end.0 < start.0 && !q2 && end.0 <= 12 {
                    end.0 += 12; // «de 9 a 6» = hasta las 18
                }
                p.window = Some((start, end.0));
                s.mark(i, j2 + n2 + n2t);
                continue;
            }
        }
        if from {
            p.window = Some((start, 23));
            s.mark(i, j);
        }
    }

    // Mensuales: «el primer lunes», «el último viernes», «el último día», «el primero de cada mes».
    for i in 0..s.len() {
        let nth = match s.w(i) {
            Some("primer" | "primero" | "primera") => Some(1),
            Some("segundo" | "segunda") => Some(2),
            Some("tercer" | "tercero" | "tercera") => Some(3),
            Some("cuarto" | "cuarta") => Some(4),
            Some("quinto" | "quinta") => Some(5),
            Some("ultimo" | "ultima") => None,
            _ => continue,
        };
        if let Some(d) = s.w(i + 1).and_then(day_of) {
            p.dow_nth = Some((d, nth));
            let suf = s.month_suffix(i + 2);
            s.mark(i, i + 2 + suf);
        } else if s.is(i + 1, &["dia"]) {
            match nth {
                None => p.dom_last = true,
                Some(1) => {
                    p.dom.insert(1);
                }
                Some(_) => continue,
            }
            let suf = s.month_suffix(i + 2);
            s.mark(i, i + 2 + suf);
        } else if nth == Some(1) && s.month_suffix(i + 1) > 0 {
            p.dom.insert(1);
            let suf = s.month_suffix(i + 1);
            s.mark(i, i + 1 + suf);
        }
    }

    // Días del mes: «el día 15», «los días 1 y 15», «el 15 de cada mes».
    for i in 0..s.len() {
        let with_word = s.is(i, &["dia", "dias"]);
        let start = if with_word { i + 1 } else { i };
        if s.n(start).is_none() || (!with_word && i >= 1 && s.is(i - 1, &["las", "la", "cada"])) {
            continue;
        }
        let mut days = Vec::new();
        let mut k = start;
        while let Some(n) = s.n(k) {
            days.push(n);
            k += 1;
            if (s.comma(k) || s.is(k, &["y"])) && s.n(k + 1).is_some() {
                k += 1;
            } else {
                break;
            }
        }
        let suf = s.month_suffix(k);
        if !with_word && suf == 0 {
            continue;
        }
        if let Some(bad) = days.iter().find(|d| **d == 0 || **d > 31) {
            return Err(format!("El mes no tiene día {bad}."));
        }
        p.dom.extend(days);
        s.mark(i, k + suf);
    }

    // «… de cada mes» que nadie usó (p. ej. «a las 9 de cada mes»): mensual.
    for i in 0..s.len() {
        if s.is(i, &["cada"]) && s.is(i + 1, &["mes"]) {
            p.monthly = true;
            s.mark(i, i + 2);
        }
    }

    // Grupos de días.
    for i in 0..s.len() {
        let span = if s.is(i, &["entre"]) && s.is(i + 1, &["semana"]) {
            p.dow.extend(1..=5);
            2
        } else if s.is(i, &["dias", "dia"]) && s.is(i + 1, &["habiles", "laborables", "laborales", "habil", "laborable"]) {
            p.dow.extend(1..=5);
            2
        } else if s.is(i, &["dias"]) && s.is(i + 1, &["de"]) && s.is(i + 2, &["semana"]) {
            p.dow.extend(1..=5);
            3
        } else if s.is(i, &["fin", "fines"]) && s.is(i + 1, &["de"]) && s.is(i + 2, &["semana"]) {
            p.dow.extend([0, 6]);
            3
        } else if s.is(i, &["finde", "findes"]) {
            p.dow.extend([0, 6]);
            1
        } else if s.is(i, &["diario", "diaria", "diariamente"]) {
            p.daily = true;
            1
        } else if s.is(i, &["todos", "todo"]) && s.is(i + 1, &["los"]) && s.is(i + 2, &["dias"]) {
            p.daily = true;
            3
        } else if s.is(i, &["semanal", "semanalmente"]) {
            p.weekly = true;
            1
        } else if s.is(i, &["mensual", "mensualmente"]) {
            p.monthly = true;
            1
        } else {
            0
        };
        s.mark(i, i + span);
    }

    // Días de la semana: «de lunes a viernes», «lunes y jueves», «lun, mié y vie».
    let mut i = 0;
    while i < s.len() {
        let Some(d) = s.w(i).and_then(day_of) else {
            i += 1;
            continue;
        };
        if s.is(i + 1, &["a", "al", "hasta"]) {
            if let Some(e) = s.w(i + 2).and_then(day_of) {
                let mut x = d;
                loop {
                    p.dow.insert(x);
                    if x == e {
                        break;
                    }
                    x = (x + 1) % 7;
                }
                s.mark(i, i + 3);
                i += 3;
                continue;
            }
        }
        p.dow.insert(d);
        s.mark(i, i + 1);
        i += 1;
    }

    // Horas: «a las 9», «a la una y media», «9:30», «9 pm», «a las 7 de la tarde», «mediodía».
    let mut i = 0;
    while i < s.len() {
        let mut k = i;
        let lead = s.is(k, &["a", "alas"]);
        if lead {
            k += 1;
            if s.is(k, &["las", "la"]) {
                k += 1;
            }
        }
        let Some((hm, n, had)) = s.hour_at(k) else {
            i += 1;
            continue;
        };
        let is_time_token = matches!(s.t.get(k), Some(Tok::T(..))) || matches!(s.w(k), Some("mediodia" | "medianoche"));
        let (hm2, nt, qualified) = s.hour_tail(k + n, hm, had);
        if !lead && !is_time_token && !qualified {
            i += 1;
            continue; // un número suelto no es una hora
        }
        let minutes_given = had || hm2.1 != 0 || nt > 0 && hm2 != hm;
        if !qualified && !minutes_given && (1..=6).contains(&hm2.0) && !is_time_token {
            p.ambiguous = Some(hm2.0);
        }
        p.times.push(hm2);
        s.mark(i, k + n + nt);
        i = k + n + nt;
        // «a las 9 y a las 18» · «a las 9, 13 y 18»
        while s.comma(i) || s.is(i, &["y", "e"]) {
            let mut j = i + 1;
            if s.is(j, &["a", "alas"]) {
                j += 1;
            }
            if s.is(j, &["las", "la"]) {
                j += 1;
            }
            let Some((h, n, had)) = s.hour_at(j) else { break };
            let (h, nt, _) = s.hour_tail(j + n, h, had);
            p.times.push(h);
            s.mark(i, j + n + nt);
            i = j + n + nt;
        }
    }

    // Lo que no se usó.
    let leftover: Vec<String> = (0..s.len())
        .filter(|&i| !s.used[i])
        .filter_map(|i| match &s.t[i] {
            Tok::W(w) if !FILLER.contains(&w.as_str()) => Some(w.clone()),
            Tok::N(n) => Some(n.to_string()),
            Tok::T(h, m) => Some(format!("{h}:{m:02}")),
            _ => None,
        })
        .collect();
    let recognized = p.every_min.is_some()
        || p.every_hour.is_some()
        || p.every_day.is_some()
        || p.every_month.is_some()
        || !p.dow.is_empty()
        || p.dow_nth.is_some()
        || !p.dom.is_empty()
        || p.dom_last
        || p.daily
        || p.weekly
        || p.monthly
        || !p.times.is_empty();
    if !recognized {
        return Err(err_unknown());
    }

    let sched = build(&mut p, &mut hints)?;
    if !leftover.is_empty() {
        hints.push(format!("No usé: «{}».", leftover.join(" ")));
    }
    parse_cron(&sched.0)?;
    Ok(Schedule { cron: sched.0, text: sched.1, hint: if hints.is_empty() { None } else { Some(hints.join(" ")) } })
}

const MONTHS: &[&str] = &[
    "enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "setiembre", "octubre", "noviembre",
    "diciembre",
];

fn looks_like_cron(raw: &str) -> bool {
    let fields: Vec<&str> = raw.split_whitespace().collect();
    fields.len() == 5
        && fields[0].chars().all(|c| c.is_ascii_digit() || "*/,-".contains(c))
        && fields.iter().all(|f| f.chars().all(|c| c.is_ascii_alphanumeric() || "*/,-?#".contains(c)))
        && fields.iter().any(|f| f.contains('*') || f.chars().any(|c| c.is_ascii_digit()))
}

fn hm(h: u32, m: u32) -> String {
    format!("{h}:{m:02}")
}

fn at_times(times: &[(u32, u32)]) -> String {
    if times.len() == 1 {
        let (h, m) = times[0];
        return match (h, m) {
            (0, 0) => "a medianoche".into(),
            (12, 0) => "a mediodía".into(),
            (1, _) => format!("a la {}", hm(h, m)),
            _ => format!("a las {}", hm(h, m)),
        };
    }
    let list: Vec<String> = times.iter().map(|(h, m)| hm(*h, *m)).collect();
    format!("a las {}", join_y(&list))
}

fn join_y(items: &[String]) -> String {
    match items.len() {
        0 => String::new(),
        1 => items[0].clone(),
        n => format!("{} y {}", items[..n - 1].join(", "), items[n - 1]),
    }
}

/// Días de la semana para cron: rangos donde se puede («1-5», «0,6», «1,3,5»).
fn dow_field(set: &BTreeSet<u32>) -> String {
    let v: Vec<u32> = set.iter().copied().collect();
    let mut parts = Vec::new();
    let mut i = 0;
    while i < v.len() {
        let mut j = i;
        while j + 1 < v.len() && v[j + 1] == v[j] + 1 {
            j += 1;
        }
        if j - i >= 2 {
            parts.push(format!("{}-{}", v[i], v[j]));
        } else {
            for x in &v[i..=j] {
                parts.push(x.to_string());
            }
        }
        i = j + 1;
    }
    parts.join(",")
}

fn dow_text(set: &BTreeSet<u32>) -> String {
    let v: Vec<u32> = set.iter().copied().collect();
    if v.len() == 7 {
        return "todos los días".into();
    }
    if v == [1, 2, 3, 4, 5] {
        return "de lunes a viernes".into();
    }
    if v == [0, 6] {
        return "sábados y domingos".into();
    }
    if v.len() == 1 {
        return format!("cada {}", DAY_NAMES[v[0] as usize]);
    }
    // Rango seguido (lunes a jueves): «de lunes a jueves».
    if v.len() >= 3 && v.windows(2).all(|w| w[1] == w[0] + 1) {
        return format!("de {} a {}", DAY_NAMES[v[0] as usize], DAY_NAMES[v[v.len() - 1] as usize]);
    }
    // Lunes primero (el domingo al final, como se dice).
    let mut order: Vec<u32> = v.iter().copied().filter(|d| *d != 0).collect();
    if v.contains(&0) {
        order.push(0);
    }
    join_y(&order.iter().map(|d| DAY_NAMES[*d as usize].to_string()).collect::<Vec<_>>())
}

fn build(p: &mut Parsed, hints: &mut Vec<String>) -> Result<(String, String), String> {
    let has_dom = !p.dom.is_empty() || p.dom_last;
    if has_dom && (!p.dow.is_empty() || p.dow_nth.is_some()) {
        return Err("Elige días del mes («el día 15») o días de la semana («los lunes»), no los dos.".into());
    }
    if p.dow_nth.is_some() && !p.dow.is_empty() {
        return Err("Elige «el primer lunes» o «los lunes», no los dos.".into());
    }
    let dow = if p.dow.is_empty() { "*".to_string() } else { dow_field(&p.dow) };
    let days_txt = if p.dow.is_empty() { None } else { Some(dow_text(&p.dow)) };
    let window_txt = |w: Option<((u32, u32), u32)>| match w {
        Some(((h1, m1), h2)) => format!(" de {} a {}", hm(h1, m1), hm(h2, 0)),
        None => String::new(),
    };
    let days_suffix = days_txt.as_ref().map(|d| format!(", {d}")).unwrap_or_default();

    if let Some(n) = p.every_min {
        if n == 0 {
            return Err("«Cada 0 minutos» no existe.".into());
        }
        if n >= 60 {
            if n % 60 == 0 {
                p.every_hour = Some(n / 60);
                p.every_min = None;
                return build(p, hints);
            }
            return Err("Para más de una hora, escríbelo en horas («cada 2 horas»).".into());
        }
        if !p.times.is_empty() {
            return Err(format!("«Cada {n} minutos» no lleva hora; para limitarlo escribe «de 9 a 18»."));
        }
        if has_dom || p.dow_nth.is_some() {
            return Err("Para un día del mes, usa una hora («el día 1 a las 9»).".into());
        }
        let min = if n == 1 { "*".to_string() } else { format!("*/{n}") };
        let hour = match p.window {
            Some(((h1, _), h2)) => format!("{h1}-{h2}"),
            None => "*".into(),
        };
        if 60 % n != 0 {
            hints.push(format!("Cada {n} minutos vuelve a empezar en cada hora (…:{:02} → :00).", (59 / n) * n));
        }
        if n < 10 {
            hints.push(format!("Corre {} veces por hora y cada vez usa el modelo.", 60 / n));
        }
        let what = if n == 1 { "cada minuto".to_string() } else { format!("cada {n} minutos") };
        return Ok((format!("{min} {hour} * * {dow}"), format!("{what}{}{days_suffix}", window_txt(p.window))));
    }

    if let Some(n) = p.every_hour {
        if n == 0 {
            return Err("«Cada 0 horas» no existe.".into());
        }
        if n >= 24 {
            if n % 24 == 0 {
                p.every_day = Some(n / 24);
                p.every_hour = None;
                return build(p, hints);
            }
            return Err("Para más de un día, escríbelo en días («cada 2 días»).".into());
        }
        if has_dom || p.dow_nth.is_some() {
            return Err("Para un día del mes, usa una hora («el día 1 a las 9»).".into());
        }
        // «cada 3 horas a partir de las 7» = ventana que empieza a las 7.
        if p.window.is_none() && p.times.len() == 1 {
            p.window = Some((p.times[0], 23));
            p.times.clear();
        }
        if !p.times.is_empty() {
            return Err(format!("«Cada {n} horas» lleva una sola hora de inicio («a partir de las 8»)."));
        }
        let (min, hour, txt) = match p.window {
            Some(((h1, m1), h2)) => {
                let last = h1 + ((h2.saturating_sub(h1)) / n) * n;
                let hour = if n == 1 { format!("{h1}-{h2}") } else { format!("{h1}-{h2}/{n}") };
                (m1, hour, format!(" de {} a {}", hm(h1, m1), hm(last, m1)))
            }
            None => {
                if 24 % n != 0 {
                    hints.push(format!("Cada {n} horas vuelve a empezar a medianoche."));
                }
                (0, if n == 1 { "*".into() } else { format!("*/{n}") }, String::new())
            }
        };
        let what = if n == 1 { "cada hora".to_string() } else { format!("cada {n} horas") };
        return Ok((format!("{min} {hour} * * {dow}"), format!("{what}{txt}{days_suffix}")));
    }

    // Por hora del día.
    if p.window.is_some() {
        return Err("«De 9 a 18» va con un intervalo: «cada hora de 9 a 18».".into());
    }
    if p.times.is_empty() {
        p.times.push((9, 0));
        hints.push("Sin hora: a las 9:00.".into());
    }
    p.times.sort();
    p.times.dedup();
    let minute = p.times[0].1;
    if p.times.iter().any(|t| t.1 != minute) {
        let list: Vec<String> = p.times.iter().map(|(h, m)| hm(*h, *m)).collect();
        return Err(format!("Horas con minutos distintos ({}): haz dos rutinas o usa los mismos minutos.", join_y(&list)));
    }
    let hours: Vec<String> = p.times.iter().map(|t| t.0.to_string()).collect();
    let at = at_times(&p.times);
    if let Some(h) = p.ambiguous.filter(|_| p.times.len() == 1) {
        hints.push(format!("¿Las {h} de la mañana? Si era en la tarde, escribe «{h} de la tarde» o «{}:00».", h + 12));
    }
    let month_field = match p.every_month {
        Some(n) if n > 1 => format!("*/{n}"),
        _ => "*".into(),
    };
    let (dom, dow, days) = if let Some((d, nth)) = p.dow_nth {
        let field = match nth {
            Some(n) => format!("{d}#{n}"),
            None => format!("{d}#L"),
        };
        let ord = match nth {
            Some(n) => ordinal_word(n),
            None => "último",
        };
        ("*".to_string(), field, format!("el {ord} {} de cada mes", DAY_NAMES[d as usize]))
    } else if p.dom_last {
        ("L".to_string(), "*".to_string(), "el último día de cada mes".to_string())
    } else if !p.dom.is_empty() {
        let list: Vec<String> = p.dom.iter().map(|d| d.to_string()).collect();
        let txt = if list.len() == 1 { format!("el día {} de cada mes", list[0]) } else { format!("los días {} de cada mes", join_y(&list)) };
        (list.join(","), "*".to_string(), txt)
    } else if let Some(n) = p.every_day {
        (format!("*/{n}"), "*".to_string(), format!("cada {n} días"))
    } else if !p.dow.is_empty() {
        ("*".to_string(), dow.clone(), days_txt.clone().unwrap_or_default())
    } else if p.weekly {
        hints.push("Sin día: los lunes.".into());
        ("*".to_string(), "1".to_string(), "cada lunes".to_string())
    } else if p.monthly || p.every_month.is_some() {
        hints.push("Sin día: el día 1.".into());
        ("1".to_string(), "*".to_string(), "el día 1 de cada mes".to_string())
    } else {
        ("*".to_string(), "*".to_string(), "todos los días".to_string())
    };
    let days = match p.every_month {
        Some(n) if n > 1 => format!("{}, cada {n} meses", days.trim_end_matches(" de cada mes")),
        _ => days,
    };
    Ok((format!("{minute} {} {dom} {month_field} {dow}", hours.join(",")), format!("{days} {at}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn cron(s: &str) -> String {
        interpret(s).unwrap_or_else(|e| panic!("«{s}»: {e}")).cron
    }

    #[test]
    fn frases_del_plan() {
        let cases = [
            ("cada lunes a las 9", "0 9 * * 1", "cada lunes a las 9:00"),
            ("de lunes a viernes 8:30", "30 8 * * 1-5", "de lunes a viernes a las 8:30"),
            ("cada 2 horas", "0 */2 * * *", "cada 2 horas"),
            ("el día 1 de cada mes", "0 9 1 * *", "el día 1 de cada mes a las 9:00"),
        ];
        for (s, c, t) in cases {
            let r = interpret(s).unwrap();
            assert_eq!(r.cron, c, "«{s}»");
            assert_eq!(r.text, t, "«{s}»");
        }
        assert!(interpret("el día 1 de cada mes").unwrap().hint.unwrap().contains("Sin hora"));
    }

    #[test]
    fn dias_y_horas() {
        let cases = [
            ("diario a las 7:30", "30 7 * * *"),
            ("todos los días a las 18:00", "0 18 * * *"),
            ("lunes y jueves a las 8", "0 8 * * 1,4"),
            ("lun y jue 08:00", "0 8 * * 1,4"),
            ("los viernes a las 5 de la tarde", "0 17 * * 5"),
            ("viernes 17:00", "0 17 * * 5"),
            ("fines de semana a las 10", "0 10 * * 0,6"),
            ("entre semana a las 9", "0 9 * * 1-5"),
            ("días hábiles a las 9:15", "15 9 * * 1-5"),
            ("cada domingo a las 20", "0 20 * * 0"),
            ("sábados a las 11", "0 11 * * 6"),
            ("Lunes, miércoles y viernes a las 7 a.m.", "0 7 * * 1,3,5"),
            ("de martes a jueves 13:00", "0 13 * * 2-4"),
            ("del lunes al viernes a las 9 de la mañana", "0 9 * * 1-5"),
            ("a las 9 y a las 18", "0 9,18 * * *"),
            ("de lunes a viernes a las 8:30 y 18:30", "30 8,18 * * 1-5"),
            ("a las 9 de la noche", "0 21 * * *"),
            ("9 pm", "0 21 * * *"),
            ("9 p.m.", "0 21 * * *"),
            ("a mediodía", "0 12 * * *"),
            ("a medianoche", "0 0 * * *"),
            ("a la una y media de la tarde", "30 13 * * *"),
            ("a las 9 y media", "30 9 * * *"),
            ("a las 9 y cuarto", "15 9 * * *"),
            ("a las 10 menos cuarto", "45 9 * * *"),
            ("cada semana el viernes a las 4 de la tarde", "0 16 * * 5"),
            ("18 hrs de lunes a viernes", "0 18 * * 1-5"),
        ];
        for (s, c) in cases {
            assert_eq!(cron(s), c, "«{s}»");
        }
    }

    #[test]
    fn intervalos() {
        let cases = [
            ("cada hora", "0 * * * *"),
            ("cada 30 minutos", "*/30 * * * *"),
            ("cada 15 min de lunes a viernes", "*/15 * * * 1-5"),
            ("cada media hora de 9 a 18", "*/30 9-18 * * *"),
            ("cada 2 horas de 9 a 18 de lunes a viernes", "0 9-18/2 * * 1-5"),
            ("cada hora entre las 8 y las 20", "0 8-20 * * *"),
            ("cada 3 horas a partir de las 7", "0 7-23/3 * * *"),
            ("cada 2 horas de 9 a 6", "0 9-18/2 * * *"),
            ("cada 120 minutos", "0 */2 * * *"),
            ("cada 3 días a las 10", "0 10 */3 * *"),
            ("cada minuto", "* * * * *"),
        ];
        for (s, c) in cases {
            assert_eq!(cron(s), c, "«{s}»");
        }
        assert_eq!(interpret("cada 2 horas de 9 a 18 de lunes a viernes").unwrap().text, "cada 2 horas de 9:00 a 17:00, de lunes a viernes");
        assert!(interpret("cada 5 minutos").unwrap().hint.unwrap().contains("12 veces"));
    }

    #[test]
    fn mensuales() {
        let cases = [
            ("el último día del mes a las 18:00", "0 18 L * *"),
            ("el primer lunes de cada mes a las 9", "0 9 * * 1#1"),
            ("el último viernes de cada mes", "0 9 * * 5#L"),
            ("los días 1 y 15 a las 10", "0 10 1,15 * *"),
            ("cada mes el día 15 a las 10", "0 10 15 * *"),
            ("el 15 de cada mes a las 8", "0 8 15 * *"),
            ("el primero de cada mes", "0 9 1 * *"),
            ("el 1ro de cada mes a las 7:00", "0 7 1 * *"),
            ("una vez al mes", "0 9 1 * *"),
            ("cada 3 meses", "0 9 1 */3 *"),
            ("cada quincena a las 9", "0 9 1,15 * *"),
        ];
        for (s, c) in cases {
            assert_eq!(cron(s), c, "«{s}»");
        }
        assert_eq!(interpret("el primer lunes de cada mes a las 9").unwrap().text, "el primer lunes de cada mes a las 9:00");
        assert_eq!(interpret("el último día del mes a las 18:00").unwrap().text, "el último día de cada mes a las 18:00");
    }

    /// Las frases que escribe el horario dibujado (src/work/schedule.ts): cada una da el cron del que salió, sin
    /// avisos, y Rust la repite igual. La otra mitad: scripts/ui/horario-test.ts.
    #[test]
    fn lo_que_escribe_el_dibujo() {
        let cases: Vec<(String, String)> = serde_json::from_str(include_str!("../../scripts/ui/horarios.json")).unwrap();
        for (c, phrase) in cases {
            let r = interpret(&phrase).unwrap();
            assert_eq!(r.cron, c, "«{phrase}»");
            assert_eq!(r.hint, None, "«{phrase}»");
            // En un intervalo, Rust dice la última hora que de verdad corre («de 9:00 a 17:00»).
            if !phrase.starts_with("cada ") || phrase.contains(" a ") && !phrase.contains(" de ") {
                assert_eq!(r.text, phrase);
            }
        }
    }

    #[test]
    fn supuestos_y_avisos() {
        let r = interpret("cada semana").unwrap();
        assert_eq!(r.cron, "0 9 * * 1");
        assert!(r.hint.as_deref().unwrap().contains("los lunes"));
        let r = interpret("a las 5").unwrap();
        assert_eq!(r.cron, "0 5 * * *");
        assert!(r.hint.as_deref().unwrap().contains("5 de la tarde"), "{:?}", r.hint);
        assert!(interpret("a las 5 de la tarde").unwrap().hint.is_none());
        assert!(interpret("a las 8:00").unwrap().hint.is_none());
        let r = interpret("cada lunes a las 9 excepto festivos").unwrap();
        assert!(r.hint.as_deref().unwrap().contains("excepto festivos"), "{:?}", r.hint);
    }

    #[test]
    fn errores_claros() {
        for s in ["", "hola", "mañana a las 9", "el 15 de diciembre", "cada 2 semanas", "a las 8:30 y a las 18:00", "el día 15 los lunes", "cada 2"] {
            assert!(interpret(s).is_err(), "«{s}» debió fallar: {:?}", interpret(s));
        }
        assert!(interpret("cada 2 semanas").unwrap_err().contains("semanas"));
    }

    #[test]
    fn cron_tal_cual() {
        assert_eq!(cron("0 9 * * 1"), "0 9 * * 1");
        assert_eq!(cron("*/10  8-18 * * 1-5"), "*/10 8-18 * * 1-5");
        assert!(interpret("0 9 * * 9").is_err());
    }

    #[test]
    fn proximas_fechas() {
        // Martes 8 dic 2026, 10:00 → el lunes siguiente a las 9.
        let after = Local.with_ymd_and_hms(2026, 12, 8, 10, 0, 0).unwrap();
        let next = next_times("0 9 * * 1", after, 3).unwrap();
        assert_eq!(next.len(), 3);
        assert_eq!(short_date(&next[0]), "lun 14 dic 09:00");
        assert_eq!(short_date(&next[2]), "lun 28 dic 09:00");
        // Último día del mes.
        let next = next_times("0 18 L * *", after, 2).unwrap();
        assert_eq!(short_date(&next[0]), "jue 31 dic 18:00");
        assert_eq!(short_date(&next[1]), "dom 31 ene 18:00");
        // Primer lunes del mes.
        let next = next_times("0 9 * * 1#1", after, 1).unwrap();
        assert_eq!(short_date(&next[0]), "lun 4 ene 09:00");
        let ms = after.timestamp_millis();
        assert_eq!(next_after_ms("0 9 * * 1", ms).map(short_date_ms).unwrap(), "lun 14 dic 09:00");
    }
}
