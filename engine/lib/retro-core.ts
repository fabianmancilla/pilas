/**
 * Retrospectiva de una conversación: transcript resumido + fricción → modelo barato → memoria (episodio,
 * lecciones, calificación de notas usadas, candidatos a skill).
 *
 * Se lee completa, por partes (docs/UX-MEMORIA.md §24): después de cada parte se guarda lo aprendido y
 * hasta dónde llegó (`upto`), así que si se corta sigue desde ahí, y si la conversación continúa después,
 * solo se repasa lo nuevo.
 *
 * Lo comparten la extensión (engine/extensions/retro.ts: /pilas-retro y la puesta al día cuando Pi
 * corre fuera de Pilas) y el ayudante que lanza Pilas al terminar cada ejecución
 * (engine/helpers/retro.ts, F2.4). Una sesión la revisa uno solo a la vez entre todos los procesos:
 * `MemoryStore.claimRetro` (F2.10).
 */
import { readFileSync, statSync } from "node:fs";
import { projectRoot } from "./project.ts";
import { clip, frictionsOf, textOf, type Entry, type Friction } from "./friction.ts";
import { type Engine, ENGINE_TAG, SAME_AT, SIMILAR_AT } from "./memory-rules.ts";
import { externalOf, frictionSig, memoryWasOff, saveTrust, sessionKey } from "./memory-taint.ts";
import type { MemoryStore, Note, SaveResult } from "./memory-store.ts";
import { engineOfProvider, groupsOf, lostIn, markDistinct, withProof } from "./memory-tidy.ts";
import type { SkillStore } from "./skills-store.ts";

export { clip, textOf, type Entry } from "./friction.ts";

export const MIN_USER_TURNS = Number(process.env.PILAS_RETRO_MIN_TURNS) || 2;
/** Lo que lee el modelo de una vez, ya resumido (≈ 14K tokens). Con partes de la mitad salía el doble de
 *  lecciones, varias ya superadas más adelante en la misma conversación (§24). */
export const PART_CHARS = Number(process.env.PILAS_RETRO_PART) || 48_000;
/** Skills que propone una conversación, por larga que sea. */
const MAX_SKILLS = 2;
/** Lo que leía de una conversación antes de leerla por partes: las más cortas ya se leyeron completas. */
const READ_BEFORE = 14_000;
/** Final de lo ya repasado que acompaña a una parte, para entender a qué contesta su primer mensaje. */
const TAIL_CHARS = 1500;

type RetroJson = {
  episode?: string | null;
  lessons?: Array<{ text: string; scope?: "global" | "project"; replaces?: string | null; evidence?: string; own_tools?: boolean }>;
  feedback?: Array<{ id: string; verdict: "useful" | "irrelevant" | "wrong"; fix?: string | null }>;
  skill_candidates?: Array<SkillCandidate>;
};

export type SkillCandidate = {
  action?: "create" | "patch";
  name: string;
  why: string;
  description?: string;
  /** borrador completo de SKILL.md (sin frontmatter); en patch, la versión nueva completa */
  body?: string;
  scope?: "global" | "project";
};

export type RetroOutcome = {
  sessionFile: string;
  at: number;
  model: string;
  episode?: { id: string; text: string };
  lessons: Array<{ status: string; id?: string; text: string }>;
  feedback: Array<{ id: string; verdict: string; result: string }>;
  skills: Array<SkillCandidate>;
  frictions: number;
  userTurns: number;
  /** Hasta dónde se leyó: la entrada (su id, si trae) y cuántas iban. Sin esto, es de antes de leer por partes. */
  upto?: { id?: string; n: number };
  /** Quedan partes por leer: la siguiente vez sigue desde `upto`. */
  more?: boolean;
  error?: string;
};

/** Llama al modelo de la retrospectiva; devuelve el texto y qué modelo respondió. */
export type Complete = (systemPrompt: string, prompt: string) => Promise<{ text: string; model: string }>;

/** `judge`: quien decide si una lección que se parece a otra es la misma (el modelo principal; si no, el mismo). */
export type RetroDeps = { store: MemoryStore; skills: SkillStore; complete: Complete; judge?: Complete; model: string };

