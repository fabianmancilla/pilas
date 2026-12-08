#!/usr/bin/env node
// Pilas · hook de Claude Code (F2.7). La herramienta claude_code (engine/extensions/claude-code.ts)
// lanza Claude Code con este hook en PreToolUse y PostToolUse de Edit/Write/MultiEdit/NotebookEdit:
// le pasa a la extensión lo que va a cambiar, para que tome el turno del archivo en Pilas antes de
// escribir (nada se empalma con otras tareas) y anote el cambio después (diario y copias, como los de
// edit/write de Pi). Sin Pilas (PILAS_CC_URL vacío) no hace nada.
const phase = process.argv[2];
const url = process.env.PILAS_CC_URL;
if (!url || (phase !== "pre" && phase !== "post")) process.exit(0);

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;

try {
  const res = await fetch(`${url}/${phase}`, {
    method: "POST",
    body: input,
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(140_000),
  });
  const out = await res.json().catch(() => ({}));
  if (phase === "pre" && typeof out.block === "string") {
    // PreToolUse con código 2: la herramienta no se ejecuta y Claude Code ve el motivo.
    process.stderr.write(out.block);
    process.exit(2);
  }
} catch {
  // Pilas no respondió: Claude Code sigue (ese cambio queda sin turno ni diario).
}
process.exit(0);
