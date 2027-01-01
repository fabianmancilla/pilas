// Codex CLI falso (`codex exec --json …` y `codex exec resume … <hilo> -`), para probar
// engine/workers/codex-rpc.ts sin gastar: PILAS_CODEX_BIN apunta aquí. Imita lo que hace codex-cli 0.147
// (probado a mano contra el real, ver engine/lib/codex-policy.ts):
// - Lee el mensaje de stdin; anota sus argumentos en FAKE_CODEX_ARGS_LOG (un JSON por renglón).
// - Corre los hooks de `-c hooks.<Evento>=[…]` como Codex: SessionStart al empezar; PreToolUse antes de
//   cada herramienta (un «deny» hace que NO corra y que no salga ningún evento de ella, como el real);
//   PostToolUse después de cada parche. Con FAKE_CODEX_NO_HOOKS=1, como si los hooks no se cargaran.
// - Pasos de FAKE_CODEX_PLAN (JSON): {tool: "Bash", command} | {tool: "apply_patch", patch} |
//   {tool: "sleep", ms} (lanza un hijo que duerme y anota su pid en FAKE_CODEX_PIDFILE; con `dies`, Codex se muere al
//   acabar) | {tool: "web_search", query} (la hace OpenAI: no pasa por el hook). `once`: solo en el primer mensaje del hilo.
//   Con `sandbox_mode="read-only"` los parches se rechazan (sin evento, como el real).
// - {tool: "mcp__<servidor>__<herramienta>", input}: llama al servidor de `-c mcp_servers.<servidor>.*`. Como el
//   real, los arranca todos y les pide sus herramientas antes del primer paso.
//   Sin `default_tools_approval_mode="approve"` se cancela sola, como el real con `approval_policy = never`.
// - Contesta «listo: <mensaje>» y `turn.completed` con el uso ACUMULADO del hilo (+100 de entrada,
//   40 de caché y 10 de salida por turno), como el real.
// - `--image`: como el real (ver abajo); FAKE_CODEX_IMAGES_LOG anota lo que recibió.
// - FAKE_CODEX_FAIL=login: sin sesión (mensaje a stderr, código 1). FAKE_CODEX_FAIL=api: error de la API.
// - FAKE_CODEX_ASLEEP=<archivo>: mientras exista, no abre el hilo. FAKE_CODEX_PROMPTS_LOG anota lo que recibió, ya abierto.
// - FAKE_CODEX_STRAY=1: al abrir el hilo deja suelto un proceso (sin padre y en otro grupo) que se queda con su salida: matar a
//   Codex no la cierra.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const args = process.argv.slice(2);
if (process.env.FAKE_CODEX_ARGS_LOG) appendFileSync(process.env.FAKE_CODEX_ARGS_LOG, `${JSON.stringify(args)}\n`);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (process.env.FAKE_CODEX_FAIL === "login") {
  process.stderr.write("Error: Not logged in. Run `codex login` to sign in.\n");
  process.exit(1);
}

const configs = [];
for (let i = 0; i < args.length; i++) if (args[i] === "-c") configs.push(args[++i]);
const conf = (key) => configs.find((c) => c.startsWith(`${key}=`))?.slice(key.length + 1);
const sandbox = JSON.parse(conf("sandbox_mode") ?? '"read-only"');
const hooks = {};
for (const c of configs) {
  const m = /^hooks\.(\w+)=/.exec(c);
  if (!m) continue;
  const matcher = /matcher="([^"]*)"/.exec(c)?.[1] ?? "*";
  const commands = [...c.matchAll(/command=("(?:[^"\\]|\\.)*")/g)].map((x) => JSON.parse(x[1]));
  hooks[m[1]] = { matcher, commands };
}
const resume = args[1] === "resume";
// `--image <archivo>...` como el real (clap, varios valores): se come lo que siga hasta la siguiente
// opción, también el `-` del stdin. FAKE_CODEX_IMAGES_LOG: qué imágenes recibió y si existían al correr.
const images = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] !== "--image" && args[i] !== "-i") continue;
  while (i + 1 < args.length && !(args[i + 1].startsWith("-") && args[i + 1] !== "-")) images.push(args[++i]);
}
if (images.includes("-")) {
  process.stderr.write("Error: image not found: -\n");
  process.exit(1);
}
if (process.env.FAKE_CODEX_IMAGES_LOG) {
  const seen = images.map((p) => ({ path: p, data: existsSync(p) ? readFileSync(p).toString("base64") : null }));
  appendFileSync(process.env.FAKE_CODEX_IMAGES_LOG, `${JSON.stringify(seen)}\n`);
}
const thread = resume ? args[args.length - 2] : `fake-thread-${process.pid}-${Date.now()}`;
const cwd = process.cwd();

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;

