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
 * - Permisos: Claude Code corre con `--permission-mode dontAsk`, sin la configuración personal del usuario
 *   ni la del repositorio (`--setting-sources ""`; solo el `CLAUDE.md` del proyecto: engine/lib/claude-config.ts)
 *   y un hook PreToolUse en TODAS
 *   las herramientas (engine/lib/claude-changes.ts › gate) que decide con la política de Pilas
 *   (engine/lib/policy.ts) y te pregunta con la misma tarjeta 🔐; si Pilas no responde, se niega. Si
 *   aun así una herramienta corre sin pasar por gate, se detiene todo y se avisa.
 * - Cola de cambios: sus Edit/Write toman el turno del archivo y van al diario (como `claude_code`).
 * - Lo que escribes mientras trabaja se le manda en el momento (lo lee al acabar el paso en que va) y espera en la fila, con el
 *   mismo contrato que Pi (`queue_update`, `clear_queue`): entra a la conversación cuando Claude Code lo repite al leerlo
 *   (`--replay-user-messages`) y, mientras no, se le puede quitar (`cancel_async_message`). Un `result` puede contestar varios
 *   mensajes: el turno cierra con los que dice (`user_message_uuids`), no contando.
 * - Trabajo de fondo: Claude Code sigue después de su `result` (comandos y subagentes en segundo plano,
 *   turnos que abre solo al terminar algo). Lo de fondo se publica como los subagentes de Pi (widget
 *   `pilas:subagents`, con sus pasos en `<sesión>.tareas/`); cada turno que abre solo es un turno más
 *   (`agent_start` … `agent_settled`); sus herramientas pasan por la misma política. Solo si la
 *   detuviste se niega todo (y se detiene lo de fondo con `stop_task`) hasta que le vuelvas a escribir.
 * - «Subagente de Pilas»: además de sus subagentes propios, Claude Code tiene la herramienta MCP
 *   `mcp__pilas__subagente` para lanzar uno que corre con otro modelo de Pilas (GLM, uno local…). Lo corre
 *   un Pi aparte (engine/lib/pi-subagent.ts) con los permisos y turnos de Pilas y su tarjeta en el mismo
 *   widget; para la ventana y la política es un `Agent`.
 * - Skills: los mismos que Pi, como un plugin de la sesión (engine/lib/skills-turn.ts), y `skill_manage` por el
 *   servidor MCP. Que cargue uno se anota y se cuenta igual que con Pi. Nada de `~/.claude`.
 * - Memoria: la misma que Pi (engine/lib/memory-turn.ts decide qué entra). «Siempre presente» y el cuaderno
 *   del proyecto van al final de su prompt; las notas que vienen al caso, junto a tu mensaje (cada una una
 *   vez: Claude conserva lo que recibe), y `memory_search`/`memory_save`/`memory_forget` por el servidor MCP
 *   de Pilas. En la conversación guardada queda tu mensaje tal cual, y aparte qué notas se usaron.
 *
 * Argumentos (los de Pi que no usa se ignoran): --agent-dir, --session-dir, --session <archivo> |
 * --session-id <id> [--name <título>], --claude-model <opus|sonnet|haiku|fable>.
 * El CLI: PILAS_CLAUDE_BIN (Rust pone la ruta que encontró; en pruebas, un `.mjs` falso) o `claude`.
 */
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { ActivityReader, outputPathOf } from "../lib/activity.ts";
import { ClaudeChanges, type GateEvent } from "../lib/claude-changes.ts";
import { ConnectorNews, enabledNames } from "../lib/conectores.ts";
import { correction, cutByYou, INTERRUPTED, stopped, toolError, type Friction } from "../lib/friction.ts";
import { askOptions, askTitle, decisionOf, guardRuntime, type Decision } from "../lib/guard-runtime.ts";
import { isOperate, OPERATE_SPECS, OPERATE_TOOLS, operateEnabled, runOperate } from "../lib/operar.ts";
import { classify, discardTargets, MODES, PILAS_SUBAGENT_TOOL, type Mode } from "../lib/policy.ts";
import { PiSubagents, SUBAGENT_LABEL, subagentModels, subagentPiArgs } from "../lib/pi-subagent.ts";
import { killTree, spawnTree } from "../lib/process-tree.ts";
import { projectRoot } from "../lib/project.ts";
import { memoryRuntime } from "../lib/memory-runtime.ts";
import { externalInSession, externalSources, memoryCommand, memoryOff, noteExternal, persistExternal, restoreMemoryMode } from "../lib/memory-taint.ts";
import { type Core, Delivered, lastAnswer, MEMORY_SPECS, MEMORY_TOOLS, MEMORY_WIDGET, memorySnapshot, type MemoryTool, NO_NOTEBOOK, notebookOf, readCore, type Recall, recallBlock, recallMark, recallOf, recallTurn, runMemoryTool, SAVE_GUIDELINE } from "../lib/memory-turn.ts";
import { claudeIsolation } from "../lib/claude-config.ts";
import { blocksEnabled } from "../extensions/blocks.ts";
import { pilasRules } from "../extensions/rules.ts";
import { ownBlock } from "../lib/propio.ts";
import { promptText } from "../lib/blocks-spec.ts";
import { received, toRead, unreadIn } from "../lib/relay.ts";
import { queryPilas, setTurnUI } from "../lib/turns.ts";
import { fileKey, resolveLikePi } from "../guard/files.ts";
import { readScripts } from "../guard/scripts.ts";
import { SkillStore } from "../lib/skills-store.ts";
import { claudePlugin, claudePluginDir, guardSkillFile, pilasSkill, runSkillTool, SKILL_GUIDELINE, SKILL_SPEC, SKILL_TOOL, skillUsed } from "../lib/skills-turn.ts";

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
/** Razonamiento (`--effort` de Claude Code; docs/UX-RAZONAMIENTO.md). Sin él, decide Claude Code. Lo pone
 *  Pilas con `set_thinking_level` antes del primer mensaje (pool.rs) y al cambiarlo. */
let effort: string | undefined = effortOf(arg("--effort"));

/** Un nivel de razonamiento para un CLI: `auto`, `off` o vacío = que decida el CLI. */
function effortOf(level: unknown): string | undefined {
  const l = String(level ?? "").trim();
  return /^[a-z]{2,12}$/.test(l) && l !== "auto" && l !== "off" ? l : undefined;
}
const CLAUDE_BIN = process.env.PILAS_CLAUDE_BIN || "claude";
const PROVIDER = "claude-code";
const cwd = process.cwd();
/** Lo que Claude Code necesita saber de Pilas (va al final de su prompt): permisos, idioma y, en
 *  conversaciones de Pilas, los mismos bloques y reglas que ve Pi (blocks.ts y rules.ts: una sola fuente). */
const CONTEXT = [
  "Trabajas dentro de Pilas, el asistente del usuario. Pilas decide los permisos de cada herramienta: si te niega una, " +
    "el usuario no la autorizó; no la intentes de otra forma ni hables de hooks: di qué necesitabas y sigue con lo que puedas. " +
    "Responde en el idioma del usuario.",
  ...(blocksEnabled()
    ? [
        promptText(),
        "To offer the user choices, write a :::opciones block (Pilas shows it as buttons); do not use the AskUserQuestion tool.",
      ]
    : []),
  ...pilasRules().map((r) => `- ${r}`),
  // Claude Code difiere las herramientas MCP (ToolSearch): sin esta línea no sabría que existe.
  ...(subagentPiArgs()
    ? [
        `Pilas gives you the tool mcp__pilas__subagente (load it with ToolSearch): a subagent that runs on another model available in Pilas${subagentModels().length ? ` (${subagentModels().map((m) => m.id).join(", ")})` : ""}. Use it when the user asks for one of those models, or for self-contained work a cheaper model can do.`,
      ]
    : []),
].join("\n\n");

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
rt.asker = async (req, gone): Promise<Decision> => {
  // Al corregir, Claude Code rechaza las herramientas que esperaban permiso: su tarjeta se abandona.
  const signal = turn ? AbortSignal.any([turn.abort.signal, turn.asks.signal, gone]) : gone;
  const r = await dialog("select", { title: askTitle(req), options: askOptions(req) }, undefined, signal);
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
    setWidget("pilas:permissions", [JSON.stringify(rt.snapshot())]);
  }, 100);
};
rt.onChange(publish);

// ─────────────────────────── Skills (engine/lib/skills-turn.ts) ───────────────────────────

const skillsHome = getAgentDir();
const skills = new SkillStore(join(skillsHome, "skills"));
let leftTold = "";

