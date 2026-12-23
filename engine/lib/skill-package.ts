/**
 * Llevar y traer skills (docs/UX-SKILLS.md §6): los de un proyecto, o los generales, en un solo archivo JSON que
 * otra persona u otra computadora puede traer.
 *
 * - Al llevar: las rutas de tu usuario se cambian por `~`; el que parece tener una llave se queda fuera; de los
 *   demás se dice qué conviene revisar antes de compartirlo (servidores, llaves en disco, correos).
 * - Al traer: nada se instala. Cada skill entra como borrador a «Por revisar», con lo sospechoso marcado, y queda
 *   donde lo traigas: en ese proyecto, o para todo.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { anonymizePaths, scanIncoming, scanOutgoing } from "./memory-scan.ts";
import { type Draft, type DraftFile, draftId, type DraftStore } from "./skill-drafts.ts";
import { hiddenBy, NAME_RE, parseSkill, secretNames, SkillStore, SUBDIRS, supportPath } from "./skills-store.ts";

type Packed = { name: string; description: string; body: string; files: Array<{ path: string; text?: string; base64?: string }> };
type Package = { format: "pilas-skills"; v: 1; title: string; exportedAt: string; skills: Packed[] };

const MAX_FILE = 200_000;
const MAX_PACKAGE = 5 * 1024 * 1024;
const MAX_SKILLS = 200;

/** Lo que no es una llave pero dice dónde están tus cosas. */
const PLACES: Array<[RegExp, string]> = [
  [/\b(?!127\.|0\.0\.0\.0|255\.)(?:\d{1,3}\.){3}\d{1,3}\b/, "la dirección de un servidor"],
  [/~?[\\/]\.ssh[\\/]|\bid_(?:rsa|ed25519|ecdsa)\b|\.pem\b/, "dónde está una llave"],
];
const placesIn = (text: string) => [...PLACES.filter(([re]) => re.test(text)).map(([, label]) => label), ...scanOutgoing(text).filter((f) => f.kind === "personal").map((f) => `un ${f.label}`)];

const isText = (b: Buffer) => !b.includes(0) && !b.toString("utf8").includes("\uFFFD");

function filesOf(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const path = join(d, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) out.push(path);
    }
  };
  for (const sub of SUBDIRS) if (existsSync(join(dir, sub))) walk(join(dir, sub));
  return out;
}

export type PackResult = {
  path: string;
  filename: string;
  names: string[];
  /** Los que se quedan fuera, y por qué. */
  skipped: Array<{ name: string; why: string }>;
  /** Los que van, pero conviene revisar antes de compartir. */
  review: Array<{ name: string; has: string[] }>;
};

export function packSkills(store: SkillStore, opts: { project: string | null; title: string; dry?: boolean; dir?: string; home?: string }): PackResult {
  const home = opts.home ?? homedir();
  const mine = store.list(opts.project).filter((s) => s.scope === (opts.project ? "project" : "global"));
  if (!mine.length) throw new Error("no hay skills que llevar");
  const skills: Packed[] = [];
  const skipped: PackResult["skipped"] = [];
  const review: PackResult["review"] = [];
  for (const s of mine) {
    const { meta, body } = parseSkill(readFileSync(s.file, "utf8"));
    const files: Packed["files"] = [];
    let why = "";
    for (const path of filesOf(s.dir)) {
      const rel = relative(s.dir, path).replace(/\\/g, "/");
      if (statSync(path).size > MAX_FILE) {
        why = `«${rel}» pesa demasiado`;
        break;
      }
      const b = readFileSync(path);
      files.push(isText(b) ? { path: rel, text: anonymizePaths(b.toString("utf8"), home) } : { path: rel, base64: b.toString("base64") });
    }
    const packed: Packed = { name: s.name, description: anonymizePaths(meta.description ?? "", home), body: anonymizePaths(body.trim(), home), files };
    const all = [packed.description, packed.body, ...files.map((f) => f.text ?? "")].join("\n");
    const secret = scanOutgoing(secretNames(all)).find((f) => f.kind === "secret");
    if (secret) why = `parece tener una ${secret.label}`;
    if (why) {
      skipped.push({ name: s.name, why });
      continue;
    }
    const has = [...new Set(placesIn(all))];
    if (has.length) review.push({ name: s.name, has });
    skills.push(packed);
  }
  const names = skills.map((s) => s.name);
  if (opts.dry) return { path: "", filename: "", names, skipped, review };
  if (!skills.length) throw new Error("ninguno se puede llevar");
  const now = new Date();
  const pack: Package = { format: "pilas-skills", v: 1, title: opts.title, exportedAt: now.toISOString(), skills };
  const text = JSON.stringify(pack, null, 1);
  if (Buffer.byteLength(text) > MAX_PACKAGE) throw new Error("juntos pesan más de 5 MB");
  const downloads = join(homedir(), "Downloads");
  const dir = opts.dir ?? (existsSync(downloads) ? downloads : homedir());
  const slug = opts.title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "pilas";
  const base = `skills-${slug}-${now.toISOString().slice(0, 10)}`;
  let filename = `${base}.json`;
  for (let i = 2; existsSync(join(dir, filename)); i++) filename = `${base}-${i}.json`;
  writeFileSync(join(dir, filename), text, "utf8");
  return { path: join(dir, filename), filename, names, skipped, review };
}

