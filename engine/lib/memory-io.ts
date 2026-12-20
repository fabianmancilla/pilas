/**
 * Llevar y traer memoria (docs/UX-MEMORIA.md §15.2 y §15.3).
 *
 * Llevar (`exportNotes`): las notas que estás viendo, en uno de tres formatos:
 *   - pilas     paquete de Pilas (`.pilas-memoria.json`, formato «pilas-memoria» v1): todo, sin vectores
 *   - markdown  `AGENTS.md`/`CLAUDE.md` y otros asistentes: secciones por alcance y tipo
 *   - mcp       JSONL del servidor de memoria de MCP: una entidad por alcance, notas = observaciones
 * Lo que parece una llave se queda fuera (salvo `include`), las rutas de tu usuario se vuelven «~».
 *
 * Traer (`previewImport` → `applyImport`): reconoce el formato solo (paquete de Pilas, JSONL de MCP,
 * lista JSON tipo Mem0, Markdown o texto suelto), separa en notas, marca las que ya sabe y las
 * riesgosas. Aplicar vuelve a leer el mismo contenido (las claves `c0…` salen en el mismo orden).
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { cosine } from "./embedder.ts";
import { cleanText, MAX_IMPORT_BYTES, MAX_IMPORT_NOTES, MAX_NOTE_CHARS, normalizeTags, SAME_AT, SIMILAR_AT } from "./memory-rules.ts";
import { anonymizePaths, scanIncoming, scanOutgoing, type Flag } from "./memory-scan.ts";
import type { Kind, MemoryStore, Note } from "./memory-store.ts";

export type ExportFormat = "pilas" | "markdown" | "mcp";
export const PACK_FORMAT = "pilas-memoria";
export const PACK_VERSION = 1;

const KIND_TITLE: Record<string, string> = { lesson: "Lecciones", fact: "Datos" };
const GLOBAL_NAME = "Para todo";

// ─────────────────────────────── Llevar ───────────────────────────────

export type ExportResult = {
  path: string;
  filename: string;
  format: ExportFormat;
  count: number;
  /** Fuera por parecer llaves o contraseñas (sus avisos). */
  skipped: Array<{ id: string; flags: Flag[] }>;
  /** Van, pero llevan correos o teléfonos. */
  personal: Array<{ id: string; flags: Flag[] }>;
  /** Mezcla notas de más de un proyecto (útil para avisar cuando son clientes distintos). */
  projects: number;
  /** Con `inline`: el contenido, para copiarlo (no se escribe archivo). */
  content?: string;
};

function slug(s: string) {
  return (
    s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^A-Za-z0-9 _.-]+/g, "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 60) || "memoria"
  );
}

function uniquePath(dir: string, base: string, ext: string) {
  let p = join(dir, `${base}${ext}`);
  for (let i = 2; existsSync(p); i++) p = join(dir, `${base} (${i})${ext}`);
  return p;
}

/** Descargas (o la carpeta de tu usuario si no existe). */
export function downloadsDir(): string {
  const d = join(homedir(), "Downloads");
  return existsSync(d) ? d : homedir();
}

const leaf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

