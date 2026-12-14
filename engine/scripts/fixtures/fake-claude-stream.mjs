// Claude Code falso en modo conversación (`claude -p --input-format stream-json --output-format
// stream-json --include-partial-messages`), para probar engine/workers/claude-rpc.ts sin gastar:
// PILAS_CLAUDE_BIN apunta aquí. Por cada mensaje del usuario que llega por stdin:
// - corre los pasos de FAKE_CLAUDE_PLAN (JSON: [{tool: "Bash", command} | {tool: "Write", file_path,
//   content} | {tool: "Edit", file_path, old_string, new_string}]) pasando por los hooks PreToolUse /
//   PostToolUse de --settings como Claude Code: respeta `permissionDecision` (allow / deny) y, con
//   `--permission-mode dontAsk`, sin «allow» explícito la herramienta NO corre. Bash no ejecuta nada:
//   responde «(simulado) <comando>».
// - contesta «listo: <mensaje>» y un `result` con costo acumulado (como el CLI real).
// `initialize` contesta como el CLI real: su versión (FAKE_CLAUDE_VERSION, 2.1.999 si no) y a qué modelo
// apunta cada alias (`models`); el `init` de cada turno trae `claude_code_version`.
// Un `control_request` de interrupción corta el turno en curso. Simula también el trabajo de fondo
// (pasos con `background: true`; ver «Trabajo de fondo» abajo) y `stop_task`.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const VERSION = process.env.FAKE_CLAUDE_VERSION || "2.1.999";
const MODELS = [
  { value: "default", resolvedModel: "claude-opus-5-5" },
  { value: "opus", resolvedModel: "claude-opus-5-5" },
  { value: "claude-fable-5-2", resolvedModel: "claude-fable-5-2" },
  { value: "sonnet", resolvedModel: "claude-sonnet-5-5" },
  { value: "haiku", resolvedModel: "claude-haiku-5-5" },
  { value: "fable", resolvedModel: "claude-fable-5-2" },
];
// Con qué se lanzó (para las pruebas: qué configuración de Claude Code carga Pilas).
if (process.env.FAKE_CLAUDE_ARGS_LOG) appendFileSync(process.env.FAKE_CLAUDE_ARGS_LOG, `${JSON.stringify({ args, claudeMdEnv: process.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD ?? null })}\n`);
const at = args.indexOf("--settings");
const settings = at >= 0 ? JSON.parse(readFileSync(args[at + 1], "utf8")) : {};
const dontAsk = args[args.indexOf("--permission-mode") + 1] === "dontAsk";
const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
const session = resume ?? `fake-${process.pid}`;
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
let cost = 0;
let n = 0;
let interrupted = false;

function hook(event, input) {
  let decision = null;
  let reason = "";
  if (process.env.FAKE_CLAUDE_NO_HOOKS === "1") return { decision: "allow", reason: "" }; // como si el hook no corriera
  for (const group of settings.hooks?.[event] ?? []) {
    if (!new RegExp(`^(${group.matcher === "*" ? ".*" : group.matcher})$`).test(input.tool_name)) continue;
    for (const h of group.hooks ?? []) {
      const r = spawnSync(h.command, { shell: true, input: JSON.stringify(input), encoding: "utf8", timeout: (h.timeout ?? 60) * 1000, windowsHide: true, env: process.env });
      if (r.status === 2) return { decision: "deny", reason: r.stderr };
      try {
        const o = JSON.parse(r.stdout || "{}").hookSpecificOutput;
        if (o?.permissionDecision) {
          decision = o.permissionDecision;
          reason = o.permissionDecisionReason ?? "";
        }
      } catch {
        /* sin JSON */
      }
    }
  }
  return { decision, reason };
}

/** Una herramienta como el CLI: el bloque `tool_use`, el hook PreToolUse y, si pasa, la ejecución
 *  simulada. `parent`: la llamada `Agent` de un subagente (sus eventos llevan `parent_tool_use_id`). */
