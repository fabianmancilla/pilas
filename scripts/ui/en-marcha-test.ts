// «En marcha» (src/work/running.ts) y lo que el motor lee de cada uno (engine/lib/activity.ts).
// node scripts/ui/en-marcha-test.ts
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

registerHooks({ resolve: resolveTs });
const R = await import("../../src/work/running.ts");
const A = await import("../../engine/lib/activity.ts");

let bad = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(extra)}`}`);
};
const NOW = 1_800_000_000_000;
const MIN = 60_000;
const item = (id: string, more: Record<string, unknown> = {}) =>
  ({ id, kind: "agent", type: "Explore", description: id, model: null, status: "running", startedAt: NOW - 5 * MIN, lastAt: NOW, now: null, tail: null, sessionFile: null, canSteer: null, ...more }) as any;

const quiet = item("callado", { lastAt: NOW - 6 * MIN });
const server = item("servidor", { kind: "command", lastAt: NOW - 300 * MIN, tail: "listo\n  http://localhost:5173/" });
check("un subagente callado 6 min se marca", R.runningState(quiet, NOW) === "quiet" && R.runningWhen(quiet, NOW) === "6 min sin novedad", R.runningWhen(quiet, NOW));
check("si la tarea espera tu respuesta, no", R.runningState(quiet, NOW, true) === "run");
check("un servidor callado 5 h no se marca", R.runningState(server, NOW) === "run" && R.runningWhen(server, NOW) === "Corriendo · 5 min", R.runningWhen(server, NOW));
check("un comando enseña su última línea", R.runningNow(server) === "http://localhost:5173/", R.runningNow(server));
check("sin última señal no se inventa que está callado", R.runningState(item("x", { lastAt: null }), NOW) === "run");
check("en cola no es trabajando", R.runningWhen(item("x", { status: "queued", lastAt: null }), NOW) === "En cola");
const wait = item("espera", { status: "queued", lastAt: null });
const run1 = item("uno", { startedAt: NOW - 3 * MIN });
const run2 = item("dos", { startedAt: NOW - 2 * MIN });
const ids = (l: any[]) => l.map((x) => x.id).join();
check("orden: callado, trabajando por llegada, en cola", ids(R.sortRunning([wait, run2, run1, quiet], NOW)) === "callado,uno,dos,espera", ids(R.sortRunning([wait, run2, run1, quiet], NOW)));
const shown = R.sortRunning([run1, run2], NOW);
const later = [item("uno", { startedAt: NOW - 3 * MIN }), item("nuevo", { lastAt: NOW - 9 * MIN }), item("dos", { lastAt: NOW - 6 * MIN })];
check("con el cursor encima nada cambia de lugar", ids(R.steadyOrder(shown, later, NOW, true)) === "uno,dos,nuevo", ids(R.steadyOrder(shown, later, NOW, true)));
const gone = R.steadyOrder(shown, [run2], NOW, true);
check("…ni desaparece: el que terminó se queda como «ya no corre»", ids(gone) === "uno,dos" && R.runningWhen(gone[0], NOW) === "Ya no corre", gone);
check("al salir se reacomoda", ids(R.steadyOrder(shown, later, NOW, false)) === "nuevo,dos,uno", ids(R.steadyOrder(shown, later, NOW, false)));
const n = R.countRunning([quiet, server, run1, wait], NOW);
check("la cuenta", n.alive === 4 && R.countText(n) === "1 sin novedad · 2 trabajando · 1 en cola", R.countText(n));
check("qué hace: presente si corre, pasado si ya acabó", R.runningNow(item("x", { now: { tool: "bash", args: { command: "npm test" }, running: true, at: 1 } })) !== R.runningNow(item("x", { now: { tool: "bash", args: { command: "npm test" }, running: false, at: 1 } })) && R.runningNow(item("x", { now: { tool: "read", args: { path: "/a/b.ts" }, running: false, at: 1 } })) === "Lo último: Leyó a/b.ts", R.runningNow(item("x", { now: { tool: "read", args: { path: "/a/b.ts" }, running: false, at: 1 } })));

// Lo que lee el motor
const dir = mkdtempSync(join(tmpdir(), "pilas-marcha-"));
try {
  const f = join(dir, "s.jsonl");
  const msg = (m: unknown) => `${JSON.stringify({ type: "message", timestamp: "2026-12-21T10:00:00.000Z", message: m })}\n`;
  const call = (id: string, name: string, args: unknown) => ({ type: "toolCall", id, name, arguments: args });
  writeFileSync(f, msg({ role: "assistant", content: [call("1", "bash", { command: "ls" })] }) + msg({ role: "toolResult", toolCallId: "1" }));
  const r = new A.ActivityReader();
  check("última herramienta, ya terminada", r.read("agent", f).now?.running === false && r.read("agent", f).now?.tool === "bash", r.read("agent", f));
  appendFileSync(f, msg({ role: "assistant", content: [call("2", "bash", { command: "rg x", secreto: "no viaja" }), call("3", "read", { path: "a" })] }) + msg({ role: "toolResult", toolCallId: "3" }) + '{"type":"mess');
  const a = r.read("agent", f);
  check("de varias a la vez, la que sigue abierta (con el último renglón a medias)", a.now?.running === true && a.now.args.command === "rg x" && !("secreto" in a.now.args), a);
  utimesSync(f, 1000, 1000);
  check("la última señal es la del archivo", r.read("agent", f).lastAt === 1_000_000, r.read("agent", f));
  const big = join(dir, "g.jsonl");
  writeFileSync(big, msg({ role: "assistant", content: [{ type: "text", text: "x".repeat(200_000) }] }) + msg({ role: "assistant", content: [call("9", "grep", { pattern: "y" })] }));
  check("una conversación enorme se lee por el final", r.read("agent", big).now?.tool === "grep", r.read("agent", big));
  const o = join(dir, "x.output");
  writeFileSync(o, "a\n\u001b[32mverde\u001b[0m\n10%\r50%\r100%\n\n");
  check("la salida sin colores ni avances encimados", r.read("command", o).tail === "a\nverde\n100%", r.read("command", o));
  check("sin archivo no truena", Object.keys(r.read("command", join(dir, "no"))).length === 0 && Object.keys(r.read("agent", undefined)).length === 0);
  check("de dónde sale la ruta de un comando", A.outputPathOf("Command running in background with ID: b1. Output is being written to: /tmp/mi carpeta/b1.output. You will be notified") === "/tmp/mi carpeta/b1.output" && A.outputPathOf("nada") === undefined);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(bad ? `\n✘ ${bad} fallas` : "\n✔ En marcha");
process.exit(bad ? 1 : 0);
