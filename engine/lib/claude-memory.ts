/**
 * Pilas · la memoria propia de Claude Code, para todos los motores (docs/UX-MEMORIA.md §23).
 *
 * Claude Code guarda lo que aprende en `~/.claude/projects/<carpeta>/memory`: un índice (`MEMORY.md`) y un
 * archivo por nota, con su descripción arriba. Aquí SOLO se lee: esa memoria también se usa fuera de Pilas.
 *
 * - La de la carpeta de la tarea (`own`): Claude ya carga su índice solo; a los demás se los da Pilas.
 * - Las de los repositorios que están dentro de esa carpeta, o que se movieron (`others`): Claude las guarda por
 *   ruta y ya no las encuentra. Van para todos: las notas que vienen al caso con cada mensaje y `memory_search`.
 *
 * Las que traen una contraseña o una llave no se buscan ni se muestran.
 *
 * `claude-notes.db` es una copia de trabajo (descripciones y vectores): se puede borrar y se rehace sola.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cosine, EMBED_MODEL, type Embedder } from "./embedder.ts";
import { LexicalIndex, pickRecall, type Rule } from "./memory-recall.ts";
import { scanOutgoing } from "./memory-scan.ts";
import { projectRoot } from "./project.ts";

/** Una carpeta de memoria de Claude Code. `name`: el repositorio o la carpeta de la que habla. */
export type ClaudeFolder = { name: string; dir: string };
export type ClaudeSources = { own?: ClaudeFolder; others: ClaudeFolder[] };
export type ClaudeNote = { id: string; path: string; from: string; title: string; text: string; updatedAt: number };
export type ClaudeHit = ClaudeNote & { score: number; via: "embeddings" | "palabras" };

/** Un proyecto de Pilas y su carpeta. */
export type ClaudeProject = { id: string; folder: string };
export type ClaudeView = { projects: Array<{ id: string; dirs: string[] }>; folders: Array<ClaudeFolder & { notes: ClaudeNote[]; hidden: number }> };

const INDEX = "MEMORY.md";
/** Lo mismo que carga Claude Code de su índice. */
const INDEX_LINES = 200;
const INDEX_BYTES = 25_000;
/** Cuánto del cuerpo entra al vector: con la descripción sola se encuentra peor (§23). */
const BODY = 900;
const LEX = 0.1;

/** Medido con 84 mensajes reales (§23). Sin modelo de embeddings no entra ninguna sola; se encuentran buscando. */
const RECALL: Rule = {
  embeddings: { minScore: 0.62, window: 0.06, maxNotes: 2, budget: 400 },
  words: { minScore: Infinity, window: 0, maxNotes: 0, budget: 0 },
};

// ── Qué carpetas ──

const configDir = () => process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
const slug = (path: string) => path.replace(/[^a-zA-Z0-9]/g, "-");
const memoryDir = (path: string) => join(configDir(), "projects", slug(path), "memory");
const hasNotes = (dir: string) => {
  try {
    return readdirSync(dir).some((f) => f.endsWith(".md"));
  } catch {
    return false;
  }
};

/** El repositorio principal de una carpeta: Claude junta ahí la memoria de todos sus worktrees. */
function mainRepo(dir: string): string {
  try {
    const git = join(dir, ".git");
    if (!statSync(git).isFile()) return dir;
    const to = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/]/m.exec(readFileSync(git, "utf8"))?.[1];
    return to ? resolve(dir, to) : dir;
  } catch {
    return dir;
  }
}

/** Las carpetas en que se ha usado Claude Code (`.claude.json`). */
function knownPaths(): string[] {
  try {
    const file = process.env.CLAUDE_CONFIG_DIR?.trim() ? join(configDir(), ".claude.json") : join(homedir(), ".claude.json");
    return Object.keys(JSON.parse(readFileSync(file, "utf8")).projects ?? {});
  } catch {
    return [];
  }
}

