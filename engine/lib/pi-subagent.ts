/**
 * Pilas · «Subagente de Pilas» de Claude Code (engine/workers/claude-rpc.ts).
 *
 * Claude Code pide un subagente con su herramienta MCP (engine/workers/pilas-subagent-mcp.mjs) y aquí se
 * corre como un Pi aparte (`pi --mode rpc`) con el modelo elegido (GLM, uno local…), en la misma carpeta:
 *
 * - El comando de Pi lo arma Rust (PILAS_SUBAGENT_PI: el CLI y lo que se carga, src-tauri/src/pi.rs ›
 *   subagent_env) y los modelos que se ofrecen son los del catálogo de Pilas (PILAS_SUBAGENT_MODELS). El
 *   guardián entra por settings.json, como en todo Pi: cada herramienta del subagente pasa por la política
 *   de Pilas en el modo de permisos que tenga la tarea en ese momento.
 * - Lo que Pi le pide a la ventana (permisos 🔐, preguntas, turnos de modelo y de archivo, consultas) se
 *   reenvía a Pilas con ids propios y la respuesta vuelve al Pi que la pidió. Sus demás widgets (su propia
 *   foto de permisos o de subagentes) no salen: pisarían los de la tarea.
 * - La tarjeta: el subagente va en la foto `pilas:subagents` con su estado, sus pasos (el archivo de
 *   sesión que escribe Pi, en `<sesión>.tareas/`) y su costo; el costo entra en `totalCostUsd` porque no
 *   está en el `total_cost_usd` de Claude Code (Rust suma la diferencia: runs.rs › ExtraCost).
 * - A la vez corren `subagentSlots()` por conversación, los mismos que cuando los lanza GLM (pi-subagents); los
 *   demás esperan «en cola», sin proceso, y entran por orden de llegada.
 * - Profundidad 1: el Pi del subagente no tiene esta herramienta (es de Claude Code) ni la extensión de
 *   subagentes de Pi (Rust no la carga), así que no lanza más subagentes.
 * - Detenerlo (tarjeta, Detener la tarea, o que Claude cancele la llamada) aborta a Pi y mata su árbol de
 *   procesos (process-tree.ts: igual en Windows y macOS).
 */
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { killTree, spawnTree } from "./process-tree.ts";

export type SubagentModel = { id: string; local?: boolean };

/** Lo que va en la foto `pilas:subagents` (campos de `AgentView`, engine/extensions/pilas-bridge.ts). */
export type SubagentView = {
  id: string;
  kind: "agent";
  type: string;
  description: string;
  model: string;
  status: "queued" | "running" | "completed" | "error" | "stopped";
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  toolUses: number;
  tokens?: { input?: number; output?: number; total?: number };
  costUsd: number;
  result?: string;
  error?: string;
  sessionFile?: string;
  canSteer: false;
  updatedAt: number;
};

export type SubagentHost = {
  /** Un registro hacia Pilas (salida RPC del trabajador). */
  send: (o: Record<string, unknown>) => void;
  /** Modo de permisos de la tarea ahora (el subagente arranca con ese). */
  mode: () => string;
  agentDir?: string;
  cwd: string;
  /** Carpeta para la conversación del subagente (`<sesión>.tareas`). */
  dir: () => string;
  /** Cambió algo de la foto (publicarla). */
  changed: () => void;
  /** Terminó (para dejarlo en la conversación). */
  ended: (v: SubagentView) => void;
};

export const SUBAGENT_LABEL = "Subagente de Pilas";
const ASK_METHODS = new Set(["select", "confirm", "input", "editor"]);
const TURN_KEY = "pilas:turno";
const DIALOG_KEY = "pilas:dialogo";
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Los modelos que Rust dejó ofrecer (PILAS_SUBAGENT_MODELS). */
export function subagentModels(raw = process.env.PILAS_SUBAGENT_MODELS): SubagentModel[] {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v.filter((m) => typeof m?.id === "string" && m.id.includes("/")).map((m) => ({ id: m.id, ...(m.local ? { local: true } : {}) })) : [];
  } catch {
    return [];
  }
}

