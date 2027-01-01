/**
 * Memoria › Lo que sabe › De Claude Code (docs/UX-MEMORIA.md §23): lo que Claude Code aprendió por su cuenta en las
 * carpetas de tus proyectos, que Pilas les da a todos los motores. Se busca y se lee completo; no se edita: esa
 * memoria es de Claude Code y también se usa fuera de Pilas.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, cantRead, Empty, Icon, IconButton, Select, useRetry, glide } from "../ui";
import { fmtAgo } from "../components/ui";
import { Markdown } from "../components/Markdown";
import { memoryClaude, memoryClaudeNote, memoryClaudeSearch, useMemoryStamp, type ClaudeFolder, type ClaudeNote, type MemClaude, type MemOverview } from "../work/memory";
import { normKey, plain } from "./memoryText";

export type ClaudeState = { data: MemClaude | null; error: string | null; retry: () => void };

/** Lo de Claude Code, aparte de la memoria de Pilas: si falla, lo demás se sigue viendo. */
export function useClaudeNotes(): ClaudeState {
  const stamp = useMemoryStamp();
  const [data, setData] = useState<MemClaude | null>(null);
  const { error, setError, n, retry } = useRetry();
  useEffect(() => {
    let alive = true;
    memoryClaude().then(
      (d) => alive && (setData(d), setError(null)),
      (e) => alive && setError(cantRead("las notas de Claude Code", e)),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp, n]);
  return { data, error, retry };
}

/** Las carpetas de Claude Code que tocan a un alcance: todas, las de un proyecto, o ninguna. */
export function claudeFolders(claude: MemClaude | null, data: MemOverview | null, scope: string): ClaudeFolder[] {
  if (!claude || scope === "global" || scope === "trash") return [];
  const all = claude.folders.filter((f) => f.notes.length || f.hidden);
  if (scope === "all") return all;
  const ids = new Set((data?.projects ?? []).filter((p) => normKey(p.key) === normKey(scope)).map((p) => p.id));
  const dirs = new Set(claude.projects.filter((p) => ids.has(p.id)).flatMap((p) => p.dirs));
  return all.filter((f) => dirs.has(f.dir));
}

export const claudeCount = (folders: ClaudeFolder[]) => folders.reduce((n, f) => n + f.notes.length, 0);

/** Las que contienen lo que buscas, en su texto o en su nombre. */
export function claudeMatches(folders: ClaudeFolder[], query: string): ClaudeNote[] {
  const q = plain(query.trim());
  const all = folders.flatMap((f) => f.notes);
  return q.length < 2 ? all : all.filter((n) => plain(`${n.title} ${n.text}`).includes(q));
}

type Sort = "recent" | "name";

export function ClaudeList({ folders, error, onRetry, query, onQuery, onFound, openId }: { folders: ClaudeFolder[]; error: string | null; onRetry: () => void; query: string; onQuery: (q: string) => void; /** Cuántas quedaron a la vista, con las que se parecen. */ onFound: (n: number) => void; openId?: string }) {
  const [from, setFrom] = useState("");
  const [sort, setSort] = useState<Sort>("recent");
  const [open, setOpen] = useState<string | null>(openId ?? null);
  const [limit, setLimit] = useState(60);
  const [hits, setHits] = useState<string[] | null>(null);
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    if (openId) setOpen(openId);
  }, [openId]);
  // Cambió el proyecto: el repositorio elegido puede ya no estar.
  const repo = folders.some((f) => f.dir === from) ? from : "";
  // Por palabras al instante y, tras una pausa, por lo que significa.
  useEffect(() => {
    const q = query.trim();
    setHits(null);
    setSearching(q.length >= 3);
    if (q.length < 3) return;
    let alive = true;
    const t = setTimeout(() => {
      memoryClaudeSearch(q).then(
        (r) => alive && (setHits(r.hits), setSearching(false)),
        () => alive && setSearching(false),
      );
    }, 350);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [query]);

  const shown = useMemo(() => (repo ? folders.filter((f) => f.dir === repo) : folders), [folders, repo]);
  const list = useMemo(() => {
    const cmp = sort === "name" ? (a: ClaudeNote, b: ClaudeNote) => a.title.localeCompare(b.title) : (a: ClaudeNote, b: ClaudeNote) => b.updatedAt - a.updatedAt;
    const words = claudeMatches(shown, query).sort(cmp);
    const taken = new Set(words.map((n) => n.id));
    const byId = new Map(shown.flatMap((f) => f.notes).map((n) => [n.id, n]));
    return [...words, ...(hits ?? []).filter((id) => !taken.has(id)).flatMap((id) => byId.get(id) ?? [])];
  }, [shown, query, sort, hits]);
  useEffect(() => onFound(list.length), [list.length, onFound]);
  const hidden = shown.reduce((n, f) => n + f.hidden, 0);
  // La que abriste desde una conversación puede estar más abajo de lo que se pinta.
  const until = Math.max(limit, open ? list.findIndex((n) => n.id === open) + 1 : 0);

  return (
    <>
      <p className="mm-hint">
        Lo que Claude Code apuntó por su cuenta en tus carpetas. Todos los modelos lo consultan al contestar; aquí solo se lee.
        {hidden > 0 && ` ${hidden === 1 ? "Una nota no se muestra porque parece" : `${hidden} notas no se muestran porque parecen`} traer una contraseña o una llave.`}
      </p>
      {error && <Empty line error={error} onRetry={onRetry} />}
      <div className="mm-tools">
        <div className="mm-search">
          <Icon name="search" small />
          <input className="well" value={query} onChange={(e) => onQuery(e.target.value)} placeholder="Buscar por palabras o por lo que significa…" aria-label="Buscar en lo de Claude Code" />
          {searching && <span className="spin" aria-hidden="true" />}
        </div>
        {folders.length > 1 && (
          <Select
            size="sm"
            variant="quiet"
            ariaLabel="Repositorio"
            value={repo || "*"}
            onChange={(v) => setFrom(v === "*" ? "" : v)}
            below
            options={[{ value: "*", label: "Todas las carpetas" }, ...folders.map((f) => ({ value: f.dir, label: `${f.name} · ${f.notes.length}`, icon: "folder" as const }))]}
          />
        )}
        <Select
          size="sm"
          variant="quiet"
          ariaLabel="Orden"
          value={sort}
          onChange={setSort}
          below
          options={[
            { value: "recent", label: "Recientes" },
            { value: "name", label: "Por nombre" },
          ]}
        />
      </div>
      {list.length === 0 ? (
        <p className="mm-empty">{query.trim() ? (searching ? "Buscando…" : "Nada coincide.") : "Claude Code no ha apuntado nada aquí."}</p>
      ) : (
        <div className="mm-list">
          {list.slice(0, until).map((n) => (open === n.id ? <ClaudeCard key={n.id} n={n} onClose={() => setOpen(null)} /> : <ClaudeRow key={n.id} n={n} showFrom={shown.length > 1} onOpen={() => setOpen(n.id)} />))}
          {list.length > until && (
            <button type="button" className="linkbtn mm-more" onClick={() => setLimit(until + 200)}>
              ver {Math.min(200, list.length - until)} más de {list.length}
            </button>
          )}
        </div>
      )}
    </>
  );
}

