/**
 * Pilas · Codex CLI como quien hace la tarea (docs/PLAN-MACOS.md C5 camino b, docs/UX-EQUIPO.md fase 4).
 *
 * Habla el MISMO protocolo RPC que `pi --mode rpc` (lo lanza src-tauri/src/proc.rs en lugar de Pi cuando
 * «quién lo hace» es `codex-cli/<modelo>`, src-tauri/src/worker.rs), así el pool, la bandeja, la
 * conversación y Resultados no saben la diferencia. El modelo a imitar es engine/workers/claude-rpc.ts.
 *
 * - Por dentro corre el CLI oficial `codex exec --json` (codex-cli 0.147): UN proceso por mensaje; el
 *   primero abre un hilo (`thread.started`) y los siguientes lo retoman con `codex exec resume <hilo>`.
 *   El mensaje va por stdin (`-`), nunca en la línea de comandos. Su login es el tuyo (`codex login`).
 * - Traduce sus eventos JSONL (item.started / item.completed de agent_message, reasoning,
 *   command_execution, file_change, mcp_tool_call, todo_list, web_search; turn.completed / turn.failed /
 *   error) a los de Pi (message_*, tool_execution_*, agent_settled) con nombres de herramientas de Pi, y
 *   escribe un archivo de sesión con el formato de Pi.
 * - Uso: `turn.completed.usage` es el total del hilo; cada turno suma la diferencia (codex-policy.ts ›
 *   usageDelta). Costo 0: con el plan de ChatGPT no hay cobro por uso, y con llave de API Codex no dice
 *   cuánto costó (billing.rs no lo cuenta como «paga por uso»).
 * - Permisos (detalle en engine/lib/codex-policy.ts y docs/CODEX-CLI.md): guardián de Pilas por el hook
 *   PreToolUse en TODAS las herramientas + sandbox de Codex como piso + vigilancia (canario de SessionStart
 *   y herramientas que no pasaron por el hook = se detiene todo). Modo de Pilas → sandbox de Codex:
 *     mirar → read-only · estricto y seguro → workspace-write sin red · auto → workspace-write con red ·
 *     desconocido → read-only. Aprobación siempre `never`; NUNCA danger-full-access ni
 *     --dangerously-bypass-approvals-and-sandbox (con Codex, «auto» no sale de la carpeta del proyecto). Cola de cambios: cada parche toma el turno de sus archivos y va al
 *   diario, como los Edit/Write de Claude Code.
 * - Detener: se mata el árbol del proceso de Codex (engine/lib/cli-proc.ts); el hilo queda guardado y el
 *   siguiente mensaje lo retoma. Corregir («steer») = detener y retomar con el mensaje nuevo.
 * - Lo que escribes mientras trabaja espera en la fila, con el mismo contrato que Pi (`queue_update`,
 *   `clear_queue`): entra a la conversación cuando le toca su proceso, no antes.
 * - Memoria: no recibe notas, pero la conversación lleva las mismas marcas que con Pi y Claude Code (si va sin
 *   memoria y qué leyó de fuera), que son las que respeta el repaso (engine/lib/memory-taint.ts).
 *
 * Argumentos (los de Pi que no usa se ignoran): --agent-dir, --session-dir, --session <archivo> |
 * --session-id <id> [--name <título>], --codex-model <slug | predeterminado>.
 * El CLI: PILAS_CODEX_BIN (Rust pone la ruta que encontró; en pruebas, un `.mjs` falso) o `codex`.
 */
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { cliCommand } from "../lib/cli-proc.ts";
// Igual que Claude Code: en Unix, grupo propio + vigía si el engine muere (process-tree.ts).
import { correction, cutByYou, INTERRUPTED, stopped, toolError, type Friction } from "../lib/friction.ts";
import { killTree, spawnTree } from "../lib/process-tree.ts";
import { asPiCalls, codexError, ownTool, hookCommand, itemKind, parsePatch, patchPaths, permissionArgs, sandboxNote, unknownTool, usageDelta, type CodexUsage } from "../lib/codex-policy.ts";
import { askOptions, askTitle, decisionOf, goneWith, guardRuntime, type Decision } from "../lib/guard-runtime.ts";
import { isOperate, OPERATE_SPECS, OPERATE_TOOLS, operateEnabled, runOperate } from "../lib/operar.ts";
import { classify, discardTargets, MODES, type Mode, type Risk } from "../lib/policy.ts";
import { ConnectorNews, enabledNames, variablesOf } from "../lib/conectores.ts";
import { ownBlock } from "../lib/propio.ts";
import { inPilas } from "../extensions/rules.ts";
import { readScripts } from "../guard/scripts.ts";
import { externalSources, memoryCommand, noteExternal, persistExternal, restoreMemoryMode } from "../lib/memory-taint.ts";
import { projectRoot } from "../lib/project.ts";
import { received, toRead, unreadIn } from "../lib/relay.ts";
import { acquireTurn, changesEnabled, queryPilas, releaseTurn, setTurnUI } from "../lib/turns.ts";
import { fileKey, lineDelta, resolveLikePi, saveCopy, sha } from "../guard/files.ts";

// ─────────────────────────── Argumentos ───────────────────────────

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const agentDir = arg("--agent-dir");
if (agentDir) process.env.PI_CODING_AGENT_DIR = agentDir; // permissions.json del guardián
const sessionDir = arg("--session-dir") ?? process.cwd();
const resumeFile = arg("--session");
let sessionId = arg("--session-id") ?? `cx-${Date.now()}`;
const title = arg("--name");
let model = arg("--codex-model") ?? "predeterminado";
/** Razonamiento (`model_reasoning_effort` de Codex; docs/UX-RAZONAMIENTO.md). Sin él, el del modelo en el
 *  catálogo de Codex. Lo pone Pilas con `set_thinking_level` (pool.rs); vale desde el siguiente mensaje. */
let effort: string | undefined = effortOf(arg("--effort"));