export const SYSTEM = `Eres el módulo de retrospectiva de Pilas, un asistente de código. Analizas UNA conversación terminada y extraes aprendizaje durable. Si es larga te llega por partes, en orden. Responde SOLO con JSON válido, sin texto extra, con esta forma:
{"episode": string|null, "lessons": [{"text": string, "scope": "global"|"project", "replaces": string|null, "evidence": string, "own_tools": boolean}], "feedback": [{"id": string, "verdict": "useful"|"irrelevant"|"wrong", "fix": string|null}], "skill_candidates": [{"action": "create"|"patch", "name": string, "why": string, "description": string, "body": string, "scope": "global"|"project"}]}

Reglas:
- episode: 2-4 frases en español: qué se pidió, qué se logró y qué quedó pendiente. Si hay RESUMEN HASTA AQUÍ, escribe uno nuevo que cuente toda la conversación, lo de antes y esta parte (hasta 6 frases). null si la sesión no tuvo trabajo real.
- lessons: máximo 3; lo normal es de 0 a 2. Solo conocimiento durable y no obvio que ahorre tiempo en el futuro. Primero las correcciones y decisiones del usuario (cuando dice que algo no era así, que no lo pidió o cómo lo quiere; una FRICCIÓN correccion_usuario que diga cómo se hacen las cosas ahí es una lección); después la causa y el arreglo de un error, una trampa del entorno, un dato estable descubierto. Cada una autocontenida, 1-2 frases, en español, con los nombres concretos (rutas, comandos, versiones). Debe estar respaldada por algo en la sesión (pon la prueba en evidence). NO guardes progreso de la tarea, resúmenes, ni cosas que cualquier modelo ya sabe. NO guardes lo que caduca: qué está desplegado, caído, abierto o pendiente hoy, cuánto midió algo ese día, qué hizo un PR. Prueba: ¿le sirve a quien abra este proyecto dentro de tres meses? Si no, fuera; eso va en episode. Si no hay nada que valga la pena, devuelve [].
- scope: "project" si solo le sirve a quien trabaje en ese proyecto (su app, su repositorio, sus servidores, su nube); "global" solo si le sirve igual en CUALQUIER otro proyecto de este usuario: una preferencia suya, su computadora, una trampa de una herramienta común. Decide de qué trata, no dónde se dijo: cómo le gusta trabajar (cómo quiere las respuestas, qué revisar antes de entregar, qué no hacer sin preguntarle) es "global" aunque lo haya dicho dentro de un proyecto; escríbela como regla general, sin los nombres de ese proyecto. Una regla sobre su app, sus datos o su equipo es "project" aunque suene a preferencia. En duda, "project".
- own_tools: true solo si la lección explica cómo se comporta una herramienta propia del asistente de la sesión (no la máquina, ni el código, ni un programa): a otro asistente no le sirve.
- Si una lección corrige o mejora una de las LECCIONES EXISTENTES, usa replaces con su id y escribe la versión completa nueva. No dupliques lecciones existentes. Las marcadas «de esta conversación» las sacaste tú de una parte anterior: si esta parte las desmiente, las resuelve o las precisa, corrígelas con replaces.
- feedback: para cada nota de NOTAS USADAS, juzga si ayudó ("useful"), no aportó ("irrelevant") o era incorrecta o engañosa ("wrong"; en fix pon la versión corregida o null si no tiene arreglo). Examina, no defiendas: si una nota contribuyó a un error, márcala wrong.
- skill_candidates (normalmente []): máximo 1.
  - "create": solo si la sesión resolvió con éxito un procedimiento de VARIOS pasos que se repetirá (despliegue, depuración de un tipo de error, configuración de una herramienta) y no está cubierto por SKILLS EXISTENTES. name en minúsculas-con-guiones. description: UNA línea ≤200 caracteres, "Úsalo cuando … . Hace …". body: markdown en español, ≤1500 caracteres: cuándo usarlo, pasos numerados con comandos y rutas reales de la sesión, trampas encontradas y cómo verificar. Solo lo que la sesión respalda.
  - "patch": si se usó un skill de SKILLS USADOS y estaba mal o le faltaban pasos (hubo fricción). name = el skill; body = la versión completa corregida; description = la actual o una mejor.
  - No propongas skills para datos sueltos (eso es una lección) ni para trabajo de una sola vez.`;

