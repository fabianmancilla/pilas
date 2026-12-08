/**
 * Pilas · ciclo de auto-mejora.
 *
 *   fricción (automática, 0 tokens) → retrospectiva (modelo barato, fuera del contexto) → memoria
 *
 * 1. Fricción: errores de herramientas, turnos abortados y correcciones del usuario a mitad de
 *    un turno (steer) se guardan como entradas `pilas-friction` en la sesión (no entran al contexto).
 * 2. Retrospectiva: un modelo barato (PILAS_RETRO_MODEL, por defecto zai/glm-5-turbo) recibe la
 *    sesión resumida + fricciones + notas usadas + lecciones parecidas existentes, y devuelve JSON:
 *    episodio, lecciones nuevas o corregidas, veredicto sobre las notas usadas y candidatos a skill.
 * 3. Se aplica a la memoria: episodio (kind=episode), lecciones con deduplicación, utilidad de
 *    notas (+1 útil, -1 irrelevante; "incorrecta" se corrige o se borra).
 *
 * Disparadores: /pilas-retro (botón en la UI) para la sesión actual, y al iniciar cada sesión
 * se ponen al día las sesiones anteriores sin retrospectiva (sobrevive a cierres bruscos).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { projectRoot } from "../lib/project.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MEMORY_CHANGED, memoryRuntime } from "../lib/memory-runtime.ts";
import type { Note } from "../lib/memory-store.ts";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { SkillStore } from "../lib/skills-store.ts";

const RETRO_MODEL = process.env.PILAS_RETRO_MODEL || "zai/glm-5-turbo";
const MIN_USER_TURNS = Number(process.env.PILAS_RETRO_MIN_TURNS) || 2;
const MAX_TRANSCRIPT_CHARS = 14_000; // ≈ 4K tokens
const CATCHUP_MAX = 3;
const CATCHUP_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const WIDGET_KEY = "pilas:retro";

type UI = { setWidget: (key: string, lines: string[] | undefined) => void; notify: (m: string, t?: string) => void };
type Entry = { type: string; customType?: string; data?: any; message?: any };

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

const SYSTEM = `Eres el módulo de retrospectiva de Pilas, un asistente de código. Analizas UNA sesión terminada y extraes aprendizaje durable. Responde SOLO con JSON válido, sin texto extra, con esta forma:
{"episode": string|null, "lessons": [{"text": string, "scope": "global"|"project", "replaces": string|null, "evidence": string}], "feedback": [{"id": string, "verdict": "useful"|"irrelevant"|"wrong", "fix": string|null}], "skill_candidates": [{"action": "create"|"patch", "name": string, "why": string, "description": string, "body": string, "scope": "global"|"project"}]}

Reglas:
- episode: 2-4 frases en español: qué se pidió, qué se logró y qué quedó pendiente. null si la sesión no tuvo trabajo real.
- lessons: máximo 3. Solo conocimiento durable y no obvio que ahorre tiempo en el futuro: la causa y el arreglo de un error, una trampa del entorno, una preferencia o corrección explícita del usuario, un dato estable descubierto. Cada una autocontenida, 1-2 frases, en español, con los nombres concretos (rutas, comandos, versiones). Debe estar respaldada por algo en la sesión (pon la prueba en evidence). NO guardes progreso de la tarea, resúmenes, ni cosas que cualquier modelo ya sabe. Si no hay nada que valga la pena, devuelve [].
- scope "project" si solo aplica al repo de la sesión; "global" si aplica en general.
- Si una lección corrige o mejora una de las LECCIONES EXISTENTES, usa replaces con su id y escribe la versión completa nueva. No dupliques lecciones existentes.
- feedback: para cada nota de NOTAS USADAS, juzga si ayudó ("useful"), no aportó ("irrelevant") o era incorrecta o engañosa ("wrong"; en fix pon la versión corregida o null para borrarla). Examina, no defiendas: si una nota contribuyó a un error, márcala wrong.
- skill_candidates (normalmente []): máximo 1.
  - "create": solo si la sesión resolvió con éxito un procedimiento de VARIOS pasos que se repetirá (despliegue, depuración de un tipo de error, configuración de una herramienta) y no está cubierto por SKILLS EXISTENTES. name en minúsculas-con-guiones. description: UNA línea ≤200 caracteres, "Úsalo cuando … . Hace …". body: markdown en español, ≤1500 caracteres: cuándo usarlo, pasos numerados con comandos y rutas reales de la sesión, trampas encontradas y cómo verificar. Solo lo que la sesión respalda.
  - "patch": si se usó un skill de SKILLS USADOS y estaba mal o le faltaban pasos (hubo fricción). name = el skill; body = la versión completa corregida; description = la actual o una mejor.
  - No propongas skills para datos sueltos (eso es una lección) ni para trabajo de una sola vez.`;

function clip(s: unknown, n: number): string {
  const t = typeof s === "string" ? s : s == null ? "" : JSON.stringify(s);
  const one = t.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b?.type === "text").map((b) => b.text).join(" ");
}

/** Resume entradas de sesión en un transcript compacto para la retrospectiva. */
function digest(entries: Entry[]) {
  const lines: string[] = [];
  const frictions: any[] = [];
  const usedIds = new Set<string>();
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
  return { transcript, frictions, usedIds: [...usedIds], usedSkills: [...usedSkills], userTurns };
}

