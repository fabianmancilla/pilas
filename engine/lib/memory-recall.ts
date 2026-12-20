/**
 * Pilas · cómo se puntúa una nota frente a lo que pides y qué entra sola (docs/UX-MEMORIA.md §19, M5).
 *
 * Puntaje híbrido (técnicas 1–3 de §3):
 *   significado   coseno de EmbeddingGemma entre la consulta y la nota
 *   + palabras    0.2 × cobertura: cuánto de lo informativo de la consulta trae la nota (nombres,
 *                 comandos, versiones: lo que el significado mezcla)
 *   + uso         0.1 × (ayudó+1)/(ayudó+no+2) − 0.05: sus calificaciones mandan poco hasta que hay varias
 *   + proyecto    0.02 si es del proyecto actual
 * Sin modelo de embeddings, solo palabras, con su propio corte (antes entraba todo lo que coincidiera).
 *
 * Qué entra: lo que pasa el piso, a no más de `window` de la mejor, hasta `maxNotes` y el presupuesto
 * de tokens. Los números salen de `engine/scripts/memory-test.ts` (banco sintético con consultas sin
 * respuesta + tus calificaciones reales, sin leer el texto). La clave enriquecida (técnica 4) y el
 * corte relativo a toda la memoria (z) se midieron y no se adoptaron: §19.
 *
 * Lo usan el almacén (`rank`), el recuerdo de cada turno (`extensions/memory.ts`) y las lecciones de
 * subagentes y trabajadores (`lessons.ts`).
 */

// Palabras que no distinguen nada (español e inglés), ya sin acentos.
const STOP = new Set(
  (
    "de la que el en los del se las por un una unos unas para con no su sus al lo como mas pero ya este esta estos estas ese esa eso esos esas esto " +
    "porque entre cuando muy sin sobre tambien me hasta hay donde quien desde todo toda todos todas nos durante uno les ni contra otro otra otros otras " +
    "ante ellos ellas antes algunos algunas algo mucho muchos mucha poco nada cual cuales quienes mi mis tu tus te ti yo ella nosotros usted ustedes " +
    "es son fue fueron ser era estar estan hace hacer hago haz tiene tienen tener puede pueden debe deben dame dime cuanto cuantos cuanta " +
    "the and for with that this from are was not but have has you your how what when where which can use into its our out about then than"
  ).split(/\s+/),
);

/** Recorte de cada palabra: un «stemming» tosco que junta instalar/instalación y proyecto/proyectos. */
const STEM = 5;

/** Términos de un texto: sin acentos, minúsculas, sin palabras vacías, recortados a 5 letras. */
export function terms(text: string): string[] {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w))
    .map((w) => (w.length > STEM ? w.slice(0, STEM) : w));
}

/** Índice de palabras sobre un conjunto de notas (las que se pueden recordar desde aquí). */
export class LexicalIndex {
  private readonly docs: Array<{ id: string; terms: Set<string> }>;

  constructor(notes: ReadonlyArray<{ id: string; text: string }>) {
    this.docs = notes.map((n) => ({ id: n.id, terms: new Set(terms(n.text)) }));
  }

  /**
   * Cobertura de cada nota, 0–1: la parte de lo informativo de la consulta (cada término pesa su idf)
   * que la nota trae. Un término corto de la consulta también vale como inicio de uno más largo
   * («verc» encuentra «vercel»). Solo devuelve las notas con algo en común.
   */
  coverage(query: string): Map<string, number> {
    const q = [...new Set(terms(query))];
    const out = new Map<string, number>();
    if (!q.length || !this.docs.length) return out;
    const N = this.docs.length;
    const matches = (t: string, d: Set<string>) => d.has(t) || (t.length < STEM && [...d].some((x) => x.startsWith(t)));
    const hit = q.map((t) => this.docs.filter((d) => matches(t, d.terms)).map((d) => d.id));
    const idf = hit.map((ids) => Math.log(1 + (N - ids.length + 0.5) / (ids.length + 0.5)));
    const total = idf.reduce((a, x) => a + x, 0);
    if (total <= 0) return out;
    hit.forEach((ids, i) => {
      for (const id of ids) out.set(id, (out.get(id) ?? 0) + idf[i] / total);
    });
    return out;
  }
}

export const WEIGHTS = { lex: 0.2, prior: 0.1, project: 0.02 } as const;

/** Lo que dicen sus calificaciones: de −0.05 a +0.05; sin calificar, 0. Una sola cuenta poco. */
export function ratingBoost(useful: number, notUseful: number): number {
  return WEIGHTS.prior * ((useful + 1) / (useful + notUseful + 2) - 0.5);
}

/** Puntaje final de una nota. `cos` null = sin modelo de embeddings (solo palabras). */
export function fuse(s: { cos: number | null; lex: number; project: boolean; useful: number; notUseful: number }): number {
  const extra = (s.project ? WEIGHTS.project : 0) + ratingBoost(s.useful, s.notUseful);
  return s.cos === null ? s.lex + extra : s.cos + WEIGHTS.lex * s.lex + extra;
}

/** Cuánto ocupa un texto (aprox. 3.5 caracteres por token). */
export const approxTokens = (s: string) => Math.ceil(s.length / 3.5);

export type Cut = { minScore: number; window: number; maxNotes: number; budget: number };
export type Rule = { embeddings: Cut; words: Cut };

/** Cada turno del orquestador. */
export const TURN: Rule = {
  embeddings: { minScore: 0.32, window: 0.06, maxNotes: 6, budget: 800 },
  words: { minScore: 0.2, window: 0.25, maxNotes: 4, budget: 800 },
};
/** Lo que se le pasa a quien no ve la conversación (subagentes, Claude Code, Codex): más estricto. */
export const HANDOFF: Rule = {
  embeddings: { minScore: 0.35, window: 0.06, maxNotes: 3, budget: 500 },
  words: { minScore: 0.3, window: 0.2, maxNotes: 2, budget: 500 },
};

/** Qué entra: las mejores que pasan el piso, cerca de la primera, hasta el tope y el presupuesto. */
export function pickRecall<H extends { score: number; via: "embeddings" | "palabras"; text: string }>(hits: H[], rule: Rule, budget?: number): H[] {
  if (!hits.length) return [];
  const cut = hits[0].via === "embeddings" ? rule.embeddings : rule.words;
  const limit = budget ?? cut.budget;
  const top = hits[0].score;
  const out: H[] = [];
  let used = 0;
  for (const h of hits) {
    if (out.length >= cut.maxNotes) break;
    if (h.score < cut.minScore || h.score < top - cut.window) continue;
    const cost = approxTokens(h.text) + 6;
    if (used + cost > limit) continue;
    out.push(h);
    used += cost;
  }
  return out;
}