export function exportNotes(
  store: MemoryStore,
  opts: {
    ids: string[];
    format: ExportFormat;
    title: string;
    description?: string;
    /** Clave de proyecto → nombre (lo da Rust; sin él, el nombre de la carpeta). */
    scopes: Record<string, string>;
    anonymize: boolean;
    /** Ids que van aunque parezcan tener una llave (dijiste «incluir»). */
    include: string[];
    core?: string;
    version?: string;
    dir?: string;
    /** Solo revisar (qué se quedaría fuera y qué lleva datos personales), sin escribir el archivo. */
    dry?: boolean;
    /** Devolver el contenido en vez de escribir el archivo (Copiar). */
    inline?: boolean;
  },
): ExportResult {
  if (!["pilas", "markdown", "mcp"].includes(opts.format)) throw new Error("formato desconocido");
  const home = homedir();
  const fix = (t: string) => (opts.anonymize ? anonymizePaths(t, home) : t);
  const wanted = new Set(opts.ids);
  const notes = store.all({ archived: true }).filter((n) => wanted.has(n.id) && n.kind !== "episode");
  if (!notes.length) throw new Error("no hay notas que llevar");
  const skipped: ExportResult["skipped"] = [];
  const personal: ExportResult["personal"] = [];
  const keep: Note[] = [];
  for (const n of notes) {
    const flags = scanOutgoing(n.text);
    if (flags.some((f) => f.kind === "secret") && !opts.include.includes(n.id)) {
      skipped.push({ id: n.id, flags });
      continue;
    }
    if (flags.some((f) => f.kind === "personal")) personal.push({ id: n.id, flags });
    keep.push(n);
  }
  const projects = new Set(keep.filter((n) => n.scope === "project").map((n) => n.project)).size;
  if (opts.dry) return { path: "", filename: "", format: opts.format, count: keep.length, skipped, personal, projects };
  if (!keep.length) throw new Error("todas las notas elegidas parecen tener llaves: no llevé nada");

  // Alcances por nombre (nunca la ruta: el paquete no dice dónde están tus carpetas).
  const scopeName = (n: Note) => (n.scope === "global" || !n.project ? GLOBAL_NAME : (opts.scopes[n.project] ?? opts.scopes[n.project.toLowerCase()] ?? leaf(n.project)));
  const order: string[] = [];
  const groups = new Map<string, Note[]>();
  for (const n of [...keep].sort((a, b) => (a.scope === b.scope ? 0 : a.scope === "global" ? -1 : 1) || a.createdAt - b.createdAt)) {
    const k = scopeName(n);
    if (!groups.has(k)) {
      groups.set(k, []);
      order.push(k);
    }
    groups.get(k)!.push(n);
  }
  const title = opts.title || (order.length === 1 ? `Memoria · ${order[0]}` : "Memoria de Pilas");
  const now = new Date();

  let content: string;
  let ext: string;
  if (opts.format === "pilas") {
    const ids = new Map(order.map((name, i) => [name, name === GLOBAL_NAME ? "global" : `s${i}`]));
    content = JSON.stringify(
      {
        format: PACK_FORMAT,
        version: PACK_VERSION,
        title,
        ...(opts.description ? { description: opts.description } : {}),
        exportedAt: now.toISOString(),
        from: { app: "Pilas", ...(opts.version ? { version: opts.version } : {}) },
        scopes: order.map((name) => ({ id: ids.get(name), name, kind: name === GLOBAL_NAME ? "global" : "project" })),
        notes: [...groups.entries()].flatMap(([name, ns]) =>
          ns.map((n) => ({
            ref: n.id,
            text: fix(n.text),
            kind: n.kind,
            scope: ids.get(name),
            ...(n.tags.length ? { tags: n.tags } : {}),
            ...(n.pinned ? { pinned: true } : {}),
            ...(n.expiresAt ? { expiresAt: new Date(n.expiresAt).toISOString() } : {}),
            createdAt: new Date(n.createdAt).toISOString(),
            useful: n.useful,
            notUseful: n.notUseful,
          })),
        ),
        ...(opts.core?.trim() ? { core: fix(opts.core.trim()) } : {}),
      },
      null,
      1,
    );
    ext = ".pilas-memoria.json";
  } else if (opts.format === "markdown") {
    const date = now.toLocaleDateString("es-MX", { day: "numeric", month: "long", year: "numeric" });
    const lines = [`# ${title}`, "", `> Memoria exportada de Pilas el ${date} · ${keep.length} ${keep.length === 1 ? "nota" : "notas"}.`];
    if (opts.description) lines.push("", opts.description);
    if (opts.core?.trim()) lines.push("", "## Siempre presente", "", fix(opts.core.trim()));
    for (const name of order) {
      lines.push("", `## ${name}`);
      for (const kind of ["lesson", "fact"] as Kind[]) {
        const ns = groups.get(name)!.filter((n) => n.kind === kind);
        if (!ns.length) continue;
        lines.push("", `### ${KIND_TITLE[kind]}`, "");
        for (const n of ns) lines.push(`- ${fix(n.text).replace(/\n+/g, " ")}`);
      }
    }
    content = `${lines.join("\n")}\n`;
    ext = ".md";
  } else {
    content =
      order
        .map((name) =>
          JSON.stringify({
            type: "entity",
            name: name === GLOBAL_NAME ? "Pilas · para todo" : name,
            entityType: name === GLOBAL_NAME ? "general" : "proyecto",
            observations: groups.get(name)!.map((n) => fix(n.text)),
          }),
        )
        .join("\n") + "\n";
    ext = ".jsonl";
  }
  if (opts.inline) return { path: "", filename: "", format: opts.format, count: keep.length, skipped, personal, projects, content };
  const dir = opts.dir ?? downloadsDir();
  mkdirSync(dir, { recursive: true });
  const path = uniquePath(dir, slug(title), ext);
  writeFileSync(path, content, "utf8");
  return { path, filename: basename(path), format: opts.format, count: keep.length, skipped, personal, projects };
}

