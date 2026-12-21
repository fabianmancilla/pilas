/**
 * Retrospectiva de una sesión: fricción + transcript resumido → modelo barato → memoria (episodio,
 * lecciones, calificación de notas usadas, candidatos a skill).
 *
 * Lo comparten la extensión (engine/extensions/retro.ts: /pilas-retro y la puesta al día cuando Pi
 * corre fuera de Pilas) y el ayudante que lanza Pilas al terminar cada ejecución
 * (engine/helpers/retro.ts, F2.4). Una sesión la revisa uno solo a la vez entre todos los procesos:
 * `MemoryStore.claimRetro` (F2.10).
 */
import { readFileSync, statSync } from "node:fs";
import { projectRoot } from "./project.ts";
import { SAME_AT } from "./memory-rules.ts";
import { externalOf, frictionSig, memoryWasOff, sessionKey } from "./memory-taint.ts";
import type { MemoryStore, Note } from "./memory-store.ts";
import type { SkillStore } from "./skills-store.ts";

export const MIN_USER_TURNS = Number(process.env.PILAS_RETRO_MIN_TURNS) || 2;
const MAX_TRANSCRIPT_CHARS = 14_000; // ≈ 4K tokens

export type Entry = { type: string; customType?: string; data?: any; message?: any };

type RetroJson = {
  episode?: string | null;
  lessons?: Array<{ text: string; scope?: "global" | "project"; replaces?: string | null; evidence?: string }>;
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
  error?: string;
};

/** Llama al modelo de la retrospectiva; devuelve el texto y qué modelo respondió. */
export type Complete = (systemPrompt: string, prompt: string) => Promise<{ text: string; model: string }>;

export type RetroDeps = { store: MemoryStore; skills: SkillStore; complete: Complete; model: string };

export const SYSTEM = `Eres el módulo de retrospectiva de Pilas, un asistente de código. Analizas UNA sesión terminada y extraes aprendizaje durable. Responde SOLO con JSON válido, sin texto extra, con esta forma:
{"episode": string|null, "lessons": [{"text": string, "scope": "global"|"project", "replaces": string|null, "evidence": string}], "feedback": [{"id": string, "verdict": "useful"|"irrelevant"|"wrong", "fix": string|null}], "skill_candidates": [{"action": "create"|"patch", "name": string, "why": string, "description": string, "body": string, "scope": "global"|"project"}]}

Reglas:
- episode: 2-4 frases en español: qué se pidió, qué se logró y qué quedó pendiente. null si la sesión no tuvo trabajo real.
- lessons: máximo 3. Solo conocimiento durable y no obvio que ahorre tiempo en el futuro: la causa y el arreglo de un error, una trampa del entorno, una preferencia o corrección explícita del usuario, un dato estable descubierto. Cada una autocontenida, 1-2 frases, en español, con los nombres concretos (rutas, comandos, versiones). Debe estar respaldada por algo en la sesión (pon la prueba en evidence). NO guardes progreso de la tarea, resúmenes, ni cosas que cualquier modelo ya sabe. Si no hay nada que valga la pena, devuelve [].
- scope "project" si solo aplica al repo de la sesión; "global" si aplica en general.
- Si una lección corrige o mejora una de las LECCIONES EXISTENTES, usa replaces con su id y escribe la versión completa nueva. No dupliques lecciones existentes.
- feedback: para cada nota de NOTAS USADAS, juzga si ayudó ("useful"), no aportó ("irrelevant") o era incorrecta o engañosa ("wrong"; en fix pon la versión corregida o null si no tiene arreglo). Examina, no defiendas: si una nota contribuyó a un error, márcala wrong.
- skill_candidates (normalmente []): máximo 1.
  - "create": solo si la sesión resolvió con éxito un procedimiento de VARIOS pasos que se repetirá (despliegue, depuración de un tipo de error, configuración de una herramienta) y no está cubierto por SKILLS EXISTENTES. name en minúsculas-con-guiones. description: UNA línea ≤200 caracteres, "Úsalo cuando … . Hace …". body: markdown en español, ≤1500 caracteres: cuándo usarlo, pasos numerados con comandos y rutas reales de la sesión, trampas encontradas y cómo verificar. Solo lo que la sesión respalda.
  - "patch": si se usó un skill de SKILLS USADOS y estaba mal o le faltaban pasos (hubo fricción). name = el skill; body = la versión completa corregida; description = la actual o una mejor.
  - No propongas skills para datos sueltos (eso es una lección) ni para trabajo de una sola vez.`;