/** Los renglones del transcript que deja una entrada (casi todas, ninguno). */
function linesOf(e: Entry): string[] {
  if (e.type === "custom" && e.customType === "pilas-friction") return [`!! FRICCIÓN ${e.data?.kind}: ${clip(e.data?.detail, 300)}`];
  if (e.type !== "message" || !e.message) return [];
  const m = e.message;
  if (m.role === "user") return isTurn(e) ? [`USUARIO: ${clip(textOf(m.content), 1500)}`] : [];
  if (m.role === "toolResult") return m.isError ? [`  ✗ ${m.toolName} falló: ${clip(textOf(m.content), 300)}`] : [];
  if (m.role !== "assistant") return [];
  const lines: string[] = [];
  const t = textOf(m.content);
  if (t.trim()) lines.push(`ASISTENTE: ${clip(t, 600)}`);
  for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === "toolCall") lines.push(`  → ${b.name} ${clip(b.arguments, 160)}`);
  if (m.stopReason === "error" || m.stopReason === "aborted") lines.push(`  (turno ${m.stopReason}: ${clip(m.errorMessage, 200)})`);
  return lines;
}

/** Un mensaje tuyo (no un comando de Pilas). */
function isTurn(e: Entry): boolean {
  if (e.type !== "message" || e.message?.role !== "user") return false;
  const t = textOf(e.message.content).trim();
  return !!t && !t.startsWith("/");
}

/** Resume entradas de sesión en un transcript compacto para la retrospectiva. */
export function digest(entries: Entry[]) {
  const usedIds = new Set<string>();
  const notebookIds = new Set<string>();
  const usedSkills = new Set<string>();
  for (const e of entries) {
    if (e.type !== "custom") continue;
    if (e.customType === "pilas-skill-use" && e.data?.name) usedSkills.add(e.data.name);
    if (e.customType === "pilas-recall") for (const id of e.data?.ids ?? []) usedIds.add(id);
    if (e.customType === "pilas-notebook") for (const id of e.data?.ids ?? []) notebookIds.add(id);
  }
  return {
    transcript: entries.flatMap(linesOf).join("\n"),
    frictions: frictionsOf(entries),
    usedIds: [...usedIds],
    notebookIds: [...notebookIds].filter((id) => !usedIds.has(id)),
    usedSkills: [...usedSkills],
    userTurns: entries.filter(isTurn).length,
    // M7 (§21): lo que leyó de fuera (lo que aprenda de ella espera tu visto bueno) y si se pidió sin memoria.
    external: externalOf(entries),
    memoryOff: memoryWasOff(entries),
  };
}

/**
 * Corta una conversación en partes de tamaño parecido, de preferencia donde empieza un mensaje tuyo.
 * Devuelve dónde termina cada una (la última, en `entries.length`).
 */
export function cuts(entries: Entry[], from = 0, size = PART_CHARS): number[] {
  const len = entries.map((e, i) => (i < from ? 0 : linesOf(e).reduce((n, l) => n + l.length + 1, 0)));
  const total = len.reduce((a, b) => a + b, 0);
  const n = Math.max(1, Math.round(total / size));
  const out: number[] = [];
  let acc = 0;
  for (let i = from; i < entries.length && out.length < n - 1; i++) {
    if (acc >= (total / n) * (isTurn(entries[i]) ? 0.95 : 1.25)) {
      out.push(i);
      acc = 0;
    }
    acc += len[i];
  }
  return [...out, entries.length];
}

/**
 * Lee una sesión guardada. `subagent` = la creó pi-subagents (encabezado con `parentSession`
 * o nombre `Tipo#xxxxxxxx`): no es una conversación del usuario y la retrospectiva la ignora.
 */
