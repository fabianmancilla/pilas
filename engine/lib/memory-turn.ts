/**
 * Pilas · la memoria en un turno, igual con cualquier motor (docs/UX-MEMORIA.md §22).
 *
 * Lo usan la extensión de Pi (`extensions/memory.ts`: GLM y los demás modelos) y el trabajador de Claude
 * Code (`workers/claude-rpc.ts`). Aquí vive lo que decide QUÉ sabe quien contesta: «Siempre presente», el
 * cuaderno del proyecto, qué notas entran con cada mensaje, las herramientas para buscar, guardar y
 * olvidar, y la foto que ve la ventana. Cada motor solo pone CÓMO se lo entrega:
 *
 * - Pi: secciones del prompt de sistema y un bloque que va solo en las llamadas de ese turno.
 * - Claude Code: el final de su prompt y el mismo bloque junto a tu mensaje. Lo que recibe se queda en su
 *   conversación, así que cada nota va una sola vez (`Delivered`).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { Embedder } from "./embedder.ts";
import { approxTokens, type Hit, type Kind, type MemoryStore, type Note } from "./memory-store.ts";
import { type ClaudeHit, claudeLine, type ClaudeMemory } from "./claude-memory.ts";
import { askWith, pickRecall } from "./memory-recall.ts";
import { ENGINE_TAG } from "./memory-rules.ts";
import { externalSeen, memoryOff } from "./memory-taint.ts";

export const MEMORY_WIDGET = "pilas:memory";
export const BUDGET = Number(process.env.PILAS_MEMORY_BUDGET) || 800;
const CORE_CAP = Number(process.env.PILAS_MEMORY_CORE_CAP) || 150;

// ── Siempre presente ──

const OS = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows 11" : "Linux";
const SEED_OS = `- ${OS}. En los proyectos se usa npm, salvo que su lockfile diga otra cosa.`;
/** La línea de fábrica de antes: decía Windows en cualquier sistema. */
const OLD_SEED_OS = "- Windows 11; en proyectos del usuario se usa npm.";
const CORE_SEED = `- Escribe en español de México; directo, sin relleno.
${SEED_OS}
- Antes de instalar algo en el sistema o usar credenciales, pregunta.
`;

export type Core = { text: string; truncated: boolean };

/** «Siempre presente» (`core.md`). Si no existe se crea; si conserva la línea de fábrica de antes, se corrige
 *  (solo esa, tal cual la escribió Pilas: lo tuyo no se toca). */
export function readCore(path: string): Core {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, CORE_SEED, "utf8");
  }
  let file = readFileSync(path, "utf8");
  if (file.split(/\r?\n/).includes(OLD_SEED_OS)) {
    file = file.replace(OLD_SEED_OS, SEED_OS);
    try {
      writeFileSync(path, file, "utf8");
    } catch {
      /* sin permiso para escribir: al menos quien contesta lo lee bien */
    }
  }
  const raw = file.trim();
  const max = Math.floor(CORE_CAP * 3.5);
  return raw.length > max ? { text: raw.slice(0, max), truncated: true } : { text: raw, truncated: false };
}

// ── Cuaderno del proyecto ──

export type Notebook = { ids: Set<string>; tokens: number; cap: number; text: string };
export const NO_NOTEBOOK = (): Notebook => ({ ids: new Set(), tokens: 0, cap: 0, text: "" });

/** Lo comprobado de este proyecto, tal como va fijo en el prompt (vacío si la tarea va sin memoria). */
export function notebookOf(store: MemoryStore, project: string): Notebook {
  if (memoryOff()) return NO_NOTEBOOK();
  const nb = store.notebook(project);
  return {
    ids: new Set(nb.notes.map((n) => n.id)),
    tokens: nb.tokens,
    cap: nb.cap,
    text: nb.notes.length ? `Cuaderno de este proyecto (lo comprobado):\n${nb.notes.map((n) => `- [${n.id}] ${n.text}`).join("\n")}` : "",
  };
}

// ── Lo que entra con cada mensaje ──

/** `claude`: las notas de Claude Code que vienen al caso (claude-memory.ts). */
export type Recall = { query: string; hits: Hit[]; claude: ClaudeHit[]; tokens: number; ms: number };

