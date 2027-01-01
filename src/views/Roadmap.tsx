/**
 * Proyecto › Ruta (F4.2): hitos en Ahora (este mes) · Siguiente · Después, con su avance (tareas
 * hechas / tareas del hito). Se arrastran hitos entre columnas (o para ordenarlos) y tareas a un hito
 * o a «Sin hito»; todo tiene también su control sin ratón (Mover a…, el hito en el encabezado de la
 * tarea). Clic en un hito: sus tareas, fecha, confianza y notas. Abajo, las tareas sin hito y los
 * hitos cerrados.
 */
import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { navigate } from "../nav";
import {
  HORIZONS,
  listTasks,
  localDate,
  milestoneCreate,
  milestoneDelete,
  milestonesList,
  milestoneUpdate,
  openProjectFolder,
  planStart,
  reviewDismiss,
  roadmapExport,
  type Confidence,
  type Horizon,
  type Milestone,
  type Project,
  type Run,
  type Task,
} from "../work/api";
import { useDraft } from "../work/drafts";
import { bumpRoadmap, createTaskNoted, noteRun, openRunOfTask, updateTaskNoted, useWork } from "../work/store";
import { EditableText, fmtDue, Glyph, toast, toastError } from "../components/ui";
import { useAsks } from "../work/needs";
import { cantRead, Empty, landFrom, useFlip, useRetry, Button, Icon, IconButton, PopMenu, Select, Tag, DateField } from "../ui";
import "./Roadmap.css";
import { focusHere } from "../ui/focus";
import { combo, modKey } from "../ui/keys";
import { adoptStarted } from "../pi/runViews";
import { ProposalCard, useProposals } from "./Proposal";
import { fmtWhen } from "../ui/work/time";
import { enableReview, useReview } from "./Routines";