export function readSessionFile(path: string): { entries: Entry[]; cwd?: string; subagent: boolean } {
  const entries: Entry[] = [];
  let cwd: string | undefined;
  let subagent = false;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === "session") {
        cwd = e.cwd;
        if (e.parentSession) subagent = true;
      }
      if (e.type === "session_info" && /#[0-9a-f]{8}$/i.test(String(e.name ?? ""))) subagent = true;
      entries.push(e);
    } catch {
      /* línea dañada: se ignora */
    }
  }
  return { entries, cwd, subagent };
}

function parseJson(text: string): RetroJson {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("la retrospectiva no devolvió JSON");
  return JSON.parse(text.slice(start, end + 1));
}

/** Lo que dejó una retrospectiva anterior de esta sesión, si la hubo de verdad (no una omitida). */
function before(store: MemoryStore, sessionFile: string): RetroOutcome | undefined {
  const r = store.retro(sessionFile)?.result as RetroOutcome | undefined;
  return Array.isArray(r?.lessons) ? r : undefined;
}

/**
 * ¿Hay que revisar esta sesión? Sin retrospectiva, se siguió usando más de 1 min después de la última, o
 * la última no la leyó completa. (Igual que `up_to_date` en src-tauri/src/retro.rs, al revés.)
 */
export function needsRetro(store: MemoryStore, sessionFile: string): boolean {
  if (changedSince(store, sessionFile)) return true;
  const r = before(store, sessionFile);
  return !!r && (!!r.more || !r.upto);
}

function changedSince(store: MemoryStore, sessionFile: string): boolean {
  try {
    return statSync(sessionFile).mtimeMs - (store.retroAt(sessionFile) ?? 0) > 60_000;
  } catch {
    return false; // ya no existe
  }
}

/** Dónde sigue: después de la última entrada leída. */
function resumeAt(entries: Entry[], upto: RetroOutcome["upto"]): number {
  if (!upto) return 0;
  if (!upto.id) return Math.min(upto.n, entries.length);
  if (entries[upto.n - 1]?.id === upto.id) return upto.n;
  return entries.findIndex((e) => e.id === upto.id) + 1; // otra rama o un archivo distinto: si no está, desde el principio
}
const mark = (entries: Entry[], end: number): RetroOutcome["upto"] => ({ ...(entries[end - 1]?.id ? { id: entries[end - 1].id } : {}), n: end });

export type RetroOpts = {
  force: boolean;
  minTurns?: number;
  /** Pasado este tiempo no empieza otra parte: devuelve `more` y la siguiente vez sigue ahí. */
  budgetMs?: number;
  /** Antes de cada parte (renovar el reclamo de la sesión). */
  beat?: () => void;
};

/** La retrospectiva de una sesión (ya leída). `undefined` si es muy corta y no se forzó. */
export async function runRetro(deps: RetroDeps, src: { sessionFile: string; entries: Entry[]; cwd: string }, opts: RetroOpts): Promise<RetroOutcome | undefined> {
  const { store } = deps;
  const started = Date.now();
  const { entries } = src;
  const whole = digest(entries);
  const prev = before(store, src.sessionFile);
  const outcome: RetroOutcome = {
    sessionFile: src.sessionFile,
    at: started,
    model: prev?.model ?? deps.model,
    ...(prev?.episode ? { episode: prev.episode } : {}),
    lessons: prev?.lessons ?? [],
    feedback: prev?.feedback ?? [],
    skills: prev?.skills ?? [],
    frictions: whole.frictions.length,
    userTurns: whole.userTurns,
  };
  const save = (model: string, result: unknown = outcome) => store.saveRetro({ sessionFile: src.sessionFile, at: started, model, result });
  // Una conversación sin memoria no deja nada: ni resumen, ni lecciones, ni calificaciones, ni fricción.
  if (whole.memoryOff) {
    save("-", { skipped: "sin memoria" });
    return { ...outcome, error: "conversación sin memoria" };
  }
  recordFrictions(store, src.sessionFile, src.cwd, whole.frictions);
  if (!opts.force && whole.userTurns < (opts.minTurns ?? MIN_USER_TURNS)) return undefined;
  if (!whole.transcript.trim()) {
    outcome.error = "sesión vacía";
    outcome.upto = mark(entries, entries.length);
    save(deps.model);
    return outcome;
  }

  let start = resumeAt(entries, prev?.upto);
  const fresh = () => entries.slice(start).some((e) => linesOf(e).length > 0);
  // La pediste tú y no hay nada nuevo: se vuelve a leer completa.
  if (opts.force && !fresh()) start = 0;
  if (!fresh()) {
    outcome.upto = mark(entries, entries.length);
    save(outcome.model);
    return outcome;
  }

  const ends = cuts(entries, start);
  for (const [i, end] of ends.entries()) {
    opts.beat?.();
    await reviewPart(deps, src, outcome, { start, end, label: ends.length > 1 ? ` (parte ${i + 1} de ${ends.length})` : "" });
    outcome.upto = mark(entries, end);
    outcome.more = end < entries.length;
    save(outcome.model);
    start = end;
    if (outcome.more && Date.now() - started > (opts.budgetMs ?? Infinity)) break;
  }
  return outcome;
}