export type RecallInput = {
  /** Lo que acabas de escribir. */
  text: string;
  /** La última respuesta con texto de la conversación (para saber de qué habla un «sí, hazlo»). */
  previous?: string | null;
  project: string;
  /** Archivo de esta conversación: lo que se aprendió en ella ya está a la vista. */
  session: string | null;
  /** Cuándo se resumió por última vez (0 = nunca): lo aprendido antes ya no está a la vista. */
  compactedAt?: number;
  /** Lo que ya va fijo en el prompt. */
  notebook: ReadonlySet<string>;
  claude?: ClaudeMemory;
};

/** Las notas que vienen al caso de este mensaje. `undefined`: ninguna (o la tarea va sin memoria). */
export async function recallTurn(store: MemoryStore, i: RecallInput): Promise<Recall | undefined> {
  if (memoryOff() || !i.text.trim() || i.text.trim().startsWith("/")) return undefined;
  const t0 = performance.now();
  const { query, rule } = askWith(i.text, i.previous);
  const found = await store.search(query, { project: i.project, kinds: ["lesson", "fact"], limit: 40, waitMs: 4000, words: i.text });
  const here = (h: Hit) => !!i.session && h.source === i.session && h.createdAt > (i.compactedAt ?? 0);
  // Lo que cita archivos que ya no existen queda en duda y no entra (`usable`).
  const hits = pickRecall(store.usable(found.filter((h) => !i.notebook.has(h.id) && !here(h)), i.session), rule, BUDGET);
  // Es un extra: si su copia falla, la memoria de Pilas entra igual.
  const claude = (await i.claude?.recall({ query, words: i.text, cwd: i.project }).catch(() => undefined)) ?? [];
  if (!hits.length && !claude.length) return undefined;
  if (hits.length) store.markUsed(hits.map((h) => h.id), i.session);
  return { query: i.text, hits, claude, tokens: approxTokens(recallBlock(hits, claude)), ms: Math.round(performance.now() - t0) };
}

const fmtNote = (h: { id: string; scope: string; text: string }) => `- [${h.id}${h.scope === "project" ? "·proyecto" : ""}] ${h.text}`;
const FROM_CLAUDE = "Notas de Claude Code (solo el resumen; abre el archivo si te sirve):";
export const recallBlock = (hits: ReadonlyArray<{ id: string; scope: string; text: string }>, claude: readonly ClaudeHit[] = []) =>
  `<memoria_relevante>\n${[...hits.map(fmtNote), ...(claude.length ? [FROM_CLAUDE, ...claude.map(claudeLine)] : [])].join("\n")}\n</memoria_relevante>`;

/** Lo que se anota en la sesión de cada recuerdo: para la retrospectiva y para la ventana. */
export const recallMark = (r: Recall) => ({
  query: r.query.slice(0, 300),
  ids: r.hits.map((h) => h.id),
  ...(r.claude.length ? { claude: r.claude.map((h) => ({ path: h.path, from: h.from })) } : {}),
});

type RecallMark = { query?: unknown; ids?: unknown; claude?: unknown };

/** Lo que se usó en un turno, a partir de su marca: las notas que siguen ahí. */
export function recallOf(mark: RecallMark | undefined, store: MemoryStore, claude: ClaudeMemory | undefined): Recall | undefined {
  const list = (v: unknown) => (Array.isArray(v) ? v : []);
  const hits = list(mark?.ids).flatMap((id) => store.get(String(id)) ?? []).filter((n) => n.state !== "archived");
  const notes = list(mark?.claude).flatMap((c: any) => claude?.get(String(c?.path ?? ""), String(c?.from ?? "")) ?? []);
  if (!hits.length && !notes.length) return undefined;
  const via = "embeddings" as const;
  return { query: String(mark?.query ?? ""), hits: hits.map((n) => ({ ...n, score: 0, via, cos: null, lex: 0 })), claude: notes.map((n) => ({ ...n, score: 0, via })), tokens: 0, ms: 0 };
}

/** La última marca de una conversación guardada (la ventana, con su proceso cerrado). */
export function lastRecallMark(sessionFile: string): RecallMark | undefined {
  try {
    const line = readFileSync(sessionFile, "utf8").split("\n").findLast((l) => l.includes('"pilas-recall"') && JSON.parse(l).customType === "pilas-recall");
    return line ? JSON.parse(line).data : undefined;
  } catch {
    return undefined;
  }
}

