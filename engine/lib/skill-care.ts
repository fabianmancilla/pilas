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
import { ASK_DESC, hiddenBy, triggerError, type Edit, parseSkill, type SkillInfo, SkillStore, validate } from "./skills-store.ts";
import { skillSet } from "./skills-turn.ts";
import { retireReason, since, SkillUses, type Verdict } from "./skill-uses.ts";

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
  /** Proyectos cuyos skills también se revisan, además de los generales. */
  projects?: string[];
  /** Pasado este tiempo no empieza otro: sigue en la próxima pasada. */
  budgetMs?: number;
};
export type CareReport = { at: number; ms: number; ideas: number; tuned: number; judged: number; proposed: number; dropped: number; failed: number; left: number; calls: number };

// ─────────────────────────── Las ideas de los repasos ───────────────────────────

export type Reviewed = { session: string; at: number; skills: SkillCandidate[] };

/** Las conversaciones que ya se repasaron y qué skills propuso cada repaso (`memory.db`, solo lectura). */
export function reviewedOf(memoryDb: string): Reviewed[] {
  if (!existsSync(memoryDb)) return [];
  // No `readOnly`: con Pilas cerrada SQLite no puede abrir así una base WAL. `query_only` impide escribir.
  const db = new DatabaseSync(memoryDb);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = 1");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'retros'").get()) return [];
    const rows = db.prepare("SELECT session_file AS session, at, result FROM retros").all() as Array<{ session: string; at: number; result: string | null }>;
    return rows.map((r) => {
      let skills: SkillCandidate[] = [];
      try {
        skills = (JSON.parse(r.result ?? "{}")?.skills ?? []).filter((s: SkillCandidate) => s?.name && s.why);
      } catch {
        /* un repaso dañado no trae ideas */
      }
      return { session: r.session, at: r.at, skills };
    });
  } finally {
    db.close();
  }
}

/** El proyecto de una conversación; `null` si fue en General o en una carpeta que ya no está. */
function projectOf(cwd: string | undefined, loose: string[]): string | null {
  const root = cwd ? projectRoot(cwd) : null;
  return root && !loose.includes(root) && existsSync(root) ? root : null;
}

