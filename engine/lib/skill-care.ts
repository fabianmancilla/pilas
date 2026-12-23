/**
 * Cuidado de los skills (docs/UX-SKILLS.md §2): convierte las ideas que dejan los repasos en borradores que se
 * pueden aceptar sin miedo. Corre aparte de la memoria y no la toca: solo lee qué propuso cada repaso.
 *
 * El repaso lo hace un modelo barato que además no ve completo el skill que quiere mejorar. Aquí el modelo
 * principal vuelve a ver la conversación, los skills que ya hay y, para mejorar uno, su texto completo, y decide:
 * crear, mejorar uno que ya existe, o nada. Lo que entrega se comprueba antes de enseñártelo:
 * - uno nuevo pasa por el mismo validador que al guardarlo (nombre, largo, sin secretos);
 * - una mejora son cambios puntuales que deben caber en el texto de hoy, y no puede quitar gran parte de él.
 * Si no pasa, el modelo tiene una oportunidad de corregirlo; si no, no se propone y queda anotado por qué.
 */
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { projectRoot } from "./project.ts";
import { type Complete, digest, readSessionFile, type SkillCandidate } from "./retro-core.ts";
import { type Draft, draftId, DraftStore } from "./skill-drafts.ts";
import { ASK_DESC, type Edit, parseSkill, type SkillInfo, SkillStore, validate } from "./skills-store.ts";
import { skillSet } from "./skills-turn.ts";

/** Lo que lee de la conversación, ya resumida: los trozos que hablan de la idea y el final. */
const TALK_CHARS = 40_000;
const PIECE_CHARS = 4_000;
/** Una mejora que quita más que esto del texto lo está reescribiendo. */
const MAX_CUT = 0.35;
const MAX_TRIES = 3;

export type CareDeps = {
  store: SkillStore;
  drafts: DraftStore;
  complete?: Complete;
  /** Carpetas que no son un proyecto (General): lo de ahí solo puede ser para todo. */
  loose?: string[];
  maxCalls?: number;
  /** Antes de cada uno (renovar el turno). */
  beat?: () => void;
  /** Pasado este tiempo no empieza otro: sigue en la próxima pasada. */
  budgetMs?: number;
};
export type CareReport = { at: number; ms: number; ideas: number; proposed: number; dropped: number; failed: number; left: number; calls: number };

// ─────────────────────────── Las ideas de los repasos ───────────────────────────

/** Lo que propuso cada repaso (`memory.db`, solo lectura). */
export function ideasOf(memoryDb: string): Array<{ session: string; at: number; skill: SkillCandidate }> {
  if (!existsSync(memoryDb)) return [];
  // No `readOnly`: con Pilas cerrada SQLite no puede abrir así una base WAL. `query_only` impide escribir.
  const db = new DatabaseSync(memoryDb);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = 1");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'retros'").get()) return [];
    const rows = db.prepare("SELECT session_file AS session, at, result FROM retros WHERE result LIKE '%\"skills\":[{%'").all() as Array<{ session: string; at: number; result: string }>;
    return rows.flatMap((r) => ((JSON.parse(r.result).skills ?? []) as SkillCandidate[]).filter((s) => s?.name && s.why).map((skill) => ({ session: r.session, at: r.at, skill })));
  } finally {
    db.close();
  }
}

/** Guarda como `raw` las ideas que aún no se han visto. */
export function takeIdeas(drafts: DraftStore, ideas: ReturnType<typeof ideasOf>, loose: string[] = []): number {
  let n = 0;
  for (const { session, at, skill } of ideas) {
    const id = draftId(session, skill.name);
    if (drafts.get(id)) continue;
    const cwd = existsSync(session) ? readSessionFile(session).cwd : undefined;
    const root = cwd ? projectRoot(cwd) : null;
    const project = root && !loose.includes(root) && existsSync(root) ? root : null;
    drafts.put({
      v: 1,
      id,
      at,
      state: "raw",
      action: skill.action === "patch" ? "improve" : "create",
      name: skill.name,
      scope: skill.scope === "project" && project ? "project" : "global",
      project,
      why: skill.why,
      from: { kind: "chat", session },
      description: skill.description,
      body: skill.body,
    });
    n++;
  }
  return n;
}

