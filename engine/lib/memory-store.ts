/**
 * Almacén de memoria de Pilas (SQLite nativo de Node, `node:sqlite`).
 *
 * Capas que viven aquí:
 *   - "lesson"  lección/regla aprendida      → se recupera sola por relevancia (con presupuesto)
 *   - "fact"    dato estable del usuario/PC  → se recupera sola por relevancia (con presupuesto)
 *   - "episode" resumen de una sesión         → solo bajo demanda (memory_search)
 * Alcance: "global" o "project" (clave = raíz git del proyecto).
 *
 * Búsqueda: coseno sobre embeddings; si el embedder no está listo, FTS5/BM25 como respaldo.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { cosine, type Embedder } from "./embedder.ts";

export type Kind = "lesson" | "fact" | "episode";
export type Scope = "global" | "project";

export type Note = {
  id: string;
  kind: Kind;
  scope: Scope;
  project: string | null;
  text: string;
  source: string | null;
  createdAt: number;
  updatedAt: number;
  uses: number;
  lastUsed: number | null;
  /** Retroalimentación de las retrospectivas: +1 útil, -1 irrelevante/incorrecta. */
  helpful: number;
};

export type RetroRecord = { sessionFile: string; at: number; model: string; result: unknown };

export type Hit = Note & { score: number; via: "embeddings" | "palabras" };

export type SaveResult =
  | { status: "saved" | "updated"; note: Note }
  | { status: "similar"; note: Note; score: number };

/** Tokens aproximados (español técnico ≈ 3.5 caracteres por token; conservador). */
export const approxTokens = (s: string) => Math.ceil(s.length / 3.5);

const DUPLICATE_THRESHOLD = 0.9;

function toBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}
function fromBlob(b: Uint8Array): Float32Array {
  const copy = new Uint8Array(b); // alineado
  return new Float32Array(copy.buffer, 0, copy.byteLength / 4);
}

function newId(): string {
  return Math.random().toString(36).slice(2, 8);
}

function ftsQuery(text: string): string | null {
  const words = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((w) => w.length > 2);
  if (!words.length) return null;
  return [...new Set(words)].map((w) => `"${w}"`).join(" OR ");
}

/**
 * Reintenta `fn` si SQLite responde «database is locked»: con varios procesos Pi arrancando a la vez,
 * SQLite contesta eso AL INSTANTE (sin usar busy_timeout) cuando una conexión que leía quiere
 * escribir mientras otra escribe, para no trabarse entre las dos.
 */
function withBusyRetry<T>(fn: () => T, tries = 20): T {
  for (let i = 1; ; i++) {
    try {
      return fn();
    } catch (e: any) {
      if (i >= tries || !/database is locked|SQLITE_BUSY/i.test(String(e?.message ?? e))) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * i); // ~5 s en total
    }
  }
}

export class MemoryStore {
  readonly db: DatabaseSync;
  private vectors = new Map<string, Float32Array>();
  /** `updated_at` de la nota cuando se tomó su vector: si otro proceso la cambia, se vuelve a leer. */
  private vecAt = new Map<string, number>();
  private readonly embedder: Embedder;

