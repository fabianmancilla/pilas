// Prueba del almacén de memoria con el dataset del benchmark (sin Pi).
// Uso: node engine/scripts/memory-test.ts
// Verifica: guardado + embeddings, detección de duplicados, recuperación (R@1/R@5),
// respaldo por palabras y la calibración del umbral de inyección.
import { rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Embedder } from "../lib/embedder.ts";
import { MemoryStore } from "../lib/memory-store.ts";

const data = JSON.parse(readFileSync(new URL("../../bench/embeddings/dataset.json", import.meta.url), "utf8"));
const dbPath = join(tmpdir(), `pilas-memory-test-${process.pid}.db`);

const embedder = new Embedder();
const t0 = performance.now();
embedder.warmup();
const store = new MemoryStore(dbPath, embedder);
const idByText = new Map<string, string>();

for (const n of data.notes) {
  const r = await store.save({ text: n.text, kind: "lesson", scope: "global", project: null, source: "test", force: true });
  idByText.set(r.note.id, n.id);
}
console.log(`carga+indexado de ${data.notes.length} notas: ${Math.round(performance.now() - t0)} ms (modelo ${embedder.loadMs} ms)`);

// Duplicado: misma idea con otras palabras
const dup = await store.save({
  text: "Lanzar pilas.exe desde un proceso de fondo de Hermes truena con 0x800700AA de WebView2; con Start-Process sí abre.",
  kind: "lesson", scope: "global", project: null, source: "test",
});
console.log(`duplicado → ${dup.status}${dup.status === "similar" ? ` (score ${dup.score.toFixed(3)}, ${idByText.get(dup.note.id)})` : ""}`);

let r1 = 0, r5 = 0;
const goldTop: number[] = [], wrongTop: number[] = [], gaps: number[] = [];
const lat: number[] = [];
for (const q of data.queries) {
  const t = performance.now();
  const hits = await store.search(q.q, { project: null, kinds: ["lesson"], limit: 10 });
  lat.push(performance.now() - t);
  const ids = hits.map((h) => idByText.get(h.id));
  const rank = ids.findIndex((id) => q.gold.includes(id));
  if (rank === 0) r1++;
  if (rank >= 0 && rank < 5) r5++;
  const goldHit = hits.find((h) => q.gold.includes(idByText.get(h.id)));
  const firstWrong = hits.find((h) => !q.gold.includes(idByText.get(h.id)));
  if (goldHit) goldTop.push(goldHit.score);
  if (firstWrong) wrongTop.push(firstWrong.score);
  if (goldHit && rank === 0) gaps.push(hits[0].score - hits[1].score);
}
const pct = (x: number) => `${Math.round((x / data.queries.length) * 100)}%`;
const q = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) * p)].toFixed(3);
console.log(`embeddings: R@1 ${pct(r1)}  R@5 ${pct(r5)}  consulta mediana ${q(lat, 0.5)} ms`);
console.log(`score nota correcta: p10 ${q(goldTop, 0.1)}  p50 ${q(goldTop, 0.5)}  p90 ${q(goldTop, 0.9)}`);
console.log(`score mejor incorrecta: p10 ${q(wrongTop, 0.1)}  p50 ${q(wrongTop, 0.5)}  p90 ${q(wrongTop, 0.9)}`);

// Respaldo por palabras (embedder caído)
const offline = new MemoryStore(dbPath, { ready: async () => false } as unknown as Embedder);
let f5 = 0;
for (const qq of data.queries) {
  const hits = await offline.search(qq.q, { project: null, kinds: ["lesson"], limit: 5 });
  if (hits.some((h) => qq.gold.includes(idByText.get(h.id)))) f5++;
}
console.log(`respaldo palabras (FTS5): R@5 ${pct(f5)}`);

store.db.close();
offline.db.close();
rmSync(dbPath, { force: true });
rmSync(dbPath + "-wal", { force: true });
rmSync(dbPath + "-shm", { force: true });
