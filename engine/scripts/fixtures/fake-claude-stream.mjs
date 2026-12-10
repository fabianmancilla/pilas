// Claude Code falso en modo conversación (`claude -p --input-format stream-json --output-format
// stream-json --include-partial-messages`), para probar engine/workers/claude-rpc.ts sin gastar:
// PILAS_CLAUDE_BIN apunta aquí. Por cada mensaje del usuario que llega por stdin:
// - corre los pasos de FAKE_CLAUDE_PLAN (JSON: [{tool: "Bash", command} | {tool: "Write", file_path,
//   content} | {tool: "Edit", file_path, old_string, new_string}]) pasando por los hooks PreToolUse /
//   PostToolUse de --settings como Claude Code: respeta `permissionDecision` (allow / deny) y, con
//   `--permission-mode dontAsk`, sin «allow» explícito la herramienta NO corre. Bash no ejecuta nada:
//   responde «(simulado) <comando>».
// - contesta «listo: <mensaje>» y un `result` con costo acumulado (como el CLI real).
// Un `control_request` de interrupción corta el turno en curso.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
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

function turn(text) {
  n++;
  interrupted = false;
  out({ type: "system", subtype: "init", session_id: session, model: "claude-falso" });
  const plan = JSON.parse(process.env.FAKE_CLAUDE_PLAN || "[]");
  for (const [i, step] of plan.entries()) {
    if (interrupted) break;
    const id = `toolu_${n}_${i + 1}`;
    const mid = `msg_${n}_${i + 1}`;
    const tool_input = step.tool === "Bash" ? { command: step.command } : step.tool === "Edit" ? { file_path: step.file_path, old_string: step.old_string, new_string: step.new_string } : { file_path: step.file_path, content: step.content };
    out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_start", message: { id: mid } } });
    out({ type: "assistant", session_id: session, parent_tool_use_id: null, message: { id: mid, content: [{ type: "tool_use", id, name: step.tool, input: tool_input }] } });
    out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_stop" } });
    const base = { session_id: session, cwd: process.cwd(), tool_name: step.tool, tool_input, tool_use_id: id };
    const pre = hook("PreToolUse", { ...base, hook_event_name: "PreToolUse" });
    let result;
    let isError = false;
    if (pre.decision === "deny" || (dontAsk && pre.decision !== "allow")) {
      result = `PreToolUse:${step.tool} hook error: ${pre.reason || "denegado"}`;
      isError = true;
    } else if (step.tool === "Bash") {
      result = `(simulado) ${step.command}`;
    } else {
      if (step.tool === "Edit") writeFileSync(step.file_path, readFileSync(step.file_path, "utf8").replace(step.old_string, step.new_string));
      else writeFileSync(step.file_path, step.content);
      result = "ok";
      hook("PostToolUse", { ...base, hook_event_name: "PostToolUse", tool_response: { success: true } });
    }
    out({ type: "user", session_id: session, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result, is_error: isError }] } });
  }
  const mid = `msg_${n}_fin`;
  const reply = `listo: ${text.slice(0, 60)}`;
  out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_start", message: { id: mid, usage: { input_tokens: 100, cache_read_input_tokens: 50 } } } });
  out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: reply } } });
  out({ type: "assistant", session_id: session, parent_tool_use_id: null, message: { id: mid, content: [{ type: "text", text: reply }] } });
  out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: 7 } } });
  out({ type: "stream_event", session_id: session, parent_tool_use_id: null, event: { type: "message_stop" } });
  cost += 0.01;
  out({ type: "result", subtype: "success", is_error: false, result: reply, session_id: session, num_turns: 1, total_cost_usd: cost, usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 0, output_tokens: 7 } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.type === "control_request") {
    interrupted = true;
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
    return;
  }
  if (m.type === "user") turn(typeof m.message.content === "string" ? m.message.content : JSON.stringify(m.message.content));
});