function tool(step, id, mid, parent = null) {
  const tool_input =
    step.tool === "Bash"
      ? { command: step.command, ...(step.background ? { description: step.description ?? step.command, run_in_background: true } : {}) }
      : step.tool === "Agent"
        ? { description: step.description, prompt: step.prompt ?? step.description, subagent_type: "general-purpose", ...(step.background ? { run_in_background: true } : {}) }
        : step.tool === "Edit"
          ? { file_path: step.file_path, old_string: step.old_string, new_string: step.new_string }
          : { file_path: step.file_path, content: step.content };
  if (!parent) out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_start", message: { id: mid } } });
  out({ type: "assistant", session_id: session, parent_tool_use_id: parent, message: { id: mid, content: [{ type: "tool_use", id, name: step.tool, input: tool_input }] } });
  if (!parent) out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_stop" } });
  const base = { session_id: session, cwd: process.cwd(), tool_name: step.tool, tool_input, tool_use_id: id };
  const pre = hook("PreToolUse", { ...base, hook_event_name: "PreToolUse" });
  let result;
  let isError = false;
  if (pre.decision === "deny" || (dontAsk && pre.decision !== "allow")) {
    result = `PreToolUse:${step.tool} hook error: ${pre.reason || "denegado"}`;
    isError = true;
  } else if (step.tool === "Bash" && step.background) {
    const task = startTask("local_bash", step, id);
    result = `Command running in background with ID: ${task}. Output is being written to: ${tasks.get(task).outFile}. You will be notified when it completes.`;
  } else if (step.tool === "Agent" && step.background) {
    const task = startTask("local_agent", step, id);
    result = `Async agent launched successfully. agentId: ${task}`;
  } else if (step.tool === "Bash") {
    result = `(simulado) ${step.command}`;
  } else if (step.tool === "Agent") {
    result = "(subagente simulado)";
  } else {
    if (step.tool === "Edit") writeFileSync(step.file_path, readFileSync(step.file_path, "utf8").replace(step.old_string, step.new_string));
    else writeFileSync(step.file_path, step.content);
    result = "ok";
    hook("PostToolUse", { ...base, hook_event_name: "PostToolUse", tool_response: { success: true } });
  }
  out({ type: "user", session_id: session, parent_tool_use_id: parent, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }] } });
}

/** Texto final y `result` (con el costo acumulado del proceso, como el CLI real). */
function reply(text, mid) {
  out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_start", message: { id: mid, usage: { input_tokens: 100, cache_read_input_tokens: 50 } } } });
  out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  out({ type: "assistant", session_id: session, parent_tool_use_id: null, message: { id: mid, content: [{ type: "text", text }] } });
  out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: 7 } } });
  out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_stop" } });
  cost += 0.01;
  out({ type: "result", subtype: "success", is_error: false, result: text, session_id: session, num_turns: 1, total_cost_usd: cost, usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 0, output_tokens: 7 } });
}

function turn(text) {
  n++;
  interrupted = false;
  out({ type: "system", subtype: "init", session_id: session, model: "claude-falso", claude_code_version: VERSION });
  const plan = JSON.parse(process.env.FAKE_CLAUDE_PLAN || "[]");
  for (const [i, step] of plan.entries()) {
    if (interrupted) break;
    tool(step, `toolu_${n}_${i + 1}`, `msg_${n}_${i + 1}`);
  }
  reply(`listo: ${text.slice(0, 60)}`, `msg_${n}_fin`);
}

// ─── Trabajo de fondo (Bash/Agent con run_in_background), como Claude Code 2.1.3xx ───
// Al lanzarlo: background_tasks_changed + task_started; el subagente corre sus `steps` (con
// parent_tool_use_id, pasando por el hook) tras `ms`; al terminar: task_updated + task_notification +
// background_tasks_changed y, salvo FAKE_CLAUDE_AUTO=0, un turno que el CLI abre solo (init → texto →
// result). `stop_task` lo detiene (FAKE_CLAUDE_IGNORE_STOP=1: no puede).
const tasks = new Map();
let taskSeq = 0;
let autoSeq = 0;
const liveList = () => [...tasks.entries()].map(([task_id, t]) => ({ task_id, task_type: t.type, description: t.description }));