/** Guarda como `raw` las ideas que aún no se han visto. */
export function takeIdeas(drafts: DraftStore, reviewed: Reviewed[], loose: string[] = []): number {
  let n = 0;
  for (const { session, at, skill } of reviewed.flatMap((r) => r.skills.map((skill) => ({ ...r, skill })))) {
    const id = draftId(session, skill.name);
    if (drafts.get(id)) continue;
    const project = projectOf(existsSync(session) ? readSessionFile(session).cwd : undefined, loose);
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
- description: UNA línea de ${ASK_DESC} letras como máximo, con esta forma: «Úsalo cuando <situación concreta en que hace falta>. <Qué hace>. No para <lo parecido en que NO va>.» La situación con lo que el usuario diría, no con la solución, y sin citar una frase literal. El «No para» lleva solo lo que de verdad se confunde. El modelo decide si lo abre leyendo solo esto.
- body: markdown en español, hasta 6000 letras: pasos numerados con los comandos y rutas que funcionaron, las trampas con su porqué y cómo comprobar que quedó. Lo que cambia cada vez (fechas, ramas, números de PR, IDs, archivos de esa tarea) va como <marcador>. Nada de lo que caduca, nada de «en esta conversación», ni llaves o contraseñas (di dónde están, no cuáles son). Solo lo que la conversación respalda.
- scope: "project" si solo sirve en ese proyecto (su código, sus servidores, su nube); "global" si sirve igual en cualquier otro. Decide de qué trata, no dónde se aprendió: una forma de trabajar del usuario es "global" aunque haya salido de un proyecto (escríbela sin sus nombres ni rutas). Con PROYECTO: ninguno, siempre "global".

Para "improve":
- edits: los menos posibles, y que al leerlo completo sigan estando todos los pasos y comandos que sirven. Si agregas un paso, renumera los que siguen. old es un trozo EXACTO del texto actual, copiado letra por letra, que aparece una sola vez; new lo sustituye (incluye old si solo agregas algo después). No reescribas lo que está bien ni quites pasos, trampas o comandos que siguen sirviendo.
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

/** Cuánto del texto de antes deja de estar (0 a 1), por palabras. No por renglones: agregar un paso al principio
 *  renumera los demás y parecería que se borraron todos; rechazarlo empujaba al modelo a quitar pasos para caber. */
export function cutOf(before: string, after: string): number {
  const words = (t: string) => t.split(/\s+/).filter((w) => w && !/^\d+[.)]$/.test(w));
  const left = new Map<string, number>();
  for (const w of words(after)) left.set(w, (left.get(w) ?? 0) + 1);
  let gone = 0;
  let all = 0;
  for (const w of words(before)) {
    const n = left.get(w) ?? 0;
    all += w.length;
    if (n) left.set(w, n - 1);
    else gone += w.length;
  }
  return gone / Math.max(1, all);
}

/** Comandos, rutas y nombres (lo que va entre comillas invertidas o en un bloque de código) que ya no estarían. */
export function lostCode(before: string, after: string): string[] {
  const blocks = [...before.matchAll(/^```[^\n]*\n([\s\S]*?)^```/gm)].flatMap((m) => m[1].split("\n"));
  const spans = [...before.replace(/^```[\s\S]*?^```/gm, "").matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
  return [...new Set([...blocks, ...spans].map((c) => c.trim()).filter((c) => c.length > 3 && !after.includes(c)))];
}

/** Lo que contestó el modelo → el borrador listo para enseñar. Error, en palabras para el modelo, si no cumple. */
export function settle(d: Draft, reply: any, store: SkillStore, shown: Set<string>): Draft {
  const why = clean(reply?.why).slice(0, 300) || d.why;
  if (reply?.decision === "no") return { ...d, state: "dropped", problem: why, body: undefined, edits: undefined };
  if (reply?.decision === "improve") {
    const name = clean(reply.name);
    const target = store.find(name, d.project);
    if (!target) throw new Error(skillSet(store, d.project).some((s) => s.name === name) ? `«${name}» viene con Pilas y no se cambia: si ya cubre esto, es "no"` : `no existe el skill «${name}»`);
    if (!shown.has(name)) throw new NeedText(name);
    const edits: Edit[] = (Array.isArray(reply.edits) ? reply.edits : []).filter((e: any) => typeof e?.old === "string" && typeof e?.new === "string" && e.old !== e.new);
    const description = clean(reply.description).replace(/\s+/g, " ") || undefined;
    const p = store.preview({ name, project: d.project, edits, description });
    const cut = cutOf(p.before, p.after);
    if (cut > MAX_CUT) throw new Error(`esos cambios quitan el ${Math.round(cut * 100)} % del texto; cambia solo lo que está mal y conserva lo demás`);
    return { ...d, state: "open", action: "improve", name, scope: target.scope, project: target.scope === "project" ? d.project : null, why, edits, description, body: undefined, problem: undefined };
  }
  if (reply?.decision !== "create") throw new Error('decision debe ser "no", "create" o "improve"');
  const name = clean(reply.name);
  const description = clean(reply.description).replace(/\s+/g, " ");
  const body = clean(reply.body);
  const scope = reply.scope === "project" && d.project ? "project" : "global";
  const err = validate(name, description, body) ?? hiddenBy(name, scope);
  if (err) throw new Error(err);
  if (store.find(name, d.project)) throw new Error(`ya hay un skill «${name}»: si le falta algo, es "improve"; si es otra cosa, usa otro nombre`);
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
  let confirmed = false;
  for (let left = 3; ; left--) {
    const prompt = [
      `PROYECTO: ${d.project ?? "ninguno"}`,
      `IDEA (${d.action === "improve" ? "mejorar" : "crear"} «${d.name}»): ${d.why}\n${d.description ? `description: ${d.description}\n` : ""}${d.body ? `\n${d.body}` : ""}`,
      `SKILLS QUE YA HAY:\n${listed.join("\n") || "(ninguno)"}`,
      ...(full.length ? [`TEXTO ACTUAL COMPLETO:\n${full.join("\n\n")}`] : []),
      `BORRADORES QUE YA ESPERAN:\n${waiting.map((x) => `- ${x.name}${x.action === "improve" ? " (mejora)" : ""}: ${x.description ?? x.why}`).join("\n") || "(ninguno)"}`,
      `CONVERSACIÓN (resumida):\n${talk}`,
      ...(problem ? [problem] : []),
    ].join("\n\n");
    count();
    const reply = await deps.complete!(SYSTEM, prompt);
    try {
      const done = settle(d, parse(reply.text), store, shown);
      if (done.action !== "improve" || !done.edits?.length) return done;
      const p = store.preview({ name: done.name, project: d.project, edits: done.edits, description: done.description });
      const lost = lostCode(p.before, p.after);
      if (!lost.length || confirmed) return lost.length ? { ...done, lost } : done;
      // Un comando que desaparece puede ser justo lo que estaba mal, o un paso que se perdió: que lo mire otra vez.
      confirmed = true;
      left++;
      problem = `REVISA TU RESPUESTA. Con esos cambios el skill quedaría así:\n${p.after.trim()}\n\nYa no dice: ${lost.map((c) => `\`${c}\``).join(", ")}. Léelo como quien lo va a seguir: si falta un paso o un comando, contesta con los edits corregidos. Si lo quitaste porque estaba mal o porque otro lo sustituye, contesta lo mismo: ${JSON.stringify({ decision: "improve", name: done.name, edits: done.edits, description: done.description ?? null, why: done.why })}`;
    } catch (e) {
      if (e instanceof NeedText) {
        show(e.skill);
      }
      const why = e instanceof NeedText ? `para mejorar «${e.skill}» usa el TEXTO ACTUAL COMPLETO que ahora va arriba` : e instanceof Error ? e.message : String(e);
      console.error(`[skills] ${d.name}: ${why}`);
      if (left <= 1) throw new Error(`no salió un borrador que se pueda usar: ${why}`);
      problem = `TU RESPUESTA ANTERIOR NO SIRVIÓ: ${why}. Corrígela y contesta otra vez con el JSON completo.`;
    }
  }
}

// ─────────────────────────── ¿Sirvió? ───────────────────────────

const JUDGE = `Un asistente abrió un SKILL (un procedimiento guardado) durante una conversación. Con la CONVERSACIÓN, di si sirvió.

Responde SOLO con JSON válido: {"verdict":"helped"|"unneeded"|"failed","why":string,"fix":string|null}

- "helped": siguió sus pasos y le sirvieron, aunque esa tarea haya necesitado además pasos propios.
- "unneeded": lo abrió pero no venía al caso: lo que se pedía era otra cosa y no usó sus pasos.
- "failed": usó sus pasos y uno está mal, ya no es así, o falta uno, y eso costó un error o que el usuario corrigiera. Tiene que ser culpa del SKILL y volver a pasar la próxima vez. Un error de la tarea, del código o de la red no cuenta.
El SKILL va como está hoy: si ya trae esa corrección, no es "failed".
En duda entre "helped" y "failed", "helped".

- why: una frase corta para el usuario, en español claro.
- fix: solo con "failed": qué hay que corregir o agregar en el skill, concreto, con el comando o el dato correcto que muestra la conversación. Si la conversación no enseña lo correcto, el veredicto no es "failed".`;

async function judgeUses(p: { session: string; names: string[]; at: number }, deps: CareDeps, uses: SkillUses, count: () => void) {
  const { entries, cwd } = readSessionFile(p.session);
  const project = projectOf(cwd, deps.loose ?? []);
  for (const name of p.names) {
    const s = deps.store.find(name, project);
    if (!s) continue; // ya no está, o viene con Pilas
    const from = entries.findIndex((e: any) => e.customType === "pilas-skill-use" && e.data?.name === name);
    const when = Date.parse((entries[from] as any)?.timestamp ?? "") || p.at;
    // Desde un poco antes de abrirlo: qué se pedía.
    const talk = piecesFor(digest(entries.slice(Math.max(0, from - 12))).transcript, `${s.name.replace(/-/g, " ")} ${s.description}`);
    count();
    const j = parse((await deps.complete!(JUDGE, `SKILL:\n${skillText(s)}\n\nCONVERSACIÓN (resumida, desde que lo abrió):\n${talk}`)).text);
    const verdict: Verdict = ["helped", "unneeded", "failed"].includes(j.verdict) ? j.verdict : "helped";
    const fix = clean(j.fix);
    uses.add(name, { session: p.session, at: when, verdict: verdict === "failed" && !fix ? "helped" : verdict, why: clean(j.why).slice(0, 300) });
    const id = draftId(p.session, name);
    // Lo del equipo no se propone cambiar; y si el repaso ya había dejado esa idea, es la misma.
    if (verdict !== "failed" || !fix || s.place === "repo" || deps.drafts.get(id)) continue;
    deps.drafts.put({ v: 1, id, at: p.at, state: "raw", action: "improve", name, scope: s.scope, project: s.scope === "project" ? project : null, why: fix, from: { kind: "chat", session: p.session } });
  }
}

// ─────────────────────────── Cuándo se abre ───────────────────────────

const WHEN = `Escribes la descripción de un skill de Pilas: la única línea que otro modelo lee para decidir si lo abre. Si es vaga, se abre cuando no toca y estorba; si le falta la situación, no se abre cuando hace falta.

Responde SOLO con JSON válido: {"description": string, "why": string}

- description: UNA línea de ${ASK_DESC} letras como máximo, con esta forma: «Úsalo cuando <situación concreta en que hace falta>. <Qué hace>. No para <lo parecido en que NO va>.»
- La situación, con las palabras que diría el usuario al pedirlo, no con las del procedimiento. Si sirve para dos situaciones, di las dos. Descríbela: no cites una frase literal.
- En «No para», solo lo que de verdad se confunde: tareas del mismo tema que el texto del skill no cubre, y lo que hace otro de los OTROS SKILLS que se le parece. No menciones los que no tienen nada que ver.
- Solo lo que dice el texto del skill. No agregues usos que no tiene.
- why: una frase corta para el usuario, en español claro: qué se gana.`;

/** Dos veces sin venir al caso con esta misma descripción: hay que precisarla. */
const misfiresOf = (s: SkillInfo, uses: SkillUses) => {
  const list = since(s, uses.of(s.name)).filter((u) => u.verdict === "unneeded").map((u) => u.why);
  return list.length < 2 ? [] : list;
};
const tuneId = (s: SkillInfo, project: string | null) => draftId("cuándo", project ?? "", s.name, s.description);

/** Los que hay que precisar y aún no tienen propuesta (ni la descartaste). Los del equipo no se tocan. */
export function toTune(project: string | null, deps: Pick<CareDeps, "store" | "drafts">, uses: SkillUses): SkillInfo[] {
  return deps.store.list(project).filter((s) => {
    if (s.scope !== (project ? "project" : "global") || s.place === "repo" || !misfiresOf(s, uses).length) return false;
    const known = deps.drafts.get(tuneId(s, project));
    return (!known || known.state === "raw") && !deps.drafts.list(["open"]).some((d) => d.action === "improve" && d.name === s.name && d.description);
  });
}

/** Propone otra descripción para uno que se abre cuando no toca. Una vez por texto. */
async function tuneOne(s: SkillInfo, project: string | null, deps: CareDeps, id: string, misfires: string[], count: () => void): Promise<Draft> {
  const others = deps.store.list(project).filter((x) => x.name !== s.name);
  let problem = "";
  for (let left = 3; ; left--) {
    const prompt = [`SKILL:\n${skillText(s)}`, `OTROS SKILLS:\n${others.map((x) => `- ${x.name}: ${x.description}`).join("\n") || "(ninguno)"}`, `SE ABRIÓ SIN VENIR AL CASO (el «No para» tiene que cubrirlo):\n${misfires.map((m) => `- ${m}`).join("\n")}`, ...(problem ? [`TU RESPUESTA ANTERIOR NO SIRVIÓ: ${problem}. Corrígela.`] : [])].join("\n\n");
    count();
    const reply = await deps.complete!(WHEN, prompt);
    try {
      const j = parse(reply.text);
      const description = clean(j.description).replace(/\s+/g, " ");
      const vague = triggerError(description);
      if (vague) throw new Error(vague);
      deps.store.preview({ name: s.name, project, description });
      return { v: 1, id, at: Date.now(), state: "open", action: "improve", name: s.name, scope: s.scope, project, why: clean(j.why).slice(0, 300) || "Dice cuándo sí y cuándo no usarlo.", from: { kind: "care" }, description, edits: [] };
    } catch (e) {
      problem = e instanceof Error ? e.message : String(e);
      if (left <= 1) throw e;
    }
  }
}

/** Una pasada: recoge las ideas nuevas y escribe los borradores que alcance. */
export async function care(deps: CareDeps, reviewed: Reviewed[]): Promise<CareReport> {
  const at = Date.now();
  const uses = new SkillUses(deps.drafts.dir);
  const report: CareReport = { at, ms: 0, ideas: takeIdeas(deps.drafts, reviewed, deps.loose), tuned: 0, judged: 0, proposed: 0, dropped: 0, failed: 0, left: 0, calls: 0 };
  const room = () => !!deps.complete && report.calls < (deps.maxCalls ?? 40) && Date.now() - at <= (deps.budgetMs ?? 200_000);
  // ¿Sirvieron los que se abrieron? Lo que falló queda como idea y se escribe aquí mismo, abajo.
  for (const p of uses.pending(reviewed)) {
    if (!room()) {
      report.left++;
      continue;
    }
    try {
      await judgeUses(p, deps, uses, () => void report.calls++);
      report.judged += p.names.length;
      uses.done(p.session, p.at);
    } catch (e) {
      console.error(`[skills] no pude juzgar ${p.names.join(", ")}: ${e instanceof Error ? e.message : e}`);
      report.failed++;
      uses.failed(p.session, p.at);
    }
  }
  uses.save();
  // Primero lo que corrige uno que ya usas; luego lo nuevo. Dentro de cada grupo, lo más viejo.
  const fixes = (d: Draft) => (d.action === "improve" ? 0 : 1);
  const raw = deps.drafts.list(["raw"]).filter((d) => d.from.kind === "chat").sort((a, b) => fixes(a) - fixes(b) || a.at - b.at);
  for (const d of raw) {
    if (!room()) {
      report.left++;
      continue;
    }
    try {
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
  // Los que ya existen: retirar lo que no se usa y precisar los que se abren cuando no toca. Los del equipo no se tocan.
  for (const project of [null, ...(deps.projects ?? [])]) {
    for (const s of deps.store.list(project)) {
      if (s.scope !== (project ? "project" : "global") || s.place === "repo") continue;
      const bye = retireReason(s, uses.of(s.name));
      if (bye) {
        const id = draftId("retirar", project ?? "", s.name, String(s.lastUsed ?? 0));
        if (!deps.drafts.get(id)) {
          deps.drafts.put({ v: 1, id, at, state: "open", action: "retire", name: s.name, scope: s.scope, project, why: bye, from: { kind: "care" } });
          report.proposed++;
        }
      }
    }
    for (const s of toTune(project, deps, uses)) {
      if (retireReason(s, uses.of(s.name))) continue;
      const id = tuneId(s, project);
      const known = deps.drafts.get(id);
      if (!room()) {
        report.left++;
        continue;
      }
      try {
        deps.drafts.put(await tuneOne(s, project, deps, id, misfiresOf(s, uses), () => void report.calls++));
        report.tuned++;
        report.proposed++;
      } catch (e) {
        const tries = (known?.tries ?? 0) + 1;
        deps.drafts.put({ v: 1, id, at, state: tries >= MAX_TRIES ? "dropped" : "raw", action: "improve", name: s.name, scope: s.scope, project, why: "Decir cuándo sí y cuándo no usarlo.", from: { kind: "care" }, tries, problem: e instanceof Error ? e.message : String(e) });
        report.failed++;
      }
    }
  }
  report.ms = Date.now() - at;
  return report;
}
