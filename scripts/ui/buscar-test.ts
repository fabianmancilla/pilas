// Buscar dentro de una conversación (src/ui/work/find.ts).
// node scripts/ui/buscar-test.ts
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { findIn, firstFrom, fold, MAX_HITS } = await import("../../src/ui/work/find.ts");
const { turnsOf } = await import("../../src/ui/work/turns.ts");

let bad = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(extra)}`}`);
};
const user = (id: string, text: string) => ({ kind: "user", id, text, at: 1 }) as any;
const say = (id: string, text: string, thinking = "") => ({ kind: "assistant", id, at: 1, text, thinking, streaming: false }) as any;
const tool = (id: string, args: object, output = "") => ({ kind: "tool", id, callId: id, name: "bash", args, status: "done", output, startedAt: 1 }) as any;

const items = [
  say("saludo", "Hola, soy la conciliación"),
  user("u1", "Revisa la CONCILIACIÓN de pagos"),
  tool("t1", { command: "rg conciliacion src/", timeout: 5 }, "conciliacion ".repeat(50)),
  say("a1", "La conciliación falla y otra conciliación también", "pienso en la conciliación"),
  user("u2", "¿Y el año pasado?"),
  say("a2", "Listo 🔋 la conciliación quedó"),
];
const turns = turnsOf(items);
const hits = findIn(items, turns, "conciliacion");

check("doblar no cambia el largo", ["Conciliación", "ñandú 🔋 İx", "a\u0301bc", "ﬁn"].every((s) => fold(s).length === s.length));
check("sin acentos ni mayúsculas, en todos los turnos", hits.map((h) => `${h.itemId}.${h.nth}`).join() === "saludo.0,u1.0,t1.0,a1.0,a1.1,a2.0", hits);
check("cada uno sabe su turno; lo de antes, ninguno", hits.map((h) => h.turnId).join() === ",u1,u1,u1,u1,u2", hits.map((h) => h.turnId));
check("y quién lo dijo", hits.map((h) => h.who).join() === "pilas,me,step,pilas,pilas,pilas");
check("la salida de un paso y lo que razonó no cuentan", hits.filter((h) => h.itemId === "t1").length === 1);
check("enseña el texto original, no el doblado", hits[1].match === "CONCILIACIÓN" && hits[1].before === "Revisa la " && hits[1].after === " de pagos", hits[1]);
check("después de un emoji la posición sigue siendo buena", hits[5].match === "conciliación", hits[5]);
check("busca la frase tal cual, no palabras sueltas", findIn(items, turns, "pagos revisa").length === 0 && findIn(items, turns, "  de pagos ").length === 1);
check("vacío no encuentra nada", findIn(items, turns, "   ").length === 0);
check("los signos no son una expresión", findIn([user("x", "a.b (c)")], [], ".b (").length === 1 && findIn([user("x", "axb")], [], "a.b").length === 0);
check("con tope", findIn([user("x", "a".repeat(5000))], [], "a").length === MAX_HITS);
check("de un archivo cuenta su nombre, no la carpeta del proyecto", findIn([tool("r", { path: "/Users/x/Dev/mi-proyecto/src/pagos/lote.ts" })], [], "mi-proyecto").length === 0 && findIn([tool("r", { path: "/Users/x/Dev/mi-proyecto/src/pagos/lote.ts" })], [], "lote.ts").length === 1);
const next = [...items.slice(0, 5), say("a2", "otra cosa")];
check("un mensaje que cambió se vuelve a leer", findIn(next, turnsOf(next), "conciliacion").length === 5);

check("empieza por donde lees", firstFrom(hits, turns, "u2") === 5 && firstFrom(hits, turns, "u1") === 1);
check("si de ahí en adelante no hay, desde el principio", firstFrom(hits.slice(0, 5), turns, "u2") === 0);
check("sin nada leído, el primero", firstFrom(hits, turns, null) === 0 && firstFrom([], turns, "u1") === 0);

if (bad) process.exit(1);
