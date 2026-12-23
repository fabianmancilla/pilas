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
 *  - lección: lo que se repite en los resúmenes de varias conversaciones de un proyecto;
 *  - lección de la fricción (M7, técnica 13): el mismo error de herramienta en 3 o más conversaciones,
 *    o tus correcciones a media tarea que se repiten en un proyecto.
 * Lo que cambia texto, alcance o «Siempre presente» es una PROPUESTA (Memoria › Por revisar › Pilas
 * propone): nada de eso se aplica sin ti.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cosine } from "./embedder.ts";
import { citedEvidence, citedScripts, missingEvidence } from "./memory-evidence.ts";
import { approxTokens } from "./memory-recall.ts";
import { DAY_MS, DOUBT_DAYS, SIMILAR_AT, stale } from "./memory-rules.ts";
import type { MemoryStore, Note, Suggestion } from "./memory-store.ts";
import { frictionsOf } from "./friction.ts";
import { recordFrictions, type Complete } from "./retro-core.ts";
import { memoryWasOff } from "./memory-taint.ts";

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
  /** Fricción nueva leída de las conversaciones (técnica 13). */
  frictions?: number;
  calls: number;
  model: string | null;
  error?: string;
};

/** Ayudó al menos tantas veces, y el triple de las que no: candidata a Siempre presente. */
const CORE_MIN_USEFUL = 5;
/** Resúmenes nuevos de un proyecto para buscar ahí una lección. */
const DISTILL_MIN_EPISODES = 3;
/** Fricción que se mira: la de los últimos 30 días; un error cuenta desde que sale en 3 conversaciones. */
const FRICTION_DAYS = 30;
const FRICTION_MIN_SESSIONS = 3;
const CORRECTIONS_MIN = 3;

const MERGE_SYSTEM =
  "Unes notas de la memoria de un asistente. Escribe UNA sola nota en español que conserve todo lo que dicen (nombres, rutas, comandos, versiones), sin repetir, en 1 a 3 frases autocontenidas. Si se contradicen, quédate con la más reciente (la última de la lista). Responde solo con el texto de la nota.";
const DISTILL_SYSTEM =
  "Lees resúmenes de conversaciones de un asistente con su usuario en un mismo proyecto. Busca reglas o datos durables que se desprendan de VARIAS conversaciones (una trampa que se repite, una preferencia, cómo se hace algo ahí). Máximo 2, cada uno autocontenido en 1 a 2 frases, en español, con nombres concretos. No repitas lo que ya está en LO QUE YA SABE. Responde solo con JSON: un arreglo de cadenas; [] si no hay nada que valga la pena.";

const FRICTION_SYSTEM =
  "Lees un error de herramienta que se repitió en varias conversaciones de un asistente de programación con su usuario. Si de ahí sale una regla durable para evitarlo (cómo se hace bien en esa máquina o proyecto, qué revisar antes), escríbela en español en 1 a 2 frases autocontenidas, con nombres concretos. Si es un error casual sin nada que aprender, o ya está en LO QUE YA SABE, responde []. Responde solo con JSON: un arreglo con a lo más una cadena.";
const CORRECTIONS_SYSTEM =
  "Lees correcciones que un usuario le hizo a su asistente a media tarea, en varias conversaciones de un mismo proyecto. Busca lo que corrige más de una vez (una preferencia, una forma de hacer algo ahí) y escríbelo como regla durable en español, 1 a 2 frases autocontenidas, con nombres concretos. Máximo 2. No repitas lo que ya está en LO QUE YA SABE. Responde solo con JSON: un arreglo de cadenas; [] si nada se repite.";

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

const clipText = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * La fricción de las conversaciones que cambiaron desde la última pasada (también las de antes de que
 * la retrospectiva la guardara). Sin subagentes ni conversaciones sin memoria.
 */
