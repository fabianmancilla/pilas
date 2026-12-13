#!/usr/bin/env node
// Pilas · hook de Codex CLI (engine/workers/codex-rpc.ts, engine/lib/codex-policy.ts). Codex lo corre con
// el evento en stdin; este script se lo pasa al trabajador por HTTP local (PILAS_CX_URL) y le contesta a
// Codex:
// - start (SessionStart): el «canario». Avisa que los hooks de Pilas sí se cargaron; no decide nada.
// - gate (PreToolUse, TODAS las herramientas locales): Pilas decide como el guardián (permitir, negar o
//   preguntarte) y toma el turno del archivo si es un parche. Si Pilas no responde o algo falla, se
//   NIEGA (Codex trata un hook roto como «sigue», por eso el script nunca falla sin decir «deny»).
// - post (PostToolUse de apply_patch): el cambio va al diario y el turno se suelta.
// Para permitir no se escribe nada (Codex reserva `permissionDecision: "allow"` para reescribir la llamada).
const phase = process.argv[2];
const url = process.env.PILAS_CX_URL;
if (!["start", "gate", "post"].includes(phase)) process.exit(0);

const deny = (reason) => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
  process.exit(0);
};

try {
  if (!url) {
    if (phase === "gate") deny("Pilas no está escuchando; no se hizo.");
    process.exit(0);
  }
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  const res = await fetch(`${url}/${phase}`, {
    method: "POST",
    body: input,
    headers: { "content-type": "application/json" },
    // gate puede esperar a que respondas un permiso (Pilas lo vence a los 5 min; Codex corta a los 600 s).
    signal: AbortSignal.timeout(phase === "gate" ? 590_000 : 50_000),
  });
  const out = await res.json().catch(() => ({}));
  if (phase === "gate") {
    if (out.decision === "allow") process.exit(0);
    deny(typeof out.reason === "string" && out.reason ? out.reason : "Pilas no lo permitió.");
  }
} catch {
  if (phase === "gate") deny("Pilas no respondió; no se hizo.");
}
process.exit(0);
