/**
 * Proyecto (F1.7, F1.13): encabezado con objetivo, carpeta, lo que usan sus tareas (modelo y permisos)
 * y el avance de lo que está en Ahora (F4.1); pestañas Tareas (lista agrupada por estado o tablero:
 * crear en línea, editar, mover, fecha, "para hoy"), Ruta (F4.2: hitos), Rutinas, Notas y skills
 * (memoria, skills y retrospectivas del proyecto) e Historial.
 */
import { AttachChips, ComposeTools, useAttachments } from "../components/Attachments";
import { Button, Icon, PopMenu, rovingKeys, Select, tabStop } from "../ui";
import { MoreMenu } from "../ui/work/Work";
import "./Project.css";
import { workerLabel } from "../work/workers";
import { combo } from "../ui/keys";
import { DictadoBoton } from "../ui/Dictado";
import { useEffect, useMemo, useRef, useState } from "react";
import { navigate, type ProjectTab } from "../nav";
import { RoutinesPane } from "./Routines";
import { NowProgress, RoadmapView, useMilestones } from "./Roadmap";
import {
  costsByProject,
  fmtUsd,
  listTasks,
  monthStart,
  ownCost,
  localDate,
  permissionsGlobal,
  quickStart,
  runAccept,
  taskRun,
  updateProject,
  GENERAL,
  type Project,
  type ProjectCost,
  type ProjectPatch,
  type Run,
  type Task,
  type TaskStatus,
} from "../work/api";
import { byLastTouched } from "../work/order";
import { ModelSelect, ThinkingSelect } from "../work/models";
import { ProjectKnowledge } from "./Knowledge";
import { ProjectHistory } from "./History";
import { ProjectFolder } from "./ProjectFolder";
import { ACTIVE_STATES, adoptStarted } from "../pi/runViews";
import { archiveProjectNoted, createTaskNoted, deleteTasksNoted, isActive, moveTaskNoted, noteRun, openRunOfTask, refreshProjects, updateTaskNoted, useWork } from "../work/store";
import { EditableText, fmtAgo, fmtDue, Glyph, runLine, Section, toast, toastError } from "../components/ui";

type Mode = "list" | "board";

const MOVE_TARGETS: Array<[TaskStatus, string]> = [
  ["backlog", "Backlog"],
  ["next", "Siguiente"],
  ["done", "Hecha"],
  ["archived", "Archivar"],
];

/** Menú «···» de la fila: mover a otro estado (el menú del DS sobre PopMenu). */
function MoveMenu({ task, run }: { task: Task; run: Run | null }) {
  const busy = !!run && ACTIVE_STATES.has(run.state);
  return (
    <MoreMenu
      label={`Más acciones de «${task.title}»`}
      disabled={busy}
      options={MOVE_TARGETS.filter(([s]) => s !== task.status).map(([s, label]) => ({ key: s, label: `Mover a ${label.toLowerCase()}`, onSelect: () => void moveTaskNoted(task.id, s).catch(toastError) }))}
    />
  );
}

async function runTask(task: Task) {
  try {
    const r = await taskRun({ taskId: task.id });
    adoptStarted(r.run);
    noteRun(r.run, r.task);
    navigate({ kind: "task", id: task.id });
  } catch (e) {
    toastError(e);
  }
}

const canRunTask = (task: Task, run: Run | null) => (task.status === "backlog" || task.status === "next") && !run;

type Selectable = { selected: boolean; selecting: boolean; onSelect: (range: boolean) => void };

