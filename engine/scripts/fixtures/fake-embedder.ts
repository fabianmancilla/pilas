// Embedder falso para pruebas sin modelo: bolsa de palabras (sin acentos, minúsculas) repartida en
// 256 dimensiones y normalizada. El mismo texto da coseno 1; textos con palabras en común, algo más
// que cero. Tiene la misma forma que `Embedder` (lo que usan MemoryStore y el ayudante de memoria).
import type { Embedder } from "../../lib/embedder.ts";

const DIMS = 256;

function hash(w: string): number {
  let h = 2166136261;
  for (let i = 0; i < w.length; i++) {
    h ^= w.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % DIMS;
}

export function bagOfWords(text: string): Float32Array {
  const v = new Float32Array(DIMS);
  const words = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2);
  for (const w of words) v[hash(w)] += 1;
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < DIMS; i++) v[i] /= norm;
  return v;
}

export function fakeEmbedder(): Embedder {
  const e = {
    status: "ready",
    error: undefined,
    loadMs: 0,
    mode: "local",
    warmup: () => Promise.resolve(),
    ready: async () => true,
    embedQuery: async (t: string) => bagOfWords(t),
    embedDocument: async (t: string) => bagOfWords(t),
    embedText: async (t: string) => bagOfWords(t),
  };
  return e as unknown as Embedder;
}
