/**
 * Pilas · Claude Code como quien hace la tarea (Equipo, docs/UX-EQUIPO.md fase 4).
 *
 * Habla el MISMO protocolo RPC que `pi --mode rpc` (lo lanza src-tauri/src/proc.rs en lugar de Pi
 * cuando el valor de «quién lo hace» es `claude-code/<modelo>`, src-tauri/src/worker.rs), así el pool,
 * la bandeja, la conversación y Resultados no saben la diferencia:
 *
 * - Por dentro corre el CLI oficial `claude -p` con `--input-format/--output-format stream-json`
 *   (un proceso por conversación; varios mensajes por proceso; `--resume <id>` al reabrir). Su login es
 *   el tuyo (nada de tokens de Claude en Pi).
 * - Traduce sus eventos a los de Pi (message_*, tool_execution_*, agent_settled) con los nombres de
 *   herramientas de Pi (Bash → bash, Edit → edit, TodoWrite → task_plan…), y escribe un archivo de
 *   sesión con el formato de Pi (la conversación se ve igual al reabrirla; se busca y se repasa igual).
 *   El costo va en `usage.cost.total` de cada mensaje (como Pi): la cuenta de la conversación es la
 *   misma la haga Pi o Claude Code, aunque se cambie de uno a otro.
 * - Permisos: Claude Code corre con `--permission-mode dontAsk`, `--setting-sources user` (los
 *   `.claude/settings*.json` del repositorio no aportan hooks ni reglas) y un hook PreToolUse en TODAS
 *   las herramientas (engine/lib/claude-changes.ts › gate) que decide con la política de Pilas
 *   (engine/lib/policy.ts) y te pregunta con la misma tarjeta 🔐; si Pilas no responde, se niega. Si
 *   aun así una herramienta corre sin pasar por gate, se detiene todo y se avisa.
 * - Cola de cambios: sus Edit/Write toman el turno del archivo y van al diario (como `claude_code`).
 *
 * Argumentos (los de Pi que no usa se ignoran): --agent-dir, --session-dir, --session <archivo> |
 * --session-id <id> [--name <título>], --claude-model <opus|sonnet|haiku>.
 * El CLI: PILAS_CLAUDE_BIN (Rust pone la ruta que encontró; en pruebas, un `.mjs` falso) o `claude`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ClaudeChanges, type GateEvent } from "../lib/claude-changes.ts";
import { guardRuntime, type Decision } from "../lib/guard-runtime.ts";
import { classify, discardTargets, MODES, type Mode } from "../lib/policy.ts";
import { projectRoot } from "../lib/project.ts";
import { queryPilas, setTurnUI } from "../lib/turns.ts";
import { fileKey, resolveLikePi } from "../guard/files.ts";

// ─────────────────────────── Argumentos ───────────────────────────

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const agentDir = arg("--agent-dir");
if (agentDir) process.env.PI_CODING_AGENT_DIR = agentDir; // permissions.json del guardián
const sessionDir = arg("--session-dir") ?? process.cwd();
const resumeFile = arg("--session");
let sessionId = arg("--session-id") ?? `cc-${Date.now()}`;
const title = arg("--name");
let model = arg("--claude-model") ?? "sonnet";
const CLAUDE_BIN = process.env.PILAS_CLAUDE_BIN || "claude";
const PROVIDER = "claude-code";
const cwd = process.cwd();
/** Lo único que Claude Code necesita saber de Pilas (va al final de su prompt). */
const CONTEXT =
  "Trabajas dentro de Pilas, el asistente del usuario. Pilas decide los permisos de cada herramienta: si te niega una, " +
  "el usuario no la autorizó; no la intentes de otra forma ni hables de hooks: di qué necesitabas y sigue con lo que puedas. " +
  "Responde en el idioma del usuario.";

// ─────────────────────────── Salida RPC ───────────────────────────

