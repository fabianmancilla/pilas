/**
 * «Actividad» (fase 3, docs/DESIGN.md › Presencia): lo que Pilas hace ahora, desde cualquier vista. En la
 * orilla derecha; en una tarea convive con Contexto y Vista previa como pestañas del mismo panel.
 *
 * 1. «Te necesitan»: permisos, preguntas y fallas pendientes, con salto al punto justo (`focus: "need"`).
 * 2. «Corriendo»: agrupado por proyecto; cada fila con su paso actual y reloj; si calla, «sin novedad».
 * 3. «Entregó mientras no estabas»: lo que terminó desde que te fuiste, con salto a la entrega.
 * 4. «Para hoy» y «Recientes»: lo de Inicio que ya estaba.
 *
 * Lo que corre se ve vivo y tranquilo: el círculo gira, el reloj avanza cada segundo y la barra crece con
 * su plan; si se detiene a pedirte algo, se pone ámbar y en pausa. Las filas que cambian de sección se
 * deslizan a su nuevo lugar.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { navigate } from "../nav";
import { listTasks, localDate, planOf, TASK_STATUS_LABEL, type Project, type Task } from "../work/api";
import { ACTIVE_STATES } from "../pi/runViews";
import { openRunOfTask, updateTaskNoted, useWork, type RunEntry } from "../work/store";
import { clock, silenceOf, type Silence } from "../work/presence";
import { useAway } from "../work/away";
import { fmtAgo, fmtDue, runLine, toastError, useTick } from "../components/ui";
import { combo } from "../ui/keys";
import { Button, Counter, Icon, notify, PopMenu, useFlip, type IconName, type MenuOption } from "../ui";

type St = "working" | "waiting" | "queued" | "done" | "review" | "todo" | "next" | "doing" | "fail" | "need";
type Need = { taskId: string; title: string; kind: "permission" | "question" | "failure"; projectId: string | null; since?: number };
const ICON: Partial<Record<St, IconName>> = { waiting: "alert", queued: "clock", done: "check", review: "eye", todo: "circle", next: "half", doing: "play", fail: "fail", need: "alert" };

function StIcon({ st }: { st: St }) {
  return (
    <span className={`now-st ${st}`}>{st === "working" ? <span className="spin" role="img" aria-label="Trabajando" /> : <Icon name={ICON[st] ?? "circle"} small />}</span>
  );
}

/** Una fila que corre: su paso actual, su reloj (ámbar si calla) y su barra del plan. */
function RunRow({ e, project, silent, onClick }: { e: RunEntry; project?: Project; silent: Silence | null; onClick?: () => void }) {
  const state = e.run.state;
  const st: St = state === "needs_you" ? "need" : state === "working" || state === "starting" ? "working" : "queued";
  const plan = planOf(e.run);
  const pct = plan ? Math.max(4, Math.round(((plan.done + (st === "working" ? 0.5 : 0)) / plan.steps.length) * 100)) : null;
  const sub = st === "queued" ? "Espera turno" : runLine(e.run);
  return (
    <button type="button" className={`now-row${silent ? " is-quiet" : ""}`} data-flip={e.task.id} data-st={st} title={e.task.title} onClick={onClick ?? (() => navigate({ kind: "task", id: e.task.id }))}>
      <StIcon st={st} />
      <span className="now-t">{e.task.title}</span>
      <span className="now-tm">{st === "queued" ? "" : clock(Date.now() - (e.run.startedAt ?? e.run.createdAt))}</span>
      <span className="now-s" title={silent ? "Su proceso no manda nada desde hace ese rato." : undefined}>
        {project && st !== "queued" ? `${project.name} · ` : ""}
        {silent ? <b className="quiet">{clock(silent.ms)} sin novedad</b> : sub}
      </span>
      {pct != null && st !== "queued" && (
        <span className={`now-bar${st !== "working" ? " paused" : ""}`}>
          <i style={{ width: `${Math.min(100, pct)}%` }} />
        </span>
      )}
    </button>
  );
}

