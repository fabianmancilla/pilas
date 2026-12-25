/**
 * Skills de Pilas: lectura, validación y escritura segura de `SKILL.md` (Agent Skills spec). En el prompt solo
 * van nombre + descripción; el contenido se lee cuando la tarea lo pide.
 *
 * Dónde viven:
 * - generales: `<agente>/skills/<nombre>`;
 * - de un proyecto: `<agente>/project-skills/<proyecto>/<nombre>`, FUERA de su repositorio (podrían acabar
 *   publicados con él: suelen traer servidores y rutas). Los que ya trae un repositorio en `.pi/skills` se leen
 *   igual (`place: "repo"`); si dos se llaman igual, manda el general y luego el de Pilas.
 *
 * Garantías (las prueba engine/scripts/skills-test.ts):
 * - nombre y descripción con límites estrictos; al mejorar, del encabezado solo cambian la descripción y la fecha;
 * - una mejora son cambios puntuales (este texto por este otro), nunca el skill escrito de nuevo;
 * - nada fuera de la carpeta del skill (sin `..`, solo references/ scripts/ templates/ assets/);
 * - sin secretos (claves, tokens, llaves privadas);
 * - antes de cambiar, borrar o recuperar, copia a `.trash/`: `restore` la regresa.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonFile, updateJsonFile, writeFileAtomic } from "./json-file.ts";

export type Scope = "global" | "project";
export type SkillInfo = {
  name: string;
  description: string;
  scope: Scope;
  /** `repo`: viene en la carpeta del proyecto (`.pi/skills`), no lo guarda Pilas. */
  place: "pilas" | "repo";
  dir: string;
  file: string;
  author: string;
  created?: string;
  updated: number;
  bytes: number;
  uses: number;
  lastUsed?: number;
};
/** Un cambio puntual en el texto de un skill. */
export type Edit = { old: string; new: string };
export type Backup = { name: string; at: number; why: string; dir: string };

export const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** La spec permite 1024, pero cada skill paga su descripción en TODOS los prompts. Da para decir cuándo sí, qué hace
 *  y cuándo no, que es de lo que depende que se abra solo cuando toca (docs/UX-SKILLS.md §3). */
export const MAX_DESC = 300;
/** Lo que se le pide al modelo: si se pasa un poco, aún cabe. */
export const ASK_DESC = 240;
export const MAX_BODY = 16_000;
export const SUBDIRS = ["references", "scripts", "templates", "assets"];

