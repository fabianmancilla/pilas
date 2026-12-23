/**
 * Pilas · ciclo de auto-mejora.
 *
 *   fricción (automática, 0 tokens) → retrospectiva (modelo barato, fuera del contexto) → memoria
 *
 * 1. Fricción: errores de herramientas, turnos abortados y correcciones del usuario a mitad de
 *    un turno (steer) se guardan como entradas `pilas-friction` en la sesión (engine/lib/friction.ts:
 *    lo mismo hacen los trabajadores de Claude Code y Codex; no entran al contexto).
 * 2. Retrospectiva (engine/lib/retro-core.ts): un modelo barato (PILAS_RETRO_MODEL; vacío = el de
 *    la conversación) recibe la sesión resumida + fricciones + notas usadas + lecciones parecidas
 *    existentes, y devuelve episodio, lecciones nuevas o corregidas, veredicto sobre las notas usadas
 *    y candidatos a skill.
 * 3. Se aplica a la memoria: episodio (kind=episode), lecciones con deduplicación, utilidad de
 *    notas (+1 útil, -1 irrelevante; "incorrecta" se corrige o se borra).
 *
 * Disparadores:
 * - Dentro de Pilas la lanza Pilas al terminar cada ejecución, una a la vez (src-tauri/src/retro.rs
 *   → engine/helpers/retro.ts) y este proceso no se pone al día (PILAS_RETRO_CATCHUP=0).
 * - Pi en una terminal: /pilas-retro para la sesión actual y, al iniciar cada sesión, la puesta al
 *   día de las anteriores sin retrospectiva (sobrevive a cierres bruscos).
 * Una sesión la revisa uno solo a la vez entre todos los procesos (reclamo en la memoria, F2.10).
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { MEMORY_CHANGED, memoryRuntime } from "../lib/memory-runtime.ts";
import { SkillStore } from "../lib/skills-store.ts";
import { completeQuick } from "../lib/thinking.ts";
import { correction, stopped, toolError, type Friction } from "../lib/friction.ts";
import {
  MIN_USER_TURNS,
  needsRetro,
  retroSessionFile,
  runRetro,
  textOf,
  type Complete,
  type Entry,
  type RetroDeps,
  type RetroOutcome,
} from "../lib/retro-core.ts";

export type { RetroOutcome, SkillCandidate } from "../lib/retro-core.ts";

// Vacío: el modelo de la sesión (antes caía en z.ai, que no todos tienen).
const RETRO_MODEL = process.env.PILAS_RETRO_MODEL || "";
const CATCHUP_MAX = 3;
const CATCHUP_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const WIDGET_KEY = "pilas:retro";

type UI = { setWidget: (key: string, lines: string[] | undefined) => void; notify: (m: string, t?: string) => void };

export default function (pi: ExtensionAPI) {
  const { store, embedder } = memoryRuntime();
  const skills = new SkillStore(join(getAgentDir(), "skills"));
  const owner = `pi-${process.pid}`;
  let ui: UI | undefined;
  let running: string | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  // Solo retrospectivas reales (las sesiones omitidas por pocos turnos no traen resultado).
  const prev = store.lastRetro()?.result as RetroOutcome | { skipped: string } | null | undefined;
  let last: RetroOutcome | undefined = prev && "lessons" in prev ? prev : undefined;

  const publish = () => {
    try {
      ui?.setWidget(WIDGET_KEY, [JSON.stringify({ v: 1, running, last: last ?? null, model: RETRO_MODEL || "el de la conversación" })]);
    } catch {
      /* UI no lista */
    }
  };

  /** El modelo de la retrospectiva con el registro de este proceso (o el de la sesión si no está). */
  function deps(ctx: any): RetroDeps {
    const [provider, ...rest] = RETRO_MODEL.split("/");
    const cheap = RETRO_MODEL ? ctx.modelRegistry.find(provider, rest.join("/")) : undefined;
    // Solo con cuenta; si no, el modelo de la sesión.
    const model = cheap && ctx.modelRegistry.hasConfiguredAuth(cheap) ? cheap : ctx.model;
    if (!model) throw new Error("no hay modelo disponible para la retrospectiva");
    const name = `${model.provider}/${model.id}`;
    const complete: Complete = async (systemPrompt, prompt) => {
      const reply = await completeQuick(ctx.modelRegistry, model, { systemPrompt, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] });
      if (reply.stopReason === "error") throw new Error(reply.errorMessage ?? "error del modelo");
      return { text: textOf(reply.content), model: name };
    };
    return { store, skills, complete, model: name };
  }

  // ---------- 1. fricción (sin tokens) ----------
  const friction = (f: Friction) => pi.appendEntry("pilas-friction", f);

  // `tool_execution_end` no trae los argumentos: se guardan al empezar (para saber qué comando falló).
  const argsOf = new Map<string, unknown>();
  pi.on("tool_execution_start", async (event: any) => {
    if (event.toolCallId) argsOf.set(event.toolCallId, event.args);
  });
  pi.on("tool_execution_end", async (event: any) => {
    const args = event.args ?? argsOf.get(event.toolCallId);
    argsOf.delete(event.toolCallId);
    if (event.isError) friction(toolError(event.toolName, args, textOf(event.result?.content)));
  });
  pi.on("input", async (event: any) => {
    if (event.streamingBehavior === "steer") friction(correction(event.text));
  });
  pi.on("agent_settled", async (event: any) => {
    if (event.aborted) friction(stopped());
  });

  // ---------- 2. retrospectiva ----------
  /** Encola trabajo de retrospectiva (uno a la vez en este proceso) y publica su progreso. */
  function enqueue(sessionFile: string, notify: boolean, job: () => Promise<RetroOutcome | undefined | "ocupada">) {
    queue = queue.then(async () => {
      running = sessionFile;
      publish();
      try {
        await embedder.ready(15_000);
        const r = await job();
        if (r === "ocupada") {
          if (notify) ui?.notify("Retrospectiva: ya la está haciendo otro proceso; el resultado queda en la memoria.", "info");
        } else if (r) {
          last = r;
          pi.events.emit(MEMORY_CHANGED, {});
          if (notify || r.lessons.length || r.feedback.length) {
            ui?.notify(`Retrospectiva: ${r.lessons.length} lecciones, ${r.feedback.length} notas evaluadas${r.episode ? ", episodio guardado" : ""}.`, "info");
          }
        } else if (notify) {
          ui?.notify(`Retrospectiva: la sesión tiene menos de ${MIN_USER_TURNS} turnos; nada que aprender.`, "info");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        last = { sessionFile, at: Date.now(), model: RETRO_MODEL || "el de la conversación", lessons: [], feedback: [], skills: [], frictions: 0, userTurns: 0, error: msg };
        ui?.notify(`Retrospectiva falló: ${msg}`, "error");
      } finally {
        running = null;
        publish();
      }
    });
    return queue;
  }

  pi.on("session_start", async (_event, ctx: any) => {
    ui = ctx.ui as UI;
    publish();
    // PILAS_RETRO_CATCHUP=0: quien lanzó el proceso se encarga (Pilas, o pruebas que no deben tocar la memoria).
    if (process.env.PILAS_RETRO_CATCHUP === "0") return;
    // Ponerse al día: sesiones anteriores de esta carpeta sin retrospectiva.
    const dir = ctx.sessionManager.getSessionDir?.();
    const current = ctx.sessionManager.getSessionFile?.();
    if (!dir || !existsSync(dir)) return;
    const now = Date.now();
    const candidates = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => join(dir, f))
      .filter((f) => f !== current)
      .map((f) => ({ f, mtime: statSync(f).mtimeMs }))
      // Sin retrospectiva, o que siguió usándose después de la última (más de 1 min de diferencia).
      .filter(({ f, mtime }) => now - mtime < CATCHUP_MAX_AGE_MS && needsRetro(store, f))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, CATCHUP_MAX);
    for (const { f } of candidates) {
      void enqueue(f, false, async () => {
        const r = await retroSessionFile(deps(ctx), f, owner, { fallbackCwd: ctx.cwd });
        if (r.status === "error") throw new Error(r.reason);
        return r.status === "ocupada" ? "ocupada" : r.outcome;
      });
    }
  });

  pi.registerCommand("pilas-retro", {
    description: "Pilas: retrospectiva de la sesión actual (aprende lecciones y guarda el episodio)",
    handler: async (_args, ctx: any) => {
      ui = ctx.ui as UI;
      const sessionFile = ctx.sessionManager.getSessionFile?.() ?? `memoria:${ctx.sessionManager.getSessionId?.() ?? Date.now()}`;
      const entries = ctx.sessionManager.getBranch() as Entry[];
      void enqueue(sessionFile, true, async () => {
        if (!store.claimRetro(sessionFile, owner)) return "ocupada";
        try {
          return await runRetro(deps(ctx), { sessionFile, entries, cwd: ctx.cwd }, { force: true, beat: () => void store.claimRetro(sessionFile, owner) });
        } finally {
          store.releaseRetro(sessionFile, owner);
        }
      });
    },
  });
}
