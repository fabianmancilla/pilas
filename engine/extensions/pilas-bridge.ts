/**
 * Pilas · puente de subagentes hacia la UI.
 *
 * pi-subagents publica su ciclo de vida en el bus interno `pi.events` (subagents:*), que no
 * sale por el protocolo RPC. Esta extensión mantiene una foto de todos los subagentes y la
 * envía al host con `ctx.ui.setWidget("pilas:subagents", [json])`, que Pi sí transmite en
 * modo RPC como `extension_ui_request`. Mientras hay agentes vivos refresca cada segundo
 * (duración, herramientas usadas, tokens) con `subagents:rpc:list`.
 *
 * También registra comandos para que la UI controle subagentes sin pasar por el modelo
 * (los comandos de extensión se ejecutan al instante, incluso durante un turno):
 *   /pilas-steer <id> <mensaje>   corrige el rumbo de un subagente
 *   /pilas-stop <id>              lo detiene
 *   /pilas-forzar                 Pilas va a cerrar este proceso: lo vivo queda «detenido» en la conversación
 */
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ActivityReader, type ActivityNow } from "../lib/activity.ts";

const WIDGET_KEY = "pilas:subagents";
const LIFECYCLE = [
  "subagents:created",
  "subagents:started",
  "subagents:completed",
  "subagents:failed",
  "subagents:steered",
  "subagents:compacted",
] as const;

type Usage = { input?: number; output?: number; cacheRead?: number; cost?: { total?: number } };

type AgentView = {
  id: string;
  type?: string;
  name?: string;
  description?: string;
  status?: string;
  depth?: number;
  model?: string;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  toolUses?: number;
  tokens?: { input?: number; output?: number; total?: number };
  costUsd?: number;
  result?: string;
  error?: string;
  parentAgentId?: string;
  workflowId?: string;
  lastSteer?: string;
  /** Su conversación en disco: la ventana lee de ahí sus pasos con hora (Pi la escribe al momento). */
  sessionFile?: string;
  updatedAt: number;
  /** Su última señal (escribió algo, usó una herramienta, gastó tokens) y en qué va («En marcha»). */
  lastAt?: number;
  now?: ActivityNow;
};

type UI = { setWidget: (key: string, lines: string[] | undefined) => void };