// ─────────────────────────────── Traer ───────────────────────────────

export type ImportFormat = "pilas" | "mcp" | "json" | "markdown" | "text";
export type SourceScope = { id: string; name: string; kind: "global" | "project" | "other"; count: number };
export type Candidate = {
  key: string;
  text: string;
  kind: Kind;
  scope: string;
  tags: string[];
  pinned: boolean;
  expiresAt: number | null;
  createdAt: number | null;
  useful: number;
  notUseful: number;
  flags: Flag[];
  /** new = no la sabe · known = ya la sabe (mismo texto o casi) · similar = se parece a una (entra y queda en «Se parecen»). */
  status: "new" | "known" | "similar";
  match?: { id: string; text: string; score: number };
  truncated?: boolean;
};
export type ImportChoice = "import" | "skip";
export type Parsed = { format: ImportFormat; title: string; description?: string; scopes: SourceScope[]; items: Omit<Candidate, "status" | "flags" | "match">[]; core?: string; errors: string[] };

const KIND_WORDS: Array<[RegExp, Kind]> = [
  [/lecci|lesson|regla|rules?\b|aprend|learn|pitfall|trampa/i, "lesson"],
  [/dato|fact|context|preferen|perfil|profile|about|sobre m|personal/i, "fact"],
];
const kindFromHeading = (h: string): Kind | undefined => KIND_WORDS.find(([re]) => re.test(h))?.[1];
const toMs = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
};
const titleFromName = (name?: string) => (name ? basename(name, extname(name)).replace(/\.pilas-memoria$/, "") : "");

