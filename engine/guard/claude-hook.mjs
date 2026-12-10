#!/usr/bin/env node
// Pilas · hook de Claude Code (engine/lib/claude-changes.ts). Le pasa a Pilas lo que Claude Code va a
// hacer y lo que hizo:
// - pre / post (Edit/Write/MultiEdit/NotebookEdit; herramienta claude_code, F2.7): turno del archivo
//   antes de escribir y el cambio al diario después. Si Pilas no responde, Claude Code sigue.
// - gate (TODAS las herramientas; Claude Code como quien hace la tarea): Pilas decide como el guardián
//   (permitir, negar o preguntarte) y además toma el turno si escribe. Si Pilas no responde, se NIEGA
//   (Claude Code corre con --permission-mode dontAsk: sin un «allow» de aquí nada riesgoso pasa).
// Sin Pilas (PILAS_CC_URL vacío) no hace nada.
const phase = process.argv[2];
const url = process.env.PILAS_CC_URL;
if (!["pre", "post", "gate"].includes(phase)) process.exit(0);
const deny = (reason) => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
  process.exit(0);
};
// gate sin Pilas que responda: se niega (falla cerrado); pre/post sin Pilas no hacen nada.
if (!url) {
  if (phase === "gate") deny("Pilas no está escuchando; no se hizo.");
  process.exit(0);
}

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;

const decide = (decision, reason) => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason ?? "" } }));
  process.exit(0);
};

try {
  const res = await fetch(`${url}/${phase}`, {
    method: "POST",
    body: input,
    headers: { "content-type": "application/json" },
    // gate puede esperar a que respondas un permiso (Pilas lo vence a los 5 min).
    signal: AbortSignal.timeout(phase === "gate" ? 590_000 : 140_000),
  });
  const out = await res.json().catch(() => ({}));
  if (phase === "gate") {
    if (out.decision === "allow") decide("allow", "Pilas lo permitió");
    decide("deny", typeof out.reason === "string" ? out.reason : "Pilas no lo permitió.");
  }
  if (phase === "pre" && typeof out.block === "string") {
    // PreToolUse con código 2: la herramienta no se ejecuta y Claude Code ve el motivo.
    process.stderr.write(out.block);
    process.exit(2);
  }
} catch {
  if (phase === "gate") decide("deny", "Pilas no respondió; no se hizo.");
  // pre/post: Pilas no respondió: Claude Code sigue (ese cambio queda sin turno ni diario).
}
process.exit(0);