/** Lo que te espera: permiso, pregunta o falla. Te lleva al punto justo. */
function NeedRow({ title, kind, project, since, taskId }: { title: string; kind: "permission" | "question" | "failure"; project?: Project; since?: number; taskId: string }) {
  const st: St = kind === "failure" ? "fail" : "need";
  const what = kind === "permission" ? "Pide permiso" : kind === "question" ? "Te preguntó" : "Falló";
  return (
    <button type="button" className="now-row" data-flip={`need:${taskId}`} data-st={st} title={title} onClick={() => navigate({ kind: "task", id: taskId, focus: kind === "failure" ? "delivery" : "need" })}>
      <StIcon st={st} />
      <span className="now-t">{title}</span>
      <span className="now-tm">{since ? clock(Date.now() - since) : ""}</span>
      <span className="now-s">
        <b>{what}</b>
        {project ? ` · ${project.name}` : ""}
      </span>
    </button>
  );
}

/** Lo que entregó mientras no estabas: te lleva a la entrega, no al inicio de la conversación. */
function DeliverRow({ taskId, title, project }: { taskId: string; title: string; project?: Project }) {
  return (
    <button type="button" className="now-row" data-flip={`delivered:${taskId}`} data-st="done" title={title} onClick={() => navigate({ kind: "task", id: taskId, focus: "delivery" })}>
      <StIcon st="done" />
      <span className="now-t">{title}</span>
      <span className="now-tm">nuevo</span>
      <span className="now-s">Entregó{project ? ` · ${project.name}` : ""}</span>
    </button>
  );
}

/** Terminada pero con algo de fondo vivo: lo que dice su ejecución («1 proceso en segundo plano»). */
function backgroundOf(runs: Record<string, RunEntry>, taskId: string): string | null {
  const run = openRunOfTask(runs, taskId);
  return run && !ACTIVE_STATES.has(run.state) ? (run.activity ?? null) : null;
}

function TaskRow({ t, project, failed, time, background }: { t: Task; project?: Project; failed?: boolean; time: string; background?: string | null }) {
  const st: St = failed ? "fail" : t.status === "done" ? "done" : t.status === "review" ? "review" : t.status === "next" ? "next" : t.status === "doing" ? "doing" : "todo";
  return (
    <button type="button" className="now-row" data-flip={t.id} data-st={st} title={t.title} onClick={() => navigate({ kind: "task", id: t.id })}>
      <StIcon st={st} />
      <span className="now-t">{t.title}</span>
      <span className="now-tm">{time}</span>
      <span className="now-s">
        {project?.name ?? "General"} · {failed ? "falló" : TASK_STATUS_LABEL[t.status].toLowerCase()}
        {background ? ` · ${background}` : ""}
      </span>
    </button>
  );
}