/** Los hitos de un proyecto; se vuelven a pedir cuando cambian tareas o hitos. `null` = cargando (o no se pudo: `error`). */
export const useMilestones = (projectId: string | null | undefined) => useMilestonesRead(projectId).list;
export function useMilestonesRead(projectId: string | null | undefined): { list: Milestone[] | null; error: string | null; retry: () => void } {
  const tasksVersion = useWork((s) => s.tasksVersion);
  const rev = useWork((s) => s.roadmapRev);
  const [state, setState] = useState<{ for: string; list: Milestone[] } | null>(null);
  const { error, setError, n, retry } = useRetry();
  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    void milestonesList(projectId)
      .then((list) => alive && (setError(null), setState({ for: projectId, list })))
      .catch((e) => alive && setError(cantRead("la ruta", e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, tasksVersion, rev, n]);
  return { list: !projectId ? NONE : state?.for === projectId ? state.list : null, error, retry };
}
const NONE: Milestone[] = [];

export const pct = (done: number, total: number) => (total > 0 ? Math.round((done * 100) / total) : 0);

function Bar({ done, total }: { done: number; total: number }) {
  return (
    <span className="rm-bar" aria-hidden>
      <span style={{ transform: `translateX(${pct(done, total) - 100}%)` }} />
    </span>
  );
}

/** Encabezado del proyecto: el avance del bloque Ahora (F4.1). Clic: la Ruta. */
export function NowProgress({ projectId }: { projectId: string }) {
  const ms = useMilestones(projectId);
  const now = (ms ?? []).filter((m) => m.horizon === "now" && !m.doneAt);
  if (!now.length) return null;
  const done = now.reduce((a, m) => a + m.done, 0);
  const total = now.reduce((a, m) => a + m.total, 0);
  const label = now.length === 1 ? now[0].title : `${now.length} hitos`;
  return (
    <button
      type="button"
      className="now-progress"
      title={`${now.map((m) => `${m.title}: ${m.done} de ${m.total}`).join("\n")}\n\nVer la ruta`}
      onClick={() => navigate({ kind: "project", id: projectId, tab: "route" })}
    >
      <span className="now-progress-k">Ahora:</span> <span className="now-label">{label}</span> <Bar done={done} total={total} />
      <b>{total > 0 ? `${pct(done, total)} %` : "sin tareas"}</b>
    </button>
  );
}

/** El hito de una tarea (encabezado de la Tarea). Solo aparece si el proyecto tiene hitos. */
export function MilestoneSelect({ task, disabled, wrap }: { task: Task; disabled?: boolean; /** Lo que lo rodea, solo si el proyecto tiene hitos. */ wrap?: (select: ReactNode) => ReactNode }) {
  const ms = useMilestones(task.projectId);
  const options = (ms ?? []).filter((m) => !m.doneAt || m.id === task.milestoneId);
  if (!options.length) return null;
  const labelOf = (h: string) => HORIZONS.find(([k]) => k === h)?.[1] ?? h;
  const select = (
    <Select
      variant="quiet"
      align="start"
      className="ms-task"
      ariaLabel="Hito de la ruta"
      value={task.milestoneId ?? ""}
      disabled={disabled}
      onChange={(v) => void updateTaskNoted(task.id, { milestoneId: v }).catch(toastError)}
      options={[{ value: "", label: "sin hito", icon: "flag" }, ...options.map((m) => ({ value: m.id, label: `${m.title}${m.doneAt ? " (cerrado)" : ""}`, group: labelOf(m.horizon) }))]}
    />
  );
  return wrap ? wrap(select) : select;
}

type Drag = { kind: "milestone"; m: Milestone } | { kind: "task"; t: Task } | null;
type TaskDrag = { draggable: boolean; onDragStart: (e: DragEvent) => void; onDragEnd: () => void };
type Over = { kind: "col"; horizon: Horizon; before: string | null } | { kind: "ms"; id: string } | { kind: "loose" } | null;

const CONF_LABEL: Record<Confidence, string> = { alta: "confianza alta", media: "confianza media", baja: "confianza baja" };

/** Posición para dejar `id` antes de `beforeId` en `list` (o al final). */
function positionIn(list: Milestone[], id: string, beforeId: string | null): number {
  const rest = list.filter((m) => m.id !== id);
  if (beforeId) {
    const i = rest.findIndex((m) => m.id === beforeId);
    if (i === 0) return rest[0].position - 1;
    if (i > 0) return (rest[i - 1].position + rest[i].position) / 2;
  }
  const last = rest[rest.length - 1];
  return last ? last.position + 1 : 1;
}

async function changeMilestone(id: string, patch: Parameters<typeof milestoneUpdate>[1]) {
  try {
    await milestoneUpdate(id, patch);
    bumpRoadmap();
  } catch (e) {
    toastError(e);
  }
}

export function RoadmapView({ project }: { project: Project }) {
  const hitos = useMilestonesRead(project.id);
  const ms = hitos.list;
  const version = useWork((s) => s.tasksVersion);
  const runs = useWork((s) => s.runs);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [drag, setDrag] = useState<Drag>(null);
  const [over, setOver] = useState<Over>(null);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [showClosed, setShowClosed] = useState(false);
  const [allLoose, setAllLoose] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [planning, setPlanning] = useState(false);
  const proposals = useProposals(project.id, undefined, true);
  const [review, reloadReview] = useReview();
  const fail = useRetry();
  const today = localDate();

  useEffect(() => {
    let alive = true;
    void Promise.all([
      listTasks({ projectId: project.id, statuses: ["doing", "review", "next", "backlog"] }),
      listTasks({ projectId: project.id, statuses: ["done"], inMilestones: true }),
    ])
      .then(([pending, done]) => alive && (setTasks([...pending, ...done]), fail.setError(null)))
      .catch((e) => alive && fail.setError(cantRead("la ruta", e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, version, fail.n]);

  const byMilestone = useMemo(() => {
    const map: Record<string, Task[]> = {};
    for (const t of tasks ?? []) if (t.milestoneId) (map[t.milestoneId] ??= []).push(t);
    return map;
  }, [tasks]);
  const loose = (tasks ?? []).filter((t) => !t.milestoneId && t.kind !== "planning" && t.status !== "done");
  const openMs = (ms ?? []).filter((m) => !m.doneAt);
  const closed = (ms ?? []).filter((m) => m.doneAt).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0));
  const runFor = (t: Task): Run | null => openRunOfTask(runs, t.id);
  const asked = useAsks();

  const endDrag = () => {
    setDrag(null);
    setOver(null);
  };
  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  function dropMilestone(e: DragEvent, horizon: Horizon, beforeId: string | null) {
    const d = drag;
    endDrag();
    if (d?.kind !== "milestone" || beforeId === d.m.id) return;
    const column = openMs.filter((m) => m.horizon === horizon);
    const position = positionIn(column, d.m.id, beforeId);
    if (horizon === d.m.horizon && !beforeId && column[column.length - 1]?.id === d.m.id) return;
    landFrom(d.m.id, e);
    void changeMilestone(d.m.id, { horizon, position });
  }

  function dropTask(e: DragEvent, milestoneId: string) {
    const d = drag;
    endDrag();
    if (d?.kind !== "task" || (d.t.milestoneId ?? "") === milestoneId) return;
    landFrom(d.t.id, e);
    void updateTaskNoted(d.t.id, { milestoneId }).catch(toastError);
  }

  /** Lo que se puede arrastrar: hitos y tareas (dentro de un hito o sueltas). */
  const taskDragProps = (t: Task): TaskDrag => ({
    draggable: true,
    onDragStart: (e: DragEvent) => {
      e.stopPropagation();
      e.dataTransfer.setData("text/plain", t.id);
      e.dataTransfer.effectAllowed = "move";
      setDrag({ kind: "task", t });
    },
    onDragEnd: endDrag,
  });

  async function exportRoute(save: boolean) {
    try {
      const r = await roadmapExport(project.id, save);
      if (save) {
        toast("Guardé RUTA.md en la carpeta del proyecto", "info", { label: "Abrir carpeta", run: () => void openProjectFolder(project.id).catch(toastError) });
      } else {
        await navigator.clipboard.writeText(r.markdown);
        toast("Copié la ruta en Markdown");
      }
    } catch (e) {
      toastError(e);
    }
  }

  const box = useRef<HTMLDivElement>(null);
  useFlip(box, [ms, tasks, planning, review?.dismissed, proposals?.length], { ready: ms !== null && tasks !== null });
  if (ms === null || tasks === null) return <Empty loading error={hitos.error ?? fail.error} onRetry={() => (hitos.retry(), fail.retry())} />;
  const empty = ms.length === 0;
  const planningTasks = tasks.filter((t) => t.kind === "planning");
  const taskTitle = (id: string) => tasks.find((t) => t.id === id)?.title ?? "la revisión semanal";
  const showPlanStart = planning || (empty && !proposals?.length);

  return (
    <div className="rm" ref={box}>
      <div className="rm-tools">
        <span className="rm-note">
          {empty
            ? "La ruta junta tus tareas en hitos: lo de Ahora (este mes), lo Siguiente y lo de Después. Escribe el primero en una columna."
            : "Arrastra hitos entre columnas y tareas a un hito · fecha solo si tú la pones"}
        </span>
        {review?.routine && (
          <button
            type="button"
            className="linkbtn rm-review"
            onClick={() => navigate({ kind: "routines", id: review.routine!.id })}
            title="Cada semana Pilas revisa tus proyectos y te propone qué subir a Ahora y qué archivar. Clic: la rutina"
          >
            <Icon name="loop" small /> Revisión semanal: {!review.routine.enabled ? "en pausa" : review.routine.next[0] ? fmtWhen(review.routine.next[0]) : "activa"}
          </button>
        )}
        {!showPlanStart && (
          <Button size="sm" icon="flag" variant={empty ? "primary" : "secondary"} onClick={() => setPlanning(true)} title="Cuéntale a Pilas qué quieres lograr: propone hitos y tareas que aplicas con un clic">
            Planifica conmigo
          </Button>
        )}
        {!empty && (
          <span className="rm-export">
            <Button size="sm" aria-haspopup="menu" aria-expanded={exportOpen} title="Exportar la ruta en Markdown" onClick={() => setExportOpen((v) => !v)}>
              Exportar…
            </Button>
            {exportOpen && (
              <PopMenu
                below
                options={[
                  { key: "copy", label: "Copiar como Markdown", onSelect: () => void exportRoute(false) },
                  { key: "save", label: "Guardar RUTA.md en la carpeta del proyecto", onSelect: () => void exportRoute(true) },
                ]}
                onClose={() => setExportOpen(false)}
              />
            )}
          </span>
        )}
      </div>

      {/* F4.4: con una ruta ya hecha, la revisión semanal se sugiere aquí (una vez: «Ahora no» la quita). */}
      {!empty && review && !review.routine && !review.dismissed && (
        <div className="rm-hint" data-flip="revision">
          <Icon name="loop" />
          <span className="rm-hint-text">
            <b>¿Revisamos la ruta cada viernes?</b> A las 17:00 Pilas junta lo que pasó en la semana en tus proyectos y te propone qué subir a Ahora y qué
            archivar; tú decides qué aplicar.
          </span>
          <Button size="sm" variant="ghost" onClick={() => void reviewDismiss().then(reloadReview).catch(toastError)} title="Siempre puedes activarla en Rutinas">
            Ahora no
          </Button>
          <Button size="sm" onClick={() => void enableReview().catch(toastError)}>
            Activar
          </Button>
        </div>
      )}
      {showPlanStart && <PlanStart project={project} existing={planningTasks} onClose={planning ? () => setPlanning(false) : undefined} />}
      {proposals?.map((p) => (
        <ProposalCard key={p.id} p={p} source={taskTitle(p.taskId)} collapsed />
      ))}

      <div className="lanes rm-lanes" data-flip="columnas">
        {HORIZONS.map(([h, label, hint]) => {
          const column = openMs.filter((m) => m.horizon === h);
          const canDrop = drag?.kind === "milestone";
          return (
            <div
              key={h}
              className={`lane${canDrop ? " can-drop" : ""}${over?.kind === "col" && over.horizon === h ? " is-over" : ""}`}
              onDragOver={(e) => {
                if (!canDrop) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (over?.kind !== "col" || over.horizon !== h || over.before !== null) setOver({ kind: "col", horizon: h, before: null });
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (canDrop) dropMilestone(e, h, null);
              }}
            >
              <div className="lane-head" title={hint}>
                {label} <span className="vsec-count">{column.length}</span>
                <span className="lane-hint">{hint}</span>
              </div>
              {column.map((m) => (
                <MilestoneCard
                  key={m.id}
                  m={m}
                  tasks={byMilestone[m.id] ?? []}
                  open={open.has(m.id)}
                  toggle={() => toggle(m.id)}
                  today={today}
                  runFor={runFor}
                  taskDragProps={taskDragProps}
                  onStep={(way) => {
                    const i = column.indexOf(m);
                    if (!column[i + way]) return undefined;
                    return () => void changeMilestone(m.id, { position: positionIn(column, m.id, column[way < 0 ? i - 1 : i + 2]?.id ?? null) });
                  }}
                  dragging={drag?.kind === "milestone" && drag.m.id === m.id}
                  dropBefore={over?.kind === "col" && over.before === m.id}
                  taskOver={over?.kind === "ms" && over.id === m.id}
                  onDragStart={(e) => {
                    e.dataTransfer.setData("text/plain", m.id);
                    e.dataTransfer.effectAllowed = "move";
                    setDrag({ kind: "milestone", m });
                  }}
                  onDragEnd={endDrag}
                  onDragOver={(e) => {
                    if (drag?.kind === "milestone") {
                      e.preventDefault();
                      e.stopPropagation();
                      if (over?.kind !== "col" || over.before !== m.id) setOver({ kind: "col", horizon: h, before: m.id });
                    } else if (drag?.kind === "task") {
                      e.preventDefault();
                      e.stopPropagation();
                      if (over?.kind !== "ms" || over.id !== m.id) setOver({ kind: "ms", id: m.id });
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (drag?.kind === "milestone") dropMilestone(e, h, m.id);
                    else if (drag?.kind === "task") dropTask(e, m.id);
                  }}
                />
              ))}
              {column.length === 0 && <div className="lane-empty">{canDrop ? "Suelta aquí" : "Sin hitos"}</div>}
              <NewMilestone projectId={project.id} horizon={h} />
            </div>
          );
        })}
      </div>

      <section
        data-flip="sueltas"
        className={`lane rm-loose${drag?.kind === "task" && drag.t.milestoneId ? " can-drop" : ""}${over?.kind === "loose" ? " is-over" : ""}`}
        onDragOver={(e) => {
          if (drag?.kind !== "task" || !drag.t.milestoneId) return;
          e.preventDefault();
          if (over?.kind !== "loose") setOver({ kind: "loose" });
        }}
        onDrop={(e) => {
          e.preventDefault();
          dropTask(e, "");
        }}
      >
        <div className="lane-head">
          Sin hito <span className="vsec-count">{loose.length}</span>
          <span className="lane-hint">{loose.length ? "arrastra una tarea a un hito" : drag?.kind === "task" ? "suelta aquí para quitarle el hito" : "todas tus tareas pendientes tienen hito"}</span>
        </div>
        {loose.length > 0 && (
          <div className="rm-loose-list">
            {(allLoose ? loose : loose.slice(0, 24)).map((t) => (
              <button
                key={t.id}
                data-flip={t.id}
                type="button"
                className={`rm-chip${drag?.kind === "task" && drag.t.id === t.id ? " is-dragging" : ""}`}
                title={`${t.title}\nArrástrala a un hito · clic: abrir`}
                onClick={() => navigate({ kind: "task", id: t.id })}
                {...taskDragProps(t)}
              >
                <Glyph task={t} run={runFor(t)} asks={asked(runFor(t))} plan />
                <span className="rm-chip-title">{t.title}</span>
              </button>
            ))}
            {loose.length > 24 && (
              <button type="button" className="linkbtn" onClick={() => setAllLoose((v) => !v)}>
                {allLoose ? "ver menos" : `ver las ${loose.length}`}
              </button>
            )}
          </div>
        )}
      </section>

      {closed.length > 0 && (
        <section className="lane rm-closed" data-flip="hechos">
          <div className="lane-head">
            Hechos <span className="vsec-count">{closed.length}</span>
            <button type="button" className="linkbtn rm-closed-toggle" aria-expanded={showClosed} onClick={() => setShowClosed((v) => !v)}>
              {showClosed ? "ocultar" : "ver"}
            </button>
          </div>
          {showClosed && (
            <div className="rm-closed-list">
              {closed.map((m) => (
                <div key={m.id} className="rm-closed-row" data-flip={m.id}>
                  <Icon name="check" small />
                  <span className="rm-title">{m.title}</span>
                  <span className="rm-dim">
                    {m.done}/{m.total} · {HORIZONS.find(([h]) => h === m.horizon)?.[1]}
                  </span>
                  <button type="button" className="linkbtn" onClick={() => void changeMilestone(m.id, { done: false })}>
                    Reabrir
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

/** «Planifica conmigo» (F4.3): lo que quieres lograr → una conversación de planeación que propone hitos y tareas. */
function PlanStart({ project, existing, onClose }: { project: Project; existing: Task[]; onClose?: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  async function start() {
    setBusy(true);
    try {
      const r = await planStart(project.id, text);
      adoptStarted(r.run);
      noteRun(r.run, r.task);
      navigate({ kind: "task", id: r.task.id });
    } catch (e) {
      toastError(e);
      setBusy(false);
    }
  }
  return (
    <div className="surface rm-plan">
      <div className="rm-plan-head">
        <b>
          <Icon name="flag" small /> Planifica conmigo
        </b>
        <span className="rm-dim">Cuéntale a Pilas qué quieres lograr: te hace preguntas y propone hitos y tareas. Nada cambia hasta que apliques la propuesta.</span>
      </div>
      {existing.length > 0 && (
        <div className="rm-plan-existing">
          Ya tienes {existing.length === 1 ? "una conversación" : `${existing.length} conversaciones`} de planeación:
          {existing.map((t) => (
            <button key={t.id} type="button" className="linkbtn" onClick={() => navigate({ kind: "task", id: t.id })}>
              «{t.title}»
            </button>
          ))}
        </div>
      )}
      <textarea
        className="well rm-plan-text"
        rows={3}
        ref={onClose && focusHere}
        value={text}
        placeholder={combo("Ideas sueltas: qué quieres lograr, para cuándo, qué ya sabes… (Ctrl+Enter empieza)")}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && modKey(e)) {
            e.preventDefault();
            void start();
          }
        }}
      />
      <div className="rm-plan-actions">
        <span className="rm-dim">Con el modelo del proyecto. Puedes empezar sin escribir nada: Pilas pregunta.</span>
        {onClose && (
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
        )}
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void start()}>
          {busy ? "Empezando…" : "Empezar a planear"}
        </Button>
      </div>
    </div>
  );
}

function NewMilestone({ projectId, horizon }: { projectId: string; horizon: Horizon }) {
  const [text, setText] = useDraft(`hito:${projectId}:${horizon}`);
  async function add() {
    const title = text.trim();
    if (!title) return;
    setText(""); // ya va: otro Enter no crea dos
    try {
      await milestoneCreate({ projectId, title, horizon });
      bumpRoadmap();
    } catch (e) {
      setText(title);
      toastError(e);
    }
  }
  return (
    <input
      className="lane-add"
      aria-label="Hito nuevo en esta columna"
      placeholder="+ Hito (Enter)"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void add();
        } else if (e.key === "Escape") setText("");
      }}
    />
  );
}

type CardProps = {
  m: Milestone;
  tasks: Task[];
  open: boolean;
  toggle: () => void;
  today: string;
  runFor: (t: Task) => Run | null;
  taskDragProps: (t: Task) => TaskDrag;
  /** Un lugar arriba (-1) o abajo (1); nada si ya está en la orilla. */
  onStep: (way: -1 | 1) => (() => void) | undefined;
  dragging: boolean;
  dropBefore: boolean;
  taskOver: boolean;
  onDragStart: (e: DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (e: DragEvent) => void;
  onDrop: (e: DragEvent) => void;
};

function MilestoneCard({ m, tasks, open, toggle, today, runFor, taskDragProps, onStep, dragging, dropBefore, taskOver, ...dnd }: CardProps) {
  const complete = m.total > 0 && m.done === m.total;
  const due = m.targetDate ? fmtDue(m.targetDate, today) : null;
  return (
    <div
      data-flip={m.id}
      className={`surface lane-card rm-card${complete ? " is-complete" : ""}${dragging ? " is-dragging" : ""}${dropBefore ? " drop-before" : ""}${taskOver ? " is-task-over" : ""}${open ? " is-open" : ""}`}
      draggable={!open}
      title={open ? undefined : "Arrastra para moverlo · clic: sus tareas y datos"}
      {...dnd}
    >
      <div className="rm-top" onClick={toggle}>
        <IconButton
          className="rm-toggle"
          icon="chev"
          label={open ? "Cerrar detalle" : "Ver tareas y datos"}
          aria-expanded={open}
          onClick={(e) => {
            e.stopPropagation();
            toggle();
          }}
        />
        {open ? (
          <span className="rm-title" onClick={(e) => e.stopPropagation()}>
            <EditableText value={m.title} placeholder="Título del hito" title="Clic para cambiar el nombre" onSave={(v) => (v ? milestoneUpdate(m.id, { title: v }).then(bumpRoadmap) : undefined)} />
          </span>
        ) : (
          <span className="rm-title">{m.title}</span>
        )}
      </div>
      <div className="rm-progress">
        <Bar done={m.done} total={m.total} />
        <span className="rm-pct">{m.total > 0 ? `${m.done} de ${m.total}` : "sin tareas"}</span>
      </div>
      {(due || m.confidence || complete) && (
        <div className="rm-meta">
          {due && (
            <Tag small tone={due.late ? "warn" : undefined}>
              {due.isToday ? "para hoy" : `para el ${due.text}`}
            </Tag>
          )}
          {m.confidence && <Tag small>{CONF_LABEL[m.confidence]}</Tag>}
          {complete && (
            <button
              type="button"
              className="linkbtn rm-close"
              onClick={(e) => {
                e.stopPropagation();
                void changeMilestone(m.id, { done: true });
              }}
              title="Pasa a «Hechos»"
            >
              <Icon name="check" small /> Completo · cerrar hito
            </button>
          )}
        </div>
      )}
      {open && <MilestoneDetail m={m} tasks={tasks} runFor={runFor} taskDragProps={taskDragProps} onStep={onStep} />}
    </div>
  );
}

function MilestoneDetail({ m, tasks, runFor, taskDragProps, onStep }: { m: Milestone; tasks: Task[]; runFor: (t: Task) => Run | null; taskDragProps: (t: Task) => TaskDrag; onStep: CardProps["onStep"] }) {
  const [text, setText] = useState("");
  const [confirm, setConfirm] = useState(false);
  const asked = useAsks();
  async function addTask() {
    const title = text.trim();
    if (!title) return;
    try {
      await createTaskNoted({ projectId: m.projectId, title, milestoneId: m.id });
      setText("");
    } catch (e) {
      toastError(e);
    }
  }
  async function remove() {
    try {
      const freed = await milestoneDelete(m.id);
      bumpRoadmap();
      toast(freed.length ? `Eliminé «${m.title}»; ${freed.length === 1 ? "su tarea quedó" : `sus ${freed.length} tareas quedaron`} sin hito` : `Eliminé «${m.title}»`);
    } catch (e) {
      toastError(e);
    }
  }
  return (
    <div className="rm-detail" draggable={false} onDragStart={(e) => e.stopPropagation()}>
      {tasks.length > 0 && (
        <ul className="rm-tasks">
          {tasks.map((t) => (
            <li key={t.id} data-flip={t.id} className={t.status === "done" ? "is-done" : ""} {...taskDragProps(t)}>
              <button type="button" className="rm-task" title="Abrir · arrástrala a otro hito" onClick={() => navigate({ kind: "task", id: t.id })}>
                <Glyph task={t} run={runFor(t)} asks={asked(runFor(t))} plan />
                <span className="rm-task-title">{t.title}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <input
        className="lane-add"
        aria-label="Tarea nueva en este hito"
        placeholder="+ Tarea en este hito (Enter: al backlog)"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void addTask();
          }
        }}
      />
      <div className="rm-fields">
        <div className="rm-field-row">
          <Select variant="quiet" ariaLabel="Mover a otra columna" className="rm-horizon" value={m.horizon} onChange={(v) => void changeMilestone(m.id, { horizon: v as Horizon })} options={HORIZONS.map(([h, label]) => ({ value: h, label }))} />
          <DateField className="rm-date" value={m.targetDate ?? ""} label="Para cuándo" placeholder="para cuándo…" onChange={(d) => void changeMilestone(m.id, { targetDate: d })} />
          <Select variant="quiet" ariaLabel="Qué tan seguro estás" className="rm-conf" value={m.confidence ?? ""} onChange={(v) => void changeMilestone(m.id, { confidence: v as Confidence | "" })} options={[{ value: "", label: "confianza…" }, { value: "alta", label: "alta" }, { value: "media", label: "media" }, { value: "baja", label: "baja" }]} />
        </div>
        <EditableText multiline value={m.notes} placeholder={combo("Notas: qué significa terminarlo, enlaces… (Ctrl+Enter guarda)")} onSave={(v) => milestoneUpdate(m.id, { notes: v }).then(bumpRoadmap)} />
      </div>
      <div className="rm-actions">
        {confirm ? (
          <span className="rm-confirm">
            <span>{tasks.length ? (tasks.length === 1 ? "Su tarea se queda, sin hito." : `Sus ${tasks.length} tareas se quedan, sin hito.`) : "¿Seguro?"}</span>
            <Button size="sm" variant="danger" onClick={() => void remove()}>
              Sí, eliminar
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
              No
            </Button>
          </span>
        ) : (
          <button type="button" className="linkbtn rm-delete" onClick={() => setConfirm(true)}>
            Eliminar
          </button>
        )}
        {/* Lo mismo que arrastrarlo dentro de su columna, con un clic o el teclado. */}
        <span className="rm-order">
          <IconButton icon="arrowDown" className="is-up" label="Subirlo en su columna" aria-disabled={!onStep(-1)} onClick={() => onStep(-1)?.()} />
          <IconButton icon="arrowDown" label="Bajarlo en su columna" aria-disabled={!onStep(1)} onClick={() => onStep(1)?.()} />
        </span>
        <Button size="sm" variant="secondary" icon="check" onClick={() => void changeMilestone(m.id, { done: true })}>
          Cerrar hito
        </Button>
      </div>
    </div>
  );
}