  constructor(path: string, embedder: Embedder) {
    this.embedder = embedder;
    mkdirSync(dirname(path), { recursive: true });
    // Varios procesos Pi abren esta base a la vez (F2: varias tareas). La espera por el candado vale
    // desde la apertura: con `busy_timeout` después de `journal_mode = WAL`, una base nueva (o en
    // recuperación) respondía «database is locked» y Pi no arrancaba (código 1).
    this.db = new DatabaseSync(path, { timeout: 5000 } as any);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    withBusyRetry(() => this.db.exec("PRAGMA journal_mode = WAL;"));
    // Esquema y migraciones en UNA transacción con el candado de escritura desde el principio
    // (BEGIN IMMEDIATE sí espera): dos procesos no crean ni agregan columnas a la vez.
    withBusyRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.migrate();
        this.db.exec("COMMIT");
      } catch (e) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // ya no había transacción
        }
        throw e;
      }
    });
    for (const row of this.db.prepare("SELECT id, embedding, updated_at FROM notes WHERE embedding IS NOT NULL").all() as any[]) {
      this.vectors.set(row.id, fromBlob(row.embedding));
      this.vecAt.set(row.id, row.updated_at);
    }
  }

  /** Esquema y migraciones (dentro de la transacción del constructor). */
  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        project TEXT,
        text TEXT NOT NULL,
        source TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        uses INTEGER NOT NULL DEFAULT 0,
        last_used INTEGER,
        embedding BLOB,
        embed_model TEXT
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(text, content='notes', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
      CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
        INSERT INTO notes_fts(rowid, text) VALUES (new.rowid, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      END;
      CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE OF text ON notes BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
        INSERT INTO notes_fts(rowid, text) VALUES (new.rowid, new.text);
      END;
    `);
    const cols = (this.db.prepare("PRAGMA table_info(notes)").all() as any[]).map((c) => c.name);
    if (!cols.includes("helpful")) this.db.exec("ALTER TABLE notes ADD COLUMN helpful INTEGER NOT NULL DEFAULT 0");
    this.db.exec(`CREATE TABLE IF NOT EXISTS retros (
      session_file TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      model TEXT,
      result TEXT
    )`);
    // F2.10: quién está haciendo la retrospectiva de cada sesión (claimRetro).
    this.db.exec(`CREATE TABLE IF NOT EXISTS retro_claims (
      session_file TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);
  }

  private row(r: any): Note {
    return {
      id: r.id,
      kind: r.kind,
      scope: r.scope,
      project: r.project,
      text: r.text,
      source: r.source,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      uses: r.uses,
      lastUsed: r.last_used,
      helpful: r.helpful ?? 0,
    };
  }

  get(id: string): Note | undefined {
    const r = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
    return r ? this.row(r) : undefined;
  }

  count(): Record<Kind, number> {
    const out: Record<Kind, number> = { lesson: 0, fact: 0, episode: 0 };
    for (const r of this.db.prepare("SELECT kind, COUNT(*) AS n FROM notes GROUP BY kind").all() as any[]) {
      out[r.kind as Kind] = r.n;
    }
    return out;
  }

  list(limit = 200): Note[] {
    return (this.db.prepare("SELECT * FROM notes ORDER BY updated_at DESC LIMIT ?").all(limit) as any[]).map((r) =>
      this.row(r),
    );
  }

  /** Notas visibles desde el proyecto actual: globales + las de este proyecto. */
  private visible(project: string | null, kinds: Kind[]): Note[] {
    const marks = kinds.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT * FROM notes WHERE kind IN (${marks}) AND (scope = 'global' OR project = ?)`)
      .all(...kinds, project ?? "") as any[];
    for (const r of rows) this.syncVector(r);
    return rows.map((r) => this.row(r));
  }

  /** Otros procesos (otras tareas, la retrospectiva de Pilas) también guardan y corrigen notas: su
   *  vector se toma de la base cuando la nota es nueva para este proceso o cambió desde que la leyó. */
  private syncVector(r: any) {
    if (this.vecAt.get(r.id) === r.updated_at) return;
    if (r.embedding) this.vectors.set(r.id, fromBlob(r.embedding));
    else this.vectors.delete(r.id);
    this.vecAt.set(r.id, r.updated_at);
  }

  async save(input: {
    text: string;
    kind: Kind;
    scope: Scope;
    project: string | null;
    source: string | null;
    replaces?: string;
    force?: boolean;
  }): Promise<SaveResult> {
    const text = input.text.trim();
    if (!text) throw new Error("texto vacío");
    const project = input.scope === "project" ? input.project : null;
    const vec = (await this.embedder.ready(15_000)) ? await this.embedder.embedDocument(text) : undefined;
    const now = Date.now();

    if (input.replaces) {
      const old = this.get(input.replaces);
      if (!old) throw new Error(`no existe la nota ${input.replaces}`);
      this.db
        .prepare(
          "UPDATE notes SET text = ?, kind = ?, scope = ?, project = ?, source = ?, updated_at = ?, embedding = ?, embed_model = ? WHERE id = ?",
        )
        .run(text, input.kind, input.scope, project, input.source, now, vec ? toBlob(vec) : null, vec ? "embeddinggemma-300m" : null, old.id);
      if (vec) this.vectors.set(old.id, vec);
      else this.vectors.delete(old.id);
      this.vecAt.set(old.id, now);
      return { status: "updated", note: this.get(old.id)! };
    }

    if (vec && !input.force) {
      let best: { id: string; score: number } | undefined;
      for (const n of this.visible(input.project, [input.kind])) {
        const v = this.vectors.get(n.id);
        if (!v) continue;
        const s = cosine(vec, v);
        if (!best || s > best.score) best = { id: n.id, score: s };
      }
      if (best && best.score >= DUPLICATE_THRESHOLD) {
        return { status: "similar", note: this.get(best.id)!, score: best.score };
      }
    }

    const id = newId();
    this.db
      .prepare(
        "INSERT INTO notes (id, kind, scope, project, text, source, created_at, updated_at, embedding, embed_model) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, input.kind, input.scope, project, text, input.source, now, now, vec ? toBlob(vec) : null, vec ? "embeddinggemma-300m" : null);
    if (vec) this.vectors.set(id, vec);
    this.vecAt.set(id, now);
    return { status: "saved", note: this.get(id)! };
  }

  forget(id: string): Note | undefined {
    const note = this.get(id);
    if (!note) return undefined;
    this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
    this.vectors.delete(id);
    this.vecAt.delete(id);
    return note;
  }

  /** Calcula embeddings pendientes (notas guardadas mientras el modelo no estaba listo). */
  async backfill(): Promise<number> {
    const rows = this.db.prepare("SELECT id, text FROM notes WHERE embedding IS NULL").all() as any[];
    for (const r of rows) {
      const vec = await this.embedder.embedDocument(r.text);
      this.db.prepare("UPDATE notes SET embedding = ?, embed_model = ? WHERE id = ?").run(toBlob(vec), "embeddinggemma-300m", r.id);
      this.vectors.set(r.id, vec);
    }
    return rows.length;
  }

  /** Búsqueda: embeddings si están listos (espera hasta `waitMs`); si no, palabras (FTS5). */
  async search(query: string, opts: { project: string | null; kinds: Kind[]; limit: number; waitMs?: number }): Promise<Hit[]> {
    const pool = this.visible(opts.project, opts.kinds);
    if (!pool.length) return [];
    if (await this.embedder.ready(opts.waitMs ?? 3000)) {
      const q = await this.embedder.embedQuery(query);
      const hits: Hit[] = [];
      for (const n of pool) {
        const v = this.vectors.get(n.id);
        if (!v) continue;
        // Empujones pequeños: lo del proyecto actual y lo que las retrospectivas marcaron útil.
        const score = cosine(q, v) + (n.scope === "project" ? 0.02 : 0) + 0.01 * Math.max(-3, Math.min(3, n.helpful));
        hits.push({ ...n, score, via: "embeddings" });
      }
      return hits.sort((a, b) => b.score - a.score).slice(0, opts.limit);
    }
    const fq = ftsQuery(query);
    if (!fq) return [];
    const allowed = new Map(pool.map((n) => [n.id, n]));
    const rows = this.db
      .prepare("SELECT notes.id AS id, bm25(notes_fts) AS rank FROM notes_fts JOIN notes ON notes.rowid = notes_fts.rowid WHERE notes_fts MATCH ? ORDER BY rank LIMIT ?")
      .all(fq, opts.limit * 4) as any[];
    return rows
      .filter((r) => allowed.has(r.id))
      .slice(0, opts.limit)
      .map((r) => ({ ...allowed.get(r.id)!, score: -r.rank, via: "palabras" as const }));
  }

  /** Ajusta la utilidad de una nota; si baja de -2 se considera obsoleta y se borra. */
  rate(id: string, delta: number): "kept" | "deleted" | "missing" {
    const note = this.get(id);
    if (!note) return "missing";
    const next = note.helpful + delta;
    if (next <= -3) {
      this.forget(id);
      return "deleted";
    }
    this.db.prepare("UPDATE notes SET helpful = ? WHERE id = ?").run(next, id);
    return "kept";
  }

  hasRetro(sessionFile: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM retros WHERE session_file = ?").get(sessionFile);
  }

  /** Momento de la última retrospectiva de una sesión (undefined si nunca se revisó). */
  retroAt(sessionFile: string): number | undefined {
    const r = this.db.prepare("SELECT at FROM retros WHERE session_file = ?").get(sessionFile) as any;
    return r?.at;
  }

  /** Nota de un tipo creada desde cierta sesión (p. ej. el episodio de esa sesión). */
  findBySource(source: string, kind: Kind): Note | undefined {
    const r = this.db.prepare("SELECT * FROM notes WHERE source = ? AND kind = ? ORDER BY updated_at DESC LIMIT 1").get(source, kind);
    return r ? this.row(r) : undefined;
  }

  /**
   * Toma la retrospectiva de una sesión (F2.10): una sola a la vez entre todos los procesos (la
   * extensión de cada tarea y el ayudante que lanza Pilas). Un reclamo de más de `ttlMs` es de un
   * proceso que murió: se puede retomar. Devuelve si quedó para `owner`.
   */
  claimRetro(sessionFile: string, owner: string, ttlMs = 15 * 60_000): boolean {
    const now = Date.now();
    return withBusyRetry(() => {
      const r = this.db
        .prepare(
          `INSERT INTO retro_claims (session_file, owner, at) VALUES (?, ?, ?)
           ON CONFLICT(session_file) DO UPDATE SET owner = excluded.owner, at = excluded.at
           WHERE retro_claims.at < ? OR retro_claims.owner = excluded.owner`,
        )
        .run(sessionFile, owner, now, now - ttlMs);
      return Number(r.changes) > 0;
    });
  }

  releaseRetro(sessionFile: string, owner: string) {
    withBusyRetry(() => this.db.prepare("DELETE FROM retro_claims WHERE session_file = ? AND owner = ?").run(sessionFile, owner));
  }

  saveRetro(r: RetroRecord) {
    this.db
      .prepare("INSERT OR REPLACE INTO retros (session_file, at, model, result) VALUES (?, ?, ?, ?)")
      .run(r.sessionFile, r.at, r.model, JSON.stringify(r.result));
  }

  lastRetro(): RetroRecord | undefined {
    // La más reciente que sí corrió (las omitidas se guardan con model "-").
    const r = this.db.prepare("SELECT * FROM retros WHERE model IS NOT '-' ORDER BY at DESC LIMIT 1").get() as any;
    return r ? { sessionFile: r.session_file, at: r.at, model: r.model, result: JSON.parse(r.result ?? "null") } : undefined;
  }

  markUsed(ids: string[]) {
    const stmt = this.db.prepare("UPDATE notes SET uses = uses + 1, last_used = ? WHERE id = ?");
    const now = Date.now();
    for (const id of ids) stmt.run(now, id);
  }
}