export function clip(s: unknown, n: number): string {
  const t = typeof s === "string" ? s : s == null ? "" : JSON.stringify(s);
  const one = t.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

export function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b?.type === "text").map((b) => b.text).join(" ");
}

/** Resume entradas de sesión en un transcript compacto para la retrospectiva. */
export function digest(entries: Entry[]) {
  const lines: string[] = [];
  const frictions: any[] = [];
  const usedIds = new Set<string>();
  const notebookIds = new Set<string>();
  const usedSkills = new Set<string>();
  let userTurns = 0;
  for (const e of entries) {
    if (e.type === "custom" && e.customType === "pilas-friction") {
      frictions.push(e.data);
      lines.push(`!! FRICCIÓN ${e.data?.kind}: ${clip(e.data?.detail, 300)}`);
      continue;
    }
    if (e.type === "custom" && e.customType === "pilas-skill-use") {
      if (e.data?.name) usedSkills.add(e.data.name);
      continue;
    }
    if (e.type === "custom" && e.customType === "pilas-recall") {
      for (const id of e.data?.ids ?? []) usedIds.add(id);
      continue;
    }
    if (e.type === "custom" && e.customType === "pilas-notebook") {
      for (const id of e.data?.ids ?? []) notebookIds.add(id);
      continue;
    }
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    if (m.role === "user") {
      const t = textOf(m.content);
      if (!t.trim() || t.trim().startsWith("/")) continue;
      userTurns++;
      lines.push(`USUARIO: ${clip(t, 700)}`);
    } else if (m.role === "assistant") {
      const t = textOf(m.content);
      if (t.trim()) lines.push(`ASISTENTE: ${clip(t, 450)}`);
      for (const b of m.content ?? []) {
        if (b?.type === "toolCall") lines.push(`  → ${b.name} ${clip(b.arguments, 160)}`);
      }
      if (m.stopReason === "error" || m.stopReason === "aborted") lines.push(`  (turno ${m.stopReason}: ${clip(m.errorMessage, 200)})`);
    } else if (m.role === "toolResult" && m.isError) {
      lines.push(`  ✗ ${m.toolName} falló: ${clip(textOf(m.content), 300)}`);
    }
  }
  let transcript = lines.join("\n");
  if (transcript.length > MAX_TRANSCRIPT_CHARS) {
    const head = transcript.slice(0, MAX_TRANSCRIPT_CHARS * 0.35);
    const tail = transcript.slice(-MAX_TRANSCRIPT_CHARS * 0.6);
    transcript = `${head}\n[… se omitió la parte media de la sesión …]\n${tail}`;
  }
  return {
    transcript,
    frictions,
    usedIds: [...usedIds],
    notebookIds: [...notebookIds].filter((id) => !usedIds.has(id)),
    usedSkills: [...usedSkills],
    userTurns,
    // M7 (§21): lo que leyó de fuera (lo que aprenda de ella espera tu visto bueno) y si se pidió sin memoria.
    external: externalOf(entries),
    memoryOff: memoryWasOff(entries),
  };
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

/** ¿Hay que revisar esta sesión? Sin retrospectiva, o se siguió usando más de 1 min después de la última. */
export function needsRetro(store: MemoryStore, sessionFile: string): boolean {
  let mtime: number;
  try {
    mtime = statSync(sessionFile).mtimeMs;
  } catch {
    return false; // ya no existe
  }
  return mtime - (store.retroAt(sessionFile) ?? 0) > 60_000;
}

/** La retrospectiva de una sesión (ya leída). `undefined` si es muy corta y no se forzó. */
export async function runRetro(
  deps: RetroDeps,
  src: { sessionFile: string; entries: Entry[]; cwd: string },
  opts: { force: boolean; minTurns?: number },
): Promise<RetroOutcome | undefined> {
  const { store, skills } = deps;
  const { transcript, frictions, usedIds, notebookIds, usedSkills, userTurns, external, memoryOff } = digest(src.entries);
  const outcome: RetroOutcome = { sessionFile: src.sessionFile, at: Date.now(), model: deps.model, lessons: [], feedback: [], skills: [], frictions: frictions.length, userTurns };
  // Una conversación sin memoria no deja nada: ni resumen, ni lecciones, ni calificaciones, ni fricción.
  if (memoryOff) {
    outcome.error = "conversación sin memoria";
    store.saveRetro({ sessionFile: src.sessionFile, at: outcome.at, model: "-", result: { skipped: "sin memoria" } });
    return outcome;
  }
  recordFrictions(store, src.sessionFile, src.cwd, frictions);
  if (!opts.force && userTurns < (opts.minTurns ?? MIN_USER_TURNS)) return undefined;

  if (!transcript.trim()) {
    outcome.error = "sesión vacía";
    store.saveRetro({ sessionFile: src.sessionFile, at: outcome.at, model: deps.model, result: outcome });
    return outcome;
  }

  const project = projectRoot(src.cwd);
  const used: Note[] = usedIds.map((id) => store.get(id)).filter(Boolean) as Note[];
  const book: Note[] = notebookIds.map((id) => store.get(id)).filter(Boolean) as Note[];
  const queryText = transcript.split("\n").filter((l) => l.startsWith("USUARIO") || l.startsWith("!!")).join(" ").slice(0, 1500);
  // Parecidas entre todo lo vivo (también en duda o en espera): así la retrospectiva las puede corregir.
  const related = await store.search(queryText || transcript.slice(0, 1500), { project, kinds: ["lesson", "fact"], limit: 8, waitMs: 10_000, states: ["pending", "new", "active", "doubt"] });

  const allSkills = skills.list(project);
  const usedSkillText = usedSkills
    .map((n) => allSkills.find((s) => s.name === n))
    .filter(Boolean)
    .map((s) => `### ${s!.name}\n${readFileSync(s!.file, "utf8").slice(0, 3000)}`)
    .join("\n\n");
  const prompt = [
    `PROYECTO: ${project}`,
    `SKILLS EXISTENTES:\n${allSkills.map((s) => `- ${s.name}: ${s.description}`).join("\n") || "(ninguno)"}`,
    `SKILLS USADOS en la sesión (contenido):\n${usedSkillText || "(ninguno)"}`,
    `LECCIONES EXISTENTES (parecidas):\n${related.map((n) => `- [${n.id}] ${n.text}`).join("\n") || "(ninguna)"}`,
    `NOTAS USADAS en la sesión:\n${used.map((n) => `- [${n.id}] ${n.text}`).join("\n") || "(ninguna)"}`,
    ...(book.length ? [`CUADERNO DEL PROYECTO (estuvo presente toda la sesión; en feedback, solo las que resultaron incorrectas):\n${book.map((n) => `- [${n.id}] ${n.text}`).join("\n")}`] : []),
    `SESIÓN:\n${transcript}`,
  ].join("\n\n");

  const reply = await deps.complete(SYSTEM, prompt);
  outcome.model = reply.model;
  const json = parseJson(reply.text);
  const source = src.sessionFile;

  if (json.episode?.trim()) {
    // Un episodio por sesión: si la sesión se revisa otra vez, se actualiza el mismo.
    const prev = store.findBySource(source, "episode");
    const r = await store.save({ text: json.episode.trim(), kind: "episode", scope: "project", project, source, force: true, replaces: prev?.id, origin: "retro" });
    outcome.episode = { id: r.note.id, text: r.note.text };
  }
  for (const l of (json.lessons ?? []).slice(0, 3)) {
    if (!l?.text?.trim()) continue;
    try {
      const replaces = l.replaces && store.get(l.replaces) ? l.replaces : undefined;
      // Ya vio las parecidas (LECCIONES EXISTENTES) y no pidió reemplazar: solo la misma con otras
      // palabras cuenta como «reforzada»; una parecida entra y queda en Memoria › Por revisar › Se parecen.
      const evidence = typeof l.evidence === "string" && l.evidence.trim() ? { evidence: clip(l.evidence, 300) } : undefined;
      const r = await store.save({ text: l.text.trim(), kind: "lesson", scope: l.scope === "project" ? "project" : "global", project, source, replaces, origin: "retro", similarAt: SAME_AT, detail: evidence, external });
      if (r.status === "similar") store.judge(r.note.id, "useful", { session: source, by: "retro", reason: "reforzada" }); // ya la sabíamos
      outcome.lessons.push({ status: r.status === "similar" ? `reforzada [${r.note.id}]` : r.status, id: r.note.id, text: l.text.trim() });
    } catch (err) {
      outcome.lessons.push({ status: `error: ${err instanceof Error ? err.message : err}`, text: l.text });
    }
  }
  for (const f of json.feedback ?? []) {
    // Solo se juzgan notas que de verdad se usaron; del cuaderno, solo si resultaron incorrectas
    // (siempre está presente: «no venía al caso» en una conversación no dice nada de ella).
    if (!usedIds.includes(f.id) && !(notebookIds.includes(f.id) && f.verdict === "wrong")) continue;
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
    outcome.feedback.push({ id: f.id, verdict: f.verdict, result });
  }
  outcome.skills = (json.skill_candidates ?? [])
    .filter((c) => c?.name && c?.why)
    .slice(0, 1)
    .map((c) => ({ ...c, action: c.action === "patch" && allSkills.some((s) => s.name === c.name) ? "patch" : "create", scope: c.scope === "project" ? "project" : "global" }));
  store.saveRetro({ sessionFile: src.sessionFile, at: outcome.at, model: outcome.model, result: outcome });
  return outcome;
}

/** Deja la fricción de la conversación en la memoria (memory-tend.ts busca lo que se repite entre varias). */
export function recordFrictions(store: MemoryStore, sessionFile: string, cwd: string | undefined, frictions: any[]): number {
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
  /** hecha · omitida (subagente o pocos turnos) · al día (ya tenía) · ocupada (la hace otro proceso) · error */
  status: "hecha" | "omitida" | "al día" | "ocupada" | "error";
  reason?: string;
  outcome?: RetroOutcome;
};

/**
 * Revisa una sesión guardada si hace falta (la usan la puesta al día de la extensión y el ayudante de
 * Pilas). Toma el reclamo de la sesión antes de leerla: dos procesos nunca la revisan a la vez.
 */
export async function retroSessionFile(
  deps: RetroDeps,
  sessionFile: string,
  owner: string,
  opts: { force?: boolean; minTurns?: number; fallbackCwd?: string } = {},
): Promise<FileRetro> {
  const { store } = deps;
  if (!opts.force && !needsRetro(store, sessionFile)) return { sessionFile, status: "al día" };
  if (!store.claimRetro(sessionFile, owner)) return { sessionFile, status: "ocupada" };
  try {
    // Con el reclamo tomado, se vuelve a mirar: otro pudo terminarla justo antes.
    if (!opts.force && !needsRetro(store, sessionFile)) return { sessionFile, status: "al día" };
    const { entries, cwd, subagent } = readSessionFile(sessionFile);
    const minTurns = opts.minTurns ?? MIN_USER_TURNS;
    const d = digest(entries);
    if (!subagent && !d.memoryOff) recordFrictions(store, sessionFile, cwd ?? opts.fallbackCwd, d.frictions);
    if (subagent || d.memoryOff || (!opts.force && d.userTurns < minTurns)) {
      const reason = subagent ? "subagente" : d.memoryOff ? "sin memoria" : "pocos turnos";
      store.saveRetro({ sessionFile, at: Date.now(), model: "-", result: { skipped: reason } });
      return { sessionFile, status: "omitida", reason };
    }
    const outcome = await runRetro(deps, { sessionFile, entries, cwd: cwd ?? opts.fallbackCwd ?? process.cwd() }, { force: !!opts.force, minTurns });
    return { sessionFile, status: "hecha", outcome };
  } catch (err) {
    return { sessionFile, status: "error", reason: err instanceof Error ? err.message : String(err) };
  } finally {
    store.releaseRetro(sessionFile, owner);
  }
}
