// Los turnos de una conversación (src/ui/work/turns.ts).
// node scripts/ui/turnos-test.ts
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { barHeight, turnsOf } = await import("../../src/ui/work/turns.ts");

let bad = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(extra)}`}`);
};
const user = (id: string, at: number) => ({ kind: "user", id, text: `pide ${id}`, at }) as any;
const say = (id: string, at: number, streaming = false) => ({ kind: "assistant", id, at, text: "x", thinking: "", streaming }) as any;
const tool = (id: string, startedAt: number, more = {}) => ({ kind: "tool", id, callId: id, name: "bash", args: {}, status: "done", output: "", startedAt, durationMs: 1000, ...more }) as any;

const ts = turnsOf([say("saludo", 5), user("a", 10_000), say("a1", 11_000), tool("a2", 12_000, { durationMs: 60_000, waitedMs: 5_000 }), user("b", 100_000), say("b1", 101_000, true)]);
check("un turno por mensaje tuyo, numerados desde 1", ts.map((t) => `${t.n}${t.id}`).join() === "1a,2b", ts);
check("lo de antes de tu primer mensaje no es de ningún turno", ts[0].from === 1, ts[0]);
check("cada uno llega hasta el siguiente mensaje tuyo", ts[0].to === 4 && ts[1].from === 4 && ts[1].to === 6, ts);
check("dura hasta que acabó su último paso, contando la espera de un permiso", ts[0].end - ts[0].at === 67_000, ts[0]);
check("mientras escribe sigue abierto", !ts[0].open && ts[1].open);
check("una herramienta corriendo también lo deja abierto", turnsOf([user("a", 1), tool("t", 2, { status: "running" })])[0].open);
check("sin mensajes tuyos no hay turnos", turnsOf([say("x", 1)]).length === 0 && turnsOf([]).length === 0);
check("sin hora no se inventa cuánto duró", turnsOf([user("a", 0), say("b", 0)])[0].end === 0);
check("la barra crece con lo que duró y tiene tope", barHeight(0) === 3 && barHeight(60_000) < barHeight(600_000) && barHeight(1e9) === 23, [barHeight(0), barHeight(60_000), barHeight(600_000), barHeight(1e9)]);

if (bad) process.exit(1);
