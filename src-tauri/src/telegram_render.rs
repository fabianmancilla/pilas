//! Texto del modelo → mensajes de Telegram (telegram.rs): Markdown y los bloques de Pilas (la misma
//! gramática que engine/lib/blocks-spec.ts) en HTML de Telegram, partidos en mensajes de menos de 4,096
//! caracteres. Puro (las pruebas van abajo). Si Telegram no entiende el resultado, telegram.rs lo manda
//! como texto plano: una respuesta nunca se pierde por el formato. También la parte en oraciones sin marcas
//! (`sentences`), para encontrar la pregunta con que termina (runs.rs › `asked`).

/// Caracteres visibles por mensaje; Telegram corta en 4,096 (se cuenta sin etiquetas).
pub const LIMIT: usize = 3500;
const TYPES: [&str; 6] = ["resultado", "opciones", "comparar", "aviso", "pasos", "datos"];

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Rendered {
    pub html: String,
    /// Lo mismo sin etiquetas: es lo que se manda si Telegram rechaza el HTML.
    pub plain: String,
    /// Las etiquetas de un bloque «:::opciones» que quedó en este mensaje: telegram.rs las hace botones.
    pub options: Vec<Opt>,
}

#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct Opt {
    /// Lo que se manda de vuelta al elegirla (sin «| efecto» ni «(recomendada)»).
    pub label: String,
    /// Lo que pasa si se elige.
    pub hint: String,
    pub rec: bool,
}

/// El texto en mensajes de ≤ `LIMIT` caracteres visibles, cortando entre párrafos (o entre líneas si no
/// queda otra). Vacío = nada que mandar.
pub fn messages(text: &str) -> Vec<Rendered> {
    let mut out: Vec<Rendered> = Vec::new();
    let mut cur = Rendered::default();
    // El trozo anterior cerró un párrafo: este va separado por una línea en blanco.
    let mut ends_para = false;
    for seg in segment(text) {
        let pieces: Vec<(String, bool, Vec<Opt>)> = match seg {
            Seg::Md(s) => atoms(&s, LIMIT).into_iter().map(|(a, brk)| (md(&a), brk, Vec::new())).collect(),
            Seg::Code { lang, body } => atoms(&body, LIMIT)
                .into_iter()
                .map(|(a, brk)| (format!("<pre><code class=\"language-{}\">{}</code></pre>", escape(&lang), escape(&a)), brk, Vec::new()))
                .collect(),
            Seg::Block { ty, title, lines } => match block(&ty, &title, &lines) {
                Some(b) => vec![(b.0, false, b.1)],
                // Un bloque que no valida es texto (igual que en la ventana), con sus marcas.
                None => {
                    let open = if title.trim().is_empty() { format!(":::{ty}") } else { format!(":::{ty} {title}") };
                    atoms(&format!("{open}\n{}\n:::", lines.join("\n")), LIMIT).into_iter().map(|(a, brk)| (md(&a), brk, Vec::new())).collect()
                }
            },
        };
        for (html, brk, options) in pieces {
            let plain = visible(&html);
            if plain.trim().is_empty() {
                continue;
            }
            let sep = if ends_para { 2 } else { 1 };
            if !cur.plain.is_empty() && cur.plain.chars().count() + sep + plain.chars().count() > LIMIT {
                out.push(std::mem::take(&mut cur));
                ends_para = false;
            }
            if !cur.plain.is_empty() {
                for _ in 0..if ends_para { 2 } else { 1 } {
                    cur.html.push('\n');
                    cur.plain.push('\n');
                }
            }
            cur.html.push_str(&html);
            cur.plain.push_str(&plain);
            if !options.is_empty() {
                cur.options = options;
            }
            ends_para = brk;
        }
    }
    if !cur.plain.trim().is_empty() {
        out.push(cur);
    }
    out
}

/// Las opciones del bloque «:::opciones» con que termina el texto, para hacerlas botones. `None` si no termina así o el
/// bloque no valida.
pub fn trailing_options(text: &str) -> Option<Vec<Opt>> {
    options(segment(text).last()?).map(|(_, o)| o)
}

/// La pregunta (sin marcas) y las opciones de un bloque «:::opciones» que valida.
pub fn options(seg: &Seg) -> Option<(String, Vec<Opt>)> {
    match seg {
        Seg::Block { ty: "opciones", title, lines } => block("opciones", title, lines).map(|(_, o)| (visible(&inline(title)), o)),
        _ => None,
    }
}

pub fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Lo que se ve de un HTML ya armado (sin etiquetas, con sus `<`, `>` y `&`): es el texto de repuesto
/// si Telegram rechaza el HTML.
pub fn visible(html: &str) -> String {
    unescape(&strip_tags(html))
}

fn strip_tags(html: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out
}

fn unescape(s: &str) -> String {
    s.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
}

/// Dónde empieza `pat` en `s`, sin distinguir mayúsculas (ASCII): las posiciones valen en `s`.
fn find_ci(s: &str, pat: &str) -> Option<usize> {
    let p = pat.as_bytes();
    s.as_bytes().windows(p.len()).position(|w| w.eq_ignore_ascii_case(p))
}

