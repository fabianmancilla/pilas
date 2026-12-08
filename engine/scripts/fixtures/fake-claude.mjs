// Claude Code falso para pruebas (src-tauri/src/pool_real_test.rs › claude_code_en_el_diario):
// PILAS_CLAUDE_BIN apunta aquí. Hace lo que dice FAKE_CLAUDE_PLAN (JSON: [{tool: "Edit", file_path,
// old_string, new_string} | {tool: "Write", file_path, content}]) y corre los hooks PreToolUse y
// PostToolUse de --settings como Claude Code: con su JSON por stdin y, si un PreToolUse sale con
// código 2, sin ejecutar la herramienta. Escribe stream-json como `claude -p --output-format stream-json`.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const at = args.indexOf("--settings");
const settings = at >= 0 ? JSON.parse(readFileSync(args[at + 1], "utf8")) : {};
let task = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) task += chunk;

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
out({ type: "system", subtype: "init", session_id: "fake-session", model: "claude-falso" });

function hooks(event, input) {
  let blocked = "";
  for (const group of settings.hooks?.[event] ?? []) {
    if (!new RegExp(`^(${group.matcher})$`).test(input.tool_name)) continue;
    for (const h of group.hooks ?? []) {
      const r = spawnSync(h.command, { shell: true, input: JSON.stringify(input), encoding: "utf8", timeout: (h.timeout ?? 60) * 1000, windowsHide: true });
      if (r.status === 2) blocked += r.stderr;
    }
  }
  return blocked;
}

let done = 0;
const plan = JSON.parse(process.env.FAKE_CLAUDE_PLAN || "[]");
for (const [i, step] of plan.entries()) {
  const id = `toolu_falso_${i + 1}`;
  const tool_input =
    step.tool === "Edit"
      ? { file_path: step.file_path, old_string: step.old_string, new_string: step.new_string }
      : { file_path: step.file_path, content: step.content };
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: step.tool, input: tool_input }] } });
  const base = { session_id: "fake-session", cwd: process.cwd(), tool_name: step.tool, tool_input, tool_use_id: id };
  if (hooks("PreToolUse", { ...base, hook_event_name: "PreToolUse" })) continue;
  if (step.tool === "Edit") {
    writeFileSync(step.file_path, readFileSync(step.file_path, "utf8").replace(step.old_string, step.new_string));
  } else {
    writeFileSync(step.file_path, step.content);
  }
  done++;
  hooks("PostToolUse", { ...base, hook_event_name: "PostToolUse", tool_response: { success: true } });
}
out({ type: "result", subtype: "success", is_error: false, result: `hecho: ${done} cambios (${task.length} caracteres de tarea)`, session_id: "fake-session", num_turns: 1, duration_ms: 5, total_cost_usd: 0 });
