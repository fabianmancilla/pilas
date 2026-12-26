/**
 * Skills, igual para todos los motores: qué skills hay en una carpeta, la herramienta `skill_manage` y cómo
 * se le dan a Claude Code. Lo usan la extensión de Pi (extensions/skills.ts) y el trabajador de Claude Code
 * (workers/claude-rpc.ts); cada uno solo lo entrega.
 *
 * Claude Code los recibe como un plugin de la sesión (`--plugin-dir`), con su propio mecanismo de skills:
 * solo ve nombre y descripción, y carga el contenido con la herramienta `Skill` (`pilas:<nombre>`). Medido con
 * 50 mensajes reales contra la alternativa (la lista en el prompt, como la ve Pi): 6 cargas de más contra 31,
 * a cambio de 10 de 15 necesarias contra 14 (docs/UX-SKILLS.md).
 * - El plugin es una carpeta con ENLACES a los skills de verdad: nada se copia, así que lo que se mejora se ve
 *   igual en los dos. Vive en un lugar fijo por proyecto (`<agente>/claude-skills/<proyecto>`), no en uno
 *   temporal: Claude recibe esa ruta en la conversación y la sigue usando cuando la retomas.
 * - Nada de `~/.claude` entra aquí (lib/claude-config.ts).
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { cosine, type Embedder } from "./embedder.ts";
import { writeFileAtomic } from "./json-file.ts";
import { ASK_DESC, projectSlug, type Scope, SkillStore } from "./skills-store.ts";

/** Los que trae Pilas (Pi los recibe con `--skill`: src-tauri/src/pi.rs › builtin_skills). */
export const BUILTIN_SKILLS = fileURLToPath(new URL("../skills/", import.meta.url));
/** Así se llama el plugin: Claude Code ve cada skill como `pilas:<nombre>`. */
const PLUGIN = "pilas";
const SIMILAR = 0.86; // descripción casi igual a la de otro skill → mejorar ese

// ─────────────────────────── Qué skills hay ───────────────────────────

export type SkillRef = { name: string; dir: string; file: string };

/** Los skills que ve el modelo en una carpeta, en el orden de Pi: si dos se llaman igual, vale el primero. */
export function skillSet(store: SkillStore, project: string | null, builtin = BUILTIN_SKILLS): SkillRef[] {
  const own = store.list(project).filter((s) => s.description.trim());
  const shipped: SkillRef[] = existsSync(builtin)
    ? readdirSync(builtin, { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(builtin, e.name, "SKILL.md")))
        .map((e) => ({ name: e.name, dir: join(builtin, e.name), file: join(builtin, e.name, "SKILL.md") }))
    : [];
  const seen = new Set<string>();
  return [...own.filter((s) => s.scope === "global"), ...shipped, ...own.filter((s) => s.scope === "project")]
    .filter((s) => !seen.has(s.name) && seen.add(s.name))
    .map(({ name, dir, file }) => ({ name, dir, file }));
}

const real = (p: string) => {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
};
const same = (a: string, b: string) => normalize(real(a)).toLowerCase() === normalize(real(b)).toLowerCase();

/** El skill cuyo `SKILL.md` es ese archivo (también por el enlace que ve Claude Code). */
export function skillOfFile(store: SkillStore, project: string | null, file: string): string | undefined {
  if (!/SKILL\.md$/i.test(file) || !existsSync(file)) return undefined;
  return skillSet(store, project).find((s) => same(s.file, file))?.name;
}

/** El modelo abrió este archivo: si es un skill, cuenta como uso y devuelve su nombre. */
export function skillUsed(store: SkillStore, project: string | null, file: unknown): string | undefined {
  if (typeof file !== "string") return undefined;
  const name = skillOfFile(store, project, file);
  if (name) store.markUsed(name);
  return name;
}

/**
 * El modelo va a escribir un archivo con sus herramientas normales. Si es de un skill que guarda Pilas:
 * - el `SKILL.md` se cambia con `skill_manage`, que valida, respalda y no deja vaciarlo: devuelve por qué no;
 * - los demás archivos (scripts, referencias) se dejan escribir, con un respaldo del skill antes.
 */
export function guardSkillFile(store: SkillStore, project: string | null, path: string, tool = SKILL_TOOL): string | undefined {
  // El archivo puede no existir todavía: se ubica por su carpeta.
  let dir = resolve(path);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  const at = real(dir);
  const s = store.list(project).find((x) => x.place === "pilas" && !relative(real(x.dir), at).startsWith("..") && !isAbsolute(relative(real(x.dir), at)));
  if (!s) return undefined;
  if (/^skill\.md$/i.test(basename(path)) && same(dirname(path), s.dir)) {
    return `Los skills se cambian con ${tool} (action "patch", name "${s.name}", old y new): así se revisan y quedan con respaldo. No edites su SKILL.md directamente.`;
  }
  store.backup(s, "file");
  return undefined;
}

