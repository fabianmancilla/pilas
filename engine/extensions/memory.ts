/**
 * Pilas · memoria con presupuesto fijo de tokens.
 *
 * Capas (ver docs/DESARROLLO.md):
 *   1 Núcleo      ~/.pilas/agent/memory/core.md → sección fija del system prompt (tope ~150 tokens; cacheable)
 *   3 Lecciones   lesson/fact en SQLite → por turno, las más relevantes dentro de PILAS_MEMORY_BUDGET (800 tokens)
 *   4 Episodios   episode en SQLite → solo con memory_search
 * Las capas 0 (sesión), 2 (AGENTS.md) y 5 (skills) las resuelve Pi.
 *
 * La recuperación por turno es efímera: se antepone al mensaje del usuario solo en las llamadas
 * de ese turno (hook `context`) y no se guarda en la sesión, así el contexto no crece con ella.
 * La UI recibe qué notas se usaron vía setWidget("pilas:memory").
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectRoot } from "../lib/project.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { lessonsFor } from "../lib/lessons.ts";
import { approxTokens, type Hit, type Kind } from "../lib/memory-store.ts";
import { MEMORY_CHANGED, memoryRuntime } from "../lib/memory-runtime.ts";

const BUDGET = Number(process.env.PILAS_MEMORY_BUDGET) || 800;
const CORE_CAP = Number(process.env.PILAS_MEMORY_CORE_CAP) || 150;
const MIN_SCORE = 0.32; // calibrado con engine/scripts/memory-test.ts (nota correcta p10 ≈ 0.35)
const RELATIVE_WINDOW = 0.12; // no inyectar notas muy por debajo de la mejor
const MAX_NOTES = 6;
const WIDGET_KEY = "pilas:memory";

const CORE_SEED = `- Escribe en español de México; directo, sin relleno.
- Windows 11; en proyectos del usuario se usa npm.
- Antes de instalar algo en el sistema o usar credenciales, pregunta.
`;

type UI = { setWidget: (key: string, lines: string[] | undefined) => void };

function readCore(path: string): { text: string; truncated: boolean } {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, CORE_SEED, "utf8");
  }
  const raw = readFileSync(path, "utf8").trim();
  const max = Math.floor(CORE_CAP * 3.5);
  return raw.length > max ? { text: raw.slice(0, max), truncated: true } : { text: raw, truncated: false };
}

function pickWithinBudget(hits: Hit[]): Hit[] {
  if (!hits.length) return [];
  const top = hits[0].score;
  const out: Hit[] = [];
  let used = 0;
  for (const h of hits) {
    if (out.length >= MAX_NOTES) break;
    if (h.via === "embeddings" && (h.score < MIN_SCORE || h.score < top - RELATIVE_WINDOW)) continue;
    const cost = approxTokens(h.text) + 6;
    if (used + cost > BUDGET) continue;
    out.push(h);
    used += cost;
  }
  return out;
}

const fmtNote = (h: { id: string; kind: Kind; scope: string; text: string }) =>
  `- [${h.id}${h.scope === "project" ? "·proyecto" : ""}] ${h.text}`;

export default function (pi: ExtensionAPI) {
  const { dir, embedder, store } = memoryRuntime();
  const corePath = join(dir, "core.md");

  let ui: UI | undefined;
  let cwd = process.cwd();
  let sessionFile: string | null = null;
  let recall: { block: string; hits: Hit[]; query: string; tokens: number; ms: number } | undefined;
  let core = readCore(corePath);

  const project = () => projectRoot(cwd);

  const publish = () => {
    if (!ui) return;
    const snapshot = {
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
      counts: store.count(),
      budget: BUDGET,
      corePath,
      coreTokens: approxTokens(core.text),
      coreTruncated: core.truncated,
      project: project(),
      lastRecall: recall
        ? { query: recall.query, tokens: recall.tokens, ms: recall.ms, notes: recall.hits.map((h) => ({ id: h.id, kind: h.kind, scope: h.scope, text: h.text, score: +h.score.toFixed(3), via: h.via })) }
        : null,
    };
    try {
      ui.setWidget(WIDGET_KEY, [JSON.stringify(snapshot)]);
    } catch {
      /* UI no lista */
    }
  };

  pi.events.on(MEMORY_CHANGED, () => publish());

  // Carga el modelo en segundo plano; al terminar, calcula embeddings pendientes.
  embedder
    .warmup()
    .then(() => store.backfill())
    .catch(() => undefined)
    .finally(publish);

  pi.on("session_start", async (_event, ctx) => {
    ui = ctx.ui as unknown as UI;
    cwd = ctx.cwd;
    sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    recall = undefined;
    publish();
  });

  pi.on("before_agent_start", async (event, ctx) => {
    cwd = ctx.cwd;
    // Capa 1: núcleo como sección estable del system prompt (Pi solo parcha si cambia).
    core = readCore(corePath);
    if (core.text) event.systemPromptOptions.sections["memoria_usuario"] = core.text;

    recall = undefined;
    if (event.messageType === "user" && event.prompt?.trim() && !event.prompt.trim().startsWith("/")) {
      const t0 = performance.now();
      try {
        const hits = await store.search(event.prompt, { project: project(), kinds: ["lesson", "fact"], limit: 20, waitMs: 4000 });
        const chosen = pickWithinBudget(hits);
        if (chosen.length) {
          const block = `<memoria_relevante>\n${chosen.map(fmtNote).join("\n")}\n</memoria_relevante>`;
          recall = { block, hits: chosen, query: event.prompt, tokens: approxTokens(block), ms: Math.round(performance.now() - t0) };
          store.markUsed(
            chosen.map((h) => h.id),
            sessionFile ?? ctx.sessionManager.getSessionFile() ?? null,
          );
          // Rastro para la retrospectiva (no entra al contexto del modelo).
          pi.appendEntry("pilas-recall", { query: event.prompt.slice(0, 300), ids: chosen.map((h) => h.id) });
        }
      } catch (err) {
        ctx.ui.notify(`Memoria: no pude buscar (${err instanceof Error ? err.message : err})`, "warning");
      }
    }
    publish();
  });

  // Capa 3: inyección efímera, solo en las llamadas de este turno.
  pi.on("context", async (event) => {
    if (!recall) return;
    const msgs = event.messages as any[];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role !== "user") continue;
      const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
      msgs[i] = { ...m, content: [{ type: "text", text: recall.block }, ...content] };
      return { messages: msgs };
    }
  });

  pi.on("agent_settled", async () => {
    recall = undefined; // la próxima petición buscará de nuevo
  });

  // Subagentes: no ven esta conversación ni cargan esta extensión. Las lecciones relevantes para su
  // tarea van al final de lo que se les pide, como con claude_code (no al retomar uno: ya las tiene).
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "Agent") return;
    const input = (event as any).input as { prompt?: unknown; resume?: unknown } | undefined;
    if (!input || typeof input.prompt !== "string" || !input.prompt.trim() || input.resume) return;
    const lessons = await lessonsFor(input.prompt, ctx.cwd);
    if (lessons.block) input.prompt += lessons.block;
  });

  pi.registerTool({
    name: "memory_search",
    label: "Buscar en memoria",
    description:
      "Search long-term memory (lessons, facts, past session episodes) beyond what <memoria_relevante> already shows.",
    promptSnippet: "Search long-term memory, including past session episodes",
    parameters: Type.Object({
      query: Type.String(),
      kinds: Type.Optional(Type.Array(StringEnum(["lesson", "fact", "episode"] as const))),
      limit: Type.Optional(Type.Number({ minimum: 1, maximum: 20 })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      cwd = ctx.cwd;
      const hits = await store.search(params.query, {
        project: project(),
        kinds: (params.kinds as Kind[] | undefined) ?? ["lesson", "fact", "episode"],
        limit: params.limit ?? 8,
        waitMs: 8000,
      });
      const text = hits.length
        ? hits.map((h) => `${fmtNote(h)} (${h.kind}, ${h.score.toFixed(2)})`).join("\n")
        : "Sin resultados.";
      return { content: [{ type: "text", text }], details: { count: hits.length, via: hits[0]?.via } };
    },
  });

  pi.registerTool({
    name: "memory_save",
    label: "Guardar en memoria",
    description:
      "Save a durable memory: lesson (rule learned from experience), fact (stable info about user/machine/project) or episode (session summary). Not for task progress. scope 'project' = only this repo. If a similar note exists you get its id: retry with replaces=<id> to update it, or force=true.",
    promptSnippet: "Save a durable lesson, fact or episode to long-term memory",
    promptGuidelines: [
      "Use memory_save when you learn something durable (a fix, a pitfall, a user preference); keep it one or two sentences, self-contained.",
    ],
    parameters: Type.Object({
      text: Type.String(),
      kind: StringEnum(["lesson", "fact", "episode"] as const),
      scope: StringEnum(["global", "project"] as const),
      replaces: Type.Optional(Type.String({ description: "id of the note to update" })),
      force: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      cwd = ctx.cwd;
      const r = await store.save({
        text: params.text,
        kind: params.kind as Kind,
        scope: params.scope as "global" | "project",
        project: project(),
        source: sessionFile ?? ctx.sessionManager.getSessionFile() ?? null,
        replaces: params.replaces,
        force: params.force,
        origin: "tool",
      });
      publish();
      const text =
        r.status === "similar"
          ? `No guardé: ya existe una nota parecida (${r.score.toFixed(2)}): [${r.note.id}] ${r.note.text}\nUsa replaces="${r.note.id}" para actualizarla o force=true si es distinta.`
          : `${r.status === "saved" ? "Guardada" : "Actualizada"} [${r.note.id}] (${r.note.kind}, ${r.note.scope}).`;
      return { content: [{ type: "text", text }], details: { status: r.status, id: r.note.id } };
    },
  });

  pi.registerTool({
    name: "memory_forget",
    label: "Borrar de memoria",
    description: "Delete a memory note by id (when it is wrong or obsolete).",
    parameters: Type.Object({ id: Type.String() }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      // Nada se borra de golpe (docs/UX-MEMORIA.md §7): va a la Papelera de Memoria, 30 días.
      const note = store.get(params.id);
      if (note && note.state !== "archived") store.archive([note.id], { by: "tool", session: sessionFile ?? ctx.sessionManager.getSessionFile() ?? null });
      publish();
      return {
        content: [{ type: "text", text: note ? `Borrada [${note.id}] ${note.text}` : `No existe la nota ${params.id}.` }],
        details: { deleted: !!note },
      };
    },
  });

  // Control desde la UI (sin pasar por el modelo).
  pi.registerCommand("pilas-memory-forget", {
    description: "Pilas: borra una nota de memoria (/pilas-memory-forget <id>)",
    handler: async (args, ctx) => {
      const id = (args ?? "").trim();
      if (!store.get(id)) ctx.ui.notify(`No existe la nota ${args}`, "warning");
      else store.archive([id], { by: "user" });
      publish();
    },
  });

  pi.registerCommand("pilas-memory-list", {
    description: "Pilas: publica la lista de notas para la UI",
    handler: async (_args, ctx) => {
      const notes = store.list(200).map(({ id, kind, scope, project, text, uses, updatedAt }) => ({ id, kind, scope, project, text, uses, updatedAt }));
      try {
        (ctx.ui as unknown as UI).setWidget("pilas:memory-list", [JSON.stringify({ v: 1, notes })]);
      } catch {
        /* UI no lista */
      }
    },
  });
}
