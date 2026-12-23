/**
 * Memoria (docs/UX-MEMORIA.md): lo que la ventana pide al comando `memory` de Rust, que lanza el
 * ayudante del motor (el único que escribe en la memoria). Sin dependencias de la UI: lo usan la vista
 * Memoria, el menú (su número) y el panel de la tarea.
 */
import type { MemoryNoteView } from "../pi/bridge";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { RetroResult } from "./api";

// Las reglas viven en el motor (también las usa Pi): desde cuánto dos notas «se parecen», el tope
// del cuaderno de cada proyecto y desde cuándo algo se queda sin refuerzo.
export { NOTEBOOK_CAP, SIMILAR_AT, STALE_DAYS } from "../../engine/lib/memory-rules.ts";

export type MemState = "pending" | "new" | "active" | "doubt" | "archived";
export type MemKind = "lesson" | "fact" | "episode";
export type MemOrigin = "tool" | "retro" | "user" | "import" | null;
export type TaskRef = { id: string; title: string };

export type MemNote = {
  id: string;
  kind: MemKind;
  scope: "global" | "project";
  project: string | null;
  text: string;
  source: string | null;
  createdAt: number;
  updatedAt: number;
  uses: number;
  lastUsed: number | null;
  helpful: number;
  state: MemState;
  origin: MemOrigin;
  useful: number;
  notUseful: number;
  pinned: boolean;
  tags: string[];
  expiresAt: number | null;
  archivedAt: number | null;
  /** ¿Tiene vector? Sin él solo se encuentra por palabras. */
  vector: boolean;
  /** Va en el cuaderno de su proyecto (en cada tarea de ahí). */
  inNotebook: boolean;
  /** La sacaste del cuaderno: no entra aunque califique. */
  notebookOff: boolean;
  /** Último «ayudó», tu confirmación o una corrección. */
  reinforcedAt: number;
  /** 90 días sin refuerzo: ya no entra sola. */
  stale: boolean;
  /** Archivos que la sostienen (como se leen: relativos a su proyecto). */
  evidenceShown: string[];
  /** Los que ya no existen. */
  missing: string[];
  /** Si está en duda: el detalle del cambio (reason: evidence · stale · el veredicto). */
  doubtWhy: Record<string, any> | null;
  /** Si espera tu visto bueno: por qué (reason: external con `sources` · risky con `flags` · importación). */
  pendingWhy?: Record<string, any> | null;
  task?: TaskRef;
};

export type MemNotebook = { ids: string[]; left: string[]; tokens: number; cap: number };
/** `scope` · `engine` · `old`: una nota «para todo» que es de un proyecto, de un solo motor o ya caducó. */
export type MemSuggestionKind = "merge" | "global" | "core" | "lesson" | "scope" | "engine" | "old";
export type MemSuggestion = { id: string; at: number; kind: MemSuggestionKind; notes: string[]; text: string | null; detail: Record<string, any> | null; status: "open" | "applied" | "dismissed" };
export type MemTend = { at: number; ms: number; evidenced: number; missing: number; stale: number; archived: number; proposed: Record<MemSuggestionKind, number>; calls: number; model: string | null; error?: string };

export type MemEvent = { id: number; noteId: string; at: number; kind: string; session: string | null; detail: Record<string, any> | null; task?: TaskRef };
export type MemRetro = { sessionFile: string; at: number; model: string; result: RetroResult | null; task?: TaskRef };
export type RetroFailure = { sessionFile: string; at: number; tries: number; error: string; runId: string | null; task?: TaskRef };
export type MemImport = { id: string; at: number; title: string; format: string; count: number; source: string | null };
/** Una clave de memoria de proyecto con su nombre (y su proyecto de Pilas, si lo hay). */
export type MemPlace = { key: string; id: string | null; name: string; archived: boolean };
export type MemProject = { id: string; name: string; key: string; archived: boolean };

export type MemOverview = {
  notes: MemNote[];
  episodes: number;
  core: { path: string; text: string; tokens: number; cap: number };
  retros: MemRetro[];
  skippedRetros: number;
  /** Las que no se pudieron repasar y siguen pendientes (Pilas las vuelve a intentar). */
  retroFailures?: RetroFailure[];
  imports: MemImport[];
  events: MemEvent[];
  places: MemPlace[];
  projects: MemProject[];
  /** El cuaderno de cada proyecto, por clave de memoria (M6). */
  notebooks?: Record<string, MemNotebook>;
  /** Lo que Pilas propone al cuidar la memoria. */
  suggestions?: MemSuggestion[];
  /** La última vez que la cuidó. */
  tend?: MemTend | null;
  /** Fuentes de fuera en las que confías (M7): lo que se aprende de ellas no espera. */
  trusted?: string[];
};

