// Mini benchmark de embeddings para la memoria de Pilas.
// Uso:  node bench.mjs <clave>      (una configuración, en su propio proceso)
//       node bench.mjs all          (todas, una tras otra)
//       node bench.mjs report       (tabla con lo que haya en results/)
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS = join(HERE, "results");
const DATA = JSON.parse(readFileSync(join(HERE, "dataset.json"), "utf8"));
const CACHE = process.env.PILAS_MODELS_DIR || join(homedir(), ".pilas", "models", "hf");

const HARRIER_Q = "Instruct: Given a user question, retrieve the memory notes that answer it\nQuery: ";
const QWEN_Q = "Instruct: Given a user question, retrieve the memory notes that answer it\nQuery:";

/** Configuraciones. kind: "tjs" = transformers.js en CPU (onnxruntime-node); "http" = servidor OpenAI-compatible. */
const CONFIGS = {
  "harrier-270m-q8": { kind: "tjs", model: "onnx-community/harrier-oss-v1-270m-ONNX", dtype: "q8", pooling: "last_token", q: HARRIER_Q, d: "" },
  "harrier-270m-q4": { kind: "tjs", model: "onnx-community/harrier-oss-v1-270m-ONNX", dtype: "q4", pooling: "last_token", q: HARRIER_Q, d: "" },
  "harrier-0.6b-q8": { kind: "tjs", model: "onnx-community/harrier-oss-v1-0.6b-ONNX", dtype: "q8", pooling: "last_token", q: HARRIER_Q, d: "" },
  "harrier-0.6b-q4": { kind: "tjs", model: "onnx-community/harrier-oss-v1-0.6b-ONNX", dtype: "q4", pooling: "last_token", q: HARRIER_Q, d: "" },
  "qwen3-0.6b-q8": { kind: "tjs", model: "onnx-community/Qwen3-Embedding-0.6B-ONNX", dtype: "q8", pooling: "last_token", q: QWEN_Q, d: "" },
  "embgemma2-q8": { kind: "tjs", model: "onnx-community/embeddinggemma-2-ONNX", dtype: "q8", pooling: "mean", q: "task: search result | query: ", d: "title: none | text: " },
  "embgemma2-q4": { kind: "tjs", model: "onnx-community/embeddinggemma-2-ONNX", dtype: "q4", pooling: "mean", q: "task: search result | query: ", d: "title: none | text: " },
  "embgemma300m-q4": { kind: "tjs", model: "onnx-community/embeddinggemma-300m-ONNX", dtype: "q4", pooling: "mean", q: "task: search result | query: ", d: "title: none | text: " },
  // El mismo modelo que corre en la NPU, pero en CPU: separa "modelo" de "hardware/cuantización".
  "embgemma300m-q8": { kind: "tjs", model: "onnx-community/embeddinggemma-300m-ONNX", dtype: "q8", pooling: "mean", q: "task: search result | query: ", d: "title: none | text: " },
  "nomic-v1.5-lmstudio": {
    kind: "http", url: "http://localhost:1234/v1/embeddings", model: "text-embedding-nomic-embed-text-v1.5",
    q: "search_query: ", d: "search_document: ", device: "iGPU (LM Studio)",
  },
  "embgemma300m-npu": {
    kind: "http", url: "http://127.0.0.1:52625/v1/embeddings", model: "embed-gemma:300m",
    flmTask: true, device: "NPU (FastFlowLM)",
  },
};

// ---------- métricas ----------
function evaluate(scoresPerQuery) {
  let r1 = 0, r5 = 0, mrr = 0;
  const misses = [];
  DATA.queries.forEach((q, i) => {
    const ranked = scoresPerQuery[i].map((s, j) => [s, DATA.notes[j].id]).sort((a, b) => b[0] - a[0]).map((x) => x[1]);
    const rank = ranked.findIndex((id) => q.gold.includes(id));
    if (rank === 0) r1++;
    if (rank >= 0 && rank < 5) r5++;
    if (rank >= 0 && rank < 10) mrr += 1 / (rank + 1);
    if (rank !== 0) misses.push({ q: q.q, gold: q.gold, got: ranked.slice(0, 3), rank: rank + 1 });
  });
  const n = DATA.queries.length;
  return { r1: r1 / n, r5: r5 / n, mrr: mrr / n, misses };
}