/** Un nivel de razonamiento para un CLI: `auto`, `off` o vacío = que decida el CLI. */
function effortOf(level: unknown): string | undefined {
  const l = String(level ?? "").trim();
  return /^[a-z]{2,12}$/.test(l) && l !== "auto" && l !== "off" ? l : undefined;
}
const CODEX_BIN = process.env.PILAS_CODEX_BIN || "codex";
const PROVIDER = "codex-cli";
const HOOK = fileURLToPath(new URL("../guard/codex-hook.mjs", import.meta.url));
/** Rutinas, tareas y proyectos (engine/lib/operar.ts), por el servidor MCP que también usa Claude Code. */
const TOOLS_MCP = fileURLToPath(new URL("./pilas-subagent-mcp.mjs", import.meta.url));
const TOOLS = operateEnabled() ? JSON.stringify(OPERATE_TOOLS.map((name) => ({ name, description: OPERATE_SPECS[name].description, inputSchema: OPERATE_SPECS[name].parameters }))) : undefined;
/** Los conectores (engine/lib/conectores.ts), por el mismo puente que usa Claude Code. */
const CONNECTOR_MCP = fileURLToPath(new URL("./conector-mcp.ts", import.meta.url));
const cwd = process.cwd();
/** Lo único que Codex necesita saber de Pilas (llega como contexto del hook de SessionStart). */
const CONTEXT =
  "Trabajas dentro de Pilas, el asistente del usuario. Pilas decide los permisos de cada herramienta: si te niega una, " +
  "el usuario no la autorizó; no la intentes de otra forma ni hables de hooks: di qué necesitabas y sigue con lo que puedas. " +
  "Responde en el idioma del usuario." +
  inPilas().map((r) => `\n\n${r}`).join("");

// ─────────────────────────── Salida RPC ───────────────────────────