/** Los skills de Pilas para el proceso que arranca: un plugin de esta sesión. Si algo falla, sigue sin ellos. */
function skillArgs(): string[] {
  try {
    const plugin = claudePlugin(skillsHome, skills, projectRoot(cwd));
    if (!plugin) return [];
    const left = plugin.left.join(", ");
    if (left && left !== leftTold) notify(`Claude Code trabaja sin estos skills, porque su encabezado trae opciones que Pilas no acepta: ${left}.`, "warning");
    leftTold = left;
    expectedSkills = plugin.names;
    return ["--plugin-dir", plugin.dir];
  } catch (e) {
    notify(`Skills: no pude dárselos a Claude Code (${e instanceof Error ? e.message : e}). Sigo sin ellos.`, "warning");
    return [];
  }
}
/** Cuándo crear o mejorar uno, con los nombres que ve Claude (sin memoria no se le manda a guardar notas). */
const skillGuideline = () =>
  (mem && !memoryOff() ? SKILL_GUIDELINE : SKILL_GUIDELINE.replace(" (use memory_save)", "")).replace("skill_manage", `${PILAS_MCP}skill_manage`).replace("memory_save", `${PILAS_MCP}memory_save`);
/** Los que debe decir que cargó al arrancar: si una versión nueva del CLI deja de aceptarlos, se nota. */
let expectedSkills: string[] = [];
function checkSkills(loaded: unknown) {
  if (!Array.isArray(loaded) || !expectedSkills.length) return;
  const have = new Set(loaded.map(pilasSkill));
  const missing = expectedSkills.filter((n) => !have.has(n));
  expectedSkills = [];
  if (missing.length) notify(`Claude Code no cargó ${missing.length === 1 ? "un skill" : `${missing.length} skills`} de Pilas: ${missing.join(", ")}.`, "warning");
}

/** Así ve Claude Code las herramientas del servidor MCP de Pilas. */
const PILAS_MCP = "mcp__pilas__";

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
    case `${PILAS_MCP}memory_search`:
    case `${PILAS_MCP}memory_save`:
    case `${PILAS_MCP}memory_forget`:
      return { name: name.slice(PILAS_MCP.length), args: input ?? {} };
    case `${PILAS_MCP}routine_manage`:
    case `${PILAS_MCP}task_manage`:
    case `${PILAS_MCP}project_manage`:
    case `${PILAS_MCP}telegram_send`:
      return { name: name.slice(PILAS_MCP.length), args: input ?? {} };
    case `${PILAS_MCP}${SKILL_TOOL}`:
      return { name: SKILL_TOOL, args: { ...input, name: pilasSkill(input?.name) ?? input?.name } };
    case "Skill": {
      // Un skill de Pilas es abrir su SKILL.md, como lo hace Pi; los de fábrica de Claude Code no tienen archivo.
      const own = pilasSkill(input?.skill);
      return own ? { name: "read", args: { path: join(claudePluginDir(skillsHome, projectRoot(cwd)), "skills", own, "SKILL.md") } } : { name: "skill", args: { name: input?.skill } };
    }
    case PILAS_SUBAGENT_TOOL:
      // «Subagente de Pilas»: para la ventana (tarjeta de subagente) y la política, un `Agent` más.
      return { name: "Agent", args: { description: input?.description, prompt: input?.task, subagent_type: SUBAGENT_LABEL, model: input?.model } };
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

/** La detuviste (Stop) y aún no le escribes otra cosa: nada más corre, ni lo que Claude haga por su
 *  cuenta (subagentes y comandos de fondo, turnos que abre solo). */
let stoppedByUser = false;
/** Detenida: el turno en curso se abortó o, sin turno, la detuviste y no le has vuelto a escribir. */
const halted = () => (turn ? turn.aborted : stoppedByUser);

/** Decide sobre una herramienta de Claude Code (hook `gate`). Fuera de un turno (un subagente o un
 *  comando de fondo que sigue tras el `result`) decide igual que dentro: la política y, si hace falta,
 *  te pregunta. Solo se niega todo si la detuviste. */
async function gate(ev: GateEvent, gone?: AbortSignal, hints?: { readOnly?: boolean }): Promise<{ allow: true } | { allow: false; reason: string }> {
  // Detenida: nada más corre, aunque Claude aún no haya visto la interrupción.
  if (halted()) return { allow: false, reason: "La tarea se detuvo." };
  const { name, args } = asPiTool(ev.tool_name, ev.tool_input ?? {});
  const where = typeof ev.cwd === "string" && ev.cwd ? ev.cwd : cwd;
  // Lo de Pilas no se cambia desde otra parte, en ningún modo. `from`: la carpeta de la conversación, no a la que haya entrado con `cd`.
  const own = ownBlock(name, args, where, { from: cwd, scripts: () => readScripts(String(args.command ?? ""), name, where) });
  if (own) return { allow: false, reason: own };
  if (name === "bash" || name === "powershell") {
    const why = await discardsOthers(String(args.command ?? ""), turn?.abort.signal);
    if (why) return { allow: false, reason: why };
  }
  // Su SKILL.md se cambia con skill_manage; sus demás archivos, con respaldo antes.
  if (name === "edit" || name === "write") {
    const why = guardSkillFile(skills, projectRoot(where), resolve(where, String(args.path ?? "")), `${PILAS_MCP}${SKILL_TOOL}`);
    if (why) return { allow: false, reason: why };
  }
  // Los scripts de un skill no esconden lo que hacen: su contenido pasa por las mismas reglas que un comando.
  const scripts = name === "bash" || name === "powershell" ? readScripts(String(args.command ?? ""), name, where).filter((s) => /[\\/]skills[\\/]/.test(s.path)) : [];
  const risk = classify(rt.mode, name, args, where, projectRoot(where), { ...hints, scripts });
  if (risk) {
    const d = await rt.ask({ who: "Claude Code", reason: risk.reason, detail: risk.detail, key: risk.key, tool: name }, undefined, gone);
    if (d === "deny" || halted()) {
      return {
        allow: false,
        reason: halted()
          ? "La tarea se detuvo."
          : rt.unattended
            ? `Esta tarea corre sin supervisión y no tiene permiso para ${risk.reason}. Quedó pendiente para el usuario. No lo intentes de otra forma: termina con lo que sí puedas y di qué faltó.`
            : `El usuario no autorizó esta acción (${risk.reason}). No la repitas ni busques otra forma de hacerla; explica qué necesitabas y continúa sin ella.`,
      };
    }
  }
  if (halted()) return { allow: false, reason: "La tarea se detuvo." };
  if (ev.tool_use_id) gated.add(String(ev.tool_use_id));
  else gateWithoutIds = true;
  // Lo que va a leer de fuera (también un subagente suyo) deja marcada la conversación antes de correr.
  noteExternal(externalSources(name, args, { cwd: where }));
  persistExternal(custom);
  if (ev.tool_name === PILAS_SUBAGENT_TOOL && ev.tool_use_id) subCalls.push({ key: subKey(ev.tool_input), toolUseId: String(ev.tool_use_id) });
  return { allow: true };
}
/** Si el CLI no manda `tool_use_id` al hook, no se puede saber qué pasó por gate: no se vigila. */
let gateWithoutIds = false;

// ─────────────────────────── Archivo de sesión (formato de Pi) ───────────────────────────

const newEntryId = () => randomBytes(4).toString("hex");
let sessionFile: string;
let lastEntry: string | null = null;
let claudeSession: string | undefined;
/** El último mensaje de Claude en su propia conversación (su `uuid`): se guarda al cerrar cada turno. */
let claudeAt: string | undefined;
/** «Otro camino» (src-tauri/src/sessions.rs › fork_before): sigue una COPIA de la conversación de Claude hasta
 *  ese punto. La original no se toca. */
