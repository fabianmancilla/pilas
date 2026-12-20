/**
 * Pilas · la memoria se cuida sola (M6, docs/UX-MEMORIA.md §20), en ratos libres: la lanza Pilas
 * (src-tauri/src/tend.rs) una vez al día cuando no hay tareas trabajando, o tú desde Memoria.
 *
 * Sin modelo, siempre:
 *  - evidencia: a las notas que no la tienen (de antes del esquema v3) se les buscan las rutas que
 *    citan; las que citan algo que ya no existe → en duda («ya no existe …»);
 *  - vigencia: lo que Pilas aprendió sola y lleva 90 días sin refuerzo → en duda («sin refuerzo»);
 *  - lo que lleva 30 días en duda → Papelera (otros 30 días para regresarlo);
 *  - una nota «para todo» que ayudó muchas veces → propone pasarla a Siempre presente.
 * Con modelo (si hay uno con cuenta; pocas llamadas y nunca la misma propuesta dos veces):
 *  - unir: dos notas que dicen casi lo mismo (≥ 0.80) → propone el texto unido;
 *  - para todo: lo mismo en dos proyectos → propone una sola nota para todo;
 *  - lección: lo que se repite en los resúmenes de varias conversaciones de un proyecto.
 * Lo que cambia texto, alcance o «Siempre presente» es una PROPUESTA (Memoria › Por revisar › Pilas
 * propone): nada de eso se aplica sin ti.
 */
import { createHash } from "node:crypto";
import { cosine } from "./embedder.ts";
import { citedPaths, missingEvidence } from "./memory-evidence.ts";
import { approxTokens } from "./memory-recall.ts";
import { DAY_MS, DOUBT_DAYS, SIMILAR_AT, stale } from "./memory-rules.ts";
import type { MemoryStore, Note, Suggestion } from "./memory-store.ts";
import type { Complete } from "./retro-core.ts";

/** Siempre presente (core.md): solo lo escribes tú; aplicar una propuesta es escribirlo tú. */
export type CoreIO = { read(): string; write(text: string): void; cap: number };

export type TendReport = {
  at: number;
  ms: number;
  evidenced: number;
  missing: number;
  stale: number;
  archived: number;
  proposed: { merge: number; global: number; core: number; lesson: number };
  calls: number;
  model: string | null;
  error?: string;
};

/** Ayudó al menos tantas veces, y el triple de las que no: candidata a Siempre presente. */
const CORE_MIN_USEFUL = 5;
/** Resúmenes nuevos de un proyecto para buscar ahí una lección. */
const DISTILL_MIN_EPISODES = 3;

const MERGE_SYSTEM =
  "Unes notas de la memoria de un asistente. Escribe UNA sola nota en español que conserve todo lo que dicen (nombres, rutas, comandos, versiones), sin repetir, en 1 a 3 frases autocontenidas. Si se contradicen, quédate con la más reciente (la última de la lista). Responde solo con el texto de la nota.";
const DISTILL_SYSTEM =
  "Lees resúmenes de conversaciones de un asistente con su usuario en un mismo proyecto. Busca reglas o datos durables que se desprendan de VARIAS conversaciones (una trampa que se repite, una preferencia, cómo se hace algo ahí). Máximo 2, cada uno autocontenido en 1 a 2 frases, en español, con nombres concretos. No repitas lo que ya está en LO QUE YA SABE. Responde solo con JSON: un arreglo de cadenas; [] si no hay nada que valga la pena.";

const key = (kind: string, parts: string[]) => `${kind}:${[...parts].sort().join(",")}`;
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function parseList(text: string): string[] {
  const m = text.match(/\[[\s\S]*\]/);
  if (!m) return [];
  try {
    const v = JSON.parse(m[0]);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 10).map((x) => x.trim()).slice(0, 2) : [];
  } catch {
    return [];
  }
}

