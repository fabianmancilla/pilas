/**
 * Pilas · ordenar lo que ya sabe (docs/UX-MEMORIA.md §25): qué notas sobran juntas y cuáles, siendo «para
 * todo», en realidad son de un proyecto, de un solo motor o ya caducaron. Aquí solo se decide; quien lo usa:
 *
 * - la retrospectiva (`retro-core.ts`), al nacer una lección que se parece a otra;
 * - el cuidado diario (`memory-tend.ts`), que lo propone en Memoria › Por revisar.
 *
 * Parecerse no es repetirse: «falla en bases nuevas» y «ya no falla: se le puso la guarda» se parecen 0.86 y
 * una deja atrás a la otra; dos notas del mismo servidor pueden enseñar cosas distintas. Lo que ya se vio
 * distinto se recuerda mientras no cambie su texto, para no preguntarlo otra vez.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { cosine } from "./embedder.ts";
import { type Engine, MAX_NOTE_CHARS } from "./memory-rules.ts";
import type { MemoryStore, Note } from "./memory-store.ts";
import { projectRoot } from "./project.ts";
import type { Complete } from "./retro-core.ts";

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const hash = (...s: string[]) => createHash("sha256").update(s.join("\u0000")).digest("hex").slice(0, 16);

function json(text: string): any {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("el modelo no contestó con el formato pedido");
  return JSON.parse(m[0]);
}

// ── Las que sobran juntas ──

/** `same`: dicen lo mismo. `corrects`: una corrige, completa o deja atrás a la otra. */
export type Group = { ids: string[]; relation: "same" | "corrects"; text: string; /** Nombres que decían y la nueva ya no. */ lost: string[] };

/** Desde qué parecido se miran juntas. Más bajo que `SIMILAR_AT` (avisar al guardar): aquí decide el modelo con
 *  las dos a la vista, y entre 0.75 y 0.80 hay notas que se contradicen con otras palabras. */
export const NEAR_AT = 0.75;
/** Cuántas se le enseñan juntas al modelo. */
const MAX_GROUP = 8;

const GROUP_SYSTEM = `Ordenas la memoria de un asistente de programación. Te llegan notas que se parecen, de la más vieja a la más reciente. Encuentra las que sobran juntas y escribe la que debe quedar. Responde SOLO con JSON: {"groups": [{"ids": [string], "relation": "same"|"corrects", "text": string}]}

- "same": enseñan lo mismo con otras palabras, o una es la otra con más detalle.
- "corrects": una corrige a la otra, la contradice o la deja atrás (el problema que cuenta ya se resolvió, el dato cambió).
- Si tratan del mismo tema pero enseñan cosas distintas (otro comando, otro paso, otra trampa), NO van juntas: déjalas fuera. Prueba: si borraras una, ¿se perdería algo que la otra no dice y que no cabe en una frase más? Entonces no van juntas. En duda, fuera.
- Una nota va en un solo grupo. Si ninguna sobra: {"groups": []}.
- text: UNA nota en español, autocontenida, de 1 a 3 frases, con todo lo útil de las del grupo (nombres, rutas, comandos, versiones) y sin repetir. Si se contradicen, vale lo que respalda su PRUEBA (lo que se vio en la conversación), aunque sea la más vieja; sin prueba que lo aclare, la más reciente. No cuentes lo que ya se resolvió como si siguiera pasando, pero conserva la causa y la regla: que algo «ya se implementó» no las borra. No agregues nada que no esté en ellas; la PRUEBA es para que decidas, no la copies ni la menciones.`;

/** Una nota como la ve el modelo: con la prueba que la sostuvo al guardarla, si la hay. */
export type Seen = { id: string; text: string; updatedAt: number; proof?: string };
export function withProof(store: MemoryStore, n: Note): Seen {
  const proof = store.events(n.id).find((e) => typeof e.detail?.evidence === "string")?.detail?.evidence as string | undefined;
  return { id: n.id, text: n.text, updatedAt: n.updatedAt, ...(proof ? { proof } : {}) };
}

