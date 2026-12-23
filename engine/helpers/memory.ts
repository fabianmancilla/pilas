/**
 * Memoria desde la ventana (docs/UX-MEMORIA.md §16): el único camino para que Pilas (Rust) lea y
 * cambie la memoria. Una operación por llamada; Rust la lanza con el servicio de embeddings cuando
 * hace falta (`src-tauri/src/memory.rs`) y anota proyectos y tareas en la respuesta.
 *
 *   echo '{"op":"overview"}' | node engine/helpers/memory.ts
 *   → {"notes":[…],"core":{…},"retros":[…],"imports":[…],…}   ó   {"error":"…"}
 *
 * Operaciones: overview · note · create · update · state · rate · forget · core · search · probe ·
 * backfill · move-project · merge · export · import-preview · import-apply · import-undo · graph ·
 * suggestion-apply · suggestions-apply · suggestions-undo · suggestion-dismiss · tend (sin modelo; con modelo: helpers/memory-tend.ts) · trust ·
 * claude · claude-note · claude-search (lo de Claude Code, solo lectura).
 * Con PI_CODING_AGENT_DIR = la carpeta del agente (Rust la pone; sin ella, ~/.pilas/agent).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Embedder } from "../lib/embedder.ts";
import { exportNotes, previewImport, applyImport, type ExportFormat, type ImportChoice } from "../lib/memory-io.ts";
import { missingEvidence, showPath } from "../lib/memory-evidence.ts";
import { memoryMap } from "../lib/memory-map.ts";
import { applySuggestion, lastTend, tend, undoSuggestion, type CoreIO } from "../lib/memory-tend.ts";
import { areDistinct } from "../lib/memory-tidy.ts";
import { ClaudeMemory } from "../lib/claude-memory.ts";
import { FIND_MIN } from "../lib/memory-recall.ts";
import { lastRecallMark, recallNotes, recallOf } from "../lib/memory-turn.ts";
import { isState, normalizeTags, SIMILAR_AT, stale, type Verdict } from "../lib/memory-rules.ts";
import { approxTokens, MemoryStore, type Kind, type Note, type Scope } from "../lib/memory-store.ts";
import { leave } from "../lib/helper-exit.ts";

const CORE_CAP = Number(process.env.PILAS_MEMORY_CORE_CAP) || 150;

type Input = Record<string, any> & { op?: string };

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function reply(v: unknown) {
  process.stdout.write(`${JSON.stringify(v)}\n`);
}

const agentDir = () => process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pilas", "agent");
const memDir = () => join(agentDir(), "memory");

let embedder: Embedder | undefined;
let store: MemoryStore | undefined;
function open(): { store: MemoryStore; embedder: Embedder } {
  embedder ??= new Embedder();
  store ??= new MemoryStore(join(memDir(), "memory.db"), embedder);
  return { store, embedder };
}

const claudeNotes = (embedder: Embedder) => new ClaudeMemory(join(memDir(), "claude-notes.db"), embedder);

const KINDS: Kind[] = ["lesson", "fact", "episode"];
const kindOf = (k: unknown): Kind => (KINDS.includes(k as Kind) ? (k as Kind) : "fact");
const scopeOf = (s: unknown): Scope => (s === "project" ? "project" : "global");
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : typeof v === "string" ? [v] : []);
const expires = (v: unknown): number | null | undefined => (v === null ? null : typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * Lo que ve la ventana de cada nota (sin el vector): si va en el cuaderno de su proyecto, si se quedó
 * sin refuerzo, su evidencia (como se lee: relativa al proyecto) y, si está en duda, por qué.
 */
function out(n: Note, s: MemoryStore, notebook?: Set<string>) {
  let doubtWhy: Record<string, unknown> | null = null;
  if (n.state === "doubt") {
    const e = s.events(n.id, 40).find((x) => x.kind === "state" && x.detail?.to === "doubt");
    doubtWhy = e?.detail ?? null;
  }
  return {
    ...n,
    vector: s.hasVector(n.id),
    inNotebook: !!notebook?.has(n.id),
    stale: stale(n),
    evidenceShown: n.evidence.map((p) => showPath(p, n.scope === "project" ? n.project : null)),
    missing: n.evidence.length ? missingEvidence(n).map((p) => showPath(p, n.scope === "project" ? n.project : null)) : [],
    doubtWhy,
    // M7: por qué espera tu visto bueno (leyó algo de fuera, parece veneno, llegó en una importación).
    pendingWhy: n.state === "pending" ? s.pendingWhy(n.id) : null,
  };
}