const send = (o: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(o)}\n`);
const respond = (id: unknown, command: string, data?: unknown, error?: string) =>
  send(error ? { type: "response", id, command, success: false, error } : { type: "response", id, command, success: true, ...(data === undefined ? {} : { data }) });

let uiSeq = 0;
const pendingUI = new Map<string, (v: any) => void>();
/** Un diálogo hacia Pilas (`extension_ui_request`), como los de las extensiones de Pi. Se resuelve con
 *  `undefined` al vencer o si `signal` se aborta (también si ya venía abortada). */
function dialog(method: string, fields: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<any> {
  if (signal?.aborted) return Promise.resolve(undefined);
  const id = `cc-ui-${++uiSeq}`;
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
    // Sin respuesta (venció o se abandonó): avisa a Pilas para que cierre la tarjeta.
    const abandon = () => {
      if (done) return;
      finish(undefined);
      setWidget("pilas:dialogo", [JSON.stringify({ closed: id })]);
    };
    if (timeoutMs) setTimeout(abandon, timeoutMs);
    signal?.addEventListener("abort", abandon, { once: true });
  });
}
const setWidget = (key: string, lines: string[] | undefined) => send({ type: "extension_ui_request", id: `cc-ui-${++uiSeq}`, method: "setWidget", widgetKey: key, widgetLines: lines });
const notify = (message: string, notifyType: "info" | "warning" | "error" = "info") => send({ type: "extension_ui_request", id: `cc-ui-${++uiSeq}`, method: "notify", message, notifyType });

// Turnos y consultas a Pilas (lib/turns.ts) por estos mismos diálogos.
setTurnUI({
  input: async (t, placeholder, opts) => {
    const r = await dialog("input", { title: t, placeholder }, undefined, opts?.signal);
    return r?.cancelled ? undefined : r?.value;
  },
  setWidget,
});

// ─────────────────────────── Permisos (como engine/extensions/permissions.ts) ───────────────────────────

const rt = guardRuntime();
const OPTIONS = ["Permitir una vez", "Permitir en esta sesión", "Rechazar"];
rt.asker = async (req): Promise<Decision> => {
  // Al corregir, Claude Code rechaza las herramientas que esperaban permiso: su tarjeta se abandona.
  const signal = turn ? AbortSignal.any([turn.abort.signal, turn.asks.signal]) : undefined;
  const r = await dialog("select", { title: `🔐 ${req.who} quiere ${req.reason}:\n${req.detail}`, options: OPTIONS }, 5 * 60_000, signal);
  const choice = r?.value;
  if (choice === OPTIONS[0]) return "once";
  if (choice === OPTIONS[1]) return "session";
  if (r === undefined && !signal?.aborted) notify(`Permiso sin respuesta en 5 min: se rechazó (${req.reason}).`, "warning");
  return "deny";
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
    setWidget("pilas:permissions", [JSON.stringify(rt.snapshot())]);
  }, 100);
};
rt.onChange(publish);

/** Herramienta de Claude Code → la de Pi equivalente (nombre y argumentos): para la política y la UI. */
export function asPiTool(name: string, input: Record<string, any>): { name: string; args: Record<string, any> } {
  const path = input?.file_path ?? input?.notebook_path ?? input?.path;
  switch (name) {
    case "Bash":
      return { name: "bash", args: { command: input?.command ?? "", ...(input?.timeout ? { timeout: Math.round(input.timeout / 1000) } : {}) } };
    case "PowerShell":
      return { name: "powershell", args: { command: input?.command ?? "" } };
    case "Read":
      return { name: "read", args: { path, offset: input?.offset, limit: input?.limit } };
    case "Write":
      return { name: "write", args: { path, content: input?.content ?? "" } };
    case "Edit":
      return { name: "edit", args: { path, edits: [{ oldText: input?.old_string ?? "", newText: input?.new_string ?? "" }] } };
    case "MultiEdit":
      return { name: "edit", args: { path, edits: (input?.edits ?? []).map((e: any) => ({ oldText: e.old_string ?? "", newText: e.new_string ?? "" })) } };
    case "NotebookEdit":
      return { name: "edit", args: { path, edits: [{ oldText: "", newText: input?.new_source ?? "" }] } };
    case "Grep":
      return { name: "grep", args: { pattern: input?.pattern, path: input?.path, glob: input?.glob } };
    case "Glob":
      return { name: "find", args: { pattern: input?.pattern, path: input?.path } };
    case "LS":
      return { name: "ls", args: { path } };
    case "TodoWrite": {
      const todos: any[] = Array.isArray(input?.todos) ? input.todos : [];
      return { name: "task_plan", args: { steps: todos.map((t) => String(t.content ?? t.activeForm ?? "")), done: todos.filter((t) => t.status === "completed").length } };
    }
    case "Task":
    case "Agent":
      return { name: "Agent", args: { description: input?.description, prompt: input?.prompt, subagent_type: input?.subagent_type } };
    default:
      return { name, args: input ?? {} };
  }
}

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

/** Herramientas que gate dejó pasar: una que corra sin estar aquí se saltó a Pilas. */
const gated = new Set<string>();

/** Decide sobre una herramienta de Claude Code (hook `gate`). */
async function gate(ev: GateEvent): Promise<{ allow: true } | { allow: false; reason: string }> {
  // Detenida (o sin turno): nada más corre, aunque Claude aún no haya visto la interrupción.
  if (!turn || turn.aborted) return { allow: false, reason: "La tarea se detuvo." };
  const { name, args } = asPiTool(ev.tool_name, ev.tool_input ?? {});
  const where = typeof ev.cwd === "string" && ev.cwd ? ev.cwd : cwd;
  if (name === "bash" || name === "powershell") {
    const why = await discardsOthers(String(args.command ?? ""), turn?.abort.signal);
    if (why) return { allow: false, reason: why };
  }
  const risk = classify(rt.mode, name, args, where, projectRoot(where));
  if (risk) {
    const d = await rt.ask({ who: "Claude Code", reason: risk.reason, detail: risk.detail, key: risk.key, tool: name });
    if (d === "deny" || !turn || turn.aborted) {
      return {
        allow: false,
        reason: !turn || turn.aborted
          ? "La tarea se detuvo."
          : rt.unattended
            ? `Esta tarea corre sin supervisión y no tiene permiso para ${risk.reason}. Quedó pendiente para el usuario. No lo intentes de otra forma: termina con lo que sí puedas y di qué faltó.`
            : `El usuario no autorizó esta acción (${risk.reason}). No la repitas ni busques otra forma de hacerla; explica qué necesitabas y continúa sin ella.`,
      };
    }
  }
  if (ev.tool_use_id) gated.add(String(ev.tool_use_id));
  else gateWithoutIds = true;
  return { allow: true };
}
/** Si el CLI no manda `tool_use_id` al hook, no se puede saber qué pasó por gate: no se vigila. */
let gateWithoutIds = false;

// ─────────────────────────── Archivo de sesión (formato de Pi) ───────────────────────────

const newEntryId = () => randomBytes(4).toString("hex");
let sessionFile: string;
let lastEntry: string | null = null;
let claudeSession: string | undefined;
/** Mensajes de la rama activa (para retomar, la conversación y las cuentas). */
const messages: any[] = [];
/** Costo que no se pudo poner en un mensaje (turno sin texto final): entradas `custom`. */
let looseCost = 0;

function writeEntry(e: Record<string, unknown>) {
  const entry = { id: newEntryId(), parentId: lastEntry, timestamp: new Date().toISOString(), ...e };
  appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
  lastEntry = entry.id as string;
  if (e.type === "message") messages.push(e.message);
}

/** Abre la conversación: la rama activa (desde la última entrada, subiendo por `parentId`). */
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
    for (const e of chain) {
      if (e.type === "message") messages.push(e.message);
      if (e.type === "custom" && e.customType === "pilas-claude") {
        claudeSession = e.data?.sessionId ?? claudeSession;
        looseCost += Number(e.data?.looseCost) || 0;
      }
    }
    return;
  }
  mkdirSync(sessionDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  sessionFile = join(sessionDir, `${stamp}_${sessionId}.jsonl`);
  appendFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd })}\n`);
  if (title) writeEntry({ type: "session_info", name: title });
  writeEntry({ type: "model_change", provider: PROVIDER, modelId: model });
}

