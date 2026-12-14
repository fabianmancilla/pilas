/**
 * Orden de la lista de tareas del proyecto (src/work/order.ts): dentro de cada grupo, la última modificada
 * arriba (editarla o que el agente trabaje en ella).
 *   node scripts/ui/orden-tareas-test.ts
 */
import assert from "node:assert/strict";
import { byLastTouched } from "../../src/work/order.ts";

const task = (id: string, position: number, createdAt: number, updatedAt: number) => ({ id, position, createdAt, updatedAt }) as any;
const run = (createdAt: number, startedAt: number | null, endedAt: number | null) => ({ createdAt, startedAt, endedAt }) as any;

// Orden manual (position) A, B, C; la más reciente es C por edición, luego A porque el agente terminó con ella.
const a = task("A", 1, 100, 110);
const b = task("B", 2, 200, 210);
const c = task("C", 3, 300, 900);
const runs: Record<string, any> = { A: run(120, 130, 800), B: null, C: null };
const ids = (l: any[]) => l.map((t) => t.id).join("");
assert.equal(ids(byLastTouched([a, b, c], (t) => runs[t.id])), "CAB", "la última modificada primero, contando la actividad del agente");

// Una ejecución en curso (sin endedAt) cuenta por cuándo empezó.
const runs2: Record<string, any> = { A: null, B: run(950, 960, null), C: null };
assert.equal(ids(byLastTouched([a, b, c], (t) => runs2[t.id])), "BCA");

// Empate: la más nueva primero. No muta la lista original.
const x = task("X", 1, 10, 500);
const y = task("Y", 2, 20, 500);
const list = [x, y];
assert.equal(ids(byLastTouched(list, () => null)), "YX");
assert.equal(ids(list), "XY");

console.log("orden de tareas OK");