const ACTIVE = new Set(["running", "queued"]);
const clip = (s: unknown, n: number) => {
  const t = typeof s === "string" ? s : s == null ? "" : String(s);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export default function (pi: ExtensionAPI) {
  const agents = new Map<string, AgentView>();
  const workflows = new Map<string, Record<string, unknown>>();
  const ownCost = new Map<string, number>(); // suma de subagents:usage por agente (sin doble conteo)
  let ui: UI | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const reader = new ActivityReader();

  /** Lo que cambia cuando un subagente avanza (la duración no: esa corre aunque esté trabado). */
  const pulseOf = (a: AgentView | undefined) => (a ? [a.status, a.toolUses, a.tokens?.total, a.tokens?.output, a.sessionFile].join("|") : "");

  const merge = (data: any) => {
    if (!data?.id) return;
    const prev = agents.get(data.id);
    const next: AgentView = {
      ...prev,
      id: data.id,
      type: data.type ?? prev?.type,
      name: data.name ?? prev?.name,
      description: data.description ?? prev?.description,
      status: data.status ?? prev?.status,
      depth: data.depth ?? prev?.depth,
      model: data.model ?? prev?.model,
      startedAt: data.startedAt ?? prev?.startedAt,
      completedAt: data.completedAt ?? prev?.completedAt,
      durationMs: data.durationMs ?? prev?.durationMs,
      toolUses: data.toolUses ?? prev?.toolUses,
      tokens: data.tokens ?? prev?.tokens,
      result: data.result !== undefined ? clip(data.result, 4000) : prev?.result,
      error: data.error ?? prev?.error,
      parentAgentId: data.parentAgentId ?? prev?.parentAgentId,
      workflowId: data.workflowId ?? prev?.workflowId,
      sessionFile: typeof data.sessionFile === "string" ? data.sessionFile : prev?.sessionFile,
      updatedAt: Date.now(),
    };
    next.costUsd = ownCost.get(data.id) ?? prev?.costUsd;
    const act = reader.read("agent", next.sessionFile);
    if (act.now) next.now = act.now;
    next.lastAt = Math.max(prev?.lastAt ?? 0, act.lastAt ?? 0, pulseOf(prev) !== pulseOf(next) ? Date.now() : 0) || undefined;
    agents.set(data.id, next);
  };

  const flush = () => {
    flushTimer = undefined;
    if (!ui) return;
    const list = [...agents.values()].sort((a, b) => (a.startedAt ?? a.updatedAt) - (b.startedAt ?? b.updatedAt));
    const totalCost = [...ownCost.values()].reduce((a, b) => a + b, 0);
    const snapshot = { v: 1, at: Date.now(), totalCostUsd: totalCost, agents: list, workflows: [...workflows.values()] };
    try {
      ui.setWidget(WIDGET_KEY, [JSON.stringify(snapshot)]);
    } catch {
      /* la UI puede no estar lista todavía */
    }
  };

  const schedule = () => {
    if (!flushTimer) flushTimer = setTimeout(flush, 150);
    ensurePolling();
  };

  const rpc = <T>(channel: string, payload: Record<string, unknown> = {}, timeoutMs = 2000) =>
    new Promise<{ success: boolean; data?: T; error?: string }>((resolve) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        off();
        resolve({ success: false, error: "sin respuesta de pi-subagents" });
      }, timeoutMs);
      const off = pi.events.on(`${channel}:reply:${requestId}`, (reply: any) => {
        clearTimeout(timer);
        off();
        resolve(reply);
      });
      pi.events.emit(channel, { requestId, ...payload });
    });

  const anyActive = () => [...agents.values()].some((a) => ACTIVE.has(a.status ?? ""));

  const ensurePolling = () => {
    if (pollTimer || !anyActive()) return;
    pollTimer = setInterval(async () => {
      const reply = await rpc<{ agents: any[] }>("subagents:rpc:list");
      if (reply.success) for (const a of reply.data?.agents ?? []) merge(a);
      flush();
      if (!anyActive()) {
        clearInterval(pollTimer);
        pollTimer = undefined;
      }
    }, 1000);
  };

  for (const ev of LIFECYCLE) {
    pi.events.on(ev, (data: any) => {
      merge(data);
      if (ev === "subagents:steered" && data?.id) {
        const a = agents.get(data.id);
        if (a) a.lastSteer = clip(data.message, 200);
      }
      schedule();
    });
  }

  pi.events.on("subagents:usage", (data: any) => {
    if (!data?.id) return;
    const u: Usage = data.usage ?? {};
    ownCost.set(data.id, (ownCost.get(data.id) ?? 0) + (u.cost?.total ?? 0));
    if (data.model && agents.has(data.id)) agents.get(data.id)!.model = data.model;
    merge({ id: data.id, type: data.type, description: data.description, depth: data.depth, model: data.model });
    schedule();
  });

  for (const ev of ["subagents:workflow_started", "subagents:workflow_settled"]) {
    pi.events.on(ev, (data: any) => {
      if (data?.id) workflows.set(data.id, { ...workflows.get(data.id), ...data });
      schedule();
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    ui = ctx.ui as unknown as UI;
    agents.clear();
    workflows.clear();
    ownCost.clear();
    flush();
  });

  // SubagentWorkflow va diferido (Pilas pone `workflowToolExposure: "deferred"` y `+tool_search`): su
  // descripción (~1.5K tokens) ya no viaja en cada llamada. Una línea le dice al modelo dónde está.
  pi.on("before_agent_start", async (event) => {
    const wf = pi.getAllTools().find((t) => t.name === "SubagentWorkflow");
    if (wf?.exposure !== "deferred" || !pi.getActiveTools().includes("tool_search")) return;
    const rules = event.systemPromptOptions.promptGuidelines;
    const line = "Multi-agent workflows: load the SubagentWorkflow tool with tool_search, only when the user explicitly asks for a workflow.";
    if (Array.isArray(rules) && !rules.includes(line)) rules.push(line);
  });

  pi.registerCommand("pilas-steer", {
    description: "Pilas: corrige el rumbo de un subagente (/pilas-steer <id> <mensaje>)",
    handler: async (args, ctx) => {
      const m = /^\s*(\S+)\s+([\s\S]+)$/.exec(args ?? "");
      if (!m) return ctx.ui.notify("Uso: /pilas-steer <id> <mensaje>", "warning");
      const reply = await rpc("subagents:rpc:steer", { agentId: m[1], message: m[2].trim() });
      if (!reply.success) ctx.ui.notify(`No pude corregir ${m[1]}: ${reply.error}`, "error");
    },
  });

  pi.registerCommand("pilas-stop", {
    description: "Pilas: detiene un subagente (/pilas-stop <id>)",
    handler: async (args, ctx) => {
      const id = (args ?? "").trim();
      if (!id) return ctx.ui.notify("Uso: /pilas-stop <id>", "warning");
      const reply = await rpc("subagents:rpc:stop", { agentId: id, settleTimeoutMs: 5000 }, 10_000);
      if (!reply.success) ctx.ui.notify(`No pude detener ${id}: ${reply.error}`, "error");
    },
  });

  // «Forzar» (pool.rs › force): Pilas mata este proceso enseguida. Sin esto, al reabrir la conversación
  // esos subagentes saldrían como terminados.
  pi.registerCommand("pilas-forzar", {
    description: "Pilas: anota como detenidos los subagentes vivos (antes de cerrar el proceso)",
    handler: async () => {
      const now = Date.now();
      for (const a of agents.values()) {
        if (!ACTIVE.has(a.status ?? "")) continue;
        a.status = "stopped";
        a.completedAt = now;
        a.error = "Forzaste el cierre.";
        pi.appendEntry("subagents:record", { id: a.id, type: a.type, description: a.description, status: a.status, startedAt: a.startedAt, completedAt: now, sessionFile: a.sessionFile, error: a.error });
      }
      flush();
    },
  });
}
