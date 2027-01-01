/**
 * Memoria (docs/UX-MEMORIA.md §6, §7 y §15): el lugar donde ves y manejas lo que Pilas sabe.
 * Pestañas: Lo que sabe · Mapa · Cómo lo aprendió. A la izquierda los alcances (todas, para todo, cada
 * proyecto, Papelera). Traer y llevar actúan sobre lo que estás viendo. Todo pasa por el comando
 * `memory` de Rust (work/memory.ts); nada se borra de golpe: archivar manda a la Papelera, con Deshacer.
 * M6 (§20): el cuaderno de cada proyecto, la evidencia y la vigencia de cada nota, y lo que Pilas
 * propone al cuidarla (Por revisar › Pilas propone): nada de eso cambia sin ti.
 */
import { errText } from "./localFormat";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { cantRead, Empty, Button, Inline, Icon, IconButton, notify, PopMenu, Segmented, Select, StateBadge, useFlip, useRetry, ViewPanel, ViewTabs, type StateTone, DateField, glide } from "../ui";
import { fmtAgo, fmtSince, toastError } from "../components/ui";
import { navigate } from "../nav";
import {
  memoryBackfill,
  memoryCore,
  memoryCreate,
  memoryForgetNow,
  memoryGraph,
  memoryMerge,
  memoryNote,
  memoryOverview,
  memoryProbe,
  memorySearch,
  memorySetState,
  memorySuggestionApply,
  memorySuggestionDismiss,
  memorySuggestionsApply,
  memorySuggestionsUndo,
  memoryTendNow,
  memoryTrust,
  memoryTouched,
  memoryUpdate,
  NOTEBOOK_CAP,
  SIMILAR_AT,
  STALE_DAYS,
  useMemoryStamp,
  type MemEvent,
  type MemKind,
  type MemNote,
  type MemOverview,
  type MemState,
  type MemSuggestion,
  type MemTend,
} from "../work/memory";
import { drafts, useDraft } from "../work/drafts";
import { BringPanel, CarryPanel } from "./MemoryCarry";
import { claudeCount, claudeFolders, ClaudeList, claudeMatches, useClaudeNotes, type ClaudeState } from "./MemoryClaude";
import { LearnedTab } from "./MemoryLearned";
import { MapTab } from "./MemoryMap";
import { normKey, plain } from "./memoryText";
import { dayShort, whenAt } from "../ui/work/time";
import "./Memory.css";
import { focusHere, give, offerFocus, usePanel, useRows } from "../ui/focus";

export { normKey };
export type MemTab = "know" | "map" | "learned";
export const GLOBAL_NAME = "Para todo";
const DAY = 86_400_000;

export const KIND_NAME: Record<string, string> = { lesson: "Lección", fact: "Dato", episode: "Resumen" };
const STATE_BADGE: Record<MemState, [StateTone, string] | null> = {
  new: ["review", "Nueva"],
  pending: ["need", "Espera tu visto bueno"],
  doubt: ["need", "En duda"],
  archived: ["routine", "En la Papelera"],
  active: null,
};
const ORIGIN: Record<string, string> = {
  tool: "La guardó Pilas en una tarea",
  retro: "La aprendió al revisar una conversación",
  user: "La enseñaste tú",
  import: "Llegó en una importación",
};

export const expired = (n: MemNote, now = Date.now()) => n.expiresAt !== null && n.expiresAt <= now && n.state !== "archived";

/** La memoria completa, recargada cuando una tarea (o tú) cambia algo. */
export function useOverview() {
  const stamp = useMemoryStamp();
  const [data, setData] = useState<MemOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(
    () =>
      memoryOverview().then(
        (d) => {
          setData(d);
          setError(null);
        },
        (e) => setError(cantRead("la memoria", e)),
      ),
    [],
  );
  useEffect(() => {
    void reload();
  }, [stamp, reload]);
  return { data, error, reload };
}

/** Nombre del alcance de una nota: «Para todo» o el de su proyecto. */
export function scopeName(n: Pick<MemNote, "scope" | "project">, data: MemOverview | null): string {
  if (n.scope === "global" || !n.project) return GLOBAL_NAME;
  const k = normKey(n.project);
  return data?.places.find((p) => normKey(p.key) === k)?.name ?? n.project.split(/[\\/]/).filter(Boolean).pop() ?? n.project;
}

export function inScope(n: MemNote, scope: string): boolean {
  if (scope === "trash") return n.state === "archived";
  if (n.state === "archived") return false;
  if (scope === "all") return true;
  if (scope === "global") return n.scope === "global";
  return n.scope === "project" && !!n.project && normKey(n.project) === normKey(scope);
}

/** Destinos para mover o enseñar: «para todo» y los proyectos (los que tienen notas aunque ya no existan). */
export function destinations(data: MemOverview | null): Array<{ key: string | null; name: string }> {
  const out: Array<{ key: string | null; name: string }> = [{ key: null, name: GLOBAL_NAME }];
  const seen = new Set<string>();
  for (const p of data?.projects ?? []) {
    if (p.archived || seen.has(normKey(p.key))) continue;
    seen.add(normKey(p.key));
    out.push({ key: p.key, name: p.name });
  }
  for (const p of data?.places ?? []) {
    if (seen.has(normKey(p.key))) continue;
    seen.add(normKey(p.key));
    out.push({ key: p.key, name: p.name });
  }
  return out;
}

/** «ayudó 3 de 5 veces» · «sin calificar» */
function helpText(n: MemNote): string {
  const rated = n.useful + n.notUseful;
  if (!rated) return n.uses ? `usada ${n.uses} ${n.uses === 1 ? "vez" : "veces"}, sin calificar` : "sin usar todavía";
  return `ayudó ${n.useful} de ${rated} ${rated === 1 ? "vez" : "veces"}`;
}

export function MemoryView({ tab = "know", scope: asked = "all", note, bring, teach }: { tab?: MemTab; scope?: string; note?: string; bring?: boolean; teach?: boolean }) {
  const { data, error, reload } = useOverview();
  const claude = useClaudeNotes();
  // «project:<id>»: quien solo sabe el proyecto (la tarea, el historial) abre su clave de memoria.
  const scope = useMemo(() => {
    if (!asked.startsWith("project:")) return asked;
    const p = data?.projects.find((x) => x.id === asked.slice(8));
    return p ? p.key : "all";
  }, [asked, data]);
  const [bringOpen, setBringOpen] = useState(!!bring);
  useEffect(() => {
    if (bring) setBringOpen(true);
  }, [bring]);
  const go = (patch: { tab?: MemTab; scope?: string; note?: string }) => navigate({ kind: "memory", tab: patch.tab ?? tab, scope: patch.scope ?? scope, note: patch.note });
  const done = useCallback(() => {
    memoryTouched();
    void reload();
  }, [reload]);
  const tabs: Array<[MemTab, string, ReactNode]> = [
    ["know", "Lo que sabe", null],
    ["map", "Mapa", null],
    ["learned", "Cómo lo aprendió", null],
  ];
  const review = useMemo(() => (data?.notes ?? []).filter((n) => n.state === "pending" || n.state === "doubt" || expired(n)).length + (data?.suggestions?.length ?? 0), [data]);

  return (
    <ViewPanel
      id="mm"
      title="Memoria"
      sub="Lo que Pilas sabe de ti y de cada proyecto, de dónde lo sacó y cómo lo usa. Corrige, enseña, lleva y trae."
      actions={
        <Button size="sm" icon="download" aria-expanded={bringOpen} onClick={() => setBringOpen((v) => !v)} className={bringOpen ? "is-pressed" : undefined}>
          Traer…
        </Button>
      }
      tabs={
        <ViewTabs
          label="Secciones de Memoria"
          tabs={tabs.map(([key, label]) => ({ key, label, count: key === "know" ? review : key === "learned" ? data?.retroFailures?.length : undefined, countTitle: key === "know" ? "Esperan que decidas" : "Sin repasar" }))}
          value={tab}
          onPick={(k) => go({ tab: k })}
        />
      }
    >
        <div className="mm-body">
          <Scopes data={data} claude={claude} scope={scope} onPick={(s) => go({ scope: s })} />
          <div className="mm-main">
            {error && <Empty line={!!data} error={error} onRetry={() => void reload()} />}
            {bringOpen && (
              <BringPanel
                data={data}
                scope={scope}
                onClose={() => {
                  setBringOpen(false);
                  if (bring) navigate({ kind: "memory", tab, scope });
                }}
                onDone={done}
              />
            )}
            {!data && !error && <Empty loading />}
            {data && tab === "know" && <KnowTab data={data} claude={claude} scope={scope} openId={note} teach={!!teach} onChanged={done} />}
            {data && tab === "map" && <MapTab data={data} scope={scope} onChanged={done} />}
            {data && tab === "learned" && <LearnedTab data={data} scope={scope} onChanged={done} />}
          </div>
        </div>
    </ViewPanel>
  );
}

// ─────────────────────────────── Alcances ───────────────────────────────

function Scopes({ data, claude, scope, onPick }: { data: MemOverview | null; claude: ClaudeState; scope: string; onPick: (s: string) => void }) {
  const notes = (data?.notes ?? []).filter((n) => n.kind !== "episode");
  const count = (s: string) => notes.filter((n) => inScope(n, s)).length;
  // Lo de Pilas y lo de Claude Code, juntos: también los proyectos que solo tienen lo segundo.
  const ofClaude = (s: string) => claudeCount(claudeFolders(claude.data, data, s));
  const known = new Set((data?.places ?? []).map((p) => normKey(p.key)));
  const rest = (data?.projects ?? []).filter((p, i, all) => !known.has(normKey(p.key)) && all.findIndex((x) => normKey(x.key) === normKey(p.key)) === i);
  const places = [...(data?.places ?? []), ...rest]
    .map((p) => ({ ...p, own: count(p.key), cc: ofClaude(p.key) }))
    .map((p) => ({ ...p, n: p.own + p.cc }))
    .filter((p) => p.n > 0)
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  const split = (own: number, cc: number) => (cc ? `${own} de Pilas y ${cc} de Claude Code` : undefined);
  const allCc = ofClaude("all");
  // Mientras carga no hay número: un cero diría que está vacía.
  const say = (n: number) => (data ? n : null);
  const items: Array<{ key: string; name: string; n: number; icon: "mem" | "tray" | "folder" | "trash"; muted?: boolean; tip?: string }> = [
    { key: "all", name: "Todas", n: count("all") + allCc, icon: "mem", tip: split(count("all"), allCc) },
    { key: "global", name: GLOBAL_NAME, n: count("global"), icon: "tray" },
    ...places.map((p) => ({ key: p.key, name: p.name, n: p.n, icon: "folder" as const, muted: p.archived || !p.id, tip: split(p.own, p.cc) })),
  ];
  const trash = count("trash");
  const on = (k: string) => (k === "all" || k === "global" || k === "trash" ? scope === k : normKey(scope) === normKey(k));
  const row = (it: (typeof items)[number] | { key: string; name: string; n: number; icon: "trash"; muted?: boolean; tip?: string }) => (
    <button key={it.key} type="button" className={`mm-scope${it.muted ? " is-muted" : ""}`} aria-current={on(it.key) ? "true" : undefined} onClick={() => onPick(it.key)} title={`${it.name}${it.muted ? " (ya no es un proyecto abierto en Pilas)" : ""}${it.tip ? `: ${it.tip}` : ""}`}>
      <Icon name={it.icon} small />
      <span className="mm-scope-name">{it.name}</span>
      <span className="mm-scope-n">{say(it.n)}</span>
    </button>
  );
  return (
    <nav className="mm-scopes" aria-label="Alcances">
      <div className="mm-scopes-list">
        {items.map(row)}
        <div className="mm-scopes-gap" />
        {row({ key: "trash", name: "Papelera", n: trash, icon: "trash" })}
      </div>
      {/* Ventana angosta: los alcances en un selector. */}
      <div className="mm-scopes-select">
        <Select
          size="sm"
          ariaLabel="Alcance"
          value={items.find((i) => on(i.key))?.key ?? (scope === "trash" ? "trash" : "all")}
          onChange={onPick}
          below
          align="start"
          options={[...items, { key: "trash", name: "Papelera", n: trash }].map((i) => ({ value: i.key, label: [i.name, say(i.n)].filter((x) => x !== null).join(" · ") }))}
        />
      </div>
    </nav>
  );
}