let forkOf: { sessionId: string; at: string } | undefined;
/** Mensajes de la rama activa (para retomar, la conversación y las cuentas). */
const messages: any[] = [];
/** Cuántos de ellos ya tiene Claude en su conversación: los demás los hizo otro modelo (engine/lib/relay.ts). */
let seen = 0;
/** Los tuyos que Claude aún no recibe, en orden (engine/lib/relay.ts). */
let unread: any[] = [];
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
    restoreMemoryMode(chain, custom);
    for (const e of chain) {
      if (e.type === "message") messages.push(e.message);
      if (e.type === "custom" && e.customType === "pilas-claude") {
        claudeSession = e.data?.sessionId ?? claudeSession;
        if (e.data?.fork?.sessionId && e.data.fork.at) forkOf = e.data.fork;
        else if (e.data?.sessionId) forkOf = undefined; // ya tiene la suya
        if (!e.data?.missed) seen = messages.length;
        looseCost += Number(e.data?.looseCost) || 0;
      }
      // Qué notas tiene ya Claude de esta conversación (se pierden al resumirse).
      if (e.type === "custom" && e.customType === "pilas-recall") {
        lastRecalled = e.data;
        delivered.add(Object.entries(e.data?.sent ?? {}).map(([id, at]) => ({ id, updatedAt: Number(at) })));
      }
      if (e.type === "custom" && e.customType === "pilas-compact") compacted(Date.parse(e.timestamp) || 0);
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

// ─────────────────────────── Memoria (engine/lib/memory-turn.ts) ───────────────────────────

const custom = (customType: string, data: Record<string, unknown>) => writeEntry({ type: "custom", customType, data });
/** Lo que salió mal o corregiste, para la retrospectiva (igual que con Pi). */
const friction = (f: Friction) => custom("pilas-friction", f);

const delivered = new Delivered();
/** Cuándo se resumió por última vez: lo que recibió antes ya no lo tiene a la vista. */
let compactedAt = 0;
function compacted(at: number) {
  compactedAt = at;
  delivered.clear();
}
/** Lo fijo que recibió el proceso que corre: no cambia hasta que arranca otro. */
let fixed: { core: Core; notebook: ReturnType<typeof NO_NOTEBOOK> } = { core: { text: "", truncated: false }, notebook: NO_NOTEBOOK() };
let notebookLogged = "";
let recall: Recall | undefined;
/** Lo último que se usó según la sesión (al reabrirla, para la ventana). */
let lastRecalled: Parameters<typeof recallOf>[0];

/** La memoria de Pilas, o `undefined` si no se pudo abrir: Claude trabaja igual, sin ella. */
const mem = (() => {
  try {
    const rt = memoryRuntime();
    rt.store.engine = "claude"; // lo que es solo de Pi (sus herramientas) aquí no entra
    return { ...rt, corePath: join(rt.dir, "core.md"), project: projectRoot(cwd) };
  } catch (e) {
    notify(`Memoria: no pude abrirla (${e instanceof Error ? e.message : e}). Sigo sin ella.`, "warning");
    return undefined;
  }
})();

function publishMemory() {
  if (!mem) return;
  try {
    setWidget(MEMORY_WIDGET, [JSON.stringify(memorySnapshot({ ...mem, core: fixed.core, notebook: fixed.notebook, recall }))]);
  } catch {
    /* la base está ocupada: la próxima vez */
  }
}

/** Al abrir la conversación: lo que usó en su último turno y, si hay algo que recordar, el modelo de
 *  embeddings en camino (sin notas no se carga). */
function openMemory() {
  if (!mem) return;
  try {
    fixed.core = readCore(mem.corePath);
    recall = recallOf(lastRecalled, mem.store, mem.claude);
    const counts = mem.store.count();
    if (counts.lesson + counts.fact + counts.episode + (mem.claude?.count(mem.project) ?? 0) > 0) {
      void mem.embedder
        .warmup()
        .then(() => mem.store.backfill())
        .catch(() => undefined)
        .finally(publishMemory)
        .then(() => mem.claude?.backfill(mem.project))
        .catch(() => undefined);
    }
  } catch (e) {
    notify(`Memoria: ${e instanceof Error ? e.message : e}`, "warning");
  }
  publishMemory();
}

/** Lo que va fijo al final del prompt de Claude Code, para el proceso que arranca. */
function memoryPrompt(): string[] {
  if (!mem) return [];
  try {
    fixed = { core: readCore(mem.corePath), notebook: notebookOf(mem.store, mem.project) };
  } catch (e) {
    notify(`Memoria: no pude armar el cuaderno (${e instanceof Error ? e.message : e})`, "warning");
    fixed = { ...fixed, notebook: NO_NOTEBOOK() };
  }
  let repos = "";
  try {
    // Su índice de esta carpeta ya lo carga él; de los demás repositorios se le dice dónde está.
    if (!memoryOff()) repos = (mem.claude?.prompt(mem.project, { index: false }) ?? "").replace(/\bmemory_(search|save)\b/g, `${PILAS_MCP}memory_$1`);
  } catch (e) {
    notify(`Memoria: no pude leer las notas de sus repositorios (${e instanceof Error ? e.message : e})`, "warning");
  }
  const key = [...fixed.notebook.ids].join(",");
  if (key !== notebookLogged) {
    notebookLogged = key;
    if (key) custom("pilas-notebook", { ids: [...fixed.notebook.ids] }); // para la retrospectiva
  }
  return [
    ...(fixed.core.text ? [`Siempre presente (indicaciones del usuario para todos los modelos):\n${fixed.core.text}`] : []),
    ...(fixed.notebook.text ? [fixed.notebook.text] : []),
    ...(memoryOff()
      ? []
      : [
          "Pilas has a long-term memory that every model shares. Notes that may apply arrive in <memoria_relevante> next to a user message: Pilas adds them, the user did not write them. " +
            "They come from other conversations: use what fits, ignore the rest and verify whatever may have changed. Search for more with mcp__pilas__memory_search. " +
            SAVE_GUIDELINE.replace("memory_save", "mcp__pilas__memory_save"),
          ...(repos ? [repos] : []),
        ]),
  ];
}

/** Lo que acompaña a tu mensaje: las notas que vienen al caso y Claude aún no tiene. `sent` se llama cuando
 *  el mensaje ya salió. */
async function besides(text: string, previous: string): Promise<{ block?: string; sent?: () => void }> {
  if (!mem) return {};
  try {
    // Cambiaste «Siempre presente» con la conversación abierta: se le dice, sin reiniciarlo.
    const core = readCore(mem.corePath);
    const changed = core.text !== fixed.core.text;
    const found = await recallTurn(mem.store, { text, previous, project: mem.project, session: sessionFile, compactedAt, notebook: fixed.notebook.ids, claude: mem.claude });
    const fresh = delivered.fresh(found?.hits ?? []);
    const freshClaude = delivered.fresh(found?.claude ?? []);
    const parts = [...(changed ? [`<siempre_presente>\nEl usuario lo cambió; ahora dice:\n${core.text}\n</siempre_presente>`] : []), ...(fresh.length || freshClaude.length ? [recallBlock(fresh, freshClaude)] : [])];
    return {
      block: parts.length ? parts.join("\n\n") : undefined,
      sent: () => {
        fixed.core = core;
        const sent = [...fresh, ...freshClaude];
        delivered.add(sent);
        recall = found;
        if (found) custom("pilas-recall", { ...recallMark(found), sent: Object.fromEntries(sent.map((h) => [h.id, h.updatedAt])) });
        publishMemory();
      },
    };
  } catch (e) {
    notify(`Memoria: no pude buscar (${e instanceof Error ? e.message : e})`, "warning");
    return {};
  }
}

/** `skill_manage`, con o sin memoria. */
const skillTool = { name: SKILL_TOOL, description: SKILL_SPEC.description, inputSchema: SKILL_SPEC.parameters };

const memoryTools = {
  specs: MEMORY_TOOLS.map((name) => ({ name, description: MEMORY_SPECS[name].description, inputSchema: MEMORY_SPECS[name].parameters })),
  run: async (name: string, args: unknown) => {
    persistExternal(custom);
    const r = await runMemoryTool(name as MemoryTool, args, { store: mem!.store, claude: mem!.claude, project: mem!.project, session: sessionFile });
    if (name !== "memory_search") publishMemory();
    return { text: r.text };
  },
};

/** Rutinas, tareas y proyectos (engine/lib/operar.ts). */
const operateTools = operateEnabled() ? OPERATE_TOOLS.map((name) => ({ name, description: OPERATE_SPECS[name].description, inputSchema: OPERATE_SPECS[name].parameters })) : [];

/** Las herramientas de Pilas para el proceso que arranca: la memoria (si está encendida), los skills y operar Pilas. */
const pilasTools = () => ({
  specs: [...(mem && !memoryOff() ? memoryTools.specs : []), skillTool, ...operateTools],
  run: async (name: string, args: unknown, gone?: AbortSignal) => {
    if (isOperate(name)) return runOperate(name, args, rt, "Claude Code", gone && turn ? AbortSignal.any([turn.abort.signal, gone]) : (gone ?? turn?.abort.signal));
    if (name !== SKILL_TOOL) return memoryTools.run(name, args);
    const r = await runSkillTool(args, { store: skills, embedder: mem?.embedder, project: projectRoot(cwd), session: sessionFile });
    if (r.details.status === "created") notify(`Nuevo skill: ${r.details.name}`);
    return { text: r.text, isError: r.isError === true };
  },
});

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
type Proc = { c?: ChildProcess; changes: ClaudeChanges; stop: AbortController; ended: boolean; lastCost: number; ready: Promise<void>; why?: string; initialized?: boolean; /** Arrancó sin memoria. */ noMemory: boolean; /** Claude Code ya borró la conversación que se le pidió seguir. */ gone?: boolean; /** Tu último mensaje que se le escribió. */ last?: any };
type Turn = {
  abort: AbortController;
  /** Permisos que esperan respuesta; se abandonan al interrumpir (Claude Code ya rechazó esas herramientas). */
  asks: AbortController;
  /** Lo que ningún `result` ha contestado: el `uuid` de cada mensaje que le mandas (u `OWN`). Sin nada aquí, el turno cierra. */
  waiting: Set<string>;
  /** Interrupciones mandadas cuyo `result` (con error) aún no llega: ese error no cuenta. */
  interrupts: number;
  aborted: boolean;
  error?: string;
  proc?: Proc;
  /** Manda tu mensaje, con lo que Claude no haya visto, y detrás lo que siga en la fila. Otra vez = lo anterior ya no cuenta. */
  start?: () => void;
  /** Se cumple cuando el turno ya cerró para Pilas (`agent_settled`). */
  closed: PromiseWithResolvers<void>;
};
/** En `waiting`: el turno que Claude Code abrió por su cuenta, que no contesta ningún mensaje tuyo. */
const OWN = "propio";
let proc: Proc | undefined;
let turn: Turn | undefined;
/** Lo que escribiste mientras trabaja y Claude aún no lee, en orden. Si el turno se corta o se cae sigue aquí, hasta que lo saques
 *  (`clear_queue`) o, como con Pi, vaya detrás de tu siguiente mensaje. */
type Queued = { text: string; images: PiImage[]; /** El del último envío. */ uuid: string; /** Está en la fila de Claude Code. */ sent: boolean };
let queue: Queued[] = [];
const sayQueue = () => send({ type: "queue_update", steering: [], followUp: queue.map((q) => q.text) });
/** ¿Claude Code repite cada mensaje al leerlo? Uno viejo no conoce esa opción (procEnded). */
let replay = true;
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
/** Con qué se llamó cada herramienta que corre: si falla, para saber qué fue (friction.ts). */
const toolArgs = new Map<string, unknown>();
/** Progreso de los subagentes de Claude (Task), por herramienta padre. */
const subProgress = new Map<string, string[]>();

// ─────────────────────────── Trabajo de fondo de Claude Code ───────────────────────────
//
// Claude Code sigue trabajando DESPUÉS de su `result`: comandos `Bash` con run_in_background, subagentes
// (`Agent`) con run_in_background y los turnos que abre solo cuando algo de eso termina. Lo avisa con
// eventos `system` (task_started / task_progress / task_updated / task_notification /
// background_tasks_changed). Aquí se lleva la foto y se publica con el MISMO widget que los subagentes
// de Pi (`pilas:subagents`, engine/extensions/pilas-bridge.ts): la ventana pinta una tarjeta por cada
// uno (src/ui/work/Agents.tsx) y Rust cuenta los vivos para no apagar el proceso (runs.rs).

/** Una tarea de fondo de Claude Code, con los campos de `AgentView` de pilas-bridge.ts. */
type BgTask = {
  id: string;
  toolUseId?: string;
  kind: "agent" | "command";
  type: string;
  description: string;
  status: string;
  backgrounded: boolean;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
  toolUses?: number;
  tokens?: { total?: number };
  result?: string;
  error?: string;
  sessionFile?: string;
  /** Donde un comando de fondo va escribiendo su salida. */
  outputFile?: string;
  updatedAt: number;
};
const SUBAGENTS_KEY = "pilas:subagents";
const COMMAND_LABEL = "Comando en segundo plano";
const ACTIVE_BG = new Set(["running", "queued"]);
const bg = new Map<string, BgTask>();
/** tool_use_id de la llamada que la lanzó → id de la tarea. */
const bgByToolUse = new Map<string, string>();
const liveBg = () => [...bg.values()].filter((t) => ACTIVE_BG.has(t.status));
/** Algo corre de fondo, y moriría con el proceso. */
const behind = () => liveBg().length + subs.live().length > 0;
const clipText = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Estado de Claude Code → el de la tarjeta (`error` es el de una falla en Agents.tsx). */
function bgStatus(s: unknown): string | undefined {
  switch (s) {
    case "pending":
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "error";
    case "killed":
    case "stopped":
    case "cancelled":
      return "stopped";
    default:
      return undefined;
  }
}

let bgTimer: ReturnType<typeof setTimeout> | undefined;
function flushBg() {
  if (bgTimer) clearTimeout(bgTimer);
  bgTimer = undefined;
  // `lastAt`: la última señal de cada uno, para que «En marcha» diga cuál se quedó callado.
  const agents = [...[...bg.values()].map(({ toolUseId: _t, backgrounded: _b, outputFile, ...v }) => ({ ...v, canSteer: false, ...signal(v, outputFile) })), ...subs.views().map((v) => ({ ...v, ...signal(v) }))].sort((a, b) => a.startedAt - b.startedAt);
  const shape = shapeOf(agents);
  lastShape = shape;
  // `totalCostUsd`: solo lo de los subagentes de Pilas (otro modelo, otra cuenta). Lo que gastan los
  // subagentes propios de Claude Code ya va en el `total_cost_usd` del proceso (lo suma el siguiente
  // `result`); contarlo aquí lo duplicaría (runs.rs › ExtraCost).
  setWidget(SUBAGENTS_KEY, [JSON.stringify({ v: 1, at: Date.now(), totalCostUsd: subs.totalCost(), agents, workflows: [] })]);
}
const publishBg = () => {
  if (!bgTimer) bgTimer = setTimeout(flushBg, 150);
  watchBg();
};

const reader = new ActivityReader();
/** Última señal, en qué va y (comandos) lo último que escribió. */
function signal(v: { kind: "agent" | "command"; sessionFile?: string; updatedAt: number }, outputFile?: string) {
  const a = reader.read(v.kind, v.kind === "command" ? outputFile : v.sessionFile);
  return { ...a, lastAt: Math.max(v.updatedAt, a.lastAt ?? 0) };
}
/** Lo que cambia la foto sin que Claude Code mande un evento: lo que cada uno escribe en su archivo. */
let lastShape = "";
const shapeOf = (agents: { id: string; status: string; lastAt?: number }[]) => agents.map((a) => `${a.id}:${a.status}:${a.lastAt}`).join("|");

/** Mientras algo corre de fondo se mira su archivo cada 2 s y se publica solo si avanzó: un comando no
 *  avisa de lo que escribe, y sin esto la tarjeta decía «Corriendo…» hasta el final. */
let watchTimer: ReturnType<typeof setInterval> | undefined;
function watchBg() {
  if (watchTimer) return;
  watchTimer = setInterval(() => {
    const live = liveBg();
    const pilas = subs.live();
    if (!live.length && !pilas.length) {
      clearInterval(watchTimer);
      watchTimer = undefined;
      return;
    }
    const shape = shapeOf([...[...bg.values()].map((t) => ({ id: t.id, status: t.status, startedAt: t.startedAt, ...signal(t, t.outputFile) })), ...subs.views().map((v) => ({ id: v.id, status: v.status, startedAt: v.startedAt, ...signal(v) }))].sort((a, b) => a.startedAt - b.startedAt));
    if (shape !== lastShape) flushBg();
  }, 2000);
  watchTimer.unref?.();
}

/** Pasos de un subagente: su conversación en un archivo con el formato de Pi, junto al de la sesión
 *  (`<sesión>.tareas/<llamada>.jsonl`, fuera de lo que importa sessions.rs), que la ventana lee igual
 *  que los de pi-subagents (src/ui/work/subagentSteps.ts). */
const subFiles = new Map<string, { file: string; last: string | null }>();
function subFile(toolUseId: string): { file: string; last: string | null } {
  let f = subFiles.get(toolUseId);
  if (!f) {
    const dir = `${sessionFile.replace(/\.jsonl$/i, "")}.tareas`;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${toolUseId.replace(/[^\w.-]/g, "_")}.jsonl`);
    if (!existsSync(file)) appendFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: toolUseId, timestamp: new Date().toISOString(), cwd, parentSession: sessionFile })}\n`);
    f = { file, last: null };
    subFiles.set(toolUseId, f);
  }
  return f;
}
function subEntry(toolUseId: string, message: Record<string, unknown>) {
  const f = subFile(toolUseId);
  const id = newEntryId();
  appendFileSync(f.file, `${JSON.stringify({ type: "message", id, parentId: f.last, timestamp: new Date().toISOString(), message })}\n`);
  f.last = id;
}
/** Nombre de Pi de las herramientas de los subagentes (para su resultado). */
const subTools = new Map<string, string>();