/** Separa un contenido en notas (sin tocar la memoria). */
export function parseImport(content: string, name?: string): Parsed {
  if (Buffer.byteLength(content, "utf8") > MAX_IMPORT_BYTES) throw new Error(`es demasiado grande (más de ${MAX_IMPORT_BYTES / 1024 / 1024} MB)`);
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const trimmed = text.trim();
  if (!trimmed) throw new Error("no trae nada");
  const errors: string[] = [];
  const items: Parsed["items"] = [];
  const scopes = new Map<string, SourceScope>();
  const scope = (id: string, name: string, kind: SourceScope["kind"]) => {
    if (!scopes.has(id)) scopes.set(id, { id, name, kind, count: 0 });
    return id;
  };
  const push = (raw: string, o: { kind?: Kind; scope: string; tags?: unknown; pinned?: boolean; expiresAt?: unknown; createdAt?: unknown; useful?: unknown; notUseful?: unknown }) => {
    let t = cleanText(String(raw ?? ""));
    if (t.length < 4) return;
    const truncated = t.length > MAX_NOTE_CHARS;
    if (truncated) t = t.slice(0, MAX_NOTE_CHARS);
    if (items.length >= MAX_IMPORT_NOTES) {
      if (!errors.includes("max")) errors.push("max");
      return;
    }
    if (items.some((i) => i.text === t && i.scope === o.scope)) return;
    items.push({
      key: `c${items.length}`,
      text: t,
      kind: o.kind ?? "fact",
      scope: o.scope,
      tags: normalizeTags(o.tags ?? []),
      pinned: !!o.pinned,
      expiresAt: toMs(o.expiresAt),
      createdAt: toMs(o.createdAt),
      useful: Math.max(0, Number(o.useful) || 0),
      notUseful: Math.max(0, Number(o.notUseful) || 0),
      ...(truncated ? { truncated: true } : {}),
    });
    scopes.get(o.scope)!.count++;
  };

  // 1) JSON (paquete de Pilas, lista tipo Mem0, grafo de MCP leído con read_graph)
  let json: any;
  if (/^[[{]/.test(trimmed)) {
    try {
      json = JSON.parse(trimmed);
    } catch {
      json = undefined;
    }
  }
  if (json && typeof json === "object" && json.format === PACK_FORMAT) {
    if (Number(json.version) > PACK_VERSION) errors.push("version");
    for (const s of Array.isArray(json.scopes) ? json.scopes : []) {
      if (s && typeof s.id === "string") scope(s.id, String(s.name ?? s.id), s.kind === "global" ? "global" : "project");
    }
    scope("global", GLOBAL_NAME, "global");
    for (const n of Array.isArray(json.notes) ? json.notes : []) {
      if (!n || typeof n.text !== "string") continue;
      const sid = typeof n.scope === "string" && scopes.has(n.scope) ? n.scope : "global";
      push(n.text, { kind: n.kind === "lesson" ? "lesson" : "fact", scope: sid, tags: n.tags, pinned: n.pinned, expiresAt: n.expiresAt, createdAt: n.createdAt, useful: n.useful, notUseful: n.notUseful });
    }
    return finish("pilas", String(json.title ?? "") || titleFromName(name) || "Paquete de Pilas", typeof json.description === "string" ? json.description : undefined, typeof json.core === "string" ? json.core : undefined);
  }
  if (json && typeof json === "object" && Array.isArray(json.entities)) {
    mcpRecords([...json.entities.map((e: any) => ({ type: "entity", ...e })), ...(Array.isArray(json.relations) ? json.relations.map((r: any) => ({ type: "relation", ...r })) : [])]);
    return finish("mcp", titleFromName(name) || "Memoria MCP");
  }
  const list = Array.isArray(json) ? json : json && Array.isArray(json.memories) ? json.memories : Array.isArray(json?.results) ? json.results : undefined;
  if (list) {
    const sid = scope("all", titleFromName(name) || "Lista", "other");
    for (const it of list) {
      if (typeof it === "string") push(it, { scope: sid });
      else if (it && typeof it === "object") {
        const t = it.memory ?? it.text ?? it.content ?? it.observation;
        if (typeof t !== "string") continue;
        const k = String(it.kind ?? it.type ?? it.category ?? "");
        push(t, { scope: sid, kind: k === "lesson" ? "lesson" : (kindFromHeading(k) ?? "fact"), tags: it.tags ?? it.metadata?.tags ?? it.categories, createdAt: it.created_at ?? it.createdAt });
      }
    }
    return finish("json", titleFromName(name) || "Lista JSON");
  }

  // 2) JSONL de MCP
  const lines = trimmed.split("\n").filter((l) => l.trim());
  if (lines.length && lines.every((l) => /^\s*\{/.test(l))) {
    const recs: any[] = [];
    for (const l of lines) {
      try {
        recs.push(JSON.parse(l));
      } catch {
        recs.length = 0;
        break;
      }
    }
    if (recs.length && recs.every((r) => r && (r.type === "entity" || r.type === "relation"))) {
      mcpRecords(recs);
      return finish("mcp", titleFromName(name) || "Memoria MCP");
    }
  }

  // 3) Markdown o texto (lo que exportan ChatGPT o Claude suele venir dentro de un bloque ```)
  let body = trimmed;
  const fence = body.match(/^```[^\n]*\n([\s\S]*?)\n```\s*$/);
  if (fence) body = fence[1];
  const ours = /Memoria exportada de Pilas/.test(body);
  const BULLET = /^\s*(?:[-*+•]|\d{1,3}[.)])\s+(.*)$/;
  const DATED = /^\s*\[[^\]]{4,40}\]\s*[-–—:]\s*(.+)$/;
  const hasBullets = body.split("\n").some((l) => BULLET.test(l) || DATED.test(l));
  // Sin viñetas ni párrafos (un recuerdo por renglón, como lo que copia ChatGPT): cada renglón es una nota.
  const lineMode = !hasBullets && !/\n\s*\n/.test(body);
  let h1 = "";
  let section = "";
  let kind: Kind | undefined;
  let sid = scope("all", "", ours ? "global" : "other");
  let inCode = false;
  let current: string[] | null = null;
  const coreLines: string[] = [];
  const flush = () => {
    if (current) push(current.join(" "), { scope: sid, kind: kind ?? (ours ? "fact" : undefined), tags: !ours && section ? [section] : [] });
    current = null;
  };
  for (const raw of body.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (/^\s*```/.test(line)) {
      flush();
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flush();
      const level = h[1].length;
      const title = h[2].replace(/[*_`]/g, "").trim();
      if (level === 1) {
        h1 ||= title;
        continue;
      }
      if (ours && level === 2) {
        sid = title === GLOBAL_NAME ? scope("global", GLOBAL_NAME, "global") : title === "Siempre presente" ? scope("core", title, "other") : scope(`h:${title}`, title, "project");
        kind = undefined;
        continue;
      }
      const k = kindFromHeading(title);
      if (!ours && level === 2) {
        // Otro asistente: cada sección de nivel 2 es un grupo con destino propio («## Acme» va al
        // proyecto Acme si tienes uno así) y además etiqueta sus notas.
        sid = scope(`h:${title}`, title, "other");
        kind = k;
        section = title;
      } else if (k) kind = k;
      else if (!ours) section = title;
      continue;
    }
    if (/^\s*>/.test(line)) continue;
    // «Siempre presente» del Markdown de Pilas: es el núcleo, tal cual (no son notas).
    if (ours && sid === "core") {
      if (line.trim()) coreLines.push(line.trim());
      continue;
    }
    const bullet = line.match(BULLET) ?? line.match(DATED);
    if (bullet) {
      flush();
      current = [bullet[1].replace(/^\[[^\]]{4,40}\]\s*[-–—:]\s*/, "").replace(/^\*\*([^*]+)\*\*:?\s*/, "$1: ")];
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    // En el Markdown de Pilas solo las viñetas son notas (lo demás es la descripción).
    if (ours) {
      flush();
      continue;
    }
    if (lineMode) {
      flush();
      current = [line.trim()];
    } else if (current) current.push(line.trim());
    else current = [line.trim()];
  }
  flush();
  const isMd = /^#{1,6}\s|^\s*[-*+]\s/m.test(body);
  // Sin título ni archivo (lo pegaste): «Pegado el 20 dic».
  const fallback = name ? titleFromName(name) : `Pegado el ${new Date().toLocaleDateString("es-MX", { day: "numeric", month: "short" })}`;
  const all = scopes.get("all");
  if (all) all.name = h1 || fallback;
  return finish(isMd ? "markdown" : "text", h1 || fallback, undefined, coreLines.length ? coreLines.join("\n") : undefined);

  function mcpRecords(recs: any[]) {
    const other = () => scope("otros", "Personas, cosas y relaciones", "other");
    for (const r of recs) {
      if (r.type === "entity" && typeof r.name === "string") {
        const type = String(r.entityType ?? "");
        const sid =
          type === "general" ? scope("global", GLOBAL_NAME, "global") : /^(proyecto|project)$/i.test(type) ? scope(`e:${r.name}`, r.name, "project") : other();
        for (const o of Array.isArray(r.observations) ? r.observations : []) {
          if (typeof o !== "string") continue;
          push(sid === "otros" ? `${r.name.replace(/_/g, " ")}: ${o}` : o, { scope: sid });
        }
      } else if (r.type === "relation" && r.from && r.to && r.relationType) {
        push(`${String(r.from).replace(/_/g, " ")} ${String(r.relationType).replace(/_/g, " ")} ${String(r.to).replace(/_/g, " ")}`, { scope: other() });
      }
    }
  }

  function finish(format: ImportFormat, title: string, description?: string, core?: string): Parsed {
    const out = [...scopes.values()].filter((s) => s.count > 0 && s.id !== "core");
    return { format, title: title.slice(0, 120), description, scopes: out, items, core, errors };
  }
}