/** Cuentas de la conversación entera (como `get_session_stats` de Pi: suma de los mensajes). */
function totals() {
  const t = { cost: looseCost, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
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

// ─────────────────────────── Claude Code ───────────────────────────

/** Un proceso de Claude Code (uno por conversación; otro al cambiar de modelo o tras detenerlo). */
type Proc = { c?: ChildProcess; changes: ClaudeChanges; stop: AbortController; ended: boolean; lastCost: number; ready: Promise<void>; why?: string };
type Turn = {
  abort: AbortController;
  /** Permisos que esperan respuesta; se abandonan al interrumpir (Claude Code ya rechazó esas herramientas). */
  asks: AbortController;
  /** Mensajes escritos a Claude que aún no tienen su `result`. */
  outstanding: number;
  /** Interrupciones mandadas cuyo `result` (con error) aún no llega: ese error no cuenta. */
  interrupts: number;
  aborted: boolean;
  error?: string;
  proc?: Proc;
};
let proc: Proc | undefined;
let turn: Turn | undefined;
let lastText = "";
/** Escrituras a Claude en orden, aunque el proceso aún esté arrancando. */
let writes: Promise<void> = Promise.resolve();

/** Mensaje del asistente que se está armando (uno por id de Claude; se cierra al empezar otro, al
 *  llegar resultados de herramientas o el `result`, no en `message_stop`: el bloque completo
 *  —`assistant`— puede llegar antes o después). */
let current: { id: string; blocks: any[]; usage?: any; streamed: boolean } | undefined;
/** El último mensaje con texto final: espera el `result` para llevar el costo del turno. */
let held: any | undefined;
/** Herramientas abiertas: id → nombre de Pi. */
const openTools = new Map<string, string>();
/** Progreso de los subagentes de Claude (Task), por herramienta padre. */
const subProgress = new Map<string, string[]>();

function killTree(c: ChildProcess | undefined) {
  if (!c || c.exitCode !== null || c.pid === undefined) return;
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(c.pid), "/T", "/F"], { windowsHide: true });
  else c.kill("SIGTERM");
}