function upsertBg(id: string, ev: any): BgTask {
  let t = bg.get(id);
  if (!t) {
    const command = ev.task_type === "local_bash";
    t = {
      id,
      kind: command ? "command" : "agent",
      type: command ? COMMAND_LABEL : String(ev.subagent_type || "Subagente"),
      description: String(ev.description ?? ""),
      status: "running",
      backgrounded: ev.is_backgrounded !== false,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    bg.set(id, t);
  }
  // `background_tasks_changed` puede llegar antes que `task_started` (con menos campos).
  if (t.kind === "agent" && ev.subagent_type && t.type === "Subagente") t.type = String(ev.subagent_type);
  if (!t.description && ev.description) t.description = String(ev.description);
  if (typeof ev.tool_use_id === "string" && ev.tool_use_id && !t.toolUseId) {
    t.toolUseId = ev.tool_use_id;
    bgByToolUse.set(ev.tool_use_id, id);
    if (t.kind === "agent") t.sessionFile = subFile(ev.tool_use_id).file;
  }
  t.updatedAt = Date.now();
  return t;
}

/** Lo último que escribió un comando de fondo (su archivo de salida), para la tarjeta. */
function outputTail(file: unknown): string | undefined {
  if (typeof file !== "string" || !file) return undefined;
  try {
    const text = readFileSync(file, "utf8").trim();
    return text ? (text.length > 1500 ? `…${text.slice(-1500)}` : text) : undefined;
  } catch {
    return undefined;
  }
}

/** Terminó una tarea de fondo: queda en la conversación (`subagents:record`, como pi-subagents) para
 *  verla al reabrirla. */
function bgEnded(t: BgTask) {
  t.completedAt ??= Date.now();
  t.durationMs ??= t.completedAt - t.startedAt;
  writeEntry({
    type: "custom",
    customType: "subagents:record",
    data: { id: t.id, type: t.type, description: t.description, status: t.status, startedAt: t.startedAt, completedAt: t.completedAt, sessionFile: t.sessionFile, result: t.result, error: t.error },
  });
}

// ─────────────────────────── «Subagente de Pilas» ───────────────────────────
//
// Claude Code llama `mcp__pilas__subagente` (su servidor MCP le pasa el pedido a ClaudeChanges, que lo
// trae aquí) y un Pi aparte lo hace con el modelo elegido (engine/lib/pi-subagent.ts). Su tarjeta va en la
// misma foto que lo de fondo de Claude Code; sus diálogos y turnos se reenvían a Pilas.

const subs = new PiSubagents({
  send,
  mode: () => rt.mode,
  agentDir,
  cwd,
  dir: () => `${sessionFile.replace(/\.jsonl$/i, "")}.tareas`,
  changed: () => publishBg(),
  ended: (v) => {
    // Corrió en otro proceso: lo que leyó de fuera llega aquí con su resultado.
    if (v.sessionFile) noteExternal(externalInSession(v.sessionFile));
    persistExternal(custom);
    writeEntry({
      type: "custom",
      customType: "subagents:record",
      data: { id: v.id, type: v.type, description: v.description, status: v.status, startedAt: v.startedAt, completedAt: v.completedAt, sessionFile: v.sessionFile, result: v.result, error: v.error },
    });
  },
});

/** Llamadas a la herramienta que gate dejó pasar y aún no llegan al servidor MCP (para saber de qué
 *  `tool_use_id` es cada pedido si Claude Code no lo manda en `_meta`). */
const subCalls: { key: string; toolUseId: string }[] = [];
const subKey = (input: any) => JSON.stringify([String(input?.description ?? ""), String(input?.task ?? ""), String(input?.model ?? "")]);

/** Un pedido del servidor MCP: corre el subagente y devuelve lo que verá Claude. */
async function runSubagent(req: { description?: unknown; task?: unknown; model?: unknown; toolUseId?: unknown }, signal: AbortSignal) {
  if (halted()) return { text: "La tarea se detuvo.", isError: true };
  let toolUseId = typeof req.toolUseId === "string" && req.toolUseId ? req.toolUseId : undefined;
  const at = subCalls.findIndex((x) => (toolUseId ? x.toolUseId === toolUseId : x.key === subKey(req)));
  if (at >= 0) {
    const [hit] = subCalls.splice(at, 1);
    toolUseId ??= hit.toolUseId;
  }
  // Las que nunca llegaron (Claude las canceló antes) no se acumulan.
  if (subCalls.length > 20) subCalls.splice(0, subCalls.length - 20);
  return subs.run({ ...req, toolUseId }, signal);
}

function onSystem(p: Proc, ev: any) {
  const id = typeof ev.task_id === "string" && ev.task_id ? ev.task_id : undefined;
  switch (ev.subtype) {
    case "init":
      checkSkills(ev.skills);
      autoTurn(p, true);
      return;
    // Se llenó y resume lo anterior por su cuenta: con los mismos eventos que Pi.
    case "status":
      if (ev.status === "compacting") send({ type: "compaction_start", reason: "auto" });
      return;
    case "compact_boundary": {
      const c = ev.compact_metadata ?? {};
      compacted(Date.now());
      custom("pilas-compact", {});
      send({ type: "compaction_end", reason: c.trigger ?? "auto", aborted: false, result: { tokensBefore: c.pre_tokens, tokensAfter: c.post_tokens } });
      return;
    }
    case "task_started":
      if (id) upsertBg(id, ev);
      break;
    case "task_progress": {
      if (!id) return;
      const t = upsertBg(id, ev);
      const u = ev.usage ?? {};
      if (Number.isFinite(u.tool_uses)) t.toolUses = u.tool_uses;
      if (Number.isFinite(u.total_tokens)) t.tokens = { total: u.total_tokens };
      if (Number.isFinite(u.duration_ms)) t.durationMs = u.duration_ms;
      break;
    }
    case "task_updated":
    case "task_notification": {
      if (!id) return;
      const t = upsertBg(id, ev);
      const was = t.status;
      const st = bgStatus(ev.subtype === "task_updated" ? ev.patch?.status : ev.status);
      if (st) t.status = st;
      if (ev.subtype === "task_updated" && Number.isFinite(ev.patch?.end_time)) t.completedAt = ev.patch.end_time;
      if (typeof ev.patch?.error === "string" && ev.patch.error) t.error = clipText(ev.patch.error, 600);
      if (t.kind === "command" && ev.output_file) t.result = outputTail(ev.output_file) ?? t.result;
      if (ACTIVE_BG.has(was) && !ACTIVE_BG.has(t.status)) bgEnded(t);
      break;
    }
    case "background_tasks_changed": {
      // La lista de las que siguen vivas: una de fondo que ya no está, terminó (aunque no llegara su aviso).
      const alive = new Set<string>();
      for (const x of Array.isArray(ev.tasks) ? ev.tasks : []) {
        if (typeof x?.task_id !== "string") continue;
        alive.add(x.task_id);
        upsertBg(x.task_id, x);
      }
      for (const t of bg.values()) {
        if (t.backgrounded && ACTIVE_BG.has(t.status) && !alive.has(t.id)) {
          t.status = "completed";
          bgEnded(t);
        }
      }
      break;
    }
    default:
      return;
  }
  publishBg();
}

/** Claude Code abrió un turno por su cuenta (terminó algo de fondo): para Pilas es un turno más —con
 *  `agent_start`, sus mensajes, herramientas con la política normal y `agent_settled` con su `result`—
 *  y la tarea vuelve a «trabajando». Si la detuviste, no retoma (ni con una corrección que no alcanzó a leer): se le interrumpe. */
function autoTurn(p: Proc, init = false) {
  if (p !== proc || p.ended) return;
  if (halted()) {
    if (init) void control(p, { subtype: "interrupt" });
    return;
  }
  if (turn) return;
  turn = { abort: new AbortController(), asks: new AbortController(), waiting: new Set([OWN]), interrupts: 0, aborted: false, proc: p, closed: Promise.withResolvers() };
  send({ type: "agent_start" });
}

/** Pedidos de control a Claude Code (`control_request`) que esperan su `control_response`. */
const pendingCtl = new Map<string, (r: any) => void>();
let ctlSeq = 0;
function control(p: Proc, request: Record<string, unknown>, timeoutMs = 10_000): Promise<{ ok: boolean; error?: string; data?: any }> {
  if (p.ended || !p.c?.stdin?.writable) return Promise.resolve({ ok: false, error: "Claude Code no está corriendo" });
  const request_id = `pilas-${++ctlSeq}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingCtl.delete(request_id);
      resolve({ ok: false, error: "Claude Code no contestó" });
    }, timeoutMs);
    pendingCtl.set(request_id, (r) => {
      clearTimeout(timer);
      pendingCtl.delete(request_id);
      resolve(r?.subtype === "success" ? { ok: true, data: r.response } : { ok: false, error: String(r?.error ?? "Claude Code no pudo") });
    });
    p.c!.stdin!.write(`${JSON.stringify({ type: "control_request", request_id, request })}\n`);
  });
}

/** Detiene una tarea de fondo (`stop_task`; Claude Code avisa con task_updated/task_notification). */
function stopBg(p: Proc, id: string) {
  return control(p, { subtype: "stop_task", task_id: id });
}

/** La detuviste: también lo de fondo (si no, seguiría corriendo sin que nadie lo vea). */
async function stopAllBg(p: Proc | undefined) {
  const live = liveBg();
  if (!p || p.ended || live.length === 0) return;
  const done = await Promise.all(live.map((t) => stopBg(p, t.id)));
  const n = done.filter((r) => r.ok).length;
  if (n) notify(`Se ${n === 1 ? "detuvo" : "detuvieron"} ${plural(n, "proceso", "procesos")} en segundo plano.`, "warning");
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
  // Uno viejo no sabe repetir lo que lee: sin esa opción, se le vuelve a mandar (abajo).
  const old = replay && !!why?.includes("unknown option '--replay-user-messages'");
  if (old) replay = false;
  // No pudo abrir el punto de donde sale este camino (borró esa conversación, o cambió la opción del CLI): al
  // mandarlo otra vez va con la transcripción.
  if (forkOf && !claudeSession && !old) {
    forkOf = undefined;
    seen = 0;
    delivered.clear(); // la transcripción no trae las notas
    why = "Claude Code no pudo abrir el punto de donde sale este camino. Mándalo otra vez: seguirá con la transcripción de lo anterior.";
  }
  p.why = why;
  p.stop.abort();
  void p.changes.stop();
  if (proc === p) proc = undefined;
  // Sus subagentes de Pilas tampoco siguen (nadie recibiría su resultado).
  subs.stopAll("Claude Code se cerró.");
  // Lo de fondo muere con el proceso: se dice (y la tarjeta queda «detenida»).
  const live = liveBg();
  if (live.length) {
    for (const t of live) {
      t.status = "stopped";
      t.error = "Claude Code se cerró.";
      bgEnded(t);
    }
    flushBg();
    notify(`Se ${live.length === 1 ? "detuvo" : "detuvieron"} ${plural(live.length, "proceso", "procesos")} en segundo plano: Claude Code se cerró.`, "warning");
  }
  if (p.gone) {
    // Con una conversación nueva y todo lo dicho hasta aquí, sin que tengas que repetir el mensaje.
    claudeSession = undefined;
    seen = 0;
    delivered.clear();
  }
  if ((p.gone || old) && turn?.proc === p && !turn.aborted) {
    if (p.gone) notify("Claude Code ya no guardaba su parte de esta conversación: sigue con lo que Pilas tiene de ella.", "info");
    return turn.start?.();
  }
  if (turn && turn.proc === p) endTurn(turn.aborted ? undefined : why);
}

/** Un conector que no se conectó se dice una vez por conversación, como lo hace Pi. */
const told = new Set<string>();
function connectorProblem(name: string, kind: "auth" | "error", detail: string) {
  if (told.has(name + kind)) return;
  told.add(name + kind);
  notify(kind === "auth" ? `El conector «${name}» pide iniciar sesión: Ajustes › Conectores.` : `El conector «${name}» no se conectó: ${detail.split("\n")[0].slice(0, 200)}`, "warning");
}

function startProc(): Proc {
  const stop = new AbortController();
  const project = process.env.PILAS_PROJECT_ID;
  const connectors = agentDir ? { agentDir, project, news: new ConnectorNews(enabledNames(agentDir, project), connectorProblem) } : undefined;
  const changes = new ClaudeChanges(cwd, stop.signal, { changes: true, gate, connectors, tools: pilasTools(), ...(subs.enabled ? { subagent: { handler: runSubagent, models: subs.models } } : {}) });
  const p: Proc = { changes, stop, ended: false, lastCost: 0, ready: Promise.resolve(), noMemory: memoryOff() };
  const system = [CONTEXT, skillGuideline(), ...memoryPrompt()].join("\n\n");
  p.ready = (async () => {
    const extra = await changes.start();
    const iso = claudeIsolation(cwd);
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", ...(replay ? ["--replay-user-messages"] : []), "--permission-mode", "dontAsk", ...iso.args, "--model", model, ...(effort ? ["--effort", effort] : []), "--append-system-prompt", system, ...skillArgs(), ...extra];
    if (claudeSession) args.push("--resume", claudeSession);
    else if (forkOf) args.push("--resume", forkOf.sessionId, "--fork-session", "--resume-session-at", forkOf.at);
    const { bin, argv, shell } = command(args);
    let stderr = "";
    let c: ChildProcess;
    try {
      // spawnTree: en macOS/Linux, en grupo propio para que killTree mate también lo que lance (process-tree.ts).
      c = spawnTree(bin, argv, { cwd, env: { ...process.env, ...iso.env, ...changes.env(), ...(memoryOff() ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {}) }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell });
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

/** Escribe a Claude Code (arrancándolo si hace falta), en orden. `false` si no se pudo.
 *  `uuid`: el mensaje que va; si el turno ya no lo espera (la detuviste, lo sacaste de la fila), no se escribe. Sin él, es una
 *  orden de control (interrumpir) para el proceso que ya corre: llega aunque el turno ya esté detenido (Detener marca el turno
 *  antes de interrumpir) y nunca arranca un proceso nuevo.
 *  `line` puede ser una función: se arma en su lugar de la fila, con el proceso ya arrancando. */
function deliver(line: Record<string, unknown> | (() => Promise<Record<string, unknown>>), t: Turn, uuid?: string): Promise<boolean> {
  const wanted = () => turn === t && (!uuid || (!t.aborted && t.waiting.has(uuid)));
  const job = writes.then(async () => {
    if (!wanted() || (!uuid && (!proc || proc.ended))) return false;
    if (!proc || proc.ended) proc = startProc();
    const p = proc;
    t.proc = p;
    let message: Record<string, unknown>;
    try {
      message = typeof line === "function" ? await line() : line;
      await p.ready;
    } catch {
      return false;
    }
    if (p.ended || !p.c?.stdin?.writable || !wanted()) return false;
    if (!p.initialized) {
      // Lo primero que recibe: Pilas pinta un «Detener» por tarea de fondo (`stop_task`). Con eso,
      // corregir el rumbo (interrumpir) ya no se lleva los subagentes de fondo; detener la tarea los
      // detiene a propósito (stopAllBg).
      p.initialized = true;
      p.c.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "pilas-init", request: { subtype: "initialize", perTaskStopAffordance: true } })}\n`);
    }
    p.c.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  });
  writes = job.then(() => undefined, () => undefined);
  return job.catch(() => false);
}

