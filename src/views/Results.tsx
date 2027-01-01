/**
 * Tarea › Resultados (F2.7). Sin copias aisladas, cada intento cambia la carpeta de verdad; aquí se
 * revisa lo que hizo —su resumen (el último mensaje), los archivos que cambió con sus diferencias
 * (del diario de cambios y sus copias: se ven aunque ya no estén en la carpeta), los documentos
 * nuevos y las capturas— y se decide: deshacer o volver a aplicar (todo o por archivo) y con qué
 * intento quedarse. También los diálogos de *Otro intento* y *Descartar*.
 */
import { cantRead, Dialog, Empty, Tag, IconButton, useRetry, glide } from "../ui";
import { Button } from "../ui/Button";
import { Icon } from "../ui/icons";
import { ViewSection } from "../ui/View";
import { isField } from "../ui/focus";
import { createContext, Fragment, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { navigate } from "../nav";
import {
  FILE_STATE_LABEL,
  RUN_STATE_LABEL,
  revertSummary,
  runChanges,
  runFileReview,
  runKeepAttempt,
  runNewAttempt,
  runRevert,
  type FileChange,
  type FileReview,
  type Hunk,
  type Project,
  type RevertReport,
  type Run,
  type Task,
} from "../work/api";
import { drafts, useDraft } from "../work/drafts";
import { GitSection } from "./GitSection";
import { lineComment } from "../work/at";
import { inReadingOrder, markRead, tierOf, useRead } from "../work/reading";
import { useWork } from "../work/store";
import { useModels } from "../work/catalog";
import { ModelSelect, ThinkingSelect } from "../work/models";
import { workerLabel } from "../work/workers";
import { ACTIVE_STATES } from "../pi/runViews";
import type { Item } from "../pi/store";
import { Markdown } from "../components/Markdown";
import { toast, toastError } from "../components/ui";
import { num } from "../ui/work/time";
import { base } from "../ui/work/Turn";
import { ToolShot } from "../ui/work/Work";

export const shortPath = (p: string) => p.replace(/^C:\\Users\\[^\\]+/i, "~");

/** Ruta relativa a la carpeta de la tarea si está dentro (sin distinguir mayúsculas, como Windows). */
export const relPath = (p: string, cwd: string) => {
  const base = cwd.replace(/[\\/]+$/, "").toLowerCase();
  const low = p.toLowerCase();
  return low.startsWith(`${base}\\`) || low.startsWith(`${base}/`) ? p.slice(base.length + 1) : shortPath(p);
};

/** «glm-5.4», «Revisor de cambios», «Claude Code · Sonnet» o «Claude Code (lo dirige glm-5.4)». */
export const whoDid = (r: Run) => {
  const model = r.model ? workerLabel(r.model, undefined, true) : null;
  return r.via === "claude_code" ? `Claude Code${model ? ` (lo dirige ${model})` : ""}` : (model ?? "modelo predeterminado");
};

/** Archivos que cambió una ejecución, al día (mientras edita llegan varios avisos: se pide una vez). */
export function useRunChanges(runId: string | null): { files: FileChange[] | null; error: string | null; retry: () => void } {
  const rev = useWork((s) => (runId ? (s.changesRev[runId] ?? 0) : 0));
  const [got, setGot] = useState<{ runId: string; files: FileChange[] } | null>(null);
  const { error, setError, n, retry } = useRetry();
  useEffect(() => {
    if (!runId) return;
    let alive = true;
    // «Sin cambios» cuando sí los hay puede costar trabajo: si no se pudo leer, se dice.
    const load = () =>
      runChanges(runId).then(
        (files) => alive && (setError(null), setGot({ runId, files })),
        (e) => alive && setError(cantRead("los cambios", e)),
      );
    const t = setTimeout(() => void load(), rev ? 300 : 0);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, rev, n]);
  return { files: got && got.runId === runId ? got.files : null, error, retry };
}

/** Cuántos archivos tienen hoy cambios de algún intento de la tarea (aplicados, aunque sea en parte). Si no se pudo saber, falla: quien
 *  descarta o empieza de nuevo decide con este número. */
export async function appliedCount(runs: Run[]): Promise<number> {
  const lists = await Promise.all(runs.map((r) => runChanges(r.id)));
  return new Set(lists.flat().filter((f) => f.state === "applied" || f.state === "partial").map((f) => f.key)).size;
}

function counts(files: FileChange[]) {
  const n = (...s: FileChange["state"][]) => files.filter((f) => s.includes(f.state)).length;
  return { applied: n("applied", "partial"), undone: n("undone", "partial"), blocked: n("conflict", "missing") };
}

/** Encabezado de la tarea: «3 archivos cambiados +12 −3» (abre Resultados). */
export function ChangesSummary({ files, onOpen }: { files: FileChange[] | null; onOpen: () => void }) {
  if (!files || files.length === 0) return null;
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const shared = files.filter((f) => f.also.length > 0).length;
  const c = counts(files);
  return (
    <div className="changed-files">
      <button type="button" className="linkbtn" onClick={onOpen} title="Ver las diferencias en Cambios">
        {files.length === 1 ? "1 archivo cambiado" : `${files.length} archivos cambiados`}
      </button>
      <span className="delta">
        +{num(added)} −{num(removed)}
      </span>
      {c.applied === 0 && c.undone > 0 && <Tag small>deshechos</Tag>}
      {shared > 0 && (
        <Tag small tone="attn" icon="alert" title="Pilas ordenó los cambios para que no se pisaran (cada tarea leyó lo de la otra antes de cambiarlo). Revisa que juntos tengan sentido.">
          {shared === 1 ? "1 archivo también lo cambió otra tarea" : `${shared} archivos también los cambió otra tarea`}
        </Tag>
      )}
    </div>
  );
}

/** El archivo que tocaste o que tiene el foco: de ese es la V. Recién llegado no hay ninguno, y una «v» es la primera letra de tu
 *  mensaje (views/Task.tsx). */
let touched: string | null = null;
export const onFile = () => touched !== null;

/** Comentar una línea: va a la caja de abajo. */
type Comments = { add: (text: string) => void; remove: (text: string) => void };
/** Lo que lleva la caja. Solo lo leen las notas ya puestas: así ni cada letra ni cada pedazo de respuesta vuelven a pintar las diferencias. */
const Draft = createContext("");

/** Escribirlo, justo debajo de su línea. */
function CommentForm({ line, onAdd, onClose }: { line: string; onAdd: (said: string) => void; onClose: () => void }) {
  const [said, setSaid] = useDraft(`linea:${line}`);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    box.current?.focus({ preventScroll: true });
    box.current?.parentElement?.scrollIntoView({ block: "nearest" });
  }, []);
  const add = () => (said.trim() ? (setSaid(""), onAdd(said)) : box.current?.focus());
  return (
    <div className="line-form">
      <textarea
        ref={box}
        rows={2}
        value={said}
        aria-label="Comentario sobre esta línea"
        placeholder="Qué cambiarías aquí"
        onChange={(e) => setSaid(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          } else if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            add();
          }
        }}
      />
      <Button size="sm" variant="ghost" onClick={onClose}>
        Cancelar
      </Button>
      <Button size="sm" variant="secondary" data-kbd="Enter" onClick={add}>
        Agregar al mensaje
      </Button>
    </div>
  );
}