/** Una parte de la conversación: el modelo la lee y lo que encuentra va a la memoria y a `outcome`. */
/** Con qué motor contestó lo último de esta parte. */
function engineOf(entries: Entry[]): Engine | undefined {
  const provider = entries.findLast((e) => e.type === "message" && e.message?.role === "assistant" && e.message.provider)?.message?.provider;
  return provider ? engineOfProvider(String(provider)) : undefined;
}

type Lesson = { text: string; scope: "global" | "project"; project: string; source: string; replaces?: string; detail?: Record<string, unknown>; external: string[]; tags?: string[] };

/** Desde cuántos nombres perdidos (rutas, comandos, variables) una corrección se revisa antes de guardarla. */
const TOO_MUCH_LOST = 3;

/**
 * Guarda una lección sin repetir lo que ya sabe ni dañarlo (§25). Quien repasa ya vio las parecidas, pero
 * casi nunca pide reemplazar: si aun así se parece a una, se decide aquí, con las dos y su prueba a la vista.
 *
 * - La misma, de otra conversación: la que ya está se queda como está (y cuenta como confirmada).
 * - La misma, de esta conversación, o una que corrige a la otra: queda una sola, con lo de las dos.
 * - Distintas: se guardan las dos.
 *
 * Una nota que ya sirve no se pierde por corregirla: si la versión nueva deja fuera varios de sus nombres
 * («ya quedó implementado» en lugar de la causa), se decide igual, con las dos a la vista; si la conversación
 * leyó algo de fuera, la corrección espera aparte y la de antes se sigue usando. Lo que enseñaste tú o fijaste
 * no se toca. Lo que entra aparte, el cuidado diario te lo propone.
 */
async function saveLesson(deps: RetroDeps, l: Lesson): Promise<SaveResult> {
  const { store } = deps;
  const { replaces, ...rest } = l;
  const base = { ...rest, kind: "lesson" as const, origin: "retro" as const };
  const apart = () => store.save({ ...base, force: true });
  let old = replaces ? store.get(replaces) : undefined;
  if (!old) {
    const r = await store.save({ ...base, similarAt: SIMILAR_AT });
    if (r.status !== "similar" || r.score >= SAME_AT) return r;
    old = r.note;
  }
  if (old.origin === "user" || old.pinned) return apart();
  let text = l.text;
  if (!replaces || lostIn([old], text).length >= TOO_MUCH_LOST) {
    let group;
    try {
      const now = { id: "nueva", text, updatedAt: Date.now(), ...(l.detail?.evidence ? { proof: String(l.detail.evidence) } : {}) };
      [group] = await groupsOf(deps.judge ?? deps.complete, [withProof(store, old), now]);
    } catch {
      return apart(); // sin respuesta no se pierde nada: el cuidado diario las vuelve a ver
    }
    if (!group) {
      const saved = await apart();
      markDistinct(store, old, saved.note);
      return saved;
    }
    if (group.relation === "same" && old.source !== l.source) return { status: "similar", note: old, score: 1 };
    text = group.text;
  }
  if ((old.state === "new" || old.state === "active") && saveTrust(text, store.untrusted(l.external)).pending) return apart();
  return store.save({ ...base, text, scope: replaces ? l.scope : old.scope, project: (replaces ? undefined : old.project) ?? l.project, replaces: old.id });
}