function readCore() {
  const path = join(memDir(), "core.md");
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  return { path, text, tokens: approxTokens(text.trim()), cap: CORE_CAP };
}

/** Escribe core.md de una vez (archivo temporal + renombrar): ningún proceso lee uno a medias. */
function writeCore(text: string) {
  const path = join(memDir(), "core.md");
  mkdirSync(dirname(path), { recursive: true });
  const body = text.replace(/\r\n/g, "\n").trim();
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, body ? `${body}\n` : "", "utf8");
  renameSync(tmp, path);
  return readCore();
}

const norm = (p: string) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

const coreIO = (): CoreIO => ({ cap: CORE_CAP, read: () => readCore().text, write: (t: string) => void writeCore(t) });

/** El cuaderno de cada proyecto que tiene notas (qué entra, qué no cabe, cuántos tokens). */
function notebooks(store: MemoryStore, notes: Note[]) {
  const out: Record<string, { ids: string[]; left: string[]; tokens: number; cap: number }> = {};
  for (const p of new Set(notes.filter((n) => n.scope === "project" && n.project).map((n) => n.project!))) {
    const nb = store.notebook(p);
    out[p] = { ids: nb.notes.map((n) => n.id), left: nb.left.map((n) => n.id), tokens: nb.tokens, cap: nb.cap };
  }
  return out;
}