function TaskRow({ task, run, today, sel, milestone }: { task: Task; run: Run | null; today: string; sel?: Selectable; milestone?: string }) {
  const due = task.dueDate ? fmtDue(task.dueDate, today) : null;
  const canRun = canRunTask(task, run);
  // Qué pasa y quién: la línea de la ejecución (o «entregó hace…» cuando ya terminó) y el modelo o agente.
  const who = run?.model ? workerLabel(run.model, null, true) : null;
  const base = run
    ? isActive(run)
      ? runLine(run)
      : run.state === "review"
        ? `entregó ${fmtAgo(run.endedAt ?? task.updatedAt)}`
        : runLine(run)
    : task.status === "done"
      ? `hecha ${fmtAgo(task.doneAt)}`
      : task.doneWhen
        ? `hecho cuando: ${task.doneWhen}`
        : "";
  const sub = [base, who].filter(Boolean).join(" · ");
  // Cerrar sin ceremonia: en una conversación entregada, la marca de hecha aparece al pasar el ratón (o con E).
  const canDone = task.status !== "done" && task.status !== "archived" && (!run || run.state === "review" || run.state === "stopped" || run.state === "failed");
  const done = () => {
    if (run && run.state === "review") void runAccept(run.id).then((r) => noteRun(r.run, r.task)).then(() => toast("Conversación hecha.")).catch(toastError);
    else void moveTaskNoted(task.id, "done").then(() => toast("Tarea hecha.")).catch(toastError);
  };
  return (
    <div
      className={`task-row ${sel?.selected ? "selected" : ""} ${sel?.selecting ? "selecting" : ""}`}
      role="button"
      tabIndex={0}
      aria-selected={sel ? sel.selected : undefined}
      onClick={(e) => (sel?.selecting && (e.ctrlKey || e.metaKey || e.shiftKey) ? sel.onSelect(e.shiftKey) : navigate({ kind: "task", id: task.id }))}
      onKeyDown={(e) => {
        if (e.key === "Enter") navigate({ kind: "task", id: task.id });
        else if (e.key === "e" && e.target === e.currentTarget && canDone) {
          e.preventDefault();
          done();
        } else if (sel && (e.key === "x" || e.key === " ") && e.target === e.currentTarget) {
          e.preventDefault();
          sel.onSelect(e.shiftKey);
        }
      }}
    >
      {sel && (
        <input
          type="checkbox"
          className="row-check"
          checked={sel.selected}
          aria-label={`Seleccionar «${task.title}»`}
          title="Seleccionar (x). Mayús: un rango"
          onClick={(e) => {
            e.stopPropagation();
            sel.onSelect(e.shiftKey);
          }}
          onChange={() => undefined}
        />
      )}
      <Glyph task={task} run={run} />
      <span className="row-main">
        <span className="row-title">{task.title}</span>
        {sub && <span className="row-sub">{sub}</span>}
      </span>
      {milestone && (
        <span className="chip ms" title={`Hito de la ruta: ${milestone}`}>
          <Icon name="flag" small /> {milestone}
        </span>
      )}
      {canDone && task.status !== "done" && (
        <button
          className="icon-btn ok"
          title="Hecha (E)"
          aria-label={`Marcar «${task.title}» como hecha`}
          onClick={(e) => {
            e.stopPropagation();
            done();
          }}
        >
          <Icon name="check" small />
        </button>
      )}
      {due && <span className={`chip ${due.late && task.status !== "done" ? "late" : ""}`}>{due.isToday ? "hoy" : due.text}</span>}
      <button
        className={`icon-btn sun ${task.today ? "on" : ""}`}
        title={task.today ? "Quitar de Hoy" : "Para hoy"}
        aria-pressed={task.today}
        onClick={(e) => {
          e.stopPropagation();
          void updateTaskNoted(task.id, { today: !task.today }).catch(toastError);
        }}
      >
        <Icon name="sun" small />
      </button>
      {canRun && (
        <button
          className="icon-btn run"
          title="Ejecutar ahora (su contexto va en el primer mensaje)"
          onClick={(e) => {
            e.stopPropagation();
            void runTask(task);
          }}
        >
          <Icon name="play" small />
        </button>
      )}
      <MoveMenu task={task} run={run} />
    </div>
  );
}

/** Alta rápida (Proyecto › Tareas). Lo que escribes es lo que hay que hacer: si es largo, va a las notas
 *  y el título lo pone el modelo barato. En General (tareas sueltas y conversaciones rápidas) Enter la
 *  empieza ya, como Ctrl+K › Hazlo ahora, y Ctrl+Enter la guarda en el Backlog. En un proyecto, Enter la
 *  guarda en el Backlog, Ctrl+Enter en Siguiente y Alt+Enter (o ▶ Empezar) la empieza. Shift+Enter: otra
 *  línea. */