const SECRET_RES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|rk)-[A-Za-z0-9_-]{20,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./, // JWT
  /\b(api[_-]?key|secret|token|password|contraseña)\s*[:=]\s*["']?[A-Za-z0-9_\-+/]{16,}/i,
];

/** `gcloud … --secret=<nombre>` dice dónde está la llave, no cuál es: es lo que se pide escribir en un skill. */
export const secretNames = (text: string) => text.replace(/(\bgcloud\b[^\n]*?--secret)[= ][\w-]+/g, "$1");

export function findSecret(text: string): string | undefined {
  text = secretNames(text);
  for (const re of SECRET_RES) {
    const m = re.exec(text);
    if (m) return m[0].slice(0, 12) + "…";
  }
  return undefined;
}

/** Un valor de una línea del encabezado: JSON (lo que escribe Pilas) o texto con o sin comillas. */
function yamlValue(raw: string): string {
  const v = raw.trim();
  if (v.startsWith('"')) {
    try {
      return String(JSON.parse(v));
    } catch {
      /* no es JSON: se quitan las comillas */
    }
  }
  return v.replace(/^["']|["']$/g, "");
}

const HEAD = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/** Encabezado mínimo: `clave: valor`, un nivel de anidado (`metadata.author`) y los textos de varias líneas
 *  (`description: >`) que usan muchos skills de otros. */
export function parseSkill(text: string): { meta: Record<string, string>; body: string } {
  const m = HEAD.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  let parent = "";
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(\s*)([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const [, indent, k, raw] = kv;
    if (!indent && /^[>|][+-]?\s*$/.test(raw)) {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1].trim())) block.push(lines[++i].trim());
      meta[k] = block.join(" ").replace(/\s+/g, " ").trim();
      parent = "";
      continue;
    }
    const v = yamlValue(raw);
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

/** Cambia la descripción y datos de `metadata` sin tocar lo demás del encabezado (licencia, compatibilidad…). */
function withHead(text: string, set: { description?: string; meta?: Record<string, string> }, body: string): string {
  const lines = (HEAD.exec(text)?.[1] ?? "").split(/\r?\n/).filter((l, i, all) => l || i < all.length - 1);
  const until = (from: number) => {
    let end = from + 1;
    while (end < lines.length && (/^\s+\S/.test(lines[end]) || !lines[end].trim())) end++;
    return end;
  };
  if (set.description !== undefined) {
    const at = lines.findIndex((l) => /^description:/.test(l));
    if (at >= 0) lines.splice(at, until(at) - at, `description: ${yamlStr(set.description)}`);
    else lines.push(`description: ${yamlStr(set.description)}`);
  }
  for (const [k, v] of Object.entries(set.meta ?? {})) {
    let at = lines.findIndex((l) => /^metadata:\s*$/.test(l));
    if (at < 0) at = lines.push("metadata:") - 1;
    const end = until(at);
    const own = lines.findIndex((l, i) => i > at && i < end && new RegExp(`^\\s+${k}:`).test(l));
    if (own >= 0) lines[own] = `  ${k}: ${yamlStr(v)}`;
    else lines.splice(end, 0, `  ${k}: ${yamlStr(v)}`);
  }
  return `---\n${lines.join("\n")}\n---\n\n${body.trim()}\n`;
}

/** Aplica los cambios, uno tras otro. Cada texto debe estar una sola vez: si no, no se cambia nada. */
export function applyEdits(body: string, edits: Edit[]): string {
  let out = body;
  for (const [i, e] of edits.entries()) {
    const which = edits.length > 1 ? ` (cambio ${i + 1})` : "";
    if (!e.old) throw new Error(`old vacío${which}`);
    const count = out.split(e.old).length - 1;
    if (count === 0) throw new Error(`no encontré ese texto en SKILL.md${which} (léelo antes de cambiarlo)`);
    if (count > 1) throw new Error(`ese texto aparece ${count} veces${which}; incluye más contexto para que sea único`);
    out = out.replace(e.old, () => e.new);
  }
  return out;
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

/**
 * ¿La descripción dice cuándo sí y cuándo no? Devuelve qué le falta, en palabras para el modelo; `null` si está
 * completa. Es la forma que se sugiere, no un requisito: medida con 50 mensajes, sola no hizo que se abrieran mejor
 * (docs/UX-SKILLS.md §3). Se exige en lo que escribe Pilas: los skills que trae y la descripción que propone para uno
 * que ya se abrió sin venir al caso (skill-care.ts).
 */
export function triggerError(description: string): string | null {
  const d = description.trim();
  if (!/^(úsalo|usalo|úsala|use (it |this )?(when|for|if))\b/i.test(d)) return "la descripción debe empezar con «Úsalo cuando <situación concreta>»: el modelo decide si lo abre leyendo solo eso";
  if (!/\b(no para|no (lo uses|usarlo|usar)|not for|don't use|do not use)\b/i.test(d)) return "la descripción debe terminar con «No para <lo parecido en que NO va>»: sin eso se abre cuando no toca";
  return null;
}

const SHIPPED = fileURLToPath(new URL("../skills/", import.meta.url));
/** Uno de un proyecto con el nombre de uno que trae Pilas quedaría escondido: el modelo ve el de Pilas. (Uno general sí
 *  lo sustituye.) Devuelve por qué no, o `null`. */
export function hiddenBy(name: string, scope: Scope): string | null {
  return scope === "project" && NAME_RE.test(name) && existsSync(join(SHIPPED, name, "SKILL.md")) ? `Pilas ya trae un skill «${name}» y taparía al del proyecto: usa otro nombre` : null;
}

/** La ruta de un archivo de apoyo dentro del skill, con `/`; error si se sale de sus carpetas. */
export function supportPath(path: string): string {
  const rel = normalize(path).replace(/\\/g, "/");
  if (isAbsolute(path) || /^[a-z]:/i.test(path) || rel.split("/").includes("..") || !SUBDIRS.some((d) => rel.startsWith(`${d}/`) && rel.length > d.length + 1)) {
    throw new Error(`ruta no permitida «${path}»: debe ser relativa y empezar con ${SUBDIRS.join("/, ")}/`);
  }
  return rel;
}

/** Carpeta de un proyecto dentro de Pilas: su nombre, legible, y una marca de su ruta. La misma ruta da siempre la
 *  misma, aunque llegue con otras mayúsculas (Windows y macOS no las distinguen) o el acento en dos piezas. */
export function projectSlug(project: string): string {
  const full = resolve(project).normalize("NFC");
  const path = process.platform === "linux" ? full : full.toLowerCase();
  const slug = basename(path).replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 40) || "raiz";
  return `${slug}-${createHash("sha256").update(path).digest("hex").slice(0, 8)}`;
}

/** Respaldos que se guardan de cada skill y por cuánto tiempo (los más nuevos se quedan siempre). */
const KEEP_BACKUPS = 5;
const KEEP_BACKUP_MS = 90 * 86_400_000;
const BACKUP_RE = /^(.+?)-(?:(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z|(\d{13}))-([a-z]+)(?:-\d+)?$/;

export class SkillStore {
  /** Los generales. */
  readonly globalDir: string;

  constructor(globalDir: string) {
    this.globalDir = globalDir;
  }

  /** Los de un proyecto, guardados por Pilas (fuera de su repositorio). */
  projectHome = (project: string) => join(dirname(this.globalDir), "project-skills", projectSlug(project));
  /** Los que trae el repositorio. */
  repoDir = (project: string) => join(project, ".pi", "skills");

  private usageFile = () => join(this.globalDir, ".usage.json");
  /** Lo escriben varios procesos a la vez (una tarea por proceso): ver lib/json-file.ts. */
  private readUsage(): Usage {
    try {
      return readJsonFile<Usage>(this.usageFile(), {});
    } catch {
      return {};
    }
  }

  /** Dónde se guarda uno nuevo. */
  dirFor(scope: Scope, project: string | null): string {
    if (scope === "global") return this.globalDir;
    if (!project) throw new Error("scope project requiere un proyecto (carpeta con .git)");
    return this.projectHome(project);
  }

  private roots(project: string | null): Array<{ scope: Scope; place: SkillInfo["place"]; root: string }> {
    return [
      { scope: "global", place: "pilas", root: this.globalDir },
      ...(project
        ? ([
            { scope: "project", place: "pilas", root: this.projectHome(project) },
            { scope: "project", place: "repo", root: this.repoDir(project) },
          ] as const)
        : []),
    ];
  }

  list(project: string | null): SkillInfo[] {
    const usage = this.readUsage();
    const out: SkillInfo[] = [];
    for (const { scope, place, root } of this.roots(project)) {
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
          place,
          dir: join(root, entry.name),
          file,
          author: meta["metadata.author"] ?? "usuario",
          created: meta["metadata.created"],
          updated: statSync(file).mtimeMs,
          bytes: text.length,
          uses: u?.uses ?? 0,
          lastUsed: u?.lastUsed,
        });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** El mismo que ve el modelo si dos se llaman igual (skills-turn.ts › skillSet): el general, luego el que guarda
   *  Pilas de ese proyecto y al final el del repositorio. */
  find(name: string, project: string | null): SkillInfo | undefined {
    return this.list(project).find((s) => s.name === name);
  }

  private need(name: string, project: string | null): SkillInfo {
    const s = this.find(name, project);
    if (!s) throw new Error(`no existe el skill «${name}»`);
    return s;
  }

  backup(s: Pick<SkillInfo, "name" | "dir">, why: string): string {
    const base = join(dirname(s.dir), ".trash", `${s.name}-${new Date().toISOString().replace(/[:.]/g, "-")}-${why}`);
    let trash = base;
    for (let i = 2; existsSync(trash); i++) trash = `${base}-${i}`;
    copyDir(s.dir, trash);
    this.prune(dirname(s.dir), s.name);
    return trash;
  }

  /** Lo respaldado en una carpeta de skills, lo más nuevo primero. */
  private backupsIn(root: string): Backup[] {
    const trash = join(root, ".trash");
    if (!existsSync(trash)) return [];
    return readdirSync(trash)
      .map((entry) => {
        const m = BACKUP_RE.exec(entry);
        if (!m) return undefined;
        const at = m[7] ? Number(m[7]) : Date.parse(`${m[2]}T${m[3]}:${m[4]}:${m[5]}.${m[6]}Z`);
        return { name: m[1], at, why: m[8], dir: join(trash, entry) };
      })
      .filter((b): b is Backup => !!b)
      .sort((a, b) => b.at - a.at || b.dir.localeCompare(a.dir));
  }

  /** Quita los respaldos viejos de un skill; los últimos se quedan, tengan la edad que tengan. */
  private prune(root: string, name: string) {
    for (const b of this.backupsIn(root).filter((x) => x.name === name).slice(KEEP_BACKUPS)) {
      if (Date.now() - b.at > KEEP_BACKUP_MS) rmSync(b.dir, { recursive: true, force: true });
    }
  }

  /** Los que ya no están pero se pueden recuperar (el último respaldo de cada uno). */
  gone(project: string | null): Array<Backup & { scope: Scope }> {
    const out: Array<Backup & { scope: Scope }> = [];
    for (const { scope, root } of this.roots(project)) {
      const seen = new Set<string>();
      for (const b of this.backupsIn(root)) {
        if (seen.has(b.name)) continue;
        seen.add(b.name);
        if (!existsSync(join(root, b.name, "SKILL.md")) && existsSync(join(b.dir, "SKILL.md"))) out.push({ ...b, scope });
      }
    }
    return out;
  }

  /** Regresa un respaldo a su lugar; lo que hubiera ahí se respalda antes. */
  restore(backup: string, project: string | null): SkillInfo {
    const root = dirname(dirname(resolve(backup)));
    const b = this.roots(project).some((r) => resolve(r.root) === root) ? this.backupsIn(root).find((x) => resolve(x.dir) === resolve(backup)) : undefined;
    if (!b) throw new Error("ese respaldo ya no está");
    const dir = join(root, b.name);
    if (existsSync(dir)) {
      this.backup({ name: b.name, dir }, "restore");
      rmSync(dir, { recursive: true, force: true });
    }
    copyDir(b.dir, dir);
    return this.need(b.name, project);
  }

  /** Anota de qué proyecto es una carpeta: el nombre solo lleva una marca de su ruta. */
  private ensureHome(scope: Scope, project: string | null): string {
    const root = this.dirFor(scope, project);
    mkdirSync(root, { recursive: true });
    if (scope === "project" && !existsSync(join(root, "project.json"))) writeFileAtomic(join(root, "project.json"), JSON.stringify({ path: resolve(project!) }));
    return root;
  }

  create(input: { name: string; description: string; body: string; scope: Scope; project: string | null; source?: string | null }): SkillInfo {
    const err = validate(input.name, input.description, input.body) ?? hiddenBy(input.name, input.scope);
    if (err) throw new Error(err);
    if (this.find(input.name, input.project)) throw new Error(`ya existe el skill «${input.name}»; usa action "patch" para mejorarlo`);
    const dir = join(this.ensureHome(input.scope, input.project), input.name);
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString().slice(0, 10);
    const meta: Record<string, string> = { author: "pilas", created: now, updated: now };
    if (input.source) meta.source = input.source;
    writeFileSync(join(dir, "SKILL.md"), renderSkill(input.name, input.description.trim(), input.body, meta), "utf8");
    return this.find(input.name, input.project)!;
  }

  /** Cómo quedaría el texto con esos cambios (sin escribir). Error si no se pueden aplicar. */
  preview(input: { name: string; project: string | null; edits?: Edit[]; description?: string }): { skill: SkillInfo; before: string; after: string; description: string } {
    const skill = this.need(input.name, input.project);
    const { meta, body } = parseSkill(readFileSync(skill.file, "utf8"));
    const after = applyEdits(body, input.edits ?? []);
    const description = (input.description ?? meta.description ?? "").trim();
    const err = validate(skill.name, description, after);
    if (err) throw new Error(err);
    if (after === body && description === (meta.description ?? "").trim()) throw new Error("con eso el skill queda igual");
    return { skill, before: body, after, description };
  }

  /** Cambios puntuales dentro de SKILL.md y, si se pide, otra descripción. Con respaldo. */
  edit(input: { name: string; project: string | null; edits?: Edit[]; description?: string }): { skill: SkillInfo; backup: string } {
    const { skill, after, description } = this.preview(input);
    const backup = this.backup(skill, "patch");
    const text = readFileSync(skill.file, "utf8");
    writeFileSync(skill.file, withHead(text, { ...(input.description !== undefined ? { description } : {}), meta: { updated: new Date().toISOString().slice(0, 10) } }, after), "utf8");
    return { skill: this.need(skill.name, input.project), backup };
  }

  /** Un solo cambio (la herramienta `skill_manage`). */
  patch(input: { name: string; project: string | null; old?: string; new?: string; description?: string }): { skill: SkillInfo; backup: string } {
    return this.edit({ name: input.name, project: input.project, description: input.description, edits: input.old === undefined ? [] : [{ old: input.old, new: input.new ?? "" }] });
  }

  /** Archivo de apoyo (references/, scripts/, templates/, assets/). */
  writeFile(input: { name: string; project: string | null; path: string; content: string }): { file: string; isScript: boolean } {
    const s = this.need(input.name, input.project);
    const rel = supportPath(input.path);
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

  delete(name: string, project: string | null, why = "deleted"): string {
    const s = this.need(name, project);
    const backup = this.backup(s, why);
    rmSync(s.dir, { recursive: true, force: true });
    return backup;
  }

  /** ¿El repositorio ya lo tiene en git? Entonces es de todos los que trabajan ahí, no solo tuyo. */
  tracked(s: SkillInfo): boolean {
    if (s.place !== "repo") return false;
    const r = spawnSync("git", ["-C", s.dir, "ls-files", "--error-unmatch", "SKILL.md"], { stdio: "ignore", timeout: 5000, windowsHide: true });
    return r.status === 0;
  }

  /** El proyecto cambió de carpeta: los skills que le guarda Pilas lo siguen. Si allá ya hay uno con ese nombre, ese
   *  manda y el de antes se queda donde estaba. */
  moveProject(from: string, to: string): number {
    const old = this.projectHome(from);
    if (!existsSync(old) || projectSlug(from) === projectSlug(to)) return 0;
    const home = this.ensureHome("project", to);
    let moved = 0;
    for (const e of readdirSync(old, { withFileTypes: true })) {
      if (!e.isDirectory() || existsSync(join(home, e.name))) continue;
      copyDir(join(old, e.name), join(home, e.name));
      rmSync(join(old, e.name), { recursive: true, force: true });
      if (!e.name.startsWith(".")) moved++;
    }
    if (!readdirSync(old, { withFileTypes: true }).some((e) => e.isDirectory())) rmSync(old, { recursive: true, force: true });
    return moved;
  }

  /** Cambia para qué vale uno que guarda Pilas: de un proyecto a todos (`to: null`), al revés o a otro proyecto. Se va
   *  con todos sus archivos y conserva su historial de usos (va por nombre). */
  place(name: string, from: string | null, to: string | null): SkillInfo {
    const s = this.list(from).find((x) => x.name === name && x.scope === (from ? "project" : "global"));
    if (!s) throw new Error(`no existe el skill «${name}» ahí`);
    if (s.place === "repo") throw new Error(`«${name}» está en la carpeta del proyecto: primero sácalo de ahí`);
    const scope: Scope = to ? "project" : "global";
    const hidden = hiddenBy(name, scope);
    if (hidden) throw new Error(hidden);
    // En el destino, uno con el mismo nombre taparía a este o al revés.
    if (this.list(to).some((x) => x.name === name && resolve(x.dir) !== resolve(s.dir))) throw new Error(`ahí ya hay otro skill «${name}»`);
    const dir = join(this.ensureHome(scope, to), basename(s.dir));
    if (resolve(dir) === resolve(s.dir)) return s;
    if (existsSync(dir)) throw new Error(`ahí ya hay una carpeta «${basename(dir)}»`);
    copyDir(s.dir, dir);
    rmSync(s.dir, { recursive: true, force: true });
    return this.need(name, to);
  }

  /** Saca del repositorio uno que Pilas dejó ahí (sin versionar) y lo guarda en Pilas. */
  adopt(name: string, project: string): SkillInfo {
    const s = this.list(project).find((x) => x.name === name && x.place === "repo");
    if (!s) throw new Error(`«${name}» no está en la carpeta del proyecto`);
    if (this.tracked(s)) throw new Error(`«${name}» está en el git del proyecto: es de todos los que trabajan ahí`);
    const root = this.ensureHome("project", project);
    const dir = join(root, basename(s.dir));
    if (existsSync(dir)) throw new Error(`Pilas ya guarda otro «${name}» de este proyecto`);
    copyDir(s.dir, dir);
    rmSync(s.dir, { recursive: true, force: true });
    for (const empty of [this.repoDir(project), dirname(this.repoDir(project))]) {
      try {
        rmdirSync(empty); // solo si quedó vacía
      } catch {
        break;
      }
    }
    return this.find(name, project)!;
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
}
