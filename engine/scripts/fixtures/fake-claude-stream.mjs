// Claude Code falso en modo conversación (`claude -p --input-format stream-json --output-format
// stream-json --include-partial-messages`), para probar engine/workers/claude-rpc.ts sin gastar:
// PILAS_CLAUDE_BIN apunta aquí. Por cada mensaje del usuario que llega por stdin:
// - corre los pasos de FAKE_CLAUDE_PLAN (JSON: [{tool: "Bash", command} | {tool: "Write", file_path,
//   content} | {tool: "Edit", file_path, old_string, new_string}]) pasando por los hooks PreToolUse /
//   PostToolUse de --settings como Claude Code: respeta `permissionDecision` (allow / deny) y, con
//   `--permission-mode dontAsk`, sin «allow» explícito la herramienta NO corre. Bash no ejecuta nada:
//   responde «(simulado) <comando>». `{tool: "compact"}`: se llenó y resume lo anterior.
// - contesta «listo: <mensaje>» y un `result` con costo acumulado (como el CLI real).
// Lo que le escriben mientras trabaja, como el CLI real (visto en 2.1.319 y 2.1.354): lo lee al acabar el paso en que va y UN
// `result` contesta todo lo que leyó (`user_message_uuids`); si ya redactaba su respuesta, todo lo que esperaba abre otro turno.
// Con `--replay-user-messages` repite cada mensaje al leerlo (`isReplay` y su `uuid`). `cancel_async_message` saca de la fila lo
// que no ha leído; `interrupt` corta el turno (su `result` va con error) y sigue con lo que quede en la fila.
// FAKE_CLAUDE_OLD=1: un CLI viejo (no conoce esa opción ni `cancel_async_message`; atiende de uno en uno y no dice qué contestó).
// FAKE_CLAUDE_DEAF=1: no hace caso de ninguna orden. FAKE_CLAUDE_REPLY_MS: lo que tarda en redactar. Un Bash con `ms` tarda eso y
// con `dies` el CLI se muere ahí; un paso con `once` solo corre en el primer turno de la conversación.
// `initialize` contesta como el CLI real: su versión (FAKE_CLAUDE_VERSION, 2.1.999 si no) y a qué modelo
// apunta cada alias (`models`); el `init` de cada turno trae `claude_code_version`.
// Simula también el trabajo de fondo (pasos con `background: true`; ver «Trabajo de fondo» abajo) y `stop_task`.
// MCP: arranca los servidores de `--mcp-config` (stdio) como el CLI y un paso `{tool: "mcp__<servidor>__
// <herramienta>", input}` pasa por el hook y llama `tools/call` (con `_meta["claudecode/toolUseId"]`);
// interrumpir cancela la llamada (`notifications/cancelled`). FAKE_CLAUDE_MCP_LOG: lo que listó cada servidor.
// Skills: los de `--plugin-dir` salen en `skills` del `init` como `<plugin>:<nombre>` (FAKE_CLAUDE_NO_PLUGINS=1: un CLI
// que no los acepta) y `{tool: "Skill", skill}` carga uno (contesta «Launching skill: …», o que no lo conoce).
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const OLD = process.env.FAKE_CLAUDE_OLD === "1";
const REPLAY = args.includes("--replay-user-messages");
if (OLD && REPLAY) {
  process.stderr.write("error: unknown option '--replay-user-messages'\n");
  process.exit(1);
}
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
if (process.env.FAKE_CLAUDE_ARGS_LOG) appendFileSync(process.env.FAKE_CLAUDE_ARGS_LOG, `${JSON.stringify({ args, claudeMdEnv: process.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD ?? null, autoMemoryOff: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? null })}\n`);
const at = args.indexOf("--settings");
const settings = at >= 0 ? JSON.parse(readFileSync(args[at + 1], "utf8")) : {};
const dontAsk = args[args.indexOf("--permission-mode") + 1] === "dontAsk";
const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : null;
const session = (args.includes("--fork-session") ? null : resume) ?? `fake-${process.pid}`;
if (process.env.FAKE_CLAUDE_NO_FORK && args.includes("--fork-session")) {
  process.stderr.write("No message found with message.uuid of: x\n");
  process.exit(1);
}
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
// FAKE_CLAUDE_GONE=<sesión>: ya la borró (así contesta el CLI real, y sale).
if (resume && resume === process.env.FAKE_CLAUDE_GONE) {
  out({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: resume, total_cost_usd: 0, usage: {}, modelUsage: {}, errors: [`No conversation found with session ID: ${resume}`], startup_failure_reason: "resume_target_not_found" });
  process.exit(1);
}
const plugin = args.includes("--plugin-dir") && process.env.FAKE_CLAUDE_NO_PLUGINS !== "1" ? args[args.indexOf("--plugin-dir") + 1] : null;
const pluginName = plugin ? JSON.parse(readFileSync(join(plugin, ".claude-plugin", "plugin.json"), "utf8")).name : "";
const skills = ["verify", ...(plugin ? readdirSync(join(plugin, "skills")).filter((d) => existsSync(join(plugin, "skills", d, "SKILL.md"))).map((d) => `${pluginName}:${d}`) : [])];
let cost = 0;
let n = 0;
/** Lo que le escribieron y aún no lee, en orden. */
const inbox = [];
/** Lo de fondo que terminó: cada aviso abre un turno solo. */
const notices = [];
/** El turno que corre: qué mensajes ha leído, si lo cortaron y la promesa que se cumple al cortarlo. */
let running = null;
const orCut = (promise) => (running ? Promise.race([promise, running.promise]) : promise);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Lo que deja una herramienta que cortaste. */
const CUT = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