/** «Elegir de Siguiente»: lo que está en Siguiente en todos los proyectos; elegir uno lo deja para hoy. */
function PickToday({ projectOf }: { projectOf: Record<string, Project> }) {
  const [options, setOptions] = useState<MenuOption[] | null>(null);
  const open = async () => {
    try {
      const next = await listTasks({ statuses: ["next"], limit: 8 });
      setOptions(
        next.map((t) => ({
          key: t.id,
          label: t.title,
          hint: projectOf[t.projectId]?.name ?? "General",
          onSelect: () =>
            void updateTaskNoted(t.id, { today: true })
              .then(() => notify(`«${t.title}» quedó para hoy.`))
              .catch(toastError),
        })),
      );
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <span className="pick-today">
      <Button size="sm" aria-haspopup="menu" aria-expanded={!!options} onClick={() => (options ? setOptions(null) : void open())}>
        Elegir de Siguiente
      </Button>
      {options && <PopMenu below options={options} empty="No hay tareas en Siguiente." onClose={() => setOptions(null)} />}
    </span>
  );
}

function Section({ title, count, tone, children }: { title: string; count: number; tone?: "run" | "calm" | "warn"; children: ReactNode }) {
  return (
    <div className="now-sec">
      <div className="now-head">
        <h4>{title}</h4>
        {count > 0 && <Counter tone={tone ?? "calm"} value={count} />}
      </div>
      {children}
    </div>
  );
}

/** El contenido del panel; vale en la orilla de cualquier vista, como pestaña de la tarea y, plano y sin su
 *  sección de «Te necesitan», bajo las tarjetas de Inicio (ahí lo que te necesita lleva sus acciones). */
export function ActivityBody({ skipNeeds = false, flat = false }: { skipNeeds?: boolean; flat?: boolean } = {}) {
  const runs = useWork((s) => s.runs);
  const touch = useWork((s) => s.touch);
  const projects = useWork((s) => s.projects);
  const version = useWork((s) => s.tasksVersion);
  const away = useAway();
  const [today, setToday] = useState<Task[] | null>(null);
  const [recent, setRecent] = useState<Task[] | null>(null);
  const [all, setAll] = useState(false);
  const day = localDate();

  useEffect(() => {
    void listTasks({ today: day }).then(setToday).catch(toastError);
    void listTasks({ recent: true, limit: 30 }).then(setRecent).catch(toastError);
  }, [version, day]);

  const projectOf = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p])), [projects]);
  const active = useMemo(() => {
    const rank = (s: string) => (s === "queued" || s === "waiting" ? 1 : 0);
    return Object.values(runs)
      .filter((e) => ACTIVE_STATES.has(e.run.state))
      .sort((a, b) => rank(a.run.state) - rank(b.run.state) || (a.run.startedAt ?? a.run.createdAt) - (b.run.startedAt ?? b.run.createdAt));
  }, [runs]);

  const needs = useNeeds(active);
  const needing = new Set(needs.map((n) => n.taskId));
  // Corriendo: lo que trabaja o espera turno, por proyecto.
  const running = active.filter((e) => e.run.state !== "needs_you" && !needing.has(e.task.id));
  const grouped = useMemo(() => {
    const g = new Map<string, RunEntry[]>();
    for (const e of running) {
      const k = e.task.projectId;
      g.set(k, [...(g.get(k) ?? []), e]);
    }
    return [...g.entries()];
  }, [running]);

  const taskProject = (taskId: string) => Object.values(runs).find((e) => e.task.id === taskId)?.task.projectId ?? recent?.find((r) => r.id === taskId)?.projectId ?? today?.find((r) => r.id === taskId)?.projectId ?? "";
  // Entregó mientras no estabas: lo que terminó desde que te fuiste (el resumen de presence.rs).
  const delivered = useMemo(() => (away ? away.tasks.filter((t) => !t.failed && !needing.has(t.taskId)) : []), [away, needing]);

  const busy = new Set(active.map((e) => e.task.id));
  const deliveredIds = new Set(delivered.map((t) => t.taskId));
  const todayList = (today ?? []).filter((t) => !busy.has(t.id));
  const shownToday = new Set(todayList.map((t) => t.id));
  // Lo que acaba de terminar pasa a Recientes en el mismo momento (sin esperar a la lista de Rust), así
  // su fila se desliza de «Corriendo» a «Recientes».
  const recentList = useMemo(() => {
    const finished = Object.values(runs)
      .filter((e) => !ACTIVE_STATES.has(e.run.state))
      .map((e) => ({ ...e.task, updatedAt: Math.max(e.task.updatedAt, e.run.endedAt ?? 0) }));
    const seen = new Set<string>();
    return [...finished, ...(recent ?? [])]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((t) => !seen.has(t.id) && seen.add(t.id) && !busy.has(t.id) && !shownToday.has(t.id) && !deliveredIds.has(t.id) && !needing.has(t.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runs, recent, today, delivered, needing]);
  const shownRecent = recentList.slice(0, all ? 30 : 5);

  // El reloj de lo que corre avanza cada segundo (solo mientras algo corre o espera).
  useTick(1000, active.length > 0 || needs.length > 0);
  const list = useRef<HTMLDivElement>(null);
  useFlip(list, [needs.map((n) => n.taskId).join(), running.map((e) => `${e.task.id}:${e.run.state}`).join(), todayList.map((t) => t.id).join(), shownRecent.map((t) => t.id).join()]);

  const nothing = !active.length && !needs.length && !delivered.length;
  return (
    <div className={`${flat ? "activity activity--wide" : "scroll activity"}`} ref={list}>
      {!skipNeeds && needs.length > 0 && (
        <Section title="Te necesitan" count={needs.length} tone="warn">
          {needs.map((n) => (
            <NeedRow key={n.taskId} title={n.title} kind={n.kind} project={n.projectId ? projectOf[n.projectId] : undefined} since={n.since} taskId={n.taskId} />
          ))}
        </Section>
      )}
      <Section title="Corriendo" count={running.length} tone="run">
        {running.length === 0 && <div className="now-hint">{combo("Nada trabajando. Ctrl+K para empezar algo.")}</div>}
        {grouped.map(([pid, list]) => (
          <div className="now-group" key={pid}>
            {grouped.length > 1 && <div className="now-proj">{projectOf[pid]?.name ?? "General"}</div>}
            {list.map((e) => (
              <RunRow key={e.task.id} e={e} project={grouped.length > 1 ? undefined : projectOf[pid]} silent={silenceOf(e.run, touch)} />
            ))}
          </div>
        ))}
      </Section>
      {delivered.length > 0 && (
        <Section title="Entregó mientras no estabas" count={delivered.length}>
          {delivered.map((t) => (
            <DeliverRow key={t.taskId} taskId={t.taskId} title={t.title} project={projectOf[taskProject(t.taskId)]} />
          ))}
        </Section>
      )}
      <Section title="Para hoy" count={todayList.length}>
        {today && todayList.length === 0 && (
          <div className="now-hint">
            Nada para hoy.
            <PickToday projectOf={projectOf} />
          </div>
        )}
        {todayList.map((t) => {
          const due = t.dueDate ? fmtDue(t.dueDate, day) : null;
          return <TaskRow key={t.id} t={t} project={projectOf[t.projectId]} time={due ? (due.isToday ? "hoy" : due.text) : ""} failed={openRunOfTask(runs, t.id)?.state === "failed"} background={backgroundOf(runs, t.id)} />;
        })}
      </Section>
      <Section title="Recientes" count={recentList.length}>
        {recent && recentList.length === 0 && nothing && <div className="now-hint">Todo en orden. Todavía no hay tareas.</div>}
        {recent && recentList.length === 0 && !nothing && <div className="now-hint">Nada más por aquí.</div>}
        {shownRecent.map((t) => (
          <TaskRow key={t.id} t={t} project={projectOf[t.projectId]} time={fmtAgo(t.updatedAt)} failed={openRunOfTask(runs, t.id)?.state === "failed"} background={backgroundOf(runs, t.id)} />
        ))}
        {recentList.length > 5 && (
          <button type="button" className="see-all" onClick={() => setAll((v) => !v)}>
            {all ? "Ver menos" : `Ver todas (${recentList.length}) ›`}
          </button>
        )}
      </Section>
    </div>
  );
}

/** Lo que te necesita, sin repetir tarea: lo que espera tu respuesta y lo que falló. */
export function useNeeds(active?: RunEntry[]): Need[] {
  const runs = useWork((s) => s.runs);
  const inbox = useWork((s) => s.inbox);
  const live = active ?? Object.values(runs).filter((e) => ACTIVE_STATES.has(e.run.state));
  return useMemo(() => {
    const out: Need[] = [];
    const seen = new Set<string>();
    for (const i of inbox) {
      if (i.resolvedAt || !i.taskId || seen.has(i.taskId)) continue;
      if (i.kind === "permission" || i.kind === "question" || i.kind === "failure") {
        out.push({ taskId: i.taskId, title: i.title, kind: i.kind, projectId: i.projectId, since: i.createdAt });
        seen.add(i.taskId);
      }
    }
    for (const e of live) {
      if (e.run.state !== "needs_you" || seen.has(e.task.id)) continue;
      out.push({ taskId: e.task.id, title: e.task.title, kind: "question", projectId: e.task.projectId, since: e.run.endedAt ?? undefined });
      seen.add(e.task.id);
    }
    for (const e of Object.values(runs)) {
      if (e.run.state === "failed" && !seen.has(e.task.id)) {
        out.push({ taskId: e.task.id, title: e.task.title, kind: "failure", projectId: e.task.projectId, since: e.run.endedAt ?? undefined });
        seen.add(e.task.id);
      }
    }
    return out;
  }, [inbox, live, runs]);
}

/** La orilla derecha cuando no hay una tarea abierta: «Actividad» a secas. */
export function ActivityPanel({ open }: { open: boolean }) {
  const needs = useNeeds();
  return (
    <aside className="panel now-panel" id="now-panel" aria-label="Actividad" inert={!open}>
      <div className="col-head">
        <h1>Actividad</h1>
        {needs.length > 0 && <Counter tone="warn" value={needs.length} />}
      </div>
      <ActivityBody />
    </aside>
  );
}