// ─────────────────────────── Escribirlas bien ───────────────────────────

const SYSTEM = `Escribes los skills de Pilas, un asistente que trabaja en la computadora del usuario. Un skill es un procedimiento que se va a repetir: pasos, comandos y trampas que ahorran volver a descubrirlo. Otro modelo leyó una conversación y dejó una IDEA de skill. Tú decides si vale y, si vale, la escribes bien.

Responde SOLO con JSON válido, sin texto extra, en una de estas formas:
{"decision":"no","why":string}
{"decision":"create","name":string,"description":string,"body":string,"scope":"global"|"project","why":string}
{"decision":"improve","name":string,"edits":[{"old":string,"new":string}],"description":string|null,"why":string}

Cuándo es "no": fue trabajo de una sola vez; es un dato o una preferencia y no un procedimiento; la conversación no muestra que haya funcionado; un BORRADOR QUE YA ESPERA dice lo mismo; o cualquier modelo lo haría bien sin ayuda. En duda, "no": un skill de más estorba en todas las conversaciones.
Cuándo es "improve": uno de los SKILLS QUE YA HAY cubre lo mismo y a su texto le falta algo o tiene algo mal según la conversación. Si está bien como está, es "no".

why: una frase corta para el usuario, en español claro y con palabras que existen: qué le ahorra («Te ahorra buscar otra vez…») o qué se corrige.

Para "create":
- name: minúsculas-con-guiones, corto y claro.
- description: UNA línea de ${ASK_DESC} letras como máximo, con esta forma: «Úsalo cuando <situación concreta en que hace falta>. <Qué hace>. No para <lo parecido en que NO va>.» Con lo que el usuario diría, no con la solución. El modelo decide si lo abre leyendo solo esto.
- body: markdown en español, hasta 6000 letras: pasos numerados con los comandos y rutas que funcionaron, las trampas con su porqué y cómo comprobar que quedó. Lo que cambia cada vez (fechas, ramas, números de PR, IDs, archivos de esa tarea) va como <marcador>. Nada de lo que caduca, nada de «en esta conversación», ni llaves o contraseñas (di dónde están, no cuáles son). Solo lo que la conversación respalda.
- scope: "project" si solo sirve en ese proyecto (su código, sus servidores, su nube); "global" si sirve igual en cualquier otro. Con PROYECTO: ninguno, siempre "global".

Para "improve":
- edits: los menos posibles. old es un trozo EXACTO del texto actual, copiado letra por letra, que aparece una sola vez; new lo sustituye (incluye old si solo agregas algo después). No reescribas lo que está bien ni quites pasos, trampas o comandos que siguen sirviendo.
- description: null si la actual sirve.`;

const clean = (s: unknown) => (typeof s === "string" ? s.trim() : "");

/** Los modelos a veces escriben saltos de línea y tabuladores tal cual dentro de un texto: se escapan. */
function rawBreaks(json: string): string {
  let out = "";
  let inside = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (inside && c === "\\") {
      out += c + (json[++i] ?? "");
      continue;
    }
    if (c === '"') inside = !inside;
    out += inside && c < " " ? JSON.stringify(c).slice(1, -1) : c;
  }
  return out;
}

function parse(text: string): any {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("no contestaste con JSON");
  try {
    return JSON.parse(rawBreaks(text.slice(start, end + 1)));
  } catch (e) {
    throw new Error(`el JSON no es válido (${e instanceof Error ? e.message : e})`);
  }
}

const skillText = (s: { name: string; file: string }) => {
  const { meta, body } = parseSkill(readFileSync(s.file, "utf8"));
  return `### ${s.name}\ndescription: ${meta.description ?? ""}\n\n${body.trim()}`;
};

/** Cuánto del texto de antes deja de estar (0 a 1), por renglones. */
export function cutOf(before: string, after: string): number {
  const left = new Set(after.split("\n").map((l) => l.trim()));
  const lines = before.split("\n").map((l) => l.trim()).filter(Boolean);
  const gone = lines.filter((l) => !left.has(l)).reduce((n, l) => n + l.length, 0);
  // Un renglón que solo creció no se perdió.
  const grown = lines.filter((l) => !left.has(l) && [...left].some((x) => x.includes(l))).reduce((n, l) => n + l.length, 0);
  return (gone - grown) / Math.max(1, lines.reduce((n, l) => n + l.length, 0));
}