const send = (o: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(o)}\n`);
const respond = (id: unknown, command: string, data?: unknown, error?: string) =>
  send(error ? { type: "response", id, command, success: false, error } : { type: "response", id, command, success: true, ...(data === undefined ? {} : { data }) });

let uiSeq = 0;
const pendingUI = new Map<string, (v: any) => void>();
/** Un diálogo hacia Pilas (`extension_ui_request`). Se resuelve con `undefined` al vencer o si `signal` se aborta. */
function dialog(method: string, fields: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<any> {
  if (signal?.aborted) return Promise.resolve(undefined);
  const id = `cx-ui-${++uiSeq}`;
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: any) => {
      if (done) return;
      done = true;
      pendingUI.delete(id);
      resolve(v);
    };
    pendingUI.set(id, finish);
    send({ type: "extension_ui_request", id, method, ...fields, ...(timeoutMs ? { timeout: timeoutMs } : {}) });
    const abandon = () => {
      if (done) return;
      finish(undefined);
      setWidget("pilas:dialogo", [JSON.stringify({ closed: id })]);
    };
    if (timeoutMs) setTimeout(abandon, timeoutMs);
    signal?.addEventListener("abort", abandon, { once: true });
  });
}
const setWidget = (key: string, lines: string[] | undefined) => send({ type: "extension_ui_request", id: `cx-ui-${++uiSeq}`, method: "setWidget", widgetKey: key, widgetLines: lines });
const notify = (message: string, notifyType: "info" | "warning" | "error" = "info") => send({ type: "extension_ui_request", id: `cx-ui-${++uiSeq}`, method: "notify", message, notifyType });

setTurnUI({
  input: async (t, placeholder, opts) => {
    const r = await dialog("input", { title: t, placeholder }, undefined, opts?.signal);
    return r?.cancelled ? undefined : r?.value;
  },
  setWidget,
});

// ─────────────────────────── Permisos ───────────────────────────

const rt = guardRuntime();
/** Aquí el permiso sí vence (con Pi y Claude Code no): mientras el hook espera, Codex le devuelve el control al
 *  modelo cada 30 s, que gasta en preguntar «¿ya?» y acaba dando la acción por hecha (medido con 0.147). */
const ASK_TIMEOUT_MS = 5 * 60_000;
rt.asker = async (req, gone): Promise<Decision> => {
  const signal = turn ? AbortSignal.any([turn.abort.signal, gone]) : gone;
  const r = await dialog("select", { title: askTitle(req), options: askOptions(req) }, ASK_TIMEOUT_MS, signal);
  if (r === undefined && !signal.aborted) notify(`Permiso sin respuesta en 5 min: se rechazó (${req.reason}).`, "warning");
  return decisionOf(r?.value);
};
if (rt.unattended) {
  rt.onDenied = (req) =>
    void queryPilas({ kind: "permiso-pendiente", key: req.key, reason: req.reason, detail: req.detail, tool: req.tool, who: req.who }).catch(() => undefined);
}
let publishTimer: ReturnType<typeof setTimeout> | undefined;
const publish = () => {
  if (publishTimer) return;
  publishTimer = setTimeout(() => {
    publishTimer = undefined;
    // `codex`: lo que el sandbox de Codex limita además del guardián (la UI lo puede mostrar).
    setWidget("pilas:permissions", [JSON.stringify({ ...rt.snapshot(), codex: sandboxNote(rt.mode) })]);
  }, 100);
};
rt.onChange(publish);

const clip = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Si el comando descartaría cambios sin aceptar de OTRA tarea en este repositorio (como el guardián). */
async function discardsOthers(command: string, signal?: AbortSignal): Promise<string | undefined> {
  const targets = discardTargets(command);
  if (!targets) return undefined;
  const others = await queryPilas({ kind: "otros-cambios", cwd }, signal);
  if (!Array.isArray(others) || others.length === 0) return undefined;
  let hit = others as { title: string; files: string[] }[];
  if (targets !== "all") {
    const named = await Promise.all(targets.map((t) => fileKey(resolveLikePi(t, cwd))));
    const sep = process.platform === "win32" ? "\\" : "/";
    hit = [];
    for (const o of others as { title: string; files: string[] }[]) {
      const files = [];
      for (const f of o.files) {
        const k = await fileKey(f);
        if (named.some((n) => k === n || k.startsWith(n.endsWith(sep) ? n : n + sep))) files.push(f);
      }
      if (files.length) hit.push({ title: o.title, files });
    }
    if (hit.length === 0) return undefined;
  }
  const list = hit.map((o) => `«${o.title}»: ${o.files.slice(0, 4).map((f) => f.split(/[\\/]/).pop()).join(", ")}`).join("; ");
  return `No: ese comando descartaría cambios sin aceptar de otra tarea de Pilas en este repositorio (${list}). Deshaz solo lo tuyo.`;
}

type Verdict = { allow: true } | { allow: false; reason: string };

/** Decide sobre una herramienta de Codex (hook PreToolUse). */
async function gate(p: Proc, ev: any, gone?: AbortSignal): Promise<Verdict> {
  const t = turn;
  if (!t || t.aborted || p.ended || p !== proc) return { allow: false, reason: "La tarea se detuvo." };
  const tool = String(ev?.tool_name ?? "");
  const input = ev?.tool_input ?? {};
  const where = typeof ev?.cwd === "string" && ev.cwd ? ev.cwd : cwd;
  const calls = asPiCalls(tool, input);
  for (const c of calls) {
    // Lo de Pilas no se cambia desde otra parte (en cualquier modo, como el guardián).
    const own = ownBlock(c.name, c.args, where, { from: cwd, scripts: () => readScripts(String(c.args.command ?? ""), c.name, where) });
    if (own) return deny(tool, calls, own);
    if (c.name === "bash" || c.name === "powershell") {
      const why = await discardsOthers(String(c.args.command ?? ""), t.abort.signal);
      if (why) return deny(tool, calls, why);
    }
    let risk: Risk | null = classify(rt.mode, c.name, c.args, where, projectRoot(where), p.news.hints(tool));
    // Una herramienta de Codex que Pilas no conoce: en «estricto» y «mirar» se pregunta.
    if (!risk && unknownTool(tool) && (rt.mode === "estricto" || rt.mode === "mirar")) {
      risk = { key: `codex:${tool}`, reason: `usar la herramienta «${tool}» de Codex`, detail: clip(JSON.stringify(input ?? {}), 200) };
    }
    if (!risk) continue;
    const d = await rt.ask({ who: "Codex", reason: risk.reason, detail: risk.detail, key: risk.key, tool: c.name }, undefined, gone);
    if (turn !== t || t.aborted) return { allow: false, reason: "La tarea se detuvo." };
    if (d === "deny") {
      return deny(
        tool,
        calls,
        rt.unattended
          ? `Esta tarea corre sin supervisión y no tiene permiso para ${risk.reason}. Quedó pendiente para el usuario. No lo intentes de otra forma: termina con lo que sí puedas y di qué faltó.`
          : `El usuario no autorizó esta acción (${risk.reason}). No la repitas ni busques otra forma de hacerla; explica qué necesitabas y continúa sin ella.`,
      );
    }
  }
  const kind = itemKind(tool);
  if (kind === "patch") {
    const block = await p.changes.pre(String(ev?.tool_use_id ?? randomUUID()), String(input?.command ?? ""), where, t.abort.signal);
    if (block) return deny(tool, calls, block);
  }
  if (turn !== t || t.aborted || p.ended) return { allow: false, reason: "La tarea se detuvo." };
  // Lo que va a leer de fuera deja marcada la conversación antes de correr.
  for (const c of calls) noteExternal(externalSources(c.name, c.args, { cwd: where }));
  persistExternal(custom);
  if (kind) p.allowed[kind]++;
  if (kind === "patch") p.patches.push(patchShown(calls));
  return { allow: true };
}

/** Cómo se ve un parche en la conversación: un `write` (archivo nuevo) o un `edit` con sus cambios. */
function patchShown(calls: { name: string; args: Record<string, any> }[]): { name: string; args: Record<string, any> } {
  if (calls.length === 1) return calls[0];
  const edits = calls.flatMap((c) => (c.name === "edit" ? c.args.edits ?? [] : [{ oldText: "", newText: String(c.args.content ?? "") }]));
  return { name: "edit", args: { path: calls[0]?.args.path ?? "", paths: calls.map((c) => c.args.path), edits } };
}

/** Codex no muestra lo que el hook negó: la conversación lo muestra como una herramienta con error. */
function deny(tool: string, calls: { name: string; args: Record<string, any> }[], reason: string): Verdict {
  const first = calls[0] ?? { name: tool, args: {} };
  const id = `cx-negado-${++uiSeq}`;
  toolCallMessage(id, first.name, first.args);
  finishTool(id, first.name, reason, true);
  return { allow: false, reason };
}

// ─────────────────────────── Cola de cambios (parches) ───────────────────────────

type Pending = { abs: string; key: string; lease?: string; before: Buffer | null };

/** Turno de archivo y diario de los parches de un proceso de Codex (como engine/lib/claude-changes.ts). */
class PatchChanges {
  private readonly pending = new Map<string, Pending[]>();
  private readonly signal: AbortSignal;
  constructor(signal: AbortSignal) {
    this.signal = signal;
  }

  /** Antes del parche: el turno de cada archivo y su contenido de antes. Devuelve el motivo si no se puede. */
  async pre(id: string, patch: string, where: string, signal: AbortSignal): Promise<string | undefined> {
    if (!changesEnabled()) return undefined;
    const list: Pending[] = [];
    for (const path of patchPaths(parsePatch(patch))) {
      const abs = resolveLikePi(path, where);
      const key = await fileKey(abs);
      const turn = await acquireTurn(`file:${key}`, "codex", AbortSignal.any([signal, this.signal]));
      if ("aborted" in turn) {
        for (const p of list) releaseTurn(p.lease, "cancelado");
        return "Se canceló mientras esperaba el archivo.";
      }
      list.push({ abs, key, lease: "lease" in turn ? turn.lease : undefined, before: await readFile(abs).catch(() => null) });
    }
    if (list.length) this.pending.set(id, list);
    return undefined;
  }

  /** Después del parche (PostToolUse): los cambios al diario y los turnos se sueltan. */
  async post(id: string) {
    const list = this.pending.get(id);
    if (!list) return;
    this.pending.delete(id);
    for (const p of list) await settle(p);
  }

  async settleAll() {
    const all = [...this.pending.values()].flat();
    this.pending.clear();
    for (const p of all) await settle(p);
  }
}

async function settle(p: Pending) {
  let change: Record<string, unknown> | undefined;
  try {
    const after = await readFile(p.abs).catch(() => null);
    const changed = after ? !(p.before && after.equals(p.before)) : !!p.before; // borrado = cambio
    if (changed) {
      const dir = process.env.PILAS_CHANGES_DIR || undefined;
      if (p.before) await saveCopy(dir, sha(p.before), p.before);
      const h = after ? sha(after) : null;
      if (after && h) await saveCopy(dir, h, after);
      const { added, removed } = lineDelta(p.before?.toString("utf-8") ?? "", after?.toString("utf-8") ?? "");
      change = { path: p.abs, key: p.key, tool: "codex", before: p.before ? sha(p.before) : null, after: h, added, removed };
    }
  } catch {
    // sin registro de este cambio, pero el turno se suelta igual
  }
  if (p.lease) releaseTurn(p.lease, change ? "escrito" : "sin cambios", undefined, change ? { change } : undefined);
}

// ─────────────────────────── Servidor del hook ───────────────────────────

/** El servidor local al que llama engine/guard/codex-hook.mjs (uno por proceso de Codex). */
class HookServer {
  private server?: Server;
  private readonly token = randomUUID();
  url = "";
  private readonly p: Proc;
  constructor(p: Proc) {
    this.p = p;
  }

  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((ok) => this.server!.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/${this.token}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const prefix = `/${this.token}/`;
    if (req.method !== "POST" || !req.url?.startsWith(prefix)) {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    let out: Record<string, unknown> = {};
    const phase = req.url.slice(prefix.length);
    try {
      const ev = JSON.parse(body || "{}");
      if (phase === "start") {
        this.p.canary = true;
      } else if (phase === "gate") {
        const v = await gate(this.p, ev, goneWith(res));
        out = v.allow ? { decision: "allow" } : { decision: "deny", reason: v.reason };
      } else if (phase === "post") {
        await this.p.changes.post(String(ev?.tool_use_id ?? ""));
      } else if (phase === "conector") {
        this.p.news.hear(ev);
      } else if (phase === "herramienta" && isOperate(String(ev?.name))) {
        // Solo si el turno sigue: detenida, nada más se hace.
        const t = turn;
        const live = t && !t.aborted && this.p === proc;
        out = live ? await runOperate(ev.name, ev.args, rt, "Codex", AbortSignal.any([t.abort.signal, goneWith(res)])) : { text: "La tarea se detuvo.", isError: true };
      }
    } catch (e) {
      if (phase === "gate") out = { decision: "deny", reason: `Pilas no pudo revisar esta acción (${e instanceof Error ? e.message : e}).` };
      if (phase === "herramienta") out = { text: `Pilas no pudo hacerlo (${e instanceof Error ? e.message : e}).`, isError: true };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  }

  stop() {
    this.server?.close();
  }
}

// ─────────────────────────── Archivo de sesión (formato de Pi) ───────────────────────────

const newEntryId = () => randomBytes(4).toString("hex");
let sessionFile: string;
let lastEntry: string | null = null;
let codexThread: string | undefined;
/** Último `turn.completed.usage` del hilo (es acumulado): el siguiente turno suma la diferencia. */
let threadUsage: CodexUsage | undefined;
const messages: any[] = [];
/** Cuántos de ellos ya tiene Codex en su hilo: los demás los hizo otro modelo (engine/lib/relay.ts). */
let seen = 0;
/** Los tuyos que Codex aún no recibe, en orden (engine/lib/relay.ts): el siguiente proceso los lleva todos. */
let unread: any[] = [];
/** Tokens que no se pudieron poner en un mensaje (turno sin texto final). */
const loose = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function writeEntry(e: Record<string, unknown>) {
  const entry = { id: newEntryId(), parentId: lastEntry, timestamp: new Date().toISOString(), ...e };
  appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
  lastEntry = entry.id as string;
  if (e.type === "message") messages.push(e.message);
}
const custom = (customType: string, data: Record<string, unknown>) => writeEntry({ type: "custom", customType, data });

function openSession() {
  if (resumeFile && existsSync(resumeFile)) {
    sessionFile = resumeFile;
    const entries: any[] = [];
    for (const line of readFileSync(resumeFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e.type === "session") sessionId = e.id ?? sessionId;
        else entries.push(e);
      } catch {
        /* renglón dañado */
      }
    }
    const byId = new Map(entries.filter((e) => e.id).map((e) => [e.id, e]));
    const chain: any[] = [];
    let cur = [...entries].reverse().find((e) => e.id);
    while (cur && chain.length <= entries.length) {
      chain.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    chain.reverse();
    lastEntry = chain.length ? chain[chain.length - 1].id : null;
    restoreMemoryMode(chain, custom);
    for (const e of chain) {
      if (e.type === "message") messages.push(e.message);
      if (e.type === "custom" && e.customType === "pilas-codex") {
        codexThread = e.data?.threadId ?? codexThread;
        if (e.data?.threadId) seen = messages.length;
        if (e.data?.usage) threadUsage = e.data.usage;
        for (const k of Object.keys(loose) as (keyof typeof loose)[]) loose[k] += Number(e.data?.loose?.[k]) || 0;
      }
    }
    unread = unreadIn(chain, PROVIDER);
    return;
  }
  mkdirSync(sessionDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  sessionFile = join(sessionDir, `${stamp}_${sessionId}.jsonl`);
  appendFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd })}\n`);
  if (title) writeEntry({ type: "session_info", name: title });
  writeEntry({ type: "model_change", provider: PROVIDER, modelId: model });
  restoreMemoryMode([], custom);
}

