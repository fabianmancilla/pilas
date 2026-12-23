/**
 * Almacén de memoria de Pilas (SQLite nativo de Node, `node:sqlite`). Es el ÚNICO que escribe en
 * `memory.db`: las extensiones de cada tarea, la retrospectiva y la ventana (por el ayudante
 * `engine/helpers/memory.ts`) pasan por aquí (docs/UX-MEMORIA.md §16).
 *
 * Capas que viven aquí:
 *   - "lesson"  lección/regla aprendida      → se recupera sola por relevancia (con presupuesto)
 *   - "fact"    dato estable del usuario/PC  → se recupera sola por relevancia (con presupuesto)
 *   - "episode" resumen de una sesión         → solo bajo demanda (memory_search) y en el Historial
 * Alcance: "global" o "project" (clave = raíz git del proyecto).
 * Estado, origen, calificaciones, etiquetas y vigencia: memory-rules.ts. Lo que pasa con cada nota
 * queda en `note_events` (la historia que ves en Memoria).
 *
 * Búsqueda: híbrida, significado + palabras + calificaciones (memory-recall.ts); si el modelo de
 * embeddings no está listo, solo palabras.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { cosine, type Embedder } from "./embedder.ts";
import {
  afterRating,
  cleanText,
  DAY_MS,
  forEngine,
  initialState,
  isState,
  MAX_NOTE_CHARS,
  NOTEBOOK_CAP,
  notebookEligible,
  notebookOrder,
  normalizeTags,
  RECALLABLE,
  recallable,
  SIMILAR_AT,
  TRASH_DAYS,
  type Engine,
  type Origin,
  type State,
  type Verdict,
} from "./memory-rules.ts";
import { approxTokens, fuse, LexicalIndex } from "./memory-recall.ts";
import { citedEvidence, missingEvidence } from "./memory-evidence.ts";
import { saveTrust } from "./memory-taint.ts";

export { approxTokens };

export type Kind = "lesson" | "fact" | "episode";
/** Quién hace un cambio: quien escribe (Origin) o Pilas cuidando la memoria sola (memory-tend.ts). */
export type By = Origin | "pilas";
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
  /** `useful − notUseful` (lo que leía Pilas antes del esquema v2; se mantiene al día). */
  helpful: number;
  state: State;
  /** Quién la escribió: tool (Pilas en una tarea) · retro · user (tú) · import. null = antes del v2. */
  origin: Origin | null;
  useful: number;
  notUseful: number;
  pinned: boolean;
  tags: string[];
  /** Vale hasta (ms): al pasar deja de usarse sola. */
  expiresAt: number | null;
  archivedAt: number | null;
  /** La sacaste del cuaderno de su proyecto (no entra aunque califique). */
  notebookOff: boolean;
  /** Último refuerzo: creada, corregida, «ayudó» o tu confirmación (memory-rules.ts › stale). */
  reinforcedAt: number;
  /** Archivos o carpetas que la sostienen (memory-evidence.ts): si dejan de existir, queda en duda. */
  evidence: string[];
};

export type EventKind = "created" | "edited" | "used" | "rated" | "state" | "scope" | "kind" | "pinned" | "tags" | "expires" | "merged" | "imported" | "notebook" | "evidence";
export type NoteEvent = { id: number; noteId: string; at: number; kind: EventKind; session: string | null; detail: Record<string, unknown> | null };

export type RetroRecord = { sessionFile: string; at: number; model: string; result: unknown };
/** Lo que Pilas propone al cuidar la memoria (memory-tend.ts): nada cambia hasta que lo aplicas. */
/** `merge` · `global` (lo mismo en dos proyectos) · `core` · `lesson`; y de las «para todo» (§25): `scope` (es
 *  de un proyecto), `engine` (de un solo motor), `old` (ya caducó). */
export type SuggestionKind = "merge" | "global" | "core" | "lesson" | "scope" | "engine" | "old";
export type Suggestion = { id: string; at: number; kind: SuggestionKind; notes: string[]; text: string | null; detail: Record<string, unknown> | null; status: "open" | "applied" | "dismissed" };
/** Lo que hace falta para regresar una nota a como estaba. */
export type NoteBefore = Pick<Note, "id" | "text" | "scope" | "project" | "tags" | "state" | "useful" | "notUseful" | "uses">;
export type ImportRecord = { id: string; at: number; title: string; format: string; count: number; source: string | null };

/** `score` = puntaje final (memory-recall.ts › fuse); `cos` y `lex` = sus partes (para medir y explicar). */
export type Hit = Note & { score: number; via: "embeddings" | "palabras"; cos: number | null; lex: number };

export type SaveResult =
  | { status: "saved" | "updated"; note: Note }
  | { status: "similar"; note: Note; score: number };

const EMBED_MODEL_NAME = "embeddinggemma-300m";
/** v2: estados, historia, Papelera (M1) · v3: cuaderno, vigencia, evidencia y sugerencias (M6). */
/** Versión del esquema (`PRAGMA user_version`); al subirla, respaldo `memory.db.antes-v<N>.bak`. */
export const SCHEMA_VERSION = 5;
/** Estados que todavía cuentan como «en la memoria» (todo menos la Papelera). */
const LIVE: readonly State[] = ["pending", "new", "active", "doubt"];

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

const marks = (n: number) => Array.from({ length: n }, () => "?").join(",");

function suggestionRow(r: any): Suggestion {
  let detail: Record<string, unknown> | null = null;
  try {
    detail = r.detail ? JSON.parse(r.detail) : null;
  } catch {
    detail = null;
  }
  return { id: r.id, at: r.at, kind: r.kind, notes: parseList(r.notes), text: r.text ?? null, detail, status: r.status };
}

/** La evidencia que se guarda con una nota (los resúmenes de conversación no llevan). */
function evidenceJson(text: string, kind: Kind, project: string | null): string {
  return JSON.stringify(kind === "episode" ? [] : citedEvidence(text, project));
}

