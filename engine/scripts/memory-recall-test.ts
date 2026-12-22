// Recuerdo (M5, docs/UX-MEMORIA.md §19) sin modelo: términos, cobertura de palabras, peso de las
// calificaciones, el corte, el modo «solo palabras» y reconciliar al escribir (desde 0.80).
// Uso: node engine/scripts/memory-recall-test.ts
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Embedder } from "../lib/embedder.ts";
import { cosine } from "../lib/embedder.ts";
import { askWith, fuse, HANDOFF, LexicalIndex, pickRecall, ratingBoost, terms, THREAD, TURN } from "../lib/memory-recall.ts";
import { SAME_AT, SIMILAR_AT } from "../lib/memory-rules.ts";
import { MemoryStore } from "../lib/memory-store.ts";
import { bagOfWords, fakeEmbedder } from "./fixtures/fake-embedder.ts";

let failed = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}`);
  if (!ok) failed++;
};

// ── Términos y cobertura ──
check(JSON.stringify(terms("¿Cómo publico la tienda con Vercel en producción?")) === JSON.stringify(["publi", "tiend", "verce", "produ"]), "términos: sin acentos ni palabras vacías, recortados a 5 letras");
const idx = new LexicalIndex([
  { id: "a", text: "La tienda publica con vercel deploy --prod desde main." },
  { id: "b", text: "La tienda usa la paleta azul de la marca." },
  { id: "c", text: "Las campañas de la marca salen los martes." },
]);
const cov = idx.coverage("cómo publico la tienda en vercel");
check((cov.get("a") ?? 0) > (cov.get("b") ?? 0) && !cov.has("c"), "cobertura: la que trae lo raro de la consulta gana; sin nada en común, no aparece");
check((cov.get("a") ?? 0) <= 1 && (cov.get("a") ?? 0) > 0.8, "cobertura entre 0 y 1");
check((idx.coverage("verc").get("a") ?? 0) === 1, "un término corto vale como inicio de uno largo («verc» → vercel)");

// ── Calificaciones ──
check(ratingBoost(0, 0) === 0, "sin calificar no mueve nada");
check(ratingBoost(3, 0) > ratingBoost(1, 0) && ratingBoost(1, 0) > 0, "más «ayudó», más arriba (poco a poco)");
check(ratingBoost(0, 2) < 0 && ratingBoost(0, 50) >= -0.05 && ratingBoost(50, 0) <= 0.05, "«no venía al caso» baja; nunca más de ±0.05");
check(ratingBoost(2, 2) === 0, "mitad y mitad: neutra (antes contaba el neto)");
const same = { cos: 0.5, lex: 0.2, project: false };
check(fuse({ ...same, useful: 2, notUseful: 0 }) > fuse({ ...same, useful: 0, notUseful: 0 }), "a parecido igual, la que ayudó va primero");
check(fuse({ cos: 0.4, lex: 1, project: false, useful: 0, notUseful: 0 }) > fuse({ cos: 0.5, lex: 0, project: false, useful: 0, notUseful: 0 }), "las palabras exactas pesan (híbrido)");

// ── El corte ──
const hit = (score: number, via: "embeddings" | "palabras" = "embeddings", text = "x".repeat(70)) => ({ score, via, text });
const picked = pickRecall([hit(0.6), hit(0.56), hit(0.53), hit(0.5)], TURN);
check(picked.length === 2, "solo lo que está a 0.06 o menos de la mejor");
check(pickRecall([hit(0.35), hit(0.34)], TURN).length === 0, "nada bajo el piso (0.36)");
check(pickRecall(Array.from({ length: 10 }, () => hit(0.5)), TURN).length === 5, "como mucho 5 por turno");
const of = (score: number, scope: string) => ({ ...hit(score), scope });
check(pickRecall([of(0.52, "global"), of(0.5, "project")], THREAD).map((h) => h.scope).join() === "project", "a lo «para todo» se le pide más parecido que a lo del proyecto");
check(pickRecall([{ ...hit(0.25, "palabras"), scope: "global" }], THREAD).length === 0, "sin modelo, una nota «para todo» no entra por compartir una palabra");
check(pickRecall([of(0.58, "global"), of(0.5, "project")], THREAD).map((h) => h.scope).join() === "project", "la que no puede entrar no le sube la vara a las demás");

// ── Con qué se busca ──
const first = askWith("cómo publico la tienda", "");
check(first.rule === TURN && first.query === "cómo publico la tienda", "primer mensaje: solo lo que pediste");
const next = askWith("sí, hazlo", `${"x".repeat(2000)} ¿Publico la tienda en Vercel?`);
check(next.rule === THREAD && next.query.startsWith("sí, hazlo\n") && next.query.endsWith("¿Publico la tienda en Vercel?") && next.query.length < 720, "después: con el final de la última respuesta, y con su propio corte");
check(pickRecall(Array.from({ length: 10 }, () => hit(0.5)), HANDOFF).length === 3, "a quien no ve la conversación, como mucho 3");
check(pickRecall([hit(0.5, "embeddings", "x".repeat(2000)), hit(0.5, "embeddings", "x".repeat(700))], TURN, 300).length === 1, "respeta el presupuesto de tokens");
check(pickRecall([hit(0.15, "palabras"), hit(0.1, "palabras")], TURN).length === 0 && pickRecall([hit(0.6, "palabras"), hit(0.3, "palabras")], TURN).length === 1, "solo palabras: piso 0.2 y cerca de la mejor (antes entraba todo)");

// ── Almacén: solo palabras y reconciliar ──
const dir = join(tmpdir(), `pilas-memory-recall-${process.pid}`);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const store = new MemoryStore(join(dir, "memory.db"), fakeEmbedder());
const a = await store.save({ text: "La tienda publica con vercel deploy --prod desde la rama main.", kind: "fact", scope: "global", project: null, source: null, origin: "user" });
await store.save({ text: "Los correos de la campaña de Acme salen los martes a las 10.", kind: "fact", scope: "global", project: null, source: null, origin: "user" });
const down = new MemoryStore(join(dir, "memory.db"), { ready: async () => false } as unknown as Embedder);
const wordsHits = await down.search("cómo publico la tienda en vercel", { project: null, kinds: ["fact"], limit: 10 });
check(wordsHits[0]?.id === a.note.id && wordsHits[0].via === "palabras" && wordsHits[0].cos === null, "sin modelo: busca por palabras");
check(pickRecall(await down.search("receta de chilaquiles verdes", { project: null, kinds: ["fact"], limit: 10 }), TURN).length === 0, "sin modelo, algo que no tiene que ver no trae notas");
const both = await store.search("cómo publico la tienda en vercel", { project: null, kinds: ["fact"], limit: 10 });
check(both[0]?.id === a.note.id && both[0].cos !== null && both[0].lex > 0, "con modelo: híbrido, con sus partes a la vista");

// Una parecida (0.80–0.90): quien escribe decide; la retrospectiva (que ya vio las parecidas) solo cuenta la misma.
const base = "Para publicar la tienda usa vercel deploy prod desde main revisa variables entorno antes subir cambios grandes viernes";
const near = "Para publicar la tienda usa vercel deploy prod desde main revisa variables entorno antes subir cambios urgentes lunes";
const c = cosine(bagOfWords(base), bagOfWords(near));
check(c >= SIMILAR_AT && c < SAME_AT, `el par de prueba se parece entre 0.80 y 0.90 (${c.toFixed(2)})`);
const kept = await store.save({ text: base, kind: "lesson", scope: "global", project: null, source: "r1.jsonl", origin: "tool" });
const again = await store.save({ text: near, kind: "lesson", scope: "global", project: null, source: "r2.jsonl", origin: "tool" });
check(again.status === "similar" && again.note.id === kept.note.id, "una parecida desde 0.80: no se guarda sola, se ofrece la que ya está");
const retro = await store.save({ text: near, kind: "lesson", scope: "global", project: null, source: "r2.jsonl", origin: "retro", similarAt: SAME_AT });
check(retro.status === "saved", "la retrospectiva la guarda (queda en «Se parecen» para unirlas)");

store.db.close();
down.db.close();
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FALLA(S)` : "\ntodo bien");
process.exit(failed ? 1 : 0);
