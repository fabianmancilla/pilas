// Un motor mínimo que cumple el contrato de la fila (`queue_update`, `clear_queue`, `abort`), para probar el pool sin Pi, sin
// modelos y sin red (src/pool_test.rs, que lo copia como `workers/codex-rpc.ts` de una carpeta `engine/` de mentira).
// - Lo que lee queda en su archivo de sesión, un renglón por mensaje: {"type": "message", "leyo", "imagenes", "pid"}.
// - El turno no termina solo: lo mueve la prueba con {"type": "prueba", "haz": …}:
//     termina (con `texto`: lo último que dijo) · falla · cae · sordo (ya no contesta) · congela (ni lee lo que le mandan) ·
//     lento (`ms` que tarda en cortar) · aferrado (no suelta su fila mientras trabaja, como un Claude Code viejo) ·
//     tarda (`ms` en aceptar el siguiente mensaje, como Pi si antes tiene que resumir) · rechaza (el siguiente mensaje)
// - FALSO_ARRANQUE_MS: lo que tarda en estar listo. FALSO_CAE_CON=<archivo>: se cae al recibir el primer mensaje, una vez.
//   FALSO_RECHAZA: no acepta el primer mensaje, como Pi sin nada conectado.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const session = process.argv.includes("--session") ? arg("--session") : join(arg("--session-dir"), `${arg("--session-id")}.jsonl`);
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const ready = sleep(+(process.env.FALSO_ARRANQUE_MS ?? 0));

let turn = false, deaf = false, stuck = false, slow = 0, late = 0, reject = !!process.env.FALSO_RECHAZA, said = "listo";
const steering = [], followUp = [];
const texts = (q) => q.map((m) => m.message);
const queueUpdate = () => out({ type: "queue_update", steering: texts(steering), followUp: texts(followUp) });

function read(m) {
  mkdirSync(dirname(session), { recursive: true });
  appendFileSync(session, `${JSON.stringify({ type: "message", leyo: m.message, imagenes: m.images?.length ?? 0, pid: process.pid })}\n`);
}

function settle(aborted) {
  turn = false;
  out({ type: "agent_settled", aborted });
}

const commands = {
  get_state: () => ({ model: { provider: "codex-cli", id: "falso", input: ["text", "image"] }, sessionFile: session, isStreaming: turn }),
  get_last_assistant_text: () => ({ text: said }),
  get_session_stats: () => ({ cost: 0, tokens: { input: 1, output: 1 } }),
  clear_queue() {
    if (stuck && turn) return { steering: [], followUp: [] };
    const q = { steering: texts(steering.splice(0)), followUp: texts(followUp.splice(0)) };
    queueUpdate();
    return q;
  },
  async abort() {
    if (!turn) return;
    await sleep(slow);
    settle(true);
  },
  async prompt(c) {
    if (c.message.startsWith("/")) return { disposition: "handled" };
    const flag = process.env.FALSO_CAE_CON;
    if (flag && !existsSync(flag)) {
      writeFileSync(flag, "");
      process.exit(1);
    }
    if (reject) {
      reject = false;
      throw new Error("no hay cuenta para ese modelo");
    }
    if (!turn) {
      turn = true;
      if (late) await sleep(late);
      late = 0;
      read(c);
      setImmediate(() => out({ type: "agent_start" }));
      return { disposition: "started" };
    }
    if (!c.streamingBehavior) throw new Error("Agent is already processing.");
    (c.streamingBehavior === "steer" ? steering : followUp).push(c);
    queueUpdate();
    return { disposition: "queued" };
  },
  prueba(c) {
    if (c.haz === "cae") process.exit(1);
    if (c.haz === "sordo") deaf = true;
    if (c.haz === "congela") setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0), 20);
    if (c.haz === "lento") slow = c.ms;
    if (c.haz === "aferrado") stuck = true;
    if (c.haz === "tarda") late = c.ms;
    if (c.haz === "rechaza") reject = true;
    if (c.haz === "falla") {
      out({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "el proveedor se cayó" } });
      settle(false);
    }
    if (c.haz === "termina") {
      said = c.texto ?? said;
      const next = steering.shift() ?? followUp.shift();
      if (!next) return settle(false);
      queueUpdate();
      read(next);
    }
  },
};

createInterface({ input: process.stdin })
  .on("line", async (line) => {
    const c = JSON.parse(line);
    const answer = (o) => out({ type: "response", id: c.id, command: c.type, ...o });
    await ready;
    if (deaf) return;
    try {
      answer({ success: true, data: (await commands[c.type]?.(c)) ?? null });
    } catch (e) {
      answer({ success: false, error: e.message });
    }
  })
  .on("close", () => process.exit(0));