function totals() {
  const t = { cost: 0, ...loose };
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    const u = m.usage ?? {};
    t.cost += Number(u.cost?.total) || 0;
    t.input += u.input ?? 0;
    t.output += u.output ?? 0;
    t.cacheRead += u.cacheRead ?? 0;
    t.cacheWrite += u.cacheWrite ?? 0;
  }
  return t;
}

// ─────────────────────────── Codex ───────────────────────────

/** Un proceso de `codex exec` (uno por mensaje). */
type Proc = {
  c?: ChildProcess;
  /** Tu último mensaje de los que lleva. */
  last: any;
  /** Los conectores que recibió, y cuáles de sus herramientas solo leen. */
  news: ConnectorNews;
  server: HookServer;
  changes: PatchChanges;
  stop: AbortController;
  ended: boolean;
  /** El hook de SessionStart llegó: los hooks de Pilas están cargados. */
  canary: boolean;
  /** Herramientas que el hook permitió y aún no aparecen en la salida (vigilancia). */
  allowed: { command: number; patch: number; mcp: number };
  /** Parches permitidos que aún no salen como `file_change` (para mostrarlos con su contenido). */
  patches: { name: string; args: Record<string, any> }[];
  completed: boolean;
  /** Se cortó para seguir con otro mensaje («steer»): su salida sin terminar no es un error. */
  interrupted?: boolean;
  failed?: string;
  stderr: string;
  /** Lo da por terminado sin esperar a que cierre. */
  finish?: () => void;
};
/** Imagen del RPC de Pi (`prompt.images`), la que pegaste o adjuntaste en Pilas. */
type PiImage = { type: "image"; data: string; mimeType: string };
type Queued = { text: string; images: PiImage[] };
const imagesOf = (c: any): PiImage[] =>
  (Array.isArray(c?.images) ? c.images : []).filter((i: any) => i?.type === "image" && typeof i.data === "string" && i.data && typeof i.mimeType === "string");