export type ExportFormat = "pilas" | "markdown" | "mcp";
export type Flag = { kind: "secret" | "personal" | "risky"; label: string };
export type ExportResult = { path: string; filename: string; format: ExportFormat; count: number; skipped: Array<{ id: string; flags: Flag[] }>; personal: Array<{ id: string; flags: Flag[] }>; projects: number; content?: string };

export type ImportCandidate = {
  key: string;
  text: string;
  kind: MemKind;
  scope: string;
  tags: string[];
  flags: Flag[];
  status: "new" | "known" | "similar";
  match?: { id: string; text: string; score: number };
  truncated?: boolean;
};
export type ImportScope = { id: string; name: string; kind: "global" | "project" | "other"; count: number; suggest: string | null };
export type ImportPreview = {
  format: "pilas" | "mcp" | "json" | "markdown" | "text";
  title: string;
  description?: string;
  scopes: ImportScope[];
  candidates: ImportCandidate[];
  core: string | null;
  counts: { total: number; new: number; known: number; similar: number; risky: number };
  errors: string[];
  projects: MemProject[];
};
export type ImportApplied = { importId: string; title: string; imported: number; pending: number; skipped: number };

export type MemTopic = { id: number; label: string; words: string[]; size: number };
export type MemGraph = { topics: MemTopic[]; assign: Record<string, number>; similar: Array<{ a: string; b: string; score: number; /** Se vio que enseñan cosas distintas. */ distinct?: boolean }>; merged: Array<{ from: string; into: string }>; noVector: string[]; threshold: number };

/** Lo que aprendió Claude Code, solo lectura (§23): las carpetas de cada proyecto y sus notas. `id` = `cc:<ruta>`. */
export type ClaudeNote = { id: string; path: string; from: string; title: string; text: string; updatedAt: number };
export type ClaudeFolder = { name: string; dir: string; notes: ClaudeNote[]; /** Las que no se muestran: traen una contraseña o una llave. */ hidden: number };
export type MemClaude = { projects: Array<{ id: string; dirs: string[] }>; folders: ClaudeFolder[] };

const call = <T>(op: string, args: object = {}) => invoke<T>("memory", { op, args });

export const memoryOverview = () => call<MemOverview>("overview");
export const memoryNote = (id: string) => call<{ note: MemNote; events: MemEvent[] }>("note", { id });
/** Las notas que entraron en el último turno de una conversación que usó alguna (cuando su proceso ya se cerró). */
export const memoryUsed = (session: string) => call<{ notes: MemoryNoteView[] }>("used", { session });
export const memoryClaude = () => call<MemClaude>("claude");
export const memoryClaudeNote = (path: string) => call<{ note: { id: string; body: string } }>("claude-note", { path });
export const memoryClaudeSearch = (query: string) => call<{ hits: string[] }>("claude-search", { query });
export const memoryCreate = (input: { text: string; kind: MemKind; scope: "global" | "project"; project?: string | null; tags?: string[]; pinned?: boolean; expiresAt?: number | null; force?: boolean }) =>
  call<{ status: "saved" | "updated" | "similar"; note: MemNote; score?: number }>("create", input);
export const memoryUpdate = (id: string, patch: Partial<{ text: string; kind: MemKind; scope: "global" | "project"; project: string | null; tags: string[]; pinned: boolean; expiresAt: number | null; notebookOff: boolean }>) =>
  call<{ note: MemNote }>("update", { id, patch });
export const memorySetState = (ids: string[], state: MemState) => call<{ changed: string[] }>("state", { ids, state });
export const memoryRate = (id: string, verdict: "useful" | "irrelevant" | "wrong", session?: string | null) => call<{ state: MemState }>("rate", { id, verdict, session: session ?? null });
export const memoryForgetNow = (ids: string[]) => call<{ gone: string[] }>("forget", { ids });
export const memoryCore = (text: string) => call<{ core: MemOverview["core"] }>("core", { text });
export type MemHit = { id: string; score: number; via: "embeddings" | "palabras"; text: string; kind: MemKind; scope: "global" | "project"; project: string | null };
/** Buscar en la memoria; `quick` = solo por palabras, sin esperar al modelo (Ctrl+K). */
export const memorySearch = (query: string, archived = false, quick = false, limit?: number) =>
  call<{ hits: MemHit[] }>("search", { query, archived, ...(quick ? { waitMs: 0 } : {}), ...(limit ? { limit } : {}) });
