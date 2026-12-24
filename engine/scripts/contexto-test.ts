// node engine/scripts/contexto-test.ts
// Lo que se recorta de lo que se le vuelve a mandar al modelo (engine/extensions/contexto.ts).
import assert from "node:assert/strict";
import { firstSentence, trimOldThinking } from "../lib/old-thinking.ts";

const think = (t: string) => ({ type: "thinking", thinking: t, thinkingSignature: "reasoning_content" });
const long = "Voy a revisar el archivo antes de tocarlo. Luego cambio el color.\nY al final corro la prueba.";
const answer = (t: string, id: string) => ({ role: "assistant", content: [think(t), { type: "text", text: "hecho" }, { type: "toolCall", id, name: "bash", arguments: { command: "ls" } }] });
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });

assert.equal(firstSentence(long), "Voy a revisar el archivo antes de tocarlo.");
assert.equal(firstSentence("Sí. Abro src/main.rs y sigo"), "Sí. Abro src/main.rs y sigo", "una frase de dos letras no dice nada");
assert.equal(firstSentence("a".repeat(900)).length, 200);
assert.equal(firstSentence("x"), "x");

/** `n` mensajes tuyos, con dos respuestas cada uno. */
const talk = (n: number): any[] => Array.from({ length: n }, (_, i) => [user(`m${i}`), answer(long, `${i}a`), { role: "toolResult", content: [{ type: "text", text: long }] }, answer(long, `${i}b`)]).flat();
const said = (m: any) => m.content[0].thinking;
/** De cada mensaje tuyo, si el razonamiento de sus respuestas va completo. */
const full = (n: number) => {
  const a = trimOldThinking(talk(n)).messages.filter((m) => m.role === "assistant").map((m) => said(m) === long);
  return Array.from({ length: n }, (_, i) => (assert.equal(a[2 * i], a[2 * i + 1]), a[2 * i]));
};
// El que está en curso, siempre; de los anteriores, entre 2 y 5. Entre un recorte y otro no cambia nada.
assert.deepEqual([1, 3, 6, 7, 8, 10, 11, 15].map((n) => full(n).filter(Boolean).length), [1, 3, 6, 3, 4, 6, 3, 3]);
for (let n = 1; n < 30; n++) {
  const now = full(n), next = full(n + 1).slice(0, n);
  assert.ok(now.lastIndexOf(false) < now.indexOf(true) && now.at(-1), "se recortan los más viejos");
  if ((n + 1 - 3) % 4) assert.deepEqual(next, now, `con ${n + 1} mensajes no se toca lo anterior`);
}
const msgs = talk(7);
const { messages, trimmed } = trimOldThinking(msgs);
assert.equal(trimmed, 8);
assert.equal(said(messages[1]), firstSentence(long));
assert.deepEqual([messages[1].content[0].thinkingSignature, messages[1].content.slice(1)], ["reasoning_content", msgs[1].content.slice(1)], "lo demás no cambia");
assert.equal(messages[2], msgs[2]);
assert.equal(said(msgs[1]), long, "el original no se modifica");

// La extensión: capturas con cualquier modelo; razonamiento solo con los de la lista.
process.env.PILAS_RECORTA = "local/uno,local/dos";
let hook: any, compact: any;
(await import("../extensions/contexto.ts")).default({ on: (name: string, f: any) => (name === "context" ? (hook = f) : (compact = f)) } as any);
const run = async (provider: string, id: string, messages: any[]) => (await hook({ messages }, { model: { provider, id } }))?.messages;
assert.equal(said((await run("local", "dos", msgs))[1]), firstSentence(long));
assert.equal(await run("zai", "glm-5.4", msgs), undefined, "a los de proveedores no se les toca");
assert.equal(await run("local", "otro", msgs), undefined);
const shots = [user("mira"), ...Array.from({ length: 6 }, () => ({ role: "toolResult", content: [{ type: "image", data: "A", mimeType: "image/png" }] }))];
assert.equal((await run("zai", "glm-5.4", shots)).filter((m: any) => m.content.some((b: any) => b.type === "image")).length, 2);

// Al resumir: si le cabe, lo hace el modelo; si no, Pilas, sin perder lo pedido ni lo contestado.
const old = Array.from({ length: 40 }, (_, i) => [user(`pedido ${i}.`), { role: "assistant", content: [{ type: "text", text: `respuesta ${i}.` }, { type: "toolCall", id: `w${i}`, name: "write", arguments: { path: `/p/${i}.ts`, content: "x".repeat(20_000) } }] }]).flat();
const preparation = { messagesToSummarize: old, turnPrefixMessages: [], previousSummary: "Lo de antes.", firstKeptEntryId: "e9", tokensBefore: 300_000 };
const by = (contextWindow: number) => compact({ preparation }, { model: { provider: "local", id: "dos", contextWindow, maxTokens: 32_768 } });
assert.equal(await by(1_000_000), undefined);
const { compaction } = await by(131_072);
assert.deepEqual([compaction.firstKeptEntryId, compaction.tokensBefore], ["e9", 300_000]);
for (const s of ["Lo de antes.", "pedido 0.", "respuesta 39.", "/p/39.ts"]) assert.ok(compaction.summary.includes(s), s);
assert.ok(compaction.summary.length < 65_000);
console.log("ok: recorta el razonamiento viejo de los modelos locales y las capturas viejas de todos");
