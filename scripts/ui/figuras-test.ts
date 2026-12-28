/**
 * La figura de cada agente (src/work/figures.ts): lo guardado se respeta, lo que no se entiende no rompe nada, y la
 * que sale del nombre es siempre la misma.
 *   node scripts/ui/figuras-test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { agentFace, BUILTIN_FACE, figureOf, figureText, freshFigure, HUES, parseFigure, SHAPES } = await import("../../src/work/figures.ts");
type Item = Parameters<typeof figureOf>[0] & { projectId: string | null };
const agent = (name: string, label: string, more: Partial<Item> = {}) => ({ name, label, projectId: null, ...more }) as never;

// Ida y vuelta de todas, con la forma que Rust acepta guardar (agents.rs › is_figure).
for (const shape of SHAPES)
  for (let hue = 0; hue < HUES; hue++) {
    assert.deepEqual(parseFigure(figureText({ shape, hue })), { shape, hue });
    assert.match(figureText({ shape, hue }), /^[a-z]{1,16}-\d{1,2}$/);
  }
for (const s of [null, undefined, "", "pila", "pila-12", "pila--1", "estrella-1", "Pila-1", "pila-1 ", "pila-001"]) assert.equal(parseFigure(s), null, `«${s}» no es una figura`);
const tokens = readFileSync(join(import.meta.dirname, "../../src/ui/tokens.css"), "utf8");
for (let hue = 0; hue < HUES; hue++) assert.equal(tokens.split(`--cat-${hue}:`).length, 3, `--cat-${hue} va de día y de noche`);

// Sin figura guardada: sale del nombre, no de la etiqueta (cambiarle el nombre visible no la cambia).
assert.deepEqual(figureOf({ name: "revisor", label: "Revisor" }), figureOf({ name: "revisor", label: "Otro nombre" }));
assert.deepEqual(figureOf({ name: "revisor", figure: "flor-3" }), { shape: "flor", hue: 3 });
assert.deepEqual(figureOf({ name: "revisor", figure: "rota" }), figureOf({ name: "revisor" }), "una figura rota no cuenta");
assert.deepEqual(figureOf({ name: "Explore" }), BUILTIN_FACE.Explore.figure, "el de serie personalizado conserva la suya");

// Los nuevos no se repiten mientras haya de dónde.
const made: ReturnType<typeof freshFigure>[] = [];
for (let i = 0; i < SHAPES.length; i++) made.push(freshFigure(made));
assert.equal(new Set(made.map((f) => f.shape)).size, SHAPES.length, "ocho nuevos, ocho siluetas");
assert.equal(new Set(made.map((f) => f.hue)).size, SHAPES.length, "y ocho colores");

// En la conversación solo llega el tipo: se busca en la lista; el que vale en todos lados, primero.
const list = [agent("revisor", "Revisor de cobranza", { projectId: "cobranza", figure: "rombo-1" }), agent("revisor", "Revisor de pantallas", { figure: "pila-0" })];
assert.deepEqual(agentFace("revisor", list), { label: "Revisor de pantallas", figure: { shape: "pila", hue: 0 } });
assert.equal(agentFace("Explore", list).label, "Explorar");
assert.equal(agentFace("ya-no-existe", list).label, "ya-no-existe");
assert.deepEqual(agentFace("revisor", null).figure, figureOf({ name: "revisor" }), "sin la lista todavía, no truena");

console.log(`ok: ${SHAPES.length} siluetas por ${HUES} colores`);
