/**
 * Reglas de la memoria (docs/UX-MEMORIA.md §7 y §16), en un solo lugar: estados de una nota, qué
 * entra sola a una tarea, qué hace cada calificación y cómo se escriben las etiquetas. Las usan el
 * almacén (memory-store.ts), el recuerdo de cada turno, `lessonsFor` y el ayudante de la ventana.
 *
 * Estados:
 *   pending   espera tu visto bueno (importada con algo riesgoso): no se usa sola
 *   new       nueva (la escribió Pilas o vino de un paquete): se usa y aparece en «Por revisar»
 *   active    confirmada (por ti o porque ya ayudó)
 *   doubt     en duda (no ayuda o dijeron que era incorrecta): no se usa sola
 *   archived  en la Papelera (30 días; luego se borra)
 */

export type State = "pending" | "new" | "active" | "doubt" | "archived";
export type Origin = "tool" | "retro" | "user" | "import";
export type Verdict = "useful" | "irrelevant" | "wrong";

export const STATES: readonly State[] = ["pending", "new", "active", "doubt", "archived"];
export const ORIGINS: readonly Origin[] = ["tool", "retro", "user", "import"];
/** Lo que puede entrar solo a una tarea (además de no estar vencido). */
export const RECALLABLE: readonly State[] = ["new", "active"];
/** Días en la Papelera antes de borrarse de verdad. */
export const TRASH_DAYS = 30;
export const DAY_MS = 86_400_000;

export const isState = (s: unknown): s is State => typeof s === "string" && (STATES as readonly string[]).includes(s);
export const isOrigin = (s: unknown): s is Origin => typeof s === "string" && (ORIGINS as readonly string[]).includes(s);

/** Estado con el que nace una nota según quién la escribe. Lo que enseñas tú ya está confirmado. */
export function initialState(origin: Origin): State {
  return origin === "user" ? "active" : "new";
}

/** ¿Puede entrar sola a una tarea? */
export function recallable(n: { state: State; expiresAt: number | null }, now = Date.now()): boolean {
  return (RECALLABLE as readonly string[]).includes(n.state) && !(n.expiresAt !== null && n.expiresAt <= now);
}

export type Rated = { state: State; useful: number; notUseful: number };

/**
 * Lo que pasa con una nota al calificarla (la retrospectiva, o tú desde la tarea).
 * - «ayudó»: suma y la confirma (nueva o en duda → activa).
 * - «no venía al caso»: suma; si nunca ha ayudado y ya van 2, o los «no» superan por 3 a los «sí»,
 *   pasa a en duda. Una nota fijada no cambia de estado sola.
 * - «incorrecta»: suma y pasa a en duda (aunque esté fijada: alguien dijo que está mal).
 */
export function afterRating(n: Rated & { pinned: boolean }, verdict: Verdict): Rated {
  const out: Rated = { state: n.state, useful: n.useful, notUseful: n.notUseful };
  if (verdict === "useful") {
    out.useful++;
    if (out.state === "new" || out.state === "doubt") out.state = "active";
    return out;
  }
  out.notUseful++;
  if (out.state === "archived" || out.state === "pending") return out;
  if (verdict === "wrong") out.state = "doubt";
  else if (!n.pinned && ((out.useful === 0 && out.notUseful >= 2) || out.notUseful >= out.useful + 3)) out.state = "doubt";
  return out;
}

/** Etiquetas: minúsculas, sin «#», espacios → «-», solo letras, números, «-» y «_»; máx. 12 de 32. */
export function normalizeTags(input: unknown): string[] {
  const raw = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[,;\n]/) : [];
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t !== "string") continue;
    const tag = t
      .trim()
      .replace(/^#+/, "")
      .toLowerCase()
      .replace(/\s+/g, "-")
      .replace(/[^\p{L}\p{N}_-]/gu, "")
      .slice(0, 32);
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * Reconciliar al escribir (técnica 6 de §3): desde `SIMILAR_AT` de coseno una nota nueva se parece a
 * una que ya está y quien escribe decide (actualizarla, unirlas o nada); desde `SAME_AT` es la misma
 * con otras palabras. En tu memoria (20 dic) los pares de notas pasan de 0.80 solo 4 veces.
 */
export const SIMILAR_AT = 0.8;
export const SAME_AT = 0.9;

/** Límites de lo que entra a la memoria desde la ventana o un paquete. */
export const MAX_NOTE_CHARS = 2000;
export const MAX_IMPORT_NOTES = 2000;
export const MAX_IMPORT_BYTES = 8 * 1024 * 1024;

/** Quita caracteres de control (menos salto de línea y tabulador) y recorta. */
export function cleanText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
}