// ─── MCP (stdio, JSON-RPC por renglón) ───
const mcp = new Map();
const mcpAt = args.indexOf("--mcp-config");
if (mcpAt >= 0) {
  const raw = args[mcpAt + 1];
  const conf = JSON.parse(raw.trim().startsWith("{") ? raw : readFileSync(raw, "utf8"));
  for (const [name, def] of Object.entries(conf.mcpServers ?? {})) {
    const c = spawn(def.command, def.args ?? [], { env: { ...process.env, ...(def.env ?? {}) }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    const server = { c, seq: 0, waiting: new Map(), ready: null };
    createInterface({ input: c.stdout }).on("line", (l) => {
      let m;
      try {
        m = JSON.parse(l);
      } catch {
        return;
      }
      server.waiting.get(m.id)?.(m);
      server.waiting.delete(m.id);
    });
    server.call = (method, params) =>
      new Promise((resolve) => {
        const id = ++server.seq;
        server.waiting.set(id, resolve);
        c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        server.last = id;
      });
    server.notify = (method, params) => c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    server.ready = (async () => {
      await server.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
      server.notify("notifications/initialized", {});
      const list = await server.call("tools/list", {});
      if (process.env.FAKE_CLAUDE_MCP_LOG) appendFileSync(process.env.FAKE_CLAUDE_MCP_LOG, `${JSON.stringify({ server: name, tools: list.result?.tools ?? [] })}\n`);
    })();
    mcp.set(name, server);
  }
}

/** Corre un hook sin dejar de leer la entrada: mientras esperas para dar un permiso puedes escribir o detener. */
const run = (command, input) =>
  new Promise((resolve) => {
    const c = spawn(command, { shell: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: process.env });
    const r = { stdout: "", stderr: "" };
    c.stdout.on("data", (d) => (r.stdout += d));
    c.stderr.on("data", (d) => (r.stderr += d));
    c.on("close", (status) => resolve({ ...r, status }));
    c.stdin.on("error", () => undefined);
    c.stdin.end(input);
  });

async function hook(event, input) {
  let decision = null;
  let reason = "";
  if (process.env.FAKE_CLAUDE_NO_HOOKS === "1") return { decision: "allow", reason: "" }; // como si el hook no corriera
  for (const group of settings.hooks?.[event] ?? []) {
    if (!new RegExp(`^(${group.matcher === "*" ? ".*" : group.matcher})$`).test(input.tool_name)) continue;
    for (const h of group.hooks ?? []) {
      const r = await run(h.command, JSON.stringify(input));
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
async function tool(step, id, mid, parent = null) {
  const tool_input = step.tool.startsWith("mcp__")
    ? step.input
    : step.tool === "Skill"
      ? { skill: step.skill }
    : step.tool === "Bash"
      ? { command: step.command, ...(step.background ? { description: step.description ?? step.command, run_in_background: true } : {}) }
      : step.tool === "Agent"
        ? { description: step.description, prompt: step.prompt ?? step.description, subagent_type: "general-purpose", ...(step.background ? { run_in_background: true } : {}) }
        : step.tool === "Edit"
          ? { file_path: step.file_path, old_string: step.old_string, new_string: step.new_string }
          : { file_path: step.file_path, content: step.content };
  if (step.tool.startsWith("mcp__") && !parent) return mcpTool(step, id, mid, tool_input);
  if (!parent) out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_start", message: { id: mid } } });
  out({ type: "assistant", session_id: session, parent_tool_use_id: parent, message: { id: mid, content: [{ type: "tool_use", id, name: step.tool, input: tool_input }] } });
  if (!parent) out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_stop" } });
  const base = { session_id: session, cwd: process.cwd(), tool_name: step.tool, tool_input, tool_use_id: id };
  const until = parent ? (x) => x : orCut; // interrumpir no toca lo de fondo
  const pre = await until(hook("PreToolUse", { ...base, hook_event_name: "PreToolUse" }));
  let result;
  let isError = false;
  if (!pre) {
    result = CUT;
    isError = true;
  } else if (pre.decision === "deny" || (dontAsk && pre.decision !== "allow")) {
    result = `PreToolUse:${step.tool} hook error: ${pre.reason || "denegado"}`;
    isError = true;
  } else if (step.tool === "Bash" && step.background) {
    const task = startTask("local_bash", step, id);
    result = `Command running in background with ID: ${task}. Output is being written to: ${tasks.get(task).outFile}. You will be notified when it completes.`;
  } else if (step.tool === "Agent" && step.background) {
    const task = startTask("local_agent", step, id);
    result = `Async agent launched successfully. agentId: ${task}`;
  } else if (step.tool === "Bash") {
    if (step.ms) await until(sleep(step.ms));
    if (step.dies) process.exit(1);
    isError = !parent && running?.cut === true;
    result = isError ? CUT : `(simulado) ${step.command}`;
  } else if (step.tool === "Skill") {
    isError = !skills.includes(step.skill);
    result = isError ? `Unknown skill: ${step.skill}` : `Launching skill: ${step.skill}`;
  } else if (step.tool === "Agent") {
    result = "(subagente simulado)";
  } else {
    if (step.tool === "Edit") writeFileSync(step.file_path, readFileSync(step.file_path, "utf8").replace(step.old_string, step.new_string));
    else writeFileSync(step.file_path, step.content);
    result = "ok";
    await hook("PostToolUse", { ...base, hook_event_name: "PostToolUse", tool_response: { success: true } });
  }
  out({ type: "user", session_id: session, parent_tool_use_id: parent, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }] } });
}

/** Una herramienta MCP: el bloque `tool_use`, el hook y, si pasa, `tools/call` al servidor (espera). */
async function mcpTool(step, id, mid, tool_input) {
  const [, serverName, toolName] = step.tool.split("__");
  out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_start", message: { id: mid } } });
  out({ type: "assistant", session_id: session, parent_tool_use_id: null, message: { id: mid, content: [{ type: "tool_use", id, name: step.tool, input: tool_input }] } });
  out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_stop" } });
  const pre = await orCut(hook("PreToolUse", { session_id: session, cwd: process.cwd(), tool_name: step.tool, tool_input, tool_use_id: id, hook_event_name: "PreToolUse" }));
  let result;
  let isError = false;
  const server = mcp.get(serverName);
  if (!pre) {
    result = CUT;
    isError = true;
  } else if (pre.decision === "deny" || (dontAsk && pre.decision !== "allow")) {
    result = `PreToolUse:${step.tool} hook error: ${pre.reason || "denegado"}`;
    isError = true;
  } else if (!server) {
    result = `No such tool available: ${step.tool}`;
    isError = true;
  } else {
    await server.ready;
    // FAKE_CLAUDE_MCP_NO_META=1: sin `_meta` (el trabajador lo empata por lo que pasó por el hook).
    const meta = process.env.FAKE_CLAUDE_MCP_NO_META === "1" ? {} : { _meta: { "claudecode/toolUseId": id } };
    const call = server.call("tools/call", { name: toolName, arguments: tool_input, ...meta });
    const requestId = server.last;
    const r = await orCut(call);
    if (!r) {
      server.notify("notifications/cancelled", { requestId, reason: "interrupted" });
      result = CUT;
      isError = true;
    } else {
      result = (r.result?.content ?? []).map((b) => b.text ?? "").join("");
      isError = r.result?.isError === true || !!r.error;
      if (r.error) result = r.error.message;
    }
  }
  out({ type: "user", session_id: session, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }] } });
}