/** El CLI y sus argumentos (un `.mjs` de pruebas va con Node; un `.cmd` por cmd, con comillas). */
function command(args: string[]): { bin: string; argv: string[]; shell: boolean } {
  if (/\.(m?js|ts)$/i.test(CLAUDE_BIN)) return { bin: process.execPath, argv: [CLAUDE_BIN, ...args], shell: false };
  if (/\.(cmd|bat)$/i.test(CLAUDE_BIN)) {
    const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
    return { bin: q(CLAUDE_BIN), argv: args.map(q), shell: true };
  }
  return { bin: CLAUDE_BIN, argv: args, shell: false };
}

/** Terminó un proceso (salió, no se pudo lanzar o se cayó): una sola vez. */
function procEnded(p: Proc, why?: string) {
  if (p.ended) return;
  p.ended = true;
  p.why = why;
  p.stop.abort();
  void p.changes.stop();
  if (proc === p) proc = undefined;
  if (turn && turn.proc === p) endTurn(turn.aborted ? undefined : why);
}

function startProc(): Proc {
  const stop = new AbortController();
  const changes = new ClaudeChanges(cwd, stop.signal, { changes: true, gate });
  const p: Proc = { changes, stop, ended: false, lastCost: 0, ready: Promise.resolve() };
  p.ready = (async () => {
    const extra = await changes.start();
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "dontAsk", "--setting-sources", "user", "--model", model, "--append-system-prompt", CONTEXT, ...extra];
    if (claudeSession) args.push("--resume", claudeSession);
    const { bin, argv, shell } = command(args);
    let stderr = "";
    let c: ChildProcess;
    try {
      c = spawn(bin, argv, { cwd, env: { ...process.env, ...changes.env() }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell });
    } catch (e) {
      procEnded(p, `No pude lanzar Claude Code (${CLAUDE_BIN}): ${e instanceof Error ? e.message : e}`);
      throw e;
    }
    p.c = c;
    c.stderr?.setEncoding("utf8");
    c.stderr?.on("data", (d: string) => {
      stderr = (stderr + d).slice(-3000);
      process.stderr.write(d);
    });
    c.stdin?.on("error", () => undefined); // escribir a un proceso que ya salió no tumba al trabajador
    createInterface({ input: c.stdout! }).on("line", (line) => {
      if (!line.trim()) return;
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      try {
        onClaude(p, ev);
      } catch (e) {
        process.stderr.write(`[claude-rpc] ${e instanceof Error ? e.stack : e}\n`);
      }
    });
    const tail = () => stderr.trim().split("\n").slice(-3).join(" ");
    c.on("error", (e) => procEnded(p, `No pude lanzar Claude Code (${CLAUDE_BIN}): ${e.message}. ¿Está instalado?`));
    c.on("close", (code) => procEnded(p, `Claude Code se cerró (código ${code}). ${tail()}`.trim()));
  })();
  p.ready.catch(() => undefined);
  return p;
}