/** Lo que ya sumaste a tu mensaje: se ve mientras siga ahí (al mandarlo se va). */
function LineNote({ said, text, onRemove }: { said: string; text: string; onRemove: (text: string) => void }) {
  if (!useContext(Draft).includes(text)) return null;
  return (
    <tr className="line-note">
      <td colSpan={4}>
        <div>
          <span>
            <small>En tu mensaje</small> {said}
          </span>
          <Button size="sm" variant="ghost" onClick={() => onRemove(text)}>
            Quitar
          </Button>
        </div>
      </td>
    </tr>
  );
}

const HunkView = memo(function HunkView({ h, path, comments }: { h: Hunk; path: string; comments?: Comments }) {
  /** La línea que comentas, y las notas que ya sumaste a tu mensaje. */
  const [at, setAt] = useState<number | null>(null);
  const [added, setAdded] = useState<{ row: number; said: string; text: string }[]>([]);
  let o = h.oldStart;
  let n = h.newStart;
  const rows = h.lines.map((l) => {
    const row = { ...l, o: l.t === "+" ? null : o, n: l.t === "-" ? null : n };
    if (l.t !== "+") o++;
    if (l.t !== "-") n++;
    return row;
  });
  const first = h.newLines ? h.newStart : h.oldStart;
  const last = first + Math.max(h.newLines, h.oldLines, 1) - 1;
  return (
    <div className="hunk">
      <div className="hunk-head">{first === last ? `línea ${first}` : `líneas ${first}–${last}`}</div>
      <table className="diff">
        <tbody>
          {rows.map((r, i) => (
            <Fragment key={i}>
              <tr className={r.t === "+" ? "add" : r.t === "-" ? "del" : undefined}>
                <td className="ln">{r.o ?? ""}</td>
                <td className="ln">
                  {r.n ?? ""}
                  {comments && (
                    <button type="button" className="line-add" tabIndex={-1} aria-label={`Comentar la línea ${r.n ?? r.o}`} title="Comentar esta línea" onClick={() => setAt(at === i ? null : i)}>
                      <Icon name="plus" small />
                    </button>
                  )}
                </td>
                <td className="sg">{r.t === "+" ? "+" : r.t === "-" ? "−" : ""}</td>
                <td className="code">{r.s || " "}</td>
              </tr>
              {comments && added.filter((c) => c.row === i).map((c) => <LineNote key={c.text} said={c.said} text={c.text} onRemove={comments.remove} />)}
              {comments && at === i && (
                <tr className="line-note">
                  <td colSpan={4}>
                    <CommentForm
                      line={`${path}:${r.o ?? ""}:${r.n ?? ""}`}
                      onClose={() => setAt(null)}
                      onAdd={(said) => {
                        const text = lineComment(path, (r.n ?? r.o)!, r.n === null, r.s, said);
                        comments.add(text);
                        setAdded((xs) => [...xs, { row: i, said: said.trim(), text }]);
                        setAt(null);
                      }}
                    />
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
});

function DiffView({ review, path, comments }: { review: FileReview; path: string; comments?: Comments }) {
  const doc = review.created && review.text != null;
  const [raw, setRaw] = useState(false);
  if (doc && !raw) {
    return (
      <div className="doc-view">
        <div className="doc-bar">
          <span className="muted">Archivo nuevo</span>
          <button type="button" className="linkbtn" onClick={() => setRaw(true)}>
            ver como diferencias
          </button>
        </div>
        {/\.(md|markdown)$/i.test(review.path) ? <Markdown text={review.text!} /> : <pre className="doc-text">{review.text}</pre>}
      </div>
    );
  }
  return (
    <div className="diff-view">
      {doc && (
        <div className="doc-bar">
          <button type="button" className="linkbtn" onClick={() => setRaw(false)}>
            ver el documento
          </button>
        </div>
      )}
      {review.segments.map((s, i) => (
        <div key={i} className="segment">
          {s.between.length > 0 && <div className="diff-between">⋯ {s.between.join(" · ")}. Después este intento siguió:</div>}
          {s.missing ? (
            <div className="muted small">No hay copia de esta versión (archivo de más de 2 MB, o de hace más de 30 días).</div>
          ) : s.hunks.length === 0 ? (
            !review.omitted && <div className="muted small">Sin diferencias.</div>
          ) : (
            s.hunks.map((h, k) => <HunkView key={k} h={h} path={path} comments={comments} />)
          )}
        </div>
      ))}
      {review.omitted > 0 && (
        <div className="muted small">
          {review.segments.some((s) => s.hunks.length) ? `… y ${review.omitted} ${review.omitted === 1 ? "línea" : "líneas"} más` : `${review.omitted} líneas`} (muy grande para mostrarlo aquí: ábrelo en tu editor).
        </div>
      )}
    </div>
  );
}

function FileCard({
  run,
  f,
  open,
  onToggle,
  canAct,
  busy,
  onRevert,
  comments,
  read,
  onRead,
}: {
  run: Run;
  f: FileChange;
  /** Ya lo viste como está ahora. */
  read: boolean;
  onRead: () => void;
  open: boolean;
  onToggle: () => void;
  canAct: boolean;
  busy: boolean;
  onRevert: (redo: boolean) => void;
  comments?: Comments;
}) {
  const rev = useWork((s) => s.changesRev[run.id] ?? 0);
  const [review, setReview] = useState<FileReview | null>(null);
  const { error, setError, n, retry } = useRetry();
  useEffect(() => {
    if (!open) return;
    let alive = true;
    runFileReview(run.id, f.key)
      .then((r) => {
        if (!alive) return;
        setReview(r);
        setError(null);
      })
      .catch((e) => alive && setError(cantRead("este archivo", e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, run.id, f.key, rev, f.state, n]);
  const st = f.state;
  const gone = f.created && st === "undone";
  const path = relPath(f.path, run.cwd).replace(/\\/g, "/");
  const cut = path.lastIndexOf("/") + 1;
  return (
    <div className={`file-card${st ? ` fs-${st}` : ""}${read ? " is-read" : tierOf(path) === "auto" ? " is-auto" : ""}`} data-file={f.key}>
      <div className="file-head">
        <button className="file-toggle" aria-expanded={open} onClick={onToggle} title={f.path}>
          <Icon name="chev" small className="chev" /> <span className="mono">
            <span>{path.slice(0, cut)}</span>
            <b>{path.slice(cut)}</b>
          </span>
        </button>
        <span className="delta">{f.created ? `nuevo · +${num(f.added)}` : `+${num(f.added)} −${num(f.removed)}`}</span>
        {f.edits > 1 && <span className="muted">{f.edits} cambios</span>}
        {st && st !== "applied" && (
          <Tag small tone={st === "undone" ? undefined : st === "partial" ? "on" : "attn"} title={f.why ?? undefined}>
            {FILE_STATE_LABEL[st]}
          </Tag>
        )}
        {f.also.map((o) => (
          <Tag key={o.runId} small tone="attn" title={`Ir a «${o.title}» (${RUN_STATE_LABEL[o.state] ?? o.state})`} onClick={() => navigate({ kind: "task", id: o.taskId })}>
            también «{o.title.length > 28 ? `${o.title.slice(0, 27)}…` : o.title}»
          </Tag>
        ))}
        <span className="spacer" />
        {canAct && (st === "applied" || st === "partial") && (
          <Button size="sm" variant="ghost" disabled={busy} aria-label={`Deshacer los cambios de ${base(f.path)}`} onClick={() => onRevert(false)} title="Deshacer los cambios de este intento en este archivo (lo demás del archivo se queda)">
            Deshacer
          </Button>
        )}
        {canAct && (st === "undone" || st === "partial") && (
          <Button size="sm" variant="ghost" disabled={busy} aria-label={`Volver a aplicar los cambios de ${base(f.path)}`} onClick={() => onRevert(true)} title="Volver a aplicar los cambios de este intento en este archivo">
            Volver a aplicar
          </Button>
        )}
        <IconButton icon="folder" disabled={gone} label={gone ? "Ya no existe: se deshizo" : `Ver ${base(f.path)} en su carpeta`} onClick={() => void revealItemInDir(f.path).catch(toastError)} />
        <Button size="sm" variant="ghost" icon={read ? "check" : "circle"} aria-label={`Visto: ${base(f.path)}`} aria-pressed={read} onClick={onRead} title={read ? "Volver a dejarlo por ver" : "Ya lo vi: se cierra y sigue el que falta"} data-kbd="V">
          Visto
        </Button>
      </div>
      {open && (review && !error ? <DiffView review={review} path={path} comments={comments} /> : <Empty line loading error={error} onRetry={retry} />)}
    </div>
  );
}

export function Results({ run, title, runs, files, error, onRetry, items, comments, draft }: { run: Run; title: string; runs: Run[]; files: FileChange[] | null; error: string | null; onRetry: () => void; items: Item[]; /** Sin caja donde escribir, no se ofrece. */ comments?: Comments; draft: string }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const shots = useMemo(() => items.filter((it): it is Extract<Item, { kind: "tool" }> => it.kind === "tool" && !!it.image), [items]);
  const active = ACTIVE_STATES.has(run.state);
  const anyActive = runs.some((r) => ACTIVE_STATES.has(r.state));
  const c = files ? counts(files) : null;
  const root = useRef<HTMLDivElement>(null);
  const read = useRead(run.id);
  const list = useMemo(() => files && inReadingOrder(files, (f) => relPath(f.path, run.cwd).replace(/\\/g, "/")), [files, run.cwd]);
  const left = list?.filter((f) => !read(f)) ?? [];
  // Con pocos, todos abiertos; con muchos, solo el que sigue por ver. Lo visto y lo generado, cerrados.
  const few = (files?.length ?? 0) <= 6;
  const isOpen = (f: FileChange) => open[f.key] ?? (!read(f) && tierOf(f.path) !== "auto" && (few || f === left[0]));
  /** Visto: se cierra y se abre el que falta, a la vista. */
  const see = (f: FileChange) => {
    const on = !read(f);
    markRead(run.id, f, on);
    const next = on ? left.find((x) => x !== f && list!.indexOf(x) > list!.indexOf(f)) ?? left.find((x) => x !== f) : undefined;
    setOpen((o) => ({ ...o, [f.key]: !on, ...(next && { [next.key]: true }) }));
    if (next)
      requestAnimationFrame(() => {
        const card = root.current?.querySelector<HTMLElement>(`[data-file="${CSS.escape(next.key)}"]`);
        card?.scrollIntoView({ block: "nearest", behavior: glide() });
        card?.querySelector<HTMLElement>(".file-toggle")?.focus({ preventScroll: true });
      });
  };
  const seeNow = useRef(see);
  seeNow.current = see;
  useEffect(() => {
    const note = (e: Event) => {
      const t = e.target as Element, file = t.closest?.<HTMLElement>("[data-file]")?.dataset.file ?? null;
      if (file || e.type === "pointerdown" || isField(t)) touched = file;
    };
    document.addEventListener("pointerdown", note, true);
    document.addEventListener("focusin", note);
    return () => {
      document.removeEventListener("pointerdown", note, true);
      document.removeEventListener("focusin", note);
      touched = null;
    };
  }, []);
  // V: visto el archivo que tocaste, y pasa al que sigue.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "v" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return;
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, [contenteditable='true']") || !root.current || root.current.closest(".pane:not(.is-on)") || document.querySelector("[aria-modal='true'], .palette-overlay")) return;
      const f = list?.find((x) => x.key === touched);
      if (!f) return;
      e.preventDefault();
      seeNow.current(f);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [list]);

  async function act(fn: () => Promise<RevertReport>, verb: string) {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fn();
      toast(revertSummary(r, verb), r.done.length === 0 && r.skipped.length > 0 ? "error" : "info");
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }

  const stateLine =
    !files || files.length === 0 || !c
      ? null
      : c.applied === files.length
        ? "sus cambios están en la carpeta"
        : c.undone === files.length
          ? "sus cambios están deshechos"
          : [c.applied && `${c.applied} ${c.applied === 1 ? "aplicado" : "aplicados"}`, c.undone && `${c.undone} ${c.undone === 1 ? "deshecho" : "deshechos"}`, c.blocked && `${c.blocked} ${c.blocked === 1 ? "cambió" : "cambiaron"} después`].filter(Boolean).join(" · ");

  return (
    <div className="results" ref={root}>
      <div className="results-head">
        <div className="results-title">
          <h2>
            {!files ? "Cambios" : !files.length ? "Sin archivos cambiados" : files.length === 1 ? "1 archivo" : `${files.length} archivos`}
            {!!files?.length && (
              <span className="lines-delta">
                <span className="plus">+{num(files.reduce((n, f) => n + f.added, 0))}</span>
                <span className="minus">−{num(files.reduce((n, f) => n + f.removed, 0))}</span>
              </span>
            )}
          </h2>
          <p>{[runs.length > 1 && `Intento ${run.attempt} de ${runs.length}`, whoDid(run), stateLine].filter(Boolean).join(" · ")}</p>
        </div>
        <div className="row-actions">
          {runs.length > 1 && !!files?.length && (
            <Button
              disabled={busy || anyActive}
              onClick={() => void act(() => runKeepAttempt(run.id), "Listo: la carpeta tiene los cambios de este intento. Cambié")}
              title="Deja en la carpeta los cambios de este intento: deshace los de los otros intentos (salvo aquellos sobre los que se construyó)"
            >
              Quedarme con este intento
            </Button>
          )}
          {!active && !!c?.applied && (
            <Button disabled={busy} onClick={() => void act(() => runRevert(run.id), "Deshice")} title="Quita de la carpeta los cambios de este intento (lo que otros cambiaron después se queda)">
              Deshacer sus cambios
            </Button>
          )}
          {!active && !!c?.undone && (
            <Button disabled={busy} onClick={() => void act(() => runRevert(run.id, { redo: true }), "Volví a aplicar")}>
              Volver a aplicarlos
            </Button>
          )}
        </div>
      </div>

      <GitSection runId={run.id} title={title} active={anyActive} onAsk={comments?.add} />

      <ViewSection title="Archivos" end={
          !!files?.length && (
            <span className="muted">
              {active ? "aparecen conforme los cambia" : left.length === 0 ? "ya los viste todos" : files.length > 1 ? <>{files.length - left.length} de {files.length} vistos<span className="only-wide"> · toca uno y V lo marca</span></> : null}
            </span>
          )
        }>
        {files === null ? (
          <Empty line loading error={error} onRetry={onRetry} />
        ) : files.length === 0 ? (
          <Empty line>Este intento no cambió archivos (o cambió alguno con comandos, que no quedan en el diario).</Empty>
        ) : (
          <Draft.Provider value={draft}>
            <div className="surface file-list">
              {list!.map((f) => (
                <FileCard
                  key={f.key}
                  run={run}
                  f={f}
                  open={isOpen(f)}
                  onToggle={() => setOpen((o) => ({ ...o, [f.key]: !isOpen(f) }))}
                  canAct={!active}
                  busy={busy}
                  comments={comments}
                  read={read(f)}
                  onRead={() => see(f)}
                  onRevert={(redo) => void act(() => runRevert(run.id, { keys: [f.key], redo }), redo ? "Volví a aplicar" : "Deshice")}
                />
              ))}
            </div>
          </Draft.Provider>
        )}
      </ViewSection>

      {shots.length > 0 && (
        <ViewSection title="Capturas" count={shots.length}>
          <div className="shots">
            {shots.map((s) => (
              <ToolShot key={s.id} src={s.image!} alt={`captura de ${s.name}`} />
            ))}
          </div>
        </ViewSection>
      )}
    </div>
  );
}

/** *Otro intento*: quién lo hace (un modelo o Claude Code), desde cero o encima, e instrucciones. */
export function AttemptDialog({
  task,
  project,
  runs,
  draft,
  onClose,
  onStarted,
}: {
  task: Task;
  project: Project | undefined;
  runs: Run[];
  draft: string;
  onClose: () => void;
  onStarted: (run: Run) => void;
}) {
  const last = runs.length ? runs[runs.length - 1] : null;
  const next = (last?.attempt ?? 0) + 1;
  // Claude Code ya está en «quién lo hace» (lo hace entero su CLI); un intento viejo que el modelo le
  // pasaba a Claude Code (via) se ofrece así, si el CLI está en esta PC (sus modelos están en el catálogo).
  const catalog = useModels();
  const hasClaude = !!catalog?.models.some((m) => m.provider === "claude-code");
  const [model, setModel] = useState(last?.model ?? "");
  useEffect(() => {
    if (last?.via === "claude_code" && hasClaude) setModel((m) => (m === (last?.model ?? "") ? "claude-code/sonnet" : m));
  }, [hasClaude, last?.via, last?.model]);
  const [scratch, setScratch] = useState(true);
  const slot = `intento:${task.id}`;
  // Lo que ya habías puesto aquí, con lo que hayas escrito después en la caja: al empezar, la caja se vacía.
  useState(() => {
    const was = drafts.get(slot);
    if (was && !was.includes(draft)) drafts.set(slot, `${was}\n\n${draft}`);
  });
  const [text, setText] = useDraft(slot, draft);
  /** Razonamiento del intento nuevo (docs/UX-RAZONAMIENTO.md); "" = el del modelo. Con el mismo modelo, el de antes. */
  const [thinking, setThinking] = useState(last?.thinking ?? "");
  const [applied, setApplied] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const fail = useRetry();
  useEffect(() => {
    let alive = true;
    void appliedCount(runs).then((n) => alive && setApplied(n), (e) => alive && fail.setError(cantRead("los cambios de los intentos anteriores", e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fail.n]);

  async function start() {
    if (busy) return;
    setBusy(true);
    try {
      const r = await runNewAttempt(task.id, {
        message: text.trim() || undefined,
        model: model || undefined,
        permissionMode: last?.permissionMode ?? undefined,
        thinking: thinking || undefined,
        via: null,
        undoPrevious: !!applied && scratch,
      });
      if (r.reverted && (r.reverted.done.length || r.reverted.skipped.length)) toast(revertSummary(r.reverted), r.reverted.skipped.length ? "error" : "info");
      drafts.delete(slot);
      onStarted(r.run);
    } catch (e) {
      toastError(e);
      setBusy(false);
    }
  }

  return (
    <Dialog label="Otro intento" onClose={onClose}>
      <h2>Otro intento (el {next})</h2>
      <div className="dlg-field">
        <span className="field-label">Quién lo hace</span>
        <ModelSelect value={model} onChange={(v) => (setModel(v), setThinking(""))} fallback={project?.defaultModel} clearable projectId={project?.id} />
        <ThinkingSelect model={model || project?.defaultModel || catalog?.defaultModel} value={thinking} onChange={setThinking} below />
      </div>
      {applied === null ? (
        <Empty line loading error={fail.error} onRetry={fail.retry}>
          Revisando los cambios de los intentos anteriores…
        </Empty>
      ) : applied > 0 ? (
        <div className="dlg-field col">
          <span className="field-label">
            Cambios de los intentos anteriores ({applied === 1 ? "1 archivo" : `${applied} archivos`})
          </span>
          <label className="radio">
            <input type="radio" checked={scratch} onChange={() => setScratch(true)} /> Empezar desde cero: los deshago antes (los puedes volver a aplicar desde Cambios)
          </label>
          <label className="radio">
            <input type="radio" checked={!scratch} onChange={() => setScratch(false)} /> Seguir encima de ellos
          </label>
        </div>
      ) : null}
      <textarea className="dlg-text" value={text} onChange={(e) => setText(e.target.value)} placeholder="Qué hacer distinto esta vez (opcional)" rows={3} />
      <div className="dialog-actions">
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          Cancelar
        </Button>
        <Button variant="primary" icon="play" sending={busy} onClick={() => void start()} disabled={busy || applied === null}>
          {busy ? "Empezando…" : `Empezar el intento ${next}`}
        </Button>
      </div>
    </Dialog>
  );
}

/** *Descartar* cuando hay cambios en la carpeta: deshacerlos o conservarlos. */
export function DiscardDialog({ applied, busy, onClose, onDiscard }: { applied: number; busy: boolean; onClose: () => void; onDiscard: (undo: boolean) => void }) {
  return (
    <Dialog label="Descartar" onClose={onClose}>
      <h2>Descartar el intento</h2>
      <p>
        Los intentos de esta tarea cambiaron {applied === 1 ? "1 archivo que sigue" : `${applied} archivos que siguen`} en la carpeta. La tarea vuelve a Siguiente.
      </p>
      <p className="muted small">Deshacerlos no toca lo que otra tarea o tú cambiaron después en otras partes de esos archivos.</p>
      <div className="dialog-actions">
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          Cancelar
        </Button>
        <Button onClick={() => onDiscard(false)} disabled={busy}>
          Descartar y conservar los cambios
        </Button>
        <Button variant="primary" onClick={() => onDiscard(true)} disabled={busy}>
          Deshacer los cambios y descartar
        </Button>
      </div>
    </Dialog>
  );
}