/** Repite un mensaje cuando lo lee. Si abrió su turno junto con otros, el último trae el texto de todos. */
const echo = (m, content = m.content) => REPLAY && out({ type: "user", session_id: session, parent_tool_use_id: null, uuid: m.uuid, isReplay: true, message: { role: "user", content } });

/** Texto final y `result` (con el costo acumulado del proceso, como el CLI real). `origin`: el turno que abrió solo. */
async function reply(text, mid, origin) {
  const event = (event) => out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event });
  if (!running.cut) {
    event({ type: "message_start", message: { id: mid, model: "claude-falso-1", usage: { input_tokens: 100, cache_read_input_tokens: 50 } } });
    event({ type: "content_block_delta", delta: { type: "text_delta", text } });
    if (process.env.FAKE_CLAUDE_REPLY_MS) await orCut(sleep(Number(process.env.FAKE_CLAUDE_REPLY_MS)));
  }
  const { cut, read } = running;
  if (cut) out({ type: "user", session_id: session, parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
  else {
    out({ type: "assistant", uuid: `uuid-${mid}`, session_id: session, parent_tool_use_id: null, message: { id: mid, content: [{ type: "text", text }] } });
    event({ type: "message_delta", usage: { output_tokens: 7 } });
    event({ type: "message_stop" });
    cost += 0.01;
  }
  const answered = OLD ? {} : { ...(read.length ? { user_message_uuids: read.map((m) => m.uuid) } : {}), ...(origin ? { origin } : {}) };
  out({ type: "result", ...(cut ? { subtype: "error_during_execution", is_error: true } : { subtype: "success", is_error: false, result: text }), ...answered, session_id: session, num_turns: 1, total_cost_usd: cost, usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 0, output_tokens: 7 }, modelUsage: { "claude-chico": { contextWindow: 200_000 }, "claude-falso-1[1m]": { contextWindow: 1_000_000 } } });
}

