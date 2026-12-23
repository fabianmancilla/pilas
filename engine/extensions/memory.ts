/**
 * Pilas · memoria con presupuesto fijo de tokens.
 *
 * Capas (ver docs/DESARROLLO.md):
 *   1 Núcleo      ~/.pilas/agent/memory/core.md → sección fija del system prompt (tope ~150 tokens; cacheable)
 *   1b Cuaderno   lo comprobado del proyecto actual → otra sección fija (tope 600 tokens; docs/UX-MEMORIA.md §20)
 *   3 Lecciones   lesson/fact en SQLite → por turno, las más relevantes dentro de PILAS_MEMORY_BUDGET (800 tokens);
 *                 puntaje y corte en lib/memory-recall.ts (docs/UX-MEMORIA.md §19 y §22)
 *   3b De Claude  lo que Claude Code aprendió por su cuenta, solo lectura → su índice fijo y hasta 2 notas por turno
 *                 (lib/claude-memory.ts; docs/UX-MEMORIA.md §23)
 *   4 Episodios   episode en SQLite → solo con memory_search
 * Las capas 0 (sesión), 2 (AGENTS.md) y 5 (skills) las resuelve Pi.
 *
 * Qué entra y qué hacen las herramientas lo decide lib/memory-turn.ts, el mismo para Claude Code
 * (workers/claude-rpc.ts); aquí solo está cómo se le entrega a Pi.
 *
 * La recuperación por turno es efímera: se antepone al mensaje del usuario solo en las llamadas
 * de ese turno (hook `context`) y no se guarda en la sesión, así el contexto no crece con ella.
 * La UI recibe qué notas se usaron vía setWidget("pilas:memory").
 *
 * M7 (docs/UX-MEMORIA.md §21): lo que la conversación lee de fuera queda anotado (`pilas-external`) y lo
 * que guarde desde ahí espera tu visto bueno; una tarea sin memoria (`PILAS_MEMORY=0` o
 * `/pilas-memory off`) ni usa ni guarda notas —sí «Siempre presente», que son tus indicaciones—.
 */
import { join } from "node:path";
import { projectRoot } from "../lib/project.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { lessonsFor } from "../lib/lessons.ts";
import { MEMORY_CHANGED, memoryRuntime } from "../lib/memory-runtime.ts";
import { externalSources, memoryOff, noteExternal, restoreMemoryMode, setMemoryOff, unsavedExternal } from "../lib/memory-taint.ts";
import { lastAnswer, MEMORY_SPECS, MEMORY_TOOLS, MEMORY_WIDGET, memorySnapshot, type MemoryTool, NO_NOTEBOOK, notebookOf, readCore, type Recall, recallBlock, recallMark, recallTurn, runMemoryTool, SAVE_GUIDELINE } from "../lib/memory-turn.ts";

type UI = { setWidget: (key: string, lines: string[] | undefined) => void };