/**
 * Lee una sesión guardada. `subagent` = la creó pi-subagents (encabezado con `parentSession`
 * o nombre `Tipo#xxxxxxxx`): no es una conversación del usuario y la retrospectiva la ignora.
 */
function readSessionFile(path: string): { entries: Entry[]; cwd?: string; subagent: boolean } {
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

export default function (pi: ExtensionAPI) {
  const { store, embedder } = memoryRuntime();
  const skills = new SkillStore(join(getAgentDir(), "skills"));
  let ui: UI | undefined;
  let running: string | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  // Solo retrospectivas reales (las sesiones omitidas por pocos turnos no traen resultado).
  const prev = store.lastRetro()?.result as RetroOutcome | { skipped: string } | null | undefined;
  let last: RetroOutcome | undefined = prev && "lessons" in prev ? prev : undefined;

  const publish = () => {
    try {
      ui?.setWidget(WIDGET_KEY, [JSON.stringify({ v: 1, running, last: last ?? null, model: RETRO_MODEL })]);
    } catch {
      /* UI no lista */
    }
  };

  // ---------- 1. fricción (sin tokens) ----------
  const friction = (kind: string, detail: string) => pi.appendEntry("pilas-friction", { kind, detail: clip(detail, 400), at: Date.now() });

  pi.on("tool_execution_end", async (event: any) => {
    if (event.isError) friction("error_herramienta", `${event.toolName} ${clip(event.args, 150)} → ${clip(textOf(event.result?.content), 250)}`);
  });
  pi.on("input", async (event: any) => {
    if (event.streamingBehavior === "steer") friction("correccion_usuario", event.text);
  });
  pi.on("agent_settled", async (event: any) => {
    if (event.aborted) friction("turno_abortado", "el usuario detuvo el turno");
  });

  // ---------- 2. retrospectiva ----------
  async function runRetro(
    ctx: any,
    src: { sessionFile: string; entries: Entry[]; cwd: string },
    opts: { force: boolean },
  ): Promise<RetroOutcome | undefined> {
    const { transcript, frictions, usedIds, usedSkills, userTurns } = digest(src.entries);
    if (!opts.force && userTurns < MIN_USER_TURNS) return undefined;
    const outcome: RetroOutcome = { sessionFile: src.sessionFile, at: Date.now(), model: RETRO_MODEL, lessons: [], feedback: [], skills: [], frictions: frictions.length, userTurns };

    if (!transcript.trim()) {
      outcome.error = "sesión vacía";
      store.saveRetro({ sessionFile: src.sessionFile, at: outcome.at, model: RETRO_MODEL, result: outcome });
      return outcome;
    }

    const project = projectRoot(src.cwd);
    const used: Note[] = usedIds.map((id) => store.get(id)).filter(Boolean) as Note[];
    const queryText = transcript.split("\n").filter((l) => l.startsWith("USUARIO") || l.startsWith("!!")).join(" ").slice(0, 1500);
    const related = await store.search(queryText || transcript.slice(0, 1500), { project, kinds: ["lesson", "fact"], limit: 8, waitMs: 10_000 });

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
      `SESIÓN:\n${transcript}`,
    ].join("\n\n");

    const [provider, ...rest] = RETRO_MODEL.split("/");
    const model = ctx.modelRegistry.find(provider, rest.join("/")) ?? ctx.model;
    if (!model) throw new Error("no hay modelo disponible para la retrospectiva");
    outcome.model = `${model.provider}/${model.id}`;

    const reply = await ctx.modelRegistry.complete(model, {
      systemPrompt: SYSTEM,
      messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
    });
    if (reply.stopReason === "error") throw new Error(reply.errorMessage ?? "error del modelo");
    const json = parseJson(textOf(reply.content));
    const source = src.sessionFile;

    if (json.episode?.trim()) {
      // Un episodio por sesión: si la sesión se revisa otra vez, se actualiza el mismo.
      const prev = store.findBySource(source, "episode");
      const r = await store.save({ text: json.episode.trim(), kind: "episode", scope: "project", project, source, force: true, replaces: prev?.id });
      outcome.episode = { id: r.note.id, text: r.note.text };
    }
    for (const l of (json.lessons ?? []).slice(0, 3)) {
      if (!l?.text?.trim()) continue;
      try {
        const replaces = l.replaces && store.get(l.replaces) ? l.replaces : undefined;
        const r = await store.save({ text: l.text.trim(), kind: "lesson", scope: l.scope === "project" ? "project" : "global", project, source, replaces });
        if (r.status === "similar") store.rate(r.note.id, +1); // reforzada: ya la sabíamos
        outcome.lessons.push({ status: r.status === "similar" ? `reforzada [${r.note.id}]` : r.status, id: r.note.id, text: l.text.trim() });
      } catch (err) {
        outcome.lessons.push({ status: `error: ${err instanceof Error ? err.message : err}`, text: l.text });
      }
    }
    for (const f of json.feedback ?? []) {
      if (!usedIds.includes(f.id)) continue; // solo se juzgan notas que de verdad se usaron
      let result: string;
      if (f.verdict === "useful") result = store.rate(f.id, +1);
      else if (f.verdict === "irrelevant") result = store.rate(f.id, -1);
      else if (f.fix?.trim()) {
        const old = store.get(f.id);
        const r = await store.save({ text: f.fix.trim(), kind: old?.kind ?? "lesson", scope: old?.scope ?? "global", project, source, replaces: f.id });
        result = `corregida (${r.status})`;
      } else result = store.forget(f.id) ? "borrada" : "missing";
      outcome.feedback.push({ id: f.id, verdict: f.verdict, result });
    }
    outcome.skills = (json.skill_candidates ?? [])
      .filter((c) => c?.name && c?.why)
      .slice(0, 1)
      .map((c) => ({ ...c, action: c.action === "patch" && allSkills.some((s) => s.name === c.name) ? "patch" : "create", scope: c.scope === "project" ? "project" : "global" }));
    store.saveRetro({ sessionFile: src.sessionFile, at: outcome.at, model: outcome.model, result: outcome });
    pi.events.emit(MEMORY_CHANGED, {});
    return outcome;
  }

  /** Encola una retrospectiva (una a la vez) y publica su progreso. */
  function enqueue(ctx: any, src: { sessionFile: string; entries: Entry[]; cwd: string }, opts: { force: boolean; notify: boolean }) {
    queue = queue.then(async () => {
      running = src.sessionFile;
      publish();
      try {
        await embedder.ready(15_000);
        const r = await runRetro(ctx, src, opts);
        if (r) {
          last = r;
          if (opts.notify || r.lessons.length || r.feedback.length) {
            ui?.notify(
              `Retrospectiva: ${r.lessons.length} lecciones, ${r.feedback.length} notas evaluadas${r.episode ? ", episodio guardado" : ""}.`,
              "info",
            );
          }
        } else if (opts.notify) {
          ui?.notify(`Retrospectiva: la sesión tiene menos de ${MIN_USER_TURNS} turnos; nada que aprender.`, "info");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        last = { sessionFile: src.sessionFile, at: Date.now(), model: RETRO_MODEL, lessons: [], feedback: [], skills: [], frictions: 0, userTurns: 0, error: msg };
        ui?.notify(`Retrospectiva falló: ${msg}`, "error");
      } finally {
        running = null;
        publish();
      }
    });
    return queue;
  }

  pi.on("session_start", async (_event, ctx: any) => {
    ui = ctx.ui as UI;
    publish();
    // PILAS_RETRO_CATCHUP=0: quien lanzó el proceso se encarga (el pool de Pilas, o pruebas que no deben tocar la memoria).
    if (process.env.PILAS_RETRO_CATCHUP === "0") return;
    // Ponerse al día: sesiones anteriores de esta carpeta sin retrospectiva.
    const dir = ctx.sessionManager.getSessionDir?.();
    const current = ctx.sessionManager.getSessionFile?.();
    if (!dir || !existsSync(dir)) return;
    const now = Date.now();
    const candidates = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => join(dir, f))
      .filter((f) => f !== current)
      .map((f) => ({ f, mtime: statSync(f).mtimeMs }))
      // Sin retrospectiva, o que siguió usándose después de la última (más de 1 min de diferencia).
      .filter(({ f, mtime }) => now - mtime < CATCHUP_MAX_AGE_MS && mtime - (store.retroAt(f) ?? 0) > 60_000)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, CATCHUP_MAX);
    for (const { f } of candidates) {
      const { entries, cwd, subagent } = readSessionFile(f);
      if (subagent || digest(entries).userTurns < MIN_USER_TURNS) {
        store.saveRetro({ sessionFile: f, at: now, model: "-", result: { skipped: subagent ? "subagente" : "pocos turnos" } });
        continue;
      }
      void enqueue(ctx, { sessionFile: f, entries, cwd: cwd ?? ctx.cwd }, { force: false, notify: false });
    }
  });

  pi.registerCommand("pilas-retro", {
    description: "Pilas: retrospectiva de la sesión actual (aprende lecciones y guarda el episodio)",
    handler: async (_args, ctx: any) => {
      ui = ctx.ui as UI;
      const sessionFile = ctx.sessionManager.getSessionFile?.() ?? `memoria:${ctx.sessionManager.getSessionId?.() ?? Date.now()}`;
      const entries = ctx.sessionManager.getBranch() as Entry[];
      void enqueue(ctx, { sessionFile, entries, cwd: ctx.cwd }, { force: true, notify: true });
    },
  });
}