/** Pregunta cuáles de estas notas sobran juntas. */
export async function groupsOf(complete: Complete, notes: readonly Seen[]): Promise<Group[]> {
  const sorted = [...notes].sort((a, b) => a.updatedAt - b.updatedAt);
  const age = (i: number) => (i === 0 ? "la más vieja" : i === sorted.length - 1 ? "la más reciente" : `${i + 1}.ª`);
  const r = json((await complete(GROUP_SYSTEM, `NOTAS:\n${sorted.map((n, i) => `- [${n.id}] (${age(i)}, ${day(n.updatedAt)}) ${n.text}${n.proof ? `\n  PRUEBA: ${n.proof}` : ""}`).join("\n")}`)).text);
  const used = new Set<string>();
  const out: Group[] = [];
  for (const g of Array.isArray(r.groups) ? r.groups : []) {
    const ids = [...new Set((Array.isArray(g?.ids) ? g.ids : []).map((x: unknown) => String(x).replace(/[[\]]/g, "")))].filter((id) => notes.some((n) => n.id === id) && !used.has(id as string)) as string[];
    const text = typeof g?.text === "string" ? g.text.trim() : "";
    if (ids.length < 2 || text.length < 10) continue;
    for (const id of ids) used.add(id);
    out.push({ ids, relation: g.relation === "corrects" ? "corrects" : "same", text, lost: [] });
  }
  for (const g of out) {
    const from = sorted.filter((n) => g.ids.includes(n.id));
    g.lost = lostIn(from, g.text);
    if (!g.lost.length) continue;
    // Resumir pierde nombres sin querer: una vuelta más con lo que faltó.
    const again = (await complete(KEEP_SYSTEM, `NOTAS (de la más vieja a la más reciente):\n${from.map((n) => `- ${n.text}`).join("\n")}\n\nQUEDARÍA:\n${g.text}\n\nNO APARECE: ${g.lost.join(", ")}`)).text.trim();
    const lost = lostIn(from, again);
    if (again.length >= 10 && again.length <= MAX_NOTE_CHARS && lost.length < g.lost.length) Object.assign(g, { text: again, lost });
  }
  return out;
}

const KEEP_SYSTEM = `Juntaste varias notas de la memoria de un asistente en una sola, pero en el camino se perdieron nombres. Agrega los que sigan sirviendo, con lo que dicen de ellos, y deja fuera los que ya no valen. No agregues nada que no esté en las notas. Responde solo con el texto de la nota, de 1 a 3 frases.`;

/** Rutas, archivos, variables, direcciones y opciones que decían las notas y el texto nuevo ya no. */
export function lostIn(notes: ReadonlyArray<{ text: string }>, text: string): string[] {
  const names = notes.flatMap((n) => n.text.match(/[\w@~.:/=-]*[\w/]/g) ?? []).map((t) => t.replace(/^[.:=-]+(?=\w)(?<!--)/, ""));
  const looks = (t: string) => t.length >= 5 && !/^\d+[/.:-]?\d*%?$/.test(t) && (/^\d{1,3}(\.\d{1,3}){3}/.test(t) || /\w_\w/.test(t) || /[\w~]?\/\w+[/.]\w/.test(t) || /\w\.(?:[a-z]{2,4}|[jt]sx?|py|rs|md)$/.test(t) || /^--\w{3}/.test(t));
  const has = text.toLowerCase();
  // Una ruta cuenta por su final: «/opt/app/logs/x.log» y «logs/x.log» son la misma.
  const tail = (t: string) => t.toLowerCase().split("/").filter(Boolean).pop() ?? "";
  return [...new Set(names.filter((t) => looks(t) && !has.includes(tail(t))))].slice(0, 12);
}

const pairKey = (a: string, b: string) => `distinct:${[a, b].sort().join(",")}`;
const pairHash = (a: Note, b: Note) => (a.id < b.id ? hash(a.text, b.text) : hash(b.text, a.text));