export const memoryProbe = () => call<{ ok: boolean; mode: string; ms?: number; error?: string }>("probe");
export const memoryBackfill = () => call<{ done: number }>("backfill");
export const memoryMerge = (ids: string[], text: string) => call<{ note: MemNote }>("merge", { ids, text });
export const memoryExport = (opts: { ids: string[]; format: ExportFormat; title: string; anonymize: boolean; include?: string[]; withCore?: boolean; dry?: boolean; inline?: boolean }) =>
  call<ExportResult>("export", opts);
/** Muestra en su carpeta un archivo que Memoria acaba de guardar (solo esos). */
export const memoryReveal = (path: string) => invoke<void>("memory_reveal", { path });
export const memoryImportPreview = (content: string, name?: string) => call<ImportPreview>("import-preview", { content, name });
export const memoryImportApply = (opts: { content: string; name?: string; title?: string; scopes: Record<string, string | null>; skip?: string[]; choices?: Record<string, "import" | "skip"> }) =>
  call<ImportApplied>("import-apply", opts);
export const memoryImportUndo = (id: string) => call<{ changed: string[] }>("import-undo", { id });
export const memoryGraph = () => call<MemGraph>("graph");
/** Aplicar lo que Pilas propone (con tu texto, si lo cambiaste) o descartarlo. */
export const memorySuggestionApply = (id: string, text?: string) => call<{ note?: MemNote; core?: MemOverview["core"] }>("suggestion-apply", { id, ...(text !== undefined ? { text } : {}) });
export const memorySuggestionDismiss = (id: string) => call<{ ok: boolean }>("suggestion-dismiss", { id });
/** Aplicar varias tal como se proponen, y deshacerlas. */
export const memorySuggestionsApply = (ids: string[]) => call<{ done: string[]; failed: string[] }>("suggestions-apply", { ids });
export const memorySuggestionsUndo = (ids: string[]) => call<{ ok: boolean }>("suggestions-undo", { ids });
/** Confiar (o dejar de confiar) en fuentes de fuera; al confiar, lo que esperaba solo por ellas se usa ya. */
export const memoryTrust = (sources: string[], trusted: boolean) => call<{ trusted: string[]; approved: string[] }>("trust", { sources, trusted });
/** Que Pilas la cuide ahora (evidencia, vigencia, propuestas), sin esperar a su rato libre. */
export const memoryTendNow = () => invoke<MemTend>("memory_tend_now");

// ── Cambios mientras la ves: una marca barata (fecha de la base y su WAL), consultada cada pocos
//    segundos solo mientras alguien la escucha (Memoria abierta o el número del menú).
let stamp = "";
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();
async function poll() {
  try {
    const s = await invoke<string>("memory_stamp");
    if (s !== stamp) {
      stamp = s;
      listeners.forEach((l) => l());
    }
  } catch {
    // Pilas de antes (sin el comando): no hay marca.
  }
}
function subscribe(l: () => void) {
  listeners.add(l);
  if (!timer) {
    void poll();
    timer = setInterval(() => void poll(), 4000);
  }
  return () => {
    listeners.delete(l);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}
/** La marca de la memoria: cambia cuando una tarea (o tú) guarda, corrige o califica algo. */
export function useMemoryStamp(): string {
  return useSyncExternalStore(subscribe, () => stamp);
}
/** Después de un cambio hecho desde la ventana: que todos los que escuchan se enteren ya. */
export function memoryTouched() {
  void poll();
}

/** El número del menú: lo que espera que decidas (en espera, en duda, vencidas y lo que Pilas propone). */
export function useMemoryReview(): number {
  const s = useMemoryStamp();
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    invoke<number>("memory_review_count").then(
      (v) => alive && setN(v),
      () => alive && setN(0),
    );
    return () => {
      alive = false;
    };
  }, [s]);
  return n;
}

/** Cómo se llama cada clase de nota. */
export const KIND_LABEL: Record<string, string> = { lesson: "lección", fact: "dato", episode: "episodio" };

/** Por qué no se pudo repasar una conversación, en palabras. Lo que no se reconoce va tal cual. */
export function retroWhy(error: string): string {
  if (/tardó más de/i.test(error)) return "tardó demasiado";
  if (/ningún modelo con cuenta/i.test(error)) return "no hay un modelo con cuenta para hacerlo";
  if (/\b429\b|rate.?limit|quota|usage limit/i.test(error)) return "el modelo llegó a su límite de uso";
  if (/fetch failed|network|socket|timed? ?out|ENOTFOUND|ECONN|EAI_AGAIN/i.test(error)) return "no hubo conexión con el modelo";
  if (/formato pedido/i.test(error)) return "el modelo contestó algo que no se entiende";
  return error;
}