export default function (pi: ExtensionAPI) {
  const { dir, embedder, store, claude } = memoryRuntime();
  // Lo que es solo de Claude Code (sus herramientas) aquí no entra, y al revés (memory-rules.ts › forEngine).
  store.engine = "pi";
  const corePath = join(dir, "core.md");

  let ui: UI | undefined;
  let cwd = process.cwd();
  let sessionFile: string | null = null;
  let recall: Recall | undefined;
  let core = readCore(corePath);
  // Cuaderno del proyecto: qué notas van fijas en el prompt (no compiten en el recuerdo de cada turno).
  let notebook = NO_NOTEBOOK();
  let notebookLogged = "";
  let fromClaude: string | undefined;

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
      const next = memoryOff() ? active.filter((t) => !(MEMORY_TOOLS as readonly string[]).includes(t)) : [...new Set([...active, ...MEMORY_TOOLS])];
      if (next.length !== active.length) pi.setActiveTools(next);
    } catch {
      /* Pi sin herramientas activas todavía */
    }
  };

  const publish = () => {
    if (!ui) return;
    try {
      ui.setWidget(MEMORY_WIDGET, [JSON.stringify(memorySnapshot({ embedder, store, claude, corePath, core, project: project(), notebook, recall }))]);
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
    restoreMemoryMode(ctx.sessionManager.getEntries() as any[], (type, data) => pi.appendEntry(type, data));
    applyMode();
    publish();
    void embedder
      .warmup()
      .then(() => claude?.backfill(project()))
      .catch(() => undefined);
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
    // Capa 1b: el cuaderno de este proyecto, también fijo (solo cambia cuando cambia la memoria). En una
    // tarea sin memoria, ni cuaderno ni recuerdo (Siempre presente sí: son tus indicaciones).
    try {
      notebook = notebookOf(store, project());
      if (notebook.text) event.systemPromptOptions.sections["cuaderno_proyecto"] = notebook.text;
      else delete event.systemPromptOptions.sections["cuaderno_proyecto"];
      const key = [...notebook.ids].join(",");
      if (key !== notebookLogged) {
        notebookLogged = key;
        // Rastro para la retrospectiva: qué estuvo presente (no entra al contexto del modelo).
        if (key) pi.appendEntry("pilas-notebook", { ids: [...notebook.ids] });
      }
    } catch (err) {
      ctx.ui.notify(`Memoria: no pude armar el cuaderno (${err instanceof Error ? err.message : err})`, "warning");
    }

    // Lo que Claude Code sabe de esta carpeta (claude-memory.ts): su índice y dónde está lo de sus repositorios.
    // Se arma una vez por proceso, para no rehacer el prompt cada vez que Claude guarda algo.
    try {
      if (memoryOff()) delete event.systemPromptOptions.sections["memoria_claude"];
      else {
        fromClaude ??= claude?.prompt(project(), { index: true }) ?? "";
        if (fromClaude) event.systemPromptOptions.sections["memoria_claude"] = fromClaude;
      }
    } catch (err) {
      ctx.ui.notify(`Memoria: no pude leer la de Claude Code (${err instanceof Error ? err.message : err})`, "warning");
    }

    if (event.messageType === "user" && event.prompt?.trim()) {
      try {
        const branch = ctx.sessionManager.getBranch() as any[];
        recall = await recallTurn(store, {
          text: event.prompt,
          previous: lastAnswer(branch.filter((e) => e.type === "message").map((e) => e.message)),
          project: project(),
          session: sessionFile ?? ctx.sessionManager.getSessionFile() ?? null,
          compactedAt: Math.max(0, ...branch.filter((e) => e.type === "compaction").map((e) => Date.parse(e.timestamp) || 0)),
          notebook: notebook.ids,
          claude,
        });
        // Rastro para la retrospectiva (no entra al contexto del modelo).
        if (recall) pi.appendEntry("pilas-recall", recallMark(recall));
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
    const block = recallBlock(recall.hits, recall.claude);
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role !== "user") continue;
      const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
      msgs[i] = { ...m, content: [{ type: "text", text: block }, ...content] };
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

  // Las herramientas (memory-turn.ts): las mismas que ve Claude Code.
  const LABELS: Record<MemoryTool, { label: string; snippet?: string; guidelines?: string[] }> = {
    memory_search: { label: "Buscar en memoria", snippet: "Search long-term memory, including past session episodes" },
    memory_save: { label: "Guardar en memoria", snippet: "Save a durable lesson, fact or episode to long-term memory", guidelines: [SAVE_GUIDELINE] },
    memory_forget: { label: "Borrar de memoria" },
  };
  for (const name of MEMORY_TOOLS) {
    const { label, snippet, guidelines } = LABELS[name];
    pi.registerTool({
      name,
      label,
      description: MEMORY_SPECS[name].description,
      ...(snippet ? { promptSnippet: snippet } : {}),
      ...(guidelines ? { promptGuidelines: guidelines } : {}),
      parameters: MEMORY_SPECS[name].parameters,
      async execute(_id: string, params: any, _signal: unknown, _onUpdate: unknown, ctx: any) {
        cwd = ctx.cwd;
        persistExternal();
        const r = await runMemoryTool(name, params, { store, claude, project: project(), session: sessionFile ?? ctx.sessionManager.getSessionFile() ?? null });
        if (name !== "memory_search") publish();
        return { content: [{ type: "text", text: r.text }], details: r.details };
      },
    } as any);
  }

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
