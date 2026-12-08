/**
 * Pilas · guardián. Se carga por `settings.json → extensions` (lo escribe pi.rs al arrancar),
 * así corre en la sesión principal Y dentro de cada subagente (que no reciben las `-e`).
 *
 * 1. Permisos: cada llamada a herramienta pasa por la política (engine/lib/policy.ts);
 *    lo riesgoso se pregunta al usuario a través de la sesión principal.
 * 2. Un solo modelo local a la vez: rechaza lanzar subagentes con otro modelo local y,
 *    como red de seguridad (workflows), hace esperar las peticiones a un segundo modelo local.
 *
 * No registra herramientas ni texto de prompt: 0 tokens.
 */
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardRuntime, isLocalModel, modelKey, type Decision } from "../lib/guard-runtime.ts";
import { classify } from "../lib/policy.ts";
import { projectRoot } from "../lib/project.ts";

export default function (pi: ExtensionAPI) {
  const rt = guardRuntime();
  const instance = randomUUID(); // una instancia por sesión (principal o subagente)
  let release: (() => void) | undefined;

  const who = (ctx: any) =>
    ctx.hasUI ? "El agente principal" : `El subagente ${ctx.sessionManager?.getSessionName?.() ?? "(sin nombre)"}`;

  /** Resuelve el `model` que el orquestador pide para un subagente ("prov/id" o nombre aproximado). */
  function resolveModel(ctx: any, wanted: string) {
    const reg = ctx.modelRegistry;
    if (!reg || !wanted) return undefined;
    if (wanted.includes("/")) {
      const [p, ...rest] = wanted.split("/");
      const m = reg.find(p, rest.join("/"));
      if (m) return m;
    }
    const s = wanted.toLowerCase();
    return (reg.getAvailable?.() ?? []).find((m: any) => m.id.toLowerCase().includes(s) || String(m.name ?? "").toLowerCase().includes(s));
  }

  pi.on("tool_call", async (event: any, ctx: any) => {
    // --- un solo modelo local a la vez (antes de lanzar el subagente) ---
    if (event.toolName === "Agent" && typeof event.input?.model === "string") {
      const m = resolveModel(ctx, event.input.model);
      const busy = rt.local.inUse();
      if (m && isLocalModel(m) && busy && busy !== modelKey(m)) {
        return {
          block: true,
          reason: `Pilas permite un solo modelo local a la vez y ya está en uso ${busy}. Usa ${busy} o un modelo remoto para este subagente.`,
        };
      }
    }

    // --- permisos ---
    const hints = (pi as any).getAllTools?.().find((t: any) => t.name === event.toolName)?.annotations;
    const risk = classify(rt.mode, event.toolName, event.input ?? {}, ctx.cwd, projectRoot(ctx.cwd), { readOnly: hints?.readOnlyHint });
    if (!risk) return;
    const fallback = ctx.hasUI
      ? async (): Promise<Decision> => ((await ctx.ui.confirm("Permiso", `${risk.reason}\n${risk.detail}`, { timeout: 300_000 })) ? "once" : "deny")
      : undefined;
    const decision = await rt.ask({ who: who(ctx), reason: risk.reason, detail: risk.detail, key: risk.key, tool: event.toolName }, fallback);
    if (decision === "deny") {
      return {
        block: true,
        reason: `El usuario no autorizó esta acción (${risk.reason}). No la repitas ni busques otra forma de hacerla; explica qué necesitabas y continúa sin ella o pregunta.`,
      };
    }
  });

  // --- modelo local: reclamo por corrida + espera por petición ---
  pi.on("agent_start", async (_e: any, ctx: any) => {
    if (isLocalModel(ctx.model)) rt.local.claim(instance, modelKey(ctx.model));
  });
  pi.on("context", async (_e: any, ctx: any) => {
    if (!isLocalModel(ctx.model) || release) return;
    release = await rt.local.acquire(modelKey(ctx.model));
  });
  const done = () => {
    release?.();
    release = undefined;
  };
  pi.on("message_end", async (e: any) => {
    if (e.message?.role === "assistant") done();
  });
  pi.on("agent_end", async () => {
    done();
    rt.local.unclaim(instance);
  });
  pi.on("session_shutdown", async () => {
    done();
    rt.local.unclaim(instance);
  });
}