export function scanFrictions(store: MemoryStore, dir: string, now = Date.now()): number {
  // «.2»: desde que cuentan también los errores de las conversaciones con Claude Code y Codex (§24).
  const since = Math.max(Number(store.meta("friction.scan.2") ?? 0), now - FRICTION_DAYS * DAY_MS);
  let newest = since;
  let n = 0;
  const walk = (d: string, depth: number) => {
    let list;
    try {
      list = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const f of list) {
      const p = join(d, f.name);
      if (f.isDirectory()) {
        if (depth < 2) walk(p, depth + 1);
        continue;
      }
      if (!f.name.endsWith(".jsonl")) continue;
      let mtime: number;
      try {
        mtime = statSync(p).mtimeMs;
      } catch {
        continue;
      }
      if (mtime <= since) continue;
      newest = Math.max(newest, mtime);
      n += frictionsOfFile(store, p);
    }
  };
  walk(dir, 0);
  store.setMeta("friction.scan.2", String(Math.floor(newest)));
  return n;
}

function frictionsOfFile(store: MemoryStore, path: string): number {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return 0;
  }
  const entries: any[] = [];
  let cwd: string | undefined;
  // Con Claude Code o Codex, de antes de que anotaran sus errores: se sacan de las herramientas que fallaron.
  const derive = text.includes('"isError":true') && !text.includes('"kind":"error_herramienta"');
  for (const line of text.split("\n")) {
    // Solo lo que hace falta: el encabezado, su nombre, la fricción y si se pidió sin memoria.
    const wanted = line.includes('"type":"session') || line.includes('"pilas-friction"') || line.includes('"pilas-no-memory"') || (derive && (line.includes('"isError":true') || line.includes('"toolCall"')));
    if (!wanted) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === "session") {
        if (e.parentSession) return 0; // subagente
        cwd = e.cwd;
      }
      if (e.type === "session_info" && /#[0-9a-f]{8}$/i.test(String(e.name ?? ""))) return 0;
      entries.push(e);
    } catch {
      /* línea dañada */
    }
  }
  if (memoryWasOff(entries)) return 0;
  const frictions = frictionsOf(entries);
  return frictions.length ? recordFrictions(store, path, cwd, frictions) : 0;
}