/** Una pasada de cuidado. `complete` = el modelo (sin él, solo lo que no lo necesita). */
export async function tend(store: MemoryStore, deps: { complete?: Complete; model?: string | null; core?: CoreIO; maxCalls?: number; now?: number } = {}): Promise<TendReport> {
  const t0 = Date.now();
  const now = deps.now ?? Date.now();
  const r: TendReport = { at: now, ms: 0, evidenced: 0, missing: 0, stale: 0, archived: 0, proposed: { merge: 0, global: 0, core: 0, lesson: 0 }, calls: 0, model: deps.model ?? null };
  const maxCalls = deps.maxCalls ?? 6;

  // 1. Evidencia de las notas de antes.
  for (const n of store.withoutEvidence()) {
    const paths = citedPaths(n.text, n.scope === "project" ? n.project : null);
    store.setEvidence(n.id, paths);
    if (paths.length) r.evidenced++;
  }
  // 2. Lo que se apoya en algo que ya no existe, y lo que se quedó sin refuerzo.
  for (const n of store.all()) {
    if (n.state !== "new" && n.state !== "active") continue;
    const missing = n.evidence.length ? missingEvidence(n) : [];
    if (missing.length) {
      store.setState([n.id], "doubt", { by: "pilas", reason: "evidence", detail: { missing } });
      r.missing++;
    } else if (stale(n, now)) {
      store.setState([n.id], "doubt", { by: "pilas", reason: "stale", detail: { since: n.reinforcedAt } });
      r.stale++;
    }
  }
  // 3. Mucho tiempo en duda: a la Papelera.
  for (const n of store.all()) {
    if (n.state === "doubt" && now - store.doubtSince(n) > DOUBT_DAYS * DAY_MS) {
      store.archive([n.id], { by: "pilas", reason: "doubt-30" });
      r.archived++;
    }
  }
  // 4. Para Siempre presente (sin modelo): lo «para todo» que ayudó muchas veces.
  const coreText = deps.core?.read() ?? "";
  for (const n of store.all()) {
    if (n.scope !== "global" || n.kind === "episode" || n.state !== "active") continue;
    if (n.useful < CORE_MIN_USEFUL || n.useful < 3 * n.notUseful || coreText.includes(n.text)) continue;
    if (store.suggest({ kind: "core", notes: [n.id], text: n.text, detail: { useful: n.useful, notUseful: n.notUseful }, key: key("core", [n.id]) })) r.proposed.core++;
  }

  // 5. Con modelo: unir, para todo, lecciones de los resúmenes.
  if (deps.complete) {
    const ask = async (system: string, prompt: string) => {
      r.calls++;
      return (await deps.complete!(system, prompt)).text.trim();
    };
    try {
      const live = store.all().filter((n) => (n.state === "new" || n.state === "active") && n.kind !== "episode");
      const vecs = store.vectorsFor(live.map((n) => n.id));
      const pairs: Array<{ a: Note; b: Note; score: number }> = [];
      for (let i = 0; i < live.length; i++)
        for (let j = i + 1; j < live.length; j++) {
          const a = live[i], b = live[j];
          const va = vecs.get(a.id), vb = vecs.get(b.id);
          if (!va || !vb || a.kind !== b.kind) continue;
          const score = cosine(va, vb);
          if (score >= SIMILAR_AT) pairs.push({ a, b, score });
        }
      pairs.sort((x, y) => y.score - x.score);
      for (const { a, b, score } of pairs) {
        if (r.calls >= maxCalls) break;
        const crossProject = a.scope === "project" && b.scope === "project" && a.project !== b.project;
        const kind = crossProject ? "global" : "merge";
        const k = key(kind, [a.id, b.id]);
        if (store.hasSuggestion(k)) continue;
        const [first, second] = a.createdAt <= b.createdAt ? [a, b] : [b, a];
        const text = await ask(MERGE_SYSTEM, `NOTAS (de la más vieja a la más reciente):\n- (${day(first.updatedAt)}) ${first.text}\n- (${day(second.updatedAt)}) ${second.text}`);
        if (text.length < 10) continue;
        if (store.suggest({ kind, notes: [first.id, second.id], text: text.slice(0, 2000), detail: { score: +score.toFixed(3), projects: crossProject ? [a.project, b.project] : undefined }, key: k })) r.proposed[kind]++;
      }
      // Lecciones de los resúmenes de cada proyecto (cuando hay varios nuevos).
      const episodes = store.all().filter((n) => n.kind === "episode" && n.scope === "project" && n.project);
      const byProject = new Map<string, Note[]>();
      for (const e of episodes) (byProject.get(e.project!) ?? byProject.set(e.project!, []).get(e.project!)!).push(e);
      for (const [project, list] of byProject) {
        if (r.calls >= maxCalls) break;
        const since = Number(store.meta(`distill:${project}`) ?? 0);
        const fresh = list.filter((e) => e.createdAt > since).sort((x, y) => x.createdAt - y.createdAt);
        if (fresh.length < DISTILL_MIN_EPISODES) continue;
        const known = live.filter((n) => n.scope === "global" || n.project === project).map((n) => `- ${n.text}`).join("\n").slice(0, 6000);
        const text = await ask(DISTILL_SYSTEM, `LO QUE YA SABE:\n${known || "(nada)"}\n\nRESÚMENES:\n${fresh.map((e) => `- (${day(e.createdAt)}) ${e.text}`).join("\n").slice(0, 8000)}`);
        store.setMeta(`distill:${project}`, String(fresh[fresh.length - 1].createdAt));
        for (const lesson of parseList(text)) {
          // Lo que ya sabe con otras palabras no se propone.
          if (await store.canEmbed(2000)) {
            const v = await store.embedDocument(lesson);
            if (live.some((n) => {
              const w = vecs.get(n.id);
              return !!w && cosine(v, w) >= SIMILAR_AT;
            })) continue;
          }
          if (store.suggest({ kind: "lesson", notes: fresh.map((e) => e.id), text: lesson, detail: { project }, key: `lesson:${hash(project + lesson)}` })) r.proposed.lesson++;
        }
      }
    } catch (err) {
      r.error = err instanceof Error ? err.message : String(err);
    }
  }
  r.ms = Date.now() - t0;
  store.setMeta("tend.last", JSON.stringify(r));
  return r;
}

