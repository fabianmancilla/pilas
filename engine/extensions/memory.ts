/**
 * Pilas · memoria con presupuesto fijo de tokens.
 *
 * Capas (ver docs/DESARROLLO.md):
 *   1 Núcleo      ~/.pilas/agent/memory/core.md → sección fija del system prompt (tope ~150 tokens; cacheable)
 *   1b Cuaderno   lo comprobado del proyecto actual → otra sección fija (tope 600 tokens; docs/UX-MEMORIA.md §20)
 *   3 Lecciones   lesson/fact en SQLite → por turno, las más relevantes dentro de PILAS_MEMORY_BUDGET (800 tokens);
 *                 puntaje y corte en lib/memory-recall.ts (docs/UX-MEMORIA.md §19)
 *   4 Episodios   episode en SQLite → solo con memory_search
 * Las capas 0 (sesión), 2 (AGENTS.md) y 5 (skills) las resuelve Pi.
 *
 * La recuperación por turno es efímera: se antepone al mensaje del usuario solo en las llamadas
 * de ese turno (hook `context`) y no se guarda en la sesión, así el contexto no crece con ella.
 * La UI recibe qué notas se usaron vía setWidget("pilas:memory").
 *
 * M7 (docs/UX-MEMORIA.md §21): lo que la conversación lee de fuera queda anotado (`pilas-external`) y lo
 * que guarde desde ahí espera tu visto bueno; una tarea sin memoria (`PILAS_MEMORY=0` o
 * `/pilas-memory off`) ni usa ni guarda notas —sí «Siempre presente», que son tus indicaciones—.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectRoot } from "../lib/project.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { lessonsFor } from "../lib/lessons.ts";
import { approxTokens, type Hit, type Kind } from "../lib/memory-store.ts";
import { pickRecall, TURN } from "../lib/memory-recall.ts";
import { MEMORY_CHANGED, memoryRuntime } from "../lib/memory-runtime.ts";
import { externalOf, externalSeen, externalSources, memoryOff, noteExternal, resetExternal, setMemoryOff, unsavedExternal } from "../lib/memory-taint.ts";

const MEMORY_TOOLS = ["memory_search", "memory_save", "memory_forget"];

const BUDGET = Number(process.env.PILAS_MEMORY_BUDGET) || 800;
const CORE_CAP = Number(process.env.PILAS_MEMORY_CORE_CAP) || 150;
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
  // Cuaderno del proyecto: qué notas van fijas en el prompt (no compiten en el recuerdo de cada turno).
  let notebook: { ids: Set<string>; tokens: number; cap: number } = { ids: new Set(), tokens: 0, cap: 0 };
  let notebookLogged = "";

  const project = () => projectRoot(cwd);

  // Lo leído de fuera (aquí o en un subagente, que anota el guardián) se deja en la sesión: la
  // retrospectiva lo ve y, al retomar la conversación, sigue marcada.
  const persistExternal = () => {
    const fresh = unsavedExternal();
    if (fresh.length) pi.appendEntry("pilas-external", { sources: fresh });
  };

  // Sin memoria: fuera las herramientas de memoria (el modelo ni las ve); con memoria, de vuelta.
  const applyMode = () => {
    try {
      const active = pi.getActiveTools();
      const next = memoryOff() ? active.filter((t) => !MEMORY_TOOLS.includes(t)) : [...new Set([...active, ...MEMORY_TOOLS])];
      if (next.length !== active.length) pi.setActiveTools(next);
    } catch {
      /* Pi sin herramientas activas todavía */
    }
  };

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
      off: memoryOff(),
      external: externalSeen().length,
      notebook: { ids: [...notebook.ids], tokens: notebook.tokens, cap: notebook.cap },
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
    const entries = ctx.sessionManager.getEntries() as any[];
    resetExternal(externalOf(entries));
    // Pilas dice si la tarea va sin memoria (PILAS_MEMORY); sin Pilas, lo último que se pidió aquí.
    const marks = entries.filter((e) => e.type === "custom" && e.customType === "pilas-no-memory");
    const off = process.env.PILAS_MEMORY !== undefined ? process.env.PILAS_MEMORY === "0" : marks.length > 0 && marks[marks.length - 1].data?.off !== false;
    setMemoryOff(off);
    if (off && marks[marks.length - 1]?.data?.off !== true) pi.appendEntry("pilas-no-memory", { off: true });
    applyMode();
    publish();
  });

  // Lo que entra de fuera (la sesión principal; lo de los subagentes lo anota el guardián). Se anota
  // al pedirla (`tool_call`): Pi revisa una por una las herramientas de un mismo mensaje antes de
  // correrlas juntas, así un `memory_save` en paralelo con un `curl` ya la ve. Al terminar, lo que solo
  // se sabe con el resultado (lo que Claude Code leyó).
  pi.on("tool_result", async (event: any, ctx) => {
    noteExternal(externalSources(event.toolName, event.input, { cwd: ctx.cwd, details: event.details }));
    persistExternal();
  });
  pi.on("turn_end", async () => persistExternal());

  pi.on("before_agent_start", async (event, ctx) => {
    cwd = ctx.cwd;
    // Capa 1: núcleo como sección estable del system prompt (Pi solo parcha si cambia).
    core = readCore(corePath);
    if (core.text) event.systemPromptOptions.sections["memoria_usuario"] = core.text;
    recall = undefined;
    if (memoryOff()) {
      // Tarea sin memoria: ni cuaderno ni recuerdo (Siempre presente sí: son tus indicaciones).
      delete event.systemPromptOptions.sections["cuaderno_proyecto"];
      notebook = { ids: new Set(), tokens: 0, cap: 0 };
      publish();
      return;
    }
    // Capa 1b: el cuaderno de este proyecto, también fijo (solo cambia cuando cambia la memoria).
    try {
      const nb = store.notebook(project());
      notebook = { ids: new Set(nb.notes.map((n) => n.id)), tokens: nb.tokens, cap: nb.cap };
      if (nb.notes.length) event.systemPromptOptions.sections["cuaderno_proyecto"] = `Cuaderno de este proyecto (lo comprobado):\n${nb.notes.map((n) => `- [${n.id}] ${n.text}`).join("\n")}`;
      const key = [...notebook.ids].join(",");
      if (key !== notebookLogged) {
        notebookLogged = key;
        // Rastro para la retrospectiva: qué estuvo presente (no entra al contexto del modelo).
        if (key) pi.appendEntry("pilas-notebook", { ids: [...notebook.ids] });
      }
    } catch (err) {
      ctx.ui.notify(`Memoria: no pude armar el cuaderno (${err instanceof Error ? err.message : err})`, "warning");
    }

    if (event.messageType === "user" && event.prompt?.trim() && !event.prompt.trim().startsWith("/")) {
      const t0 = performance.now();
      try {
        const hits = await store.search(event.prompt, { project: project(), kinds: ["lesson", "fact"], limit: 20, waitMs: 4000 });
        // Lo que ya va en el cuaderno no se repite; lo que cita archivos que ya no existen queda en duda.
        const session = sessionFile ?? ctx.sessionManager.getSessionFile() ?? null;
        const chosen = pickRecall(store.usable(hits.filter((h) => !notebook.ids.has(h.id)), session), TURN, BUDGET);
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
    noteExternal(externalSources(event.toolName, (event as any).input, { cwd: ctx.cwd }));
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
      if (memoryOff()) return { content: [{ type: "text", text: "Esta tarea va sin memoria: no guardé nada." }], details: { status: "off" } };
      persistExternal();
      const r = await store.save({
        text: params.text,
        kind: params.kind as Kind,
        scope: params.scope as "global" | "project",
        project: project(),
        source: sessionFile ?? ctx.sessionManager.getSessionFile() ?? null,
        replaces: params.replaces,
        force: params.force,
        origin: "tool",
        external: externalSeen(),
      });
      publish();
      const waiting = r.status !== "similar" && r.note.state === "pending";
      const text =
        r.status === "similar"
          ? `No guardé: se parece (${r.score.toFixed(2)}) a [${r.note.id}] ${r.note.text}\nSi ya lo dice, no hagas nada; si la corrige o completa, usa replaces="${r.note.id}" con la versión completa; si es otra cosa, force=true.`
          : `${r.status === "saved" ? "Guardada" : "Actualizada"} [${r.note.id}] (${r.note.kind}, ${r.note.scope})${waiting ? "; espera el visto bueno del usuario antes de usarse (esta conversación leyó contenido de fuera o el texto parece riesgoso)" : ""}.`;
      return { content: [{ type: "text", text }], details: { status: r.status, id: r.note.id, waiting } };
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
  pi.registerCommand("pilas-memory", {
    description: "Pilas: esta tarea usa la memoria o no (/pilas-memory on|off)",
    handler: async (args, ctx) => {
      const want = (args ?? "").trim().toLowerCase();
      if (want !== "on" && want !== "off") {
        ctx.ui.notify(`Memoria ${memoryOff() ? "apagada" : "encendida"} en esta tarea (/pilas-memory on|off)`, "info");
        return;
      }
      const off = want === "off";
      if (off !== memoryOff()) pi.appendEntry("pilas-no-memory", { off });
      setMemoryOff(off);
      recall = undefined;
      applyMode();
      publish();
    },
  });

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