function parseList(s: unknown): string[] {
  if (typeof s !== "string" || !s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** ¿Ya no existe el proceso que tomó el reclamo (`pi-<pid>`, `pilas-<pid>`)? Si no se sabe, no. */
function ownerGone(owner: string): boolean {
  const pid = Number(owner.match(/^(?:pi|pilas)-(\d+)$/)?.[1]);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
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
  readonly path: string;
  private vectors = new Map<string, Float32Array>();
  /** `updated_at` de la nota cuando se tomó su vector: si otro proceso la cambia, se vuelve a leer. */
  private vecAt = new Map<string, number>();
  private readonly embedder: Embedder;
  /** El motor que recuerda en este proceso: no le llegan las notas de otro (memory-rules.ts › forEngine).
   *  Sin él (la ventana, los ayudantes), todas. */
  engine: Engine | undefined;

  constructor(path: string, embedder: Embedder) {
    this.embedder = embedder;
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    // Varios procesos Pi abren esta base a la vez (F2: varias tareas). La espera por el candado vale
    // desde la apertura: con `busy_timeout` después de `journal_mode = WAL`, una base nueva (o en
    // recuperación) respondía «database is locked» y Pi no arrancaba (código 1).
    this.db = new DatabaseSync(path, { timeout: 5000 } as any);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    withBusyRetry(() => this.db.exec("PRAGMA journal_mode = WAL;"));
    this.backupBeforeV2();
    // Esquema y migraciones en UNA transacción con el candado de escritura desde el principio
    // (BEGIN IMMEDIATE sí espera): dos procesos no crean ni agregan columnas a la vez.
    withBusyRetry(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.migrate();
        this.purgeTrash();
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

  /** Antes de pasar una memoria con notas a un esquema nuevo, una copia al lado (una vez por versión). */
  private backupBeforeV2() {
    try {
      const v = (this.db.prepare("PRAGMA user_version").get() as any)?.user_version ?? 0;
      if (v >= SCHEMA_VERSION) return;
      const has = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notes'").get();
      const bak = `${this.path}.antes-v${SCHEMA_VERSION}.bak`;
      if (!has || existsSync(bak)) return;
      this.db.exec(`VACUUM INTO '${bak.replace(/'/g, "''")}'`);
    } catch {
      // Otro proceso la está haciendo, o no se pudo: la migración es aditiva de todos modos.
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
    const add = (name: string, def: string) => {
      if (!cols.includes(name)) this.db.exec(`ALTER TABLE notes ADD COLUMN ${name} ${def}`);
    };
    add("helpful", "INTEGER NOT NULL DEFAULT 0");
    // Esquema v2 (docs/UX-MEMORIA.md §16): todo aditivo, para que una Pilas anterior siga leyendo.
    add("state", "TEXT NOT NULL DEFAULT 'active'");
    add("origin", "TEXT");
    add("useful", "INTEGER NOT NULL DEFAULT 0");
    add("not_useful", "INTEGER NOT NULL DEFAULT 0");
    add("pinned", "INTEGER NOT NULL DEFAULT 0");
    add("tags", "TEXT");
    add("expires_at", "INTEGER");
    add("archived_at", "INTEGER");
    // Esquema v3 (M6, §20): también aditivo.
    add("notebook_off", "INTEGER NOT NULL DEFAULT 0");
    add("reinforced_at", "INTEGER");
    add("evidence", "TEXT");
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
    this.db.exec(`CREATE TABLE IF NOT EXISTS note_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      note_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      session TEXT,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS note_events_note ON note_events(note_id, at);
    CREATE TABLE IF NOT EXISTS imports (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      title TEXT NOT NULL,
      format TEXT NOT NULL,
      count INTEGER NOT NULL,
      source TEXT
    );
    CREATE TABLE IF NOT EXISTS suggestions (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      notes TEXT NOT NULL,
      text TEXT,
      detail TEXT,
      key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS suggestions_key ON suggestions(key);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    -- Esquema v4 (M7, §21): la fricción de cada conversación, para ver lo que se repite entre varias.
    CREATE TABLE IF NOT EXISTS frictions (
      session TEXT NOT NULL,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      project TEXT,
      detail TEXT NOT NULL,
      sig TEXT,
      PRIMARY KEY (session, at, kind)
    );
    CREATE INDEX IF NOT EXISTS frictions_sig ON frictions(sig, at);
    -- Esquema v5 (§24): las retrospectivas que fallaron, hasta que salga una. También la escribe Rust (retro.rs)
    -- cuando el ayudante ni siquiera pudo contestar.
    CREATE TABLE IF NOT EXISTS retro_failures (
      session_file TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      tries INTEGER NOT NULL DEFAULT 1,
      error TEXT NOT NULL
    )`);
    const v = (this.db.prepare("PRAGMA user_version").get() as any)?.user_version ?? 0;
    if (v < 2) {
      // La calificación neta de antes se reparte en los dos contadores.
      this.db.exec("UPDATE notes SET useful = MAX(helpful, 0), not_useful = MAX(-helpful, 0) WHERE useful = 0 AND not_useful = 0 AND helpful != 0");
    }
    if (v < 3) {
      // Último refuerzo: el último «ayudó» o confirmación tuya que conste; si no, el último cambio.
      this.db.exec(`UPDATE notes SET reinforced_at = MAX(updated_at, COALESCE((SELECT MAX(at) FROM note_events e WHERE e.note_id = notes.id
        AND ((e.kind = 'rated' AND json_extract(e.detail, '$.verdict') = 'useful') OR (e.kind = 'state' AND json_extract(e.detail, '$.to') = 'active' AND json_extract(e.detail, '$.by') = 'user'))), 0))
        WHERE reinforced_at IS NULL`);
    }
    if (v < SCHEMA_VERSION) this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  /** Lo que lleva más de TRASH_DAYS en la Papelera se borra de verdad (con su historia). */
  purgeTrash(now = Date.now()): number {
    const old = (this.db.prepare("SELECT id FROM notes WHERE state = 'archived' AND archived_at IS NOT NULL AND archived_at < ?").all(now - TRASH_DAYS * DAY_MS) as any[]).map((r) => r.id as string);
    for (const id of old) {
      this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM note_events WHERE note_id = ?").run(id);
      this.vectors.delete(id);
      this.vecAt.delete(id);
    }
    return old.length;
  }

  private row(r: any): Note {
    let tags: string[] = [];
    if (r.tags) {
      try {
        tags = normalizeTags(JSON.parse(r.tags));
      } catch {
        tags = [];
      }
    }
    const useful = r.useful ?? Math.max(r.helpful ?? 0, 0);
    const notUseful = r.not_useful ?? Math.max(-(r.helpful ?? 0), 0);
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
      helpful: useful - notUseful,
      state: isState(r.state) ? r.state : "active",
      origin: r.origin ?? null,
      useful,
      notUseful,
      pinned: !!r.pinned,
      tags,
      expiresAt: r.expires_at ?? null,
      archivedAt: r.archived_at ?? null,
      notebookOff: !!r.notebook_off,
      // Una Pilas anterior guarda sin esta columna: cuenta su último cambio.
      reinforcedAt: r.reinforced_at ?? r.updated_at,
      evidence: parseList(r.evidence),
    };
  }

  get(id: string): Note | undefined {
    const r = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
    return r ? this.row(r) : undefined;
  }

  /** Notas por tipo que siguen en la memoria (sin la Papelera). */
  count(): Record<Kind, number> {
    const out: Record<Kind, number> = { lesson: 0, fact: 0, episode: 0 };
    for (const r of this.db.prepare("SELECT kind, COUNT(*) AS n FROM notes WHERE state != 'archived' GROUP BY kind").all() as any[]) {
      out[r.kind as Kind] = r.n;
    }
    return out;
  }

  list(limit = 200): Note[] {
    return (this.db.prepare("SELECT * FROM notes WHERE state != 'archived' ORDER BY updated_at DESC LIMIT ?").all(limit) as any[]).map((r) => this.row(r));
  }

  /** Todas, para la ventana (Memoria): con o sin la Papelera. */
  all(opts: { archived?: boolean } = {}): Note[] {
    const sql = opts.archived ? "SELECT * FROM notes ORDER BY updated_at DESC" : "SELECT * FROM notes WHERE state != 'archived' ORDER BY updated_at DESC";
    return (this.db.prepare(sql).all() as any[]).map((r) => this.row(r));
  }

  /** ¿Tiene vector? (las que no, solo se encuentran por palabras). */
  hasVector(id: string): boolean {
    return this.vectors.has(id);
  }

  /** Vectores de varias notas (el mapa y «se parecen»), al día con lo que escribieron otros procesos. */
  vectorsFor(ids: string[]): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const rows = this.db.prepare(`SELECT id, embedding, updated_at FROM notes WHERE id IN (${marks(chunk.length)})`).all(...chunk) as any[];
      for (const r of rows) {
        this.syncVector(r);
        const v = this.vectors.get(r.id);
        if (v) out.set(r.id, v);
      }
    }
    return out;
  }

  /**
   * Notas visibles desde el proyecto actual: globales + las de este proyecto. Por omisión solo las
   * que pueden entrar solas a una tarea (nuevas o activas, sin vencer); `states` cambia eso.
   */
  private visible(project: string | null, kinds: Kind[], states: readonly State[] = RECALLABLE): Note[] {
    const now = Date.now();
    const rows = this.db
      .prepare(`SELECT * FROM notes WHERE kind IN (${marks(kinds.length)}) AND state IN (${marks(states.length)}) AND (scope = 'global' OR project = ?)`)
      .all(...kinds, ...states, project ?? "") as any[];
    for (const r of rows) this.syncVector(r);
    const notes = rows.map((r) => this.row(r));
    // Vencidas: ya no entran solas (sí se ven en Memoria con «venció»).
    const forRecall = states.every((s) => (RECALLABLE as readonly string[]).includes(s));
    return forRecall ? notes.filter((n) => recallable(n, now)) : notes;
  }

  /** Otros procesos (otras tareas, la retrospectiva de Pilas) también guardan y corrigen notas: su
   *  vector se toma de la base cuando la nota es nueva para este proceso o cambió desde que la leyó. */
  private syncVector(r: any) {
    if (this.vecAt.get(r.id) === r.updated_at) return;
    if (r.embedding) this.vectors.set(r.id, fromBlob(r.embedding));
    else {
      const blob = r.embedding === undefined ? (this.db.prepare("SELECT embedding FROM notes WHERE id = ?").get(r.id) as any)?.embedding : null;
      if (blob) this.vectors.set(r.id, fromBlob(blob));
      else this.vectors.delete(r.id);
    }
    this.vecAt.set(r.id, r.updated_at);
  }

  /** ¿Está listo el modelo de embeddings? (espera hasta `waitMs`). */
  canEmbed(waitMs = 3000): Promise<boolean> {
    return this.embedder.ready(waitMs);
  }

  /** Vector de un texto como documento (comparar algo que llega con lo que ya está). */
  embedDocument(text: string): Promise<Float32Array> {
    return this.embedder.embedDocument(text);
  }

  private async embed(text: string): Promise<Float32Array | undefined> {
    return (await this.embedder.ready(15_000)) ? await this.embedder.embedDocument(text) : undefined;
  }

  event(noteId: string, kind: EventKind, detail: Record<string, unknown> | null = null, session: string | null = null, at = Date.now()) {
    this.db.prepare("INSERT INTO note_events (note_id, at, kind, session, detail) VALUES (?, ?, ?, ?, ?)").run(noteId, at, kind, session, detail ? JSON.stringify(detail) : null);
  }

  /** La historia de una nota, la más reciente primero. */
  events(noteId: string, limit = 200): NoteEvent[] {
    return (this.db.prepare("SELECT * FROM note_events WHERE note_id = ? ORDER BY at DESC, id DESC LIMIT ?").all(noteId, limit) as any[]).map((r) => ({
      id: r.id,
      noteId: r.note_id,
      at: r.at,
      kind: r.kind,
      session: r.session ?? null,
      detail: r.detail ? JSON.parse(r.detail) : null,
    }));
  }

  /** Eventos de muchas notas a la vez (la ventana: cuántas veces ayudó y dónde se usó cada una). */
  eventsSince(since: number, kinds?: EventKind[]): NoteEvent[] {
    const rows = kinds?.length
      ? (this.db.prepare(`SELECT * FROM note_events WHERE at >= ? AND kind IN (${marks(kinds.length)}) ORDER BY at DESC`).all(since, ...kinds) as any[])
      : (this.db.prepare("SELECT * FROM note_events WHERE at >= ? ORDER BY at DESC").all(since) as any[]);
    return rows.map((r) => ({ id: r.id, noteId: r.note_id, at: r.at, kind: r.kind, session: r.session ?? null, detail: r.detail ? JSON.parse(r.detail) : null }));
  }

  async save(input: {
    text: string;
    kind: Kind;
    scope: Scope;
    project: string | null;
    source: string | null;
    replaces?: string;
    force?: boolean;
    /** Desde qué coseno contesta «similar» en vez de guardar (por omisión SIMILAR_AT: decide quien escribe). */
    similarAt?: number;
    origin?: Origin;
    state?: State;
    tags?: string[];
    pinned?: boolean;
    expiresAt?: number | null;
    /** Para la historia: en qué conversación pasó (por omisión, `source`). */
    session?: string | null;
    detail?: Record<string, unknown>;
    /**
     * Lo que la conversación leyó de fuera (memory-taint.ts). Lo que se guarda sin ti (Pilas o la
     * retrospectiva) espera tu visto bueno si leyó algo de fuera en lo que no confías o si el texto
     * parece veneno; los resúmenes no.
     */
    external?: string[];
    /** Lo aprobaste tú (aplicar una propuesta): no espera aunque lo haya escrito Pilas. */
    approved?: boolean;
  }): Promise<SaveResult> {
    const text = cleanText(input.text).slice(0, MAX_NOTE_CHARS);
    if (!text) throw new Error("texto vacío");
    const project = input.scope === "project" ? input.project : null;
    const vec = await this.embed(text);
    const now = Date.now();
    const origin: Origin = input.origin ?? "tool";
    const session = input.session === undefined ? input.source : input.session;
    const unattended = !input.approved && (origin === "tool" || origin === "retro") && input.kind !== "episode";
    const trust = unattended ? saveTrust(text, this.untrusted(input.external ?? [])) : { pending: false };
    const detail = trust.pending ? { ...input.detail, ...trust.detail } : input.detail;

    if (input.replaces) {
      const old = this.get(input.replaces);
      if (!old) throw new Error(`no existe la nota ${input.replaces}`);
      this.db
        .prepare(
          "UPDATE notes SET text = ?, kind = ?, scope = ?, project = ?, source = COALESCE(?, source), updated_at = ?, reinforced_at = ?, embedding = ?, embed_model = ?, evidence = ? WHERE id = ?",
        )
        .run(text, input.kind, input.scope, project, input.source, now, now, vec ? toBlob(vec) : null, vec ? EMBED_MODEL_NAME : null, evidenceJson(text, input.kind, project), old.id);
      if (trust.pending && old.state !== "pending") {
        // Lo corrigió una conversación que leyó algo de fuera: la nueva versión espera tu visto bueno.
        this.setStateRow(old.id, "pending", now);
        this.event(old.id, "state", { from: old.state, to: "pending", by: origin, ...trust.detail }, session ?? null, now);
      } else if (old.state === "archived" || old.state === "doubt") this.setStateRow(old.id, initialState(origin), now);
      if (vec) this.vectors.set(old.id, vec);
      else this.vectors.delete(old.id);
      this.vecAt.set(old.id, now);
      if (old.text !== text) this.event(old.id, "edited", { before: old.text, by: origin, ...detail }, session ?? null, now);
      return { status: "updated", note: this.get(old.id)! };
    }

    if (vec && !input.force) {
      let best: { id: string; score: number } | undefined;
      for (const n of this.visible(input.project, [input.kind], LIVE)) {
        const v = this.vectors.get(n.id);
        if (!v) continue;
        const s = cosine(vec, v);
        if (!best || s > best.score) best = { id: n.id, score: s };
      }
      if (best && best.score >= (input.similarAt ?? SIMILAR_AT)) {
        return { status: "similar", note: this.get(best.id)!, score: best.score };
      }
    }

    const id = newId();
    const state = trust.pending ? "pending" : (input.state ?? (input.kind === "episode" ? "active" : initialState(origin)));
    const tags = normalizeTags(input.tags ?? []);
    this.db
      .prepare(
        `INSERT INTO notes (id, kind, scope, project, text, source, created_at, updated_at, reinforced_at, embedding, embed_model, state, origin, pinned, tags, expires_at, evidence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.kind,
        input.scope,
        project,
        text,
        input.source,
        now,
        now,
        now,
        vec ? toBlob(vec) : null,
        vec ? EMBED_MODEL_NAME : null,
        state,
        origin,
        input.pinned ? 1 : 0,
        tags.length ? JSON.stringify(tags) : null,
        input.expiresAt ?? null,
        evidenceJson(text, input.kind, project),
      );
    if (vec) this.vectors.set(id, vec);
    this.vecAt.set(id, now);
    this.event(id, origin === "import" ? "imported" : "created", { origin, state, ...detail }, session ?? null, now);
    return { status: "saved", note: this.get(id)! };
  }

  /** Cambios desde la ventana (o un ayudante). Solo lo que venga en `patch`; cada cambio deja su evento. */
  async update(
    id: string,
    patch: { text?: string; kind?: Kind; scope?: Scope; project?: string | null; tags?: string[]; pinned?: boolean; expiresAt?: number | null; notebookOff?: boolean },
    by: Origin = "user",
  ): Promise<Note> {
    const old = this.get(id);
    if (!old) throw new Error(`la nota ${id} ya no existe`);
    const now = Date.now();
    const sets: string[] = [];
    const args: any[] = [];
    const set = (sql: string, v: any) => {
      sets.push(sql);
      args.push(v);
    };
    if (patch.text !== undefined) {
      const text = cleanText(patch.text).slice(0, MAX_NOTE_CHARS);
      if (!text) throw new Error("texto vacío");
      if (text !== old.text) {
        const vec = await this.embed(text);
        set("text = ?", text);
        set("reinforced_at = ?", now);
        set("embedding = ?", vec ? toBlob(vec) : null);
        set("embed_model = ?", vec ? EMBED_MODEL_NAME : null);
        if (vec) this.vectors.set(id, vec);
        else this.vectors.delete(id);
        this.event(id, "edited", { before: old.text, by }, null, now);
      }
    }
    if (patch.kind && patch.kind !== old.kind) {
      set("kind = ?", patch.kind);
      this.event(id, "kind", { from: old.kind, to: patch.kind, by }, null, now);
    }
    if (patch.scope && (patch.scope !== old.scope || (patch.scope === "project" && patch.project !== undefined && patch.project !== old.project))) {
      const project = patch.scope === "project" ? (patch.project ?? old.project) : null;
      if (patch.scope === "project" && !project) throw new Error("falta el proyecto");
      set("scope = ?", patch.scope);
      set("project = ?", project);
      this.event(id, "scope", { from: old.scope === "project" ? old.project : null, to: project, by }, null, now);
    }
    if (patch.tags !== undefined) {
      const tags = normalizeTags(patch.tags);
      if (JSON.stringify(tags) !== JSON.stringify(old.tags)) {
        set("tags = ?", tags.length ? JSON.stringify(tags) : null);
        this.event(id, "tags", { from: old.tags, to: tags, by }, null, now);
      }
    }
    if (patch.pinned !== undefined && patch.pinned !== old.pinned) {
      set("pinned = ?", patch.pinned ? 1 : 0);
      if (patch.pinned) set("reinforced_at = ?", now);
      this.event(id, "pinned", { to: patch.pinned, by }, null, now);
      // Fijarla es confirmarla.
      if (patch.pinned && (old.state === "new" || old.state === "pending" || old.state === "doubt")) {
        set("state = ?", "active");
        this.event(id, "state", { from: old.state, to: "active", by }, null, now);
      }
    }
    if (patch.notebookOff !== undefined && patch.notebookOff !== old.notebookOff) {
      set("notebook_off = ?", patch.notebookOff ? 1 : 0);
      this.event(id, "notebook", { to: !patch.notebookOff, by }, null, now);
    }
    if (patch.expiresAt !== undefined && patch.expiresAt !== old.expiresAt) {
      set("expires_at = ?", patch.expiresAt);
      this.event(id, "expires", { from: old.expiresAt, to: patch.expiresAt, by }, null, now);
    }
    if (!sets.length) return old;
    if (patch.text !== undefined || patch.scope !== undefined || patch.project !== undefined) {
      const after = { text: patch.text !== undefined ? cleanText(patch.text).slice(0, MAX_NOTE_CHARS) : old.text, scope: patch.scope ?? old.scope };
      const project = after.scope === "project" ? (patch.project ?? old.project) : null;
      set("evidence = ?", evidenceJson(after.text, patch.kind ?? old.kind, project));
    }
    set("updated_at = ?", now);
    this.db.prepare(`UPDATE notes SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
    this.vecAt.set(id, now);
    return this.get(id)!;
  }

  private setStateRow(id: string, state: State, now: number) {
    this.db.prepare("UPDATE notes SET state = ?, archived_at = ?, updated_at = ? WHERE id = ?").run(state, state === "archived" ? now : null, now, id);
    this.vecAt.set(id, now);
  }

  /** Cambia el estado de varias notas (confirmar, poner en duda, archivar, restaurar). Devuelve las que cambiaron. */
  setState(ids: string[], state: State, opts: { by?: By; session?: string | null; reason?: string; detail?: Record<string, unknown> } = {}): string[] {
    const now = Date.now();
    const changed: string[] = [];
    for (const id of ids) {
      const n = this.get(id);
      if (!n || n.state === state) continue;
      this.setStateRow(id, state, now);
      // Tu confirmación (o que la regreses) cuenta como refuerzo.
      if (state === "active" && (opts.by ?? "user") === "user") this.db.prepare("UPDATE notes SET reinforced_at = ? WHERE id = ?").run(now, id);
      this.event(id, "state", { from: n.state, to: state, by: opts.by ?? "user", ...(opts.reason ? { reason: opts.reason } : {}), ...opts.detail }, opts.session ?? null, now);
      changed.push(id);
    }
    return changed;
  }

  /** A la Papelera (30 días). Lo que pedía «borrar» ahora archiva: siempre se puede regresar. */
  archive(ids: string[], opts: { by?: By; session?: string | null; reason?: string } = {}): string[] {
    return this.setState(ids, "archived", opts);
  }

  /** De la Papelera (o de en duda) a activa. */
  restore(ids: string[], opts: { by?: By } = {}): string[] {
    return this.setState(ids, "active", opts);
  }

  /**
   * Une varias notas en una (la más vieja se queda con el texto nuevo, las etiquetas de todas y sus
   * contadores; las demás van a la Papelera con un evento «merged» que dice a cuál se unieron).
   */
  async merge(ids: string[], text: string, by: Origin = "user"): Promise<Note> {
    const notes = [...new Set(ids)].map((id) => this.get(id)).filter((n): n is Note => !!n && n.state !== "archived");
    if (notes.length < 2) throw new Error("hacen falta dos notas o más");
    notes.sort((a, b) => a.createdAt - b.createdAt);
    const [target, ...rest] = notes;
    const tags = normalizeTags(notes.flatMap((n) => n.tags));
    await this.update(target.id, { text, tags }, by);
    const add = rest.reduce((acc, n) => ({ useful: acc.useful + n.useful, notUseful: acc.notUseful + n.notUseful, uses: acc.uses + n.uses }), { useful: 0, notUseful: 0, uses: 0 });
    this.db
      .prepare("UPDATE notes SET useful = useful + ?, not_useful = not_useful + ?, helpful = helpful + ?, uses = uses + ? WHERE id = ?")
      .run(add.useful, add.notUseful, add.useful - add.notUseful, add.uses, target.id);
    const now = Date.now();
    for (const n of rest) {
      this.setStateRow(n.id, "archived", now);
      this.event(n.id, "merged", { into: target.id, by }, null, now);
    }
    this.event(target.id, "merged", { from: rest.map((n) => n.id), texts: rest.map((n) => n.text), by }, null, now);
    return this.get(target.id)!;
  }

  /** Borra de verdad (vaciar la Papelera, pruebas). Para «olvidar» se usa `archive`. */
  forget(id: string): Note | undefined {
    const note = this.get(id);
    if (!note) return undefined;
    this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM note_events WHERE note_id = ?").run(id);
    this.vectors.delete(id);
    this.vecAt.delete(id);
    return note;
  }

  /**
   * El cuaderno de un proyecto (memory-rules.ts › notebookEligible): lo que entra, en orden, hasta el
   * tope de tokens; `left` = lo que califica pero no cabe. Lo que se apoya en archivos que ya no
   * existen queda fuera y en duda (`usable`), justo antes de usarlo.
   */
  notebook(project: string | null, opts: { cap?: number; engine?: Engine } = {}): { notes: Note[]; left: Note[]; tokens: number; cap: number } {
    const cap = opts.cap ?? NOTEBOOK_CAP;
    if (!project) return { notes: [], left: [], tokens: 0, cap };
    const now = Date.now();
    const rows = this.db.prepare("SELECT * FROM notes WHERE scope = 'project' AND project = ? AND kind != 'episode' AND state IN ('new', 'active')").all(project) as any[];
    const candidates = this.usable(rows.map((r) => this.row(r)).filter((n) => notebookEligible(n, now) && forEngine(n, opts.engine ?? this.engine))).sort(notebookOrder);
    const notes: Note[] = [];
    const left: Note[] = [];
    let tokens = 0;
    for (const n of candidates) {
      const cost = approxTokens(n.text) + 4;
      if (tokens + cost > cap) left.push(n);
      else {
        notes.push(n);
        tokens += cost;
      }
    }
    return { notes, left, tokens, cap };
  }

  /**
   * Evidencia verificada justo antes de usar (técnica 8): devuelve las que siguen en pie; las que
   * citan archivos que ya no existen pasan a «en duda» con el motivo y no se usan.
   */
  usable<T extends Note>(notes: T[], session: string | null = null): T[] {
    const out: T[] = [];
    for (const n of notes) {
      const missing = n.evidence.length ? missingEvidence(n) : [];
      if (!missing.length) out.push(n);
      else if (n.state !== "doubt" && n.state !== "archived") this.setState([n.id], "doubt", { by: "pilas", session, reason: "evidence", detail: { missing } });
    }
    return out;
  }

  /** Guarda la evidencia de una nota (la pone al día el cuidado de la memoria para notas de antes). */
  setEvidence(id: string, paths: string[]) {
    this.db.prepare("UPDATE notes SET evidence = ? WHERE id = ?").run(JSON.stringify(paths), id);
    if (paths.length) this.event(id, "evidence", { paths, by: "pilas" });
  }

  /** Notas a las que todavía no se les buscó evidencia (de antes del esquema v3 o de una Pilas anterior). */
  withoutEvidence(): Note[] {
    return (this.db.prepare("SELECT * FROM notes WHERE evidence IS NULL AND kind != 'episode' AND state != 'archived'").all() as any[]).map((r) => this.row(r));
  }

  // ── Sugerencias (memory-tend.ts) y datos sueltos ──

  /** Propone algo; si ya se propuso lo mismo (misma `key`, abierta o resuelta), no lo repite. */
  suggest(s: { kind: SuggestionKind; notes: string[]; text: string | null; detail?: Record<string, unknown>; key: string }): Suggestion | undefined {
    if (this.db.prepare("SELECT 1 FROM suggestions WHERE key = ?").get(s.key)) return undefined;
    const id = newId();
    this.db
      .prepare("INSERT INTO suggestions (id, at, kind, notes, text, detail, key) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, Date.now(), s.kind, JSON.stringify(s.notes), s.text, s.detail ? JSON.stringify(s.detail) : null, s.key);
    return this.suggestion(id);
  }

  hasSuggestion(key: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM suggestions WHERE key = ?").get(key);
  }

  suggestion(id: string): Suggestion | undefined {
    const r = this.db.prepare("SELECT * FROM suggestions WHERE id = ?").get(id) as any;
    return r ? suggestionRow(r) : undefined;
  }

  suggestions(status: Suggestion["status"] = "open"): Suggestion[] {
    return (this.db.prepare("SELECT * FROM suggestions WHERE status = ? ORDER BY at DESC").all(status) as any[]).map(suggestionRow);
  }

  resolveSuggestion(id: string, status: "applied" | "dismissed", detail?: Record<string, unknown>) {
    this.db.prepare("UPDATE suggestions SET status = ?, resolved_at = ?, detail = COALESCE(?, detail) WHERE id = ?").run(status, Date.now(), detail ? JSON.stringify(detail) : null, id);
  }

  /** Deshacer: vuelve a esperar tu decisión. */
  reopenSuggestion(id: string, detail: Record<string, unknown> | null) {
    this.db.prepare("UPDATE suggestions SET status = 'open', resolved_at = NULL, detail = ? WHERE id = ?").run(detail ? JSON.stringify(detail) : null, id);
  }

  /** Quita una propuesta que nadie contestó y ya no corresponde (se puede volver a proponer). */
  dropSuggestion(id: string) {
    this.db.prepare("DELETE FROM suggestions WHERE id = ? AND status = 'open'").run(id);
  }

  /** Regresa una nota a como estaba (deshacer una propuesta): texto, dónde vale, etiquetas, estado y cuentas. */
  async putBack(was: NoteBefore): Promise<void> {
    const n = this.get(was.id);
    if (!n) return;
    await this.update(n.id, { text: was.text, scope: was.scope, project: was.project, tags: was.tags }, "user");
    this.setState([n.id], was.state, { by: "user", reason: "undo" });
    this.db.prepare("UPDATE notes SET useful = ?, not_useful = ?, helpful = ?, uses = ? WHERE id = ?").run(was.useful, was.notUseful, was.useful - was.notUseful, was.uses, n.id);
  }

  meta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as any)?.value ?? undefined;
  }

  setMeta(key: string, value: string) {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ── Confianza en fuentes de fuera (M7, memory-taint.ts) ──

  /** Lo que confías: sitios y fuentes cuyo contenido no hace esperar lo que se guarde. */
  trustedSources(): string[] {
    try {
      const v = JSON.parse(this.meta("trusted.sources") ?? "[]");
      return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
    } catch {
      return [];
    }
  }

  /** Las que no son de confianza (un sitio de confianza cubre sus subdominios: docs.github.com ⊂ github.com). */
  untrusted(sources: string[]): string[] {
    const t = this.trustedSources();
    return sources.filter((s) => !t.some((x) => s === x || s.endsWith(`.${x}`)));
  }

  setTrusted(sources: string[], trusted: boolean) {
    const now = new Set(this.trustedSources());
    for (const s of sources) trusted ? now.add(s) : now.delete(s);
    this.setMeta("trusted.sources", JSON.stringify([...now].sort()));
  }

  /**
   * Lo que esperaba tu visto bueno SOLO por lo que leyó de fuera y ya todo es de confianza: se usa
   * desde ya (lo decidiste tú al confiar). Lo que además parecía veneno sigue esperando.
   */
  approveTrusted(): string[] {
    const ids: string[] = [];
    for (const n of this.all()) {
      if (n.state !== "pending") continue;
      const why = this.pendingWhy(n.id);
      if (why?.reason !== "external" || (Array.isArray(why.flags) && why.flags.length)) continue;
      const sources = Array.isArray(why.sources) ? why.sources.filter((s): s is string => typeof s === "string") : [];
      if (!this.untrusted(sources).length) ids.push(n.id);
    }
    if (ids.length) this.setState(ids, "active", { by: "user", reason: "trusted" });
    return ids;
  }

  /** Por qué espera tu visto bueno una nota (el último cambio que la dejó en espera). */
  pendingWhy(id: string): Record<string, unknown> | null {
    const r = this.db
      .prepare("SELECT detail FROM note_events WHERE note_id = ? AND (kind IN ('created', 'imported') OR (kind = 'state' AND json_extract(detail, '$.to') = 'pending')) ORDER BY at DESC, id DESC LIMIT 1")
      .get(id) as any;
    try {
      return r?.detail ? JSON.parse(r.detail) : null;
    } catch {
      return null;
    }
  }

  // ── Fricción entre conversaciones (técnica 13) ──

  addFrictions(rows: Array<{ session: string; at: number; kind: string; project: string | null; detail: string; sig: string | null }>): number {
    const st = this.db.prepare("INSERT OR IGNORE INTO frictions (session, at, kind, project, detail, sig) VALUES (?, ?, ?, ?, ?, ?)");
    let n = 0;
    for (const r of rows) n += Number(st.run(r.session, r.at, r.kind, r.project, r.detail.slice(0, 600), r.sig).changes);
    return n;
  }

  frictionsSince(since: number): Array<{ session: string; at: number; kind: string; project: string | null; detail: string; sig: string | null }> {
    return this.db.prepare("SELECT session, at, kind, project, detail, sig FROM frictions WHERE at >= ? ORDER BY at").all(since) as any[];
  }

  /** Desde cuándo está en duda (su último cambio a «en duda»; si no consta, su último cambio). */
  doubtSince(n: Note): number {
    const r = this.db.prepare("SELECT MAX(at) AS at FROM note_events WHERE note_id = ? AND kind = 'state' AND json_extract(detail, '$.to') = 'doubt'").get(n.id) as any;
    return r?.at ?? n.updatedAt;
  }

  /** Calcula embeddings pendientes (notas guardadas mientras el modelo no estaba listo). */
  async backfill(): Promise<number> {
    const rows = this.db.prepare("SELECT id, text FROM notes WHERE embedding IS NULL AND state != 'archived'").all() as any[];
    for (const r of rows) {
      const vec = await this.embedder.embedDocument(r.text);
      this.db.prepare("UPDATE notes SET embedding = ?, embed_model = ? WHERE id = ?").run(toBlob(vec), EMBED_MODEL_NAME, r.id);
      this.vectors.set(r.id, vec);
    }
    return rows.length;
  }

  /**
   * Búsqueda híbrida si el modelo de embeddings está listo (espera hasta `waitMs`); si no, solo
   * palabras. Por omisión solo lo que puede entrar solo a una tarea; `states` amplía (la
   * retrospectiva, la ventana). Qué entra de verdad a un turno lo decide `pickRecall`. Las notas de otro
   * motor no salen (`engine`: para quién se busca, si no es para el de este proceso).
   */
  async search(query: string, opts: { project: string | null; kinds: Kind[]; limit: number; waitMs?: number; states?: readonly State[]; words?: string; engine?: Engine }): Promise<Hit[]> {
    const pool = this.visible(opts.project, opts.kinds, opts.states ?? RECALLABLE).filter((n) => forEngine(n, opts.engine ?? this.engine));
    return this.rank(query, pool, opts.limit, opts.waitMs, opts.words);
  }

  /** Igual que `search`, sobre las notas que digas (la ventana busca en todas sus notas). `words`: de dónde
   *  salen las palabras si no es de `query` (el mensaje solo, cuando `query` lleva además su contexto). */
  async rank(query: string, pool: Note[], limit: number, waitMs = 3000, words = query): Promise<Hit[]> {
    if (!pool.length) return [];
    // `pool` ya es lo visible desde aquí: global + este proyecto (o lo que la ventana pida).
    const lex = new LexicalIndex(pool).coverage(words);
    const hits: Hit[] = [];
    if (await this.embedder.ready(waitMs)) {
      const q = await this.embedder.embedQuery(query);
      const vecs = this.vectorsFor(pool.filter((n) => !this.vectors.has(n.id)).map((n) => n.id));
      for (const n of pool) {
        const v = this.vectors.get(n.id) ?? vecs.get(n.id);
        if (!v) continue; // sin vector todavía: Memoria ofrece «calcular ya» (backfill)
        const cos = cosine(q, v);
        const l = lex.get(n.id) ?? 0;
        hits.push({ ...n, cos, lex: l, score: fuse({ cos, lex: l, project: n.scope === "project", useful: n.useful, notUseful: n.notUseful }), via: "embeddings" });
      }
    } else {
      for (const n of pool) {
        const l = lex.get(n.id) ?? 0;
        if (l <= 0) continue;
        hits.push({ ...n, cos: null, lex: l, score: fuse({ cos: null, lex: l, project: n.scope === "project", useful: n.useful, notUseful: n.notUseful }), via: "palabras" });
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** Califica una nota que se usó (retrospectiva, o tú desde la tarea). Devuelve su estado nuevo. */
  judge(id: string, verdict: Verdict, opts: { session?: string | null; by?: By; reason?: string } = {}): State | "missing" {
    const n = this.get(id);
    if (!n) return "missing";
    const r = afterRating(n, verdict);
    const now = Date.now();
    this.db
      .prepare("UPDATE notes SET useful = ?, not_useful = ?, helpful = ?, state = ?, archived_at = CASE WHEN ? = 'archived' THEN archived_at ELSE NULL END WHERE id = ?")
      .run(r.useful, r.notUseful, r.useful - r.notUseful, r.state, r.state, id);
    if (verdict === "useful") this.db.prepare("UPDATE notes SET reinforced_at = ? WHERE id = ?").run(now, id);
    this.event(id, "rated", { verdict, by: opts.by ?? "retro", ...(opts.reason ? { reason: opts.reason } : {}) }, opts.session ?? null, now);
    if (r.state !== n.state) this.event(id, "state", { from: n.state, to: r.state, by: opts.by ?? "retro", reason: verdict }, opts.session ?? null, now);
    return r.state;
  }

  /** Compatibilidad: +1 = «ayudó», −1 = «no venía al caso». Ya no borra: a lo más, en duda. */
  rate(id: string, delta: number): "kept" | "doubt" | "missing" {
    const s = this.judge(id, delta > 0 ? "useful" : "irrelevant");
    return s === "missing" ? "missing" : s === "doubt" ? "doubt" : "kept";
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
   * proceso que murió: se puede retomar (antes, si se ve que su proceso ya no está: Pilas se cerró a
   * media retrospectiva). Devuelve si quedó para `owner`.
   */
  claimRetro(sessionFile: string, owner: string, ttlMs = 15 * 60_000): boolean {
    const now = Date.now();
    return withBusyRetry(() => {
      const held = (this.db.prepare("SELECT owner FROM retro_claims WHERE session_file = ?").get(sessionFile) as any)?.owner;
      if (held && held !== owner && ownerGone(held)) this.db.prepare("DELETE FROM retro_claims WHERE session_file = ? AND owner = ?").run(sessionFile, held);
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

  /** Lo último que dejó la retrospectiva de una sesión (también si se omitió). */
  retro(sessionFile: string): RetroRecord | undefined {
    const r = this.db.prepare("SELECT * FROM retros WHERE session_file = ?").get(sessionFile) as any;
    if (!r) return undefined;
    let result: unknown = null;
    try {
      result = JSON.parse(r.result ?? "null");
    } catch {
      /* dañado: como si no dijera nada */
    }
    return { sessionFile: r.session_file, at: r.at, model: r.model, result };
  }

  /** La retrospectiva de esta sesión falló: queda dicho hasta que salga una. */
  failRetro(sessionFile: string, error: string) {
    withBusyRetry(() =>
      this.db
        .prepare("INSERT INTO retro_failures (session_file, at, tries, error) VALUES (?, ?, 1, ?) ON CONFLICT(session_file) DO UPDATE SET at = excluded.at, tries = tries + 1, error = excluded.error")
        .run(sessionFile, Date.now(), error.slice(0, 500)),
    );
  }

  /** Las que siguen sin salir, la más reciente primero. */
  retroFailures(): Array<{ sessionFile: string; at: number; tries: number; error: string }> {
    return (this.db.prepare("SELECT * FROM retro_failures ORDER BY at DESC LIMIT 50").all() as any[]).map((r) => ({ sessionFile: r.session_file, at: r.at, tries: r.tries, error: r.error }));
  }

  saveRetro(r: RetroRecord) {
    this.db.prepare("DELETE FROM retro_failures WHERE session_file = ?").run(r.sessionFile);
    this.db
      .prepare("INSERT OR REPLACE INTO retros (session_file, at, model, result) VALUES (?, ?, ?, ?)")
      .run(r.sessionFile, r.at, r.model, JSON.stringify(r.result));
  }

  lastRetro(): RetroRecord | undefined {
    // La más reciente que sí corrió (las omitidas se guardan con model "-").
    const r = this.db.prepare("SELECT * FROM retros WHERE model IS NOT '-' ORDER BY at DESC LIMIT 1").get() as any;
    return r ? { sessionFile: r.session_file, at: r.at, model: r.model, result: JSON.parse(r.result ?? "null") } : undefined;
  }

  /** Retrospectivas que sí corrieron, las más recientes primero (Memoria › Cómo lo aprendió). */
  retros(limit = 100): RetroRecord[] {
    return (this.db.prepare("SELECT * FROM retros WHERE model IS NOT '-' ORDER BY at DESC LIMIT ?").all(limit) as any[]).map((r) => {
      let result: unknown = null;
      try {
        result = JSON.parse(r.result ?? "null");
      } catch {
        result = null;
      }
      return { sessionFile: r.session_file, at: r.at, model: r.model, result };
    });
  }

  /** Cuántas conversaciones quedaron sin retrospectiva por ser cortas o de subagente. */
  skippedRetros(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM retros WHERE model IS '-'").get() as any)?.n ?? 0;
  }

  recordImport(r: ImportRecord) {
    this.db.prepare("INSERT OR REPLACE INTO imports (id, at, title, format, count, source) VALUES (?, ?, ?, ?, ?, ?)").run(r.id, r.at, r.title, r.format, r.count, r.source);
  }

  imports(limit = 100): ImportRecord[] {
    return (this.db.prepare("SELECT * FROM imports ORDER BY at DESC LIMIT ?").all(limit) as any[]).map((r) => ({ id: r.id, at: r.at, title: r.title, format: r.format, count: r.count, source: r.source ?? null }));
  }

  /** Notas que entraron con una importación (para deshacerla). */
  importedBy(importId: string): string[] {
    return (this.db.prepare("SELECT DISTINCT note_id FROM note_events WHERE kind = 'imported' AND json_extract(detail, '$.import') = ?").all(importId) as any[]).map((r) => r.note_id);
  }

  /** Se usó en un turno (o en la tarea de un subagente): suma y deja rastro en su historia. */
  markUsed(ids: string[], session: string | null = null) {
    const stmt = this.db.prepare("UPDATE notes SET uses = uses + 1, last_used = ? WHERE id = ?");
    const now = Date.now();
    for (const id of ids) {
      stmt.run(now, id);
      this.event(id, "used", null, session, now);
    }
  }
}
