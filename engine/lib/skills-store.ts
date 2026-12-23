/**
 * Skills de Pilas: lectura, validación y escritura segura de `SKILL.md` (Agent Skills spec).
 * Pi los descubre solo en ~/.pilas/agent/skills (global) y <proyecto>/.pi/skills (proyecto) y pone en el
 * prompt únicamente nombre + descripción; el contenido se lee cuando la tarea lo pide.
 *
 * Garantías (las prueba engine/scripts/skills-test.ts):
 * - el frontmatter lo genera Pilas (siempre válido); nombre y descripción con límites estrictos;
 * - nada fuera de la carpeta del skill (sin `..`, solo references/ scripts/ templates/ assets/);
 * - sin secretos (claves, tokens, llaves privadas);
 * - antes de cambiar o borrar, copia a `.trash/` (se puede deshacer a mano).
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative, isAbsolute } from "node:path";
import { readJsonFile, updateJsonFile } from "./json-file.ts";

export type Scope = "global" | "project";
export type SkillInfo = {
  name: string;
  description: string;
  scope: Scope;
  dir: string;
  file: string;
  author: string;
  updated: number;
  bytes: number;
  uses: number;
  lastUsed?: number;
};

export const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_DESC = 220; // la spec permite 1024; cada skill paga su descripción en TODOS los prompts
export const MAX_BODY = 16_000;
const SUBDIRS = ["references", "scripts", "templates", "assets"];

const SECRET_RES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|rk)-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./, // JWT
  /\b(api[_-]?key|secret|token|password|contraseña)\s*[:=]\s*["']?[A-Za-z0-9_\-+/]{16,}/i,
];

export function findSecret(text: string): string | undefined {
  for (const re of SECRET_RES) {
    const m = re.exec(text);
    if (m) return m[0].slice(0, 12) + "…";
  }
  return undefined;
}

/** Frontmatter mínimo (solo lo que escribe Pilas o un humano con YAML simple). */
export function parseSkill(text: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  let parent = "";
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(\s*)([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, indent, k, raw] = kv;
    const v = raw.replace(/^["']|["']$/g, "");
    if (!indent) {
      parent = v ? "" : k;
      if (v) meta[k] = v;
    } else if (parent) meta[`${parent}.${k}`] = v;
  }
  return { meta, body: m[2] };
}

const yamlStr = (s: string) => JSON.stringify(s); // JSON es YAML válido para cadenas

export function renderSkill(name: string, description: string, body: string, meta: Record<string, string>): string {
  const extra = Object.entries(meta).map(([k, v]) => `  ${k}: ${yamlStr(v)}`).join("\n");
  return `---\nname: ${name}\ndescription: ${yamlStr(description)}\nmetadata:\n${extra}\n---\n\n${body.trim()}\n`;
}

export function validate(name: string, description: string, body?: string): string | undefined {
  if (!NAME_RE.test(name) || name.length > 64) return `nombre inválido «${name}»: minúsculas, números y guiones (máx. 64), p. ej. "deploy-tauri"`;
  const d = description.trim();
  if (d.length < 20) return "la descripción es muy corta: di qué hace y cuándo usarlo";
  if (d.length > MAX_DESC) return `la descripción pasa de ${MAX_DESC} caracteres (${d.length}); cada skill la paga en todos los prompts`;
  if (/\n/.test(d)) return "la descripción debe ser una sola línea";
  if (body !== undefined) {
    if (body.trim().length < 80) return "el contenido es muy corto para ser un skill (usa memory_save para un dato suelto)";
    if (body.length > MAX_BODY) return `el contenido pasa de ${MAX_BODY} caracteres; mueve el detalle a references/`;
  }
  const secret = findSecret(`${description}\n${body ?? ""}`);
  if (secret) return `parece contener un secreto (${secret}); nunca guardes credenciales en un skill`;
  return undefined;
}

/** Copia una carpeta archivo por archivo. No con `cpSync`: en Windows cierra el proceso, sin error que atrapar,
 *  si la ruta lleva acentos («C:\Users\José»), y con él la tarea que mejoraba el skill. */
function copyDir(from: string, to: string) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from)) {
    const src = join(from, entry);
    if (statSync(src).isDirectory()) copyDir(src, join(to, entry));
    else copyFileSync(src, join(to, entry));
  }
}

type Usage = Record<string, { uses: number; lastUsed: number }>;

export class SkillStore {
  readonly globalDir: string;
  readonly projectDirFor: (project: string) => string;

  constructor(globalDir: string, projectDirFor: (project: string) => string = (p) => join(p, ".pi", "skills")) {
    this.globalDir = globalDir;
    this.projectDirFor = projectDirFor;
  }

  private usageFile = () => join(this.globalDir, ".usage.json");
  /** Lo escriben varios procesos a la vez (una tarea por proceso): ver lib/json-file.ts. */
  private readUsage(): Usage {
    try {
      return readJsonFile<Usage>(this.usageFile(), {});
    } catch {
      return {};
    }
  }

  dirFor(scope: Scope, project: string | null): string {
    if (scope === "project") {
      if (!project) throw new Error("scope project requiere un proyecto (carpeta con .git)");
      return this.projectDirFor(project);
    }
    return this.globalDir;
  }