/** Vista previa: qué traería, qué ya sabe y qué espera tu visto bueno (sin escribir nada). */
export async function previewImport(store: MemoryStore, opts: { content: string; name?: string }) {
  const p = parseImport(opts.content, opts.name);
  const candidates = await judgeCandidates(store, p);
  const count = (s: Candidate["status"]) => candidates.filter((c) => c.status === s).length;
  return {
    format: p.format,
    title: p.title,
    description: p.description,
    scopes: p.scopes,
    candidates,
    core: p.core ?? null,
    counts: { total: candidates.length, new: count("new"), known: count("known"), similar: count("similar"), risky: candidates.filter((c) => c.flags.length).length },
    errors: p.errors,
  };
}

const plain = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

async function judgeCandidates(store: MemoryStore, p: Parsed): Promise<Candidate[]> {
  const live = store.all().filter((n) => n.kind !== "episode");
  const byText = new Map(live.map((n) => [plain(n.text), n]));
  const vecs = store.vectorsFor(live.map((n) => n.id));
  // Si el modelo no está listo pronto, solo se compara el texto (la vista previa no espera de más).
  const canEmbed = vecs.size > 0 && (await store.canEmbed(5000));
  const out: Candidate[] = [];
  for (const it of p.items) {
    const flags = scanIncoming(it.text);
    const same = byText.get(plain(it.text));
    if (same) {
      out.push({ ...it, flags, status: "known", match: { id: same.id, text: same.text, score: 1 } });
      continue;
    }
    let best: { id: string; score: number } | undefined;
    if (canEmbed) {
      const v = await store.embedDocument(it.text);
      for (const n of live) {
        const w = vecs.get(n.id);
        if (!w) continue;
        const s = cosine(v, w);
        if (!best || s > best.score) best = { id: n.id, score: s };
      }
    }
    const match = best ? { id: best.id, text: live.find((n) => n.id === best!.id)!.text, score: +best.score.toFixed(3) } : undefined;
    out.push({ ...it, flags, status: best && best.score >= SAME_AT ? "known" : best && best.score >= SIMILAR_AT ? "similar" : "new", ...(match && best!.score >= SIMILAR_AT ? { match } : {}) });
  }
  return out;
}