/** ¿Ya se vio que estas dos son distintas? (mientras ninguna cambie de texto) */
export const areDistinct = (store: MemoryStore, a: Note, b: Note) => store.meta(pairKey(a.id, b.id)) === pairHash(a, b);
export const markDistinct = (store: MemoryStore, a: Note, b: Note) => store.setMeta(pairKey(a.id, b.id), pairHash(a, b));

/** Ya propuestas juntas: si esperan tu decisión no se pregunta otra vez; si lo descartaste, ya dijiste que no. */
function proposed(store: MemoryStore): (a: string, b: string) => boolean {
  const sets = [...store.suggestions("open"), ...store.suggestions("dismissed")].filter((s) => s.kind === "merge" || s.kind === "global").map((s) => new Set(s.notes));
  return (a, b) => sets.some((s) => s.has(a) && s.has(b));
}

/** Notas que se parecen entre sí y que nadie ha visto juntas, por familias (la más parecida primero). */
export function families(store: MemoryStore, notes: Note[], at = NEAR_AT): Array<{ notes: Note[]; score: number }> {
  const vecs = store.vectorsFor(notes.map((n) => n.id));
  const together = proposed(store);
  const pairs: Array<{ a: Note; b: Note; score: number }> = [];
  for (let i = 0; i < notes.length; i++)
    for (let j = i + 1; j < notes.length; j++) {
      const va = vecs.get(notes[i].id), vb = vecs.get(notes[j].id);
      if (!va || !vb) continue;
      const score = cosine(va, vb);
      if (score >= at && !together(notes[i].id, notes[j].id) && !areDistinct(store, notes[i], notes[j])) pairs.push({ a: notes[i], b: notes[j], score });
    }
  pairs.sort((x, y) => y.score - x.score);
  const of = new Map<string, { notes: Note[]; score: number }>();
  for (const { a, b, score } of pairs) {
    const fa = of.get(a.id), fb = of.get(b.id);
    if (fa && fb) {
      if (fa === fb || fa.notes.length + fb.notes.length > MAX_GROUP) continue;
      fa.notes.push(...fb.notes);
      for (const n of fb.notes) of.set(n.id, fa);
    } else if (fa || fb) {
      const f = (fa ?? fb)!;
      if (f.notes.length >= MAX_GROUP) continue;
      const n = fa ? b : a;
      f.notes.push(n);
      of.set(n.id, f);
    } else {
      const f = { notes: [a, b], score };
      of.set(a.id, f);
      of.set(b.id, f);
    }
  }
  return [...new Set(of.values())].sort((x, y) => y.score - x.score);
}

// ── Dónde va cada nota «para todo» ──

/** `project`: es de ese proyecto. `engine`: habla de las herramientas de un solo motor. `old`: ya caducó. */
export type Place = { id: string; why: string } & ({ place: "project"; project: string } | { place: "engine"; engine: Engine } | { place: "old" });

/** Cuántas notas se revisan de una vez. */
export const PLACE_BATCH = 8;

const PLACE_SYSTEM = `Revisas las notas «para todo» de la memoria de un asistente de programación: las que se le enseñan en CUALQUIER proyecto de su usuario. Casi siempre se guardaron ahí por error. Di dónde va cada una. Responde SOLO con JSON, una entrada por nota y en el mismo orden: {"notes": [{"id": string, "place": "all"|"project"|"engine"|"old", "project": string|null, "engine": "claude"|"pi"|null, "why": string}]}

- "engine": explica cómo usar las herramientas propias de UN agente, no la máquina ni el código. De Claude Code ("claude"): Monitor, CronCreate, run_in_background, ToolSearch, los archivos tasks/<id>.output de sus subagentes, sus herramientas MCP de claude_ai. De Pi ("pi"): skill_manage, get_subagent_result, «en pi, la herramienta bash…». Al otro agente lo confunde.
- "project": solo le sirve a quien trabaje en UNO de los PROYECTOS: habla de esa app, su repositorio, su servidor o su proyecto en la nube. Pon su nombre tal cual está en la lista. Que el ejemplo salga de un proyecto no la hace de ese proyecto: si la regla vale igual en otros, es "all".
- "old": datos de un día que ya no van a servir: precios, existencias, quién tenía qué, el estado de algo en una fecha. No lo uses porque hable de un proyecto que no está en la lista: eso es "all".
- "all": lo demás. Preferencias del usuario, su computadora y lo que tiene instalado, y trampas de herramientas comunes (git, npm, Python, Docker, Chrome, gcloud). En duda, "all".
- why: en español, máximo 12 palabras, sin repetir la nota.`;

