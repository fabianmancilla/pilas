/**
 * El catálogo de bloques (F5.3b, docs/UX-CONVERSACION.md §5): una sola fuente para el modelo y para la
 * pantalla. Cada bloque dice qué lee el modelo (`doc`), cómo se valida (`parse`) y, en `Blocks.tsx`, cómo
 * se pinta con el sistema de diseño. El modelo dice QUÉ es; Pilas decide CÓMO se ve. Lo que no valida se
 * ve como texto normal, nunca como una tarjeta rota.
 *
 * Puro (sin React): lo cargan el motor al arrancar (`engine/extensions/blocks.ts` arma con él el texto del
 * prompt) y la ventana (que lo reexporta desde `src/ui/blocks/spec.ts`). Vive en el motor, y no en la ventana,
 * porque la Pilas instalada lleva el motor dentro del instalador, sin el resto del repo.
 */

export type Opt = { label: string; hint: string; rec: boolean };
export type BlockProps = {
  resultado: { title: string; facts: string[]; check: string };
  opciones: { q: string; opts: Opt[] };
  comparar: { title: string; head: string[]; rows: string[][]; rec: number | null; why: string };
  aviso: { tone: "riesgo" | "nota" | "error"; text: string };
  pasos: { title: string; steps: string[] };
  datos: { title: string; kv: { k: string; v: string }[] };
};
export type BlockType = keyof BlockProps;

type Def<T extends BlockType> = {
  label: string;
  /** Lo que lee el modelo: cuándo y cómo se escribe. En inglés y corto: va en cada prompt (medido con smoke). */
  doc: string;
  example: string;
  /** Un ejemplo mal escrito (para la página del catálogo y las pruebas): se ve como texto. */
  bad: string;
  parse: (title: string, lines: string[]) => BlockProps[T] | null;
};

const bullet = /^\s*[-•*]\s+/;

export const CATALOG: { [K in BlockType]: Def<K> } = {
  resultado: {
    label: "Resultado",
    doc: "when done: title, up to 5 '- fact' lines, 'comprobar: how to check'",
    example: ":::resultado main quedó al día con origin\n- 3 commits nuevos, solo avance rápido\n- 128 pruebas pasaron\ncomprobar: `git log --oneline -3`\n:::",
    bad: ":::resultado\n- se me olvidó el título\n:::",
    parse(title, lines) {
      if (!title) return null;
      const facts = lines.filter((l) => bullet.test(l)).map((l) => l.replace(bullet, "").trim());
      const chk = lines.find((l) => /^\s*comprobar:/i.test(l));
      return { title, facts: facts.slice(0, 5), check: chk ? chk.replace(/^\s*comprobar:\s*/i, "").trim() : "" };
    },
  },
  opciones: {
    label: "Pregunta con opciones",
    doc: "user must decide: title is the question, 2-4 '- Label | effect' lines, one ends '(recomendada)'; put it last, then wait",
    example: ":::opciones ¿Qué hago con scripts/bench/?\n- Agregarla a .gitignore | git deja de mostrarla (recomendada)\n- Dejarla así | seguirá «sin rastrear»\n- Hacer commit | queda en el historial\n:::",
    bad: ":::opciones ¿Sigo?\n- Sí\n:::",
    parse(title, lines) {
      const opts = lines
        .filter((l) => /^\s*-\s+/.test(l))
        .map((l) => {
          let t = l.replace(/^\s*-\s+/, "").trim();
          const rec = /\(recomendad[ao]\)/i.test(t);
          t = t.replace(/\s*\(recomendad[ao]\)\s*/i, " ").trim();
          const [label, ...rest] = t.split("|");
          return { label: label.trim().replace(/^\*\*(.+)\*\*$/, "$1"), hint: rest.join("|").trim(), rec };
        })
        .filter((o) => o.label);
      if (!title || opts.length < 2 || opts.length > 4) return null;
      return { q: title, opts };
    },
  },
  comparar: {
    label: "Comparación",
    doc: "2-4 choices: table '| | A | B |', a row per criterion (sí/no show as marks), 'recomendada: Name | why'",
    example: ":::comparar Cotizaciones de mudanza\n| | Ágil | Del Valle |\n| Precio | $18,400 | $21,900 |\n| Seguro | sí | sí |\nrecomendada: Ágil | cuesta $3,500 menos con lo mismo\n:::",
    bad: ":::comparar Vuelos\n| | Volaris |\n| Precio | $1,890 |\n:::",
    parse(title, lines) {
      const rows = lines
        .filter((l) => /^\s*\|/.test(l) && !/^\s*\|[\s:|-]+\|?\s*$/.test(l))
        .map((l) =>
          l
            .trim()
            .replace(/^\||\|$/g, "")
            .split("|")
            .map((c) => c.trim()),
        );
      if (rows.length < 2 || rows[0].length < 3) return null;
      const head = rows[0];
      const r = lines.find((l) => /^\s*recomendada:/i.test(l));
      let rec = -1;
      let why = "";
      if (r) {
        const [n, ...w] = r.replace(/^\s*recomendada:\s*/i, "").split("|");
        rec = head.findIndex((h, i) => i > 0 && h.toLowerCase() === n.trim().toLowerCase());
        why = w.join("|").trim();
      }
      return { title, head, rows: rows.slice(1), rec: rec > 0 ? rec : null, why };
    },
  },
  aviso: {
    label: "Aviso",
    doc: "title riesgo or nota, 1-2 sentences",
    example: ":::aviso riesgo\nFletes Rápidos no incluye seguro: si algo se rompe, lo pagas tú.\n:::",
    bad: ":::aviso riesgo\n:::",
    parse(title, lines) {
      const kind = /^(riesgo|nota|error)$/i.test(title.trim()) ? (title.trim().toLowerCase() as "riesgo" | "nota" | "error") : null;
      const text = lines.join("\n").trim() || (kind ? "" : title.trim());
      return text ? { tone: kind ?? "riesgo", text } : null;
    },
  },
  pasos: {
    label: "Pasos para ti",
    doc: "what the user must do, '1. ...' lines; `code` gets a copy button",
    example: ":::pasos Para apartarla\n1. Abre «Mensaje.md» y cópialo\n2. Mándalo al `555 010 0199`\n:::",
    bad: ":::pasos Para probarlo\nabre la terminal y ya\n:::",
    parse(title, lines) {
      const steps = lines.filter((l) => /^\s*\d+[.)]\s+/.test(l)).map((l) => l.replace(/^\s*\d+[.)]\s+/, "").trim());
      return steps.length ? { title: title || "Pasos", steps: steps.slice(0, 8) } : null;
    },
  },
  datos: {
    label: "Datos",
    doc: "2-6 'Key: value' lines",
    example: ":::datos\nCommits nuevos: 3\nPruebas: 128 de 128\n:::",
    bad: ":::datos\nTodo bien\n:::",
    parse(title, lines) {
      const kv = lines
        .map((l) => /^\s*(?:[-•]\s+)?([^:]{1,32}):\s*(.+)$/.exec(l))
        .filter((m): m is RegExpExecArray => !!m)
        .map((m) => ({ k: m[1].trim(), v: m[2].trim() }));
      return kv.length >= 2 ? { title, kv: kv.slice(0, 6) } : null;
    },
  },
};

