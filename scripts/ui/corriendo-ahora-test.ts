/**
 * «Corriendo ahora» en Contexto (src/ui/work/now.ts): qué hace en este momento el agente principal de
 * la tarea. Los subagentes y comandos en segundo plano no salen aquí (van en su propia lista).
 *   node scripts/ui/corriendo-ahora-test.ts
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { mainNow } = await import("../../src/ui/work/now.ts");

const tool = (id: string, name: string, args: Record<string, unknown>, status: "running" | "done", startedAt: number, details?: Record<string, unknown>) =>
  ({ kind: "tool", id, callId: id, name, args, status, output: "", startedAt, ...(details ? { details } : {}) }) as any;
const said = (text: string, streaming: boolean, at = 50) => ({ kind: "assistant", id: `a${at}`, at, text, thinking: "", streaming }) as any;

// Un comando abierto: se ve qué corre y desde cuándo; lo que ya terminó y el subagente no.
const items = [
  tool("t1", "read", { path: "src/a.ts" }, "done", 10),
  tool("t2", "bash", { command: "npm test" }, "running", 20),
  tool("t2b", "bash", { command: "ls" }, "running", 25),
  tool("t3", "Agent", { description: "revisar" }, "running", 30),
  tool("t4", "Bash", { command: "npm run dev" }, "running", 40, { background: "command" }),
];
const now = mainNow(items, "working");
assert.equal(now.length, 1, "una sola fila para el agente principal (no el subagente ni el comando de fondo, ni una por herramienta)");
assert.equal(now[0].since, 25, "la herramienta abierta más reciente");
assert.ok(now[0].running && now[0].text.endsWith("· y 1 más"), now[0].text);

// Sin herramientas abiertas: piensa o escribe.
assert.equal(mainNow([said("", true)], "working")[0].text, "Piensa");
assert.equal(mainNow([said("Listo, ya", true)], "working")[0].text, "Escribe la respuesta");

// Estados sin trabajo propio y tareas que no corren.
assert.equal(mainNow([], "needs_you")[0].text, "Te necesita: espera tu respuesta");
assert.equal(mainNow([], "queued")[0].since, 0);
assert.deepEqual(mainNow(items, "review"), [], "terminada: nada corre");
assert.deepEqual(mainNow(items, null), []);

console.log("ok: corriendo ahora");
