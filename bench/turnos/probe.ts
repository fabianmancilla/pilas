/**
 * F2.0 · sonda del canal de turnos (prueba técnica, desechable). La carga el settings.json del
 * agente de prueba que arma driver.mjs, así corre en la sesión principal Y en cada subagente.
 *
 * - Antes de cada llamada al modelo (hook `context`) pide un turno con un diálogo `input` titulado
 *   "pilas:turno"; el cliente RPC (luego Rust) lo responde "ok" cuando hay lugar.
 * - Lo suelta con el widget "pilas:turno" en `message_end` del asistente (y al terminar o abortar).
 * - Los subagentes no tienen UI: piden por la UI de la sesión principal (globalThis), como los permisos.
 * - Vigila el contrato: `before_provider_request` sin turno = VIOLACIÓN.
 */
import { randomUUID } from "node:crypto";

type UI = {
  input: (title: string, placeholder?: string, opts?: { signal?: AbortSignal; timeout?: number }) => Promise<string | undefined>;
  setWidget: (key: string, lines: string[] | undefined) => void;
};

const UI_KEY = Symbol.for("pilas.spike.turnos.ui");
const g = globalThis as Record<symbol, unknown>;
const t = () => new Date().toISOString().slice(11, 23);
const log = (s: string) => process.stderr.write(`[sonda ${t()}] ${s}\n`);

export default function (pi: any) {
  let held: string | undefined; // turno que tiene esta sesión ahora
  const who = (ctx: any) => (ctx.hasUI ? "principal" : `sub:${ctx.sessionManager?.getSessionName?.() ?? "?"}`);

  pi.on("session_start", async (_e: any, ctx: any) => {
    if (ctx.hasUI) g[UI_KEY] = ctx.ui;
    log(`session_start ${who(ctx)} hasUI=${ctx.hasUI}`);
  });

  const release = (ctx: any, why: string) => {
    if (!held) return;
    const lease = held;
    held = undefined;
    (g[UI_KEY] as UI | undefined)?.setWidget("pilas:turno", [JSON.stringify({ release: lease, why })]);
    log(`${who(ctx)} suelta ${lease.slice(0, 8)} (${why})`);
  };

  pi.on("context", async (_e: any, ctx: any) => {
    if (held) {
      log(`${who(ctx)} context con turno ya tomado ${held.slice(0, 8)}`);
      return;
    }
    const ui = g[UI_KEY] as UI | undefined;
    if (!ui) {
      log(`${who(ctx)} sin UI principal: sigue sin turno`);
      return;
    }
    const lease = randomUUID();
    const resource = `${ctx.model?.provider}/${ctx.model?.id}`;
    const signal: AbortSignal | undefined = ctx.signal;
    log(`${who(ctx)} pide ${lease.slice(0, 8)} para ${resource} (signal=${signal ? "sí" : "no"})`);
    const t0 = performance.now();
    const answer = await ui.input("pilas:turno", JSON.stringify({ lease, resource, who: who(ctx) }), { signal });
    const ms = Math.round((performance.now() - t0) * 10) / 10;
    if (answer !== "ok") {
      // Un diálogo abortado no le avisa a nadie: el repartidor debe saber que ya no espera.
      ui.setWidget("pilas:turno", [JSON.stringify({ release: lease, why: "abandonado" })]);
      log(`${who(ctx)} se queda sin turno (${answer ?? "cancelado"}) tras ${ms} ms`);
      return;
    }
    held = lease;
    log(`${who(ctx)} obtiene ${lease.slice(0, 8)} tras ${ms} ms`);
  });

  pi.on("before_provider_request", async (_e: any, ctx: any) => {
    if (!held) log(`VIOLACIÓN ${who(ctx)}: llamada al modelo sin turno`);
  });
  pi.on("after_provider_response", async (e: any, ctx: any) => {
    log(`${who(ctx)} HTTP ${e.status} (turno ${held ? held.slice(0, 8) : "ninguno"})`);
  });
  pi.on("message_end", async (e: any, ctx: any) => {
    if (e.message?.role !== "assistant") return;
    const err = e.message.errorMessage ? ` error=${String(e.message.errorMessage).replace(/\s+/g, " ").slice(0, 90)}` : "";
    log(`${who(ctx)} message_end stop=${e.message.stopReason}${err}`);
    release(ctx, "message_end");
  });
  pi.on("agent_end", async (_e: any, ctx: any) => release(ctx, "agent_end"));
  pi.on("session_shutdown", async (_e: any, ctx: any) => release(ctx, "session_shutdown"));
}
