/**
 * El mapa de la memoria (docs/UX-MEMORIA.md §15.1): temas automáticos, notas que se parecen y qué
 * nota absorbió a cuál. Todo con los vectores que ya están en la base: no llama a ningún modelo.
 *
 * - Temas: k-medias esféricas (coseno) con arranque k-means++ determinista; el número de temas se
 *   elige por silueta entre √n/2 y n/3 (tope 12). Cada tema se nombra con sus palabras más distintivas.
 * - Parecidas: para cada nota, hasta 3 vecinas con coseno ≥ el umbral. Sin `similar`, el umbral se adapta
 *   a la memoria (el percentil 85 de todos los pares, entre 0.45 y 0.8): cada modelo de embeddings
 *   reparte los cosenos distinto y un umbral fijo deja el mapa sin líneas o lleno de ellas.
 */
import type { MemoryStore, Note } from "./memory-store.ts";

export type Topic = { id: number; label: string; words: string[]; size: number };
export type MemoryMap = {
  topics: Topic[];
  /** id de nota → tema (las que no tienen vector no tienen tema). */
  assign: Record<string, number>;
  similar: Array<{ a: string; b: string; score: number }>;
  merged: Array<{ from: string; into: string }>;
  noVector: string[];
  threshold: number;
};

const STOP = new Set(
  `para como pero porque cuando donde desde hasta sobre entre este esta estos estas ese esa esos esas aquel aquella
  que qué cual cuál quien quién cuyo todo toda todos todas otro otra otros otras mismo misma algo nada cada solo sólo
  muy más menos tanto tanta tambien también siempre nunca antes despues después luego ahora aquí alli allí ella ellos
  ellas usted ustedes nosotros vosotros tiene tienen tener hace hacen hacer puede pueden poder debe deben deber está
  están estar será serán sido sean hubo había haya usar usa usan usando uso sino cuando mientras según durante
  without with from that this these those there their them they then than when where which while would should could
  into onto about after before also always never only other others some such very more most must have has had been
  being make makes made using used uses user users does doesn done each your yours what will just like over under`
    .split(/\s+/)
    .filter(Boolean),
);