const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** `codex exec` recibe imágenes como archivos (`--image <ruta>`): se escriben aparte y se borran al terminar. */
function writeImages(images: PiImage[]): { dir?: string; paths: string[] } {
  if (!images.length) return { paths: [] };
  try {
    const dir = mkdtempSync(join(tmpdir(), "pilas-codex-img-"));
    const paths = images.map((img, i) => {
      const file = join(dir, `imagen-${i + 1}.${IMAGE_EXT[img.mimeType] ?? "png"}`);
      writeFileSync(file, Buffer.from(img.data, "base64"));
      return file;
    });
    return { dir, paths };
  } catch (e) {
    // Sin la imagen dentro, el mensaje sigue llevando su ruta (bloque de adjuntos de Pilas).
    process.stderr.write(`[codex-rpc] no pude preparar las imágenes: ${e instanceof Error ? e.message : e}\n`);
    return { paths: [] };
  }
}

/** Argumentos de `codex exec [resume <hilo>]`: las imágenes DESPUÉS del `-` (stdin): `--image` toma varios
 *  valores y, puesto antes, se comería el `-` (probado con codex-cli 0.147). */
export function execArgs(base: string[], thread: string | undefined, images: string[]): string[] {
  const head = thread ? ["exec", "resume", ...base, thread, "-"] : ["exec", ...base, "-"];
  return [...head, ...images.flatMap((p) => ["--image", p])];
}

type Turn = {
  abort: AbortController;
  /** Codex ya recibió algo de este turno: lo demás va tal cual. */
  got?: boolean;
  aborted: boolean;
  error?: string;
  proc?: Proc;
  /** Se cumple cuando el turno ya cerró para Pilas (`agent_settled`). */
  closed: PromiseWithResolvers<void>;
};
let proc: Proc | undefined;
let turn: Turn | undefined;
/** Lo que escribiste mientras trabaja y aún no le toca, en orden. Si el turno se corta o falla sigue aquí, hasta que lo saques
 *  (`clear_queue`) o, como con Pi, vaya detrás de tu siguiente mensaje. */
const queue: Queued[] = [];
const sayQueue = () => send({ type: "queue_update", steering: [], followUp: queue.map((q) => q.text) });
let lastText = "";
/** El último mensaje con texto final: espera `turn.completed` para llevar el uso del turno. */
let held: any | undefined;
/** Herramientas abiertas: id del item de Codex → nombre de Pi. */
const openTools = new Map<string, string>();
/** Con qué se llamó cada herramienta que corre: si falla, para saber qué fue (friction.ts). */
const toolArgs = new Map<string, unknown>();
/** Lo que salió mal o corregiste, para la retrospectiva (igual que con Pi). */
const friction = (f: Friction) => custom("pilas-friction", f);

function piMessage(blocks: any[], stopReason: string, error?: string) {
  return {
    role: "assistant",
    content: blocks,
    api: "codex-cli",
    provider: PROVIDER,
    model,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    stopReason,
    ...(error ? { errorMessage: error } : {}),
    timestamp: Date.now(),
  };
}

function flushHeld() {
  if (!held) return;
  writeEntry({ type: "message", message: held });
  held = undefined;
}

/** Un mensaje del asistente con texto (o pensamiento). El último del turno espera el uso. */
function textMessage(blocks: any[]) {
  flushHeld();
  send({ type: "message_start", message: { role: "assistant", content: [], provider: PROVIDER, model, timestamp: Date.now() } });
  for (const b of blocks) {
    if (b.type === "text" && b.text) send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: b.text } });
    if (b.type === "thinking" && b.thinking) send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: b.thinking } });
  }
  const message = piMessage(blocks, "stop");
  send({ type: "message_end", message });
  const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
  if (text.trim()) {
    lastText = text;
    held = message;
  } else writeEntry({ type: "message", message });
}