/** Lo que contestó el modelo → el borrador listo para enseñar. Error, en palabras para el modelo, si no cumple. */
export function settle(d: Draft, reply: any, store: SkillStore, shown: Set<string>): Draft {
  const why = clean(reply?.why).slice(0, 300) || d.why;
  if (reply?.decision === "no") return { ...d, state: "dropped", problem: why, body: undefined, edits: undefined };
  if (reply?.decision === "improve") {
    const name = clean(reply.name);
    const target = store.find(name, d.project);
    if (!target) throw new Error(`no existe un skill de Pilas llamado «${name}»`);
    if (!shown.has(name)) throw new NeedText(name);
    const edits: Edit[] = (Array.isArray(reply.edits) ? reply.edits : []).filter((e: any) => typeof e?.old === "string" && typeof e?.new === "string" && e.old !== e.new);
    const description = clean(reply.description) || undefined;
    const p = store.preview({ name, project: d.project, edits, description });
    const cut = cutOf(p.before, p.after);
    if (cut > MAX_CUT) throw new Error(`esos cambios quitan el ${Math.round(cut * 100)} % del texto; cambia solo lo que está mal y conserva lo demás`);
    return { ...d, state: "open", action: "improve", name, scope: target.scope, project: target.scope === "project" ? d.project : null, why, edits, description, body: undefined, problem: undefined };
  }
  if (reply?.decision !== "create") throw new Error('decision debe ser "no", "create" o "improve"');
  const name = clean(reply.name);
  const description = clean(reply.description).replace(/\s+/g, " ");
  const body = clean(reply.body);
  const err = validate(name, description, body);
  if (err) throw new Error(err);
  if (store.find(name, d.project)) throw new Error(`ya hay un skill «${name}»: si le falta algo, es "improve"; si es otra cosa, usa otro nombre`);
  const scope = reply.scope === "project" && d.project ? "project" : "global";
  return { ...d, state: "open", action: "create", name, description, body, scope, project: scope === "project" ? d.project : null, why, edits: undefined, problem: undefined };
}

/** Quiere mejorar uno que no se le enseñó completo: hay que dárselo. */
class NeedText extends Error {
  readonly skill: string;
  constructor(skill: string) {
    super(`falta leer «${skill}»`);
    this.skill = skill;
  }
}

/** De una conversación larga, los trozos que más hablan de la idea (por sus palabras) y el final, en orden. */
export function piecesFor(transcript: string, idea: string, max = TALK_CHARS): string {
  if (transcript.length <= max) return transcript;
  const words = [...new Set(idea.toLowerCase().match(/[\p{L}\d_./-]{6,}/gu) ?? [])];
  const pieces: Array<{ i: number; text: string; score: number }> = [];
  let text = "";
  for (const line of transcript.split("\n")) {
    if (text.length + line.length > PIECE_CHARS && text) {
      pieces.push({ i: pieces.length, text, score: 0 });
      text = "";
    }
    text += `${line}\n`;
  }
  if (text) pieces.push({ i: pieces.length, text, score: 0 });
  for (const p of pieces) {
    const low = p.text.toLowerCase();
    p.score = words.filter((w) => low.includes(w)).length;
  }
  pieces[pieces.length - 1].score = Infinity;
  const picked: typeof pieces = [];
  let used = 0;
  for (const p of [...pieces].sort((a, b) => b.score - a.score || b.i - a.i)) {
    if (used + p.text.length > max) continue;
    picked.push(p);
    used += p.text.length;
  }
  picked.sort((a, b) => a.i - b.i);
  return picked.map((p, k) => (k > 0 && picked[k - 1].i === p.i - 1 ? p.text : `${p.i ? "[…]\n" : ""}${p.text}`)).join("");
}

/** La conversación de donde salió una idea, si el archivo sigue ahí. */
function talkOf(d: Draft): string {
  const session = d.from.session;
  if (!session || !existsSync(session)) return "(ya no está)";
  return piecesFor(digest(readSessionFile(session).entries).transcript, `${d.name.replace(/-/g, " ")} ${d.why} ${d.description ?? ""} ${d.body ?? ""}`);
}