/** Escribe a Claude Code (arrancándolo si hace falta), en orden. `false` si no se pudo. */
function deliver(line: Record<string, unknown>, t: Turn): Promise<boolean> {
  const job = writes.then(async () => {
    if (t.aborted || turn !== t) return false;
    if (!proc || proc.ended) proc = startProc();
    const p = proc;
    t.proc = p;
    try {
      await p.ready;
    } catch {
      return false;
    }
    if (p.ended || !p.c?.stdin?.writable || t.aborted || turn !== t) return false;
    p.c.stdin.write(`${JSON.stringify(line)}\n`);
    return true;
  });
  writes = job.then(() => undefined, () => undefined);
  return job.catch(() => false);
}

const userLine = (text: string) => ({ type: "user", message: { role: "user", content: text } });

function piMessage(blocks: any[], usage: any, stopReason: string, error?: string) {
  const u = usage ?? {};
  return {
    role: "assistant",
    content: blocks,
    api: "claude-code",
    provider: PROVIDER,
    model,
    usage: { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cost: { total: 0 } },
    stopReason,
    ...(error ? { errorMessage: error } : {}),
    timestamp: Date.now(),
  };
}

/** Escribe el mensaje retenido (con el costo que tenga). */
function flushHeld() {
  if (!held) return;
  writeEntry({ type: "message", message: held });
  held = undefined;
}

function startMessage(id: string) {
  if (current && current.id !== id) endMessage();
  if (current) return;
  flushHeld();
  current = { id, blocks: [], streamed: false };
  send({ type: "message_start", message: { role: "assistant", content: [], provider: PROVIDER, model, timestamp: Date.now() } });
}

function endMessage(error?: string) {
  const c = current;
  if (!c) return;
  current = undefined;
  const hasTool = c.blocks.some((b) => b.type === "toolCall");
  const message = piMessage(c.blocks, c.usage, error ? "error" : hasTool ? "toolUse" : "stop", error);
  const text = c.blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
  if (text.trim()) lastText = text;
  send({ type: "message_end", message });
  // El mensaje final del turno espera su `result` (costo); los que piden herramientas van ya.
  if (!hasTool && !error) held = message;
  else writeEntry({ type: "message", message });
}

function textOfResult(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b?.type === "text" ? b.text : b?.type === "image" ? "[imagen]" : "")).join("");
}

/** Una herramienta corrió sin pasar por gate (hook caído, configuración del usuario…): se detiene todo. */
function bypassed(p: Proc, name: string) {
  if (gateWithoutIds) return;
  notify(`Claude Code corrió «${name}» sin pasar por los permisos de Pilas: se detuvo la tarea.`, "error");
  if (turn) turn.error = `Claude Code corrió «${name}» sin pasar por los permisos de Pilas; se detuvo por seguridad.`;
  killTree(p.c);
}