// ---------- BM25 (línea base léxica, como haría SQLite FTS5) ----------
const fold = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const STOP = new Set("de la el en y a que los las un una se del por con para es al lo como su no o mas pero sus le ya hay si sin sobre este esta qué que cómo como me mi yo the to a of is how do i".split(" "));
const tok = (s) => fold(s).split(/[^a-z0-9.\-_]+/).filter((w) => w.length > 1 && !STOP.has(w));
function bm25Scores() {
  const docs = DATA.notes.map((n) => tok(n.text));
  const N = docs.length, avg = docs.reduce((a, d) => a + d.length, 0) / N;
  const df = new Map();
  docs.forEach((d) => new Set(d).forEach((w) => df.set(w, (df.get(w) ?? 0) + 1)));
  const k1 = 1.2, b = 0.75;
  return DATA.queries.map((q) => {
    const qt = tok(q.q);
    return docs.map((d) => {
      let s = 0;
      for (const w of qt) {
        const f = d.filter((x) => x === w).length;
        if (!f) continue;
        const idf = Math.log(1 + (N - df.get(w) + 0.5) / (df.get(w) + 0.5));
        s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avg)));
      }
      return s;
    });
  });
}

/** Reciprocal Rank Fusion de dos listas de puntajes. */
function rrf(a, b, k = 60) {
  const ranks = (row) => {
    const order = row.map((s, j) => [s, j]).sort((x, y) => y[0] - x[0]);
    const r = new Array(row.length);
    order.forEach(([, j], i) => (r[j] = i));
    return r;
  };
  return a.map((rowA, i) => {
    const ra = ranks(rowA), rb = ranks(b[i]);
    return rowA.map((_, j) => 1 / (k + ra[j]) + 1 / (k + rb[j]));
  });
}

const dot = (u, v) => u.reduce((s, x, i) => s + x * v[i], 0);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const p90 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length * 0.9)]; };
const norm = (v) => { const n = Math.hypot(...v); return v.map((x) => x / n); };