  list(project: string | null): SkillInfo[] {
    const usage = this.readUsage();
    const out: SkillInfo[] = [];
    const roots: Array<[Scope, string]> = [["global", this.globalDir]];
    if (project) roots.push(["project", this.projectDirFor(project)]);
    for (const [scope, root] of roots) {
      if (!existsSync(root)) continue;
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const file = join(root, entry.name, "SKILL.md");
        if (!existsSync(file)) continue;
        const text = readFileSync(file, "utf8");
        const { meta } = parseSkill(text);
        const name = meta.name || entry.name;
        const u = usage[name];
        out.push({
          name,
          description: meta.description ?? "",
          scope,
          dir: join(root, entry.name),
          file,
          author: meta["metadata.author"] ?? "usuario",
          updated: statSync(file).mtimeMs,
          bytes: text.length,
          uses: u?.uses ?? 0,
          lastUsed: u?.lastUsed,
        });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  find(name: string, project: string | null): SkillInfo | undefined {
    const all = this.list(project);
    return all.find((s) => s.name === name && s.scope === "project") ?? all.find((s) => s.name === name);
  }

  private backup(s: SkillInfo, why: string) {
    const trash = join(dirname(s.dir), ".trash", `${s.name}-${new Date().toISOString().replace(/[:.]/g, "-")}-${why}`);
    mkdirSync(dirname(trash), { recursive: true });
    copyDir(s.dir, trash);
    return trash;
  }

  create(input: { name: string; description: string; body: string; scope: Scope; project: string | null; source?: string | null }): SkillInfo {
    const err = validate(input.name, input.description, input.body);
    if (err) throw new Error(err);
    if (this.find(input.name, input.project)) throw new Error(`ya existe el skill «${input.name}»; usa action "patch" para mejorarlo`);
    const dir = join(this.dirFor(input.scope, input.project), input.name);
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString().slice(0, 10);
    const meta: Record<string, string> = { author: "pilas", created: now, updated: now };
    if (input.source) meta.source = input.source;
    writeFileSync(join(dir, "SKILL.md"), renderSkill(input.name, input.description.trim(), input.body, meta), "utf8");
    return this.find(input.name, input.project)!;
  }

  /** Reemplazo exacto y único dentro de SKILL.md, o nueva descripción. */
  patch(input: { name: string; project: string | null; old?: string; new?: string; description?: string }): { skill: SkillInfo; backup: string } {
    const s = this.find(input.name, input.project);
    if (!s) throw new Error(`no existe el skill «${input.name}»`);
    const text = readFileSync(s.file, "utf8");
    const { meta, body } = parseSkill(text);
    let nextBody = body;
    if (input.old !== undefined) {
      if (!input.old) throw new Error("old vacío");
      const count = body.split(input.old).length - 1;
      if (count === 0) throw new Error("no encontré ese texto en SKILL.md (léelo antes de parchar)");
      if (count > 1) throw new Error(`ese texto aparece ${count} veces; incluye más contexto para que sea único`);
      nextBody = body.replace(input.old, input.new ?? "");
    }
    const description = (input.description ?? meta.description ?? "").trim();
    const err = validate(s.name, description, nextBody);
    if (err) throw new Error(err);
    const backup = this.backup(s, "patch");
    const keep: Record<string, string> = {};
    for (const [k, v] of Object.entries(meta)) if (k.startsWith("metadata.")) keep[k.slice(9)] = v;
    keep.updated = new Date().toISOString().slice(0, 10);
    keep.author ??= "usuario";
    writeFileSync(s.file, renderSkill(s.name, description, nextBody, keep), "utf8");
    return { skill: this.find(s.name, input.project)!, backup };
  }

  /** Archivo de apoyo (references/, scripts/, templates/, assets/). */
  writeFile(input: { name: string; project: string | null; path: string; content: string }): { file: string; isScript: boolean } {
    const s = this.find(input.name, input.project);
    if (!s) throw new Error(`no existe el skill «${input.name}»`);
    const rel = normalize(input.path).replace(/\\/g, "/");
    if (isAbsolute(input.path) || rel.startsWith("..") || !SUBDIRS.some((d) => rel.startsWith(`${d}/`))) {
      throw new Error(`ruta no permitida «${input.path}»: debe ser relativa y empezar con ${SUBDIRS.join("/, ")}/`);
    }
    if (input.content.length > 200_000) throw new Error("archivo demasiado grande (máx. 200 KB)");
    const secret = findSecret(input.content);
    if (secret) throw new Error(`parece contener un secreto (${secret})`);
    const file = join(s.dir, rel);
    if (relative(s.dir, file).startsWith("..")) throw new Error("ruta fuera del skill");
    if (existsSync(file)) this.backup(s, "file");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, input.content, "utf8");
    return { file, isScript: rel.startsWith("scripts/") };
  }

  delete(name: string, project: string | null): string {
    const s = this.find(name, project);
    if (!s) throw new Error(`no existe el skill «${name}»`);
    const backup = this.backup(s, "deleted");
    rmSync(s.dir, { recursive: true, force: true });
    return backup;
  }

  markUsed(name: string) {
    // De a uno entre procesos y atómico (F2.10): antes dos tareas a la vez podían perder usos, y un
    // lector que veía el archivo a medias lo tomaba por vacío y al escribir borraba todo lo demás.
    try {
      updateJsonFile<Usage>(this.usageFile(), {}, (usage) => {
        const u = (usage[name] ??= { uses: 0, lastUsed: 0 });
        u.uses++;
        u.lastUsed = Date.now();
      });
    } catch (err) {
      // Solo es un contador: nunca debe hacer fallar la herramienta que leyó el skill.
      console.error(`[pilas] no pude anotar el uso del skill ${name}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Si `file` es el SKILL.md de un skill conocido, devuelve su nombre. */
  skillOfFile(file: string, project: string | null): string | undefined {
    const n = normalize(file).toLowerCase();
    return this.list(project).find((s) => normalize(s.file).toLowerCase() === n)?.name;
  }
}