function startTask(type, step, toolUseId) {
  const id = `${type === "local_bash" ? "b" : "a"}${++taskSeq}_${process.pid}`;
  const description = step.description ?? step.command ?? "tarea";
  const outFile = join(process.env.FAKE_CLAUDE_TMP || tmpdir(), `fake-claude-${id}.output`);
  writeFileSync(outFile, type === "local_bash" ? `${step.output ?? `(salida simulada) ${step.command}`}\n` : "");
  const t = { type, description, toolUseId, outFile, step, timer: null };
  tasks.set(id, t);
  out({ type: "system", subtype: "background_tasks_changed", tasks: liveList(), session_id: session });
  out({ type: "system", subtype: "task_started", task_id: id, tool_use_id: toolUseId, description, is_backgrounded: true, task_type: type, ...(type === "local_agent" ? { subagent_type: "general-purpose" } : {}), session_id: session });
  t.timer = setTimeout(() => {
    if (type === "local_agent") {
      for (const [i, s] of (step.steps ?? []).entries()) {
        if (!tasks.has(id)) return;
        tool(s, `toolu_${id}_${i + 1}`, `msg_${id}_${i + 1}`, toolUseId);
        out({ type: "system", subtype: "task_progress", task_id: id, tool_use_id: toolUseId, description: `paso ${i + 1}`, usage: { total_tokens: 1000 * (i + 1), tool_uses: i + 1, duration_ms: 100 * (i + 1) }, session_id: session });
      }
      out({ type: "assistant", session_id: session, parent_tool_use_id: toolUseId, message: { id: `msg_${id}_fin`, content: [{ type: "text", text: `hecho: ${description}` }] } });
    }
    finishTask(id, "completed");
  }, step.ms ?? 300);
  return id;
}

function finishTask(id, status) {
  const t = tasks.get(id);
  if (!t) return;
  clearTimeout(t.timer);
  tasks.delete(id);
  out({ type: "system", subtype: "task_updated", task_id: id, patch: { status: status === "stopped" ? "killed" : status, end_time: Date.now() }, session_id: session });
  out({ type: "system", subtype: "task_notification", task_id: id, tool_use_id: t.toolUseId, status, output_file: t.outFile, summary: t.description, session_id: session });
  out({ type: "system", subtype: "background_tasks_changed", tasks: liveList(), session_id: session });
  if (status !== "completed" || process.env.FAKE_CLAUDE_AUTO === "0") return;
  // El CLI abre un turno solo para contar que terminó (con las herramientas de `then`).
  const k = ++autoSeq;
  out({ type: "system", subtype: "init", session_id: session, model: "claude-falso", claude_code_version: VERSION });
  for (const [i, s] of (t.step.then ?? []).entries()) tool(s, `toolu_auto${k}_${i + 1}`, `msg_auto${k}_${i + 1}`);
  reply(`terminó: ${t.description}`, `msg_auto${k}_fin`);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, `${line}\n`);
  if (m.type === "control_request") {
    const ok = (response = {}) => out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
    const fail = (error) => out({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error } });
    const sub = m.request?.subtype;
    if (sub === "initialize") return ok({ commands: [], claude_code_version: VERSION, models: MODELS });
    if (sub === "stop_task") {
      if (process.env.FAKE_CLAUDE_IGNORE_STOP === "1") return fail("StopTask: no se pudo");
      if (!tasks.has(m.request.task_id)) return fail(`StopTask: no existe ${m.request.task_id}`);
      finishTask(m.request.task_id, "stopped");
      return ok();
    }
    interrupted = true;
    return ok();
  }
  if (m.type === "user") turn(typeof m.message.content === "string" ? m.message.content : JSON.stringify(m.message.content));
});