/** La última pasada (para «Pilas la cuidó hace 2 h»). */
export function lastTend(store: MemoryStore): TendReport | null {
  try {
    return JSON.parse(store.meta("tend.last") ?? "null");
  } catch {
    return null;
  }
}

/**
 * Aplicar una propuesta (lo decides tú: cuenta como tuyo). `text` = el texto que dejaste (puedes
 * editarlo antes). Si alguna de sus notas ya no está, la propuesta se descarta y se avisa.
 */
export async function applySuggestion(store: MemoryStore, id: string, opts: { text?: string; core?: CoreIO } = {}): Promise<{ note?: Note; core?: string }> {
  const s = store.suggestion(id);
  if (!s || s.status !== "open") throw new Error("esa propuesta ya no está");
  const text = (opts.text ?? s.text ?? "").trim();
  const notes = s.notes.map((n) => store.get(n));
  const gone = s.kind !== "lesson" && notes.some((n) => !n || n.state === "archived");
  if (gone) {
    store.resolveSuggestion(id, "dismissed");
    throw new Error("sus notas cambiaron desde que Pilas lo propuso; la quité");
  }
  let out: { note?: Note; core?: string } = {};
  if (s.kind === "merge" || s.kind === "global") {
    if (!text) throw new Error("falta el texto");
    let note = await store.merge(s.notes, text, "user");
    if (s.kind === "global") note = await store.update(note.id, { scope: "global" }, "user");
    out = { note };
  } else if (s.kind === "core") {
    if (!opts.core) throw new Error("no puedo escribir en Siempre presente desde aquí");
    const current = opts.core.read().trim();
    const next = `${current ? `${current}\n` : ""}- ${text}`;
    if (approxTokens(next) > opts.core.cap) throw new Error(`no cabe en Siempre presente (${approxTokens(next)} de ${opts.core.cap} tokens): edítalo y quita algo`);
    opts.core.write(next);
    store.archive(s.notes, { by: "user", reason: "core" });
    out = { core: next };
  } else {
    const project = typeof s.detail?.project === "string" ? s.detail.project : null;
    const r = await store.save({ text, kind: "lesson", scope: project ? "project" : "global", project, source: null, origin: "retro", state: "active", force: true, detail: { suggestion: id, from: s.notes } });
    out = { note: r.note };
  }
  store.resolveSuggestion(id, "applied");
  return out;
}

export type { Suggestion };
