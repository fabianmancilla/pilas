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
 * - Permisos: Claude Code corre con `--permission-mode dontAsk` y un hook PreToolUse en TODAS las
 *   herramientas (engine/lib/claude-changes.ts › gate) que decide con la política de Pilas
 *   (engine/lib/policy.ts) y te pregunta con la misma tarjeta 🔐; si Pilas no responde, se niega.
 * - Cola de cambios: sus Edit/Write toman el turno del archivo y van al diario (como `claude_code`).
 *
 * Argumentos (los de Pi que no usa se ignoran): --agent-dir, --session-dir, --session <archivo> |
 * --session-id <id> [--name <título>], --claude-model <opus|sonnet|haiku>.
 * Pruebas: PILAS_CLAUDE_BIN = un `.mjs` que hace de Claude Code (src-tauri/tests/fixtures).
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
const newId = arg("--session-id") ?? `cc-${Date.now()}`;
const title = arg("--name");
let model = arg("--claude-model") ?? "sonnet";
const CLAUDE_BIN = process.env.PILAS_CLAUDE_BIN || "claude";
const PROVIDER = "claude-code";
/** Lo único que Claude Code necesita saber de Pilas (va al final de su prompt). */
const CONTEXT =
  "Trabajas dentro de Pilas, el asistente del usuario. Pilas decide los permisos de cada herramienta: si te niega una, " +
  "el usuario no la autorizó; no la intentes de otra forma ni hables de hooks: di qué necesitabas y sigue con lo que puedas. " +
  "Responde en el idioma del usuario.";
const cwd = process.cwd();

// ─────────────────────────── Salida RPC ───────────────────────────

const send = (o: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(o)}\n`);
const respond = (id: unknown, command: string, data?: unknown, error?: string) =>
  send(error ? { type: "response", id, command, success: false, error } : { type: "response", id, command, success: true, ...(data === undefined ? {} : { data }) });

let uiSeq = 0;
const pendingUI = new Map<string, (v: any) => void>();
/** Un diálogo hacia Pilas (`extension_ui_request`), como los de las extensiones de Pi. */
function dialog(method: string, fields: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<any> {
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
    if (timeoutMs) setTimeout(() => finish(undefined), timeoutMs);
    signal?.addEventListener("abort", () => finish(undefined), { once: true });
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
  const r = await dialog("select", { title: `🔐 ${req.who} quiere ${req.reason}:\n${req.detail}`, options: OPTIONS }, 5 * 60_000, turn?.abort.signal);
  const choice = r?.value;
  if (choice === OPTIONS[0]) return "once";
  if (choice === OPTIONS[1]) return "session";
  if (r === undefined) notify(`Permiso sin respuesta en 5 min: se rechazó (${req.reason}).`, "warning");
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

/** Decide sobre una herramienta de Claude Code (hook `gate`). */
async function gate(ev: GateEvent): Promise<{ allow: true } | { allow: false; reason: string }> {
  const { name, args } = asPiTool(ev.tool_name, ev.tool_input ?? {});
  const where = typeof ev.cwd === "string" && ev.cwd ? ev.cwd : cwd;
  if (name === "bash" || name === "powershell") {
    const why = await discardsOthers(String(args.command ?? ""), turn?.abort.signal);
    if (why) return { allow: false, reason: why };
  }
  const risk = classify(rt.mode, name, args, where, projectRoot(where));
  if (!risk) return { allow: true };
  const d = await rt.ask({ who: "Claude Code", reason: risk.reason, detail: risk.detail, key: risk.key, tool: name });
  if (d !== "deny") return { allow: true };
  return {
    allow: false,
    reason: rt.unattended
      ? `Esta tarea corre sin supervisión y no tiene permiso para ${risk.reason}. Quedó pendiente para el usuario. No lo intentes de otra forma: termina con lo que sí puedas y di qué faltó.`
      : `El usuario no autorizó esta acción (${risk.reason}). No la repitas ni busques otra forma de hacerla; explica qué necesitabas y continúa sin ella.`,
  };
}

// ─────────────────────────── Archivo de sesión (formato de Pi) ───────────────────────────

const newEntryId = () => randomBytes(4).toString("hex");
let sessionFile: string;
let lastEntry: string | null = null;
let claudeSession: string | undefined;
/** Lo acumulado por procesos anteriores de esta conversación (Claude cuenta desde 0 en cada uno). */
const base = { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const live = { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const messages: any[] = [];

function writeEntry(e: Record<string, unknown>) {
  const entry = { id: newEntryId(), parentId: lastEntry, timestamp: new Date().toISOString(), ...e };
  appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
  lastEntry = entry.id as string;
  if (e.type === "message") messages.push(e.message);
}

function openSession() {
  if (resumeFile && existsSync(resumeFile)) {
    sessionFile = resumeFile;
    for (const line of readFileSync(resumeFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e.id && e.type !== "session") lastEntry = e.id;
        if (e.type === "message") messages.push(e.message);
        if (e.type === "custom" && e.customType === "pilas-claude") {
          claudeSession = e.data?.sessionId ?? claudeSession;
          Object.assign(base, e.data?.totals ?? {});
        }
      } catch {
        /* renglón dañado */
      }
    }
    return;
  }
  mkdirSync(sessionDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  sessionFile = join(sessionDir, `${stamp}_${newId}.jsonl`);
  appendFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: newId, timestamp: new Date().toISOString(), cwd })}\n`);
  if (title) writeEntry({ type: "session_info", name: title });
  writeEntry({ type: "model_change", provider: PROVIDER, modelId: model });
}