/** Un turno: el de lo que le escribiste (`read`) o el que abre solo al terminar algo de fondo (`task`). */
async function turn(read, task) {
  const k = task ? `auto${++autoSeq}` : ++n;
  running = { read, cut: false, ...Promise.withResolvers() };
  const asked = () => read.map((m) => m.text).join("\n");
  for (const m of read.slice(0, -1)) echo(m);
  out({ type: "system", subtype: "init", session_id: session, model: "claude-falso", claude_code_version: VERSION, skills });
  if (read.length) echo(read.at(-1), read.length > 1 ? asked() : undefined);
  const plan = task ? (task.step.then ?? []) : JSON.parse(process.env.FAKE_CLAUDE_PLAN || "[]");
  for (const [i, step] of plan.entries()) {
    if (running.cut) break;
    if (step.once && (k !== 1 || resume)) continue;
    if (step.tool === "compact") {
      // Se llenó: como el CLI real (visto en 2.1.3xx con /compact).
      out({ type: "system", subtype: "status", status: "compacting", session_id: session });
      out({ type: "system", subtype: "status", status: null, compact_result: "success", session_id: session });
      out({ type: "system", subtype: "compact_boundary", session_id: session, compact_metadata: { trigger: "auto", pre_tokens: 967_817, post_tokens: 177_496 } });
      continue;
    }
    // Como el CLI: no puede llamar una herramienta MCP que su servidor aún no le ha dicho que tiene.
    if (step.tool?.startsWith("mcp__")) await mcp.get(step.tool.split("__")[1])?.ready;
    await tool(step, `toolu_${k}_${i + 1}`, `msg_${k}_${i + 1}`);
    if (OLD || running.cut) continue;
    for (const m of inbox.splice(0)) {
      read.push(m);
      echo(m);
    }
  }
  const text = [task ? `terminó: ${task.description}` : "", read.length ? `listo: ${asked().slice(0, 20_000)}` : ""].filter(Boolean).join(" · ");
  await reply(text, `msg_${k}_fin`, task && { kind: "task-notification" });
  running = null;
}
/** Un turno tras otro mientras haya algo esperando. */
async function work() {
  if (running) return;
  while (inbox.length || notices.length) await (inbox.length ? turn(OLD ? [inbox.shift()] : inbox.splice(0)) : turn([], notices.shift()));
}