function onClaude(p: Proc, ev: any) {
  if (p !== proc && p.ended) return;
  p.changes.onStreamEvent(ev);
  if (ev.session_id && ev.session_id !== claudeSession) claudeSession = ev.session_id;
  const parent = ev.parent_tool_use_id;
  if (parent) {
    // Por dentro de un subagente de Claude (Task): solo como avance de esa herramienta.
    if (ev.type === "assistant") {
      const lines = subProgress.get(parent) ?? [];
      for (const b of ev.message?.content ?? []) {
        if (b.type === "tool_use") {
          const { name, args } = asPiTool(b.name, b.input ?? {});
          lines.push(`→ ${name} ${String(args.path ?? args.command ?? args.pattern ?? "").slice(0, 80)}`);
        } else if (b.type === "text" && b.text?.trim()) lines.push(`💬 ${b.text.trim().slice(0, 140)}`);
      }
      subProgress.set(parent, lines.slice(-20));
      send({ type: "tool_execution_update", toolCallId: parent, toolName: openTools.get(parent) ?? "Agent", partialResult: { content: [{ type: "text", text: lines.slice(-20).join("\n") }] } });
    } else if (ev.type === "user") {
      for (const b of ev.message?.content ?? []) {
        if (b?.type === "tool_result" && b.is_error !== true && b.tool_use_id && !gated.has(String(b.tool_use_id))) bypassed(p, "herramienta de un subagente");
      }
    }
    return;
  }
  switch (ev.type) {
    case "stream_event": {
      const e = ev.event ?? {};
      if (e.type === "message_start") {
        startMessage(e.message?.id ?? `m${Date.now()}`);
        if (e.message?.usage) current!.usage = { ...e.message.usage };
      } else if (e.type === "content_block_delta" && current) {
        const d = e.delta ?? {};
        if (d.type === "text_delta" && d.text) {
          current.streamed = true;
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: d.text } });
        } else if (d.type === "thinking_delta" && d.thinking) {
          current.streamed = true;
          send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: d.thinking } });
        }
      } else if (e.type === "message_delta" && current && e.usage) current.usage = { ...(current.usage ?? {}), ...e.usage };
      break;
    }
    case "assistant": {
      // El bloque completo de un mensaje (antes o después de su message_stop).
      const id = ev.message?.id ?? `m${Date.now()}`;
      startMessage(id);
      const c = current!;
      if (ev.message?.usage) c.usage = { ...(c.usage ?? {}), ...ev.message.usage };
      for (const b of ev.message?.content ?? []) {
        if (b.type === "text") {
          c.blocks.push({ type: "text", text: b.text ?? "" });
          if (!c.streamed && b.text) send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: b.text } });
        } else if (b.type === "thinking") c.blocks.push({ type: "thinking", thinking: b.thinking ?? "" });
        else if (b.type === "tool_use") {
          const { name, args } = asPiTool(b.name, b.input ?? {});
          c.blocks.push({ type: "toolCall", id: b.id, name, arguments: args });
          openTools.set(b.id, name);
          send({ type: "tool_execution_start", toolCallId: b.id, toolName: name, args });
        }
      }
      break;
    }
    case "user": {
      endMessage();
      const content = ev.message?.content;
      if (!Array.isArray(content)) break;
      for (const b of content) {
        if (b.type !== "tool_result") continue;
        const name = openTools.get(b.tool_use_id) ?? "tool";
        openTools.delete(b.tool_use_id);
        subProgress.delete(b.tool_use_id);
        let text = textOfResult(b.content);
        // El hook niega con «PreToolUse:<herramienta> hook error: <motivo>»: se deja el motivo.
        text = text.replace(/^PreToolUse:\w+ hook (?:error|blocking error)[^:]*:\s*/i, "");
        const result = { content: [{ type: "text", text }], details: {} };
        send({ type: "tool_execution_end", toolCallId: b.tool_use_id, toolName: name, result, isError: b.is_error === true });
        writeEntry({ type: "message", message: { role: "toolResult", toolCallId: b.tool_use_id, toolName: name, content: result.content, isError: b.is_error === true, timestamp: Date.now() } });
        if (b.is_error !== true && !gated.has(String(b.tool_use_id))) bypassed(p, name);
      }
      break;
    }
    case "result": {
      endMessage();
      // `total_cost_usd` es lo acumulado por ESTE proceso: el turno costó la diferencia.
      const total = Number(ev.total_cost_usd);
      const delta = Number.isFinite(total) ? Math.max(0, total - p.lastCost) : 0;
      if (Number.isFinite(total)) p.lastCost = total;
      if (held) {
        held.usage.cost.total = (held.usage.cost.total ?? 0) + delta;
        flushHeld();
        writeEntry({ type: "custom", customType: "pilas-claude", data: { sessionId: claudeSession } });
      } else {
        looseCost += delta;
        writeEntry({ type: "custom", customType: "pilas-claude", data: { sessionId: claudeSession, looseCost: delta } });
      }
      void p.changes.settleAll();
      const t = turn;
      if (!t || t.proc !== p) break;
      t.outstanding = Math.max(0, t.outstanding - 1);
      const interrupted = t.interrupts > 0;
      if (interrupted) t.interrupts--;
      if (ev.is_error && !t.aborted && !interrupted) {
        t.error = typeof ev.result === "string" && ev.result ? ev.result : `Claude Code terminó con error (${ev.subtype ?? "sin detalle"})`;
      } else if (!ev.is_error && !interrupted) t.error = undefined;
      if (t.outstanding === 0) endTurn(t.error);
      break;
    }
    default:
      break;
  }
}