/** De dónde sale lo que Claude Code sabe de un proyecto. */
export function claudeSources(cwd: string): ClaudeSources {
  const root = mainRepo(projectRoot(cwd));
  const seen = new Set<string>();
  const others: ClaudeFolder[] = [];
  // Por carpeta real: la ruta de antes puede ser un enlace a la de ahora, y sería la misma memoria dos veces.
  const add = (path: string, name: string) => {
    const dir = memoryDir(path);
    if (!hasNotes(dir) || seen.has(realpathSync(dir))) return;
    seen.add(realpathSync(dir));
    others.push({ name, dir });
  };
  const known = knownPaths();
  // Un repositorio que se movió: mismo nombre y su ruta de antes ya no existe. Con dos posibles, ninguno.
  const moved = (repo: string) => {
    const before = [...new Set(known.map((p) => resolve(p)))].filter((p) => p !== repo && basename(p) === basename(repo) && !existsSync(p) && hasNotes(memoryDir(p)));
    if (before.length === 1) add(before[0], basename(repo));
  };
  const own = hasNotes(memoryDir(root)) ? { name: basename(root), dir: memoryDir(root) } : undefined;
  if (own) seen.add(realpathSync(own.dir));
  moved(root);
  // Una carpeta que junta varios repositorios.
  if (!existsSync(join(root, ".git"))) {
    let inside: string[] = [];
    try {
      inside = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && existsSync(join(root, e.name, ".git"))).map((e) => mainRepo(join(root, e.name)));
    } catch {
      /* sin permiso o ya no existe */
    }
    for (const repo of new Set(inside)) {
      add(repo, basename(repo));
      moved(repo);
    }
  }
  return { own, others };
}

// ── Las notas ──

/** Lo que dice el encabezado de una nota de Claude Code; sin él, su primer renglón. */
export function parseClaudeNote(file: string, raw: string): { title: string; text: string; body: string; modified: number | null } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  const head = m?.[1] ?? "";
  const body = (m?.[2] ?? raw).trim();
  let text = /^description:[ \t]*(.*)$/m.exec(head)?.[1]?.trim() ?? "";
  if (/^".*"$/.test(text)) {
    try {
      text = JSON.parse(text);
    } catch {
      text = text.slice(1, -1);
    }
  } else if (/^'.*'$/.test(text)) text = text.slice(1, -1).replace(/''/g, "'");
  const first = body.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
  const when = Date.parse(/^\s*modified:\s*(\S+)/m.exec(head)?.[1] ?? "");
  return { title: basename(file, ".md").replace(/[-_]+/g, " "), text: (text || first).slice(0, 700), body, modified: Number.isFinite(when) ? when : null };
}