function ClaudeRow({ n, showFrom, onOpen }: { n: ClaudeNote; showFrom: boolean; onOpen: () => void }) {
  return (
    <div className="mm-row" data-note={n.id}>
      <button type="button" className="mm-row-main" onClick={onOpen}>
        <span className="mm-row-text">{n.text}</span>
        {showFrom && <span className="mm-row-meta">{n.from}</span>}
      </button>
      <span className="mm-row-when" title={new Date(n.updatedAt).toLocaleString("es-MX")}>
        {fmtAgo(n.updatedAt)}
      </span>
    </div>
  );
}

function ClaudeCard({ n, onClose }: { n: ClaudeNote; onClose: () => void }) {
  const [body, setBody] = useState<string | null>(null);
  const { error, setError, n: again, retry } = useRetry();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    memoryClaudeNote(n.path).then(
      (r) => alive && setBody(r.note.body),
      (e) => alive && setError(cantRead("la nota", e)),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [n.path, n.updatedAt, again]);
  useLayoutEffect(() => {
    ref.current?.scrollIntoView({ block: "nearest", behavior: glide() });
  }, []);
  return (
    <div className="mm-card" ref={ref} data-note={n.id}>
      <div className="mm-card-head">
        <h3 className="mm-cc-title">{n.title}</h3>
        <span className="rule" />
        <IconButton icon="x" label="Cerrar" onClick={onClose} />
      </div>
      <p className="mm-cc-lead">{n.text}</p>
      {error ? (
        <Empty line error={error} onRetry={retry} />
      ) : body === null ? (
        <p className="mm-hint">Abriendo…</p>
      ) : (
        body && (
          <div className="mm-cc-body">
            <Markdown text={body} />
          </div>
        )
      )}
      <div className="mm-facts">
        <p className="mm-fact">
          De Claude Code · {n.from} · {new Date(n.updatedAt).toLocaleDateString("es-MX", { day: "numeric", month: "short", year: "numeric" })}
        </p>
        <p className="mm-fact">
          <code className="mm-evid mm-cc-path">{n.path}</code>
        </p>
      </div>
      {/* Las hay de varias pantallas: que no haya que subir para cerrarla. */}
      <div className="mm-row-actions">
        <Button size="sm" variant="ghost" onClick={onClose}>
          Cerrar
        </Button>
      </div>
    </div>
  );
}