// ─── Trabajo de fondo (Bash/Agent con run_in_background), como Claude Code 2.1.3xx ───
// Al lanzarlo: background_tasks_changed + task_started; el subagente corre sus `steps` (con
// parent_tool_use_id, pasando por el hook) tras `ms`; al terminar: task_updated + task_notification +
// background_tasks_changed y, salvo FAKE_CLAUDE_AUTO=0, un turno que el CLI abre solo (init → texto →
// result). `stop_task` lo detiene (FAKE_CLAUDE_IGNORE_STOP=1: no puede; FAKE_CLAUDE_HANG_STOP=1: ni contesta,
// como un CLI trabado). Un comando con `grow: [renglones]` escribe uno cada 300 ms mientras corre.
const tasks = new Map();
let taskSeq = 0;
let autoSeq = 0;
const liveList = () => [...tasks.entries()].map(([task_id, t]) => ({ task_id, task_type: t.type, description: t.description }));

function startTask(type, step, toolUseId) {
  const id = `${type === "local_bash" ? "b" : "a"}${++taskSeq}_${process.pid}`;
  const description = step.description ?? step.command ?? "tarea";
  const outFile = join(process.env.FAKE_CLAUDE_TMP || tmpdir(), `fake-claude-${id}.output`);
  writeFileSync(outFile, type === "local_bash" ? `${step.output ?? `(salida simulada) ${step.command}`}\n` : "");
  for (const [i, l] of (type === "local_bash" ? (step.grow ?? []) : []).entries()) setTimeout(() => tasks.has(id) && appendFileSync(outFile, `${l}\n`), 300 * (i + 1));
  const t = { type, description, toolUseId, outFile, step, timer: null };
  tasks.set(id, t);
  out({ type: "system", subtype: "background_tasks_changed", tasks: liveList(), session_id: session });
  out({ type: "system", subtype: "task_started", task_id: id, tool_use_id: toolUseId, description, is_backgrounded: true, task_type: type, ...(type === "local_agent" ? { subagent_type: "general-purpose" } : {}), session_id: session });
  t.timer = setTimeout(async () => {
    if (type === "local_agent") {
      for (const [i, s] of (step.steps ?? []).entries()) {
        if (!tasks.has(id)) return;
        await tool(s, `toolu_${id}_${i + 1}`, `msg_${id}_${i + 1}`, toolUseId);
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
  notices.push(t);
  void work();
}

// Como el CLI: sin stdin, cierra sus servidores MCP y sale.
process.stdin.on("end", () => {
  for (const sv of mcp.values()) sv.c.stdin.end();
  if (mcp.size) setTimeout(() => process.exit(0), 300);
});
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, `${line}\n`);
  if (m.type === "control_request") {
    const ok = (response = {}) => out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
    const fail = (error) => out({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error } });
    const sub = m.request?.subtype;
    if (process.env.FAKE_CLAUDE_DEAF === "1") return;
    if (sub === "initialize") return ok({ commands: [], claude_code_version: VERSION, models: MODELS });
    if (sub === "stop_task") {
      if (process.env.FAKE_CLAUDE_HANG_STOP === "1") return;
      if (process.env.FAKE_CLAUDE_IGNORE_STOP === "1") return fail("StopTask: no se pudo");
      if (!tasks.has(m.request.task_id)) return fail(`StopTask: no existe ${m.request.task_id}`);
      finishTask(m.request.task_id, "stopped");
      return ok();
    }
    if (sub === "cancel_async_message" && !OLD) {
      const at = inbox.findIndex((x) => x.uuid === m.request.message_uuid);
      if (at >= 0) inbox.splice(at, 1);
      return ok({ cancelled: at >= 0 });
    }
    if (sub !== "interrupt") return fail(`Unsupported control request subtype: ${sub}`);
    ok({ still_queued: inbox.map((x) => x.uuid) });
    if (running) (running.cut = true), running.resolve();
    return;
  }
  if (m.type === "user") {
    // Con bloques (imágenes, notas de la memoria), contesta a lo que escribiste: el primer texto.
    const content = m.message.content;
    const text = typeof content === "string" ? content : (process.env.FAKE_CLAUDE_FIRST_TEXT === "1" && content.find((b) => b.type === "text")?.text) || JSON.stringify(content);
    inbox.push({ uuid: m.uuid, content, text });
    void work();
  }
});