/** El índice, con el mismo tope que Claude Code y sin los renglones que traigan una llave. */
function readIndex(dir: string): string {
  try {
    const lines = readFileSync(join(dir, INDEX), "utf8")
      .split(/\r?\n/)
      .slice(0, INDEX_LINES)
      .filter((l) => !scanOutgoing(l).some((x) => x.kind === "secret"));
    while (Buffer.byteLength(lines.join("\n")) > INDEX_BYTES) lines.pop();
    return lines.join("\n").trim();
  } catch {
    return "";
  }
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** Cómo la lee el modelo: de qué repositorio, de cuándo, qué dice y dónde está completa. */
export const claudeLine = (n: ClaudeNote) => `- (${n.from}, ${day(n.updatedAt)}) ${n.text} → ${n.path}`;

export class ClaudeMemory {
  readonly db: DatabaseSync;
  private readonly embedder: Embedder;
  private readonly cache = new Map<string, ClaudeSources>();
  private readonly vectors = new Map<string, { at: number; v: Float32Array }>();

  constructor(path: string, embedder: Embedder) {
    this.embedder = embedder;
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { timeout: 5000 } as any);
    this.db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS notes (path TEXT PRIMARY KEY, dir TEXT NOT NULL, mtime REAL NOT NULL, secret INTEGER NOT NULL,
        title TEXT NOT NULL, text TEXT NOT NULL, body TEXT NOT NULL, updated_at INTEGER NOT NULL, embedding BLOB, model TEXT);`);
  }

  /** Las carpetas de este proyecto (se miran una vez por proceso). */
  sources(cwd: string): ClaudeSources {
    let s = this.cache.get(cwd);
    if (!s) this.cache.set(cwd, (s = claudeSources(cwd)));
    return s;
  }

  /** Pone al día la copia de estas carpetas: solo relee lo que cambió. */
  private sync(folders: ClaudeFolder[]) {
    for (const { dir } of folders) {
      const have = new Map((this.db.prepare("SELECT path, mtime FROM notes WHERE dir = ?").all(dir) as any[]).map((r) => [r.path as string, r.mtime as number]));
      const put = this.db.prepare("INSERT OR REPLACE INTO notes (path, dir, mtime, secret, title, text, body, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      let files: string[] = [];
      try {
        files = readdirSync(dir).filter((f) => f.endsWith(".md") && f !== INDEX);
      } catch {
        /* la borraron */
      }
      for (const f of files) {
        const path = join(dir, f);
        try {
          const { mtimeMs } = statSync(path);
          const same = have.get(path) === mtimeMs;
          have.delete(path);
          if (same) continue;
          const raw = readFileSync(path, "utf8");
          const n = parseClaudeNote(path, raw);
          const secret = scanOutgoing(raw).some((x) => x.kind === "secret");
          put.run(path, dir, mtimeMs, secret ? 1 : 0, n.title, secret ? "" : n.text, secret ? "" : n.body.slice(0, BODY), Math.round(n.modified ?? mtimeMs));
        } catch {
          have.delete(path); // la están escribiendo: la próxima vez
        }
      }
      for (const gone of have.keys()) this.db.prepare("DELETE FROM notes WHERE path = ?").run(gone);
    }
  }

  private list(folders: ClaudeFolder[]): Array<ClaudeNote & { at: number }> {
    this.sync(folders);
    return folders.flatMap((f) =>
      (this.db.prepare("SELECT path, title, text, updated_at, mtime FROM notes WHERE dir = ? AND secret = 0 AND text <> ''").all(f.dir) as any[]).map((r) => ({
        id: `cc:${r.path}`,
        path: r.path,
        from: f.name,
        title: r.title,
        text: r.text,
        updatedAt: r.updated_at,
        at: r.mtime,
      })),
    );
  }

  private vector(path: string, at: number): Float32Array | undefined {
    const held = this.vectors.get(path);
    if (held?.at === at) return held.v;
    const r = this.db.prepare("SELECT embedding FROM notes WHERE path = ? AND mtime = ? AND model = ?").get(path, at, EMBED_MODEL) as any;
    if (!r?.embedding) return undefined;
    const v = new Float32Array(new Uint8Array(r.embedding).buffer);
    this.vectors.set(path, { at, v });
    return v;
  }

  private all(cwd: string): ClaudeFolder[] {
    const { own, others } = this.sources(cwd);
    return [...(own ? [own] : []), ...others];
  }

  /** Calcula los vectores que faltan, uno por uno. Al azar: así varias tareas abiertas a la vez se reparten el
   *  trabajo en vez de repetirlo. */
  async backfill(cwd: string): Promise<number> {
    const folders = this.all(cwd);
    if (!folders.length) return 0;
    this.sync(folders);
    const next = this.db.prepare(
      `SELECT path, mtime, title, text, body FROM notes WHERE dir IN (${folders.map(() => "?").join(",")}) AND secret = 0 AND text <> '' AND (embedding IS NULL OR model <> ?) ORDER BY RANDOM() LIMIT 1`,
    );
    let done = 0;
    for (;;) {
      const r = next.get(...folders.map((f) => f.dir), EMBED_MODEL) as any;
      if (!r) return done;
      const v = await this.embedder.embedDocument(`${r.text}\n${r.body}`);
      this.db.prepare("UPDATE notes SET embedding = ?, model = ? WHERE path = ? AND mtime = ?").run(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), EMBED_MODEL, r.path, r.mtime);
      done++;
    }
  }

  /** Las que más se parecen. `words`: de dónde salen las palabras si `query` lleva además su contexto. */
  private async rank(query: string, words: string, folders: ClaudeFolder[], waitMs: number): Promise<ClaudeHit[]> {
    const notes = folders.length && query.trim() ? this.list(folders) : [];
    if (!notes.length) return [];
    const lex = new LexicalIndex(notes.map((n) => ({ id: n.id, text: `${n.title} ${n.text}` }))).coverage(words);
    const q = (await this.embedder.ready(waitMs)) ? await this.embedder.embedQuery(query) : undefined;
    const hits: ClaudeHit[] = [];
    for (const { at, ...n } of notes) {
      const v = q && this.vector(n.path, at);
      const l = lex.get(n.id) ?? 0;
      if (q && v) hits.push({ ...n, score: cosine(q, v) + LEX * l, via: "embeddings" });
      else if (l > 0) hits.push({ ...n, score: l, via: "palabras" });
    }
    // Las que aún no tienen vector van al final: su puntaje es de otra escala.
    return hits.sort((a, b) => (a.via === b.via ? b.score - a.score : a.via === "embeddings" ? -1 : 1));
  }

  /** Las que vienen al caso de este mensaje, de los repositorios que Claude no carga solo. */
  async recall(i: { query: string; words: string; cwd: string }): Promise<ClaudeHit[]> {
    const hits = await this.rank(i.query, i.words, this.sources(i.cwd).others, 4000);
    return pickRecall(hits.filter((h) => h.via === "embeddings"), RECALL);
  }

  /** Buscar a propósito (`memory_search`): en todas, también la de la carpeta. */
  async search(query: string, cwd: string, limit = 5): Promise<ClaudeHit[]> {
    return (await this.rank(query, query, this.all(cwd), 8000)).slice(0, limit);
  }

  /** Una nota por su ruta, si sigue ahí y se puede mostrar (la ventana, con la conversación cerrada). */
  get(path: string, from: string): ClaudeNote | undefined {
    const r = this.db.prepare("SELECT title, text, updated_at FROM notes WHERE path = ? AND secret = 0 AND text <> ''").get(path) as any;
    return r && existsSync(path) ? { id: `cc:${path}`, path, from, title: r.title, text: r.text, updatedAt: r.updated_at } : undefined;
  }

  /** La nota completa, para leerla en la ventana. Se revisa otra vez: pudo cambiar desde que se copió. */
  read(path: string): (Omit<ClaudeNote, "from"> & { body: string }) | undefined {
    const note = this.get(path, "");
    if (!note) return undefined;
    const raw = readFileSync(path, "utf8");
    if (scanOutgoing(raw).some((x) => x.kind === "secret")) return undefined;
    const { from: _, ...rest } = note;
    return { ...rest, body: parseClaudeNote(path, raw).body.slice(0, 60_000) };
  }

  /** Lo de varios proyectos (la sección Memoria): de qué carpetas sale lo de cada uno y sus notas. `hidden`: cuántas
   *  no se muestran por traer una contraseña o una llave. */
  view(projects: ClaudeProject[]): ClaudeView {
    const all = new Map<string, ClaudeFolder>();
    const of = projects.map((p) => {
      const folders = this.all(p.folder);
      for (const f of folders) if (!all.has(f.dir)) all.set(f.dir, f);
      return { id: p.id, dirs: folders.map((f) => f.dir) };
    });
    const folders = [...all.values()].map((f) => ({
      ...f,
      notes: this.list([f]).map(({ at: _, ...n }) => n),
      hidden: (this.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE dir = ? AND secret = 1").get(f.dir) as any).n as number,
    }));
    return { projects: of, folders };
  }

  /** Buscar en lo de varios proyectos: las que más se parecen, de mejor a peor. */
  async find(query: string, projects: ClaudeProject[], limit = 30): Promise<string[]> {
    const folders = new Map(projects.flatMap((p) => this.all(p.folder)).map((f) => [f.dir, f]));
    return (await this.rank(query, query, [...folders.values()], 8000)).slice(0, limit).map((h) => h.id);
  }

  /** Cuántas notas aporta Claude Code aquí (la ventana). */
  count(cwd: string): number {
    return this.list(this.all(cwd)).length;
  }

  /**
   * Lo que va fijo en el prompt. `index`: con el índice de esta carpeta (Claude Code ya lo carga solo: a él no
   * se le repite). De los demás repositorios, dónde está cada índice.
   */
  prompt(cwd: string, o: { index: boolean }): string {
    const { own, others } = this.sources(cwd);
    const parts: string[] = [];
    if (own && o.index) {
      const index = readIndex(own.dir);
      if (index) parts.push(`Lo que Claude Code aprendió en esta carpeta (su índice). Cada liga es un archivo de ${own.dir}: ábrelo cuando venga al caso, antes de investigar de nuevo.\n${index}`);
    }
    const counts = others.map((f) => ({ ...f, notes: this.list([f]).length })).filter((f) => f.notes);
    if (counts.length) parts.push(`${parts.length ? "También de" : "Claude Code tiene notas de"} estos repositorios; búscalas con memory_search o abre su índice:\n${counts.map((f) => `- ${f.name} (${f.notes}): ${join(f.dir, INDEX)}`).join("\n")}`);
    if (!parts.length) return "";
    const folders = [...(own && o.index ? [own] : []), ...others];
    const secret = folders.flatMap((f) => (this.db.prepare("SELECT path FROM notes WHERE dir = ? AND secret = 1").all(f.dir) as any[]).map((r) => basename(r.path)));
    if (secret.length) parts.push(`Estas traen una contraseña o una llave; no las abras sin que el usuario lo pida: ${secret.join(", ")}.`);
    parts.push("Pueden estar viejas: si algo pudo cambiar, verifícalo. Son de solo lectura: lo que aprendas va con memory_save.");
    return parts.join("\n\n");
  }
}