/** Trae de verdad: las nuevas entran como «nueva» (o «en espera» si son riesgosas), con su importación. */
export async function applyImport(
  store: MemoryStore,
  opts: { content: string; name?: string; title?: string; scopes: Record<string, string | null>; skip: string[]; choices: Record<string, ImportChoice> },
) {
  const p = parseImport(opts.content, opts.name);
  const candidates = await judgeCandidates(store, p);
  const id = `imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const title = (opts.title?.trim() || p.title).slice(0, 120);
  let imported = 0;
  let pending = 0;
  let skipped = 0;
  for (const c of candidates) {
    const choice = opts.choices[c.key];
    if (opts.skip.includes(c.key) || choice === "skip" || (c.status === "known" && choice !== "import")) {
      skipped++;
      continue;
    }
    const dest = Object.prototype.hasOwnProperty.call(opts.scopes, c.scope) ? opts.scopes[c.scope] : null;
    const risky = c.flags.length > 0;
    const r = await store.save({
      text: c.text,
      kind: c.kind,
      scope: dest ? "project" : "global",
      project: dest ?? null,
      source: null,
      origin: "import",
      state: risky ? "pending" : "new",
      tags: c.tags,
      pinned: false,
      expiresAt: c.expiresAt,
      force: true,
      detail: { import: id, title, ...(risky ? { flags: c.flags.map((f) => f.label) } : {}) },
    });
    if (r.status === "saved") {
      imported++;
      if (risky) pending++;
    }
  }
  store.recordImport({ id, at: Date.now(), title, format: p.format, count: imported, source: opts.name ? basename(opts.name) : null });
  return { importId: id, title, imported, pending, skipped };
}