/** El comando de Pi para los subagentes (PILAS_SUBAGENT_PI: `[cli, "-e", ext, "--skill", dir…]`). */
export function subagentPiArgs(raw = process.env.PILAS_SUBAGENT_PI): string[] | undefined {
  try {
    const v = JSON.parse(raw || "null");
    return Array.isArray(v) && v.length && v.every((x) => typeof x === "string") ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Cuántos corren a la vez: el `maxConcurrent` de pi-subagents (`subagents.json`), o su valor de fábrica. */
export function subagentSlots(agentDir?: string): number {
  try {
    const n = JSON.parse(readFileSync(join(agentDir ?? "", "subagents.json"), "utf8")).maxConcurrent;
    if (Number.isInteger(n) && n >= 1) return n;
  } catch {
    /* sin archivo o dañado: el de fábrica */
  }
  return 10;
}

const alive = (v: SubagentView) => v.status === "running" || v.status === "queued";

type Child = {
  view: SubagentView;
  c?: ChildProcess;
  toolUseId?: string;
  /** Respuestas RPC pendientes de este Pi. */
  waiting: Map<string, (r: any) => void>;
  /** Diálogos reenviados: id nuestro → id de este Pi. */
  dialogs: Map<string, string>;
  /** Turnos que pidió y no ha soltado (se sueltan si muere). */
  leases: Set<string>;
  stop: AbortController;
  why?: string;
  exited: boolean;
};

export class PiSubagents {
  private readonly host: SubagentHost;
  private readonly piArgs: string[] | undefined;
  readonly models: SubagentModel[];
  private readonly all = new Map<string, Child>();
  /** id nuestro de un diálogo reenviado → subagente. */
  private readonly forwarded = new Map<string, Child>();
  private seq = 0;
  /** Esperan lugar, por orden de llegada. */
  private readonly line: { child: Child; enter: () => void }[] = [];
  private readonly slots: number;

  constructor(host: SubagentHost, piArgs = subagentPiArgs(), models = subagentModels(), slots = subagentSlots(host.agentDir)) {
    this.host = host;
    this.slots = slots;
    this.piArgs = piArgs;
    this.models = models;
  }

  /** Si Pilas sabe lanzar subagentes (Rust pasó el comando de Pi). */
  get enabled() {
    return !!this.piArgs;
  }

  views(): SubagentView[] {
    return [...this.all.values()].map((c) => c.view);
  }

  /** Lo que gastaron todos (es de este proceso: empieza en 0 con él). */
  totalCost(): number {
    let t = 0;
    for (const c of this.all.values()) t += c.view.costUsd;
    return t;
  }

  live(): SubagentView[] {
    return this.views().filter(alive);
  }

  /** Espera lugar para `child`. `false`: lo detuvieron en la cola. */
  private async seat(child: Child): Promise<boolean> {
    if (child.view.status === "running") return true;
    await new Promise<void>((resolve) => {
      this.line.push({ child, enter: resolve });
      child.stop.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return child.view.status === "running";
  }

  /** Hay lugares libres: entran los que esperan. El estado cambia aquí mismo, para no dar dos veces el lugar. */
  private admit() {
    let busy = this.views().filter((v) => v.status === "running").length;
    while (this.line.length && busy < this.slots) {
      const { child, enter } = this.line.shift()!;
      if (child.stop.signal.aborted) continue;
      child.view.status = "running";
      child.view.startedAt = child.view.updatedAt = Date.now();
      busy++;
      enter();
    }
  }

  /** No cabe otro. Si alguien espera, tampoco: `admit` llena cada lugar en cuanto se libera. */
  private full() {
    return this.views().filter((v) => v.status === "running").length >= this.slots;
  }

  has(id: string) {
    return this.all.has(id);
  }

  /** El subagente que lanzó esa llamada de Claude Code (su tarjeta se empata por `details.agentId`). */
  byToolUse(toolUseId: string): SubagentView | undefined {
    for (const c of this.all.values()) if (c.toolUseId === toolUseId) return c.view;
    return undefined;
  }

  /** Respuesta de Pilas a un diálogo reenviado: va al Pi que lo pidió. `false` si no es de un subagente. */
  answer(c: Record<string, any>): boolean {
    const id = String(c.id ?? "");
    const child = this.forwarded.get(id);
    if (!child) return false;
    this.forwarded.delete(id);
    const childId = child.dialogs.get(id);
    child.dialogs.delete(id);
    if (childId !== undefined && !child.exited) child.c?.stdin?.write(`${JSON.stringify({ ...c, id: childId })}\n`);
    return true;
  }

  /** Detiene uno (tarjeta). Devuelve un error si ya no corría. */
  stop(id: string, why = "Lo detuviste."): string | undefined {
    const c = this.all.get(id);
    if (!c || !alive(c.view)) return "ya no está corriendo";
    c.why = why;
    c.stop.abort();
    return undefined;
  }

  /** Detiene todos los que corren; devuelve cuántos. */
  stopAll(why: string): number {
    let n = 0;
    for (const c of this.all.values()) {
      if (!alive(c.view)) continue;
      c.why = why;
      c.stop.abort();
      n++;
    }
    return n;
  }

  /** Al salir el trabajador: sin esperar a nadie. */
  killAll() {
    for (const c of this.all.values()) if (!c.exited) killTree(c.c);
  }

  /** Corre un subagente hasta que termina; el texto es lo que recibe Claude. */
  async run(req: { description?: unknown; task?: unknown; model?: unknown; toolUseId?: unknown }, signal: AbortSignal): Promise<{ text: string; isError: boolean }> {
    const description = clip(String(req.description ?? "").trim() || "Subagente", 120);
    const task = String(req.task ?? "").trim();
    const model = String(req.model ?? "").trim();
    if (!this.piArgs) return { text: "Esta versión de Pilas no puede lanzar subagentes de Pilas.", isError: true };
    if (!task) return { text: "Falta `task`: las instrucciones completas para el subagente.", isError: true };
    const listed = this.models.map((m) => m.id);
    if (!model.includes("/") || (listed.length && !listed.includes(model))) {
      return {
        text: `El modelo «${model}» no está disponible en Pilas.${listed.length ? ` Usa uno de estos: ${listed.join(", ")}.` : " Pásalo como proveedor/id."}`,
        isError: true,
      };
    }
    if (signal.aborted) return { text: "Se canceló antes de empezar.", isError: true };

    const id = `pilas-${randomBytes(4).toString("hex")}`;
    const now = Date.now();
    const child: Child = {
      view: { id, kind: "agent", type: SUBAGENT_LABEL, description, model, status: this.full() ? "queued" : "running", startedAt: now, toolUses: 0, costUsd: 0, canSteer: false, updatedAt: now },
      toolUseId: typeof req.toolUseId === "string" && req.toolUseId ? req.toolUseId : undefined,
      waiting: new Map(),
      dialogs: new Map(),
      leases: new Set(),
      stop: new AbortController(),
      exited: false,
    };
    this.all.set(id, child);
    this.host.changed();
    const onAbort = () => {
      child.why ??= "Se canceló la llamada.";
      child.stop.abort();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (!(await this.seat(child))) {
        const at = this.line.findIndex((w) => w.child === child);
        if (at >= 0) this.line.splice(at, 1);
        child.view.startedAt = Date.now(); // nunca empezó: no cuenta lo que esperó
        return this.finish(child, "stopped", `El subagente se detuvo antes de empezar: ${child.why ?? "lo detuviste"}`);
      }
      this.host.changed();
      return await this.drive(child, task);
    } finally {
      signal.removeEventListener("abort", onAbort);
      // Ningún Pi se queda vivo al terminar la llamada (falló a medias, se canceló…).
      if (!child.exited && child.c) {
        child.c.stdin?.end();
        setTimeout(() => killTree(child.c), 3000);
      }
    }
  }

  private async drive(child: Child, task: string): Promise<{ text: string; isError: boolean }> {
    const v = child.view;
    const dir = this.host.dir();
    mkdirSync(dir, { recursive: true });
    const args = [
      ...this.piArgs!,
      "--mode",
      "rpc",
      ...(this.host.agentDir ? ["--agent-dir", this.host.agentDir] : []),
      "--session-dir",
      dir,
      "--session-id",
      v.id,
      "--name",
      v.description,
    ];
    let stderr = "";
    let settled: (aborted: boolean) => void = () => undefined;
    const done = new Promise<boolean>((r) => (settled = r));
    let exited: (code: number | null) => void = () => undefined;
    const gone = new Promise<number | null>((r) => (exited = r));
    let last: any;
    try {
      // Pi con el mismo Node que este trabajador (el que eligió Pilas: PILAS_NODE en Rust).
      child.c = spawnTree(process.execPath, args, {
        cwd: this.host.cwd,
        env: { ...process.env, PILAS_PERMISSIONS: this.host.mode(), PI_SKIP_VERSION_CHECK: "1" },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      return this.finish(child, "error", `No pude lanzar Pi: ${e instanceof Error ? e.message : e}`);
    }
    const c = child.c;
    c.stdin?.on("error", () => undefined);
    c.stderr?.setEncoding("utf8");
    c.stderr?.on("data", (d: string) => (stderr = (stderr + d).slice(-2000)));
    c.on("error", (e) => {
      stderr += `\n${e.message}`;
      child.exited = true;
      exited(null);
    });
    c.on("close", (code) => {
      child.exited = true;
      this.cleanup(child);
      exited(code);
    });
    createInterface({ input: c.stdout! }).on("line", (line) => {
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (ev.type === "response" && child.waiting.has(String(ev.id))) {
        child.waiting.get(String(ev.id))!(ev);
        child.waiting.delete(String(ev.id));
        return;
      }
      if (ev.type === "extension_ui_request") return this.fromChild(child, ev);
      if (ev.type === "tool_execution_start") {
        v.toolUses++;
        v.updatedAt = Date.now();
        this.host.changed();
      } else if (ev.type === "message_end" && ev.message?.role === "assistant") {
        last = ev.message;
        const u = ev.message.usage ?? {};
        v.costUsd += Number(u.cost?.total) || 0;
        v.tokens = { input: (v.tokens?.input ?? 0) + (u.input ?? 0) + (u.cacheRead ?? 0), output: (v.tokens?.output ?? 0) + (u.output ?? 0) };
        v.tokens.total = (v.tokens.input ?? 0) + (v.tokens.output ?? 0);
        const text = (ev.message.content ?? []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join("").trim();
        if (text) v.result = clip(text, 4000);
        v.updatedAt = Date.now();
        this.host.changed();
      } else if (ev.type === "agent_settled") settled(ev.aborted === true);
    });

    let rpcSeq = 0;
    const rpc = (cmd: Record<string, unknown>, ms = 60_000) =>
      new Promise<any>((resolve) => {
        if (child.exited) return resolve({ success: false, error: "Pi se cerró" });
        const id = `sub-${++rpcSeq}`;
        const timer = setTimeout(() => {
          child.waiting.delete(id);
          resolve({ success: false, error: `Pi no contestó «${cmd.type}»` });
        }, ms);
        child.waiting.set(id, (r) => {
          clearTimeout(timer);
          resolve(r);
        });
        c.stdin?.write(`${JSON.stringify({ ...cmd, id })}\n`);
      });
    const stopped = new Promise<"stop">((r) => (child.stop.signal.aborted ? r("stop") : child.stop.signal.addEventListener("abort", () => r("stop"), { once: true })));
    const died = gone.then(() => "died" as const);
    const step = <T>(p: Promise<T>) => Promise.race([p, stopped, died]);
    const tail = () => stderr.trim().split("\n").slice(-3).join(" ");

    // 1. Modelo · 2. dónde queda su conversación · 3. la tarea, hasta que se asiente.
    const slash = v.model.indexOf("/");
    const set = await step(rpc({ type: "set_model", provider: v.model.slice(0, slash), modelId: v.model.slice(slash + 1) }, 90_000));
    if (set === "stop") return this.abort(child, rpc, gone);
    if (set === "died") return this.finish(child, "error", `Pi se cerró al arrancar. ${tail()}`.trim());
    if (!set.success) {
      void this.close(child, gone);
      return this.finish(child, "error", `Pi no pudo usar el modelo ${v.model}: ${set.error ?? "sin detalle"}`);
    }
    const st = await step(rpc({ type: "get_state" }));
    if (st === "stop") return this.abort(child, rpc, gone);
    if (st !== "died" && typeof st.data?.sessionFile === "string") {
      v.sessionFile = st.data.sessionFile;
      this.host.changed();
    }
    const p = await step(rpc({ type: "prompt", message: task }));
    if (p === "stop") return this.abort(child, rpc, gone);
    if (p === "died" || !p.success) return this.finish(child, "error", `Pi no recibió la tarea: ${p === "died" ? tail() : p.error}`);
    const end = await step(done);
    if (end === "stop") return this.abort(child, rpc, gone);
    if (end === "died") return this.finish(child, "error", `Pi se cerró a media tarea. ${tail()}`.trim());

    // Las cuentas de Pi (las suyas mandan) y el texto final.
    const [stats, text] = await Promise.all([rpc({ type: "get_session_stats" }, 15_000), rpc({ type: "get_last_assistant_text" }, 15_000)]);
    if (stats.success && Number.isFinite(stats.data?.cost)) v.costUsd = Number(stats.data.cost);
    const t = stats.data?.tokens;
    if (t) v.tokens = { input: (t.input ?? 0) + (t.cacheRead ?? 0), output: t.output ?? 0, total: t.total ?? undefined };
    void this.close(child, gone);
    if (last?.stopReason === "error") return this.finish(child, "error", `El subagente falló: ${last.errorMessage ?? "sin detalle"}`);
    const answer = String(text.data?.text ?? "").trim();
    return this.finish(child, "completed", answer || "(el subagente terminó sin decir nada)");
  }

  /** Detenido: se aborta su turno y, si no sale solo, se mata su árbol. */
  private async abort(child: Child, rpc: (c: Record<string, unknown>, ms?: number) => Promise<any>, gone: Promise<unknown>) {
    if (!child.exited) {
      void rpc({ type: "abort" }, 2000);
      await Promise.race([gone, new Promise((r) => setTimeout(r, 1500))]);
    }
    killTree(child.c);
    return this.finish(child, "stopped", `El subagente se detuvo: ${child.why ?? "lo detuviste"}`);
  }

  /** Terminó bien: se le cierra stdin y, si tarda en salir, se mata. */
  private async close(child: Child, gone: Promise<unknown>) {
    child.c?.stdin?.end();
    await Promise.race([gone, new Promise((r) => setTimeout(r, 3000))]);
    killTree(child.c);
  }

  private finish(child: Child, status: SubagentView["status"], text: string): { text: string; isError: boolean } {
    const v = child.view;
    v.status = status;
    v.completedAt = Date.now();
    v.durationMs = v.completedAt - v.startedAt;
    v.updatedAt = v.completedAt;
    if (status === "completed") v.result = clip(text, 4000);
    else v.error = clip(text, 600);
    if (child.exited) this.cleanup(child);
    this.admit();
    this.host.changed();
    this.host.ended(v);
    const cost = v.costUsd > 0 ? ` · US$${v.costUsd.toFixed(4)}` : "";
    const footer = `\n\n(${SUBAGENT_LABEL} · ${v.model} · ${v.toolUses} ${v.toolUses === 1 ? "herramienta" : "herramientas"}${cost})`;
    return { text: status === "completed" ? `${text}${footer}` : text, isError: status !== "completed" };
  }

  /** Un pedido de UI del Pi del subagente → Pilas (con id propio) o nada. */
  private fromChild(child: Child, ev: any) {
    const method = String(ev.method ?? "");
    if (ASK_METHODS.has(method)) {
      const ours = `cc-sub-${child.view.id}-${++this.seq}`;
      child.dialogs.set(ours, String(ev.id));
      this.forwarded.set(ours, child);
      let title = ev.title;
      let placeholder = ev.placeholder;
      if (method === "input" && title === TURN_KEY) {
        try {
          const info = JSON.parse(String(placeholder ?? "{}"));
          if (typeof info.lease === "string") child.leases.add(info.lease);
          // Quién espera turno (Pilas lo muestra): para Pi es «el agente principal».
          placeholder = JSON.stringify({ ...info, who: `El subagente «${child.view.description}»` });
        } catch {
          /* sin turno que anotar */
        }
      } else if (typeof title === "string" && title.startsWith("🔐")) {
        // Para Pi es «el agente principal»: en la tarea es el subagente de Claude Code.
        title = title.replace(/^🔐 El agente principal/, `🔐 El subagente «${child.view.description}» (${child.view.model})`);
      }
      this.host.send({ ...ev, id: ours, title, ...(placeholder !== undefined ? { placeholder } : {}) });
      return;
    }
    if (method === "setWidget") {
      const key = ev.widgetKey;
      if (key === TURN_KEY) {
        try {
          const release = JSON.parse(String(ev.widgetLines?.[0] ?? "{}")).release;
          if (typeof release === "string") child.leases.delete(release);
        } catch {
          /* se reenvía igual */
        }
        this.host.send({ ...ev, id: `cc-sub-${child.view.id}-${++this.seq}` });
      } else if (key === DIALOG_KEY) {
        // Pi abandonó un diálogo (venció o se abortó): se cierra la tarjeta con NUESTRO id.
        try {
          const closed = String(JSON.parse(String(ev.widgetLines?.[0] ?? "{}")).closed ?? "");
          for (const [ours, theirs] of child.dialogs) {
            if (theirs !== closed) continue;
            child.dialogs.delete(ours);
            this.forwarded.delete(ours);
            this.host.send({ type: "extension_ui_request", id: `cc-sub-${child.view.id}-${++this.seq}`, method: "setWidget", widgetKey: DIALOG_KEY, widgetLines: [JSON.stringify({ closed: ours })] });
          }
        } catch {
          /* nada que cerrar */
        }
      }
      return;
    }
    if (method === "notify") this.host.send({ ...ev, id: `cc-sub-${child.view.id}-${++this.seq}`, message: `${SUBAGENT_LABEL} «${child.view.description}»: ${ev.message ?? ""}` });
  }

  /** Murió el Pi: sus diálogos abiertos se cierran y sus turnos se sueltan (si no, esperarían a vencer). */
  private cleanup(child: Child) {
    for (const ours of child.dialogs.keys()) {
      this.forwarded.delete(ours);
      this.host.send({ type: "extension_ui_request", id: `cc-sub-${child.view.id}-${++this.seq}`, method: "setWidget", widgetKey: DIALOG_KEY, widgetLines: [JSON.stringify({ closed: ours })] });
    }
    child.dialogs.clear();
    for (const lease of child.leases) {
      this.host.send({ type: "extension_ui_request", id: `cc-sub-${child.view.id}-${++this.seq}`, method: "setWidget", widgetKey: TURN_KEY, widgetLines: [JSON.stringify({ release: lease, why: "el subagente terminó" })] });
    }
    child.leases.clear();
    for (const w of child.waiting.values()) w({ success: false, error: "Pi se cerró" });
    child.waiting.clear();
  }
}