export type UnpackResult = { title: string; added: string[]; same: string[]; left: Array<{ name: string; why: string }> };

/** Trae un paquete: cada skill, un borrador. Con algo que no se entienda, ese no entra y se dice. */
export function unpackSkills(store: SkillStore, drafts: DraftStore, opts: { content: string; project: string | null }): UnpackResult {
  if (Buffer.byteLength(opts.content) > MAX_PACKAGE * 2) throw new Error("ese archivo pesa demasiado");
  let pack: Package;
  try {
    pack = JSON.parse(opts.content.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("ese archivo no es un paquete de skills de Pilas");
  }
  if (pack?.format !== "pilas-skills" || !Array.isArray(pack.skills)) throw new Error("ese archivo no es un paquete de skills de Pilas");
  if (pack.v !== 1) throw new Error("ese paquete es de una versión más nueva de Pilas");
  const title = String(pack.title ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || "Sin nombre";
  const out: UnpackResult = { title, added: [], same: [], left: [] };
  for (const raw of pack.skills.slice(0, MAX_SKILLS)) {
    const name = String(raw?.name ?? "");
    try {
      if (!NAME_RE.test(name)) throw new Error("su nombre no es válido");
      const hidden = hiddenBy(name, opts.project ? "project" : "global");
      if (hidden) throw new Error("Pilas ya trae uno con ese nombre");
      const description = String(raw.description ?? "").replace(/\s+/g, " ").trim();
      const body = String(raw.body ?? "").trim();
      const files = (Array.isArray(raw.files) ? raw.files : []).map((f) => {
        const data = typeof f?.text === "string" ? Buffer.from(f.text, "utf8") : Buffer.from(String(f?.base64 ?? ""), "base64");
        if (data.length > MAX_FILE) throw new Error(`«${f.path}» pesa demasiado`);
        // También el que viene en base64: así llegaría un script que quiere pasar sin aviso.
        return { path: supportPath(String(f?.path ?? "")), data, text: isText(data) ? data.toString("utf8") : "" };
      });
      const here = store.find(name, opts.project);
      if (here && parseSkill(readFileSync(here.file, "utf8")).body.trim() === body && here.description === description) {
        out.same.push(name);
        continue;
      }
      const id = draftId("paquete", title, String(pack.exportedAt ?? ""), name, opts.project ?? "");
      if (drafts.get(id)?.state === "open") {
        out.same.push(name);
        continue;
      }
      drafts.remove(id); // lo trajiste otra vez: vuelve a esperar
      const flags = [...new Set(scanIncoming([description, body, ...files.map((f) => f.text)].join("\n")).map((f) => f.label))];
      for (const f of files) {
        const path = join(drafts.filesDir(id), f.path);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, f.data);
      }
      const list: DraftFile[] = files.map((f) => ({ path: f.path, bytes: f.data.length, script: f.path.startsWith("scripts/") }));
      const d: Draft = { v: 1, id, at: Date.now(), state: "open", action: "create", name, scope: opts.project ? "project" : "global", project: opts.project, why: `Viene en el paquete «${title}».`, from: { kind: "package", title }, description, body, ...(list.length ? { files: list } : {}), ...(flags.length ? { flags } : {}) };
      drafts.put(d);
      out.added.push(name);
    } catch (e) {
      out.left.push({ name: name.slice(0, 64) || "(sin nombre)", why: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}