/** Imagen del RPC de Pi (`prompt.images`: base64 + mimeType), la que pegaste o adjuntaste en Pilas. */
type PiImage = { type: "image"; data: string; mimeType: string };
const imagesOf = (c: any): PiImage[] =>
  (Array.isArray(c?.images) ? c.images : []).filter((i: any) => i?.type === "image" && typeof i.data === "string" && i.data && typeof i.mimeType === "string");

/** Mensaje del usuario para el stream-json de Claude Code: con imágenes o notas de la memoria, en bloques de
 *  la API de Anthropic (lo tuyo primero: es como se llama la conversación en el propio Claude Code). */
const userLine = (uuid: string, text: string, images: PiImage[] = [], block?: string) => ({
  type: "user",
  uuid,
  message: {
    role: "user",
    content:
      images.length || block
        ? [{ type: "text", text }, ...images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mimeType, data: i.data } })), ...(block ? [{ type: "text", text: block }] : [])]
        : text,
  },
});

/** Cuánto le cabe al modelo de esta conversación: lo dice el `result` de cada turno (Pilas enseña la carga). */
let contextWindow: number | undefined;
/** El modelo exacto de la última respuesta («claude-opus-5-5»), para hallarlo en `modelUsage`. */
let answeredBy = "";
function learnWindow(usage: Record<string, { contextWindow?: number }> | undefined) {
  const all = Object.entries(usage ?? {});
  const [, own] = all.find(([k]) => answeredBy && k.startsWith(answeredBy)) ?? (all.length === 1 ? all[0] : []);
  if (Number(own?.contextWindow) > 0) contextWindow = Number(own!.contextWindow);
}

