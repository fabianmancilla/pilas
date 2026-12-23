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
 *  - ordenar (memory-tidy.ts, §25), con el modelo principal: las que sobran juntas → propone la que
 *    debe quedar (si son de dos proyectos, una sola para todo); y cada nota «para todo», una vez: si es de
 *    un proyecto, de un solo motor o ya caducó, propone moverla;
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
import { families, groupsOf, hash as textHash, markDistinct, PLACE_BATCH, placesOf, projectsOf, withProof } from "./memory-tidy.ts";
import { citedEvidence, citedScripts, missingEvidence } from "./memory-evidence.ts";
import { approxTokens } from "./memory-recall.ts";
import { DAY_MS, DOUBT_DAYS, type Engine, ENGINE_TAG, SIMILAR_AT, stale } from "./memory-rules.ts";
import type { MemoryStore, Note, NoteBefore, Suggestion, SuggestionKind } from "./memory-store.ts";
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
  proposed: Record<SuggestionKind, number>;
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

/** Preguntas al modelo y tiempo de una pasada: al llegar al tope sigue en la siguiente. */
const MAX_CALLS = 60;
const MAX_MS = 200_000;

/** Una pasada de cuidado. `complete` = el modelo (sin él, solo lo que no lo necesita); `judge` = el que
 *  decide qué sobra y dónde va (el principal: con el barato unía notas distintas, §25). */
