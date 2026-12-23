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

/**
 * Vigencia sin refuerzo (técnica 7, §20): lo que Pilas aprendió sola deja de usarse sola a los 90 días
 * sin un «ayudó», tu confirmación o una corrección. Lo que enseñaste tú y lo fijado no vence. Usarla no
 * la renueva (§7, regla 3).
 */
export const STALE_DAYS = 90;
/** Lo que lleva tanto en duda pasa a la Papelera (§7). */
export const DOUBT_DAYS = 30;

type Aging = { origin?: Origin | null; pinned?: boolean; reinforcedAt?: number };
/** ¿Se quedó sin refuerzo? (sin `reinforcedAt`, nunca: notas de una Pilas anterior hasta migrar). */
export function stale(n: Aging, now = Date.now()): boolean {
  if (n.pinned || n.origin === "user" || n.reinforcedAt === undefined) return false;
  return now - n.reinforcedAt > STALE_DAYS * DAY_MS;
}

/** ¿Puede entrar sola a una tarea? Nueva o activa, sin vencer y con refuerzo reciente. */
export function recallable(n: { state: State; expiresAt: number | null } & Aging, now = Date.now()): boolean {
  return (RECALLABLE as readonly string[]).includes(n.state) && !(n.expiresAt !== null && n.expiresAt <= now) && !stale(n, now);
}

/**
 * Cuaderno por proyecto (técnica 10, §20): lo comprobado de un proyecto va en cada tarea de ese
 * proyecto (sección fija del prompt, en caché) y deja de competir en la búsqueda de cada turno.
 * Entra, de las notas del proyecto que se pueden usar: lo fijado, lo que enseñaste tú y lo que ya
 * ayudó más de lo que estorbó; nunca lo que sacaste del cuaderno. Va primero lo fijado, luego lo que
 * más ha ayudado y lo más usado, hasta el tope. Nada de esto toca «Siempre presente» (el núcleo, que
 * solo escribes tú).
 */
// La ventana también importa este archivo: sin `process` (no existe en el navegador), el valor fijo.
export const NOTEBOOK_CAP = Number((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.PILAS_NOTEBOOK_CAP) || 600;

type NotebookNote = { kind: string; scope: string; state: State; expiresAt: number | null; pinned: boolean; origin: Origin | null; useful: number; notUseful: number; uses: number; notebookOff?: boolean; reinforcedAt?: number };
export function notebookEligible(n: NotebookNote, now = Date.now()): boolean {
  if (n.kind === "episode" || n.scope !== "project" || n.notebookOff) return false;
  if (!recallable(n, now)) return false;
  return n.pinned || n.origin === "user" || (n.useful >= 1 && n.useful > n.notUseful);
}
export function notebookOrder(a: NotebookNote, b: NotebookNote): number {
  return Number(b.pinned) - Number(a.pinned) || b.useful - b.notUseful - (a.useful - a.notUseful) || Number(b.origin === "user") - Number(a.origin === "user") || b.uses - a.uses;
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

/**
 * Notas de un solo motor (§25): lo que habla de las herramientas propias de Claude Code confunde a GLM, y al
 * revés. Se dice con una etiqueta que ves y puedes quitar; sin ella, la nota es de todos.
 */
export type Engine = "pi" | "claude" | "codex";
export const ENGINE_TAG: Record<Engine, string> = { pi: "solo-pi", claude: "solo-claude-code", codex: "solo-codex" };
const ENGINE_TAGS: readonly string[] = Object.values(ENGINE_TAG);
/** ¿Le sirve a este motor? (sin motor: la ventana y los ayudantes, que ven todas) */
export function forEngine(n: { tags: readonly string[] }, engine: Engine | undefined): boolean {
  const only = n.tags.filter((t) => ENGINE_TAGS.includes(t));
  return !engine || !only.length || only.includes(ENGINE_TAG[engine]);
}

/** Límites de lo que entra a la memoria desde la ventana o un paquete. */
export const MAX_NOTE_CHARS = 2000;
export const MAX_IMPORT_NOTES = 2000;
export const MAX_IMPORT_BYTES = 8 * 1024 * 1024;

/** Quita caracteres de control (menos salto de línea y tabulador) y recorta. */
export function cleanText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
}