function piMessage(blocks: any[], usage: any, stopReason: string, error?: string) {
  const u = usage ?? {};
  return {
    role: "assistant",
    content: blocks,
    api: "claude-code",
    provider: PROVIDER,
    model,
    usage: { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, ...(contextWindow ? { contextWindow } : {}), cost: { total: 0 } },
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
  // Dice algo: lo que se le escribió ya le llegó, salvo que sea que no pudo abrir la conversación.
  if (!ev.startup_failure_reason) received(unread, p.last, custom);
  p.changes.onStreamEvent(ev);
  if (ev.session_id && ev.session_id !== claudeSession) claudeSession = ev.session_id;
  const parent = ev.parent_tool_use_id;
  if (!parent && ev.type === "assistant" && typeof ev.uuid === "string") claudeAt = ev.uuid;
  if (parent) {
    // Por dentro de un subagente de Claude (Agent): avance de esa herramienta mientras está abierta y,
    // aunque ya haya cerrado (los de fondo siguen tras «Async agent launched»), sus pasos en su archivo.
    const steps = bgByToolUse.has(parent) || openTools.get(parent) === "Agent";
    if (ev.type === "assistant") {
      const lines = subProgress.get(parent) ?? [];
      const blocks: any[] = [];
      for (const b of ev.message?.content ?? []) {
        if (b.type === "tool_use") {
          const { name, args } = asPiTool(b.name, b.input ?? {});
          lines.push(`→ ${name} ${String(args.path ?? args.command ?? args.pattern ?? "").slice(0, 80)}`);
          blocks.push({ type: "toolCall", id: b.id, name, arguments: args });
          subTools.set(b.id, name);
        } else if (b.type === "text" && b.text?.trim()) {
          lines.push(`💬 ${b.text.trim().slice(0, 140)}`);
          blocks.push({ type: "text", text: b.text });
          const t = bg.get(bgByToolUse.get(parent) ?? "");
          if (t) t.result = clipText(b.text.trim(), 4000);
        } else if (b.type === "thinking" && b.thinking?.trim()) blocks.push({ type: "thinking", thinking: b.thinking });
      }
      if (openTools.has(parent)) {
        subProgress.set(parent, lines.slice(-20));
        send({ type: "tool_execution_update", toolCallId: parent, toolName: openTools.get(parent) ?? "Agent", partialResult: { content: [{ type: "text", text: lines.slice(-20).join("\n") }] } });
      }
      if (steps && blocks.length) subEntry(parent, piMessage(blocks, ev.message?.usage, blocks.some((b) => b.type === "toolCall") ? "toolUse" : "stop"));
    } else if (ev.type === "user") {
      for (const b of ev.message?.content ?? []) {
        if (b?.type !== "tool_result") continue;
        if (steps && b.tool_use_id) {
          const text = textOfResult(b.content).replace(/^PreToolUse:\w+ hook (?:error|blocking error)[^:]*:\s*/i, "");
          subEntry(parent, { role: "toolResult", toolCallId: b.tool_use_id, toolName: subTools.get(b.tool_use_id) ?? "tool", content: [{ type: "text", text }], isError: b.is_error === true, timestamp: Date.now() });
          subTools.delete(b.tool_use_id);
        }
        if (b.is_error !== true && b.tool_use_id && !gated.has(String(b.tool_use_id))) bypassed(p, "herramienta de un subagente");
      }
    }
    return;
  }
  switch (ev.type) {
    case "system":
      onSystem(p, ev);
      break;
    case "control_response":
      pendingCtl.get(String(ev.response?.request_id ?? ""))?.(ev.response);
      break;
    case "stream_event": {
      const e = ev.event ?? {};
      if (e.type === "message_start") {
        autoTurn(p);
        startMessage(e.message?.id ?? `m${Date.now()}`);
        if (typeof e.message?.model === "string") answeredBy = e.message.model;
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
      autoTurn(p);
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
          toolArgs.set(b.id, args);
          send({ type: "tool_execution_start", toolCallId: b.id, toolName: name, args });
        }
      }
      break;
    }
    case "user": {
      endMessage();
      if (ev.isReplay) {
        took(ev.uuid);
        break;
      }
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
        // Lanzó algo de fondo (o un subagente): la tarjeta de la ventana la empata por `agentId`.
        const task = bg.get(bgByToolUse.get(b.tool_use_id) ?? "");
        const sub = subs.byToolUse(String(b.tool_use_id));
        // El comando dice en su resultado dónde escribe: de ahí sale lo que enseña mientras corre.
        if (task?.kind === "command" && !task.outputFile) {
          task.outputFile = outputPathOf(text);
          if (task.outputFile) publishBg();
        }
        const details = task ? { agentId: task.id, ...(task.kind === "command" ? { background: "command", displayName: COMMAND_LABEL } : {}) } : sub ? { agentId: sub.id, modelName: sub.model } : {};
        const result = { content: [{ type: "text", text }], details };
        send({ type: "tool_execution_end", toolCallId: b.tool_use_id, toolName: name, result, isError: b.is_error === true });
        writeEntry({ type: "message", message: { role: "toolResult", toolCallId: b.tool_use_id, toolName: name, content: result.content, ...(task || sub ? { details } : {}), isError: b.is_error === true, timestamp: Date.now() } });
        if (name === "read" && b.is_error !== true) {
          const skill = skillUsed(skills, projectRoot(cwd), (toolArgs.get(b.tool_use_id) as { path?: unknown } | undefined)?.path);
          if (skill) custom("pilas-skill-use", { name: skill }); // para la retrospectiva, como con Pi
        }
        if (b.is_error === true && !cutByYou(text)) friction(toolError(name, toolArgs.get(b.tool_use_id), text));
        toolArgs.delete(b.tool_use_id);
        if (b.is_error !== true && !gated.has(String(b.tool_use_id))) bypassed(p, name);
      }
      break;
    }
    case "result": {
      if (ev.startup_failure_reason === "resume_target_not_found" && claudeSession) {
        // Claude Code borra lo que lleva semanas sin usarse. Sale enseguida: sigue en procEnded.
        p.gone = true;
        if (turn?.proc === p) turn.waiting.clear();
        break;
      }
      endMessage();
      // `total_cost_usd` es lo acumulado por ESTE proceso: el turno costó la diferencia.
      const total = Number(ev.total_cost_usd);
      const delta = Number.isFinite(total) ? Math.max(0, total - p.lastCost) : 0;
      if (Number.isFinite(total)) p.lastCost = total;
      learnWindow(ev.modelUsage);
      // Si falló sin que lo interrumpieras, no es seguro que haya leído lo del otro modelo: se le vuelve a contar.
      const missed = ev.is_error && !turn?.interrupts ? { missed: true } : {};
      if (held) {
        if (contextWindow) held.usage.contextWindow = contextWindow;
        held.usage.cost.total = (held.usage.cost.total ?? 0) + delta;
        flushHeld();
        writeEntry({ type: "custom", customType: "pilas-claude", data: { sessionId: claudeSession, ...(claudeAt && !ev.is_error ? { at: claudeAt } : {}), ...missed } });
      } else {
        looseCost += delta;
        writeEntry({ type: "custom", customType: "pilas-claude", data: { sessionId: claudeSession, ...(claudeAt && !ev.is_error ? { at: claudeAt } : {}), ...missed, looseCost: delta } });
      }
      if (!ev.is_error || turn?.interrupts) seen = messages.length;
      void p.changes.settleAll();
      const t = turn;
      if (!t || t.proc !== p) break;
      const interrupted = t.interrupts > 0;
      if (interrupted) t.interrupts--;
      if (ev.is_error && !t.aborted && !interrupted) {
        t.error = typeof ev.result === "string" && ev.result ? ev.result : `Claude Code terminó con error (${ev.subtype ?? "sin detalle"})`;
      } else if (!ev.is_error && !interrupted) t.error = undefined;
      // Qué contestó lo dice él; el turno que abrió solo, nada tuyo. Una versión vieja no lo dice: va un mensaje por `result`.
      const said: string[] = ev.user_message_uuids ?? (ev.origin?.kind === "task-notification" ? [] : [...t.waiting].slice(0, 1));
      if (replay) ev.user_message_uuids?.forEach(took); // por si alguno no lo repitió
      else if (!t.aborted) took(queue.find((q) => q.sent)?.uuid); // el que sigue lo lee ahora
      answered(t, [OWN, ...said]);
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
    const content = [{ type: "text", text: INTERRUPTED }];
    send({ type: "tool_execution_end", toolCallId: id, toolName: name, result: { content, details: {} }, isError: true });
    writeEntry({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: name, content, isError: true, timestamp: Date.now() } });
  }
  openTools.clear();
  toolArgs.clear();
  if (t.aborted) friction(stopped());
  subProgress.clear();
  t.abort.abort();
  // La foto de lo de fondo, antes del fin del turno: Rust cuenta con ella al asentarlo (runs.rs).
  if (bgTimer) flushBg();
  for (const q of queue) q.sent = false; // se le quitó, o se cerró el proceso que lo tenía
  send({ type: "agent_end", messages: [] });
  send({ type: "agent_settled", aborted: t.aborted });
  t.closed.resolve();
}

