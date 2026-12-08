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
};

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

export class MemoryStore {
  readonly db: DatabaseSync;
  private vectors = new Map<string, Float32Array>();
  private readonly embedder: Embedder;

  constructor(path: string, embedder: Embedder) {
    this.embedder = embedder;
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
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
    for (const row of this.db.prepare("SELECT id, embedding FROM notes WHERE embedding IS NOT NULL").all() as any[]) {
      this.vectors.set(row.id, fromBlob(row.embedding));
    }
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
    return (
      this.db
        .prepare(`SELECT * FROM notes WHERE kind IN (${marks}) AND (scope = 'global' OR project = ?)`)
        .all(...kinds, project ?? "") as any[]
    ).map((r) => this.row(r));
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
    return { status: "saved", note: this.get(id)! };
  }

  forget(id: string): Note | undefined {
    const note = this.get(id);
    if (!note) return undefined;
    this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
    this.vectors.delete(id);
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
        // Pequeño empujón a lo del proyecto actual: a igualdad, lo local gana.
        const score = cosine(q, v) + (n.scope === "project" ? 0.02 : 0);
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

  markUsed(ids: string[]) {
    const stmt = this.db.prepare("UPDATE notes SET uses = uses + 1, last_used = ? WHERE id = ?");
    const now = Date.now();
    for (const id of ids) stmt.run(now, id);
  }
}