// ─────────────────────────────── Lo que sabe ───────────────────────────────

type Sort = "recent" | "useful" | "used" | "unused";
type Source = "pilas" | "claude";
const SORTS: Array<{ value: Sort; label: string }> = [
  { value: "recent", label: "Recientes" },
  { value: "useful", label: "Más útiles" },
  { value: "used", label: "Más usadas" },
  { value: "unused", label: "Sin usar" },
];

function KnowTab({ data, claude, scope, openId, teach, onChanged }: { data: MemOverview; claude: ClaudeState; scope: string; openId?: string; teach: boolean; onChanged: () => void }) {
  const trash = scope === "trash";
  const [kind, setKind] = useState<"all" | MemKind>("all");
  const [tag, setTag] = useState<string>("");
  const [sort, setSort] = useState<Sort>("recent");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Map<string, number> | null>(null);
  const [searching, setSearching] = useState(false);
  const sense = useRetry();
  const [open, setOpen] = useState<string | null>(openId ?? null);
  /** Al cerrar una nota, el foco vuelve a su renglón. */
  const closeNote = (id: string) => {
    flushSync(() => setOpen(null));
    document.querySelector<HTMLElement>(`.mm-list [data-note="${CSS.escape(id)}"] .mm-row-main`)?.focus({ preventScroll: true });
  };
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [teaching, setTeaching] = useState(teach);
  const [carry, setCarry] = useState<string[] | null>(null);
  const [merging, setMerging] = useState<string[] | null>(null);
  const [limit, setLimit] = useState(60);
  // De quién se ve: lo de Pilas, salvo que abras una de Claude Code o que ahí solo haya de esas.
  const [picked, setPicked] = useState<Source | null>(null);
  useEffect(() => {
    setOpen(openId ?? null);
    if (openId) setPicked(openId.startsWith("cc:") ? "claude" : "pilas");
  }, [openId]);
  useEffect(() => {
    if (teach) setTeaching(true);
  }, [teach]);
  useEffect(() => {
    setSelected(new Set());
  }, [scope]);

  // Búsqueda: por palabras al instante y, tras una pausa, por significado (el modelo de embeddings).
  useEffect(() => {
    const q = query.trim();
    sense.setError(null);
    if (q.length < 3) {
      setHits(null);
      setSearching(false);
      return;
    }
    let alive = true;
    setSearching(true);
    const t = setTimeout(() => {
      memorySearch(q, trash).then(
        (r) => {
          if (!alive) return;
          setHits(new Map(r.hits.map((h) => [h.id, h.score])));
          setSearching(false);
        },
        (e) => {
          if (!alive) return;
          setHits(null);
          setSearching(false);
          sense.setError(cantRead("lo que se parece por su significado", e));
        },
      );
    }, 350);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, trash, sense.n]);

  const base = useMemo(() => data.notes.filter((n) => n.kind !== "episode" && inScope(n, scope)), [data, scope]);
  const tags = useMemo(() => [...new Set(base.flatMap((n) => n.tags))].sort(), [base]);
  const list = useMemo(() => {
    let out = base.filter((n) => (kind === "all" || n.kind === kind) && (!tag || n.tags.includes(tag)));
    const q = plain(query.trim());
    if (q.length >= 2) {
      const words = out.filter((n) => plain(n.text).includes(q) || n.tags.some((t) => t.includes(q)));
      const byMeaning = hits ? out.filter((n) => hits.has(n.id) && !words.includes(n)).sort((a, b) => (hits.get(b.id) ?? 0) - (hits.get(a.id) ?? 0)) : [];
      return [...words, ...byMeaning];
    }
    const cmp: Record<Sort, (a: MemNote, b: MemNote) => number> = {
      recent: (a, b) => b.updatedAt - a.updatedAt,
      useful: (a, b) => b.useful - a.useful || b.uses - a.uses,
      used: (a, b) => b.uses - a.uses || b.updatedAt - a.updatedAt,
      unused: (a, b) => a.uses - b.uses || a.createdAt - b.createdAt,
    };
    out = [...out].sort((a, b) => Number(b.pinned) - Number(a.pinned) || cmp[sort](a, b));
    return out;
  }, [base, kind, tag, query, hits, sort]);

  const toggle = (id: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const folders = useMemo(() => claudeFolders(claude.data, data, scope), [claude.data, data, scope]);
  const fromClaude = useMemo(() => claudeMatches(folders, query), [folders, query]);
  const hasClaude = folders.length > 0;
  const source: Source = !hasClaude ? "pilas" : (picked ?? (base.length ? "pilas" : "claude"));
  const [found, setFound] = useState(0);
  // Sin una sola nota no hay qué buscar ni ordenar: solo qué va aquí y cómo empezar.
  const nothing = source === "pilas" && !base.length;
  const secRef = useRef<HTMLElement>(null);
  const showCore = scope === "all" || scope === "global";
  const kinds = useMemo(() => {
    const c = { lesson: 0, fact: 0 };
    for (const n of base) if (n.kind === "lesson" || n.kind === "fact") c[n.kind]++;
    return c;
  }, [base]);

  // Archivar, confirmar o abrir «Enseñar» mueve lo de alrededor a la vista; buscar y filtrar, no.
  const inner = useRef<HTMLDivElement>(null);
  useFlip(inner, [data, open, merging, carry, teaching], { scope: [scope, source, kind, tag, sort, query, hits?.size].join("|") });
  return (
    <div className="mm-scroll scroll">
      <div className="mm-inner" ref={inner}>
        {!trash && (
          <EngineLine
            data={data}
            claude={claudeCount(folders)}
            onClaude={() => {
              flushSync(() => setPicked("claude"));
              secRef.current?.scrollIntoView({ block: "start", behavior: glide() });
            }}
            onChanged={onChanged}
          />
        )}
        {!trash && <ReviewSection data={data} scope={scope} onOpen={setOpen} onMerge={setMerging} onChanged={onChanged} />}
        {showCore && <CoreSection core={data.core} onChanged={onChanged} />}
        {!showCore && !trash && <NotebookSection data={data} scope={scope} onOpen={setOpen} onChanged={onChanged} />}
        {merging && <MergeCard key={merging.join()} data={data} ids={merging} onClose={() => setMerging(null)} onChanged={onChanged} />}
        {carry && <CarryPanel data={data} ids={carry} onClose={() => setCarry(null)} />}
        {teaching && !trash && <TeachCard data={data} scope={scope} onClose={() => setTeaching(false)} onChanged={onChanged} onOpen={setOpen} />}

        <section className="mm-sec mm-know" aria-labelledby="mm-know-h" ref={secRef} data-flip="s:know">
          <div className="mm-sec-head">
            <h2 id="mm-know-h">{trash ? "En la Papelera" : "Lo que sabe"}</h2>
            {hasClaude ? (
              <Segmented
                size="sm"
                role="tablist"
                label="De quién"
                value={source}
                onChange={setPicked}
                options={[
                  { value: "pilas", label: `De Pilas ${query.trim().length >= 2 ? list.length : base.length}` },
                  { value: "claude", label: `De Claude Code ${source === "claude" ? found : fromClaude.length}` },
                ]}
              />
            ) : (
              <span className="mm-count">{base.length}</span>
            )}
            <span className="rule" />
            {!trash && !nothing && (
              <Button size="sm" icon="plus" aria-expanded={teaching} className={teaching ? "is-pressed" : undefined} onClick={() => setTeaching((v) => !v)}>
                Enseñar
              </Button>
            )}
            {source === "pilas" && list.length > 0 && !trash && (
              <IconButton icon="upload" label={`Llevar ${list.length === 1 ? "esta nota" : `estas ${list.length} notas`} (exportar)`} aria-pressed={!!carry} className={carry ? "is-pressed" : undefined} onClick={() => setCarry(carry ? null : list.map((n) => n.id))} />
            )}
          </div>
          {trash && !nothing && <p className="mm-hint">Lo archivado espera aquí 30 días: no se usa en ninguna tarea y se puede regresar. Después se borra solo.</p>}
          {source === "claude" && <ClaudeList folders={folders} error={claude.error} onRetry={claude.retry} query={query} onQuery={setQuery} onFound={setFound} openId={openId?.startsWith("cc:") ? openId : undefined} />}
          {source === "pilas" && !nothing && (
            <div className="mm-tools">
              <div className="mm-search">
                <Icon name="search" small />
                <input className="well" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar por palabras o por lo que significa…" aria-label="Buscar en la memoria" />
                {searching && <span className="spin" aria-hidden="true" />}
              </div>
              <Segmented
                label="Tipo"
                value={kind}
                onChange={setKind}
                options={[
                  { value: "all", label: "Todas" },
                  { value: "lesson", label: `Lecciones ${kinds.lesson}` },
                  { value: "fact", label: `Datos ${kinds.fact}` },
                ]}
              />
              {tags.length > 0 && (
                <Select
                  size="sm"
                  variant="quiet"
                  ariaLabel="Etiqueta"
                  value={tag || "*"}
                  onChange={(v) => setTag(v === "*" ? "" : v)}
                  below
                  options={[{ value: "*", label: "Todas las etiquetas" }, ...tags.map((t) => ({ value: t, label: `#${t}`, icon: "tag" as const }))]}
                />
              )}
              {query.trim().length < 2 && <Select size="sm" variant="quiet" ariaLabel="Orden" value={sort} onChange={setSort} below options={SORTS} />}
            </div>
          )}
          {source === "claude" ? null : nothing ? (
            trash ? (
              <Empty icon="trash" title="La Papelera está vacía">
                Lo que archives espera aquí 30 días y se puede regresar. Después se borra solo.
              </Empty>
            ) : (
              <Empty
                icon="mem"
                title="Todavía no sabe nada de aquí"
                action={
                  !teaching && (
                    <Button size="sm" icon="plus" onClick={() => setTeaching(true)}>
                      Enseñarle algo
                    </Button>
                  )
                }
              >
                Aquí aparece lo que Pilas aprende en tus tareas, lo que le enseñes y lo que traigas de otro lado.
              </Empty>
            )
          ) : list.length === 0 ? (
            sense.error ? <Empty line error={sense.error} onRetry={sense.retry} /> : <p className="mm-empty">{searching ? "Buscando…" : "Nada coincide."}</p>
          ) : (
            <NoteList>
              {list.slice(0, limit).map((n) =>
                open === n.id ? (
                  <NoteCard key={n.id} n={n} data={data} onClose={() => closeNote(n.id)} onChanged={onChanged} />
                ) : (
                  <NoteRow key={n.id} n={n} data={data} showScope={scope === "all" || trash} checked={selected.has(n.id)} onCheck={() => toggle(n.id)} onOpen={() => setOpen(n.id)} />
                ),
              )}
              {list.length > limit && (
                <button type="button" className="linkbtn mm-more" onClick={() => setLimit((l) => l + 200)}>
                  ver {Math.min(200, list.length - limit)} más de {list.length}
                </button>
              )}
            </NoteList>
          )}
        </section>
      </div>
      {selected.size > 0 && (
        <SelectionBar
          data={data}
          ids={[...selected]}
          trash={trash}
          onClear={() => setSelected(new Set())}
          onCarry={(ids) => setCarry(ids)}
          onMerge={(ids) => setMerging(ids)}
          onChanged={onChanged}
        />
      )}
    </div>
  );
}

// ─────────────────────────────── Motor ───────────────────────────────

/** Las fuentes de fuera en las que confías: elegir una deja de confiar en ella (con Deshacer). */
function TrustedMenu({ trusted, onChanged }: { trusted: string[]; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const untrust = (s: string) =>
    void memoryTrust([s], false).then(() => {
      onChanged();
      notify(`Ya no confías en ${s}: lo que se aprenda de ahí esperará tu visto bueno`, { undo: () => void memoryTrust([s], true).then(onChanged, toastError) });
    }, toastError);
  return (
    <span className="mm-menu-wrap mm-engine-trust">
      <button type="button" className="linkbtn" aria-expanded={open} onClick={() => setOpen((v) => !v)} title="Lo que Pilas aprenda de estas fuentes no espera tu visto bueno">
        confías en {trusted.length} {trusted.length === 1 ? "fuente" : "fuentes"}
      </button>
      {open && (
        <PopMenu
          below
          align="start"
          onClose={() => setOpen(false)}
          options={trusted.map((s) => ({ key: s, label: s, hint: "dejar de confiar", onSelect: () => untrust(s) }))}
        />
      )}
    </span>
  );
}

/** Lo que hizo una pasada de cuidado, en una frase. */
function tendSummary(t: MemTend): string {
  const proposed = Object.values(t.proposed ?? {}).reduce((a, n) => a + n, 0);
  const parts = [
    t.missing && `${t.missing} ${t.missing === 1 ? "cita un archivo" : "citan archivos"} que ya no existe${t.missing === 1 ? "" : "n"}`,
    t.stale && `${t.stale} sin refuerzo en ${STALE_DAYS} días`,
    t.archived && `${t.archived} a la Papelera (llevaba${t.archived === 1 ? "" : "n"} un mes en duda)`,
    proposed && `${proposed} ${proposed === 1 ? "propuesta" : "propuestas"}`,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "todo en orden";
}

function EngineLine({ data, claude, onClaude, onChanged }: { data: MemOverview; /** Cuántas notas de Claude Code hay aquí. */ claude: number; onClaude: () => void; onChanged: () => void }) {
  const [probe, setProbe] = useState<{ ok: boolean; error?: string; mode?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [tending, setTending] = useState(false);
  const tendNow = () => {
    setTending(true);
    memoryTendNow().then(
      (t) => {
        setTending(false);
        onChanged();
        notify(`Revisada: ${tendSummary(t)}${t.error ? ` (el modelo falló: ${t.error})` : !t.model ? " (sin modelo con cuenta: solo lo que no lo necesita)" : ""}`);
      },
      (e) => {
        setTending(false);
        toastError(e);
      },
    );
  };
  const t = data.tend;
  const tendTip = t
    ? `La última vez (${whenAt(t.at)}): ${tendSummary(t)}. Pilas la revisa sola una vez al día, cuando no hay tareas trabajando.`
    : "Pilas la revisa sola una vez al día, cuando no hay tareas trabajando: archivos que ya no existen, lo que dejó de ayudar, lo repetido y lo que no va donde está.";
  useEffect(() => {
    let alive = true;
    memoryProbe().then(
      (p) => alive && setProbe(p),
      (e) => alive && setProbe({ ok: false, error: errText(e) }),
    );
    return () => {
      alive = false;
    };
  }, []);
  const missing = data.notes.filter((n) => !n.vector && n.state !== "archived" && n.kind !== "episode").length;
  return (
    <div className="mm-engine" role="status">
      <span className={`mm-dot ${probe === null ? "is-wait" : probe.ok ? "is-ok" : "is-bad"}`} aria-hidden="true" />
      <span>
        {probe === null
          ? "Revisando el modelo que busca por significado…"
          : probe.ok
            ? "Recuerda por significado"
            : `Solo recuerda por palabras: ${probe.error ?? "el modelo no carga"}`}
      </span>
      {claude > 0 && (
        <button type="button" className="linkbtn" onClick={onClaude} title="Lo que Claude Code apuntó por su cuenta: también se consulta al contestar">
          {claude} {claude === 1 ? "nota" : "notas"} de Claude Code
        </button>
      )}
      {missing > 0 && probe?.ok && (
        <button
          type="button"
          className="linkbtn"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            memoryBackfill().then(
              (r) => {
                setBusy(false);
                notify(`Listo: ${r.done} ${r.done === 1 ? "nota ya se encuentra" : "notas ya se encuentran"} por significado`);
                onChanged();
              },
              (e) => {
                setBusy(false);
                toastError(e);
              },
            );
          }}
          title="Notas guardadas mientras el modelo no funcionaba: solo se encuentran por palabras"
        >
          {busy ? "calculando…" : `${missing} sin calcular · calcular ya`}
        </button>
      )}
      {/* A la derecha, juntos: si no caben, bajan como grupo (no uno suelto en otra línea). */}
      <span className="mm-engine-meta">
        {(data.trusted?.length ?? 0) > 0 && <TrustedMenu trusted={data.trusted!} onChanged={onChanged} />}
        <span className="mm-engine-tend" title={tendTip}>
          {tending ? "revisándola…" : t ? `revisada ${fmtSince(t.at)}` : "sin revisar todavía"}
          {!tending && (
            <>
              {" · "}
              <button type="button" className="linkbtn" onClick={tendNow}>
                revisar ahora
              </button>
            </>
          )}
        </span>
      </span>
    </div>
  );
}

// ─────────────────────────────── Por revisar ───────────────────────────────

function ReviewSection({ data, scope, onOpen, onMerge, onChanged }: { data: MemOverview; scope: string; onOpen: (id: string) => void; onMerge: (ids: string[]) => void; onChanged: () => void }) {
  const now = Date.now();
  const notes = data.notes.filter((n) => n.kind !== "episode" && inScope(n, scope));
  const pending = notes.filter((n) => n.state === "pending");
  const doubt = notes.filter((n) => n.state === "doubt");
  const late = notes.filter((n) => expired(n, now) && n.state !== "pending" && n.state !== "doubt");
  const fresh = notes.filter((n) => n.state === "new" && !expired(n, now)).sort((a, b) => b.createdAt - a.createdAt);
  const [allNew, setAllNew] = useState(false);
  const [pairs, setPairs] = useState<Array<{ a: string; b: string; score: number }>>([]);
  const stamp = useMemoryStamp();
  // «Se parecen»: pares muy parecidos (del mapa), los dos vivos y en este alcance.
  useEffect(() => {
    let alive = true;
    memoryGraph().then(
      (g) => alive && setPairs(g.similar.filter((p) => p.score >= SIMILAR_AT && !p.distinct)),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [stamp]);
  const live = new Map(notes.map((n) => [n.id, n]));
  // Lo que Pilas propone a unir no se repite abajo en «Se parecen».
  const proposed = (data.suggestions ?? []).filter((s) => suggestionInScope(s, data, scope));
  const inProposal = new Set(proposed.flatMap((s) => (s.kind === "merge" || s.kind === "global" ? s.notes.flatMap((a) => s.notes.map((b) => `${a}|${b}`)) : [])));
  const close = pairs.filter((p) => live.has(p.a) && live.has(p.b) && !inProposal.has(`${p.a}|${p.b}`)).slice(0, 6);
  /** Lo que espera tu decisión: el mismo número que la pestaña y el menú. Lo nuevo y lo parecido es para mirar. */
  const due = pending.length + doubt.length + late.length + proposed.length;
  const total = due + fresh.length + close.length;
  if (!total) return null;

  const act = async (ids: string[], state: MemState, text: string) => {
    try {
      const before = ids.map((id) => [id, live.get(id)?.state] as const);
      await memorySetState(ids, state);
      onChanged();
      notify(text, {
        undo: () => {
          const groups = new Map<MemState, string[]>();
          for (const [id, s] of before) if (s) groups.set(s, [...(groups.get(s) ?? []), id]);
          void Promise.all([...groups].map(([s, g]) => memorySetState(g, s))).then(onChanged, toastError);
        },
      });
    } catch (e) {
      toastError(e);
    }
  };
  const keepCurrent = async (n: MemNote) => {
    try {
      await memoryUpdate(n.id, { expiresAt: null });
      onChanged();
      notify("Sigue vigente: ya no tiene fecha");
    } catch (e) {
      toastError(e);
    }
  };
  const shownNew = allNew ? fresh : fresh.slice(0, 3);

  return (
    <section className="mm-sec mm-review" aria-labelledby="mm-review-h" data-flip="s:review">
      <div className="mm-sec-head">
        <h2 id="mm-review-h">Por revisar</h2>
        {due > 0 && <span className="mm-count">{due}</span>}
        <span className="rule" />
      </div>
      {pending.map((n) => {
        const w = n.pendingWhy;
        // Solo por lo que leyó (sin nada que parezca veneno): se puede confiar en esas fuentes.
        const sources: string[] = w?.reason === "external" && !(Array.isArray(w.flags) && w.flags.length) ? ((w.sources as string[] | undefined) ?? []).filter((s) => !(data.trusted ?? []).includes(s)) : [];
        return (
          <ReviewCard
            key={n.id}
            n={n}
            data={data}
            tone="need"
            label="Espera tu visto bueno"
            why={pendingWhy(n, data)}
            onOpen={() => onOpen(n.id)}
            actions={
              <>
                <Button size="sm" variant="ghost" onClick={() => void act([n.id], "archived", "A la Papelera")}>
                  Archivar
                </Button>
                {sources.length > 0 && <TrustButton sources={sources} onChanged={onChanged} />}
                <Button size="sm" variant="primary" onClick={() => void act([n.id], "active", "Lista: ya se usa en tus tareas")}>
                  Está bien
                </Button>
              </>
            }
          />
        );
      })}
      {proposed.length > 0 && <Proposals list={proposed} data={data} onOpen={onOpen} onChanged={onChanged} />}
      {doubt.map((n) => {
        const reason = n.doubtWhy?.reason;
        return (
          <ReviewCard
            key={n.id}
            n={n}
            data={data}
            tone="need"
            label={reason === "stale" ? "Sin refuerzo" : reason === "evidence" ? "Su archivo ya no está" : "En duda"}
            why={doubtWhy(n)}
            onOpen={() => onOpen(n.id)}
            actions={
              <>
                <Button size="sm" variant="ghost" onClick={() => void act([n.id], "archived", "A la Papelera")}>
                  Archivar
                </Button>
                <Button size="sm" onClick={() => onOpen(n.id)}>
                  Corregir
                </Button>
                <Button size="sm" variant="primary" onClick={() => void act([n.id], "active", reason === "stale" ? "Sigue vigente: otros 90 días" : "De vuelta: se usa otra vez")}>
                  {reason === "stale" ? "Sigue vigente" : "Sí sirve"}
                </Button>
              </>
            }
          />
        );
      })}
      {late.map((n) => (
        <ReviewCard
          key={n.id}
          n={n}
          data={data}
          tone="routine"
          label="Venció"
          why={`valía hasta el ${dayShort(n.expiresAt!)}`}
          onOpen={() => onOpen(n.id)}
          actions={
            <>
              <Button size="sm" variant="ghost" onClick={() => void act([n.id], "archived", "A la Papelera")}>
                Archivar
              </Button>
              <Button size="sm" onClick={() => void keepCurrent(n)}>
                Sigue vigente
              </Button>
            </>
          }
        />
      ))}
      {close.map((p) => (
        <div key={`${p.a}|${p.b}`} className="surface mm-rcard is-calm" data-flip={`${p.a}|${p.b}`}>
          <div className="mm-rcard-head">
            <StateBadge tone="review" icon="merge">
              Se parecen
            </StateBadge>
            <span className="mm-why">{Math.round(p.score * 100)} % parecidas</span>
          </div>
          <div className="mm-pair">
            <p><Inline text={live.get(p.a)!.text} /></p>
            <p><Inline text={live.get(p.b)!.text} /></p>
          </div>
          <div className="mm-rcard-actions">
            <Button size="sm" variant="primary" icon="merge" onClick={() => onMerge([p.a, p.b])}>
              Unir…
            </Button>
          </div>
        </div>
      ))}
      {fresh.length > 0 && (
        <div className="surface mm-fresh" data-flip="nuevas">
          <div className="mm-fresh-head">
            <StateBadge tone="review">Nuevas</StateBadge>
            <span className="mm-why">ya se usan; confírmalas o archívalas</span>
            <span className="rule" />
            <Button size="sm" variant="ghost" onClick={() => void act(fresh.map((n) => n.id), "active", `${fresh.length === 1 ? "Confirmada" : `${fresh.length} confirmadas`}`)}>
              {fresh.length === 1 ? "Está bien" : `Las ${fresh.length} están bien`}
            </Button>
          </div>
          {shownNew.map((n) => (
            <div key={n.id} className="mm-fresh-row" data-flip={`r:${n.id}`}>
              <button type="button" className="mm-fresh-text" onClick={() => onOpen(n.id)} title="Abrir para corregir">
                <Inline text={n.text} />
              </button>
              <span className="mm-fresh-meta">
                {KIND_NAME[n.kind]} · {scopeName(n, data)} · {fmtAgo(n.createdAt)}
              </span>
              <IconButton icon="trash" label="Archivar" onClick={() => void act([n.id], "archived", "A la Papelera")} />
              <IconButton icon="check" label="Está bien" onClick={() => void act([n.id], "active", "Confirmada")} />
            </div>
          ))}
          {fresh.length > shownNew.length && (
            <button type="button" className="linkbtn mm-more" onClick={() => setAllNew(true)}>
              ver las {fresh.length}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/** Lo que sostenía una nota, en corto: el nombre del archivo, o `package.json › build` si era un script
 *  (memory-evidence.ts los guarda como `script:<package.json>#<nombre>`). */
function evidShort(p: string): string {
  if (p.startsWith("script:")) {
    const body = p.slice("script:".length);
    const at = body.lastIndexOf("#");
    return `${body.slice(0, at).split(/[\\/]/).pop()} › ${body.slice(at + 1)}`;
  }
  return p.split(/[\\/]/).pop() ?? p;
}

/** Por qué está en duda, en palabras: lo dice el cambio que la puso ahí. */
function doubtWhy(n: MemNote): string {
  const w = n.doubtWhy;
  if (w?.reason === "evidence") {
    const gone = n.missing.length ? n.missing : ((w.missing as string[] | undefined) ?? []).map(evidShort);
    return gone.length ? `ya no existe ${gone.join(", ")}` : "uno de sus archivos no estaba (ya volvió)";
  }
  if (w?.reason === "stale") return `${STALE_DAYS} días sin que ayudara ni la confirmaras; ya no entra sola`;
  if (w?.verdict === "wrong" || w?.reason === "wrong") return "dijeron que era incorrecta";
  return n.useful === 0 ? `no ayudó en ${n.notUseful} ${n.notUseful === 1 ? "tarea" : "tareas"}` : `ayudó ${n.useful}, no venía al caso ${n.notUseful}`;
}

/** ¿La propuesta toca lo que estás viendo? */
function suggestionInScope(s: MemSuggestion, data: MemOverview, scope: string): boolean {
  if (scope === "all") return true;
  if (scope === "trash") return false;
  if (s.kind === "core") return scope === "global";
  if (s.kind === "lesson") return typeof s.detail?.project === "string" ? normKey(s.detail.project) === normKey(scope) : scope === "global";
  return s.notes.some((id) => {
    const n = data.notes.find((x) => x.id === id);
    return !!n && inScope(n, scope);
  });
}

/** Mover de lugar una nota «para todo» (§25): van en una lista corta, no en tarjetas. */
const isMove = (s: MemSuggestion) => s.kind === "scope" || s.kind === "engine" || s.kind === "old";
const ENGINE_NAME: Record<string, string> = { claude: "Claude Code", pi: "GLM y los demás modelos", codex: "Codex" };

/**
 * Lo que Pilas propone, junto: primero mover de lugar (una línea cada una), luego lo que cambia de texto
 * (una tarjeta cada una). «Aplicar» hace de una vez lo que ordena; lo que agregaría algo nuevo (una
 * lección, Siempre presente) se decide de una en una.
 */
function Proposals({ list, data, onOpen, onChanged }: { list: MemSuggestion[]; data: MemOverview; onOpen: (id: string) => void; onChanged: () => void }) {
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const moves = list.filter(isMove);
  const cards = list.filter((s) => !isMove(s));
  const tidy = list.filter((s) => s.kind !== "core" && s.kind !== "lesson");
  const shownMoves = all ? moves : moves.slice(0, 4);
  const shownCards = all ? cards : cards.slice(0, 3);
  const hidden = list.length - shownMoves.length - shownCards.length;
  const undo = (ids: string[]) => () => void memorySuggestionsUndo(ids).then(onChanged, toastError);
  const applyAll = async () => {
    setBusy(true);
    try {
      const r = await memorySuggestionsApply(tidy.map((s) => s.id));
      onChanged();
      const said = r.done.length === 1 ? "Un cambio hecho" : `${r.done.length} cambios hechos`;
      notify(r.failed.length ? `${said}; ${r.failed.length} no se ${r.failed.length === 1 ? "pudo" : "pudieron"}: ${r.failed[0]}` : said, r.done.length ? { undo: undo(r.done) } : undefined);
    } catch (e) {
      toastError(e);
      onChanged();
    } finally {
      setBusy(false);
    }
  };
  const one = async (s: MemSuggestion) => {
    try {
      await memorySuggestionApply(s.id);
      onChanged();
      notify(s.kind === "old" ? "A la Papelera" : `Movida: ${moveTo(s, data).toLowerCase()}`, { undo: undo([s.id]) });
    } catch (e) {
      toastError(e);
      onChanged();
    }
  };
  const dismiss = async (s: MemSuggestion) => {
    try {
      await memorySuggestionDismiss(s.id);
      onChanged();
      notify("Se queda para todo: Pilas no lo vuelve a proponer");
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <>
      <div className="surface mm-fresh mm-props" data-flip="propone">
        <div className="mm-fresh-head">
          <StateBadge tone="review">Pilas propone</StateBadge>
          <span className="mm-why">nada cambia hasta que lo aplicas</span>
          <span className="rule" />
          {tidy.length > 1 && (
            <Button size="sm" variant="primary" sending={busy} onClick={() => void applyAll()} title="Mover, unir y archivar lo de esta lista. Se puede deshacer.">
              Aplicar los {tidy.length}
            </Button>
          )}
        </div>
        {shownMoves.map((s) => {
          const n = data.notes.find((x) => x.id === s.notes[0]);
          if (!n) return null;
          return (
            <div key={s.id} className="mm-move" data-flip={`p:${s.id}`}>
              <div className="mm-move-what">
                <span className="mm-move-to">
                  {moveTo(s, data)}
                  {typeof s.detail?.why === "string" && s.detail.why && <span className="mm-why">{s.detail.why}</span>}
                </span>
                <button type="button" className="mm-move-text" onClick={() => onOpen(n.id)} title="Abrir la nota">
                  <Inline text={n.text} />
                </button>
              </div>
              <IconButton icon="x" label="Dejarla para todo" onClick={() => void dismiss(s)} />
              <IconButton icon="check" label={s.kind === "old" ? "Archivarla" : "Moverla"} onClick={() => void one(s)} />
            </div>
          );
        })}
      </div>
      {shownCards.map((s) => (
        <SuggestionCard key={s.id} s={s} data={data} onOpen={onOpen} onChanged={onChanged} />
      ))}
      {hidden > 0 && (
        <button type="button" className="linkbtn mm-more" onClick={() => setAll(true)}>
          ver las {list.length} propuestas
        </button>
      )}
    </>
  );
}

/** A dónde iría la nota, en palabras. */
function moveTo(s: MemSuggestion, data: MemOverview): string {
  if (s.kind === "scope") return `Solo en «${scopeName({ scope: "project", project: String(s.detail?.project ?? "") }, data)}»`;
  if (s.kind === "engine") return `Solo con ${ENGINE_NAME[String(s.detail?.engine)] ?? s.detail?.engine}`;
  return "Archivar: ya caducó";
}

const PROPOSAL: Record<"merge" | "global" | "core" | "lesson", { label: string; icon: "merge" | "tray" | "pin" | "think"; verb: string }> = {
  merge: { label: "Unir", icon: "merge", verb: "Unir" },
  global: { label: "Para todo", icon: "tray", verb: "Una sola, para todo" },
  core: { label: "Siempre presente", icon: "pin", verb: "Pasar a Siempre presente" },
  lesson: { label: "Lección nueva", icon: "think", verb: "Guardar la lección" },
};

/**
 * Lo que Pilas propone al cuidar la memoria: el porqué, las notas de origen y cómo quedaría (lo puedes
 * corregir antes). Nada cambia hasta que lo aplicas; descartarla hace que no lo vuelva a proponer.
 */
function SuggestionCard({ s, data, onOpen, onChanged }: { s: MemSuggestion; data: MemOverview; onOpen: (id: string) => void; onChanged: () => void }) {
  const [text, setText] = useState(s.text ?? "");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const meta = PROPOSAL[s.kind as keyof typeof PROPOSAL];
  const notes = s.notes.map((id) => data.notes.find((n) => n.id === id)).filter((n): n is MemNote => !!n);
  const why =
    s.kind === "merge"
      ? s.detail?.relation === "corrects"
        ? "una corrige o deja atrás a la otra"
        : "dicen lo mismo"
      : s.kind === "global"
        ? `lo mismo en ${[...new Set(notes.map((n) => `«${scopeName(n, data)}»`))].join(" y ")}`
        : s.kind === "core"
          ? `ayudó ${s.detail?.useful ?? notes[0]?.useful ?? 0} veces en tus tareas; así va en todas sin buscarla`
          : s.detail?.from === "friction"
            ? `el mismo error en ${s.detail.sessions} conversaciones${s.detail.project ? ` de «${scopeName({ scope: "project", project: String(s.detail.project) }, data)}»` : ""}`
            : s.detail?.from === "corrections"
              ? `lo corregiste ${s.detail.count} veces en «${scopeName({ scope: "project", project: String(s.detail.project ?? "") }, data)}»`
              : `se repite en ${s.notes.length} conversaciones de «${scopeName({ scope: "project", project: String(s.detail?.project ?? "") }, data)}»`;
  const apply = async () => {
    setBusy(true);
    const before = data.core.text;
    try {
      const r = await memorySuggestionApply(s.id, text.trim() !== (s.text ?? "").trim() ? text : undefined);
      onChanged();
      if (s.kind === "lesson" && r.note) notify("Guardada: ya se usa en las tareas de ese proyecto", { undo: () => void memorySetState([r.note!.id], "archived").then(onChanged, toastError) });
      else if (s.kind === "core") notify("En Siempre presente: va en todas las conversaciones nuevas", { undo: () => void Promise.all([memoryCore(before), memorySetState(s.notes, "active")]).then(onChanged, toastError) });
      else notify(s.kind === "global" ? "Una sola nota, para todo; lo demás quedó en la Papelera" : "Unidas; lo demás quedó en la Papelera", { undo: () => void memorySuggestionsUndo([s.id]).then(onChanged, toastError) });
    } catch (e) {
      toastError(e);
      onChanged();
    } finally {
      setBusy(false);
    }
  };
  const dismiss = async () => {
    try {
      await memorySuggestionDismiss(s.id);
      onChanged();
      notify("Descartada: Pilas no lo vuelve a proponer");
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <div className="surface mm-rcard is-calm mm-prop" data-flip={`p:${s.id}`}>
      <div className="mm-rcard-head">
        <StateBadge tone="review" icon={meta.icon}>
          Pilas propone · {meta.label}
        </StateBadge>
        <span className="mm-why">{why}</span>
      </div>
      {s.detail?.from === "friction" && typeof s.detail.example === "string" && (
        <p className="mm-hint mm-prop-example" title="Uno de los errores, como quedó en la conversación">
          {s.detail.example}
        </p>
      )}
      {(s.kind === "merge" || s.kind === "global") && notes.length > 1 && (
        <div className="mm-pair">
          {notes.map((n) => (
            <button key={n.id} type="button" className="mm-pair-note" onClick={() => onOpen(n.id)} title="Abrir">
              <Inline text={n.text} />
            </button>
          ))}
        </div>
      )}
      <div className="mm-prop-text">
        <span className="mm-hint">{s.kind === "core" ? "La línea que se agregaría:" : s.kind === "lesson" ? "La lección:" : "Quedaría así:"}</span>
        {editing ? (
          <textarea
            className="well mm-textarea"
            ref={focusHere}
            rows={Math.max(2, Math.ceil(text.length / 95))}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") (setText(s.text ?? ""), setEditing(false));
            }}
            aria-label="Cómo quedaría"
          />
        ) : (
          <p className="mm-prop-result">{text}</p>
        )}
        {Array.isArray(s.detail?.lost) && s.detail.lost.length > 0 && <span className="mm-hint">Ya no menciona: {(s.detail.lost as string[]).join(", ")}</span>}
      </div>
      <div className="mm-rcard-actions">
        <Button size="sm" variant="ghost" onClick={() => void dismiss()}>
          Descartar
        </Button>
        {!editing && (
          <Button size="sm" onClick={() => setEditing(true)}>
            Corregir
          </Button>
        )}
        <Button size="sm" variant="primary" icon={meta.icon} sending={busy} disabled={!text.trim()} onClick={() => void apply()}>
          {meta.verb}
        </Button>
      </div>
    </div>
  );
}

/** Una lista corta para leer: «a, b y 3 más». */
const listShort = (xs: string[], max = 2) => (xs.length <= max ? xs.join(" y ") : `${xs.slice(0, max).join(", ")} y ${xs.length - max} más`);

/**
 * Confiar en las fuentes de fuera de una nota que espera: lo que se aprenda de ellas ya no espera, y lo
 * que esperaba solo por ellas se usa desde ya (con Deshacer).
 */
function TrustButton({ sources, onChanged }: { sources: string[]; onChanged: () => void }) {
  const trust = async () => {
    try {
      const r = await memoryTrust(sources, true);
      onChanged();
      const n = r.approved.length;
      notify(`Confías en ${listShort(sources)}${n ? `: ${n} ${n === 1 ? "nota que esperaba solo por eso ya se usa" : "notas que esperaban solo por eso ya se usan"}` : ""}`, {
        undo: () =>
          void memoryTrust(sources, false)
            .then(() => (r.approved.length ? memorySetState(r.approved, "pending") : undefined))
            .then(onChanged, toastError),
      });
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <Button size="sm" variant="ghost" icon="shield" onClick={() => void trust()} title={`Lo que Pilas aprenda de ${sources.join(", ")} ya no esperará tu visto bueno`}>
      {sources.length === 1 ? `Confiar en ${sources[0]}` : `Confiar en estas ${sources.length} fuentes`}
    </Button>
  );
}

function pendingWhy(n: MemNote, data: MemOverview): string {
  const w = n.pendingWhy;
  const also = Array.isArray(w?.flags) && w.flags.length ? ` y ${(w.flags as string[]).join(", ")}` : "";
  if (w?.reason === "external") return `la conversación leyó ${listShort((w.sources as string[] | undefined) ?? ["algo de fuera"])}${also}`;
  if (w?.reason === "risky") return `parece riesgosa: ${(w.flags as string[] | undefined)?.join(", ") ?? "revísala"}`;
  const ev = data.events.find((e) => e.noteId === n.id && e.kind === "imported");
  const flags = (ev?.detail?.flags as string[] | undefined) ?? [];
  const from = ev?.detail?.title ? `llegó en «${ev.detail.title}»` : "llegó de afuera";
  return flags.length ? `${from} y ${flags.join(", ")}` : from;
}

function ReviewCard({ n, data, tone, label, why, actions, onOpen }: { n: MemNote; data: MemOverview; tone: StateTone; label: string; why: string; actions: ReactNode; onOpen: () => void }) {
  return (
    <div className="surface mm-rcard is-calm" data-flip={`r:${n.id}`}>
      <div className="mm-rcard-head">
        <StateBadge tone={tone}>{label}</StateBadge>
        <span className="mm-why">
          {KIND_NAME[n.kind]} · {scopeName(n, data)} · {why}
        </span>
      </div>
      <button type="button" className="mm-rcard-text" onClick={onOpen} title="Abrir">
        <Inline text={n.text} />
      </button>
      <div className="mm-rcard-actions">{actions}</div>
    </div>
  );
}

// ─────────────────────────────── Cuaderno del proyecto ───────────────────────────────

/** Por qué va en el cuaderno. */
function whyInBook(n: MemNote): string {
  if (n.pinned) return "fijada";
  if (n.origin === "user") return "la enseñaste";
  return `ayudó ${n.useful} de ${n.useful + n.notUseful}`;
}

/**
 * El cuaderno de un proyecto (técnica 10, §20): lo más probado de ahí va en cada tarea sin buscarlo
 * (fijo, así el proveedor lo guarda en caché). Lo demás entra solo cuando viene al caso.
 */
function NotebookSection({ data, scope, onOpen, onChanged }: { data: MemOverview; scope: string; onOpen: (id: string) => void; onChanged: () => void }) {
  const [more, setMore] = useState<"left" | "off" | null>(null);
  const key = Object.keys(data.notebooks ?? {}).find((k) => normKey(k) === normKey(scope));
  const nb = key ? data.notebooks![key] : null;
  const byId = new Map(data.notes.map((n) => [n.id, n]));
  const pick = (ids: string[]) => ids.map((id) => byId.get(id)).filter((n): n is MemNote => !!n);
  const notes = pick(nb?.ids ?? []);
  const left = pick(nb?.left ?? []);
  const off = data.notes.filter((n) => n.notebookOff && n.kind !== "episode" && inScope(n, scope));
  const name = data.places.find((p) => normKey(p.key) === normKey(scope))?.name ?? "este proyecto";
  const cap = nb?.cap ?? NOTEBOOK_CAP;
  const tokens = nb?.tokens ?? 0;
  const patch = async (n: MemNote, p: Parameters<typeof memoryUpdate>[1], back: Parameters<typeof memoryUpdate>[1], msg: string) => {
    try {
      await memoryUpdate(n.id, p);
      onChanged();
      notify(msg, { undo: () => void memoryUpdate(n.id, back).then(onChanged, toastError) });
    } catch (e) {
      toastError(e);
    }
  };
  const row = (n: MemNote, meta: string, action: ReactNode) => (
    <div key={n.id} className="mm-fresh-row">
      <button type="button" className="mm-fresh-text" onClick={() => onOpen(n.id)} title="Abrir">
        <Inline text={n.text} />
      </button>
      <span className="mm-fresh-meta">{meta}</span>
      {action}
    </div>
  );
  return (
    <section className="mm-sec" aria-labelledby="mm-nb-h" data-flip="s:nb">
      <div className="mm-sec-head">
        <h2 id="mm-nb-h">Cuaderno del proyecto</h2>
        <span className="mm-count" title="Lo que cuesta en cada tarea de este proyecto">
          {tokens} de {cap} tokens
        </span>
        <span className="rule" />
      </div>
      <div className="surface mm-fresh mm-nb">
        <p className="mm-hint mm-nb-hint">
          Va en cada tarea de «{name}» sin buscarlo: lo que enseñaste, lo fijado y lo que ya ayudó más de lo que estorbó. Lo demás entra solo cuando viene al caso.
        </p>
        {notes.length === 0 && <p className="mm-empty">Vacío por ahora: aquí entra lo que le enseñes de este proyecto y lo que le ayude en sus tareas.</p>}
        {notes.map((n) => row(n, whyInBook(n), <IconButton icon="minus" label="Sacar del cuaderno (entra solo cuando venga al caso)" onClick={() => void patch(n, { notebookOff: true }, { notebookOff: false }, "Fuera del cuaderno: entra solo cuando venga al caso")} />))}
        {(left.length > 0 || off.length > 0) && (
          <div className="mm-nb-more">
            {left.length > 0 && (
              <button type="button" className="linkbtn" aria-expanded={more === "left"} onClick={() => setMore((m) => (m === "left" ? null : "left"))}>
                {left.length} {left.length === 1 ? "califica pero no cabe" : "califican pero no caben"}
              </button>
            )}
            {off.length > 0 && (
              <button type="button" className="linkbtn" aria-expanded={more === "off"} onClick={() => setMore((m) => (m === "off" ? null : "off"))}>
                {off.length} que sacaste
              </button>
            )}
          </div>
        )}
        {more === "left" &&
          left.map((n) => row(n, `${whyInBook(n)} · no cabe`, <IconButton icon="pin" label="Fijarla: va primero en el cuaderno" onClick={() => void patch(n, { pinned: true }, { pinned: false }, "Fijada: va primero en el cuaderno")} />))}
        {more === "off" && off.map((n) => row(n, "la sacaste", <IconButton icon="undo" label="Regresarla al cuaderno" onClick={() => void patch(n, { notebookOff: false }, { notebookOff: true }, "De vuelta en el cuaderno")} />))}
      </div>
    </section>
  );
}

// ─────────────────────────────── Siempre presente ───────────────────────────────

/** Lo que siempre va se escribe como lista («- …»): se lee como lista. */
function CoreText({ text }: { text: string }) {
  const lines = text.split("\n").filter((l) => l.trim());
  if (!lines.every((l) => /^[-*] /.test(l))) return <pre className="mm-core">{text}</pre>;
  return (
    <ul className="mm-core">
      {lines.map((l, i) => (
        <li key={i}>
          <Inline text={l.slice(2)} />
        </li>
      ))}
    </ul>
  );
}

function CoreSection({ core, onChanged }: { core: MemOverview["core"]; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useDraft("siempre", core.text);
  const [saving, setSaving] = useState(false);
  /** Lo que decía al abrirlo. */
  const was = useRef(core.text);
  const edit = () => ((was.current = core.text), setEditing(true));
  const tokens = Math.ceil(text.trim().length / 3.5);
  const over = tokens > core.cap;
  const save = async () => {
    setSaving(true);
    try {
      const before = core.text;
      await memoryCore(text);
      drafts.delete("siempre");
      setEditing(false);
      onChanged();
      notify(before === was.current ? "Guardado: va en todas las conversaciones nuevas" : "Guardado. Había cambiado mientras escribías: «Deshacer» regresa esa versión.", { undo: () => void memoryCore(before).then(onChanged, toastError) });
    } catch (e) {
      toastError(e);
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="mm-sec" aria-labelledby="mm-core-h" data-flip="s:core">
      <div className="mm-sec-head">
        <h2 id="mm-core-h">Siempre presente</h2>
        <span className={`mm-count${over ? " is-over" : ""}`} title="Lo que cuesta en cada conversación">
          {editing ? tokens : core.tokens} de {core.cap} tokens
        </span>
        <span className="rule" />
        {!editing && (
          <IconButton icon="edit" label="Editar lo que siempre va" onClick={edit} />
        )}
      </div>
      {editing ? (
        <div className="mm-core-edit">
          <textarea
            className="well mm-textarea"
            ref={focusHere}
            rows={Math.max(3, text.split("\n").length + 1)}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setEditing(false);
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void save();
            }}
            aria-label="Lo que siempre va"
          />
          <p className={`mm-hint${over ? " is-over" : ""}`}>
            {over
              ? `Se pasa por ${tokens - core.cap} tokens: Pilas cortará el final. Deja solo lo que vale para toda tarea y no cambia.`
              : "Va en cada conversación: quién eres, cómo te gusta trabajar, lo que nunca cambia."}
          </p>
          <div className="mm-row-actions">
            <Button size="sm" variant="ghost" onClick={() => (setEditing(false), drafts.delete("siempre"))}>
              Cancelar
            </Button>
            <Button size="sm" variant="primary" kbd="Ctrl Enter" sending={saving} onClick={() => void save()}>
              Guardar
            </Button>
          </div>
        </div>
      ) : core.text.trim() ? (
        <CoreText text={core.text.trim()} />
      ) : (
        <p className="mm-empty">
          Vacío.{" "}
          <button type="button" className="linkbtn" onClick={edit}>
            Escribe lo que Pilas debe tener siempre presente
          </button>
          .
        </p>
      )}
    </section>
  );
}

// ─────────────────────────────── Una nota ───────────────────────────────

/** Las notas, con una sola parada de Tab: ↑/↓ van de una a otra, Enter la abre y X o Espacio la elige. */
function NoteList({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const keys = useRows(box, ".mm-row-main");
  return (
    <div className="mm-list" ref={box} onKeyDown={keys}>
      {children}
    </div>
  );
}

function NoteRow({ n, data, showScope, checked, onCheck, onOpen }: { n: MemNote; data: MemOverview; showScope: boolean; checked: boolean; onCheck: () => void; onOpen: () => void }) {
  const badge = expired(n) ? (["routine", "Venció"] as [StateTone, string]) : STATE_BADGE[n.state];
  return (
    <div className={`mm-row${checked ? " is-checked" : ""}`} data-note={n.id} data-row data-flip={n.id}>
      <input type="checkbox" className="mm-check" checked={checked} onChange={onCheck} aria-label={`Elegir «${n.text.slice(0, 60)}»`} />
      <button
        type="button"
        className="mm-row-main"
        data-first
        aria-expanded={false}
        aria-keyshortcuts="x"
        onClick={onOpen}
        onKeyDown={(e) => {
          if ((e.key !== "x" && e.key !== " ") || e.metaKey || e.ctrlKey || e.altKey) return;
          e.preventDefault();
          onCheck();
        }}
      >
        <span className="mm-row-text"><Inline text={n.text} /></span>
        <span className="mm-row-meta">
          {badge && <StateBadge tone={badge[0]}>{badge[1]}</StateBadge>}
          {n.pinned && (
            <span className="mm-pin" title="Fijada: no cambia de estado sola">
              <Icon name="pin" small />
            </span>
          )}
          {n.inNotebook && (
            <span className="mm-pin" title="En el cuaderno: va en cada tarea de su proyecto">
              <Icon name="list" small />
            </span>
          )}
          <span>{KIND_NAME[n.kind]}</span>
          {showScope && <span>· {scopeName(n, data)}</span>}
          <span>· {helpText(n)}</span>
          {!n.vector && n.state !== "archived" && <span title="Solo se encuentra por palabras">· sin vector</span>}
          {n.stale && n.state !== "doubt" && n.state !== "archived" && <span title={`${STALE_DAYS} días sin que ayudara ni la confirmaras: ya no entra sola`}>· sin refuerzo</span>}
          {n.tags.map((t) => (
            <span key={t} className="mm-tag">
              #{t}
            </span>
          ))}
        </span>
      </button>
      <span className="mm-row-when" title={whenAt(n.updatedAt)}>
        {fmtAgo(n.updatedAt)}
      </span>
    </div>
  );
}

const toDate = (ms: number | null) => (ms ? new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 10) : "");
const fromDate = (v: string) => (v ? new Date(`${v}T23:59:59`).getTime() : null);

/** Lo que corregiste en una nota y todavía no guardas: abrir otra no lo tira. */
const edits = new Map<string, string>();

function NoteCard({ n, data, onClose, onChanged }: { n: MemNote; data: MemOverview; onClose: () => void; onChanged: () => void }) {
  const [text, setText] = useState(() => edits.get(n.id) ?? n.text);
  const [events, setEvents] = useState<MemEvent[] | null>(null);
  const story = useRetry();
  const [tagDraft, setTagDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [showBefore, setShowBefore] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const stamp = useMemoryStamp();
  const known = useRef(n.text);
  useEffect(() => {
    const before = known.current;
    known.current = n.text;
    setText((t) => (t.trim() === before.trim() ? n.text : t));
  }, [n.text]);
  useEffect(() => void (text.trim() !== n.text ? edits.set(n.id, text) : edits.delete(n.id)), [text, n.id, n.text]);
  useEffect(() => {
    let alive = true;
    memoryNote(n.id).then(
      (r) => alive && (setEvents(r.events), story.setError(null)),
      (e) => alive && story.setError(cantRead("su historia", e)),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [n.id, stamp, story.n]);
  useLayoutEffect(() => {
    ref.current?.scrollIntoView({ block: "nearest", behavior: glide() });
    offerFocus(ref.current);
  }, []);
  const dests = destinations(data);
  const dirty = text.trim() !== n.text;
  const patch = async (p: Parameters<typeof memoryUpdate>[1], msg?: string) => {
    setSaving(true);
    try {
      const before: Parameters<typeof memoryUpdate>[1] = {};
      for (const k of Object.keys(p) as Array<keyof typeof p>) (before as any)[k] = k === "scope" ? n.scope : k === "project" ? n.project : (n as any)[k];
      if (p.scope === "project" || p.scope === "global") before.project = n.project;
      await memoryUpdate(n.id, p);
      onChanged();
      if (msg) notify(msg, { undo: () => void memoryUpdate(n.id, before).then(onChanged, toastError) });
    } catch (e) {
      toastError(e);
    } finally {
      setSaving(false);
    }
  };
  const setState = async (state: MemState, msg: string) => {
    try {
      const prev = n.state;
      await memorySetState([n.id], state);
      onChanged();
      notify(msg, { undo: () => void memorySetState([n.id], prev).then(onChanged, toastError) });
      if (state === "archived") onClose();
    } catch (e) {
      toastError(e);
    }
  };
  const tags = useRef(n.tags);
  useEffect(() => void (tags.current = n.tags), [n.tags]);
  const setTags = (next: string[]) => void patch({ tags: (tags.current = next) });
  const addTag = () => {
    const t = tagDraft.trim();
    if (!t) return;
    setTagDraft("");
    setTags([...tags.current, t]);
  };
  const origin = n.origin ? ORIGIN[n.origin] : "La guardó Pilas";
  const rated = n.useful + n.notUseful;
  const trash = n.state === "archived";

  return (
    <div
      className="surface mm-card"
      ref={ref}
      data-note={n.id}
      data-flip={n.id}
      role="group"
      aria-label="Nota abierta"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented) return;
        // Con cambios sin guardar no se cierra: vuelve al texto, y ahí Esc lo deja como estaba.
        if (dirty) give(field.current);
        else onClose();
      }}
    >
      <div className="mm-card-head">
        <Select
          size="sm"
          variant="quiet"
          ariaLabel="Tipo"
          value={n.kind === "lesson" ? "lesson" : "fact"}
          onChange={(v) => void patch({ kind: v as MemKind }, `Ahora es ${v === "lesson" ? "una lección" : "un dato"}`)}
          below
          align="start"
          options={[
            { value: "lesson", label: "Lección", hint: "algo que aprendió haciendo" },
            { value: "fact", label: "Dato", hint: "algo estable de ti o del proyecto" },
          ]}
        />
        <Select
          size="sm"
          variant="quiet"
          ariaLabel="Vale para"
          value={n.scope === "global" ? "*" : (dests.find((d) => d.key && n.project && normKey(d.key) === normKey(n.project))?.key ?? "*")}
          onChange={(v) => void patch(v === "*" ? { scope: "global" } : { scope: "project", project: v }, v === "*" ? "Ahora vale para todo" : `Ahora es de «${dests.find((d) => d.key === v)?.name}»`)}
          below
          align="start"
          options={dests.map((d) => ({ value: d.key ?? "*", label: d.key ? d.name : `${GLOBAL_NAME} (todos los proyectos)`, icon: d.key ? ("folder" as const) : ("tray" as const) }))}
        />
        {STATE_BADGE[n.state] && <StateBadge tone={STATE_BADGE[n.state]![0]}>{STATE_BADGE[n.state]![1]}</StateBadge>}
        <span className="rule" />
        {!trash && (
          <IconButton
            icon="pin"
            label={n.pinned ? "Quitar fijada" : n.scope === "project" ? "Fijar: va primero en el cuaderno del proyecto y no cambia de estado sola" : "Fijar: no cambia de estado sola"}
            className={n.pinned ? "is-pressed" : undefined}
            onClick={() => void patch({ pinned: !n.pinned }, n.pinned ? "Ya no está fijada" : "Fijada")}
          />
        )}
        {trash ? (
          <Button size="sm" icon="undo" onClick={() => void setState("active", "De vuelta")}>
            Restaurar
          </Button>
        ) : (
          <IconButton icon="trash" label="Archivar (a la Papelera, 30 días)" onClick={() => void setState("archived", "A la Papelera")} />
        )}
        <IconButton icon="x" label="Cerrar" aria-expanded onClick={onClose} />
      </div>
      <textarea
        ref={field}
        className="well mm-textarea"
        value={text}
        rows={Math.max(2, Math.ceil(text.length / 90))}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && dirty) {
            e.preventDefault();
            setText(n.text);
          }
          if (e.key === "Enter" && !e.shiftKey && dirty) {
            e.preventDefault();
            void patch({ text }, "Corregida");
          }
        }}
        aria-label="Texto de la nota"
      />
      {dirty && (
        <div className="mm-row-actions">
          <span className="mm-hint">Enter guarda · Esc deja como estaba</span>
          <Button size="sm" variant="ghost" onClick={() => setText(n.text)}>
            Cancelar
          </Button>
          <Button size="sm" variant="primary" sending={saving} onClick={() => void patch({ text }, "Corregida")}>
            Guardar
          </Button>
        </div>
      )}
      {n.state === "pending" || n.state === "new" || n.state === "doubt" ? (
        <div className="mm-row-actions">
          <Button size="sm" variant="primary" icon="check" onClick={() => void setState("active", "Confirmada")}>
            Está bien
          </Button>
        </div>
      ) : null}
      <div className="mm-facts">
        <div className="mm-tags">
          <Icon name="tag" small />
          {n.tags.map((t) => (
            <span key={t} className="mm-tag is-edit">
              #{t}
              <button type="button" aria-label={`Quitar #${t}`} onClick={() => setTags(tags.current.filter((x) => x !== t))}>
                <Icon name="x" small />
              </button>
            </span>
          ))}
          <input
            className="mm-tag-input"
            value={tagDraft}
            placeholder={n.tags.length ? "otra etiqueta" : "agrega una etiqueta (voz, deploy, cliente-acme…)"}
            onChange={(e) => setTagDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === ",") {
                e.preventDefault();
                addTag();
              } else if (e.key === "Escape" && tagDraft) {
                e.preventDefault();
                setTagDraft("");
              }
            }}
            onBlur={addTag}
            aria-label="Agregar etiqueta"
          />
        </div>
        <div className="mm-expires">
          <Icon name="clock" small />
          <span>Vale hasta</span>
          <DateField value={toDate(n.expiresAt)} label="Vale hasta" placeholder="siempre" onChange={(d) => void patch({ expiresAt: fromDate(d) }, d ? "Con fecha: al pasar deja de usarse sola" : "Ya no tiene fecha")} />
        </div>
        <p className="mm-fact">
          {origin}
          {n.task && (
            <>
              {" en "}
              <button type="button" className="linkbtn" onClick={() => navigate({ kind: "task", id: n.task!.id })}>
                «{n.task.title}»
              </button>
            </>
          )}{" "}
          · {dayShort(n.createdAt)}
        </p>
        <p className="mm-fact">
          {rated ? `Ayudó ${n.useful} ${n.useful === 1 ? "vez" : "veces"} · no venía al caso ${n.notUseful}` : "Sin calificar"} · usada {n.uses} {n.uses === 1 ? "vez" : "veces"}
          {n.lastUsed ? ` · la última, ${fmtSince(n.lastUsed)}` : ""}
          {!n.vector && " · sin vector: solo se encuentra por palabras"}
        </p>
        {!trash && n.scope === "project" && n.kind !== "episode" && <NotebookFact n={n} data={data} patch={patch} />}
        {n.evidenceShown.length > 0 && (
          <p className="mm-fact" title="Archivos y scripts de package.json: se comprueba que sigan ahí justo antes de usarla; si falta uno, queda en duda">
            Se apoya en{" "}
            {n.evidenceShown.map((p, i) => (
              <span key={p}>
                {i > 0 && ", "}
                <code className={`mm-evid${n.missing.includes(p) ? " is-missing" : ""}`}>{p}</code>
                {n.missing.includes(p) && " (ya no existe)"}
              </span>
            ))}
          </p>
        )}
        {n.stale && !trash && (
          <p className="mm-fact">
            Sin refuerzo desde el {dayShort(n.reinforcedAt)}: ya no entra sola.{" "}
            <button type="button" className="linkbtn" onClick={() => void setState("active", "Sigue vigente: otros 90 días")}>
              Sigue vigente
            </button>
          </p>
        )}
      </div>
      <div className="mm-history">
        <h3>Historia</h3>
        {story.error ? (
          <Empty line error={story.error} onRetry={story.retry} />
        ) : events === null ? (
          <p className="mm-hint">…</p>
        ) : events.length === 0 ? (
          <p className="mm-hint">Sin historia guardada (es de antes de que Memoria la llevara).</p>
        ) : (
          <ol>
            {events.slice(0, 40).map((e) => (
              <li key={e.id}>
                <span className="mm-h-when">{dayShort(e.at)}</span>
                <span className="mm-h-what">
                  {eventText(e)}
                  {e.task && (
                    <>
                      {" en "}
                      <button type="button" className="linkbtn" onClick={() => navigate({ kind: "task", id: e.task!.id })}>
                        «{e.task.title}»
                      </button>
                    </>
                  )}
                  {e.kind === "edited" && typeof e.detail?.before === "string" && (
                    <>
                      {" · "}
                      <button type="button" className="linkbtn" onClick={() => setShowBefore((v) => (v === e.id ? null : e.id))}>
                        {showBefore === e.id ? "ocultar" : "ver cómo decía"}
                      </button>
                      {showBefore === e.id && <q className="mm-before">{e.detail.before}</q>}
                    </>
                  )}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

/** En la nota abierta: si va en el cuaderno de su proyecto, por qué, y cómo cambiarlo. */
function NotebookFact({ n, data, patch }: { n: MemNote; data: MemOverview; patch: (p: Parameters<typeof memoryUpdate>[1], msg?: string) => Promise<void> }) {
  const name = scopeName(n, data);
  const left = !!n.project && Object.entries(data.notebooks ?? {}).some(([k, b]) => normKey(k) === normKey(n.project!) && b.left.includes(n.id));
  const [text, action, run] = n.inNotebook
    ? [`En el cuaderno de «${name}» (${whyInBook(n)}): va en cada tarea de ahí.`, "Sacarla", () => patch({ notebookOff: true }, "Fuera del cuaderno: entra solo cuando venga al caso")]
    : n.notebookOff
      ? ["La sacaste del cuaderno: entra solo cuando viene al caso.", "Regresarla", () => patch({ notebookOff: false }, "De vuelta en el cuaderno")]
      : left
        ? ["Califica para el cuaderno pero no cabe: entra cuando viene al caso.", "Fijarla", () => patch({ pinned: true }, "Fijada: va primero en el cuaderno")]
        : n.state === "active" || n.state === "new"
          ? ["Entra a una tarea solo cuando viene al caso.", "Ponerla en el cuaderno", () => patch({ pinned: true, notebookOff: false }, "En el cuaderno: va en cada tarea del proyecto")]
          : [null, null, null];
  if (!text) return null;
  return (
    <p className="mm-fact">
      <Icon name="list" small /> {text}{" "}
      <button type="button" className="linkbtn" onClick={() => void run!()}>
        {action}
      </button>
    </p>
  );
}

const BY: Record<string, string> = { user: "tú", retro: "la retrospectiva", tool: "Pilas", import: "una importación", pilas: "Pilas" };
const STATE_WORD: Record<string, string> = { new: "nueva", active: "confirmada", doubt: "en duda", pending: "en espera", archived: "a la Papelera" };
function eventText(e: MemEvent): string {
  const d = e.detail ?? {};
  const by = BY[d.by as string] ?? "Pilas";
  switch (e.kind) {
    case "created": {
      const base = d.origin === "user" ? "La enseñaste" : d.origin === "retro" ? "Pilas la aprendió al revisar una conversación" : "Pilas la guardó";
      if (d.reason === "external") return `${base}, en espera: la conversación leyó ${listShort((d.sources as string[] | undefined) ?? ["algo de fuera"])}`;
      if (d.reason === "risky") return `${base}, en espera: ${(d.flags as string[] | undefined)?.join(", ") ?? "parecía riesgosa"}`;
      return base;
    }
    case "imported":
      return `Llegó en «${d.title ?? "una importación"}»${Array.isArray(d.flags) && d.flags.length ? ` (${d.flags.join(", ")})` : ""}`;
    case "edited":
      return d.by === "user" ? "La corregiste" : `La corrigió ${by}`;
    case "used":
      return "Se usó";
    case "rated":
      return d.verdict === "useful" ? `Ayudó${d.reason === "reforzada" ? " (la volvió a aprender)" : ""}` : d.verdict === "wrong" ? "Dijeron que era incorrecta" : "No venía al caso";
    case "state": {
      const to = STATE_WORD[d.to as string] ?? d.to;
      if (d.by === "user") return d.reason === "core" ? "La pasaste a Siempre presente" : d.reason === "trusted" ? "Lista: confiaste en lo que leyó" : d.reason === "old" ? "A la Papelera: ya había caducado" : d.reason === "undo" ? "Deshiciste el cambio" : `La pasaste a ${to}`;
      if (d.reason === "external") return `Pasó a ${to}: la corrigió una conversación que leyó ${listShort((d.sources as string[] | undefined) ?? ["algo de fuera"])}`;
      if (d.reason === "risky") return `Pasó a ${to}: ${(d.flags as string[] | undefined)?.join(", ") ?? "parecía riesgosa"}`;
      if (d.reason === "evidence") return `Pasó a ${to}: ya no existe ${Array.isArray(d.missing) ? (d.missing as string[]).map(evidShort).join(", ") : "un archivo que cita"}`;
      if (d.reason === "stale") return `Pasó a ${to}: ${STALE_DAYS} días sin refuerzo`;
      if (d.reason === "doubt-30") return "A la Papelera: llevaba un mes en duda";
      return `Pasó a ${to}`;
    }
    case "evidence":
      return `Se apoya en ${Array.isArray(d.paths) ? (d.paths as string[]).map((p) => p.split(/[\\/]/).pop()).join(", ") : "archivos del proyecto"}`;
    case "scope":
      return d.to ? "Se movió a un proyecto" : "Ahora vale para todo";
    case "kind":
      return d.to === "lesson" ? "Ahora es una lección" : "Ahora es un dato";
    case "tags":
      return `Etiquetas: ${(d.to as string[] | undefined)?.map((t) => `#${t}`).join(" ") || "ninguna"}`;
    case "pinned":
      return d.to ? "La fijaste" : "Dejó de estar fijada";
    case "expires":
      return d.to ? `Vale hasta el ${dayShort(d.to as number)}` : "Ya no tiene fecha";
    case "merged":
      return d.into ? "Se unió a otra nota" : `Absorbió ${Array.isArray(d.from) ? d.from.length : 1} ${Array.isArray(d.from) && d.from.length > 1 ? "notas" : "nota"}`;
    default:
      return e.kind;
  }
}

// ─────────────────────────────── Enseñar ───────────────────────────────

function TeachCard({ data, scope, onClose, onChanged, onOpen }: { data: MemOverview; scope: string; onClose: () => void; onChanged: () => void; onOpen: (id: string) => void }) {
  const dests = destinations(data);
  const start = scope === "all" || scope === "global" || scope === "trash" ? null : (dests.find((d) => d.key && normKey(d.key) === normKey(scope))?.key ?? null);
  const [text, setText] = useDraft("ensenar");
  const [kind, setKind] = useState<MemKind>("fact");
  const [dest, setDest] = useState<string | null>(start);
  const [tags, setTags] = useState("");
  const [saving, setSaving] = useState(false);
  const [similar, setSimilar] = useState<MemNote | null>(null);
  const box = useRef<HTMLDivElement>(null);
  usePanel(box, onClose);
  const save = async (force = false) => {
    if (!text.trim() || saving) return;
    setSaving(true);
    try {
      const r = await memoryCreate({ text, kind, scope: dest ? "project" : "global", project: dest, tags: tags.split(/[,\s]+/).filter(Boolean), force });
      if (r.status === "similar") {
        setSimilar(r.note);
        return;
      }
      onChanged();
      if (drafts.get("ensenar") === text) setText("");
      setSimilar(null);
      notify("Aprendido: se usa desde la próxima tarea", { undo: () => void memorySetState([r.note.id], "archived").then(onChanged, toastError) });
    } catch (e) {
      toastError(e);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="surface mm-card mm-teach" data-flip="teach" ref={box}>
      <div className="mm-card-head">
        <h3>Enseñar a Pilas</h3>
        <span className="rule" />
        <IconButton icon="x" label="Cerrar" onClick={onClose} />
      </div>
      <textarea
        className="well mm-textarea"
        ref={focusHere}
        rows={3}
        value={text}
        placeholder="Una sola idea, completa: «El tono de Acme es cercano y sin tecnicismos», «En este repo las pruebas corren con npm test»."
        onChange={(e) => {
          setText(e.target.value);
          setSimilar(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void save();
          }
        }}
        aria-label="Lo que Pilas debe saber"
      />
      <div className="mm-teach-opts">
        <Select
          size="sm"
          variant="quiet"
          ariaLabel="Tipo"
          value={kind}
          onChange={(v) => setKind(v as MemKind)}
          below
          align="start"
          options={[
            { value: "fact", label: "Dato", hint: "algo estable de ti, tu equipo o el proyecto" },
            { value: "lesson", label: "Lección", hint: "una regla aprendida" },
          ]}
        />
        <Select
          size="sm"
          variant="quiet"
          ariaLabel="Vale para"
          value={dest ?? "*"}
          onChange={(v) => setDest(v === "*" ? null : v)}
          below
          align="start"
          options={dests.map((d) => ({ value: d.key ?? "*", label: d.key ? d.name : `${GLOBAL_NAME} (todos los proyectos)`, icon: d.key ? ("folder" as const) : ("tray" as const) }))}
        />
        <input className="well mm-tags-field" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="etiquetas (opcional)" aria-label="Etiquetas" />
        <span className="rule" />
        <Button size="sm" variant="primary" sending={saving} disabled={!text.trim()} onClick={() => void save()}>
          Enseñar
        </Button>
      </div>
      {similar && (
        <div className="mm-similar">
          <Icon name="alert" small />
          <span>
            Ya sabe algo parecido: <q>{similar.text}</q>
          </span>
          <button type="button" className="linkbtn" onClick={() => onOpen(similar.id)}>
            ver esa
          </button>
          <button type="button" className="linkbtn" onClick={() => void save(true)}>
            guardar igual
          </button>
        </div>
      )}
    </div>
  );
}

// ─────────────────────────────── Unir ───────────────────────────────

export function MergeCard({ data, ids, onClose, onChanged }: { data: MemOverview; ids: string[]; onClose: () => void; onChanged: () => void }) {
  const notes = ids.map((id) => data.notes.find((n) => n.id === id)).filter((n): n is MemNote => !!n);
  const longest = [...notes].sort((a, b) => b.text.length - a.text.length)[0]?.text ?? "";
  const [text, setText] = useState(longest);
  const [saving, setSaving] = useState(false);
  const scopes = new Set(notes.map((n) => scopeName(n, data)));
  const save = async () => {
    setSaving(true);
    try {
      await memoryMerge(ids, text);
      onChanged();
      onClose();
      notify(`Unidas: ${notes.length - 1} ${notes.length === 2 ? "nota quedó" : "notas quedaron"} en la Papelera`);
    } catch (e) {
      toastError(e);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="surface mm-card mm-merge" data-flip="merge">
      <div className="mm-card-head">
        <h3>Unir {notes.length} notas</h3>
        <span className="rule" />
        <IconButton icon="x" label="Cerrar" onClick={onClose} />
      </div>
      <ul className="mm-merge-list">
        {notes.map((n) => (
          <li key={n.id}><Inline text={n.text} /></li>
        ))}
      </ul>
      {scopes.size > 1 && <p className="mm-hint is-over">Son de alcances distintos ({[...scopes].join(", ")}): la unida se queda en el de la más vieja.</p>}
      <textarea className="well mm-textarea" rows={3} value={text} onChange={(e) => setText(e.target.value)} aria-label="Cómo queda" />
      <div className="mm-row-actions">
        <span className="mm-hint">Se queda la más vieja (con su historia y sus calificaciones sumadas); las demás van a la Papelera.</span>
        <Button size="sm" variant="ghost" onClick={onClose}>
          Cancelar
        </Button>
        <Button size="sm" variant="primary" icon="merge" sending={saving} disabled={!text.trim()} onClick={() => void save()}>
          Unir
        </Button>
      </div>
    </div>
  );
}

// ─────────────────────────────── Selección ───────────────────────────────

/** Regresar una nota a donde estaba. */
const memBack = (x: MemNote) => () => memoryUpdate(x.id, x.scope === "project" ? { scope: "project", project: x.project } : { scope: "global" });

function SelectionBar({
  data,
  ids,
  trash,
  onClear,
  onCarry,
  onMerge,
  onChanged,
}: {
  data: MemOverview;
  ids: string[];
  trash: boolean;
  onClear: () => void;
  onCarry: (ids: string[]) => void;
  onMerge: (ids: string[]) => void;
  onChanged: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const [sure, setSure] = useState(false);
  const [tagging, setTagging] = useState(false);
  const [tag, setTag] = useState("");
  const notes = ids.map((id) => data.notes.find((n) => n.id === id)).filter((n): n is MemNote => !!n);
  const n = notes.length;
  const plural = n === 1 ? "nota" : "notas";
  const state = async (s: MemState, text: string) => {
    try {
      const before = notes.map((x) => [x.id, x.state] as const);
      await memorySetState(ids, s);
      onClear();
      onChanged();
      notify(text, {
        undo: () => {
          const groups = new Map<MemState, string[]>();
          for (const [id, st] of before) groups.set(st, [...(groups.get(st) ?? []), id]);
          void Promise.all([...groups].map(([st, g]) => memorySetState(g, st))).then(onChanged, toastError);
        },
      });
    } catch (e) {
      toastError(e);
    }
  };
  const move = async (key: string | null, name: string) => {
    try {
      for (const x of notes) await memoryUpdate(x.id, key ? { scope: "project", project: key } : { scope: "global" });
      onClear();
      onChanged();
      const back = notes.map((x) => memBack(x));
      notify(`${n} ${plural} ahora ${key ? `en «${name}»` : "valen para todo"}`, { undo: () => void Promise.all(back.map((f) => f())).then(onChanged, toastError) });
    } catch (e) {
      toastError(e);
    }
  };
  const addTag = async () => {
    const t = tag.trim();
    if (!t) return;
    try {
      const without = notes.filter((x) => !x.tags.includes(t.toLowerCase()));
      for (const x of without) await memoryUpdate(x.id, { tags: [...x.tags, t] });
      setTag("");
      setTagging(false);
      onChanged();
      notify(`#${t.toLowerCase().replace(/\s+/g, "-")} en ${n} ${plural}`, { undo: () => void Promise.all(without.map((x) => memoryUpdate(x.id, { tags: x.tags }))).then(onChanged, toastError) });
    } catch (e) {
      toastError(e);
    }
  };
  const forgetNow = async () => {
    try {
      const r = await memoryForgetNow(ids);
      onClear();
      onChanged();
      notify(`Borradas para siempre: ${r.gone.length}`);
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <div className="mm-selbar" role="region" aria-label="Notas elegidas">
      <span className="mm-selbar-n">
        {n} {n === 1 ? "elegida" : "elegidas"}
      </span>
      {trash ? (
        <>
          <Button size="sm" icon="undo" onClick={() => void state("active", `${n} de vuelta`)}>
            Restaurar
          </Button>
          {sure ? (
            <>
              <span>¿Seguro?</span>
              <Button size="sm" variant="danger" onClick={() => void forgetNow()}>
                Sí, borrar
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setSure(false)}>
                No
              </Button>
            </>
          ) : (
            <Button size="sm" variant="danger" onClick={() => setSure(true)}>
              Borrar para siempre
            </Button>
          )}
        </>
      ) : tagging ? (
        <>
          <input className="well mm-selbar-tag" autoFocus value={tag} placeholder="etiqueta" onChange={(e) => setTag(e.target.value)} onKeyDown={(e) => (e.key === "Enter" ? void addTag() : e.key === "Escape" ? setTagging(false) : undefined)} aria-label="Etiqueta para las elegidas" />
          <Button size="sm" variant="primary" onClick={() => void addTag()}>
            Etiquetar
          </Button>
        </>
      ) : (
        <>
          <Button size="sm" variant="ghost" icon="trash" onClick={() => void state("archived", `${n} ${plural} a la Papelera`)}>
            Archivar
          </Button>
          <span className="mm-menu-wrap">
            <Button size="sm" variant="ghost" icon="folder" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)} className={menu ? "is-pressed" : undefined}>
              Mover a…
            </Button>
            {menu && (
              <PopMenu
                onClose={() => setMenu(false)}
                options={destinations(data).map((d) => ({ key: d.key ?? "*", label: d.name, icon: d.key ? ("folder" as const) : ("tray" as const), onSelect: () => void move(d.key, d.name) }))}
              />
            )}
          </span>
          <Button size="sm" variant="ghost" icon="tag" onClick={() => setTagging(true)}>
            Etiquetar
          </Button>
          {n >= 2 && (
            <Button size="sm" variant="ghost" icon="merge" onClick={() => onMerge(ids)}>
              Unir
            </Button>
          )}
          <Button size="sm" icon="upload" onClick={() => onCarry(ids)}>
            Llevar…
          </Button>
        </>
      )}
      <span className="rule" />
      <IconButton icon="x" label="Soltar la selección" onClick={onClear} />
    </div>
  );
}

export { DAY };