function runHook(event, input) {
  if (process.env.FAKE_CODEX_NO_HOOKS === "1") return {};
  const h = hooks[event];
  if (!h) return {};
  const re = new RegExp(`^(${h.matcher === "*" ? ".*" : h.matcher})$`);
  if (input.tool_name && !re.test(input.tool_name)) return {};
  let decision = {};
  for (const command of h.commands) {
    // Como Codex: `$SHELL -lc` en Unix y `cmd /C` en Windows (Node con shell: true hace lo mismo).
    const r = spawnSync(command, { shell: true, input: JSON.stringify({ session_id: thread, cwd, hook_event_name: event, ...input }), encoding: "utf8", env: process.env, windowsHide: true });
    if (r.status === 2) decision = { deny: r.stderr };
    try {
      const o = JSON.parse(r.stdout || "{}").hookSpecificOutput;
      if (o?.permissionDecision === "deny") decision = { deny: o.permissionDecisionReason ?? "" };
    } catch {
      /* sin JSON = sigue */
    }
  }
  return decision;
}

while (process.env.FAKE_CODEX_ASLEEP && existsSync(process.env.FAKE_CODEX_ASLEEP)) await new Promise((r) => setTimeout(r, 50));
if (process.env.FAKE_CODEX_PROMPTS_LOG) appendFileSync(process.env.FAKE_CODEX_PROMPTS_LOG, `${JSON.stringify(prompt + " [image]".repeat(images.length))}\n`);
out({ type: "thread.started", thread_id: thread });
out({ type: "item.completed", item: { id: "item_0", type: "error", message: "`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation." } });
out({ type: "turn.started" });
runHook("SessionStart", { source: resume ? "resume" : "startup" });

if (process.env.FAKE_CODEX_FAIL === "api") {
  const message = JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", message: "The 'x' model is not supported when using Codex with a ChatGPT account." } });
  out({ type: "error", message });
  out({ type: "turn.failed", error: { message } });
  process.exit(1);
}