function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}][\p{L}\p{N}_-]{3,}/gu) ?? []).filter((w) => !STOP.has(w) && !/^\d+$/.test(w));
}

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalized(v: Float32Array): Float32Array {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

function dot(a: Float32Array, b: Float32Array) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** k-medias esféricas: devuelve a qué grupo va cada vector. */
function kmeans(vs: Float32Array[], k: number, seed = 42): number[] {
  const rnd = mulberry32(seed);
  const n = vs.length;
  const dim = vs[0].length;
  // k-means++ con coseno
  const centers: Float32Array[] = [vs[Math.floor(rnd() * n)]];
  const best = new Float64Array(n).fill(Infinity);
  while (centers.length < k) {
    let total = 0;
    for (let i = 0; i < n; i++) {
      const d = 1 - dot(vs[i], centers[centers.length - 1]);
      if (d < best[i]) best[i] = d;
      total += Math.max(0, best[i]) ** 2;
    }
    let r = rnd() * total;
    let pick = n - 1;
    for (let i = 0; i < n; i++) {
      r -= Math.max(0, best[i]) ** 2;
      if (r <= 0) {
        pick = i;
        break;
      }
    }
    centers.push(vs[pick]);
  }
  const assign = new Array<number>(n).fill(-1);
  for (let it = 0; it < 30; it++) {
    let moved = 0;
    for (let i = 0; i < n; i++) {
      let bi = 0;
      let bs = -Infinity;
      for (let c = 0; c < k; c++) {
        const s = dot(vs[i], centers[c]);
        if (s > bs) {
          bs = s;
          bi = c;
        }
      }
      if (assign[i] !== bi) {
        assign[i] = bi;
        moved++;
      }
    }
    if (!moved && it > 0) break;
    for (let c = 0; c < k; c++) {
      const sum = new Float32Array(dim);
      let m = 0;
      for (let i = 0; i < n; i++) {
        if (assign[i] !== c) continue;
        m++;
        for (let j = 0; j < dim; j++) sum[j] += vs[i][j];
      }
      // Grupo vacío: se vuelve a sembrar con el punto peor representado.
      if (!m) {
        let worst = 0;
        let ws = Infinity;
        for (let i = 0; i < n; i++) {
          const s = dot(vs[i], centers[assign[i]]);
          if (s < ws) {
            ws = s;
            worst = i;
          }
        }
        centers[c] = vs[worst];
        continue;
      }
      centers[c] = normalized(sum);
    }
  }
  return assign;
}

/** Silueta media (distancia coseno) sobre una muestra: qué tan separados quedan los grupos. */
function silhouette(sim: (i: number, j: number) => number, assign: number[], k: number, sample: number[]): number {
  let total = 0;
  let count = 0;
  for (const i of sample) {
    const sums = new Float64Array(k);
    const ns = new Float64Array(k);
    for (let j = 0; j < assign.length; j++) {
      if (j === i) continue;
      sums[assign[j]] += 1 - sim(i, j);
      ns[assign[j]]++;
    }
    const own = assign[i];
    if (ns[own] === 0) continue;
    const a = sums[own] / ns[own];
    let b = Infinity;
    for (let c = 0; c < k; c++) if (c !== own && ns[c]) b = Math.min(b, sums[c] / ns[c]);
    if (!Number.isFinite(b)) continue;
    total += (b - a) / Math.max(a, b);
    count++;
  }
  return count ? total / count : -1;
}

export function memoryMap(store: MemoryStore, opts: { similar?: number } = {}): MemoryMap {
  const notes = store.all().filter((n) => n.kind !== "episode");
  const raw = store.vectorsFor(notes.map((n) => n.id));
  const withVec: Note[] = notes.filter((n) => raw.has(n.id));
  const vs = withVec.map((n) => normalized(raw.get(n.id)!));
  const n = vs.length;
  // Matriz de similitud completa (n ≤ unos miles: decenas de MB como mucho).
  const M = new Float32Array(n * n);
  for (let i = 0; i < n; i++) {
    M[i * n + i] = 1;
    for (let j = i + 1; j < n; j++) M[i * n + j] = M[j * n + i] = dot(vs[i], vs[j]);
  }
  const sim = (i: number, j: number) => M[i * n + j];
  let threshold = opts.similar ?? 0.78;
  if (opts.similar === undefined && n >= 3) {
    const all: number[] = [];
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) all.push(M[i * n + j]);
    all.sort((a, b) => a - b);
    threshold = +Math.min(0.8, Math.max(0.45, all[Math.floor(0.85 * (all.length - 1))])).toFixed(3);
  }

  // Parecidas: hasta 3 vecinas por nota, sin repetir el par.
  const pairs = new Map<string, { a: string; b: string; score: number }>();
  for (let i = 0; i < n; i++) {
    const near: Array<[number, number]> = [];
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const s = sim(i, j);
      if (s >= threshold) near.push([j, s]);
    }
    near.sort((x, y) => y[1] - x[1]);
    for (const [j, s] of near.slice(0, 3)) {
      const [a, b] = withVec[i].id < withVec[j].id ? [withVec[i].id, withVec[j].id] : [withVec[j].id, withVec[i].id];
      pairs.set(`${a}|${b}`, { a, b, score: +s.toFixed(3) });
    }
  }

  // Temas
  const assign: Record<string, number> = {};
  const topics: Topic[] = [];
  if (n >= 4) {
    const rnd = mulberry32(7);
    const idx = [...Array(n).keys()];
    for (let i = idx.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [idx[i], idx[j]] = [idx[j], idx[i]];
    }
    const sample = idx.slice(0, Math.min(n, 300));
    let bestK = 1;
    let bestS = -Infinity;
    let bestA: number[] = new Array(n).fill(0);
    // Con textos cortos la silueta es baja para todo k y casi siempre gana k=2 (dos temas enormes que no
    // sirven para llevar «un tema»): se busca entre √n/2 y n/3, con un tope de 12.
    const maxK = Math.min(12, Math.floor(n / 3));
    const minK = Math.min(maxK, Math.max(2, Math.round(Math.sqrt(n) / 2)));
    for (let k = minK; k <= maxK; k++) {
      const a = kmeans(vs, k);
      const s = silhouette(sim, a, k, sample);
      if (s > bestS) {
        bestS = s;
        bestK = k;
        bestA = a;
      }
    }
    // Sin estructura alguna (silueta negativa): un solo tema.
    if (bestS < 0) {
      bestK = 1;
      bestA = new Array(n).fill(0);
    }
    // Nombres: palabras más distintivas de cada tema (TF-IDF por nota).
    const docs = withVec.map((note) => new Set(words(note.text)));
    const df = new Map<string, number>();
    for (const d of docs) for (const w of d) df.set(w, (df.get(w) ?? 0) + 1);
    const order: number[] = [];
    const sizes = new Array(bestK).fill(0);
    for (const c of bestA) sizes[c]++;
    for (let c = 0; c < bestK; c++) if (sizes[c]) order.push(c);
    order.sort((x, y) => sizes[y] - sizes[x]);
    const remap = new Map(order.map((c, i) => [c, i]));
    for (const c of order) {
      const tf = new Map<string, number>();
      for (let i = 0; i < n; i++) if (bestA[i] === c) for (const w of docs[i]) tf.set(w, (tf.get(w) ?? 0) + 1);
      const ranked = [...tf.entries()]
        .filter(([, t]) => sizes[c] < 3 || t >= 2)
        // Cobertura al cuadrado: pesa más una palabra que está en casi todas las notas del tema.
        .map(([w, t]) => [w, (t / sizes[c]) ** 2 * Math.log((n + 1) / ((df.get(w) ?? 0) + 1))] as [string, number])
        .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]));
      const top = ranked.slice(0, 3).map(([w]) => w);
      topics.push({ id: remap.get(c)!, label: top.length ? top.join(" · ") : `tema ${remap.get(c)! + 1}`, words: top, size: sizes[c] });
    }
    for (let i = 0; i < n; i++) assign[withVec[i].id] = remap.get(bestA[i])!;
  }

  const merged: MemoryMap["merged"] = [];
  for (const e of store.eventsSince(0, ["merged"])) {
    const into = (e.detail as any)?.into;
    if (typeof into === "string") merged.push({ from: e.noteId, into });
  }

  return {
    topics: topics.sort((a, b) => a.id - b.id),
    assign,
    similar: [...pairs.values()].sort((a, b) => b.score - a.score),
    merged,
    noVector: notes.filter((x) => !raw.has(x.id)).map((x) => x.id),
    threshold,
  };
}
