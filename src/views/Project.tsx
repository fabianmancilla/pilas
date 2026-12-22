/**
 * Proyecto: sus conversaciones. Arriba, el nombre, «Ficha del proyecto» (objetivo, carpeta, con qué trabajan
 * sus tareas, gasto y cerrar) y «Nueva tarea». Pestañas: Conversaciones (lista por momento, o tablero),
 * Skills (memoria, skills y retrospectivas) e Historial; Ruta (F4.2), Artifacts y Rutinas aparecen cuando las usas.
 */
import { StartBox } from "../components/StartBox";
import { Button, Icon, IconButton, PopMenu, Segmented, Select, Tag, ViewBody, ViewPanel, ViewSection, ViewTabs, type ViewTab } from "../ui";
import { MoreMenu } from "../ui/work/Work";
import "./Project.css";
import { workerLabel } from "../work/workers";
import { combo } from "../ui/keys";
import { useEffect, useMemo, useRef, useState } from "react";
import { navigate, type ProjectTab } from "../nav";
import { RoutinesPane } from "./Routines";
import { ProjectArtifacts, useProjectArtifacts } from "./ProjectArtifacts";
import { NowProgress, RoadmapView, useMilestones } from "./Roadmap";
import {
  costsByProject,
  fmtUsd,
  listRoutines,
  listTasks,
  monthStart,
  ownCost,
  localDate,
  permissionsGlobal,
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
import { archiveProjectNoted, deleteTasksNoted, isActive, moveTaskNoted, noteRun, openRunOfTask, refreshProjects, updateTaskNoted, useWork } from "../work/store";
import { EditableText, fmtAgo, fmtDue, Glyph, runLine, toast, toastError } from "../components/ui";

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
      options={MOVE_TARGETS.filter(([s]) => s !== task.status).map(([s, label]) => ({ key: s, label: s === "archived" ? label : s === "done" ? "Marcar hecha" : `Mover a ${label.toLowerCase()}`, onSelect: () => void moveTaskNoted(task.id, s).catch(toastError) }))}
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
  // Qué pasa ahora (o qué falta); quién la hace y cuándo se movió van en su columna.
  const who = run?.model ? workerLabel(run.model, null, true) : null;
  const sub = run && (isActive(run) || run.state === "failed" || run.state === "stopped") ? runLine(run) : !run && task.status !== "done" && task.doneWhen ? `hecho cuando: ${task.doneWhen}` : "";
  const when = fmtAgo(task.status === "done" ? task.doneAt : (run?.endedAt ?? task.updatedAt));
  // Cerrar sin ceremonia: en una conversación entregada, la marca de hecha aparece al pasar el ratón (o con E).
  const canDone = task.status !== "done" && task.status !== "archived" && (!run || run.state === "review" || run.state === "stopped" || run.state === "failed");
  const done = () => {
    if (run && run.state === "review") void runAccept(run.id).then((r) => noteRun(r.run, r.task)).then(() => toast("Conversación hecha.")).catch(toastError);
    else void moveTaskNoted(task.id, "done").then(() => toast("Tarea hecha.")).catch(toastError);
  };
  return (
    <div
      className={`pj-row${sel?.selected ? " is-selected" : ""}${sel?.selecting ? " is-selecting" : ""}`}
      role="button"
      tabIndex={0}
      aria-selected={sel ? sel.selected : undefined}
      onClick={(e) => (sel?.selecting && (e.ctrlKey || e.metaKey || e.shiftKey) ? sel.onSelect(e.shiftKey) : navigate({ kind: "task", id: task.id }))}
      onKeyDown={(e) => {
        // Enter en uno de sus botones es de ese botón.
        if (e.target !== e.currentTarget) return;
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
          className="pj-check"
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
      <span className="pj-main">
        <span className="pj-title">{task.title}</span>
        {sub && <span className="pj-sub">{sub}</span>}
      </span>
      {milestone && (
        <span className="pj-ms">
          <Tag small icon="flag" tone="accent" title={`Hito de la ruta: ${milestone}`}>
            {milestone}
          </Tag>
        </span>
      )}
      {due && (
        <Tag small tone={due.late && task.status !== "done" ? "warn" : undefined}>
          {due.isToday ? "hoy" : due.text}
        </Tag>
      )}
      {task.today && (
        <span className="pj-today" title="Para hoy">
          <Icon name="sun" small />
        </span>
      )}
      {who && <span className="pj-who">{who}</span>}
      <span className="pj-when">{when}</span>
      <span className="pj-acts">
        {canDone && task.status !== "done" && (
          <IconButton
            className="pj-act is-done"
            icon="check"
            label="Marcar hecha"
            kbd="E"
            onClick={(e) => {
              e.stopPropagation();
              done();
            }}
          />
        )}
        <IconButton
          className={`pj-act is-sun${task.today ? " is-on" : ""}`}
          icon="sun"
          label={task.today ? "Quitar de Hoy" : "Para hoy"}
          aria-pressed={task.today}
          onClick={(e) => {
            e.stopPropagation();
            void updateTaskNoted(task.id, { today: !task.today }).catch(toastError);
          }}
        />
        {canRun && (
          <IconButton
            className="pj-act is-run"
            icon="play"
            label="Ejecutar ahora (su contexto va en el primer mensaje)"
            onClick={(e) => {
              e.stopPropagation();
              void runTask(task);
            }}
          />
        )}
        <MoveMenu task={task} run={run} />
      </span>
    </div>
  );
}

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
    <div className="pj-selbar" role="toolbar" aria-label="Tareas seleccionadas">
      <span className="pj-selbar-n">
        <strong>{n}</strong> {n === 1 ? "seleccionada" : "seleccionadas"}
      </span>
      <Button
        size="sm"
        variant="primary"
        icon="play"
        disabled={busy || runnable.length === 0}
        title={skipped ? `${skipped} no: ya trabajan, esperan revisión o están hechas` : "Cada una en su propio proceso, con su contexto en el primer mensaje"}
        onClick={() => void runAll()}
      >
        {runnable.length === n ? (n === 1 ? "Ejecutar" : "Ejecutar en paralelo") : `Ejecutar ${runnable.length} en paralelo`}
      </Button>
      <span className="pj-selbar-menu">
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
      <Button size="sm" icon="sun" disabled={busy} onClick={() => void each(tasks, (t) => updateTaskNoted(t.id, { today: !allToday }))}>
        {allToday ? "Quitar de Hoy" : "Para hoy"}
      </Button>
      <Button
        size="sm"
        variant="danger"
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
      </Button>
      <button type="button" className="linkbtn pj-selbar-clear" onClick={clear} title="Esc">
        Quitar selección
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
  const [allDone, setAllDone] = useState(false);
  // Por momento: lo que se mueve o te espera, lo entregado, lo que sigue y lo cerrado.
  const asks = (t: Task) => ["needs_you", "failed"].includes(runFor(t)?.state ?? "");
  const running = (t: Task) => !!runFor(t) && isActive(runFor(t)!);
  const by = (f: (t: Task) => boolean) => byLastTouched(tasks.filter(f), runFor);
  const now = [...by(asks), ...by((t) => !asks(t) && running(t))];
  const open = (t: Task) => !now.includes(t);
  const closed = allDone ? done : done.slice(0, 5);
  const groups: Array<[string, Task[], number]> = [
    ["Ahora", now, now.length],
    ["Entregadas", by((t) => open(t) && (t.status === "doing" || t.status === "review")), 0],
    ["Siguiente", by((t) => open(t) && t.status === "next"), 0],
    ["Backlog", by((t) => open(t) && t.status === "backlog"), 0],
    ["Cerradas", closed, done.length],
  ];
  const order = groups.flatMap(([, items]) => items).map((t) => t.id);
  const { sel, toggle, clear } = useSelection(order);
  const selectable = (t: Task): Selectable => ({ selected: sel.has(t.id), selecting: sel.size > 0, onSelect: (range) => toggle(t.id, range) });
  const picked = [...tasks, ...done].filter((t) => sel.has(t.id));
  return (
    <div className="pj-list">
      {groups.map(([label, items, count]) =>
        items.length === 0 ? null : (
          <ViewSection key={label} title={label} count={count || items.length}>
            <div className="pj-rows">
              {items.map((t) => (
                <TaskRow key={t.id} task={t} run={runFor(t)} today={today} sel={selectable(t)} milestone={msName(t)} />
              ))}
            </div>
            {label === "Cerradas" && done.length > 5 && (
              <button type="button" className="linkbtn pj-more" aria-expanded={allDone} onClick={() => setAllDone((v) => !v)}>
                {allDone ? "Ver menos" : `${done.length - 5} más`}
              </button>
            )}
          </ViewSection>
        ),
      )}
      {picked.length > 0 && <SelectionBar tasks={picked} runFor={runFor} clear={clear} />}
    </div>
  );
}

const BOARD: Array<[TaskStatus, string, boolean]> = [
  ["backlog", "Backlog", true],
  ["next", "Siguiente", true],
  ["doing", "En curso", false],
  ["review", "Entregadas", false],
  ["done", "Cerradas", true],
];

/** Tablero: arrastrar entre Backlog, Siguiente y Cerradas (En curso y Entregadas los pone el sistema). */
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
    <div className="lanes pj-board">
      {BOARD.map(([status, label, droppable]) => {
        const items = cols[status];
        const canDrop = droppable && !!drag;
        return (
          <div
            key={status}
            className={`lane${canDrop ? " can-drop" : ""}${over?.status === status ? " is-over" : ""}`}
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
            <div className="lane-head">
              {label} <span className="vsec-count">{items.length}</span>
            </div>
            {items.map((t) => {
              const run = runFor(t);
              const locked = !!run && ACTIVE_STATES.has(run.state);
              const due = t.dueDate ? fmtDue(t.dueDate, today) : null;
              const ms = msName(t);
              return (
                <div
                  key={t.id}
                  className={`lane-card${drag?.id === t.id ? " is-dragging" : ""}${over?.before === t.id ? " drop-before" : ""}`}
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
                  <div className="pj-card-top">
                    <Glyph task={t} run={run} />
                    <span className="pj-card-title">{t.title}</span>
                  </div>
                  {(run || due || t.today || ms) && (
                    <div className="pj-card-meta">
                      {run && <span className="pj-card-run">{runLine(run)}</span>}
                      {ms && (
                        <Tag small icon="flag" tone="accent">
                          {ms}
                        </Tag>
                      )}
                      {due && (
                        <Tag small tone={due.late && t.status !== "done" ? "warn" : undefined}>
                          {due.isToday ? "hoy" : due.text}
                        </Tag>
                      )}
                      {t.today && (
                        <Tag small icon="sun">
                          hoy
                        </Tag>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            {items.length === 0 && <div className="lane-empty">{droppable ? "Suelta aquí" : "Nada aquí"}</div>}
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
    <div className="pj-defaults" title="Lo que usan las tareas nuevas de este proyecto (cada tarea puede cambiarlo en su encabezado)">
      <span className="pj-defaults-k">Sus tareas usan</span>
      <ModelSelect quiet value={project.defaultModel ?? ""} clearable onChange={(v) => save({ defaultModel: v })} title="Quién hace las tareas de este proyecto" projectId={project.id} />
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
    <button type="button" className="linkbtn pj-spend" title={`En total: ${fmtUsd(c.total)} en ${c.runs} ejecuciones. Por proyecto en Ajustes › Modelos y gasto.`} onClick={() => navigate({ kind: "settings", section: "models" })}>
      {fmtUsd(c.since)} este mes
    </button>
  );
}

/** Guardar un cambio del proyecto (nombre, objetivo, carpeta, modelo…) y avisar a la ventana. */
const saveProject = (id: string) => (patch: ProjectPatch) =>
  void updateProject(id, patch)
    .then(refreshProjects)
    .catch(toastError);

/** «Ficha del proyecto»: qué quiere lograr, dónde trabaja, con qué, cuánto lleva y cerrarlo. */
function ProjectFicha({ project }: { project: Project }) {
  const general = project.id === GENERAL;
  const save = saveProject(project.id);
  return (
    <div className="pj-ficha">
      {!general && <EditableText value={project.goal} placeholder="¿Qué quieres lograr? (objetivo en una o dos frases)" onSave={(v) => save({ goal: v })} />}
      <ProjectFolder project={project} />
      <ProjectDefaults project={project} save={save} />
      <div className="pj-ficha-end">
        {!general && <NowProgress projectId={project.id} />}
        <ProjectSpend projectId={project.id} />
        {!general && (
          <Button variant="ghost" size="sm" title="Sus tareas y conversaciones se conservan; vuelve desde «Cerrados» en el menú" onClick={() => void archiveProjectNoted(project)}>
            Cerrar proyecto
          </Button>
        )}
      </div>
    </div>
  );
}

/** Cuántas rutinas tiene (`null` = cargando): sin ninguna, su pestaña no se ve. */
function useRoutineCount(projectId: string): number | null {
  const rev = useWork((s) => s.routines.rev);
  const [n, setN] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    setN(null);
    void listRoutines(projectId)
      .then((r) => alive && setN(r.routines.length))
      .catch(() => alive && setN(0));
    return () => {
      alive = false;
    };
  }, [projectId, rev]);
  return n;
}

/** Lo que el proyecto todavía no usa: se agrega cuando hace falta. */
function AddTabs({ missing, onPick }: { missing: ProjectTab[]; onPick: (t: ProjectTab) => void }) {
  const [open, setOpen] = useState(false);
  if (!missing.length) return null;
  const SAY: Partial<Record<ProjectTab, [string, string]>> = { route: ["Ruta", "los hitos hacia su objetivo"], routines: ["Rutina", "algo que Pilas haga sola a su hora"] };
  return (
    <span className="pj-selbar-menu">
      <button type="button" className="linkbtn pj-addtab" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        Agregar {missing.map((m) => SAY[m]![0].toLowerCase()).join(" o ")}
      </button>
      {open && <PopMenu below options={missing.map((m) => ({ key: m, label: SAY[m]![0], hint: SAY[m]![1], onSelect: () => (setOpen(false), onPick(m)) }))} onClose={() => setOpen(false)} />}
    </span>
  );
}

/** Proyecto › Rutinas: las de este proyecto (las nuevas van aquí). */
function ProjectRoutines({ projectId }: { projectId: string }) {
  const [selected, setSelected] = useState<string | undefined>(undefined);
  return <RoutinesPane projectId={projectId} selected={selected} onSelect={setSelected} />;
}

/** Pestañas del proyecto. Cambiar de pestaña es navegar: Alt+← vuelve. */
function projectTabs(uses: (t: ProjectTab) => boolean): ViewTab<ProjectTab>[] {
  const all: ViewTab<ProjectTab>[] = [
    { key: "tasks", label: "Conversaciones" },
    { key: "route", label: "Ruta" },
    { key: "artifacts", label: "Artifacts" },
    { key: "routines", label: "Rutinas" },
    { key: "notes", label: "Skills" },
    { key: "history", label: "Historial" },
  ];
  return all.filter((t) => uses(t.key));
}

export function ProjectView({ id, tab }: { id: string; tab: ProjectTab }) {
  const project = useWork((s) => s.projects.find((p) => p.id === id));
  const version = useWork((s) => s.tasksVersion);
  const runs = useWork((s) => s.runs);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [done, setDone] = useState<Task[]>([]);
  const [mode, setModeState] = useState<Mode>(() => (localStorage.getItem(`pilas:vista:${id}`) as Mode) || "list");
  const [ficha, setFicha] = useState(false);
  const [adding, setAdding] = useState(false);
  const routines = useRoutineCount(id);
  const artifacts = useProjectArtifacts(id, version);
  const today = localDate();
  const loadedFor = useRef(id);

  useEffect(() => {
    setModeState((localStorage.getItem(`pilas:vista:${id}`) as Mode) || "list");
    if (loadedFor.current !== id) {
      loadedFor.current = id;
      setTasks(null);
      setFicha(false);
      setAdding(false);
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

  if (!project)
    return (
      <ViewPanel id="project" title="Proyecto">
        <ViewBody>
          <p className="pj-empty">Este proyecto no existe o está cerrado.</p>
        </ViewBody>
      </ViewPanel>
    );
  const isGeneral = id === GENERAL;
  const save = saveProject(id);
  const go = (t: ProjectTab) => navigate({ kind: "project", id, tab: t });
  const uses = (t: ProjectTab) => (t === "route" ? !isGeneral && (tab === "route" || !!milestones?.length) : t === "routines" ? tab === "routines" || !!routines : t === "artifacts" ? tab === "artifacts" || !!artifacts?.length : true);
  const missing = (["route", "routines"] as ProjectTab[]).filter((t) => !uses(t) && !(t === "route" && (isGeneral || !milestones)) && !(t === "routines" && routines === null));
  const empty = tasks !== null && !tasks.length && !done.length;
  return (
    <ViewPanel
      id="project"
      scrollAll
      className={project.name.length > 32 ? "is-long" : undefined}
      title={isGeneral ? project.name : <EditableText value={project.name} placeholder="Nombre" onSave={(v) => { if (v) save({ name: v }); }} />}
      sub={ficha ? undefined : isGeneral ? "Tareas sueltas y conversaciones rápidas." : project.goal || undefined}
      actions={
        <>
          <Button variant="ghost" size="sm" aria-expanded={ficha} title="Objetivo, carpeta, modelo, permisos y gasto" onClick={() => setFicha((v) => !v)}>
            Ficha del proyecto
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="plus"
            aria-expanded={adding}
            onClick={() => {
              if (tab !== "tasks") go("tasks");
              setAdding((v) => (tab === "tasks" ? !v : true));
            }}
          >
            Nueva tarea
          </Button>
        </>
      }
      meta={ficha ? <ProjectFicha project={project} /> : undefined}
      tabs={
        <ViewTabs
          label="Secciones del proyecto"
          tabs={projectTabs(uses)}
          value={tab === "route" && isGeneral ? "tasks" : tab}
          onPick={go}
          end={
            <>
              <AddTabs missing={missing} onPick={go} />
              {tab === "tasks" && (
                <Segmented
                  role="tablist"
                  size="sm"
                  label="Vista de las conversaciones"
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: "list", icon: "list", ariaLabel: "Lista", title: "Lista" },
                    { value: "board", icon: "table", ariaLabel: "Tablero", title: "Tablero" },
                  ]}
                />
              )}
            </>
          }
        />
      }
    >
      {tab === "notes" ? (
        <ViewBody wide>
          <ProjectKnowledge project={project} />
        </ViewBody>
      ) : tab === "routines" ? (
        <ViewBody wide>
          <ProjectRoutines projectId={id} />
        </ViewBody>
      ) : tab === "artifacts" ? (
        <ViewBody>
          <ProjectArtifacts list={artifacts} />
        </ViewBody>
      ) : tab === "history" ? (
        <ViewBody>
          <ProjectHistory project={project} />
        </ViewBody>
      ) : tab === "route" && !isGeneral ? (
        <ViewBody wide>
          <RoadmapView project={project} />
        </ViewBody>
      ) : (
        <ViewBody wide={mode === "board"}>
          {(adding || empty) && <StartBox key={id} projectId={id} autoFocus={adding} onDone={() => setAdding(false)} />}
          {tasks === null ? (
            <p className="pj-empty">Cargando…</p>
          ) : empty ? (
            <p className="pj-empty">Aquí van a quedar las conversaciones de este proyecto.</p>
          ) : mode === "list" ? (
            <ListView tasks={tasks} done={done} runFor={runFor} today={today} msName={msName} />
          ) : (
            <BoardView tasks={tasks} done={done.slice(0, 15)} runFor={runFor} today={today} msName={msName} />
          )}
        </ViewBody>
      )}
    </ViewPanel>
  );
}