export const BLOCK_TYPES = Object.keys(CATALOG) as BlockType[];

export type Segment =
  | { kind: "md"; text: string }
  | { kind: "block"; type: string; title: string; lines: string[]; closed: boolean; src: string };

/** Separa el texto del modelo en Markdown y bloques «:::tipo título … :::». Un bloque sin cerrar = llegando. */
export function splitBlocks(text: string): Segment[] {
  const out: Segment[] = [];
  let cur: Extract<Segment, { kind: "block" }> | null = null;
  let buf: string[] = [];
  let fence = false;
  const flush = () => {
    if (buf.join("").trim()) out.push({ kind: "md", text: buf.join("\n") });
    buf = [];
  };
  for (const ln of String(text).split("\n")) {
    const t = ln.trim();
    // Dentro de un bloque de código de Markdown, «:::» es texto.
    if (!cur && /^(```|~~~)/.test(t)) fence = !fence;
    const open: RegExpExecArray | null = !fence && !cur ? /^:::\s*([a-záéíóúñ]+)\b\s*(.*)$/i.exec(t) : null;
    if (open && BLOCK_TYPES.includes(open[1].toLowerCase() as BlockType)) {
      flush();
      cur = { kind: "block", type: open[1].toLowerCase(), title: open[2].trim(), lines: [], closed: false, src: ln };
      continue;
    }
    if (cur && /^:::\s*$/.test(t)) {
      cur.closed = true;
      cur.src += `\n${ln}`;
      out.push(cur);
      cur = null;
      continue;
    }
    if (cur) {
      cur.lines.push(ln);
      cur.src += `\n${ln}`;
    } else buf.push(ln);
  }
  if (cur) out.push(cur);
  flush();
  return out;
}

export type Parsed = { [K in BlockType]: { type: K; props: BlockProps[K] } }[BlockType];

/** El bloque validado, o null (se ve como texto). */
export function parseBlock(seg: Extract<Segment, { kind: "block" }>): Parsed | null {
  const def = CATALOG[seg.type as BlockType];
  if (!def) return null;
  const props = (def.parse as (t: string, l: string[]) => unknown)(seg.title, seg.lines);
  return props ? ({ type: seg.type, props } as Parsed) : null;
}

/** La pregunta abierta al final de una respuesta (para «Te necesita · Pregunta»), si la hay. */
export function trailingQuestion(text: string): BlockProps["opciones"] | null {
  const segs = splitBlocks(text);
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = segs[i];
    if (s.kind === "md" && !s.text.trim()) continue;
    if (s.kind !== "block" || s.type !== "opciones" || !s.closed) return null;
    const p = parseBlock(s);
    return p && p.type === "opciones" ? p.props : null;
  }
  return null;
}

/**
 * El texto que lee el modelo (va en el prompt de sistema; cada palabra cuesta en cada turno). Se arma
 * del catálogo: si un bloque cambia aquí, el modelo se entera en la siguiente conversación.
 */
export function promptText(): string {
  const lines = BLOCK_TYPES.map((t) => `- ${t}: ${CATALOG[t].doc}`);
  return [
    "Pilas renders these blocks in your reply as UI (invalid ones show as text): a line ':::type title', its lines, then ':::'. Only when they help; no HTML or colors.",
    ...lines,
  ].join("\n");
}