async function run(input: Input): Promise<unknown> {
  const op = input.op ?? "";
  switch (op) {
    case "overview": {
      const { store } = open();
      let notes = store.all({ archived: true }).filter((n) => n.kind !== "episode");
      const books = notebooks(store, notes);
      // Armar el cuaderno pudo poner en duda lo que cita archivos que ya no existen: releer.
      notes = store.all({ archived: true }).filter((n) => n.kind !== "episode");
      const inBook = new Set(Object.values(books).flatMap((b) => b.ids));
      return {
        notes: notes.map((n) => out(n, store, inBook)),
        notebooks: books,
        suggestions: store.suggestions("open"),
        tend: lastTend(store),
        trusted: store.trustedSources(),
        episodes: store.count().episode,
        core: readCore(),
        retros: store.retros(Number(input.retros) || 80),
        skippedRetros: store.skippedRetros(),
        retroFailures: store.retroFailures(),
        imports: store.imports(),
        // Cuántas veces ayudó o no cada nota en los últimos 90 días ya está en sus contadores; aquí,
        // lo que la ventana necesita para «Cómo lo aprendió»: qué pasó con cada nota y cuándo.
        events: store.eventsSince(Date.now() - 90 * 86_400_000, ["created", "edited", "state", "rated", "imported", "merged", "scope"]).slice(0, 2000),
      };
    }
    case "note": {
      const { store } = open();
      const n = store.get(String(input.id ?? ""));
      if (!n) throw new Error("la nota ya no existe");
      return { note: out(n, store), events: store.events(n.id) };
    }
    case "used": {
      const { store, embedder } = open();
      const last = recallOf(lastRecallMark(String(input.session ?? "")), store, claudeNotes(embedder));
      return { notes: last ? recallNotes(last) : [] };
    }
    // Lo que aprendió Claude Code (§23), solo lectura. `projects` lo pone Rust: la ventana no elige carpetas.
    case "claude":
      return claudeNotes(open().embedder).view(input.projects ?? []);
    case "claude-note": {
      const note = claudeNotes(open().embedder).read(String(input.path ?? ""));
      if (!note) throw new Error("la nota ya no está, o ahora trae una contraseña o una llave");
      return { note };
    }
    case "claude-search":
      return { hits: await claudeNotes(open().embedder).find(String(input.query ?? ""), input.projects ?? []) };
    case "create": {
      const { store } = open();
      const scope = scopeOf(input.scope);
      if (scope === "project" && !input.project) throw new Error("falta el proyecto");
      const r = await store.save({
        text: String(input.text ?? ""),
        kind: kindOf(input.kind),
        scope,
        project: scope === "project" ? String(input.project) : null,
        source: null,
        origin: "user",
        tags: normalizeTags(input.tags),
        pinned: !!input.pinned,
        expiresAt: expires(input.expiresAt) ?? null,
        force: !!input.force,
      });
      return { status: r.status, note: out(r.note, store), score: r.status === "similar" ? r.score : undefined };
    }
    case "update": {
      const { store } = open();
      const p = input.patch ?? {};
      const n = await store.update(
        String(input.id ?? ""),
        {
          text: typeof p.text === "string" ? p.text : undefined,
          kind: p.kind ? kindOf(p.kind) : undefined,
          scope: p.scope ? scopeOf(p.scope) : undefined,
          project: typeof p.project === "string" ? p.project : undefined,
          tags: p.tags !== undefined ? normalizeTags(p.tags) : undefined,
          pinned: typeof p.pinned === "boolean" ? p.pinned : undefined,
          expiresAt: expires(p.expiresAt),
          notebookOff: typeof p.notebookOff === "boolean" ? p.notebookOff : undefined,
        },
        "user",
      );
      return { note: out(n, store) };
    }
    case "state": {
      const { store } = open();
      if (!isState(input.state)) throw new Error("estado desconocido");
      const changed = store.setState(ids(input.ids), input.state, { by: "user" });
      return { changed };
    }
    case "rate": {
      const { store } = open();
      const v = input.verdict as Verdict;
      if (!["useful", "irrelevant", "wrong"].includes(v)) throw new Error("calificación desconocida");
      const state = store.judge(String(input.id ?? ""), v, { by: "user", session: input.session ?? null });
      if (state === "missing") throw new Error("la nota ya no existe");
      return { state };
    }
    case "forget": {
      // Solo lo que ya está en la Papelera se borra de verdad.
      const { store } = open();
      const gone: string[] = [];
      for (const id of ids(input.ids)) {
        if (store.get(id)?.state === "archived" && store.forget(id)) gone.push(id);
      }
      return { gone };
    }
    case "core":
      return { core: writeCore(String(input.text ?? "")) };
    case "search": {
      const { store } = open();
      const query = String(input.query ?? "").trim();
      if (!query) return { hits: [] };
      const pool = store.all({ archived: !!input.archived }).filter((n) => n.kind !== "episode");
      // waitMs 0: solo por palabras, sin esperar al modelo (Ctrl+K).
      const wait = typeof input.waitMs === "number" ? input.waitMs : 8000;
      // Por significado, desde un piso bajo (aquí eliges tú); por palabras, todo lo que coincida.
      const hits = (await store.rank(query, pool, Number(input.limit) || 60, wait)).filter((h) => h.via === "palabras" || h.score >= FIND_MIN);
      const byId = new Map(pool.map((n) => [n.id, n]));
      return {
        hits: hits.map((h) => {
          const n = byId.get(h.id)!;
          return { id: h.id, score: +h.score.toFixed(3), via: h.via, text: n.text, kind: n.kind, scope: n.scope, project: n.project };
        }),
      };
    }
    case "probe": {
      const { embedder } = open();
      const t0 = Date.now();
      const ok = await embedder.ready(Number(input.waitMs) || 20_000);
      if (ok) {
        try {
          await embedder.embedQuery("prueba");
        } catch (err) {
          return { ok: false, mode: embedder.mode, error: err instanceof Error ? err.message : String(err) };
        }
      }
      return { ok, mode: embedder.mode, ms: Date.now() - t0, error: ok ? undefined : (embedder.error ?? "el modelo no terminó de cargar") };
    }
    case "backfill": {
      // Notas sin vector (guardadas con el modelo caído): se calculan ya, sin esperar a otra tarea.
      const { store, embedder } = open();
      if (!(await embedder.ready(30_000))) throw new Error(embedder.error ?? "el modelo de embeddings no está listo");
      return { done: await store.backfill() };
    }
    case "move-project": {
      // Cambiaste la carpeta de un proyecto: sus notas (guardadas por carpeta o repositorio) la siguen.
      const { store } = open();
      const from = norm(String(input.from ?? ""));
      const to = String(input.to ?? "");
      if (!from || !to || from === norm(to)) return { moved: 0 };
      let moved = 0;
      for (const n of store.all({ archived: true })) {
        if (n.scope === "project" && n.project && norm(n.project) === from) {
          await store.update(n.id, { scope: "project", project: to }, "user");
          moved++;
        }
      }
      return { moved };
    }
    case "export": {
      const { store } = open();
      return exportNotes(store, {
        ids: ids(input.ids),
        format: (input.format ?? "pilas") as ExportFormat,
        title: String(input.title ?? "").trim(),
        description: typeof input.description === "string" ? input.description : undefined,
        scopes: (input.scopes ?? {}) as Record<string, string>,
        anonymize: input.anonymize !== false,
        include: ids(input.include),
        core: input.withCore ? readCore().text : undefined,
        version: typeof input.version === "string" ? input.version : undefined,
        dir: typeof input.dir === "string" && input.dir ? input.dir : undefined,
        dry: !!input.dry,
        inline: !!input.inline,
      });
    }
    case "import-preview": {
      const { store } = open();
      return previewImport(store, { content: String(input.content ?? ""), name: typeof input.name === "string" ? input.name : undefined });
    }
    case "import-apply": {
      const { store } = open();
      return applyImport(store, {
        content: String(input.content ?? ""),
        name: typeof input.name === "string" ? input.name : undefined,
        title: typeof input.title === "string" ? input.title : undefined,
        scopes: (input.scopes ?? {}) as Record<string, string | null>,
        skip: ids(input.skip),
        choices: (input.choices ?? {}) as Record<string, ImportChoice>,
      });
    }
    case "merge": {
      const { store } = open();
      const n = await store.merge(ids(input.ids), String(input.text ?? ""), "user");
      return { note: out(n, store) };
    }
    case "import-undo": {
      // Manda a la Papelera lo que trajo una importación (lo que ya cambiaste también: lo ves ahí).
      const { store } = open();
      const changed = store.archive(store.importedBy(String(input.id ?? "")), { by: "user", reason: "importación deshecha" });
      return { changed };
    }
    case "suggestion-apply": {
      const { store } = open();
      const r = await applySuggestion(store, String(input.id ?? ""), { text: typeof input.text === "string" ? input.text : undefined, core: coreIO() });
      return { note: r.note ? out(r.note, store) : undefined, core: r.core !== undefined ? readCore() : undefined };
    }
    case "suggestions-apply": {
      // Varias de una vez, tal como se propusieron. Una que ya no se pueda no detiene a las demás.
      const { store } = open();
      const done: string[] = [];
      const failed: string[] = [];
      for (const id of ids(input.ids)) {
        try {
          await applySuggestion(store, id, { core: coreIO() });
          done.push(id);
        } catch (e) {
          failed.push(e instanceof Error ? e.message : String(e));
        }
      }
      return { done, failed };
    }
    case "suggestions-undo": {
      // De la última a la primera: si dos tocaron la misma nota, queda como estaba al principio.
      const { store } = open();
      for (const id of ids(input.ids).reverse()) await undoSuggestion(store, id, { core: coreIO() });
      return { ok: true };
    }
    case "suggestion-dismiss": {
      const { store } = open();
      store.resolveSuggestion(String(input.id ?? ""), "dismissed");
      return { ok: true };
    }
    case "tend": {
      // Solo lo que no necesita modelo (evidencia, vigencia, Papelera, Siempre presente).
      const { store } = open();
      return tend(store, { core: coreIO(), sessionsDir: join(agentDir(), "sessions") });
    }
    case "trust": {
      // Confiar (o dejar de confiar) en fuentes de fuera. Al confiar, lo que esperaba SOLO por ellas se
      // usa desde ya (lo que además parece veneno sigue esperando).
      const { store } = open();
      const sources = ids(input.sources);
      const trusted = input.trusted !== false;
      store.setTrusted(sources, trusted);
      return { trusted: store.trustedSources(), approved: trusted ? store.approveTrusted() : [] };
    }
    case "graph": {
      const { store } = open();
      const map = memoryMap(store, { similar: Number(input.similar) || undefined });
      // Se parecen pero ya se vio que enseñan cosas distintas: no se ofrece unirlas.
      const distinct = (p: { a: string; b: string }) => {
        const a = store.get(p.a), b = store.get(p.b);
        return !!a && !!b && areDistinct(store, a, b);
      };
      return { ...map, similar: map.similar.map((p) => (p.score >= SIMILAR_AT && distinct(p) ? { ...p, distinct: true } : p)) };
    }
    default:
      throw new Error(`operación desconocida: ${op || "(ninguna)"}`);
  }
}

async function main() {
  const input = JSON.parse((await readStdin()) || "{}") as Input;
  reply(await run(input));
}

main().then(
  () => leave(0),
  (err) => {
    reply({ error: err instanceof Error ? err.message : String(err) });
    leave(1);
  },
);