/** Con qué motor y en qué proyecto fue una conversación, leyendo solo su principio. */
export function sessionHead(path: string | null): { project?: string; engine?: Engine } {
  if (!path) return {};
  let text = "";
  try {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(65_536);
      text = buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return {};
  }
  const cwd = text.match(/"cwd":("(?:[^"\\]|\\.)*")/)?.[1];
  const provider = text.match(/"provider":"([^"]+)"/)?.[1];
  return { ...(cwd ? { project: projectRoot(JSON.parse(cwd)) } : {}), ...(provider ? { engine: engineOfProvider(provider) } : {}) };
}

export const engineOfProvider = (provider: string): Engine => (provider === "claude-code" ? "claude" : provider === "codex" ? "codex" : "pi");

/** Rutas completas que menciona un texto, existan o no todavía (`~/…`, `/…`, `C:\\…`). */
const PATHS = /(?:~|\/[^\\/\s"'`<>|*?,;:()[\]{}«»]+|\b[A-Za-z]:)(?:[\\/][^\\/\s"'`<>|*?,;:()[\]{}«»]+)+/g;

/** Los proyectos que hay: los que tienen notas, donde se aprendió algo y los que citan estas notas. */
export function projectsOf(store: MemoryStore, notes: Note[]): string[] {
  const repo = (p: string | undefined) => (p && existsSync(join(p, ".git")) ? [p] : []);
  return [
    ...new Set([
      // «General» son las tareas sueltas: no es un proyecto al que pertenezca nada.
      ...store.all().flatMap((n) => (n.scope === "project" && n.kind !== "episode" && n.project && basename(n.project) !== "General" ? [n.project] : [])),
      ...notes.flatMap((n) => [...repo(sessionHead(n.source).project), ...(n.text.match(PATHS) ?? []).flatMap((p) => repo(projectRoot(p.replace(/^~/, homedir()))))]),
    ]),
  ];
}

/** Dónde debería ir cada una de estas notas; las que están bien no salen. `projects`: rutas de los que hay. */
export async function placesOf(complete: Complete, notes: Note[], projects: string[]): Promise<Place[]> {
  // Con nombre corto; si dos se llaman igual, con su ruta.
  const names = new Map<string, string>();
  for (const p of projects) names.set(projects.some((q) => q !== p && basename(q) === basename(p)) ? p : basename(p), p);
  const said = (n: Note) => {
    const h = sessionHead(n.source);
    const bits = [h.engine === "claude" ? "con Claude Code" : h.engine === "pi" ? "con Pi" : "", h.project ? `en ${basename(h.project)}` : ""].filter(Boolean);
    return bits.length ? ` (se aprendió ${bits.join(", ")})` : "";
  };
  const r = json((await complete(PLACE_SYSTEM, `PROYECTOS: ${[...names.keys()].join(", ") || "(ninguno)"}\n\nNOTAS:\n${notes.map((n) => `- [${n.id}]${said(n)} ${n.text}`).join("\n")}`)).text);
  const out: Place[] = [];
  for (const x of Array.isArray(r.notes) ? r.notes : []) {
    const id = String(x?.id ?? "").replace(/[[\]]/g, "");
    if (!notes.some((n) => n.id === id) || out.some((p) => p.id === id)) continue;
    const why = typeof x.why === "string" ? x.why.trim().slice(0, 160) : "";
    const project = names.get(String(x.project ?? ""));
    if (x.place === "project" && project) out.push({ id, why, place: "project", project });
    else if (x.place === "engine" && (x.engine === "claude" || x.engine === "pi")) out.push({ id, why, place: "engine", engine: x.engine });
    else if (x.place === "old") out.push({ id, why, place: "old" });
  }
  return out;
}