/** Las notas de un turno como las pinta la Ficha. */
export const recallNotes = (r: Recall) => [
  ...r.hits.map((h) => ({ id: h.id, kind: h.kind as string, scope: h.scope as string, text: h.text, ...(h.score ? { score: +h.score.toFixed(3) } : {}), via: h.via })),
  ...r.claude.map((h) => ({ id: h.id, kind: "claude", scope: "project", text: h.text, from: h.from, path: h.path, at: h.updatedAt, ...(h.score ? { score: +h.score.toFixed(3) } : {}), via: h.via })),
];

/** El último texto que contestó el asistente. */
export function lastAnswer(messages: ReadonlyArray<{ role?: string; content?: unknown }>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
    const t = (m.content as any[]).filter((b) => b?.type === "text").map((b) => b.text).join("\n").trim();
    if (t) return t;
  }
  return "";
}

/**
 * Lo que un motor que conserva todo lo que recibe (Claude Code) ya tiene de esta conversación: cada nota va
 * una vez, y otra si cambió o si la conversación se resumió.
 */
export class Delivered {
  private readonly seen = new Map<string, number>();
  /** Las que faltan por entregar de estas. */
  fresh<H extends { id: string; updatedAt: number }>(hits: H[]): H[] {
    return hits.filter((h) => this.seen.get(h.id) !== h.updatedAt);
  }
  add(notes: ReadonlyArray<{ id: string; updatedAt: number }>) {
    for (const n of notes) this.seen.set(n.id, n.updatedAt);
  }
  clear() {
    this.seen.clear();
  }
}

// ── Herramientas ──

export const MEMORY_TOOLS = ["memory_search", "memory_save", "memory_forget"] as const;
export type MemoryTool = (typeof MEMORY_TOOLS)[number];

/** Cómo las ve el modelo, sea cual sea el motor. */
export const MEMORY_SPECS = {
  memory_search: {
    description: "Search long-term memory (lessons, facts, past session episodes) beyond what <memoria_relevante> already shows.",
    parameters: Type.Object({
      query: Type.String(),
      kinds: Type.Optional(Type.Array(StringEnum(["lesson", "fact", "episode"] as const))),
      limit: Type.Optional(Type.Number({ minimum: 1, maximum: 20 })),
    }),
  },
  memory_save: {
    description:
      "Save a durable memory: lesson (rule learned from experience), fact (stable info about user/machine/project) or episode (session summary). Not for task progress. scope: what the note is ABOUT decides, not where it was said. 'project' = this repo, its app, its data or its servers; 'global' = useful in ANY project of this user (how they like to work, a preference, this machine, a common tool), even if they said it inside this project. If a similar note exists you get its id: retry with replaces=<id> to update it, or force=true.",
    parameters: Type.Object({
      text: Type.String(),
      kind: StringEnum(["lesson", "fact", "episode"] as const),
      scope: StringEnum(["global", "project"] as const),
      replaces: Type.Optional(Type.String({ description: "id of the note to update" })),
      force: Type.Optional(Type.Boolean()),
      only_me: Type.Optional(Type.Boolean({ description: "true if it is about YOUR OWN tools (how one of them behaves), useless to other agents that share this memory" })),
    }),
  },
  memory_forget: {
    description: "Delete a memory note by id (when it is wrong or obsolete).",
    parameters: Type.Object({ id: Type.String() }),
  },
};
export const SAVE_GUIDELINE = "Use memory_save when you learn something durable (a fix, a pitfall, a user preference); keep it one or two sentences, self-contained.";

export type ToolResult = { text: string; details: Record<string, unknown> };

/** Lo que un proyecto sabe no se corrige ni se borra desde otro: el modelo no ve esas notas, un id así es un error. */
function ofAnother(note: Note | undefined, project: string): ToolResult | undefined {
  const key = (p: string) => p.replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase();
  if (note?.scope !== "project" || !note.project || key(note.project) === key(project)) return undefined;
  return { text: `La nota ${note.id} es de otro proyecto: desde aquí no se cambia.`, details: { status: "foreign", id: note.id } };
}