async function reviewPart(deps: RetroDeps, src: { sessionFile: string; entries: Entry[]; cwd: string }, outcome: RetroOutcome, part: { start: number; end: number; label: string }) {
  const { store, skills } = deps;
  const source = src.sessionFile;
  const { transcript, usedIds, notebookIds, usedSkills } = digest(src.entries.slice(part.start, part.end));
  // Lo leído de fuera en una parte anterior sigue en su contexto: cuenta desde ahí en adelante.
  const external = externalOf(src.entries.slice(0, part.end));
  const engine = engineOf(src.entries.slice(0, part.end));
  const project = projectRoot(src.cwd);
  const used: Note[] = usedIds.map((id) => store.get(id)).filter(Boolean) as Note[];
  const book: Note[] = notebookIds.map((id) => store.get(id)).filter(Boolean) as Note[];
  const queryText = transcript.split("\n").filter((l) => l.startsWith("USUARIO") || l.startsWith("!!")).join(" ").slice(0, 1500);
  // Parecidas entre todo lo vivo (también en duda o en espera): así la retrospectiva las puede corregir.
  const related = await store.search(queryText || transcript.slice(0, 1500), { project, kinds: ["lesson", "fact"], limit: 8, waitMs: 10_000, states: ["pending", "new", "active", "doubt"] });
  // Lo que ya sacó de esta conversación va siempre, aunque no se parezca a esta parte.
  const mine = outcome.lessons.map((l) => (l.id ? store.get(l.id) : undefined)).filter((n): n is Note => !!n && !related.some((r) => r.id === n.id));
  const known = [...related, ...mine.slice(-12)];

  const allSkills = skills.list(project);
  const usedSkillText = usedSkills
    .map((n) => allSkills.find((s) => s.name === n))
    .filter(Boolean)
    .map((s) => `### ${s!.name}\n${readFileSync(s!.file, "utf8").slice(0, 3000)}`)
    .join("\n\n");
  const tail = part.start ? digest(src.entries.slice(Math.max(0, part.start - 80), part.start)).transcript.slice(-TAIL_CHARS) : "";
  const list = (notes: Array<{ id: string; text: string }>, none: string) => notes.map((n) => `- [${n.id}] ${n.text}`).join("\n") || none;
  const prompt = [
    `PROYECTO: ${project}`,
    `SKILLS EXISTENTES:\n${allSkills.map((s) => `- ${s.name}: ${s.description}`).join("\n") || "(ninguno)"}`,
    ...(outcome.skills.length ? [`SKILLS YA PROPUESTOS en esta conversación (no los repitas con otro nombre):\n${outcome.skills.map((s) => `- ${s.name}: ${s.why}`).join("\n")}`] : []),
    `SKILLS USADOS en la sesión (contenido):\n${usedSkillText || "(ninguno)"}`,
    `LECCIONES EXISTENTES (parecidas):\n${known.map((n) => `- [${n.id}]${n.source === source ? " (de esta conversación)" : ""} ${n.text}`).join("\n") || "(ninguna)"}`,
    `NOTAS USADAS en la sesión:\n${list(used, "(ninguna)")}`,
    ...(book.length ? [`CUADERNO DEL PROYECTO (estuvo presente toda la sesión; en feedback, solo las que resultaron incorrectas):\n${list(book, "")}`] : []),
    ...(part.start && outcome.episode ? [`RESUMEN HASTA AQUÍ (lo ya repasado de esta conversación):\n${outcome.episode.text}`] : []),
    ...(tail ? [`FINAL DE LO YA REPASADO (solo para entender lo que sigue; no saques nada de aquí):\n…${tail}`] : []),
    `SESIÓN${part.label}:\n${transcript}`,
  ].join("\n\n");

  const json = await ask(deps.complete, prompt, outcome);

  if (json.episode?.trim()) {
    // Un episodio por sesión: si la sesión se revisa otra vez, se actualiza el mismo.
    const prev = store.findBySource(source, "episode");
    const r = await store.save({ text: json.episode.trim(), kind: "episode", scope: "project", project, source, force: true, replaces: prev?.id, origin: "retro" });
    outcome.episode = { id: r.note.id, text: r.note.text };
  }
  for (const l of (json.lessons ?? []).slice(0, 3)) {
    if (!l?.text?.trim()) continue;
    const text = l.text.trim();
    try {
      const replaces = l.replaces && store.get(l.replaces) ? l.replaces : undefined;
      const evidence = typeof l.evidence === "string" && l.evidence.trim() ? { evidence: clip(l.evidence, 300) } : undefined;
      const tags = l.own_tools === true && engine ? [ENGINE_TAG[engine]] : undefined;
      const r = await saveLesson(deps, { text, scope: l.scope === "global" ? "global" : "project", project, source, replaces, detail: evidence, external, tags });
      // Repetirse en la misma conversación no confirma nada; que salga de otra, sí.
      if (r.status === "similar" && r.note.source !== source) store.judge(r.note.id, "useful", { session: source, by: "retro", reason: "reforzada" });
      const at = outcome.lessons.findIndex((x) => x.id === r.note.id);
      if (at < 0) outcome.lessons.push({ status: r.status, id: r.note.id, text });
      else if (r.status !== "similar") outcome.lessons[at] = { ...outcome.lessons[at], text };
    } catch (err) {
      outcome.lessons.push({ status: `error: ${err instanceof Error ? err.message : err}`, text });
    }
  }
  for (const f of json.feedback ?? []) {
    // Solo se juzgan notas que de verdad se usaron; del cuaderno, solo si resultaron incorrectas
    // (siempre está presente: «no venía al caso» en una conversación no dice nada de ella).
    if (!usedIds.includes(f.id) && !(notebookIds.includes(f.id) && f.verdict === "wrong")) continue;
    // Una calificación por conversación, aunque la nota salga en varias partes; que resulte incorrecta sí la cambia.
    const at = outcome.feedback.findIndex((x) => x.id === f.id);
    if (at >= 0 && (f.verdict !== "wrong" || outcome.feedback[at].verdict === "wrong")) continue;
    let result: string;
    if (f.verdict === "useful" || f.verdict === "irrelevant") {
      const s = store.judge(f.id, f.verdict, { session: source, by: "retro" });
      result = s === "missing" ? "missing" : s === "doubt" ? "en duda" : "kept";
    } else if (f.fix?.trim()) {
      const old = store.get(f.id);
      store.judge(f.id, "wrong", { session: source, by: "retro" });
      const r = await store.save({ text: f.fix.trim(), kind: old?.kind ?? "lesson", scope: old?.scope ?? "global", project: old?.project ?? project, source, replaces: f.id, origin: "retro", external });
      result = `corregida (${r.status})`;
    } else {
      // Incorrecta y sin corrección: ya no se usa sola, pero no se borra (Memoria › Por revisar).
      const s = store.judge(f.id, "wrong", { session: source, by: "retro" });
      result = s === "missing" ? "missing" : "en duda";
    }
    const said = { id: f.id, verdict: f.verdict, result };
    if (at >= 0) outcome.feedback[at] = said;
    else outcome.feedback.push(said);
  }
  for (const c of (json.skill_candidates ?? []).filter((c) => c?.name && c?.why).slice(0, 1)) {
    const skill: SkillCandidate = { ...c, action: c.action === "patch" && allSkills.some((s) => s.name === c.name) ? "patch" : "create", scope: c.scope === "project" ? "project" : "global" };
    const others = outcome.skills.filter((s) => s.name !== c.name);
    if (others.length < MAX_SKILLS) outcome.skills = [...others, skill];
  }
}