function QuickAdd({ projectId }: { projectId: string }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  // Adjuntos (pegar, soltar o el clip): con «Empezar» van en el primer mensaje; al Backlog, a las notas.
  const att = useAttachments();
  const box = useRef<HTMLTextAreaElement>(null);
  const general = projectId === GENERAL;
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + 2, 168)}px`;
  }, [text]);
  async function add(status: "backlog" | "next") {
    // Solo adjuntos, sin texto: el título son sus nombres.
    const title = text.trim() || att.items.map((d) => d.name).join(", ");
    if (!title || busy) return;
    setBusy(true);
    try {
      const files = await att.payload();
      await createTaskNoted({ projectId, title, status, source: "quick" }, files.length ? files : undefined);
      setText("");
      att.clear();
      toast(status === "next" ? "Tarea agregada a Siguiente" : "Tarea agregada al Backlog");
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }
  async function start() {
    const message = text.trim();
    if ((!message && !att.items.length) || busy) return;
    setBusy(true);
    try {
      const files = await att.payload();
      const r = await quickStart({ message, projectId, ...(files.length ? { attachments: files } : {}) });
      adoptStarted(r.run);
      noteRun(r.run, r.task);
      setText("");
      att.clear();
      navigate({ kind: "task", id: r.task.id });
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }
  const hasText = text.trim() !== "" || att.items.length > 0;
  const startBtn = (
    <button key="start" className={general ? "primary" : ""} disabled={busy} onClick={() => void start()} title={general ? "Empezar ya (Enter)" : "Empezar ya (Alt+Enter)"}>
      ▶ Empezar
    </button>
  );
  const saveBtn = (
    <button key="save" className={general ? "" : "primary"} disabled={busy} onClick={() => void add("backlog")} title={combo(general ? "Guardar para después (Ctrl+Enter)" : "Guardar para después (Enter) · Ctrl+Enter: a Siguiente")}>
      Al backlog
    </button>
  );
  return (
    <>
    <AttachChips attachments={att} />
    <div className={`quick-add-box${att.dragging ? " is-drop" : ""}`} {...att.dropProps}>
      <textarea
        ref={box}
        rows={1}
        className="quick-add"
        placeholder={combo(
          general
            ? "¿Qué hacemos?   Enter: empieza ya · Ctrl+Enter: al backlog · Shift+Enter: otra línea"
            : "+ Nueva tarea…   Enter: al backlog · Ctrl+Enter: a Siguiente · Alt+Enter: empieza ya",
        )}
        value={text}
        disabled={busy}
        onChange={(e) => setText(e.target.value)}
        onPaste={att.onPaste}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          const ctrl = e.ctrlKey || e.metaKey;
          if (general) void (ctrl ? add("backlog") : start());
          else if (e.altKey) void start();
          else void add(ctrl ? "next" : "backlog");
        }}
      />
      <ComposeTools attachments={att} disabled={busy} />
      <DictadoBoton target={box} value={text} onChange={setText} disabled={busy} />
      {hasText && <div className="quick-add-actions">{general ? [startBtn, saveBtn] : [saveBtn, startBtn]}</div>}
    </div>
    </>
  );
}

/** Las secciones fijas; «En curso» y «Te necesitan» se arman con las ejecuciones (abajo). */
const LIST_GROUPS: Array<[TaskStatus, string]> = [
  ["next", "Siguiente"],
  ["backlog", "Backlog"],
];

/** Barra de la selección múltiple (F2.9): ejecutar en paralelo, mover y «para hoy» a la vez. */
function SelectionBar({ tasks, runFor, clear }: { tasks: Task[]; runFor: (t: Task) => Run | null; clear: () => void }) {
  const [busy, setBusy] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const runnable = tasks.filter((t) => canRunTask(t, runFor(t)));
  const movable = tasks.filter((t) => !isActive(runFor(t)));
  const allToday = tasks.every((t) => t.today);
  const n = tasks.length;
  const each = async (list: Task[], f: (t: Task) => Promise<unknown>) => {
    setBusy(true);
    const failed: string[] = [];
    for (const t of list) await f(t).catch((e) => failed.push(`«${t.title}»: ${String(e).replace(/^Error: /, "")}`));
    setBusy(false);
    if (failed.length) toast(`No se pudo con ${failed.length}: ${failed.join(" · ")}`, "error");
    return list.length - failed.length;
  };
  const runAll = async () => {
    let queued = 0;
    const ok = await each(runnable, async (t) => {
      const r = await taskRun({ taskId: t.id, attach: false });
      noteRun(r.run, r.task);
      if (r.run.state === "queued") queued++;
    });
    clear();
    if (ok > 0) {
      const text = ok === 1 ? "1 tarea trabajando" : queued ? `${ok - queued} trabajando y ${queued} en cola (por el límite de Ajustes)` : `${ok} tareas trabajando en paralelo`;
      toast(text, "info", { label: "Ver en Inicio", run: () => navigate({ kind: "home" }) });
    }
  };
  const skipped = n - runnable.length;
  return (
    <div className="selection-bar" role="toolbar" aria-label="Tareas seleccionadas">
      <span>
        <strong>{n}</strong> {n === 1 ? "seleccionada" : "seleccionadas"}
      </span>
      <button
        className="primary"
        disabled={busy || runnable.length === 0}
        title={skipped ? `${skipped} no: ya trabajan, esperan revisión o están hechas` : "Cada una en su propio proceso, con su contexto en el primer mensaje"}
        onClick={() => void runAll()}
      >
        ▶ {runnable.length === n ? (n === 1 ? "Ejecutar" : "Ejecutar en paralelo") : `Ejecutar ${runnable.length} en paralelo`}
      </button>
      <span className="bulk-wrap">
        <Button size="sm" aria-haspopup="menu" aria-expanded={bulkOpen} disabled={busy || movable.length === 0} title={movable.length < n ? `${n - movable.length} trabajando: se quedan donde están` : "Mover todas a…"} onClick={() => setBulkOpen((v) => !v)}>
          Mover a…
        </Button>
        {bulkOpen && (
          <PopMenu
            below
            options={MOVE_TARGETS.map(([s, label]) => ({ key: s, label, onSelect: () => void each(movable, (t) => moveTaskNoted(t.id, s)).then(clear) }))}
            onClose={() => setBulkOpen(false)}
          />
        )}
      </span>
      <button disabled={busy} onClick={() => void each(tasks, (t) => updateTaskNoted(t.id, { today: !allToday }))}>
        <Icon name="sun" small /> {allToday ? "Quitar de Hoy" : "Para hoy"}
      </button>
      <button
        className="danger"
        disabled={busy || movable.length === 0}
        title={movable.length < n ? `${n - movable.length} trabajando: se quedan` : combo("Con sus intentos y conversaciones; se puede deshacer unos segundos (Ctrl+Z)")}
        onClick={() => {
          setBusy(true);
          void deleteTasksNoted(movable).finally(() => {
            setBusy(false);
            clear();
          });
        }}
      >
        Eliminar{movable.length < n ? ` ${movable.length}` : ""}
      </button>
      <button className="link" onClick={clear}>
        Quitar selección (Esc)
      </button>
    </div>
  );
}

/** Selección múltiple de la lista: casilla o «x» en una fila; Mayús, un rango; Esc la quita. */
function useSelection(order: string[]) {
  const [sel, setSel] = useState<ReadonlySet<string>>(new Set());
  const anchor = useRef<string | null>(null);
  // Lo que ya no está en la lista (se movió, se hizo) sale de la selección.
  useEffect(() => {
    setSel((s) => {
      const keep = [...s].filter((id) => order.includes(id));
      return keep.length === s.size ? s : new Set(keep);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.join(",")]);
  useEffect(() => {
    if (!sel.size) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setSel(new Set());
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sel.size]);
  const toggle = (id: string, range: boolean) => {
    setSel((s) => {
      const next = new Set(s);
      const a = anchor.current ? order.indexOf(anchor.current) : -1;
      const b = order.indexOf(id);
      if (range && a >= 0 && b >= 0) {
        for (const x of order.slice(Math.min(a, b), Math.max(a, b) + 1)) next.add(x);
      } else if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    anchor.current = id;
  };
  return { sel, toggle, clear: () => setSel(new Set()) };
}

type MsName = (t: Task) => string | undefined;

function ListView({ tasks, done, runFor, today, msName }: { tasks: Task[]; done: Task[]; runFor: (t: Task) => Run | null; today: string; msName: MsName }) {
  const [showDone, setShowDone] = useState(false);
  // Portada del proyecto = sus conversaciones: lo que te espera primero, luego lo que está en curso (con
  // ejecución viva o recién entregado), Siguiente y Backlog; «hecha» se pliega al final.
  const needs = byLastTouched(tasks.filter((t) => { const r = runFor(t); return r?.state === "needs_you" || r?.state === "failed"; }), runFor);
  const course = byLastTouched(tasks.filter((t) => !needs.includes(t) && (t.status === "doing" || t.status === "review" || (runFor(t) && isActive(runFor(t)!)))), runFor);
  const rest: Array<[string, string, Task[]]> = LIST_GROUPS.map(([status, label]) => [status, label, byLastTouched(tasks.filter((t) => t.status === status && !course.includes(t)), runFor)]);
  const groups: Array<[string, string, Task[]]> = [["needs", "Te necesitan", needs], ["course", "En curso", course], ...rest];
  const order = [...groups.flatMap(([, , items]) => items), ...(showDone ? done : [])].map((t) => t.id);
  const { sel, toggle, clear } = useSelection(order);
  const selectable = (t: Task): Selectable => ({ selected: sel.has(t.id), selecting: sel.size > 0, onSelect: (range) => toggle(t.id, range) });
  const picked = [...tasks, ...done].filter((t) => sel.has(t.id));
  return (
    <div className="task-list">
      {groups.map(([status, label, items]) => {
        if (!items.length && (status === "needs" || status === "course" || status === "next")) return null;
        return (
          <Section key={status} title={label} count={items.length}>
            {items.length === 0 && <p className="empty-note">{status === "next" ? combo("Lo que harás pronto. Usa Ctrl+Enter al agregar o ⋯ › Siguiente.") : "Sin tareas."}</p>}
            {items.map((t) => (
              <TaskRow key={t.id} task={t} run={runFor(t)} today={today} sel={selectable(t)} milestone={msName(t)} />
            ))}
          </Section>
        );
      })}
      <Section
        title="Hechas"
        count={done.length}
        extra={
          done.length > 0 && (
            <button className="link" onClick={() => setShowDone((v) => !v)}>
              {showDone ? "ocultar" : "ver"}
            </button>
          )
        }
      >
        {showDone && done.map((t) => <TaskRow key={t.id} task={t} run={runFor(t)} today={today} sel={selectable(t)} milestone={msName(t)} />)}
      </Section>
      {picked.length > 0 && <SelectionBar tasks={picked} runFor={runFor} clear={clear} />}
    </div>
  );
}

const BOARD: Array<[TaskStatus, string, boolean]> = [
  ["backlog", "Backlog", true],
  ["next", "Siguiente", true],
  ["doing", "En curso", false],
  ["review", "Revisión", false],
  ["done", "Hechas", true],
];

/** Tablero: arrastrar entre Backlog, Siguiente y Hechas (En curso y Revisión los pone el sistema). */
function BoardView({ tasks, done, runFor, today, msName }: { tasks: Task[]; done: Task[]; runFor: (t: Task) => Run | null; today: string; msName: MsName }) {
  const [drag, setDrag] = useState<Task | null>(null);
  const [over, setOver] = useState<{ status: TaskStatus; before: string | null } | null>(null);
  const cols = useMemo(() => {
    const m: Record<string, Task[]> = {};
    for (const [s] of BOARD) m[s] = s === "done" ? done : tasks.filter((t) => t.status === s);
    return m;
  }, [tasks, done]);

  function drop(status: TaskStatus, beforeId: string | null) {
    const t = drag;
    setDrag(null);
    setOver(null);
    if (!t) return;
    const list = cols[status].filter((x) => x.id !== t.id);
    let position: number | undefined;
    if (beforeId) {
      const i = list.findIndex((x) => x.id === beforeId);
      if (i >= 0) position = i === 0 ? list[0].position - 1 : (list[i - 1].position + list[i].position) / 2;
    }
    if (status === t.status && position === undefined && beforeId === null) {
      const last = list[list.length - 1];
      position = last ? last.position + 1 : undefined;
      if (position === undefined) return;
    }
    if (status === "done") position = undefined; // las hechas se ordenan por fecha
    void moveTaskNoted(t.id, status, position).catch(toastError);
  }

  return (
    <div className="board">
      {BOARD.map(([status, label, droppable]) => {
        const items = cols[status];
        const canDrop = droppable && !!drag;
        return (
          <div
            key={status}
            className={`board-col ${canDrop ? "can-drop" : ""} ${over?.status === status ? "over" : ""}`}
            onDragOver={(e) => {
              if (!canDrop) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (over?.status !== status || over.before !== null) setOver({ status, before: null });
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (canDrop) drop(status, null);
            }}
          >
            <div className="board-head">
              {label} <span className="count">{items.length}</span>
            </div>
            {items.map((t) => {
              const run = runFor(t);
              const locked = !!run && ACTIVE_STATES.has(run.state);
              const due = t.dueDate ? fmtDue(t.dueDate, today) : null;
              const ms = msName(t);
              return (
                <div
                  key={t.id}
                  className={`card ${drag?.id === t.id ? "dragging" : ""} ${over?.before === t.id ? "drop-before" : ""}`}
                  draggable={!locked}
                  title={locked ? "Trabajando: no se puede mover" : undefined}
                  onDragStart={(e) => {
                    e.dataTransfer.setData("text/plain", t.id);
                    e.dataTransfer.effectAllowed = "move";
                    setDrag(t);
                  }}
                  onDragEnd={() => {
                    setDrag(null);
                    setOver(null);
                  }}
                  onDragOver={(e) => {
                    if (!canDrop) return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (over?.before !== t.id) setOver({ status, before: t.id });
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (canDrop) drop(status, t.id);
                  }}
                  onClick={() => navigate({ kind: "task", id: t.id })}
                >
                  <div className="card-top">
                    <Glyph task={t} run={run} />
                    <span className="card-title">{t.title}</span>
                  </div>
                  {(run || due || t.today || ms) && (
                    <div className="card-meta">
                      {run && <span className="card-run">{runLine(run)}</span>}
                      {ms && (
                        <span className="chip ms">
                          <Icon name="flag" small /> {ms}
                        </span>
                      )}
                      {due && <span className={`chip ${due.late && t.status !== "done" ? "late" : ""}`}>{due.isToday ? "hoy" : due.text}</span>}
                      {t.today && (
                        <span className="chip">
                          <Icon name="sun" small /> hoy
                        </span>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {items.length === 0 && <div className="board-empty">{droppable ? "Suelta aquí" : "—"}</div>}
          </div>
        );
      })}
    </div>
  );
}

/** Modelo y permisos con que arrancan las tareas de este proyecto ("" = los de Ajustes). */
function ProjectDefaults({ project, save }: { project: Project; save: (p: ProjectPatch) => void }) {
  const [globalPerm, setGlobalPerm] = useState<string | null>(null);
  useEffect(() => {
    void permissionsGlobal()
      .then(setGlobalPerm)
      .catch(() => undefined);
  }, []);
  return (
    <div className="project-defaults" title="Lo que usan las tareas nuevas de este proyecto (cada tarea puede cambiarlo en su encabezado)">
      <span className="muted small">Sus tareas usan</span>
      <ModelSelect value={project.defaultModel ?? ""} clearable onChange={(v) => save({ defaultModel: v })} title="Quién hace las tareas de este proyecto" projectId={project.id} />
      {/* Va con SU modelo (db.rs › run_create): sin modelo propio, cada tarea usa el del modelo. */}
      {project.defaultModel && <ThinkingSelect quiet model={project.defaultModel} value={project.defaultThinking ?? ""} onChange={(v) => save({ defaultThinking: v })} />}
      <Select
        variant="quiet"
        className="proj-perm"
        ariaLabel="Permisos para las tareas de este proyecto"
        value={project.permissionMode ?? "ajustes"}
        title="Permisos para las tareas de este proyecto"
        onChange={(v) => save({ permissionMode: v === "ajustes" ? "" : (v as ProjectPatch["permissionMode"]) })}
        options={[
          { value: "ajustes", label: `permisos de Ajustes (${globalPerm ?? "seguro"})` },
          { value: "seguro", label: "seguro", icon: "lock" },
          { value: "estricto", label: "estricto", icon: "shield" },
          { value: "auto", label: "auto", icon: "agent" },
          { value: "mirar", label: "solo mirar", icon: "eye" },
        ]}
      />
      <Select
        variant="quiet"
        className="proj-parallel"
        ariaLabel="Cuántas tareas trabajan a la vez"
        value={String(project.maxParallel ?? 0)}
        title="Cuántas tareas de este proyecto trabajan a la vez. Automático: sin límite propio (solo el de Ajustes). Si dos tareas cambian el mismo archivo, Pilas ordena sus cambios para que no se pisen."
        onChange={(v) => save({ maxParallel: Number(v) })}
        options={[{ value: "0", label: "a la vez: automático" }, { value: "1", label: "de una en una" }, ...[2, 3, 4].map((n) => ({ value: String(n), label: `${n} a la vez` }))]}
      />
    </div>
  );
}

/** Lo que lleva gastado el proyecto este mes (y en total, al pasar el mouse). Se recalcula cuando cambia el costo de sus ejecuciones abiertas. */
function ProjectSpend({ projectId }: { projectId: string }) {
  const live = useWork((s) => Object.values(s.runs).reduce((a, e) => (e.task.projectId === projectId ? a + ownCost(e.run) : a), 0));
  const [c, setC] = useState<ProjectCost | null>(null);
  useEffect(() => {
    let off = false;
    void costsByProject(monthStart())
      .then((all) => !off && setC(all.find((x) => x.projectId === projectId) ?? null))
      .catch(() => undefined);
    return () => {
      off = true;
    };
  }, [projectId, live]);
  if (!c || c.total <= 0) return null;
  return (
    <button className="link spend" title={`En total: ${fmtUsd(c.total)} en ${c.runs} ejecuciones. Por proyecto en Ajustes › Gasto.`} onClick={() => navigate({ kind: "settings" })}>
      {fmtUsd(c.since)} este mes
    </button>
  );
}

function ProjectHeader({ project }: { project: Project }) {
  const isGeneral = project.id === GENERAL;
  const save = (patch: ProjectPatch) =>
    void updateProject(project.id, patch)
      .then(refreshProjects)
      .catch(toastError);
  return (
    <header className="view-head">
      <div className="view-title">
        <h1>{isGeneral ? project.name : <EditableText value={project.name} placeholder="Nombre" onSave={(v) => { if (v) save({ name: v }); }} />}</h1>
        <div className="view-sub">
          {isGeneral ? (
            <span className="muted">Tareas sueltas y conversaciones rápidas.</span>
          ) : (
            <EditableText value={project.goal} placeholder="¿Qué quieres lograr? (objetivo en una o dos frases)" onSave={(v) => save({ goal: v })} />
          )}
        </div>
        <ProjectFolder project={project} />
        <ProjectDefaults project={project} save={save} />
      </div>
      <div className="view-tools">
        {!isGeneral && <NowProgress projectId={project.id} />}
        <ProjectSpend projectId={project.id} />
        {!isGeneral && (
          <button
            className="ghost"
            title="Cerrar el proyecto (sus tareas y conversaciones se conservan; vuelve desde «Cerrados» en el menú o en el conmutador de la barra)"
            onClick={() => void archiveProjectNoted(project)}
          >
            Cerrar proyecto
          </button>
        )}
      </div>
    </header>
  );
}

/** Proyecto › Rutinas: las de este proyecto (las nuevas van aquí). */
function ProjectRoutines({ projectId }: { projectId: string }) {
  const [selected, setSelected] = useState<string | undefined>(undefined);
  return <RoutinesPane projectId={projectId} selected={selected} onSelect={setSelected} />;
}

/** Pestañas del proyecto (y, en Tareas, lista o tablero). Cambiar de pestaña es navegar: Alt+← vuelve. */
function ProjectTabs({ id, tab, mode, setMode }: { id: string; tab: ProjectTab; mode: Mode; setMode: (m: Mode) => void }) {
  const go = (t: ProjectTab) => navigate({ kind: "project", id, tab: t });
  return (
    <div className="tabs-row">
      <div className="tabs" role="tablist" onKeyDown={rovingKeys} aria-label="Secciones del proyecto">
        <button role="tab" aria-selected={tab === "tasks"} tabIndex={tabStop(tab === "tasks")} className={tab === "tasks" ? "on" : ""} onClick={() => go("tasks")}>
          Tareas
        </button>
        {id !== GENERAL && (
          <button role="tab" aria-selected={tab === "route"} tabIndex={tabStop(tab === "route")} className={tab === "route" ? "on" : ""} onClick={() => go("route")}>
            Ruta
          </button>
        )}
        <button role="tab" aria-selected={tab === "routines"} tabIndex={tabStop(tab === "routines")} className={tab === "routines" ? "on" : ""} onClick={() => go("routines")}>
          Rutinas
        </button>
        <button role="tab" aria-selected={tab === "notes"} tabIndex={tabStop(tab === "notes")} className={tab === "notes" ? "on" : ""} onClick={() => go("notes")}>
          Skills
        </button>
        <button role="tab" aria-selected={tab === "history"} tabIndex={tabStop(tab === "history")} className={tab === "history" ? "on" : ""} onClick={() => go("history")}>
          Historial
        </button>
      </div>
      {tab === "tasks" && (
        <div className="seg" role="tablist" onKeyDown={rovingKeys} aria-label="Vista">
          <button role="tab" aria-selected={mode === "list"} tabIndex={tabStop(mode === "list")} className={mode === "list" ? "on" : ""} onClick={() => setMode("list")}>
            Lista
          </button>
          <button role="tab" aria-selected={mode === "board"} tabIndex={tabStop(mode === "board")} className={mode === "board" ? "on" : ""} onClick={() => setMode("board")}>
            Tablero
          </button>
        </div>
      )}
    </div>
  );
}

export function ProjectView({ id, tab }: { id: string; tab: ProjectTab }) {
  const project = useWork((s) => s.projects.find((p) => p.id === id));
  const version = useWork((s) => s.tasksVersion);
  const runs = useWork((s) => s.runs);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [done, setDone] = useState<Task[]>([]);
  const [mode, setModeState] = useState<Mode>(() => (localStorage.getItem(`pilas:vista:${id}`) as Mode) || "list");
  const today = localDate();
  const loadedFor = useRef(id);

  useEffect(() => {
    setModeState((localStorage.getItem(`pilas:vista:${id}`) as Mode) || "list");
    if (loadedFor.current !== id) {
      loadedFor.current = id;
      setTasks(null);
    }
  }, [id]);
  useEffect(() => {
    let alive = true;
    void Promise.all([
      listTasks({ projectId: id, statuses: ["doing", "review", "next", "backlog"] }),
      listTasks({ projectId: id, statuses: ["done"], recent: true, limit: 40 }),
    ])
      .then(([open, d]) => {
        if (!alive) return;
        setTasks(open);
        setDone(d);
      })
      .catch(toastError);
    return () => {
      alive = false;
    };
  }, [id, version]);

  const setMode = (m: Mode) => {
    setModeState(m);
    localStorage.setItem(`pilas:vista:${id}`, m);
  };
  const runFor = (t: Task) => openRunOfTask(runs, t.id);
  const milestones = useMilestones(id);
  const msTitles = useMemo(() => new Map((milestones ?? []).map((m) => [m.id, m.title])), [milestones]);
  const msName: MsName = (t) => (t.milestoneId ? msTitles.get(t.milestoneId) : undefined);

  if (!project) return <div className="view-empty">Este proyecto no existe o está archivado.</div>;
  return (
    <div className="project">
      <ProjectHeader project={project} />
      <ProjectTabs id={id} tab={tab} mode={mode} setMode={setMode} />
      {tab === "notes" ? (
        <ProjectKnowledge project={project} />
      ) : tab === "routines" ? (
        <ProjectRoutines projectId={id} />
      ) : tab === "history" ? (
        <ProjectHistory project={project} />
      ) : tab === "route" && id !== GENERAL ? (
        <RoadmapView project={project} />
      ) : (
        <>
          <QuickAdd projectId={id} />
          {tasks === null ? (
            <p className="empty-note">Cargando…</p>
          ) : mode === "list" ? (
            <ListView tasks={tasks} done={done} runFor={runFor} today={today} msName={msName} />
          ) : (
            <BoardView tasks={tasks} done={done.slice(0, 15)} runFor={runFor} today={today} msName={msName} />
          )}
        </>
      )}
    </div>
  );
}
