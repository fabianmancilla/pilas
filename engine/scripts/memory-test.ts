// Calidad del recuerdo con el modelo de embeddings real (sin Pi). docs/UX-MEMORIA.md §19.
// Uso: node engine/scripts/memory-test.ts [--real]
//
// Compara el recuerdo de antes (corte del 19 dic: coseno, piso 0.32, ventana 0.12, sin corte por
// palabras) con el de ahora (engine/lib/memory-recall.ts) sobre:
//   - el banco sintético (bench/embeddings/dataset.json): 70 notas con distractores, 48 consultas con
//     respuesta y 14 sin respuesta (lo que no debería traer nada);
//   - con --real, además, tus calificaciones: cada nota que una retrospectiva calificó, con la consulta
//     del turno en que entró (sacada de la sesión). Trabaja sobre una COPIA temporal de tu memoria,
//     solo lee las sesiones y solo imprime números. Cada caso se mide sin su propia calificación y, como en
//     un turno de verdad, «ahora» busca también con el final de la respuesta anterior.
// Cuánto pesan las calificaciones en el orden no se puede medir así todavía: cada nota calificada lo
// fue en una sola sesión. Se prueba en memory-recall-test.ts.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Embedder } from "../lib/embedder.ts";
import { approxTokens, askWith, pickRecall, TURN } from "../lib/memory-recall.ts";
import { MemoryStore, type Hit, type Kind } from "../lib/memory-store.ts";
import { projectRoot } from "../lib/project.ts";

const LIVE = ["pending", "new", "active", "doubt"] as const;
const data = JSON.parse(readFileSync(new URL("../../bench/embeddings/dataset.json", import.meta.url), "utf8"));
const dir = join(tmpdir(), `pilas-memory-test-${process.pid}`);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