/** Pregunta y lee el JSON; si llega roto, una vez más (pasa de vez en cuando con los modelos baratos). */
async function ask(complete: Complete, prompt: string, outcome: RetroOutcome): Promise<RetroJson> {
  for (let left = 1; ; left--) {
    const reply = await complete(SYSTEM, prompt);
    outcome.model = reply.model;
    try {
      return parseJson(reply.text);
    } catch (err) {
      if (left <= 0) throw new Error(`el modelo no contestó en el formato pedido (${err instanceof Error ? err.message : err})`);
    }
  }
}

/** Deja la fricción de la conversación en la memoria (memory-tend.ts busca lo que se repite entre varias). */
export function recordFrictions(store: MemoryStore, sessionFile: string, cwd: string | undefined, frictions: Friction[]): number {
  const project = cwd ? projectRoot(cwd) : null;
  const session = sessionKey(sessionFile);
  return store.addFrictions(
    frictions
      .filter((f) => f && typeof f.kind === "string" && typeof f.at === "number")
      .map((f) => ({ session, at: f.at, kind: f.kind, project, detail: String(f.detail ?? ""), sig: frictionSig(f.kind, String(f.detail ?? "")) })),
  );
}

export type FileRetro = {
  sessionFile: string;
  /** hecha · sigue (le quedan partes) · omitida (subagente, sin memoria o pocos turnos) · al día (ya tenía) ·
   *  ocupada (la hace otro proceso) · error */
  status: "hecha" | "sigue" | "omitida" | "al día" | "ocupada" | "error";
  reason?: string;
  outcome?: RetroOutcome;
};