// ─────────────────────────── Trozos ───────────────────────────

#[derive(Clone, Debug)]
pub enum Seg {
    Md(String),
    Code { lang: String, body: String },
    Block { ty: &'static str, title: String, lines: Vec<String> },
}

/// `:::tipo título` → (tipo, título) si es un bloque conocido.
fn block_open(line: &str) -> Option<(&'static str, String)> {
    let rest = line.trim().strip_prefix(":::")?.trim_start();
    let lower = rest.to_lowercase();
    let ty = TYPES.iter().find(|t| lower.starts_with(*t) && !lower[t.len()..].starts_with(|c: char| c.is_alphanumeric()))?;
    Some((ty, rest[ty.len()..].trim().to_string()))
}

/// El texto en sus trozos: Markdown, cercados de código y bloques de Pilas ya cerrados. Un bloque sin
/// cerrar queda como texto (en Telegram la respuesta ya terminó).
pub fn segment(text: &str) -> Vec<Seg> {
    let mut out = Vec::new();
    let mut md: Vec<&str> = Vec::new();
    let flush = |out: &mut Vec<Seg>, md: &mut Vec<&str>| {
        if md.iter().any(|l| !l.trim().is_empty()) {
            out.push(Seg::Md(md.join("\n")));
        }
        md.clear();
    };
    let lines: Vec<&str> = text.split('\n').collect();
    let mut i = 0;
    while i < lines.len() {
        let t = lines[i].trim();
        if t.starts_with("```") || t.starts_with("~~~") {
            let mark = &t[..3];
            flush(&mut out, &mut md);
            let lang = t[3..].trim().to_string();
            let mut j = i + 1;
            while j < lines.len() && !lines[j].trim().starts_with(mark) {
                j += 1;
            }
            out.push(Seg::Code { lang, body: lines[i + 1..j].join("\n") });
            i = (j + 1).min(lines.len());
            continue;
        }
        if let Some((ty, title)) = block_open(t) {
            if let Some(j) = lines[i + 1..].iter().position(|l| l.trim() == ":::").map(|p| p + i + 1) {
                flush(&mut out, &mut md);
                out.push(Seg::Block { ty, title, lines: lines[i + 1..j].iter().map(|s| s.to_string()).collect() });
                i = j + 1;
                continue;
            }
        }
        md.push(lines[i]);
        i += 1;
    }
    flush(&mut out, &mut md);
    out
}

/// Pedazos de ≤ `limit` caracteres, cada uno con si cerró un párrafo (línea en blanco al final): párrafos
/// enteros; uno más grande, por líneas; una línea más grande, a la fuerza.
fn atoms(s: &str, limit: usize) -> Vec<(String, bool)> {
    if s.chars().count() <= limit {
        return vec![(s.to_string(), ends_para(s))];
    }
    let mut out = Vec::new();
    let mut para = String::new();
    let add = |out: &mut Vec<(String, bool)>, p: &str| {
        if p.trim().is_empty() {
            return;
        }
        if p.chars().count() <= limit {
            out.push((p.to_string(), ends_para(p)));
            return;
        }
        for line in p.split_inclusive('\n') {
            if line.chars().count() <= limit {
                out.push((line.to_string(), ends_para(line)));
            } else {
                let whole = line.trim_end();
                out.extend(whole.chars().collect::<Vec<_>>().chunks(limit).map(|c| (c.iter().collect::<String>(), false)));
            }
        }
    };
    for line in s.split_inclusive('\n') {
        para.push_str(line);
        if line.trim().is_empty() {
            add(&mut out, &para);
            para.clear();
        }
    }
    add(&mut out, &para);
    out
}

/// Si un pedazo termina con una línea en blanco (así se separa del que sigue).
fn ends_para(p: &str) -> bool {
    let tail = &p[p.trim_end().len()..];
    tail.contains('\n') && (tail.matches('\n').count() >= 2 || tail.contains(|c: char| c.is_whitespace() && c != '\n'))
}

// ─────────────────────────── Oraciones ───────────────────────────

/// Una oración de una respuesta, sin marcas.
#[derive(Clone, Debug, PartialEq)]
pub struct Sentence {
    /// Vacía si ahí va código, una tabla o una cita.
    pub text: String,
    /// Texto corrido: ni título, ni renglón de una lista, ni parte de un bloque (salvo lo que dice un «:::aviso»).
    pub prose: bool,
    /// Pregunta algo: su `?` no es de una cita, de código ni de una dirección.
    pub asks: bool,
    /// El número de su párrafo. Una lista es uno solo, aunque haya renglones en blanco entre sus puntos.
    pub para: usize,
}

/// La `?` y la `¿` de una cita o de código, apartadas mientras se busca la que sí pregunta.
const MUTED: [(char, char); 2] = [('?', '\u{E000}'), ('¿', '\u{E001}')];

pub fn sentences(segs: &[Seg]) -> Vec<Sentence> {
    let mut out = Vec::new();
    let mut para = 0;
    let apart = |para| Sentence { text: String::new(), prose: false, asks: false, para };
    for seg in segs {
        para += 1;
        let (md, flows) = match seg {
            Seg::Md(s) => (s.clone(), true),
            Seg::Block { ty, title, lines } => (format!(":::{ty} {title}\n{}", lines.join("\n")), *ty == "aviso"),
            Seg::Code { .. } => {
                out.push(apart(para));
                continue;
            }
        };
        // Un renglón que empieza en minúscula sigue al de antes: venía cortado a cierto ancho.
        let mut lines: Vec<String> = Vec::new();
        for l in md.lines().map(str::trim) {
            match lines.last_mut().filter(|p| !p.is_empty() && l.starts_with(char::is_lowercase)) {
                Some(prev) => *prev = format!("{prev} {l}"),
                None => lines.push(l.to_string()),
            }
        }
        let (mut gap, mut listed) = (false, false);
        for l in &lines {
            if l.is_empty() {
                gap = true;
                continue;
            }
            let item = if is_bullet(l) { Some(strip_bullet(l)) } else { l.split_once(char::is_whitespace).filter(|_| is_num_item(l)).map(|(_, s)| s) };
            para += usize::from(gap && !(listed && item.is_some()));
            (gap, listed) = (false, item.is_some());
            if l.starts_with(['|', '>']) {
                out.push(apart(para));
                continue;
            }
            let title = block_open(l).map(|(_, t)| t).or_else(|| heading(l).map(String::from));
            let prose = flows && title.is_none() && item.is_none();
            let plain = visible(&inline(&mute(title.as_deref().or(item).unwrap_or(l))));
            for s in cut(&plain).into_iter().filter(|s| s.contains(char::is_alphanumeric)) {
                let text = MUTED.iter().fold(s.trim().to_string(), |t, (c, m)| t.replace(*m, &c.to_string()));
                out.push(Sentence { text, prose, asks: asks(s), para });
            }
        }
    }
    out
}

/// Aparta la `?` y la `¿` de lo que va entre comillas o como `código`.
fn mute(line: &str) -> String {
    let mut close = None;
    line.char_indices()
        .map(|(i, c)| {
            if close.is_some() {
                close = close.filter(|q| *q != c);
            } else {
                let pair = match c {
                    '`' | '"' => Some(c),
                    '«' => Some('»'),
                    '“' => Some('”'),
                    _ => None,
                };
                close = pair.filter(|q| line[i + c.len_utf8()..].contains(*q));
            }
            MUTED.iter().find(|(m, _)| close.is_some() && *m == c).map_or(c, |(_, m)| *m)
        })
        .collect()
}

/// Corta donde acaba cada oración. Dentro de «¿…?» no, ni en el punto de una abreviatura (sigue en minúscula).
fn cut(plain: &str) -> Vec<&str> {
    let (mut out, mut from, mut open) = (Vec::new(), 0, false);
    for (i, c) in plain.char_indices() {
        open = c == '¿' || (open && c != '?');
        if open || !c.is_whitespace() {
            continue;
        }
        let said = plain[from..i].trim_end_matches([')', ']', '»', '”', '"', '*', '_']);
        if said.ends_with(['?', '!']) || (said.ends_with(['.', '…']) && !plain[i..].trim_start().starts_with(char::is_lowercase)) {
            out.push(&plain[from..i]);
            from = i;
        }
    }
    out.push(&plain[from..]);
    out
}

/// ¿Acaba preguntando? Puede seguirle un cierre, un emoji o un punto.
fn asks(s: &str) -> bool {
    let end = s.trim_end_matches(|c: char| !c.is_alphanumeric() && c != '?' && !MUTED.iter().any(|(_, m)| *m == c));
    let q = end.trim_end_matches('?');
    let link = !s.contains('¿') && q.split_whitespace().last().is_some_and(|w| w.contains("://"));
    q.len() < end.len() && !link && !q.ends_with(|c: char| c.is_whitespace() || c == '¿' || c == '(')
}

// ─────────────────────────── Markdown ───────────────────────────

/// Un trozo de Markdown (varias líneas) en HTML de Telegram. Lo que no se entiende se deja como texto.
pub fn md(text: &str) -> String {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let l = lines[i];
        let t = l.trim_start();
        if t.is_empty() {
            out.push(String::new());
            i += 1;
        } else if let Some(h) = heading(t) {
            out.push(format!("<b>{}</b>", inline(h)));
            i += 1;
        } else if is_hr(t) {
            out.push("―――――".into());
            i += 1;
        } else if t.starts_with('>') {
            let mut q = Vec::new();
            while i < lines.len() && lines[i].trim_start().starts_with('>') {
                q.push(inline(lines[i].trim_start()[1..].trim_start()));
                i += 1;
            }
            out.push(format!("<blockquote>{}</blockquote>", q.join("\n")));
        } else if t.starts_with('|') {
            let mut rows = Vec::new();
            while i < lines.len() && lines[i].trim_start().starts_with('|') {
                if !is_separator_row(lines[i]) {
                    rows.push(cells(lines[i]));
                }
                i += 1;
            }
            out.push(format!("<pre>{}</pre>", escape(&table(&rows))));
        } else {
            out.push(list_line(l));
            i += 1;
        }
    }
    let mut text = out.join("\n");
    // Ni tres renglones vacíos seguidos, ni al final.
    while text.contains("\n\n\n") {
        text = text.replace("\n\n\n", "\n\n");
    }
    text.trim_end().to_string()
}