export async function tend(
  store: MemoryStore,
  deps: { complete?: Complete; judge?: Complete; model?: string | null; core?: CoreIO; maxCalls?: number; now?: number; sessionsDir?: string } = {},
): Promise<TendReport> {
  const t0 = Date.now();
  const now = deps.now ?? Date.now();
  const r: TendReport = { at: now, ms: 0, evidenced: 0, missing: 0, stale: 0, archived: 0, proposed: { merge: 0, global: 0, core: 0, lesson: 0, scope: 0, engine: 0, old: 0 }, calls: 0, model: deps.model ?? null };
  const maxCalls = deps.maxCalls ?? MAX_CALLS;
  const spent = () => r.calls >= maxCalls || Date.now() - t0 > MAX_MS;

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
      const judge: Complete = (system, prompt) => {
        r.calls++;
        return (deps.judge ?? deps.complete!)(system, prompt);
      };
      // Lo que se propuso antes de distinguir «repetida» de «parecida», o sobre notas que ya no están.
      for (const g of store.suggestions("open")) {
        if ((g.kind === "merge" || g.kind === "global") && (!g.detail?.relation || g.notes.some((id) => (store.get(id)?.state ?? "archived") === "archived"))) store.dropSuggestion(g.id);
      }
      const live = store.all().filter((n) => (n.state === "new" || n.state === "active") && n.kind !== "episode");
      const vecs = store.vectorsFor(live.map((n) => n.id));
      // Las «para todo» que Pilas guardó, una vez cada una (otra si cambia su texto).
      const unplaced = live.filter((n) => n.scope === "global" && !n.pinned && n.origin !== "user" && store.meta(`place.seen:${n.id}`) !== textHash(n.text));
      const projects = unplaced.length ? projectsOf(store, unplaced) : [];
      for (let i = 0; i < unplaced.length && !spent(); i += PLACE_BATCH) {
        const batch = unplaced.slice(i, i + PLACE_BATCH);
        for (const p of await placesOf(judge, batch, projects)) {
          const detail = { why: p.why, ...(p.place === "project" ? { project: p.project } : p.place === "engine" ? { engine: p.engine } : {}) };
          const kind = p.place === "project" ? "scope" : p.place;
          if (store.suggest({ kind, notes: [p.id], text: null, detail, key: `place:${p.id}:${textHash(store.get(p.id)!.text)}` })) r.proposed[kind]++;
        }
        for (const n of batch) store.setMeta(`place.seen:${n.id}`, textHash(n.text));
      }
      // Las que sobran juntas. Las que esperan que digas dónde van, después de eso.
      const moving = new Set(store.suggestions("open").flatMap((g) => (g.kind === "scope" || g.kind === "engine" || g.kind === "old" ? g.notes : [])));
      for (const f of families(store, live.filter((n) => !moving.has(n.id)))) {
        if (spent()) break;
        const groups = await groupsOf(judge, f.notes.map((n) => withProof(store, n)));
        for (const g of groups) {
          const notes = f.notes.filter((n) => g.ids.includes(n.id)).sort((a, b) => a.createdAt - b.createdAt);
          const where = [...new Set(notes.map((n) => (n.scope === "project" ? n.project! : "")))];
          const kind = where.length > 1 ? "global" : "merge";
          // Una propuesta anterior sin contestar con alguna de estas queda dentro de la nueva.
          for (const old of store.suggestions("open")) if ((old.kind === "merge" || old.kind === "global") && old.notes.some((id) => g.ids.includes(id))) store.dropSuggestion(old.id);
          const detail = { score: +f.score.toFixed(3), relation: g.relation, ...(g.lost.length ? { lost: g.lost } : {}), ...(kind === "global" ? { projects: where.filter(Boolean) } : {}) };
          if (store.suggest({ kind, notes: notes.map((n) => n.id), text: g.text, detail, key: key(kind, g.ids) })) r.proposed[kind]++;
        }
        for (let i = 0; i < f.notes.length; i++)
          for (let j = i + 1; j < f.notes.length; j++) if (!groups.some((g) => g.ids.includes(f.notes[i].id) && g.ids.includes(f.notes[j].id))) markDistinct(store, f.notes[i], f.notes[j]);
      }
      // Lecciones de los resúmenes de cada proyecto (cuando hay varios nuevos).
      const episodes = store.all().filter((n) => n.kind === "episode" && n.scope === "project" && n.project);
      const byProject = new Map<string, Note[]>();
      for (const e of episodes) (byProject.get(e.project!) ?? byProject.set(e.project!, []).get(e.project!)!).push(e);
      for (const [project, list] of byProject) {
        if (spent()) break;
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
        if (spent()) break;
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
        if (spent()) break;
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

const before = (n: Note): NoteBefore => ({ id: n.id, text: n.text, scope: n.scope, project: n.project, tags: n.tags, state: n.state, useful: n.useful, notUseful: n.notUseful, uses: n.uses });
/** Con qué se deshace una propuesta aplicada: cómo estaban sus notas, la nota que nació y Siempre presente. */
type Undo = { notes: NoteBefore[]; made?: string; core?: string };

/**
 * Aplicar una propuesta (lo decides tú: cuenta como tuyo). `text` = el texto que dejaste (puedes
 * editarlo antes). Si alguna de sus notas ya no está, la propuesta se descarta y se avisa. Guarda cómo
 * estaba todo, para deshacerla (`undoSuggestion`).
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
  const undo: Undo = { notes: s.kind === "lesson" ? [] : (notes as Note[]).map(before) };
  let out: { note?: Note; core?: string } = {};
  if (s.kind === "merge" || s.kind === "global") {
    if (!text) throw new Error("falta el texto");
    let note = await store.merge(s.notes, text, "user");
    if (s.kind === "global") note = await store.update(note.id, { scope: "global" }, "user");
    out = { note };
  } else if (s.kind === "scope") {
    const project = String(s.detail?.project ?? "");
    if (!project) throw new Error("falta el proyecto");
    out = { note: await store.update(s.notes[0], { scope: "project", project }, "user") };
  } else if (s.kind === "engine") {
    const tag = ENGINE_TAG[s.detail?.engine as Engine];
    if (!tag) throw new Error("falta el motor");
    out = { note: await store.update(s.notes[0], { tags: [...notes[0]!.tags, tag] }, "user") };
  } else if (s.kind === "old") {
    store.archive(s.notes, { by: "user", reason: "old" });
  } else if (s.kind === "core") {
    if (!opts.core) throw new Error("no puedo escribir en Siempre presente desde aquí");
    const current = opts.core.read().trim();
    const next = `${current ? `${current}\n` : ""}- ${text}`;
    if (approxTokens(next) > opts.core.cap) throw new Error(`no cabe en Siempre presente (${approxTokens(next)} de ${opts.core.cap} tokens): edítalo y quita algo`);
    undo.core = current;
    opts.core.write(next);
    store.archive(s.notes, { by: "user", reason: "core" });
    out = { core: next };
  } else {
    const project = typeof s.detail?.project === "string" ? s.detail.project : null;
    const r = await store.save({ text, kind: "lesson", scope: project ? "project" : "global", project, source: null, origin: "retro", state: "active", force: true, approved: true, detail: { suggestion: id, from: s.notes } });
    undo.made = r.note.id;
    out = { note: r.note };
  }
  store.resolveSuggestion(id, "applied", { ...s.detail, undo });
  return out;
}

/** Deshacer una propuesta aplicada: todo como estaba, y la propuesta otra vez en espera. */
export async function undoSuggestion(store: MemoryStore, id: string, opts: { core?: CoreIO } = {}): Promise<void> {
  const s = store.suggestion(id);
  const { undo, ...detail } = (s?.detail ?? {}) as { undo?: Undo } & Record<string, unknown>;
  if (!s || s.status !== "applied" || !undo) throw new Error("eso ya no se puede deshacer");
  for (const n of undo.notes) await store.putBack(n);
  if (undo.made) store.archive([undo.made], { by: "user", reason: "undo" });
  if (undo.core !== undefined) opts.core?.write(undo.core);
  store.reopenSuggestion(id, detail);
}

export type { Suggestion };