const totals = () => ({
  cost: base.cost + live.cost,
  input: base.input + live.input,
  output: base.output + live.output,
  cacheRead: base.cacheRead + live.cacheRead,
  cacheWrite: base.cacheWrite + live.cacheWrite,
});

// ─────────────────────────── Claude Code ───────────────────────────

type Turn = {
  abort: AbortController;
  /** Mensajes del usuario escritos a Claude que aún no tienen su `result`. */
  outstanding: number;
  aborted: boolean;
  /** Corrección: el `result` del turno interrumpido no cierra la conversación. */
  steering: boolean;
  error?: string;
};
let child: ChildProcess | undefined;
let changes: ClaudeChanges | undefined;
let turn: Turn | undefined;
let lastText = "";

/** Mensaje del asistente que se está armando (uno por `message_start` de Claude). */
let current: { id: string; blocks: any[]; text: string; thinking: string; usage?: any } | undefined;
/** Herramientas abiertas: id → nombre de Pi. */
const openTools = new Map<string, string>();
/** Progreso de los subagentes de Claude (Task), por herramienta padre. */
const subProgress = new Map<string, string[]>();

async function ensureChild() {
  if (child && child.exitCode === null) return;
  changes = new ClaudeChanges(cwd, undefined, { changes: true, gate });
  const extra = await changes.start();
  const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "dontAsk", "--model", model, "--append-system-prompt", CONTEXT, ...extra];
  if (claudeSession) args.push("--resume", claudeSession);
  const [bin, pre] = /\.(m?js|ts)$/i.test(CLAUDE_BIN) ? [process.execPath, [CLAUDE_BIN]] : [CLAUDE_BIN, [] as string[]];
  const c = spawn(bin, [...pre, ...args], { cwd, env: { ...process.env, ...changes.env() }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  child = c;
  let stderr = "";
  c.stderr?.setEncoding("utf8");
  c.stderr?.on("data", (d: string) => {
    stderr = (stderr + d).slice(-3000);
    process.stderr.write(d);
  });
  createInterface({ input: c.stdout! }).on("line", (line) => {
    if (!line.trim()) return;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    try {
      onClaude(ev);
    } catch (e) {
      process.stderr.write(`[claude-rpc] ${e instanceof Error ? e.stack : e}\n`);
    }
  });
  c.on("error", (e) => {
    stderr += `\n${e.message}`;
  });
  c.on("exit", (code) => {
    if (child === c) child = undefined;
    void changes?.stop();
    if (turn) {
      const why = turn.aborted ? undefined : `Claude Code se cerró (código ${code}). ${stderr.trim().split("\n").slice(-3).join(" ")}`.trim();
      endTurn(why);
    }
  });
}

function writeUser(text: string) {
  child?.stdin?.write(`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
}

function piMessage(c: NonNullable<typeof current>, stopReason: string, error?: string) {
  const u = c.usage ?? {};
  return {
    role: "assistant",
    content: c.blocks,
    api: "claude-code",
    provider: PROVIDER,
    model,
    usage: { input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cost: { total: 0 } },
    stopReason,
    ...(error ? { errorMessage: error } : {}),
    timestamp: Date.now(),
  };
}

function startMessage(id: string) {
  if (current && current.id !== id) endMessage();
  if (current) return;
  current = { id, blocks: [], text: "", thinking: "" };
  send({ type: "message_start", message: { role: "assistant", content: [], provider: PROVIDER, model, timestamp: Date.now() } });
}

function endMessage(error?: string) {
  const c = current;
  if (!c) return;
  current = undefined;
  const hasTool = c.blocks.some((b) => b.type === "toolCall");
  const message = piMessage(c, error ? "error" : hasTool ? "toolUse" : "stop", error);
  const text = c.blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
  if (text.trim()) lastText = text;
  send({ type: "message_end", message });
  writeEntry({ type: "message", message });
}

function textOfResult(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b?.type === "text" ? b.text : b?.type === "image" ? "[imagen]" : "")).join("");
}

function onClaude(ev: any) {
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
    }
    return;
  }
  switch (ev.type) {
    case "stream_event": {
      const e = ev.event ?? {};
      if (e.type === "message_start") startMessage(e.message?.id ?? `m${Date.now()}`);
      else if (e.type === "content_block_delta" && current) {
        const d = e.delta ?? {};
        if (d.type === "text_delta" && d.text) {
          current.text += d.text;
          send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: d.text } });
        } else if (d.type === "thinking_delta" && d.thinking) {
          current.thinking += d.thinking;
          send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: d.thinking } });
        }
      } else if (e.type === "message_delta" && current && e.usage) current.usage = { ...(current.usage ?? {}), ...e.usage };
      else if (e.type === "message_stop") endMessage();
      break;
    }
    case "assistant": {
      // Un bloque ya completo (llega antes de su message_stop). Sin mensajes parciales, abre y cierra.
      const id = ev.message?.id ?? `m${Date.now()}`;
      const opened = !current || current.id !== id;
      startMessage(id);
      if (ev.message?.usage) current!.usage = ev.message.usage;
      for (const b of ev.message?.content ?? []) {
        if (b.type === "text") {
          current!.blocks.push({ type: "text", text: b.text ?? "" });
          if (opened && b.text) send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: b.text } });
        } else if (b.type === "thinking") current!.blocks.push({ type: "thinking", thinking: b.thinking ?? "" });
        else if (b.type === "tool_use") {
          const { name, args } = asPiTool(b.name, b.input ?? {});
          current!.blocks.push({ type: "toolCall", id: b.id, name, arguments: args });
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
      }
      break;
    }
    case "result": {
      endMessage();
      if (typeof ev.total_cost_usd === "number") live.cost = ev.total_cost_usd;
      const u = ev.usage ?? {};
      live.input += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      live.output += u.output_tokens ?? 0;
      live.cacheRead += u.cache_read_input_tokens ?? 0;
      live.cacheWrite += u.cache_creation_input_tokens ?? 0;
      writeEntry({ type: "custom", customType: "pilas-claude", data: { sessionId: claudeSession, totals: totals() } });
      void changes?.settleAll();
      if (!turn) break;
      turn.outstanding = Math.max(0, turn.outstanding - 1);
      if (ev.is_error && !turn.aborted && !turn.steering) {
        turn.error = typeof ev.result === "string" && ev.result ? ev.result : `Claude Code terminó con error (${ev.subtype ?? "sin detalle"})`;
      }
      if (turn.steering) {
        turn.steering = false; // el turno interrumpido por la corrección: sigue con ella
        break;
      }
      if (turn.outstanding === 0) endTurn(turn.error);
      break;
    }
    default:
      break;
  }
}

function endTurn(error?: string) {
  const t = turn;
  if (!t) return;
  if (current) endMessage(error);
  else if (error) {
    // Pilas marca la ejecución como fallida con el error del último mensaje del asistente.
    const message = piMessage({ id: "err", blocks: [], text: "", thinking: "" }, "error", error);
    send({ type: "message_start", message: { role: "assistant", content: [], provider: PROVIDER, model } });
    send({ type: "message_end", message });
    writeEntry({ type: "message", message });
  }
  for (const [id, name] of openTools) {
    send({ type: "tool_execution_end", toolCallId: id, toolName: name, result: { content: [{ type: "text", text: "(interrumpido)" }], details: {} }, isError: true });
  }
  openTools.clear();
  turn = undefined;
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

async function startTurn(text: string) {
  // Retoma una conversación de otro modelo: Claude Code no la vio (no hay sesión suya que reanudar).
  const history = !claudeSession && messages.some((m) => m.role === "assistant") ? transcript() : "";
  turn = { abort: new AbortController(), outstanding: 0, aborted: false, steering: false };
  send({ type: "agent_start" });
  const user = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
  send({ type: "message_start", message: user });
  send({ type: "message_end", message: user });
  writeEntry({ type: "message", message: user });
  try {
    await ensureChild();
  } catch (e) {
    endTurn(`No pude lanzar Claude Code (${CLAUDE_BIN}): ${e instanceof Error ? e.message : e}`);
    return;
  }
  turn.outstanding++;
  writeUser(history ? `Esta conversación la venía haciendo otro modelo; así va:\n<conversacion>\n${history}\n</conversacion>\n\nAhora sigue tú:\n${text}` : text);
}

function interrupt() {
  child?.stdin?.write(`${JSON.stringify({ type: "control_request", request_id: `int-${Date.now()}`, request: { subtype: "interrupt" } })}\n`);
}

// ─────────────────────────── Comandos de Pilas ───────────────────────────

/** `/pilas-…` que entiende el trabajador; los demás son de extensiones de Pi que aquí no hay. */
function slash(message: string): boolean {
  const [cmd, ...rest] = message.trim().slice(1).split(/\s+/);
  if (cmd === "pilas-permissions") {
    const [mode, flag] = rest as [Mode, string | undefined];
    if (MODES.includes(mode)) rt.setMode(mode, flag !== "--sesion");
    else notify(`Modo desconocido «${mode}». Usa: ${MODES.join(", ")}.`, "warning");
    publish();
    return true;
  }
  if (cmd === "pilas-permissions-reset") {
    rt.sessionAllows.clear();
    rt.changed();
    return true;
  }
  notify(`/${cmd} no está disponible cuando la tarea la hace Claude Code.`, "warning");
  return true;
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
        sessionId: newId,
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
        child?.stdin?.end(); // el siguiente mensaje lo arranca con el modelo nuevo (y --resume)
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
        await startTurn(message);
        return;
      }
      // Trabajando: «steer» corrige ya (interrumpe y sigue con esto); si no, va en cola.
      const user = { role: "user", content: [{ type: "text", text: message }], timestamp: Date.now() };
      send({ type: "message_start", message: user });
      send({ type: "message_end", message: user });
      writeEntry({ type: "message", message: user });
      if (c.streamingBehavior === "steer") {
        turn.steering = true;
        interrupt();
      }
      turn.outstanding++;
      writeUser(message);
      return respond(id, type, { disposition: c.streamingBehavior === "steer" ? "steered" : "queued" });
    }
    case "abort":
      if (turn) {
        turn.aborted = true;
        turn.abort.abort();
        interrupt();
        // Si Claude no contesta la interrupción, se cierra el proceso (se reanuda con --resume).
        const t = turn;
        setTimeout(() => {
          if (turn === t) child?.kill();
        }, 10_000);
      }
      return respond(id, type);
    case "get_session_stats": {
      const t = totals();
      return respond(id, type, {
        sessionFile,
        sessionId: newId,
        userMessages: messages.filter((m) => m.role === "user").length,
        assistantMessages: messages.filter((m) => m.role === "assistant").length,
        toolCalls: messages.filter((m) => m.role === "toolResult").length,
        totalMessages: messages.length,
        tokens: { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, total: t.input + t.output + t.cacheRead },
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
  child?.stdin?.end();
  if (child && child.exitCode === null) {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    else child.kill();
  }
  void changes?.stop().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
});