/**
 * Revisa una sesión guardada si hace falta (la usan la puesta al día de la extensión y el ayudante de
 * Pilas). Toma el reclamo de la sesión antes de leerla: dos procesos nunca la revisan a la vez. Si falla,
 * queda anotado (`retro_failures`): Memoria lo dice y Pilas lo vuelve a intentar.
 */
export async function retroSessionFile(
  deps: RetroDeps,
  sessionFile: string,
  owner: string,
  opts: { force?: boolean; minTurns?: number; fallbackCwd?: string; budgetMs?: number } = {},
): Promise<FileRetro> {
  const { store } = deps;
  if (!opts.force && !needsRetro(store, sessionFile)) return { sessionFile, status: "al día" };
  if (!store.claimRetro(sessionFile, owner)) return { sessionFile, status: "ocupada" };
  try {
    // Con el reclamo tomado, se vuelve a mirar: otro pudo terminarla justo antes.
    if (!opts.force && !needsRetro(store, sessionFile)) return { sessionFile, status: "al día" };
    const at = Date.now();
    const { entries, cwd, subagent } = readSessionFile(sessionFile);
    const minTurns = opts.minTurns ?? MIN_USER_TURNS;
    const d = digest(entries);
    const dir = cwd ?? opts.fallbackCwd;
    if (!subagent && !d.memoryOff) recordFrictions(store, sessionFile, dir, d.frictions);
    if (subagent || d.memoryOff || (!opts.force && d.userTurns < minTurns)) {
      const reason = subagent ? "subagente" : d.memoryOff ? "sin memoria" : "pocos turnos";
      store.saveRetro({ sessionFile, at, model: "-", result: { skipped: reason } });
      return { sessionFile, status: "omitida", reason };
    }
    // De antes de leer por partes, sin cambios y corta: ya se leyó completa. Solo se marca.
    const old = store.retro(sessionFile);
    if (!opts.force && old && !before(store, sessionFile)?.upto && !changedSince(store, sessionFile) && d.transcript.length <= READ_BEFORE) {
      store.saveRetro({ sessionFile, at: old.at, model: old.model, result: { ...(old.result as RetroOutcome), upto: mark(entries, entries.length) } });
      return { sessionFile, status: "al día" };
    }
    const outcome = await runRetro(deps, { sessionFile, entries, cwd: dir ?? process.cwd() }, { force: !!opts.force, minTurns, budgetMs: opts.budgetMs, beat: () => void store.claimRetro(sessionFile, owner) });
    return { sessionFile, status: outcome?.more ? "sigue" : "hecha", outcome };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    store.failRetro(sessionFile, reason);
    return { sessionFile, status: "error", reason };
  } finally {
    store.releaseRetro(sessionFile, owner);
  }
}