// ---------- una configuración ----------
async function runOne(key) {
  const cfg = CONFIGS[key];
  if (!cfg) throw new Error(`configuración desconocida: ${key}`);
  const rssBefore = process.memoryUsage().rss;
  let embed;
  const t0 = performance.now();

  if (cfg.kind === "tjs") {
    const { AutoModel, AutoTokenizer, env, mean_pooling } = await import("@huggingface/transformers");
    env.cacheDir = CACHE;
    const tokenizer = await AutoTokenizer.from_pretrained(cfg.model);
    const model = await AutoModel.from_pretrained(cfg.model, { dtype: cfg.dtype, device: "cpu" });
    embed = async (text) => {
      const inputs = tokenizer([text], { padding: true, truncation: true });
      const out = await model(inputs);
      // Los ONNX de harrier y EmbeddingGemma 2 ya traen pooling + proyección (sentence_embedding).
      let t = out.sentence_embedding;
      if (!t) {
        const h = out.last_hidden_state;
        t = cfg.pooling === "mean" ? mean_pooling(h, inputs.attention_mask) : h.slice(null, -1); // una sola secuencia: sin relleno
      }
      return norm(Array.from(t.data));
    };
  } else {
    embed = async (text, kind) => {
      const input = cfg.flmTask ? { text, task: kind === "q" ? "query" : "document", ...(kind === "d" ? { title: "none" } : {}) } : (kind === "q" ? cfg.q : cfg.d) + text;
      const res = await fetch(cfg.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: cfg.model, input }),
      });
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
      const json = await res.json();
      return norm(json.data[0].embedding);
    };
  }
  // calentamiento (incluye la carga perezosa en servidores)
  await embed(cfg.kind === "tjs" ? cfg.q + "hola" : "hola", "q");
  const loadMs = performance.now() - t0;

  const docLat = [], docVecs = [];
  for (const n of DATA.notes) {
    const t = performance.now();
    docVecs.push(await embed(cfg.kind === "tjs" ? cfg.d + n.text : n.text, "d"));
    docLat.push(performance.now() - t);
  }
  const qLat = [], qVecs = [];
  for (const q of DATA.queries) {
    const t = performance.now();
    qVecs.push(await embed(cfg.kind === "tjs" ? cfg.q + q.q : q.q, "q"));
    qLat.push(performance.now() - t);
  }
  const rssAfter = process.memoryUsage().rss;

  const dense = qVecs.map((qv) => docVecs.map((dv) => dot(qv, dv)));
  const denseEval = evaluate(dense);
  const hybridEval = evaluate(rrf(dense, bm25Scores()));
  const out = {
    key,
    model: cfg.model,
    dtype: cfg.dtype ?? "-",
    device: cfg.device ?? "CPU (onnxruntime-node)",
    dims: docVecs[0].length,
    loadMs: Math.round(loadMs),
    queryMsMedian: +median(qLat).toFixed(1),
    queryMsP90: +p90(qLat).toFixed(1),
    docMsMedian: +median(docLat).toFixed(1),
    rssMB: cfg.kind === "tjs" ? Math.round((rssAfter - rssBefore) / 1e6) : null,
    dense: { r1: denseEval.r1, r5: denseEval.r5, mrr: denseEval.mrr },
    hybrid: { r1: hybridEval.r1, r5: hybridEval.r5, mrr: hybridEval.mrr },
    misses: denseEval.misses,
  };
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(join(RESULTS, `${key}.json`), JSON.stringify(out, null, 2));
  console.log(`${key}: R@1 ${(out.dense.r1 * 100).toFixed(0)}%  R@5 ${(out.dense.r5 * 100).toFixed(0)}%  MRR ${out.dense.mrr.toFixed(3)}  | híbrido R@1 ${(out.hybrid.r1 * 100).toFixed(0)}%  | consulta ${out.queryMsMedian} ms  | RAM ${out.rssMB ?? "-"} MB  | carga ${out.loadMs} ms`);
}

function report() {
  const bm = evaluate(bm25Scores());
  const rows = existsSync(RESULTS)
    ? readdirSync(RESULTS).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(RESULTS, f), "utf8")))
    : [];
  rows.sort((a, b) => b.dense.mrr - a.dense.mrr);
  const pct = (x) => `${(x * 100).toFixed(0)}%`;
  console.log(`Consultas: ${DATA.queries.length} · Notas: ${DATA.notes.length}\n`);
  console.log("| Configuración | Dispositivo | R@1 | R@5 | MRR | Híbrido R@1 | Híbrido R@5 | Consulta (mediana) | RAM | Carga |");
  console.log("|---|---|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    console.log(`| ${r.key} | ${r.device} | ${pct(r.dense.r1)} | ${pct(r.dense.r5)} | ${r.dense.mrr.toFixed(3)} | ${pct(r.hybrid.r1)} | ${pct(r.hybrid.r5)} | ${r.queryMsMedian} ms | ${r.rssMB ?? "-"} MB | ${(r.loadMs / 1000).toFixed(1)} s |`);
  }
  console.log(`| BM25 (solo palabras) | CPU | ${pct(bm.r1)} | ${pct(bm.r5)} | ${bm.mrr.toFixed(3)} | - | - | <1 ms | - | - |`);
}

const arg = process.argv[2];
if (arg === "report") report();
else if (arg === "all") {
  for (const key of Object.keys(CONFIGS).filter((k) => CONFIGS[k].kind === "tjs")) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), key], { stdio: "inherit" });
    if (r.status !== 0) console.error(`(falló ${key})`);
  }
  report();
} else if (arg) await runOne(arg);
else console.log(`Uso: node bench.mjs <${Object.keys(CONFIGS).join("|")}|all|report>`);