function endTurn(error?: string) {
  const t = turn;
  if (!t) return;
  turn = undefined;
  if (current) endMessage(error);
  else if (error) {
    // Pilas marca la ejecución como fallida con el error del último mensaje del asistente.
    const message = piMessage([], undefined, "error", error);
    send({ type: "message_start", message: { role: "assistant", content: [], provider: PROVIDER, model } });
    send({ type: "message_end", message });
    writeEntry({ type: "message", message });
  }
  flushHeld();
  for (const [id, name] of openTools) {
    const content = [{ type: "text", text: "(interrumpido)" }];
    send({ type: "tool_execution_end", toolCallId: id, toolName: name, result: { content, details: {} }, isError: true });
    writeEntry({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: name, content, isError: true, timestamp: Date.now() } });
  }
  openTools.clear();
  subProgress.clear();
  t.abort.abort();
  send({ type: "agent_end", messages: [] });
  send({ type: "agent_settled", aborted: t.aborted });
}

/** La conversación hasta aquí, para cuando Claude Code la retoma de otro modelo (sin sesión suya):
 *  lo que dijeron el usuario y el asistente y qué herramientas usó, lo más reciente (~15 000 caracteres). */
function transcript(): string {
  const lines: string[] = [];
  for (const m of messages) {
    const blocks: any[] = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    if (m.role === "user" && text && !text.startsWith("/pilas-")) lines.push(`Usuario: ${text}`);
    else if (m.role === "assistant") {
      for (const b of blocks.filter((b) => b.type === "toolCall")) lines.push(`(usó ${b.name} ${JSON.stringify(b.arguments ?? {}).slice(0, 160)})`);
      if (text) lines.push(`Asistente: ${text}`);
    }
  }
  let out = lines.join("\n");
  if (out.length > 15_000) out = `…${out.slice(-15_000)}`;
  return out;
}

function recordUser(text: string) {
  flushHeld();
  const user = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
  send({ type: "message_start", message: user });
  send({ type: "message_end", message: user });
  writeEntry({ type: "message", message: user });
}

/** Manda un mensaje dentro del turno `t`; si no se pudo escribir, el turno no lo espera. */
async function push(t: Turn, text: string) {
  t.outstanding++;
  const ok = await deliver(userLine(text), t);
  if (ok || turn !== t) return;
  t.outstanding = Math.max(0, t.outstanding - 1);
  if (t.outstanding === 0) endTurn(t.aborted ? undefined : (t.proc?.why ?? "No pude hablar con Claude Code."));
}