/** El turno ya no espera estos mensajes (contestados, retirados o que no salieron). Si eran los últimos, cierra. */
function answered(t: Turn, uuids: string[], error = t.error) {
  const some = uuids.filter((u) => t.waiting.delete(u)).length > 0;
  if (some && !t.waiting.size && turn === t) endTurn(t.aborted ? undefined : error);
}

function recordUser(text: string, images: PiImage[] = []) {
  flushHeld();
  const user = { role: "user", content: [{ type: "text", text }, ...images], timestamp: Date.now() };
  send({ type: "message_start", message: user });
  send({ type: "message_end", message: user });
  writeEntry({ type: "message", message: user });
  return user;
}

/** Ya está en la conversación y Claude todavía no lo recibe: se anota ya, por si Pilas se cierra antes. */
function waits(user: any) {
  unread.push(user);
  custom("pilas-unread", { last: unread.length });
}

/** Claude leyó este mensaje. Si esperaba en la fila, sale de ella y entra a la conversación, en su lugar (los demás ya están). */
function took(uuid?: string) {
  const at = queue.findIndex((q) => q.uuid === uuid);
  if (at < 0) return;
  const [q] = queue.splice(at, 1);
  sayQueue();
  recordUser(q.text, q.images);
}

/** Le quita a Claude un mensaje de la fila que aún no lee (`sent` dice si se quedó con él). `false`: este Claude Code no sabe. */
async function withdraw(p: Proc, q: Queued): Promise<boolean> {
  const r = await control(p, { subtype: "cancel_async_message", message_uuid: q.uuid }, 3000);
  if (r.data?.cancelled) q.sent = false;
  return r.ok;
}

/** Manda un mensaje dentro del turno `t`; si no se pudo escribir, el turno no lo espera. `ask`: lo que
 *  escribiste y a qué responde, para buscar en la memoria (los que corrigen o esperan en la fila, no). */
