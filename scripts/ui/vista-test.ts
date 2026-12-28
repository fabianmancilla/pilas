/**
 * Vista previa: cuándo se dice que un prototipo se trabó (src/ui/work/frameWatch.ts) y la dirección propia
 * de cada marco (creations.ts), que es lo que le da su propio proceso (docs/UX-VISTA-PREVIA.md §15).
 *   node scripts/ui/vista-test.ts
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { BEAT, BLOCKED, FrameWatch, MISSES, MouseWatch, Turns } = await import("../../src/ui/work/frameWatch.ts");
const { frameUrl, startUrl } = await import("../../src/ui/work/creations.ts");

let n = 0;
const caso = (nombre: string, fn: () => void) => {
  fn();
  n++;
  console.log(`✔ ${nombre}`);
};

/** Corre `beats` latidos; `answers(i)`: si contestó ese; `active(i)`: si la ventana se ve; `gap(i)`: ms desde el anterior. */
function run(beats: number, o: { answers?: (i: number) => boolean; active?: (i: number) => boolean; gap?: (i: number) => number; w?: InstanceType<typeof FrameWatch>; from?: number } = {}) {
  const w = o.w ?? new FrameWatch();
  let t = o.from ?? 0;
  let first = -1;
  for (let i = 0; i < beats; i++) {
    t += o.gap?.(i) ?? BEAT;
    if (w.beat(t, o.active?.(i) ?? true) && first < 0) first = i;
    if (o.answers?.(i)) w.pong();
  }
  return { w, first, t };
}

caso("la ventana solo se recarga si de verdad se quedó sin ratón", () => {
  const w = new MouseWatch();
  const all = (xs: Array<"ok" | "blocked" | "unknown">) => xs.map((x) => w.saw(x));
  assert.deepEqual(all(["blocked", "blocked", "ok"]), [false, false, false], "un clic lento que al final se contestó");
  assert.deepEqual(all(["blocked", "blocked", "unknown", "blocked"]), [false, false, false, false], "con un menú abierto no se sabe: se empieza de cero");
  assert.deepEqual(all(["ok", ...Array<"blocked">(BLOCKED).fill("blocked")]).at(-1), true);
});

caso("uno sano nunca se marca, ni contestando lento", () => {
  assert.equal(run(500, { answers: () => true }).first, -1);
  assert.equal(run(500, { answers: (i) => i % (MISSES - 1) === 0 }).first, -1, "un cálculo de casi 3 s de vez en cuando");
});

caso("uno trabado se marca a los 3 s, no antes", () => {
  assert.equal(run(30).first, MISSES, "el primer latido solo pregunta");
  assert.equal(BEAT * MISSES, 3000);
});

caso("si vuelve a contestar, el aviso se quita solo", () => {
  const { w } = run(20);
  assert.equal(w.stuck, true);
  w.pong();
  assert.equal(w.stuck, false);
});

caso("con la ventana tapada o en segundo plano no cuenta, y al volver empieza de cero", () => {
  assert.equal(run(200, { active: () => false }).first, -1);
  const r = run(40, { active: (i) => i >= 20, answers: (i) => i >= 22 });
  assert.equal(r.first, -1, "al volver tarda un poco en contestar: no es que se trabara");
  assert.equal(run(40, { active: (i) => i >= 20 }).first, 20 + MISSES - 1, "y si de verdad está trabado, se dice");
});

caso("si el reloj de la propia ventana se retrasó, no se culpa al prototipo", () => {
  assert.equal(run(200, { gap: () => 1000 }).first, -1, "el sistema frenó los relojes de la ventana");
});

caso("perder el foco no borra un aviso que ya estaba", () => {
  const { w, t } = run(20);
  run(10, { w, from: t, active: () => false });
  assert.equal(w.stuck, true);
});

caso("un alert de la página la detiene, pero espera a la persona", () => {
  const w = new FrameWatch();
  w.wait(true);
  assert.equal(run(100, { w }).first, -1);
  w.wait(false);
  assert.equal(run(30, { w, from: 100 * BEAT }).first >= 0, true, "al cerrarlo vuelve a contar");
});

caso("los marcos cargan de uno en uno, en orden, y el que se va de la fila no la detiene", () => {
  const t = new Turns(60_000);
  const ran: string[] = [];
  const a = t.take(() => ran.push("a"));
  const b = t.take(() => ran.push("b"));
  const c = t.take(() => ran.push("c"));
  assert.deepEqual(ran, ["a"], "los demás esperan");
  b(); // se quitó antes de que le tocara
  a();
  assert.deepEqual(ran, ["a", "c"]);
  a(); // de más: no le quita el turno a c
  t.take(() => ran.push("d"));
  assert.deepEqual(ran, ["a", "c"]);
  c();
  assert.deepEqual(ran, ["a", "c", "d"]);
});

const lento = new Turns(20);
const fila: string[] = [];
lento.take(() => fila.push("trabado"));
lento.take(() => fila.push("sano"));
await new Promise((r) => setTimeout(r, 120));
caso("uno que nunca termina de cargar cede el turno solo", () => assert.deepEqual(fila, ["trabado", "sano"]));

caso("cada marco tiene su dirección, con la forma de cada sistema", () => {
  assert.equal(frameUrl("pilas-vista://localhost/r-1/a.html?v=5", "p1"), "pilas-vista://p1.localhost/r-1/a.html?v=5");
  assert.equal(frameUrl("http://pilas-vista.localhost/r-1/a.html?ver=ab", "p1"), "http://pilas-vista.p1.localhost/r-1/a.html?ver=ab");
  assert.equal(frameUrl("http://localhost:5173/", "p1"), "http://localhost:5173/", "una app va tal cual");
  assert.match(startUrl("p1"), /p1\.localhost\/__inicio$/);
});

console.log(`\n${n} casos ✔`);
process.exit(0); // los turnos que quedan abiertos a propósito tienen reloj