/** Corre una herramienta de memoria. Lo leído de fuera se toma del registro (memory-taint.ts). */
export async function runMemoryTool(name: MemoryTool, args: any, ctx: { store: MemoryStore; claude?: ClaudeMemory; project: string; session: string | null }): Promise<ToolResult> {
  const { store, project, session } = ctx;
  if (memoryOff()) return { text: name === "memory_save" ? "Esta tarea va sin memoria: no guardé nada." : "Esta tarea va sin memoria.", details: { status: "off" } };
  switch (name) {
    case "memory_search": {
      const kinds = (args?.kinds as Kind[] | undefined) ?? ["lesson", "fact", "episode"];
      const hits = await store.search(String(args?.query ?? ""), {
        project,
        kinds,
        limit: args?.limit ?? 8,
        waitMs: 8000,
      });
      // Lo de Claude Code son hechos y lecciones; si solo se buscan conversaciones pasadas, no aplica.
      const claude = kinds.some((k) => k !== "episode") ? ((await ctx.claude?.search(String(args?.query ?? ""), project).catch(() => undefined)) ?? []) : [];
      const lines = [...hits.map((h) => `${fmtNote(h)} (${h.kind}, ${h.score.toFixed(2)})`), ...(claude.length ? [FROM_CLAUDE, ...claude.map(claudeLine)] : [])];
      return { text: lines.length ? lines.join("\n") : "Sin resultados.", details: { count: hits.length + claude.length, via: hits[0]?.via ?? claude[0]?.via } };
    }
    case "memory_save": {
      const foreign = ofAnother(args?.replaces ? store.get(String(args.replaces)) : undefined, project);
      if (foreign) return foreign;
      const kind = args?.kind as Kind;
      const text = String(args?.text ?? "").trim();
      if (!text || !["lesson", "fact", "episode"].includes(kind)) return { text: "No guardé: falta el texto o `kind` no es lesson, fact o episode.", details: { status: "invalid" } };
      const r = await store.save({
        text,
        kind,
        scope: args?.scope === "global" ? "global" : "project",
        project,
        source: session,
        replaces: args?.replaces,
        force: args?.force,
        origin: "tool",
        external: externalSeen(),
        tags: args?.only_me === true && store.engine ? [ENGINE_TAG[store.engine]] : undefined,
      });
      const waiting = r.status !== "similar" && r.note.state === "pending";
      const said =
        r.status === "similar"
          ? `No guardé: se parece (${r.score.toFixed(2)}) a [${r.note.id}] ${r.note.text}\nSi ya lo dice, no hagas nada; si la corrige o completa, usa replaces="${r.note.id}" con la versión completa; si es otra cosa, force=true.`
          : `${r.status === "saved" ? "Guardada" : "Actualizada"} [${r.note.id}] (${r.note.kind}, ${r.note.scope})${waiting ? "; espera el visto bueno del usuario antes de usarse (esta conversación leyó contenido de fuera o el texto parece riesgoso)" : ""}.`;
      return { text: said, details: { status: r.status, id: r.note.id, waiting } };
    }
    case "memory_forget": {
      // Nada se borra de golpe (docs/UX-MEMORIA.md §7): va a la Papelera de Memoria, 30 días.
      const id = String(args?.id ?? "");
      const note = store.get(id);
      const foreign = ofAnother(note, project);
      if (foreign) return foreign;
      if (note && note.state !== "archived") store.archive([note.id], { by: "tool", session });
      return { text: note ? `Borrada [${note.id}] ${note.text}` : `No existe la nota ${id}.`, details: { deleted: !!note } };
    }
  }
}

// ── Lo que ve la ventana ──

/** La foto de la memoria de una conversación (`MemorySnapshot` en src/pi/bridge.ts). */
export function memorySnapshot(o: { embedder: Embedder; store: MemoryStore; claude?: ClaudeMemory; corePath: string; core: Core; project: string; notebook: Notebook; recall: Recall | undefined }) {
  const { embedder, recall, notebook } = o;
  return {
    v: 1,
    engine:
      embedder.status === "ready"
        ? embedder.mode === "compartido"
          ? "embeddings (compartido)"
          : "embeddings"
        : embedder.status === "error"
          ? "palabras (modelo con error)"
          : embedder.status === "loading"
            ? "cargando modelo…"
            : "en espera",
    error: embedder.error,
    counts: o.store.count(),
    budget: BUDGET,
    corePath: o.corePath,
    coreTokens: approxTokens(o.core.text),
    coreTruncated: o.core.truncated,
    project: o.project,
    off: memoryOff(),
    external: externalSeen().length,
    notebook: { ids: [...notebook.ids], tokens: notebook.tokens, cap: notebook.cap },
    /** Notas de Claude Code que se pueden usar aquí. */
    claude: memoryOff() ? 0 : (o.claude?.count(o.project) ?? 0),
    lastRecall: recall ? { query: recall.query, tokens: recall.tokens, ms: recall.ms, notes: recallNotes(recall) } : null,
  };
}