async function push(t: Turn, text: string, images: PiImage[], { ask, queued }: { ask?: { text: string; previous: string }; queued?: Queued } = {}) {
  const uuid = randomUUID(); // uno por envío: Claude Code no lee dos veces el mismo
  const last = unread.at(-1);
  t.waiting.add(uuid);
  if (queued) queued.uuid = uuid;
  let extra: Awaited<ReturnType<typeof besides>> = {};
  const ok = await deliver(async () => {
    if (ask) extra = await besides(ask.text, ask.previous);
    return userLine(uuid, text, images, extra.block);
  }, t, uuid);
  if (!ok) return answered(t, [uuid], t.proc?.why ?? "No pude hablar con Claude Code.");
  t.proc!.last = last;
  extra.sent?.();
  if (queued) queued.sent = true;
}

function startTurn(text: string, images: PiImage[] = []) {
  const start = () => {
    t.waiting.clear();
    t.interrupts = 0;
    // Lo que hizo otro modelo, Claude Code no lo vio: toda la conversación si no tiene una suya, o lo de en medio.
    const next = toRead(messages, unread, seen, claudeSession || forkOf ? PROVIDER : undefined);
    void push(t, next.text, next.images, { ask: { text: next.asked, previous: lastAnswer(messages) } });
    for (const queued of queue) void push(t, queued.text, queued.images, { queued });
  };
  const t: Turn = { abort: new AbortController(), asks: new AbortController(), waiting: new Set(), interrupts: 0, aborted: false, start, closed: Promise.withResolvers() };
  turn = t;
  // Cambiaste con o sin memoria: otro proceso, salvo que este tenga algo trabajando en segundo plano.
  if (proc && proc.noMemory !== memoryOff() && !behind()) releaseProc();
  send({ type: "agent_start" });
  waits(recordUser(text, images));
  start();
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

/** Cierra el programa ya, sin esperar a que muera: lo que alcance a decir no cuenta. El siguiente mensaje retoma con --resume. */
function closeProc(p: Proc) {
  killTree(p.c);
  procEnded(p);
}

/** Detiene el turno: le quita a Claude lo que no ha leído (si no, seguiría con eso) y lo interrumpe. Si no hace caso, se cierra
 *  el programa: Pilas espera 10 s a que «Detener» conteste. */
async function halt(t: Turn, p: Proc) {
  setTimeout(() => turn === t && closeProc(p), 5000);
  const sent = queue.filter((q) => q.sent);
  const known = Promise.all(sent.map((q) => withdraw(p, q)));
  interrupt(t);
  if ((await known).every(Boolean)) answered(t, sent.filter((q) => !q.sent).map((q) => q.uuid));
  else if (turn === t) closeProc(p); // no sabe quitarlos: seguiría con ellos
}

// ─────────────────────────── Comandos de Pilas ───────────────────────────

/** `/pilas-…` que entiende el trabajador; los demás son de extensiones de Pi que aquí no hay. Devuelve
 *  un error si el comando no se pudo hacer (la ventana lo dice). */
async function slash(message: string): Promise<string | undefined> {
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
    // Con o sin memoria. El proceso que corre ya la recibió en su prompt: el siguiente mensaje arranca otro
    // (startTurn); mientras tanto, las herramientas de Pilas no hacen nada, pero Claude Code conserva la suya.
    const how = memoryCommand(rest[0], custom);
    if (how) return void notify(how);
    if (memoryOff() && proc && !proc.noMemory && (turn || behind())) {
      notify("La memoria se apaga cuando termine, o detengas, lo que Claude Code tiene corriendo; hasta entonces sigue con la que ya traía.", "warning");
    }
    recall = undefined;
    publishMemory();
    return;
  }
  if (cmd === "pilas-stop") {
    // «Detener» en la tarjeta de un subagente o comando de fondo de Claude Code.
    if (subs.has(rest[0] ?? "")) return subs.stop(rest[0]);
    const t = bg.get(rest[0] ?? "");
    if (!t || !ACTIVE_BG.has(t.status)) return "ya no está corriendo";
    if (!proc) return "Claude Code no está corriendo";
    const r = await stopBg(proc, t.id);
    return r.ok ? undefined : r.error;
  }
  if (cmd === "pilas-forzar") {
    // «Forzar» (pool.rs › force): Claude Code no contestó. `procEnded` deja todo lo vivo como detenido en
    // la conversación; después Pilas cierra este proceso y el siguiente mensaje la retoma con --resume.
    stoppedByUser = true;
    if (turn) turn.aborted = true;
    subs.stopAll("Forzaste el cierre.");
    if (proc) closeProc(proc);
    return;
  }
  notify(`/${cmd} no está disponible cuando la tarea la hace Claude Code.`, "warning");
}

/** Suelta el proceso que corre (su salida ya no toca nada); el siguiente mensaje arranca otro. */
function releaseProc() {
  const old = proc;
  proc = undefined;
  if (!old) return;
  old.c?.stdin?.end();
  setTimeout(() => killTree(old.c), 5000);
}

async function onCommand(c: any) {
  const { id, type } = c;
  switch (type) {
    case "get_state":
      return respond(id, type, {
        // `input`: Claude Code ve imágenes (Pilas las manda dentro del mensaje; src-tauri/src/attachments.rs).
        model: { provider: PROVIDER, id: model, name: `Claude Code · ${model}`, input: ["text", "image"] },
        thinkingLevel: effort ?? "off",
        isStreaming: !!turn,
        sessionFile,
        sessionId,
        sessionName: title,
        messageCount: messages.length,
        pendingMessageCount: queue.length,
      });
    case "set_thinking_level": {
      const next = effortOf(c.level);
      if (next !== effort) {
        if (turn) return respond(id, type, undefined, "cambia el razonamiento cuando termine lo que está haciendo");
        effort = next;
        releaseProc(); // como con el modelo
      }
      return respond(id, type);
    }
    case "set_model": {
      if (c.provider !== PROVIDER) return respond(id, type, undefined, "Esta conversación la hace Claude Code: elige Opus, Sonnet, Haiku o Fable (o cambia quién lo hace).");
      if (c.modelId !== model) {
        if (turn) return respond(id, type, undefined, "cambia el modelo cuando termine lo que está haciendo");
        model = String(c.modelId);
        writeEntry({ type: "model_change", provider: PROVIDER, modelId: model });
        releaseProc();
      }
      return respond(id, type, { provider: PROVIDER, id: model });
    }
    case "prompt": {
      const message = String(c.message ?? "");
      if (message.startsWith("/")) {
        const error = await slash(message);
        return error ? respond(id, type, undefined, error) : respond(id, type, { disposition: "handled" });
      }
      // Si se está deteniendo, esto abre el siguiente turno en cuanto cierre.
      while (turn?.aborted) await turn.closed.promise;
      // Le escribes: vuelve a poder hacer cosas (también por su cuenta) tras haberla detenido.
      stoppedByUser = false;
      const images = imagesOf(c);
      if (!turn) {
        startTurn(message, images); // ya en la conversación cuando dice que lo tiene: si se cae ahí, Pilas se lo vuelve a dar
        return respond(id, type, { disposition: "started" });
      }
      // Trabajando: «steer» corrige ya (interrumpe y sigue con esto); si no, a la fila: entra a la conversación cuando lo lea.
      if (c.streamingBehavior === "steer") {
        waits(recordUser(message, images));
        friction(correction(message));
        interrupt(turn);
        void push(turn, message, images);
        return respond(id, type, { disposition: "steered" });
      }
      const queued: Queued = { text: message, images, uuid: "", sent: false };
      queue.push(queued);
      sayQueue();
      void push(turn, message, images, { queued });
      return respond(id, type, { disposition: "queued" });
    }
    case "abort": {
      // Detenerla detiene también lo de fondo, y nada más corre hasta que le escribas.
      stoppedByUser = true;
      void stopAllBg(proc);
      const n = subs.stopAll("Detuviste la tarea.");
      if (n) notify(`Se ${n === 1 ? "detuvo" : "detuvieron"} ${plural(n, "subagente de Pilas", "subagentes de Pilas")}.`, "warning");
      const t = turn;
      if (t && !t.aborted) {
        t.aborted = true;
        t.abort.abort();
        if (t.proc?.c && !t.proc.ended) void halt(t, t.proc);
        else endTurn();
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
      // Lo que Claude ya tiene se le quita; si ya lo tomó, no se devuelve: está por entrar a la conversación.
      const p = turn?.proc;
      await Promise.all(queue.map((q) => q.sent && p && withdraw(p, q)));
      const out = queue.filter((q) => !q.sent);
      queue = queue.filter((q) => q.sent);
      if (out.length) sayQueue();
      if (turn) answered(turn, out.map((q) => q.uuid));
      return respond(id, type, { steering: [], followUp: out.map((q) => q.text) });
    }
    case "extension_ui_response": {
      if (subs.answer(c)) return; // de un subagente de Pilas: va a su Pi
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
openMemory();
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
  subs.killAll();
  const p = proc;
  p?.c?.stdin?.end();
  killTree(p?.c);
  void (p ? p.changes.stop() : Promise.resolve()).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
});