/** Un servidor MCP, como el real: arranca con la conversación y solo ve las variables de `env_vars`. */
async function mcpServer(server) {
  const of = (k) => conf(`mcp_servers.${server}.${k}`);
  const { PATH, HOME, SystemRoot } = process.env;
  const env = Object.fromEntries([["PATH", PATH], ["HOME", HOME], ["SystemRoot", SystemRoot], ...JSON.parse(of("env_vars") ?? "[]").map((k) => [k, process.env[k]])].filter(([, v]) => v !== undefined));
  const c = spawn(JSON.parse(of("command")), JSON.parse(of("args") ?? "[]"), { env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const waiting = new Map();
  let buf = "";
  c.stdout.setEncoding("utf8");
  c.stdout.on("data", (chunk) => {
    buf += chunk;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(m.id)?.(m);
    }
  });
  let seq = 0;
  const call = (method, params) => new Promise((ok) => (waiting.set(++seq, ok), c.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: seq, method, params })}\n`)));
  await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-codex", version: "0" } });
  const list = await call("tools/list", {});
  if (process.env.FAKE_CODEX_MCP_LOG) appendFileSync(process.env.FAKE_CODEX_MCP_LOG, `${JSON.stringify(list.result.tools)}\n`);
  return { call, close: () => c.stdin.end() };
}
const servers = new Map();
await Promise.all([...new Set(configs.map((c) => /^mcp_servers\.(\w+)\.command=/.exec(c)?.[1]).filter(Boolean))].map(async (n) => servers.set(n, await mcpServer(n))));

async function mcpTool(step, id) {
  const [, server, tool] = step.tool.split("__");
  const of = (k) => conf(`mcp_servers.${server}.${k}`);
  const item = { id, type: "mcp_tool_call", server, tool, arguments: step.input ?? {}, result: null, error: null };
  const d = runHook("PreToolUse", { tool_name: step.tool, tool_input: step.input ?? {}, tool_use_id: `exec-${id}` });
  if (d.deny !== undefined) return;
  out({ type: "item.started", item: { ...item, status: "in_progress" } });
  const fail = (message) => out({ type: "item.completed", item: { ...item, error: { message }, status: "failed" } });
  if (!of("command")) return fail(`unknown MCP server '${server}'`);
  if (of("default_tools_approval_mode") !== '"approve"') return fail("user cancelled MCP tool call");
  const r = await servers.get(server).call("tools/call", { name: tool, arguments: step.input ?? {} });
  out({ type: "item.completed", item: { ...item, result: { content: r.result?.content ?? [], structured_content: null }, error: null, status: r.result?.isError ? "failed" : "completed" } });
}

if (process.env.FAKE_CODEX_STRAY === "1" && !resume) {
  // Fuera de la carpeta de la prueba: Windows no deja borrarla mientras un proceso esté en ella.
  const stray = 'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 12000)"], { detached: true, stdio: ["ignore", "inherit", "ignore"] }).unref()';
  spawnSync(process.execPath, ["-e", stray], { cwd: tmpdir(), stdio: ["ignore", "inherit", "ignore"] });
}

let n = 1;
const plan = JSON.parse(process.env.FAKE_CODEX_PLAN || "[]");
for (const step of plan) {
  if (step.once && resume) continue;
  const id = `item_${n++}`;
  if (step.tool === "web_search") {
    for (const type of ["item.started", "item.completed"]) out({ type, item: { id, type: "web_search", query: step.query } });
    continue;
  }
  if (step.tool.startsWith("mcp__")) {
    await mcpTool(step, id);
    continue;
  }
  const toolName = step.tool === "apply_patch" ? "apply_patch" : "Bash";
  const command = step.tool === "apply_patch" ? step.patch : step.tool === "sleep" ? `sleep ${Math.round(step.ms / 1000)}` : step.command;
  const tool_use_id = `exec-${id}`;
  const d = runHook("PreToolUse", { tool_name: toolName, tool_input: { command }, tool_use_id });
  if (d.deny !== undefined) {
    process.stderr.write(`ERROR codex_core::tools::router: error=Command blocked by PreToolUse hook: ${d.deny}\n`);
    continue;
  }
  if (toolName === "apply_patch") {
    if (sandbox === "read-only") {
      process.stderr.write("ERROR codex_core::tools::router: error=patch rejected: writing is blocked by read-only sandbox\n");
      continue;
    }
    const changes = applyPatch(step.patch);
    out({ type: "item.completed", item: { id, type: "file_change", changes, status: "completed" } });
    runHook("PostToolUse", { tool_name: "apply_patch", tool_input: { command }, tool_response: "ok", tool_use_id });
    continue;
  }
  const shown = `/bin/zsh -lc '${command.replace(/'/g, "'\\''")}'`;
  out({ type: "item.started", item: { id, type: "command_execution", command: shown, aggregated_output: "", exit_code: null, status: "in_progress" } });
  if (step.tool === "sleep") {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
    if (process.env.FAKE_CODEX_PIDFILE) writeFileSync(process.env.FAKE_CODEX_PIDFILE, String(child.pid));
    await new Promise((r) => setTimeout(r, step.ms));
    child.kill();
    if (step.dies) process.exit(1);
  }
  out({ type: "item.completed", item: { id, type: "command_execution", command: shown, aggregated_output: `(simulado) ${command}\n`, exit_code: 0, status: "completed" } });
}

out({ type: "item.completed", item: { id: `item_${n++}`, type: "agent_message", text: `listo: ${prompt.replace(/^<pilas>[\s\S]*?<\/pilas>\s*/, "").trim()}` } });
for (const s of servers.values()) s.close();
const usageFile = join(tmpdir(), `fake-codex-${thread}.json`);
const before = existsSync(usageFile) ? JSON.parse(readFileSync(usageFile, "utf8")) : { input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 0 };
const usage = { input_tokens: before.input_tokens + 100, cached_input_tokens: before.cached_input_tokens + 40, cache_write_input_tokens: 0, output_tokens: before.output_tokens + 10 };
writeFileSync(usageFile, JSON.stringify(usage));
out({ type: "turn.completed", usage });

/** Parche mínimo: Add File (renglones +) y Update File (cada «-x» seguido de «+y» reemplaza x por y). */
function applyPatch(text) {
  const changes = [];
  let file;
  let lines = [];
  const flush = () => {
    if (!file) return;
    const abs = isAbsolute(file.path) ? file.path : resolve(cwd, file.path);
    if (file.kind === "add") writeFileSync(abs, lines.filter((l) => l.startsWith("+")).map((l) => l.slice(1)).join("\n") + "\n");
    else if (file.kind === "update") {
      let body = readFileSync(abs, "utf8");
      for (let i = 0; i < lines.length; i++) if (lines[i].startsWith("-") && lines[i + 1]?.startsWith("+")) body = body.replace(lines[i].slice(1), lines[i + 1].slice(1));
      writeFileSync(abs, body);
    }
    changes.push({ path: abs, kind: file.kind });
    file = undefined;
    lines = [];
  };
  for (const l of text.split("\n")) {
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(l);
    if (m) {
      flush();
      file = { kind: m[1].toLowerCase(), path: m[2].trim() };
    } else if (l.startsWith("*** End Patch")) flush();
    else if (file) lines.push(l);
  }
  flush();
  return changes;
}
