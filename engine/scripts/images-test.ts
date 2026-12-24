// node engine/scripts/images-test.ts
import assert from "node:assert/strict";
import { stripOldImages } from "../lib/images.ts";
const img = { type: "image", data: "AAA", mimeType: "image/png" };
const has = (m: any) => m.content.some((b: any) => b.type === "image");
const shot = (n: number) => ({ role: "toolResult", content: [{ type: "text", text: String(n) }, img] });
const talk = (n: number): any[] => [{ role: "user", content: [{ type: "text", text: "mira" }, img] }, ...Array.from({ length: n }, (_, i) => [{ role: "assistant", content: [{ type: "text", text: "ok" }] }, shot(i)]).flat()];
const left = (n: number) => stripOldImages(talk(n)).messages.filter((m) => m.role === "toolResult").map(has);

// De a 4 y nunca menos de 2: entre una limpieza y otra no cambia nada de lo que ya leyó.
assert.deepEqual([1, 2, 5, 6, 7, 9, 10, 13, 14].map((n) => left(n).filter(Boolean).length), [1, 2, 5, 2, 3, 5, 2, 5, 2]);
for (let n = 1; n < 30; n++) {
  const now = left(n), next = left(n + 1).slice(0, n);
  assert.ok(now.lastIndexOf(false) < now.indexOf(true), "se van las más viejas");
  if ((n + 1 - 2) % 4) assert.deepEqual(next, now, `con ${n + 1} capturas no se toca lo anterior`);
}
const msgs = talk(6);
const { messages, stripped } = stripOldImages(msgs);
assert.ok(stripped === 4 && has(messages[0]) && has(msgs[2]), "la del usuario se queda y el original no se modifica");
// De una en una, como antes, si se pide.
assert.equal(stripOldImages(talk(4), 2, 1).stripped, 2);
console.log("ok: se quitan de a 4 y quedan la del usuario y al menos las 2 últimas; el original no se modifica");