/// `# Título` (1 a 6 `#` y un espacio); los `#` del final se quitan. `#esto` no es título.
fn heading(t: &str) -> Option<&str> {
    let n = t.chars().take_while(|c| *c == '#').count();
    if !(1..=6).contains(&n) || !t[n..].starts_with(' ') {
        return None;
    }
    let h = t[n..].trim().trim_end_matches('#').trim();
    (!h.is_empty()).then_some(h)
}

fn is_hr(t: &str) -> bool {
    let t = t.trim_end();
    let Some(first) = t.chars().next() else { return false };
    matches!(first, '-' | '*' | '_') && t.chars().all(|c| c == first || c == ' ') && t.chars().filter(|c| *c == first).count() >= 3
}

/// `| --- | :---: |`
fn is_separator_row(l: &str) -> bool {
    let t = l.trim();
    t.starts_with('|') && t.chars().all(|c| matches!(c, '|' | '-' | ':' | ' ')) && t.contains('-')
}

fn cells(l: &str) -> Vec<String> {
    l.trim().trim_matches('|').split('|').map(|c| c.trim().to_string()).collect()
}

/// Una tabla como texto alineado (adentro de un `<pre>` no hay formato); muy ancha, sin alinear.
fn table(rows: &[Vec<String>]) -> String {
    let cols = rows.iter().map(Vec::len).max().unwrap_or(0);
    if cols == 0 {
        return String::new();
    }
    let w: Vec<usize> = (0..cols).map(|c| rows.iter().map(|r| r.get(c).map(|x| x.chars().count()).unwrap_or(0)).max().unwrap_or(0)).collect();
    let total: usize = w.iter().sum::<usize>() + 3 * cols.saturating_sub(1);
    rows.iter()
        .map(|r| {
            if total > 70 {
                return r.join(" │ ");
            }
            (0..cols).map(|c| format!("{:<w$}", r.get(c).map(String::as_str).unwrap_or(""), w = w[c])).collect::<Vec<_>>().join(" │ ")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Un renglón de texto o de lista: `- ` y `* ` se vuelven `• `, y la sangría de los subniveles se conserva
/// (dos espacios por nivel).
fn list_line(l: &str) -> String {
    let t = l.trim_start();
    let level = ((l.len() - t.len()) / 2).min(4);
    let body = if matches!(t.chars().next(), Some('-' | '*' | '+')) && t[1..].starts_with(' ') { format!("• {}", inline(t[2..].trim_start())) } else { inline(t) };
    format!("{}{}", "  ".repeat(level), body)
}

/// Markdown de una línea → HTML de Telegram: `código`, **negrita**, *cursiva*, ~~tachado~, [enlaces](url) y
/// `\` para anular una marca. Las cursivas con `_` solo entre palabras enteras (`mi_archivo` no cambia).
pub fn inline(s: &str) -> String {
    let c: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    'outer: while i < c.len() {
        let ch = c[i];
        if ch == '\\' && i + 1 < c.len() && "\\`*_{}[]()#+-.!|~>".contains(c[i + 1]) {
            out.push_str(&escape(&c[i + 1].to_string()));
            i += 2;
            continue;
        }
        if ch == '`' {
            let n = run(&c, i, '`');
            if let Some(end) = (i + n..c.len()).find(|&k| c[k] == '`' && run(&c, k, '`') == n) {
                let code: String = c[i + n..end].iter().collect();
                out.push_str(&format!("<code>{}</code>", escape(&code.replace('\n', " "))));
                i = end + n;
                continue;
            }
            out.push('`');
            i += 1;
            continue;
        }
        for (mark, tag) in [("**", 'b'), ("__", 'b'), ("~~", 's')] {
            if starts(&c, i, mark) {
                if let Some(end) = find_mark(&c, i + 2, mark) {
                    let inner: String = c[i + 2..end].iter().collect();
                    if !inner.trim().is_empty() && !inner.starts_with(' ') && !inner.ends_with(' ') {
                        out.push_str(&format!("<{tag}>{}</{tag}>", inline(&inner)));
                        i = end + 2;
                        continue 'outer;
                    }
                }
            }
        }
        if ch == '*' && i + 1 < c.len() && !c[i + 1].is_whitespace() && c[i + 1] != '*' {
            if let Some(k) = (i + 2..c.len()).find(|&k| c[k] == '*' && c[k + 1..].first().map_or(true, |n| *n != '*') && !c[k - 1].is_whitespace()) {
                let inner: String = c[i + 1..k].iter().collect();
                out.push_str(&format!("<i>{}</i>", inline(&inner)));
                i = k + 1;
                continue;
            }
        }
        if ch == '_' && (i == 0 || !(c[i - 1].is_alphanumeric() || c[i - 1] == '_')) && i + 1 < c.len() && !c[i + 1].is_whitespace() {
            if let Some(k) = (i + 2..c.len()).find(|&k| c[k] == '_' && !c[k - 1].is_whitespace() && c[k + 1..].first().map_or(true, |n| !(n.is_alphanumeric() || *n == '_'))) {
                let inner: String = c[i + 1..k].iter().collect();
                out.push_str(&format!("<i>{}</i>", inline(&inner)));
                i = k + 1;
                continue;
            }
        }
        if ch == '!' && starts(&c, i, "![") {
            if let Some((text, url, end)) = link(&c, i + 1) {
                let alt = if text.trim().is_empty() { "imagen".to_string() } else { text };
                out.push_str(&format!("<a href=\"{}\">{}</a>", escape(&url), inline(&alt)));
                i = end;
                continue;
            }
        }
        if ch == '[' {
            if let Some((text, url, end)) = link(&c, i) {
                out.push_str(&format!("<a href=\"{}\">{}</a>", escape(&url), inline(&text)));
                i = end;
                continue;
            }
        }
        out.push_str(&escape(&ch.to_string()));
        i += 1;
    }
    out
}

fn run(c: &[char], i: usize, ch: char) -> usize {
    c[i..].iter().take_while(|x| **x == ch).count()
}

fn starts(c: &[char], i: usize, mark: &str) -> bool {
    mark.chars().enumerate().all(|(n, m)| c.get(i + n) == Some(&m))
}

/// Dónde cierra una marca de dos caracteres (que no sea una de tres).
fn find_mark(c: &[char], from: usize, mark: &str) -> Option<usize> {
    let m: Vec<char> = mark.chars().collect();
    (from..c.len().saturating_sub(1)).find(|&k| c[k] == m[0] && c[k + 1] == m[1] && c.get(k + 2) != Some(&m[0]))
}

/// `[texto](url)` desde el `[`: (texto, url, lo que sigue al `)`). `[t](url "título")` también.
fn link(c: &[char], i: usize) -> Option<(String, String, usize)> {
    let mut depth = 0;
    let mut j = i;
    let close = loop {
        if j >= c.len() {
            return None;
        }
        match c[j] {
            '[' => depth += 1,
            ']' => {
                depth -= 1;
                if depth == 0 {
                    break j;
                }
            }
            _ => {}
        }
        j += 1;
    };
    let text: String = c[i + 1..close].iter().collect();
    if c.get(close + 1) != Some(&'(') {
        return None;
    }
    let end = (close + 2..c.len()).find(|&k| c[k] == ')')?;
    let all: String = c[close + 2..end].iter().collect();
    let (url, rest) = all.split_once(char::is_whitespace).unwrap_or((all.as_str(), ""));
    // Después de la dirección solo puede ir un título entre comillas; si no, no es un enlace.
    if url.is_empty() || url.contains('\n') || (!rest.trim().is_empty() && !rest.trim_start().starts_with('"')) {
        return None;
    }
    Some((text, url.to_string(), end + 1))
}

// ─────────────────────────── Bloques de Pilas ───────────────────────────

enum Parsed {
    Resultado { title: String, facts: Vec<String>, check: String },
    Opciones { q: String, opts: Vec<Opt> },
    Comparar { title: String, head: Vec<String>, rows: Vec<Vec<String>>, rec: Option<usize>, why: String },
    Aviso { tone: String, text: String },
    Pasos { title: String, steps: Vec<String> },
    Datos { title: String, kv: Vec<(String, String)> },
}

fn is_bullet(l: &str) -> bool {
    let t = l.trim_start();
    matches!(t.chars().next(), Some('-' | '•' | '*')) && t[1..].starts_with(char::is_whitespace)
}

fn strip_bullet(l: &str) -> &str {
    l.trim_start()[1..].trim_start()
}

fn is_num_item(l: &str) -> bool {
    let t = l.trim_start();
    let digits = t.chars().take_while(|c| c.is_ascii_digit()).count();
    digits > 0 && (t[digits..].starts_with(". ") || t[digits..].starts_with(") "))
}

/// Lo mismo que `CATALOG[tipo].parse` de la ventana: `None` = no valida (se ve como texto).
fn parse(ty: &str, title: &str, lines: &[String]) -> Option<Parsed> {
    match ty {
        "resultado" => {
            if title.trim().is_empty() {
                return None;
            }
            let facts: Vec<String> = lines.iter().filter(|l| is_bullet(l)).map(|l| strip_bullet(l).trim().to_string()).take(5).collect();
            let check = lines.iter().find(|l| l.trim_start().to_ascii_lowercase().starts_with("comprobar:")).map(|l| l.trim_start()[10..].trim().to_string()).unwrap_or_default();
            Some(Parsed::Resultado { title: title.to_string(), facts, check })
        }
        "opciones" => {
            let opts: Vec<Opt> = lines
                .iter()
                .filter(|l| l.trim_start().starts_with('-'))
                .filter_map(|l| {
                    let t = strip_recommended(l.trim_start()[1..].trim());
                    let (label, hint) = t.split_once('|').map(|(a, b)| (a.trim().to_string(), b.trim().to_string())).unwrap_or((t.trim().to_string(), String::new()));
                    let label = label.strip_prefix("**").and_then(|x| x.strip_suffix("**")).unwrap_or(&label).trim().to_string();
                    (!label.is_empty()).then(|| Opt { label, hint, rec: has_recommended(l) })
                })
                .collect();
            if title.trim().is_empty() || !(2..=4).contains(&opts.len()) {
                return None;
            }
            Some(Parsed::Opciones { q: title.to_string(), opts })
        }
        "comparar" => {
            let rows: Vec<Vec<String>> = lines.iter().filter(|l| l.trim_start().starts_with('|') && !is_separator_row(l)).map(|l| cells(l)).collect();
            if rows.len() < 2 || rows[0].len() < 3 {
                return None;
            }
            let head = rows[0].clone();
            let (rec, why) = match lines.iter().find(|l| l.trim_start().to_ascii_lowercase().starts_with("recomendada:")) {
                Some(r) => {
                    let rest = r.trim_start()[11..].trim();
                    let (n, why) = rest.split_once('|').map(|(a, b)| (a.trim(), b.trim())).unwrap_or((rest, ""));
                    (head.iter().enumerate().skip(1).find(|(_, h)| h.eq_ignore_ascii_case(n) || fold(h) == fold(n)).map(|(i, _)| i), why.to_string())
                }
                None => (None, String::new()),
            };
            Some(Parsed::Comparar { title: title.to_string(), head, rows: rows[1..].to_vec(), rec, why })
        }
        "aviso" => {
            let tone = ["riesgo", "nota", "error"].into_iter().find(|t| title.trim().eq_ignore_ascii_case(t)).map(String::from);
            let mut text = lines.join("\n").trim().to_string();
            if text.is_empty() && tone.is_none() {
                text = title.trim().to_string();
            }
            if text.is_empty() {
                return None;
            }
            Some(Parsed::Aviso { tone: tone.unwrap_or_else(|| "riesgo".into()), text })
        }
        "pasos" => {
            let steps: Vec<String> = lines.iter().filter(|l| is_num_item(l)).map(|l| l.trim_start().split_once(char::is_whitespace).map(|(_, s)| s.trim().to_string()).unwrap_or_default()).take(8).collect();
            if steps.is_empty() {
                return None;
            }
            Some(Parsed::Pasos { title: if title.trim().is_empty() { "Pasos".into() } else { title.trim().to_string() }, steps })
        }
        "datos" => {
            let kv: Vec<(String, String)> = lines
                .iter()
                .filter_map(|l| {
                    let t = if is_bullet(l) { strip_bullet(l) } else { l.trim_start() };
                    let colon = t.find(':')?;
                    let (k, v) = (t[..colon].trim(), t[colon + 1..].trim());
                    ((1..=32).contains(&k.chars().count()) && !v.is_empty()).then(|| (k.to_string(), v.to_string()))
                })
                .take(6)
                .collect();
            if kv.len() < 2 {
                return None;
            }
            Some(Parsed::Datos { title: title.trim().to_string(), kv })
        }
        _ => None,
    }
}

fn has_recommended(t: &str) -> bool {
    find_ci(t, "(recomendada)").is_some() || find_ci(t, "(recomendado)").is_some()
}

fn strip_recommended(t: &str) -> String {
    for m in ["(recomendada)", "(recomendado)"] {
        if let Some(p) = find_ci(t, m) {
            return format!("{} {}", &t[..p], &t[p + m.len()..]).trim().to_string();
        }
    }
    t.to_string()
}

fn fold(s: &str) -> String {
    s.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect()
}

/// El bloque validado en HTML (y las etiquetas si es «:::opciones»).
fn block(ty: &str, title: &str, lines: &[String]) -> Option<(String, Vec<Opt>)> {
    let multiline = |s: &str| s.lines().map(inline).collect::<Vec<_>>().join("\n");
    Some(match parse(ty, title, lines)? {
        Parsed::Resultado { title, facts, check } => {
            let mut h = format!("<b>{}</b>", inline(&title));
            for f in facts {
                h.push_str(&format!("\n• {}", inline(&f)));
            }
            if !check.is_empty() {
                h.push_str(&format!("\n✔ comprobar: {}", inline(&check)));
            }
            (h, Vec::new())
        }
        Parsed::Opciones { q, opts } => {
            let mut h = format!("<b>{}</b>", inline(&q));
            for o in &opts {
                h.push_str(&format!("\n• {}{}{}", inline(&o.label), if o.hint.is_empty() { "" } else { " — " }, inline(&o.hint)));
                if o.rec {
                    h.push_str(" ★");
                }
            }
            (h, opts)
        }
        Parsed::Comparar { title, head, rows, rec, why } => {
            let chosen = rec.and_then(|r| head.get(r).cloned()).unwrap_or_default();
            let mut head = head;
            if let Some(h) = rec.and_then(|r| head.get_mut(r)) {
                *h = format!("★ {h}");
            }
            let mut all = vec![head];
            all.extend(rows);
            let mut h = format!("<b>{}</b>\n<pre>{}</pre>", inline(&title), escape(&table(&all)));
            if rec.is_some() {
                h.push_str(&format!("\n★ Recomendada: <b>{}</b>", inline(&chosen)));
                if !why.is_empty() {
                    h.push_str(&format!(" — {}", inline(&why)));
                }
            }
            (h, Vec::new())
        }
        Parsed::Aviso { tone, text } => {
            let icon = match tone.as_str() {
                "nota" => "ℹ️ nota",
                "error" => "🛑 error",
                _ => "⚠️ riesgo",
            };
            (format!("{icon}: {}", multiline(&text)), Vec::new())
        }
        Parsed::Pasos { title, steps } => {
            let mut h = format!("<b>{}</b>", inline(&title));
            for (i, s) in steps.iter().enumerate() {
                h.push_str(&format!("\n{}. {}", i + 1, inline(s)));
            }
            (h, Vec::new())
        }
        Parsed::Datos { title, kv } => {
            let mut h = if title.is_empty() { String::new() } else { format!("<b>{}</b>\n", inline(&title)) };
            h.push_str(&kv.iter().map(|(k, v)| format!("<b>{}:</b> {}", inline(k), inline(v))).collect::<Vec<_>>().join("\n"));
            (h, Vec::new())
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_marca_lo_basico_y_escapa_html() {
        assert_eq!(inline("hola <b> & adiós"), "hola &lt;b&gt; &amp; adiós");
        assert_eq!(inline("**n** y *c* y __n__ y ~~t~~"), "<b>n</b> y <i>c</i> y <b>n</b> y <s>t</s>");
        assert_eq!(inline("`a < b`"), "<code>a &lt; b</code>");
        assert_eq!(inline("vé [esto](https://x.com/a?b=1&c=2)"), "vé <a href=\"https://x.com/a?b=1&amp;c=2\">esto</a>");
        assert_eq!(inline("[t](https://x.com \"título\")"), "<a href=\"https://x.com\">t</a>");
        assert_eq!(inline("![foto](https://x.com/f.png)"), "<a href=\"https://x.com/f.png\">foto</a>");
        assert_eq!(inline("\\*no\\*"), "*no*");
    }

    #[test]
    fn inline_no_se_pasa_de_la_raya() {
        // Guiones bajos dentro de una palabra no son cursiva; una marca sin cerrar es texto.
        assert_eq!(inline("mi_archivo_y_tuyo"), "mi_archivo_y_tuyo");
        assert_eq!(inline("_sí_ y no_dos"), "<i>sí</i> y no_dos");
        assert_eq!(inline("**abiertas"), "**abiertas");
        assert_eq!(inline("* fallo"), "* fallo");
        assert_eq!(inline("a ** b ** c"), "a ** b ** c");
        assert_eq!(inline("```"), "```");
        assert_eq!(inline("[x](sin url)"), "[x](sin url)");
        assert_eq!(inline("2*3*4"), "2<i>3</i>4");
        assert_eq!(inline("[[x]](https://a)"), "<a href=\"https://a\">[x]</a>");
    }

    #[test]
    fn markdown_por_lineas() {
        assert_eq!(md("# Título ##\nTexto **fuerte**."), "<b>Título</b>\nTexto <b>fuerte</b>.");
        assert_eq!(md("> primera\n> segunda"), "<blockquote>primera\nsegunda</blockquote>");
        assert_eq!(md("a\n---\nb"), "a\n―――――\nb");
        assert_eq!(md("- uno\n  - dos\n1. tres\n    cuatro"), "• uno\n  • dos\n1. tres\n    cuatro");
        assert_eq!(md("#hashtag\n###"), "#hashtag\n###");
        assert_eq!(md("a\n\n\n\nb\n\n"), "a\n\nb");
    }

    #[test]
    fn tablas_y_codigo() {
        let t = md("| | A |\n|---|---|\n| Precio | $1 |");
        assert!(t.starts_with("<pre>") && t.ends_with("</pre>") && t.contains("Precio") && t.contains("│ $1") && !t.contains("---"), "{t}");
        let c = messages("```rust\nlet x = \"<a>\";\n```");
        assert_eq!(c[0].html, "<pre><code class=\"language-rust\">let x = \"&lt;a&gt;\";</code></pre>");
    }

    #[test]
    fn bloques_validos() {
        let r = &messages(":::resultado Listo\n- hecho 1\n- hecho 2\ncomprobar: `npm test`\n:::")[0];
        assert_eq!(r.html, "<b>Listo</b>\n• hecho 1\n• hecho 2\n✔ comprobar: <code>npm test</code>");
        let o = &messages(":::opciones ¿Cuál?\n- **Primera** | va primero\n- Segunda | va después (recomendada)\n:::")[0];
        assert_eq!(
            o.options,
            vec![Opt { label: "Primera".into(), hint: "va primero".into(), rec: false }, Opt { label: "Segunda".into(), hint: "va después".into(), rec: true }]
        );
        assert_eq!(o.html, "<b>¿Cuál?</b>\n• Primera — va primero\n• Segunda — va después ★");
        let a = &messages(":::aviso riesgo\nSin seguro.\n:::")[0];
        assert_eq!(a.html, "⚠️ riesgo: Sin seguro.");
        assert_eq!(&messages(":::aviso Cuidado con el flete\n:::")[0].html, "⚠️ riesgo: Cuidado con el flete");
        let p = &messages(":::pasos Para probarlo\n1. Abre `x`\n2) Cierra\n:::")[0];
        assert_eq!(p.html, "<b>Para probarlo</b>\n1. Abre <code>x</code>\n2. Cierra");
        let d = &messages(":::datos\nCommits: 3\n- Pruebas: 128\n:::")[0];
        assert_eq!(d.html, "<b>Commits:</b> 3\n<b>Pruebas:</b> 128");
        let c = &messages(":::comparar Dos\n| | A | B |\n|---|---|---|\n| Precio | 1 | 2 |\nrecomendada: A | cuesta menos\n:::")[0];
        assert!(c.html.contains("<b>Dos</b>") && c.html.contains("★ A") && c.html.ends_with("★ Recomendada: <b>A</b> — cuesta menos"), "{}", c.html);
    }

    #[test]
    fn lo_que_no_valida_es_texto() {
        // Sin título, sin cerrar o con una sola opción: texto con sus marcas.
        assert_eq!(&messages(":::resultado\n- x\n:::")[0].html, ":::resultado\n• x\n:::");
        assert_eq!(&messages(":::opciones ¿Sigo?\n- Sí\n:::")[0].html, ":::opciones ¿Sigo?\n• Sí\n:::");
        assert_eq!(&messages(":::pasos Abierto\n1. uno")[0].html, ":::pasos Abierto\n1. uno");
        assert!(trailing_options(":::opciones ¿Sigo?\n- Sí\n:::").is_none());
        assert_eq!(trailing_options("Texto\n\n:::opciones ¿Sigo?\n- Sí | sí\n- No | no\n:::").unwrap()[1].label, "No");
        assert!(trailing_options(":::opciones ¿Sigo?\n- Sí | sí\n- No | no\n:::\ny algo más").is_none());
    }

    #[test]
    fn dentro_de_un_cercado_los_dos_puntos_son_texto() {
        assert_eq!(&messages("```\n:::resultado x\n:::\n```")[0].plain, ":::resultado x\n:::");
        assert_eq!(&messages(":::pasos Pasos\n1. uno\n```")[0].html, ":::pasos Pasos\n1. uno");
    }

    #[test]
    fn se_parte_en_mensajes() {
        let parrafo = "palabra ".repeat(40); // 360 caracteres
        let texto = (0..12).map(|i| format!("{i} {parrafo}")).collect::<Vec<_>>().join("\n\n");
        let ms = messages(&texto);
        assert_eq!(ms.len(), 2, "{}", ms.len());
        assert!(ms.iter().all(|m| m.plain.chars().count() <= LIMIT));
        let junto = |s: &str| s.chars().filter(|c| !c.is_whitespace()).collect::<String>();
        assert_eq!(junto(&ms.iter().map(|m| m.plain.clone()).collect::<String>()), junto(&texto));
        assert!(ms[0].plain.contains("\n\n"), "{}", ms[0].plain);
        assert!(messages("").is_empty());
        assert!(messages("   \n  ").is_empty());
        let largo = "x".repeat(8000);
        let ms = messages(&largo);
        assert_eq!(ms.len(), 3);
        assert_eq!(ms.iter().map(|m| m.plain.clone()).collect::<String>(), largo);
        let opc = format!("{largo}\n\n:::opciones ¿Sigo?\n- Sí | sí\n- No | no\n:::");
        let ms = messages(&opc);
        assert_eq!(ms.len(), 3, "{}", ms.len());
        assert_eq!(ms.last().unwrap().options.len(), 2);
        assert!(ms[..ms.len() - 1].iter().all(|m| m.options.is_empty()));
        let code = format!("```\n{}\n```", "línea\n".repeat(900));
        let ms = messages(&code);
        assert!(ms.len() == 2 && ms.iter().all(|m| m.html.starts_with("<pre><code")), "{}", ms.len());
    }

    #[test]
    fn el_plano_no_lleva_etiquetas() {
        let m = &messages("a <b> **x** `y`")[0];
        assert_eq!(m.plain, "a <b> x y");
        assert_eq!(m.html, "a &lt;b&gt; <b>x</b> <code>y</code>");
        assert_eq!(strip_tags("<pre><code class=\"language-x\">1 &lt; 2</code></pre>"), "1 &lt; 2");
        assert_eq!(&messages("Uno.\n\nDos.")[0].plain, "Uno.\n\nDos.");
    }
}