/** Un mensaje del asistente que pide una herramienta, y el inicio de esa herramienta. */
function toolCallMessage(id: string, name: string, args: Record<string, any>) {
  flushHeld();
  const message = piMessage([{ type: "toolCall", id, name, arguments: args }], "toolUse");
  send({ type: "message_start", message: { role: "assistant", content: [], provider: PROVIDER, model, timestamp: Date.now() } });
  send({ type: "message_end", message });
  writeEntry({ type: "message", message });
  openTools.set(id, name);
  toolArgs.set(id, args);
  send({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
}

function finishTool(id: string, name: string, text: string, isError: boolean) {
  openTools.delete(id);
  const result = { content: [{ type: "text", text }], details: {} };
  send({ type: "tool_execution_end", toolCallId: id, toolName: name, result, isError });
  writeEntry({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: name, content: result.content, isError, timestamp: Date.now() } });
  if (isError && !cutByYou(text)) friction(toolError(name, toolArgs.get(id), text));
  toolArgs.delete(id);
}

/** Una herramienta corrió sin pasar por el hook: se detiene todo (codex-policy.ts, capa 3). */
function bypassed(p: Proc, what: string) {
  if (p.failed) return;
  const why = `Codex ${what} sin pasar por los permisos de Pilas; se detuvo por seguridad.`;
  p.failed = why;
  notify(why, "error");
  killTree(p.c);
}

/** El comando como lo ve Codex (`/bin/zsh -lc 'ls'`) → el que el modelo escribió (`ls`), para mostrarlo. */
function shownCommand(command: unknown): string {
  const s = Array.isArray(command) ? command.join(" ") : String(command ?? "");
  const m = /^\S*(?:sh|zsh|bash)\s+-l?c\s+([\s\S]+)$/.exec(s);
  if (!m) return s;
  const body = m[1].trim();
  if (body.startsWith("'") && body.endsWith("'")) return body.slice(1, -1).replace(/'\\''/g, "'");
  if (body.startsWith('"') && body.endsWith('"')) return body.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  return body;
}

const TOOL_ITEMS = new Set(["command_execution", "file_change", "mcp_tool_call"]);

function onCodex(p: Proc, ev: any) {
  if (p !== proc) return;
  // Lo primero que dice es que abrió el hilo: lo que lleva ya le llegó.
  received(unread, p.last, custom);
  turn!.got = true;
  switch (ev?.type) {
    case "thread.started":
      if (ev.thread_id && ev.thread_id !== codexThread) codexThread = String(ev.thread_id);
      break;
    case "item.started":
    case "item.updated":
    case "item.completed": {
      const item = ev.item ?? {};
      const type = String(item.type ?? "");
      // Canario: antes de la primera petición al modelo corre SessionStart. Si llega algo del modelo sin
      // él, los hooks de Pilas no se cargaron: nada pasaría por los permisos.
      if (type && type !== "error" && !p.canary) {
        bypassed(p, TOOL_ITEMS.has(type) ? "corrió una herramienta" : "empezó a trabajar");
        return;
      }
      onItem(p, ev.type, type, item);
      break;
    }
    case "turn.completed": {
      const total: CodexUsage = ev.usage ?? {};
      const d = usageDelta(total, threadUsage);
      threadUsage = { input_tokens: total.input_tokens, cached_input_tokens: total.cached_input_tokens, cache_write_input_tokens: total.cache_write_input_tokens, output_tokens: total.output_tokens };
      if (held) {
        Object.assign(held.usage, d);
        flushHeld();
        writeEntry({ type: "custom", customType: "pilas-codex", data: { threadId: codexThread, usage: threadUsage } });
      } else {
        for (const k of Object.keys(loose) as (keyof typeof loose)[]) loose[k] += d[k];
        writeEntry({ type: "custom", customType: "pilas-codex", data: { threadId: codexThread, usage: threadUsage, loose: d } });
      }
      seen = messages.length;
      p.completed = true;
      break;
    }
    case "turn.failed":
      p.failed ??= codexError(ev.error?.message ?? ev.error ?? "Codex terminó con error");
      break;
    case "error":
      // Error del hilo (la API, la sesión): el turno falla con ese mensaje.
      p.failed ??= codexError(ev.message ?? ev.error);
      break;
    default:
      break;
  }
}

function onItem(p: Proc, phase: string, type: string, item: any) {
  const id = String(item.id ?? `cx-${++uiSeq}`);
  switch (type) {
    case "agent_message":
      if (phase === "item.completed" && typeof item.text === "string") textMessage([{ type: "text", text: item.text }]);
      break;
    case "reasoning":
      if (phase === "item.completed" && typeof item.text === "string" && item.text.trim()) textMessage([{ type: "thinking", thinking: item.text }]);
      break;
    case "command_execution": {
      const command = shownCommand(item.command);
      if (!openTools.has(id) && phase !== "item.updated") {
        if (p.allowed.command <= 0) return bypassed(p, `corrió «${clip(command, 80)}»`);
        p.allowed.command--;
        toolCallMessage(id, process.platform === "win32" ? "powershell" : "bash", { command });
      }
      if (phase === "item.completed") {
        const out = String(item.aggregated_output ?? "");
        const code = item.exit_code;
        const failed = item.status === "failed" || item.status === "declined" || (typeof code === "number" && code !== 0);
        finishTool(id, openTools.get(id) ?? "bash", out || (failed ? `(código ${code ?? "?"})` : "(sin salida)"), failed);
      }
      break;
    }
    case "file_change": {
      if (phase !== "item.completed") break;
      if (p.allowed.patch <= 0) return bypassed(p, "cambió archivos");
      p.allowed.patch--;
      const changes: any[] = Array.isArray(item.changes) ? item.changes : [];
      const allAdd = changes.length > 0 && changes.every((c) => c.kind === "add");
      // Con lo que el hook vio del parche (contenido y cambios); si no, solo las rutas.
      const shown = p.patches.shift() ?? { name: allAdd ? "write" : "edit", args: { path: String(changes[0]?.path ?? ""), ...(allAdd ? { content: "" } : { edits: [] }) } };
      const name = shown.name;
      toolCallMessage(id, name, { ...shown.args, ...(changes.length > 1 ? { paths: changes.map((c) => c.path) } : {}) });
      const text = changes.map((c) => `${c.kind === "add" ? "creado" : c.kind === "delete" ? "borrado" : "cambiado"}: ${c.path}`).join("\n") || "(sin cambios)";
      finishTool(id, name, text, item.status === "failed");
      break;
    }
    case "mcp_tool_call": {
      const name = ownTool(`mcp__${item.server ?? "mcp"}__${item.tool ?? "herramienta"}`);
      if (!openTools.has(id) && phase !== "item.updated") {
        if (p.allowed.mcp <= 0) return bypassed(p, `usó «${name}»`);
        p.allowed.mcp--;
        toolCallMessage(id, name, item.arguments ?? {});
      }
      if (phase === "item.completed") {
        const r = item.result;
        const text = item.error?.message ?? (Array.isArray(r?.content) ? r.content.map((b: any) => (b?.type === "text" ? b.text : "")).join("") : JSON.stringify(r ?? ""));
        finishTool(id, name, String(text ?? ""), item.status === "failed" || !!item.error);
      }
      break;
    }
    case "web_search": {
      // Herramienta de OpenAI (no corre en tu equipo; no pasa por hooks).
      if (!openTools.has(id)) toolCallMessage(id, "web_search", { query: item.query ?? "" });
      noteExternal(externalSources("WebSearch", {}));
      persistExternal(custom);
      if (phase === "item.completed") finishTool(id, "web_search", String(item.query ?? ""), false);
      break;
    }
    case "todo_list": {
      const items: any[] = Array.isArray(item.items) ? item.items : [];
      const args = { steps: items.map((t) => String(t.text ?? "")), done: items.filter((t) => t.completed).length };
      if (!openTools.has(id)) toolCallMessage(id, "task_plan", args);
      else send({ type: "tool_execution_update", toolCallId: id, toolName: "task_plan", partialResult: { content: [{ type: "text", text: args.steps.map((s, i) => `${i < args.done ? "✓" : "·"} ${s}`).join("\n") }] } });
      if (phase === "item.completed") finishTool(id, "task_plan", args.steps.join("\n"), false);
      break;
    }
    case "collab_tool_call": {
      if (!openTools.has(id)) toolCallMessage(id, "Agent", { description: item.tool ?? "subagente", prompt: item.prompt ?? "" });
      if (phase === "item.completed") finishTool(id, "Agent", String(item.status ?? ""), item.status === "failed");
      break;
    }
    case "error":
      // Avisos de Codex (la bandera de los hooks, metadatos del modelo): solo al registro.
      process.stderr.write(`[codex] ${item.message ?? ""}\n`);
      break;
    default:
      break;
  }
}

/** ¿Codex dice que no hay sesión? (para decirlo en español con el remedio). */
function noLogin(text: string): boolean {
  return /not logged in|codex login|401|unauthorized|authentication|refresh token|sign in/i.test(text);
}

function procError(p: Proc, code: number | null): string | undefined {
  if (p.failed) return noLogin(p.failed) ? `Codex no tiene sesión: abre una terminal y corre \`codex login\`. (${clip(p.failed, 200)})` : p.failed;
  if (p.completed) return undefined;
  const tail = p.stderr.trim().split("\n").filter((l) => l.trim() && !/^Reading additional input/.test(l)).slice(-3).join(" ");
  if (noLogin(tail)) return `Codex no tiene sesión: abre una terminal y corre \`codex login\`. (${clip(tail, 200)})`;
  return `Codex se cerró sin terminar (código ${code ?? "?"}). ${tail}`.trim();
}

const toldOf = new Set<string>();
function connectorProblem(name: string, kind: "auth" | "error", detail: string) {
  if (toldOf.has(name + kind)) return;
  toldOf.add(name + kind);
  notify(kind === "auth" ? `El conector «${name}» pide iniciar sesión: Ajustes › Conectores.` : `El conector «${name}» no se conectó: ${detail.split("\n")[0].slice(0, 200)}`, "warning");
}

/** Lanza `codex exec` con lo que Codex no ha recibido. */
async function runProc(t: Turn): Promise<void> {
  // Lo que hizo otro modelo, Codex no lo vio: toda la conversación si no tiene hilo, o lo de en medio.
  const next = toRead(messages, unread, t.got ? messages.length : seen, codexThread ? PROVIDER : undefined);
  // El contexto de Pilas va al principio del primer mensaje del hilo (Codex exec no tiene «system prompt» de más).
  const text = codexThread ? next.text : `<pilas>\n${CONTEXT}\n</pilas>\n\n${next.text}`;
  const pics = writeImages(next.images);
  const stop = new AbortController();
  const news = new ConnectorNews(agentDir ? enabledNames(agentDir, process.env.PILAS_PROJECT_ID) : [], connectorProblem);
  const p: Proc = { last: unread.at(-1), news, server: undefined as unknown as HookServer, changes: new PatchChanges(stop.signal), stop, ended: false, canary: false, allowed: { command: 0, patch: 0, mcp: 0 }, patches: [], completed: false, stderr: "" };
  p.server = new HookServer(p);
  proc = p;
  t.proc = p;
  await p.server.start();
  const node = process.execPath;
  const hooks = { start: hookCommand(node, HOOK, "start"), gate: hookCommand(node, HOOK, "gate"), post: hookCommand(node, HOOK, "post") };
  const base = ["--json", "--skip-git-repo-check", ...permissionArgs(rt.mode, hooks, { windowsSandbox: windowsSandbox(), ...(TOOLS ? { tools: { command: node, script: TOOLS_MCP } } : {}), connectors: { command: node, script: CONNECTOR_MCP, servers: news.names.map((name) => ({ name, env: variablesOf(agentDir!, name) })) } })];
  if (model && model !== "predeterminado") base.push("-m", model);
  // Sin comillas: Codex toma como texto lo que no es TOML (y así no hay nada que escapar en el shell).
  if (effort) base.push("-c", `model_reasoning_effort=${effort}`);
  const args = execArgs(base, codexThread, pics.paths);
  const { bin, argv, shell } = cliCommand(CODEX_BIN, args, "@openai/codex");
  await new Promise<void>((resolve) => {
    let c: ChildProcess;
    const done = (code: number | null) => {
      if (p.ended) return;
      p.ended = true;
      // Parches que el hook permitió pero Codex no aplicó (su sandbox los rechazó): se dice en la conversación.
      for (const s of p.patches.splice(0)) {
        const id = `cx-sin-aplicar-${++uiSeq}`;
        toolCallMessage(id, s.name, s.args);
        finishTool(id, s.name, "Codex no aplicó este cambio (su sandbox no lo permitió, o se detuvo antes).", true);
      }
      p.stop.abort();
      p.server.stop();
      if (pics.dir) rmSync(pics.dir, { recursive: true, force: true });
      void p.changes.settleAll();
      if (proc === p) proc = undefined;
      if (!t.aborted && !t.error && !(p.interrupted && !p.failed)) t.error = procError(p, code);
      resolve();
    };
    p.finish = () => done(null);
    if (t.aborted || p.interrupted) return done(null); // la detuviste o corregiste antes de que arrancara
    try {
      c = spawnTree(bin, argv, { cwd, env: { ...process.env, PILAS_CX_URL: p.server.url, PILAS_CC_URL: p.server.url, ...(TOOLS ? { PILAS_TOOLS: TOOLS } : {}) }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell });
    } catch (e) {
      p.failed = `No pude lanzar Codex (${CODEX_BIN}): ${e instanceof Error ? e.message : e}. ¿Está instalado?`;
      done(null);
      return;
    }
    p.c = c;
    c.stderr?.setEncoding("utf8");
    c.stderr?.on("data", (d: string) => {
      p.stderr = (p.stderr + d).slice(-4000);
      process.stderr.write(d);
    });
    c.stdin?.on("error", () => undefined);
    c.stdin?.end(text);
    createInterface({ input: c.stdout! }).on("line", (line) => {
      if (!line.trim()) return;
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      try {
        onCodex(p, ev);
      } catch (e) {
        process.stderr.write(`[codex-rpc] ${e instanceof Error ? e.stack : e}\n`);
      }
    });
    c.on("error", (e) => {
      p.failed ??= `No pude lanzar Codex (${CODEX_BIN}): ${e.message}. ¿Está instalado?`;
      done(null);
    });
    c.on("close", (code) => done(code));
  });
}

/** En Windows: el sandbox que preparaste para Codex (`[windows] sandbox` de tu config.toml), porque
 *  `--ignore-user-config` lo ignoraría; si no hay, `unelevated` (no necesita administrador). */
function windowsSandbox(): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const home = process.env.CODEX_HOME || join(homedir(), ".codex");
    const text = readFileSync(join(home, "config.toml"), "utf8");
    const section = /^\[windows\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1] ?? "";
    const v = /^\s*sandbox\s*=\s*["']([a-z]+)["']/m.exec(section)?.[1];
    if (v && ["elevated", "unelevated", "mxc"].includes(v)) return v;
  } catch {
    /* sin config: el de por defecto */
  }
  return "unelevated";
}

/** Corre tu mensaje y los que sigan, uno tras otro (cada uno retoma el hilo), y cierra el turno. */
async function drive(t: Turn) {
  do await runProc(t);
  while (!t.aborted && !t.error && more());
  endTurn(t.aborted ? undefined : t.error);
}

/** ¿Le falta leer algo? Una corrección o, si no, el primero de la fila, que entra a la conversación ahora que le toca. */
function more(): boolean {
  if (!unread.length && queue.length) {
    const q = queue.shift()!;
    sayQueue();
    recordUser(q.text, q.images);
  }
  return unread.length > 0;
}

function endTurn(error?: string) {
  const t = turn;
  if (!t) return;
  turn = undefined;
  if (error) {
    const message = piMessage([], "error", error);
    send({ type: "message_start", message: { role: "assistant", content: [], provider: PROVIDER, model } });
    send({ type: "message_end", message });
    flushHeld();
    writeEntry({ type: "message", message });
  }
  flushHeld();
  for (const [id, name] of [...openTools]) finishTool(id, name, INTERRUPTED, true);
  if (t.aborted) friction(stopped());
  t.abort.abort();
  send({ type: "agent_end", messages: [] });
  send({ type: "agent_settled", aborted: t.aborted });
  t.closed.resolve();
}

function recordUser(text: string, images: PiImage[] = []) {
  flushHeld();
  const user = { role: "user", content: [{ type: "text", text }, ...images], timestamp: Date.now() };
  send({ type: "message_start", message: user });
  send({ type: "message_end", message: user });
  writeEntry({ type: "message", message: user });
  unread.push(user);
  custom("pilas-unread", { last: unread.length }); // por si Pilas se cierra antes de que lo reciba
}

function startTurn(text: string, images: PiImage[] = []) {
  const t: Turn = { abort: new AbortController(), aborted: false, closed: Promise.withResolvers() };
  turn = t;
  send({ type: "agent_start" });
  recordUser(text, images);
  void drive(t);
}

// ─────────────────────────── Comandos de Pilas ───────────────────────────

function slash(message: string) {
  const [cmd, ...rest] = message.trim().slice(1).split(/\s+/);
  if (cmd === "pilas-permissions") {
    const [mode, flag] = rest as [Mode, string | undefined];
    if (MODES.includes(mode)) rt.setMode(mode, flag !== "--sesion");
    else notify(`Modo desconocido «${mode}». Usa: ${MODES.join(", ")}.`, "warning");
    publish();
    return;
  }
  if (cmd === "pilas-permissions-reset") {
    rt.sessionAllows.clear();
    rt.changed();
    return;
  }
  if (cmd === "pilas-memory") {
    const how = memoryCommand(rest[0], custom);
    if (how) notify(how);
    return;
  }
  notify(`/${cmd} no está disponible cuando la tarea la hace Codex.`, "warning");
}

async function onCommand(c: any) {
  const { id, type } = c;
  switch (type) {
    case "get_state":
      return respond(id, type, {
        // `input`: Codex ve imágenes (`--image`; Pilas las manda dentro del mensaje, src-tauri/src/attachments.rs).
        model: { provider: PROVIDER, id: model, name: `Codex · ${model}`, input: ["text", "image"] },
        thinkingLevel: effort ?? "off",
        isStreaming: !!turn,
        sessionFile,
        sessionId,
        sessionName: title,
        messageCount: messages.length,
        pendingMessageCount: queue.length,
      });
    case "set_thinking_level":
      // Un proceso por mensaje: el nivel nuevo vale desde el siguiente.
      effort = effortOf(c.level);
      return respond(id, type);
    case "set_model": {
      if (c.provider !== PROVIDER) return respond(id, type, undefined, "Esta conversación la hace Codex: elige uno de sus modelos (o cambia quién lo hace).");
      if (c.modelId !== model) {
        if (turn) return respond(id, type, undefined, "cambia el modelo cuando termine lo que está haciendo");
        model = String(c.modelId);
        writeEntry({ type: "model_change", provider: PROVIDER, modelId: model });
      }
      return respond(id, type, { provider: PROVIDER, id: model });
    }
    case "prompt": {
      const message = String(c.message ?? "");
      if (message.startsWith("/")) {
        slash(message);
        return respond(id, type, { disposition: "handled" });
      }
      // Si se está deteniendo, esto abre el siguiente turno en cuanto cierre.
      while (turn?.aborted) await turn.closed.promise;
      const images = imagesOf(c);
      if (!turn) {
        startTurn(message, images); // ya en la conversación cuando dice que lo tiene: si se cae ahí, Pilas se lo vuelve a dar
        return respond(id, type, { disposition: "started" });
      }
      // Trabajando: «steer» corta lo que hace y sigue con esto (retomando el hilo); si no, a la fila.
      if (c.streamingBehavior === "steer") {
        recordUser(message, images);
        friction(correction(message));
        if (turn.proc && !turn.proc.ended) {
          turn.proc.interrupted = true;
          killTree(turn.proc.c);
        }
        return respond(id, type, { disposition: "steered" });
      }
      queue.push({ text: message, images });
      sayQueue();
      return respond(id, type, { disposition: "queued" });
    }
    case "abort": {
      const t = turn;
      if (t && !t.aborted) {
        t.aborted = true;
        t.abort.abort();
        killTree(t.proc?.c);
        // Si no acaba de cerrar, se da por cerrado: Pilas espera 10 s a que «Detener» conteste.
        setTimeout(() => t.proc?.finish?.(), 5000);
      }
      await t?.closed.promise; // Pilas da por detenida la tarea con esta respuesta
      return respond(id, type);
    }
    case "get_session_stats": {
      const t = totals();
      return respond(id, type, {
        sessionFile,
        sessionId,
        userMessages: messages.filter((m) => m.role === "user").length,
        assistantMessages: messages.filter((m) => m.role === "assistant").length,
        toolCalls: messages.filter((m) => m.role === "toolResult").length,
        totalMessages: messages.length,
        tokens: { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, total: t.input + t.output + t.cacheRead + t.cacheWrite },
        cost: t.cost,
      });
    }
    case "get_last_assistant_text": {
      if (!lastText) {
        const m = [...messages].reverse().find((x) => x.role === "assistant" && Array.isArray(x.content) && x.content.some((b: any) => b.type === "text" && b.text?.trim()));
        lastText = m ? m.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("") : "";
      }
      return respond(id, type, { text: lastText || null });
    }
    case "get_messages":
      return respond(id, type, { messages });
    case "clear_queue": {
      const followUp = queue.splice(0).map((q) => q.text);
      if (followUp.length) sayQueue();
      return respond(id, type, { steering: [], followUp });
    }
    case "extension_ui_response": {
      const fn = pendingUI.get(String(c.id));
      fn?.(c);
      return;
    }
    default:
      return respond(id, type, undefined, `«${type}» no está disponible cuando la tarea la hace Codex`);
  }
}

// ─────────────────────────── Arranque ───────────────────────────

openSession();
publish();
const stdin = createInterface({ input: process.stdin });
stdin.on("line", (line) => {
  if (!line.trim()) return;
  let c: any;
  try {
    c = JSON.parse(line);
  } catch {
    return;
  }
  void onCommand(c).catch((e) => respond(c?.id, String(c?.type ?? "?"), undefined, e instanceof Error ? e.message : String(e)));
});
stdin.on("close", () => {
  flushHeld();
  const p = proc;
  killTree(p?.c);
  void (p ? p.changes.settleAll() : Promise.resolve()).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
});