// ── El recuerdo de antes (para comparar; ya no vive en el motor) ──
function before(hits: Hit[]): Hit[] {
  const scored = hits
    .map((h) => ({ ...h, score: h.cos === null ? h.score : h.cos + (h.scope === "project" ? 0.02 : 0) + 0.01 * Math.max(-3, Math.min(3, h.useful - h.notUseful)) }))
    .sort((a, b) => b.score - a.score);
  const top = scored[0]?.score ?? 0;
  const out: Hit[] = [];
  let used = 0;
  for (const h of scored) {
    if (out.length >= 6) break;
    if (h.cos !== null && (h.score < 0.32 || h.score < top - 0.12)) continue;
    const cost = approxTokens(h.text) + 6;
    if (used + cost > 800) continue;
    out.push(h);
    used += cost;
  }
  return out;
}
/** Antes, sin modelo: FTS5 con cualquier palabra de más de 2 letras (OR) y sin corte. */
function beforeWords(query: string, pool: Array<{ id: string; text: string }>): string[] {
  const words = (t: string) => new Set(t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length > 2));
  const q = [...words(query)];
  const sets = pool.map((n) => ({ n, w: words(n.text) }));
  const df = (t: string) => sets.filter((s) => s.w.has(t)).length;
  const ranked = sets
    .map((s) => ({ s, score: q.reduce((a, t) => a + (s.w.has(t) ? Math.log(1 + (pool.length - df(t) + 0.5) / (df(t) + 0.5)) : 0), 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  const out: string[] = [];
  let used = 0;
  for (const { s } of ranked) {
    if (out.length >= 6) break;
    const cost = approxTokens(s.n.text) + 6;
    if (used + cost > 800) continue;
    out.push(s.n.id);
    used += cost;
  }
  return out;
}

const pct = (x: number, n: number) => `${Math.round((x / n) * 100)}%`;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];
const row = (label: string, a: string | number, b: string | number) => console.log(`${label.padEnd(44)}${String(a).padStart(9)}${String(b).padStart(9)}`);

// ── Banco sintético ──
const embedder = new Embedder();
const t0 = performance.now();
embedder.warmup();
const store = new MemoryStore(join(dir, "banco.db"), embedder);
const benchId = new Map<string, string>();
for (const n of data.notes) {
  const r = await store.save({ text: n.text, kind: "lesson", scope: "global", project: null, source: "banco", force: true });
  benchId.set(r.note.id, n.id);
}
console.log(`banco: ${data.notes.length} notas indexadas en ${Math.round(performance.now() - t0)} ms (modelo ${embedder.loadMs} ms)\n`);

const m = { r1: [0, 0], r5: [0, 0], gold: [0, 0], noise: [0, 0], neg: [0, 0], negClean: [0, 0] };
const lat: number[] = [];
const ask = async (q: string) => {
  const t = performance.now();
  const hits = await store.search(q, { project: null, kinds: ["lesson"], limit: 200 });
  lat.push(performance.now() - t);
  return hits;
};
for (const q of data.queries) {
  const hits = await ask(q.q);
  const isGold = (id: string) => q.gold.includes(benchId.get(id));
  const old = [...hits].sort((a, b) => b.cos! - a.cos!);
  [old, hits].forEach((list, i) => {
    const rank = list.findIndex((h) => isGold(h.id));
    if (rank === 0) m.r1[i]++;
    if (rank >= 0 && rank < 5) m.r5[i]++;
  });
  [before(hits), pickRecall(hits, TURN)].forEach((chosen, i) => {
    if (chosen.some((h) => isGold(h.id))) m.gold[i]++;
    m.noise[i] += chosen.filter((h) => !isGold(h.id)).length;
  });
}
for (const q of data.negatives) {
  const hits = await ask(q);
  [before(hits), pickRecall(hits, TURN)].forEach((chosen, i) => {
    m.neg[i] += chosen.length;
    if (!chosen.length) m.negClean[i]++;
  });
}
const P = data.queries.length, N = data.negatives.length;
row("", "antes", "ahora");
row("la correcta, primera (R@1)", pct(m.r1[0], P), pct(m.r1[1], P));
row("la correcta, entre las 5 primeras (R@5)", pct(m.r5[0], P), pct(m.r5[1], P));
row("la correcta entra al turno", pct(m.gold[0], P), pct(m.gold[1], P));
row("notas de más por turno (ruido)", (m.noise[0] / P).toFixed(2), (m.noise[1] / P).toFixed(2));
row("sin respuesta: notas que entran", (m.neg[0] / N).toFixed(2), (m.neg[1] / N).toFixed(2));
row("sin respuesta: turnos limpios", pct(m.negClean[0], N), pct(m.negClean[1], N));
row("consulta (mediana, ms)", "", median(lat).toFixed(1));

// Sin modelo (se cayó o no ha cargado): solo palabras.
const down = new MemoryStore(join(dir, "banco.db"), { ready: async () => false } as unknown as Embedder);
const pool = data.notes.map((n: any) => ({ id: [...benchId].find(([, b]) => b === n.id)![0], text: n.text }));
const w = { gold: [0, 0], noise: [0, 0], neg: [0, 0] };
for (const q of data.queries) {
  const isGold = (id: string) => q.gold.includes(benchId.get(id));
  const now = pickRecall(await down.search(q.q, { project: null, kinds: ["lesson"], limit: 200 }), TURN).map((h) => h.id);
  [beforeWords(q.q, pool), now].forEach((chosen, i) => {
    if (chosen.some(isGold)) w.gold[i]++;
    w.noise[i] += chosen.filter((id) => !isGold(id)).length;
  });
}
for (const q of data.negatives) {
  const now = pickRecall(await down.search(q, { project: null, kinds: ["lesson"], limit: 200 }), TURN).map((h) => h.id);
  [beforeWords(q, pool), now].forEach((chosen, i) => (w.neg[i] += chosen.length));
}
console.log("\nsin modelo de embeddings (solo palabras)");
row("la correcta entra al turno", pct(w.gold[0], P), pct(w.gold[1], P));
row("notas de más por turno (ruido)", (w.noise[0] / P).toFixed(2), (w.noise[1] / P).toFixed(2));
row("sin respuesta: notas que entran", (w.neg[0] / N).toFixed(2), (w.neg[1] / N).toFixed(2));

// Duplicado: la misma idea con otras palabras.
const dup = await store.save({
  text: "Lanzar pilas.exe desde un proceso de fondo de Hermes truena con 0x800700AA de WebView2; con Start-Process sí abre.",
  kind: "lesson", scope: "global", project: null, source: "banco",
});
console.log(`\nla misma idea con otras palabras → ${dup.status}${dup.status === "similar" ? ` (${dup.score.toFixed(3)})` : ""}`);
store.db.close();
down.db.close();

// ── Tus calificaciones (copia temporal; solo números) ──
if (process.argv.includes("--real")) {
  const agent = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pilas", "agent");
  const src = join(agent, "memory", "memory.db");
  if (!existsSync(src)) {
    console.log(`\n--real: no hay ${src}`);
  } else {
    for (const ext of ["", "-wal", "-shm"]) if (existsSync(src + ext)) copyFileSync(src + ext, join(dir, "real.db" + ext));
    const real = new MemoryStore(join(dir, "real.db"), embedder);
    // Calificaciones de las retrospectivas, por sesión.
    const ratings: Array<{ session: string; id: string; useful: boolean }> = [];
    for (const r of real.db.prepare("SELECT session_file, result FROM retros").all() as any[]) {
      try {
        for (const f of JSON.parse(r.result)?.feedback ?? []) ratings.push({ session: r.session_file, id: f.id, useful: f.verdict === "useful" });
      } catch {
        /* resultado viejo */
      }
    }
    // Cada caso: la consulta de un turno en que entró una nota calificada (de la sesión, solo lectura).
    const cases: Array<{ session: string; project: string | null; query: string; previous: string; judged: Map<string, boolean> }> = [];
    for (const session of new Set(ratings.map((r) => r.session))) {
      if (!existsSync(session)) continue;
      let cwd: string | undefined;
      let previous = "";
      for (const line of readFileSync(session, "utf8").split("\n")) {
        let e: any;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (e.type === "session" && e.cwd) cwd = e.cwd;
        if (e.type === "message" && e.message?.role === "assistant") previous = (e.message.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim() || previous;
        if (e.type !== "custom" || e.customType !== "pilas-recall" || !e.data?.query) continue;
        const judged = new Map(ratings.filter((r) => r.session === session && (e.data.ids ?? []).includes(r.id)).map((r) => [r.id, r.useful]));
        if (judged.size) cases.push({ session, project: cwd ? projectRoot(cwd) : null, query: e.data.query, previous, judged });
      }
    }
    // Contadores = lo que dijeron las retrospectivas, sin la sesión del caso.
    const setCounts = (except: string) => {
      real.db.exec("UPDATE notes SET useful = 0, not_useful = 0");
      const up = real.db.prepare("UPDATE notes SET useful = useful + ?, not_useful = not_useful + ? WHERE id = ?");
      for (const r of ratings) if (r.session !== except) up.run(r.useful ? 1 : 0, r.useful ? 0 : 1, r.id);
    };
    const k = { useful: [0, 0], usefulN: 0, other: [0, 0], otherN: 0, notes: [0, 0] };
    for (const c of cases) {
      setCounts(c.session);
      const look = { project: c.project, kinds: ["lesson", "fact"] as Kind[], limit: 500, states: LIVE };
      const hits = await real.search(c.query, look);
      const { query, rule } = askWith(c.query, c.previous);
      const chosen = [before(hits), pickRecall(await real.search(query, { ...look, words: c.query }), rule)].map((l) => new Set(l.map((h) => h.id)));
      chosen.forEach((s, i) => (k.notes[i] += s.size));
      for (const [id, useful] of c.judged) {
        if (!hits.some((h) => h.id === id)) continue; // ya no está
        if (useful) k.usefulN++;
        else k.otherN++;
        chosen.forEach((s, i) => {
          if (s.has(id)) (useful ? k.useful : k.other)[i]++;
        });
      }
    }
    console.log(`\ntus calificaciones: ${ratings.length} de ${new Set(ratings.map((r) => r.session)).size} retrospectivas → ${cases.length} turnos, ${k.usefulN + k.otherN} pares (nota, turno) de notas que siguen en la memoria`);
    row("", "antes", "ahora");
    row("«ayudó»: sigue entrando", pct(k.useful[0], k.usefulN), pct(k.useful[1], k.usefulN));
    row("«no venía al caso»: sigue entrando", pct(k.other[0], k.otherN), pct(k.other[1], k.otherN));
    row("notas por turno", (k.notes[0] / cases.length).toFixed(2), (k.notes[1] / cases.length).toFixed(2));
    real.db.close();
  }
}
rmSync(dir, { recursive: true, force: true });
process.exit(0);