// ─────────────────────────── Claude Code ───────────────────────────

/** `pilas:<nombre>` → `<nombre>`; `undefined` si no es de Pilas (los de fábrica de Claude Code). */
export const pilasSkill = (skill: unknown): string | undefined => (typeof skill === "string" && skill.startsWith(`${PLUGIN}:`) ? skill.slice(PLUGIN.length + 1) : undefined);

/** Dónde vive el plugin de un proyecto. */
export function claudePluginDir(agentDir: string, project: string): string {
  return join(agentDir, "claude-skills", projectSlug(project));
}

/** Lo único que puede traer el encabezado de un skill para Claude Code. Lo demás hace cosas por su cuenta
 *  (`hooks` corre comandos y `allowed-tools` se salta preguntas) y un repositorio ajeno podría traerlo. */
const SAFE_KEYS = /^(name|description|license|compatibility|metadata|version)\s*:/;
export function safeForClaude(file: string): boolean {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(file, "utf8"))?.[1];
  return head !== undefined && head.split(/\r?\n/).every((l) => !l.trim() || /^\s*#/.test(l) || /^\s/.test(l) || SAFE_KEYS.test(l));
}

const linkTarget = (path: string): string | undefined => {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Pone al día el plugin de un proyecto y dice qué skills trae. Varias tareas lo comparten y pueden hacerlo a la
 * vez: solo agrega lo que falta y quita el enlace de lo que ya no está. Nunca borra una carpeta: solo enlaces.
 * `left`: los que no se le dan por lo que trae su encabezado.
 */
export function claudePlugin(agentDir: string, store: SkillStore, project: string): { dir: string; names: string[]; left: string[] } | undefined {
  const all = skillSet(store, project);
  const skills = all.filter((s) => safeForClaude(s.file));
  const left = all.filter((s) => !skills.includes(s)).map((s) => s.name);
  const dir = claudePluginDir(agentDir, project);
  if (!all.length && !existsSync(dir)) return undefined;
  const links = join(dir, "skills");
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  mkdirSync(links, { recursive: true });
  const manifest = join(dir, ".claude-plugin", "plugin.json");
  const wanted = JSON.stringify({ name: PLUGIN, version: "1.0.0", description: "Skills de Pilas" });
  let current = "";
  try {
    current = readFileSync(manifest, "utf8");
  } catch {
    /* no existe, u otra tarea lo está poniendo justo ahora (Windows) */
  }
  if (current !== wanted) writeFileAtomic(manifest, wanted);
  const byName = new Map(skills.map((s) => [s.name, s]));
  for (const entry of readdirSync(links)) {
    const path = join(links, entry);
    const target = linkTarget(path);
    const s = byName.get(entry);
    if (target === undefined || (s && existsSync(path) && same(path, s.dir))) continue;
    try {
      unlinkSync(path);
    } catch {
      /* otra tarea ya lo quitó */
    }
  }
  for (const s of skills) {
    const path = join(links, s.name);
    if (existsSync(path)) continue;
    try {
      symlinkSync(resolve(s.dir), path, "junction"); // en Windows, sin permisos de administrador
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; // otra tarea lo puso
    }
  }
  return all.length ? { dir, names: skills.map((s) => s.name), left } : undefined;
}

// ─────────────────────────── skill_manage ───────────────────────────

export const SKILL_TOOL = "skill_manage";
/** Cómo la ve el modelo, sea cual sea el motor. */
export const SKILL_SPEC = {
  description:
    "Create or improve your own skills (reusable procedures, loaded on demand). create: name + description + body (markdown steps, pitfalls, verification). patch: exact old→new replacement in SKILL.md and/or new description. write_file: supporting file under references/, scripts/, templates/ or assets/. delete. scope (create): what the procedure is ABOUT decides, not where it was learned: 'project' = needs this repo, its servers or its cloud; 'global' = works the same in any project of this user.",
  parameters: Type.Object({
    action: StringEnum(["create", "patch", "write_file", "delete"] as const),
    name: Type.String({ description: "lowercase-with-hyphens" }),
    description: Type.Optional(Type.String({ description: `One line, ≤${ASK_DESC} chars, decides when it gets loaded: «Úsalo cuando <concrete situation, in the user's words>. <What it does>. No para <similar cases where it does NOT apply>.»` })),
    body: Type.Optional(Type.String()),
    scope: Type.Optional(StringEnum(["global", "project"] as const)),
    old: Type.Optional(Type.String()),
    new: Type.Optional(Type.String()),
    path: Type.Optional(Type.String()),
    content: Type.Optional(Type.String()),
    force: Type.Optional(Type.Boolean({ description: "create even if a similar skill exists" })),
  }),
};
/**
 * Cuándo abrir uno, para los modelos que reciben la lista en el prompt (Pi). Sin esto GLM los abría por parecido de
 * tema: 13 de 50 mensajes con alguno de más; con esto, 5. Claude Code no la lleva: ya abre pocos de más, y con ella
 * dejaba de abrir los que sí tocaban (docs/UX-SKILLS.md §3).
 */
export const SKILL_WHEN =
  "Skills: cada uno es un procedimiento, no información sobre un tema. Abre uno solo cuando vayas a hacer justo lo que dice su «Úsalo cuando», en el momento en que lo sepas, aunque sea a media tarea. Que hable del mismo proyecto o de algo parecido no basta, y si su «No para» describe lo que toca, no lo abras. Si el mensaje no alcanza para saberlo, averigua primero.";
export const SKILL_GUIDELINE =
  "After finishing a non-trivial task you would do the same way again, or when the user corrects how something must be done, save or patch the procedure with skill_manage. Patch a skill you used if it was wrong or missing steps. Not for one-off facts (use memory_save).";

export type SkillToolResult = { text: string; details: Record<string, unknown>; isError?: boolean };

async function similarTo(description: string, store: SkillStore, project: string, embedder?: Embedder): Promise<{ name: string; score: number } | undefined> {
  const others = store.list(project);
  if (!embedder || !others.length || !(await embedder.ready(5000))) return undefined;
  const q = await embedder.embedDocument(description);
  let best: { name: string; score: number } | undefined;
  for (const s of others) {
    const score = cosine(q, await embedder.embedDocument(s.description));
    if (!best || score > best.score) best = { name: s.name, score };
  }
  return best && best.score >= SIMILAR ? best : undefined;
}

/** Corre `skill_manage`. Los errores vuelven como texto: el modelo los lee y corrige. */
export async function runSkillTool(args: any, ctx: { store: SkillStore; embedder?: Embedder; project: string; session: string | null }): Promise<SkillToolResult> {
  const { store, project } = ctx;
  const p = { ...args, name: pilasSkill(args?.name) ?? String(args?.name ?? "") };
  try {
    switch (p.action) {
      case "create": {
        if (!p.description || !p.body) throw new Error("create necesita description y body");
        if (p.scope !== "global" && p.scope !== "project") throw new Error('create necesita scope: "project" si solo sirve en este proyecto, "global" si sirve igual en cualquiera');
        const sim = p.force ? undefined : await similarTo(p.description, store, project, ctx.embedder);
        if (sim) {
          return {
            text: `No lo creé: se parece mucho al skill «${sim.name}» (${sim.score.toFixed(2)}). Léelo y mejóralo con action "patch", o repite con force=true si de verdad es distinto.`,
            details: { status: "similar", similar: sim.name },
          };
        }
        const s = store.create({ name: p.name, description: p.description, body: p.body, scope: p.scope as Scope, project, source: ctx.session });
        return { text: `Skill «${s.name}» creado en ${s.file}. Queda en la lista de skills desde la próxima sesión; en esta ya conoces su contenido.`, details: { status: "created", name: s.name, file: s.file } };
      }
      case "patch": {
        if (p.old === undefined && !p.description) throw new Error("patch necesita old/new o description");
        const r = store.patch({ name: p.name, project, old: p.old, new: p.new, description: p.description });
        return { text: `Skill «${r.skill.name}» actualizado (respaldo: ${r.backup}).`, details: { status: "patched", file: r.skill.file } };
      }
      case "write_file": {
        if (!p.path || p.content === undefined) throw new Error("write_file necesita path y content");
        const r = store.writeFile({ name: p.name, project, path: p.path, content: p.content });
        return { text: `Escrito ${r.file}.`, details: { status: "file", file: r.file } };
      }
      case "delete": {
        const backup = store.delete(p.name, project);
        return { text: `Skill «${p.name}» borrado (respaldo en ${backup}).`, details: { status: "deleted" } };
      }
      default:
        throw new Error(`acción desconocida «${p.action}»`);
    }
  } catch (err) {
    return { text: `skill_manage: ${err instanceof Error ? err.message : err}`, details: { status: "error" }, isError: true };
  }
}