/** Una idea → un borrador que se puede aceptar, o por qué no. Lanza si el modelo no contestó o no cumplió. */
export async function refine(d: Draft, deps: CareDeps, count: () => void): Promise<Draft> {
  const { store, drafts } = deps;
  const all = skillSet(store, d.project);
  const own = store.list(d.project);
  const listed = all.map((s) => `- ${s.name}: ${own.find((x: SkillInfo) => x.name === s.name)?.description ?? parseSkill(readFileSync(s.file, "utf8")).meta.description ?? ""}`);
  const shown = new Set<string>();
  const full: string[] = [];
  const show = (name: string) => {
    const s = store.find(name, d.project);
    if (!s || shown.has(name)) return;
    shown.add(name);
    full.push(skillText(s));
  };
  show(d.name);
  const waiting = drafts.list(["open"]).filter((x) => x.id !== d.id && (x.scope === "global" || x.project === d.project));
  const talk = talkOf(d);
  let problem = "";
  for (let left = 3; ; left--) {
    const prompt = [
      `PROYECTO: ${d.project ?? "ninguno"}`,
      `IDEA (${d.action === "improve" ? "mejorar" : "crear"} «${d.name}»): ${d.why}\n${d.description ? `description: ${d.description}\n` : ""}${d.body ? `\n${d.body}` : ""}`,
      `SKILLS QUE YA HAY:\n${listed.join("\n") || "(ninguno)"}`,
      ...(full.length ? [`TEXTO ACTUAL COMPLETO:\n${full.join("\n\n")}`] : []),
      `BORRADORES QUE YA ESPERAN:\n${waiting.map((x) => `- ${x.name}${x.action === "improve" ? " (mejora)" : ""}: ${x.description ?? x.why}`).join("\n") || "(ninguno)"}`,
      `CONVERSACIÓN (resumida):\n${talk}`,
      ...(problem ? [`TU RESPUESTA ANTERIOR NO SIRVIÓ: ${problem}. Corrígela y contesta otra vez con el JSON completo.`] : []),
    ].join("\n\n");
    count();
    const reply = await deps.complete!(SYSTEM, prompt);
    try {
      return settle(d, parse(reply.text), store, shown);
    } catch (e) {
      if (e instanceof NeedText) {
        show(e.skill);
        problem = `para mejorar «${e.skill}» usa el TEXTO ACTUAL COMPLETO que ahora va arriba`;
      } else problem = e instanceof Error ? e.message : String(e);
      console.error(`[skills] ${d.name}: ${problem}`);
      if (left <= 1) throw new Error(`no salió un borrador que se pueda usar: ${problem}`);
    }
  }
}

/** Una pasada: recoge las ideas nuevas y escribe los borradores que alcance. */
export async function care(deps: CareDeps, ideas: ReturnType<typeof ideasOf>): Promise<CareReport> {
  const at = Date.now();
  const report: CareReport = { at, ms: 0, ideas: takeIdeas(deps.drafts, ideas, deps.loose), proposed: 0, dropped: 0, failed: 0, left: 0, calls: 0 };
  const raw = deps.drafts.list(["raw"]).reverse(); // las más viejas primero
  for (const d of raw) {
    if (!deps.complete || report.calls >= (deps.maxCalls ?? 40) || Date.now() - at > (deps.budgetMs ?? 200_000)) {
      report.left++;
      continue;
    }
    try {
      deps.beat?.();
      const done = deps.drafts.put(await refine(d, deps, () => void report.calls++));
      if (done.state === "open") report.proposed++;
      else report.dropped++;
    } catch (e) {
      // El modelo no contestó o no cumplió: se vuelve a intentar en otra pasada, sin insistir para siempre.
      const tries = (d.tries ?? 0) + 1;
      const problem = e instanceof Error ? e.message : String(e);
      deps.drafts.put({ ...d, tries, problem, ...(tries >= MAX_TRIES ? { state: "dropped" as const } : {}) });
      report.failed++;
    }
  }
  report.ms = Date.now() - at;
  return report;
}
