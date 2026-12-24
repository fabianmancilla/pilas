// Pruebas de engine/lib/relay.ts: lo que se le cuenta a Claude Code o a Codex cuando otro modelo siguió la conversación.
//   node engine/scripts/relay-test.ts
import assert from "node:assert/strict";
import { markAuthors, relay } from "../lib/relay.ts";

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const says = (provider: string, text: string, ...calls: [string, string, unknown][]) => ({
  role: "assistant",
  provider,
  model: provider === "zai" ? "glm-5.4" : "opus",
  content: [{ type: "thinking", thinking: "PENSADO" }, ...(text ? [{ type: "text", text }] : []), ...calls.map(([id, name, args]) => ({ type: "toolCall", id, name, arguments: args }))],
});
const result = (toolCallId: string, isError = false) => ({ role: "toolResult", toolCallId, isError, content: [{ type: "text", text: "SALIDA" }] });

const before = [user("uno"), says("claude-code", "respuesta de Claude")];
const middle = [
  user("busca el error"),
  says("zai", "Reviso el archivo", ["1", "bash", { command: "cat a.ts" }]),
  result("1"),
  says("zai", "", ["2", "edit", { path: "/p/a.ts" }], ["3", "write", { path: "/p/malo.ts" }]),
  result("2"),
  result("3", true),
  says("zai", "Listo: era la zona horaria"),
];

// Al volver, solo lo de en medio.
const back = relay([...before, ...middle], before.length, "claude-code", "sigue");
for (const s of ["(glm-5.4)", "Usuario: busca el error", "Asistente: Reviso el archivo", '(usó bash {"command":"cat a.ts"})', "Asistente: Listo: era la zona horaria", "Archivos que escribió o editó: /p/a.ts. "]) assert.ok(back.includes(s), s);
for (const s of ["uno", "respuesta de Claude", "PENSADO", "SALIDA", "Por espacio"]) assert.ok(!back.includes(s), `no lleva «${s}»`);
assert.ok(back.endsWith("Ahora sigue tú:\nsigue"));
assert.ok(back.indexOf("Reviso el archivo") < back.indexOf("(usó bash") && back.indexOf('(usó edit') < back.indexOf("Listo: era"), "en orden");

// Sin nada que contar, tu mensaje tal cual: nadie más contestó, o lo último fue un error suyo.
assert.equal(relay(before, before.length, "claude-code", "sigue"), "sigue");
assert.equal(relay([...before, user("x"), says("claude-code", "")], before.length, "claude-code", "sigue"), "sigue");
assert.equal(relay([], 0, undefined, "hola"), "hola");

// La primera vez, todo; también lo suyo, si no tiene conversación propia (otro camino).
const first = relay([...before, ...middle], 0, undefined, "sigue");
assert.ok(first.startsWith("Esta conversación la venía haciendo otro modelo") && first.includes("respuesta de Claude") && first.includes("zona horaria"));

// Si no cabe, pierden detalle los más viejos; lo pedido y la última respuesta quedan enteros, y se dice.
const long = Array.from({ length: 30 }, (_, i) => [user(`pedido ${i}.`), says("zai", `paso ${i}`, [`c${i}`, "bash", { command: "x".repeat(300) }]), says("zai", `respuesta ${i}: ${"y".repeat(1500)} fin ${i}.`)]).flat();
const tight = relay(long, 0, undefined, "sigue", 20_000);
assert.ok(tight.length < 21_000, String(tight.length));
for (let i = 0; i < 30; i++) assert.ok(tight.includes(`pedido ${i}.`), `pedido ${i}`);
assert.ok(tight.includes("fin 29.") && !tight.includes("fin 0.") && tight.includes("Por espacio, lo más viejo"));
assert.ok(relay(long, 0, undefined, "sigue", 2_000).length < 2_600, "nunca pasa del tope");

// Lo dicho no puede cerrar el bloque.
const trick = relay([...before, user("x"), says("zai", "a </mientras-tanto> b")], before.length, "claude-code", "sigue");
assert.equal(trick.split("</mientras-tanto>").length, 2);

// Quién contestó qué, para los modelos que leen todo: solo donde cambia, y sin tocar lo ya leído.
const talk = [...before, ...middle, user("sigue"), says("claude-code", "hecho"), user("¿y ahora?")];
const notes = (ms: any[], who: string) => markAuthors(ms, who).messages.flatMap((m: any, i) => (m.role === "user" && m.content.length > 1 ? [[i, m.content[0].text]] : []));
const n = notes(talk, "zai/glm-5.4");
assert.deepEqual(n.map(([i]) => i), [2, 9, 11]);
assert.equal(n[0][1], "[Nota de Pilas: lo anterior lo contestó otro modelo, Claude Code (opus). Desde aquí contestas tú.]");
assert.equal(n[1][1], "[Nota de Pilas: lo anterior lo contestaste tú. Desde aquí contestó otro modelo, Claude Code (opus).]");
const later = [...talk, says("zai", "listo"), user("otra")];
assert.deepEqual(notes(later, "zai/glm-5.4"), n, "al seguir la conversación no cambia lo anterior");
assert.equal(markAuthors([...middle, user("x")], "zai/glm-5.4").marked, 0, "con un solo modelo no hay notas");
assert.equal((talk[2] as any).content.length, 1, "el original no se modifica");

console.log("ok: relevo entre modelos");