/** Una pasada de cuidado. `complete` = el modelo (sin él, solo lo que no lo necesita). */
export async function tend(
  store: MemoryStore,
  deps: { complete?: Complete; model?: string | null; core?: CoreIO; maxCalls?: number; now?: number; sessionsDir?: string } = {},
): Promise<TendReport> {
  const t0 = Date.now();
  const now = deps.now ?? Date.now();
  const r: TendReport = { at: now, ms: 0, evidenced: 0, missing: 0, stale: 0, archived: 0, proposed: { merge: 0, global: 0, core: 0, lesson: 0 }, calls: 0, model: deps.model ?? null };
  const maxCalls = deps.maxCalls ?? 6;

  // 1. Evidencia de las notas de antes.
  for (const n of store.withoutEvidence()) {
    const paths = citedEvidence(n.text, n.scope === "project" ? n.project : null);
    store.setEvidence(n.id, paths);
    if (paths.length) r.evidenced++;
  }
  // Una vez: los scripts de package.json que citan las notas de antes de que contaran (se suman a sus
  // archivos; lo que ya tenían no se recalcula, para no perder un archivo que falte desde entonces).
  if (!store.meta("evidence.scripts")) {
    for (const n of store.all()) {
      if (n.kind === "episode" || n.state === "archived" || n.scope !== "project") continue;
      const scripts = citedScripts(n.text, n.project).filter((s) => !n.evidence.includes(s));
      if (!scripts.length) continue;
      store.setEvidence(n.id, [...n.evidence, ...scripts]);
      r.evidenced++;
    }
    store.setMeta("evidence.scripts", String(now));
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
  // 3b. La fricción de las conversaciones (sin modelo: solo se lee y se guarda).
  if (deps.sessionsDir) r.frictions = scanFrictions(store, deps.sessionsDir, now);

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
      // Lo que ya sabe con otras palabras no se propone (para las lecciones de la fricción).
      const knownAlready = async (lesson: string) => {
        if (!(await store.canEmbed(2000))) return false;
        const v = await store.embedDocument(lesson);
        return live.some((n) => {
          const w = vecs.get(n.id);
          return !!w && cosine(v, w) >= SIMILAR_AT;
        });
      };
      const knownFor = (project: string | null) =>
        live
          .filter((n) => n.scope === "global" || (project && n.project === project))
          .map((n) => `- ${n.text}`)
          .join("\n")
          .slice(0, 5000);
      // Fricción: el mismo error en varias conversaciones.
      const recent = store.frictionsSince(now - FRICTION_DAYS * DAY_MS);
      const groups = new Map<string, { sessions: Set<string>; projects: Set<string | null>; examples: string[] }>();
      for (const f of recent) {
        if (!f.sig) continue;
        const g = groups.get(f.sig) ?? groups.set(f.sig, { sessions: new Set(), projects: new Set(), examples: [] }).get(f.sig)!;
        g.sessions.add(f.session);
        g.projects.add(f.project);
        if (g.examples.length < 3 && !g.examples.includes(f.detail)) g.examples.push(f.detail);
      }
      const repeated = [...groups.entries()].filter(([, g]) => g.sessions.size >= FRICTION_MIN_SESSIONS).sort((a, b) => b[1].sessions.size - a[1].sessions.size);
      for (const [sig, g] of repeated) {
        if (r.calls >= maxCalls) break;
        const seenKey = `friction.seen:${hash(sig)}`;
        const seen = Number(store.meta(seenKey) ?? 0);
        if (seen && g.sessions.size < seen + FRICTION_MIN_SESSIONS) continue; // ya se miró con casi las mismas
        const project = g.projects.size === 1 ? [...g.projects][0] : null;
        const text = await ask(FRICTION_SYSTEM, `EL MISMO ERROR EN ${g.sessions.size} CONVERSACIONES:\n${g.examples.map((e) => `- ${clipText(e, 400)}`).join("\n")}\n\nLO QUE YA SABE:\n${knownFor(project) || "(nada)"}`);
        store.setMeta(seenKey, String(g.sessions.size));
        for (const lesson of parseList(text).slice(0, 1)) {
          if (await knownAlready(lesson)) continue;
          if (store.suggest({ kind: "lesson", notes: [], text: lesson, detail: { project, from: "friction", sessions: g.sessions.size, example: clipText(g.examples[0], 200) }, key: `lesson:${hash((project ?? "") + lesson)}` }))
            r.proposed.lesson++;
        }
      }
      // Tus correcciones a media tarea que se repiten en un proyecto.
      const corrections = new Map<string, typeof recent>();
      for (const f of recent) if (f.kind === "correccion_usuario" && f.project) (corrections.get(f.project) ?? corrections.set(f.project, []).get(f.project)!).push(f);
      for (const [project, list] of corrections) {
        if (r.calls >= maxCalls) break;
        const since = Number(store.meta(`friction.corr:${project}`) ?? 0);
        const fresh = list.filter((f) => f.at > since);
        if (fresh.length < CORRECTIONS_MIN || new Set(fresh.map((f) => f.session)).size < 2) continue;
        const text = await ask(CORRECTIONS_SYSTEM, `LO QUE YA SABE:\n${knownFor(project) || "(nada)"}\n\nCORRECCIONES:\n${fresh.map((f) => `- ${clipText(f.detail, 300)}`).join("\n").slice(0, 6000)}`);
        store.setMeta(`friction.corr:${project}`, String(fresh[fresh.length - 1].at));
        for (const lesson of parseList(text)) {
          if (await knownAlready(lesson)) continue;
          if (store.suggest({ kind: "lesson", notes: [], text: lesson, detail: { project, from: "corrections", count: fresh.length }, key: `lesson:${hash(project + lesson)}` })) r.proposed.lesson++;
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
    const r = await store.save({ text, kind: "lesson", scope: project ? "project" : "global", project, source: null, origin: "retro", state: "active", force: true, approved: true, detail: { suggestion: id, from: s.notes } });
    out = { note: r.note };
  }
  store.resolveSuggestion(id, "applied");
  return out;
}

export type { Suggestion };
