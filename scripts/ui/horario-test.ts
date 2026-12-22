// El horario que se dibuja (src/work/schedule.ts): node scripts/ui/horario-test.ts
// La otra mitad, en Rust: schedule::tests::lo_que_escribe_el_dibujo (cada frase da ese mismo cron).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { addTime, DEFAULTS, parseTime, phraseOf, planOf, runsOf, setTime } from "../../src/work/schedule.ts";

const cases = JSON.parse(readFileSync(new URL("./horarios.json", import.meta.url), "utf8")) as Array<[string, string]>;
for (const [cron, phrase] of cases) {
  const plan = planOf(cron);
  assert.ok(plan, cron);
  assert.equal(phraseOf(plan), phrase, cron);
}
// Lo que no se dibuja se dice con palabras; nunca se aproxima.
for (const cron of ["0 9 * * 1#1", "0 9 * * 5#L", "0 10 */3 * *", "0 9 1 */3 *", "* * * * *", "15 9-18/2 * * *", "0 9 1 * 1", "0 9-12,15 * * *"]) assert.equal(planOf(cron), null, cron);

for (const [text, min] of [["9", 540], ["9:30", 570], ["930", 570], ["0930", 570], ["9.05", 545], ["9pm", 1260], ["12 am", 0], ["12 p. m.", 720], ["18 h", 1080], ["0:00", 0]] as const) assert.equal(parseTime(text), min, text);
for (const text of ["", "hola", "24", "9:75", "13pm", "9:30:10"]) assert.equal(parseTime(text), null, text);

assert.deepEqual(setTime([540, 1080], 1, 1110), [570, 1110], "comparten minutos: mover una lleva a la otra");
assert.deepEqual(setTime([540, 600], 0, 600), [600], "dos en la misma hora son una");
assert.deepEqual(addTime([570], 1085), [570, 1110]);
assert.deepEqual(runsOf({ ...DEFAULTS.every, every: 120, from: 9, to: 18 }), [540, 660, 780, 900, 1020]);
assert.equal(runsOf({ ...DEFAULTS.every, every: 30, from: 9, to: 10 }).at(-1), 630, "en minutos llega hasta que acaba la última hora");
console.log(`ok: ${cases.length} horarios`);