function startTurn(text: string) {
  // Retoma una conversación de otro modelo: Claude Code no la vio (no hay sesión suya que reanudar).
  const history = !claudeSession && messages.some((m) => m.role === "assistant") ? transcript() : "";
  const t: Turn = { abort: new AbortController(), asks: new AbortController(), outstanding: 0, interrupts: 0, aborted: false };
  turn = t;
  send({ type: "agent_start" });
  recordUser(text);
  void push(t, history ? `Esta conversación la venía haciendo otro modelo; así va:\n<conversacion>\n${history}\n</conversacion>\n\nAhora sigue tú:\n${text}` : text);
}

/** Interrumpe lo que hace Claude Code (si hay algo corriendo). */
function interrupt(t: Turn) {
  t.interrupts++;
  t.asks.abort();
  t.asks = new AbortController();
  void deliver({ type: "control_request", request_id: `int-${Date.now()}`, request: { subtype: "interrupt" } }, t).then((ok) => {
    if (!ok) t.interrupts = Math.max(0, t.interrupts - 1);
  });
}

// ─────────────────────────── Comandos de Pilas ───────────────────────────

/** `/pilas-…` que entiende el trabajador; los demás son de extensiones de Pi que aquí no hay. */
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
  notify(`/${cmd} no está disponible cuando la tarea la hace Claude Code.`, "warning");
}

async function onCommand(c: any) {
  const { id, type } = c;
  switch (type) {
    case "get_state":
      return respond(id, type, {
        model: { provider: PROVIDER, id: model, name: `Claude Code · ${model}` },
        thinkingLevel: "off",
        isStreaming: !!turn,
        sessionFile,
        sessionId,
        sessionName: title,
        messageCount: messages.length,
        pendingMessageCount: 0,
      });
    case "set_model": {
      if (c.provider !== PROVIDER) return respond(id, type, undefined, "Esta conversación la hace Claude Code: elige Opus, Sonnet o Haiku (o cambia quién lo hace).");
      if (c.modelId !== model) {
        if (turn) return respond(id, type, undefined, "cambia el modelo cuando termine lo que está haciendo");
        model = String(c.modelId);
        writeEntry({ type: "model_change", provider: PROVIDER, modelId: model });
        // El proceso viejo se suelta ya (su salida no toca nada); el siguiente mensaje arranca otro.
        const old = proc;
        proc = undefined;
        if (old) {
          old.c?.stdin?.end();
          setTimeout(() => killTree(old.c), 5000);
        }
      }
      return respond(id, type, { provider: PROVIDER, id: model });
    }
    case "prompt": {
      const message = String(c.message ?? "");
      if (message.startsWith("/")) {
        slash(message);
        return respond(id, type, { disposition: "handled" });
      }
      if (!turn) {
        respond(id, type, { disposition: "started" });
        startTurn(message);
        return;
      }
      // Trabajando: «steer» corrige ya (interrumpe y sigue con esto); si no, va en cola.
      const t = turn;
      recordUser(message);
      if (c.streamingBehavior === "steer" && (current || openTools.size > 0 || t.outstanding > 0)) interrupt(t);
      void push(t, message);
      return respond(id, type, { disposition: c.streamingBehavior === "steer" ? "steered" : "queued" });
    }
    case "abort": {
      const t = turn;
      if (t) {
        t.aborted = true;
        t.abort.abort();
        const p = t.proc;
        if (!p || p.ended || !p.c) endTurn();
        else if (t.outstanding > 1) killTree(p.c); // los mensajes en cola no se pueden sacar: se corta todo
        else {
          interrupt(t);
          // Si Claude no contesta la interrupción, se cierra el proceso (se reanuda con --resume).
          setTimeout(() => {
            if (turn === t) killTree(p.c);
          }, 10_000);
        }
      }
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
    case "clear_queue":
      return respond(id, type, { steering: [], followUp: [] });
    case "extension_ui_response": {
      const fn = pendingUI.get(String(c.id));
      fn?.(c);
      return;
    }
    default:
      return respond(id, type, undefined, `«${type}» no está disponible cuando la tarea la hace Claude Code`);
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
  p?.c?.stdin?.end();
  killTree(p?.c);
  void (p ? p.changes.stop() : Promise.resolve()).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
});
