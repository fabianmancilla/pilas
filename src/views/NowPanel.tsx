/**
 * «Ahora» (F5.2): lo que corre, lo que es para hoy y lo reciente, en el panel de orilla de la derecha de
 * Inicio. Lo que corre se ve vivo y tranquilo: el círculo gira, el reloj avanza cada segundo y la barra
 * crece con su plan; si se detiene a pedirte algo, se pone ámbar y en pausa. Las filas que cambian de
 * sección se deslizan a su nuevo lugar.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { navigate } from "../nav";
import { listTasks, localDate, planOf, TASK_STATUS_LABEL, type Project, type Task } from "../work/api";
import { ACTIVE_STATES } from "../pi/runViews";
import { openRunOfTask, updateTaskNoted, useWork, type RunEntry } from "../work/store";
import { fmtAgo, fmtDue, runLine, toastError, useTick } from "../components/ui";
import { combo } from "../ui/keys";
import { Button, Counter, Icon, notify, PopMenu, useFlip, type IconName, type MenuOption } from "../ui";

type St = "working" | "waiting" | "queued" | "done" | "review" | "todo" | "next" | "doing" | "fail";
const ICON: Partial<Record<St, IconName>> = { waiting: "alert", queued: "clock", done: "check", review: "eye", todo: "circle", next: "half", doing: "play", fail: "fail" };

/** 1:05 · 12:40 · 1:02:07 */
function clock(since: number | null | undefined): string {
  if (!since) return "";
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function StIcon({ st }: { st: St }) {
  return (
    <span className={`now-st ${st}`}>{st === "working" ? <span className="spin" role="img" aria-label="Trabajando" /> : <Icon name={ICON[st] ?? "circle"} small />}</span>
  );
}

function RunRow({ e, project, asks }: { e: RunEntry; project?: Project; asks?: "permission" | "question" }) {
  const state = e.run.state;
  const st: St = state === "needs_you" ? "waiting" : state === "working" || state === "starting" ? "working" : "queued";
  const plan = planOf(e.run);
  const pct = plan ? Math.max(4, Math.round(((plan.done + (st === "working" ? 0.5 : 0)) / plan.steps.length) * 100)) : null;
  const where = project?.name ?? "General";
  const sub = st === "waiting" ? `${asks === "question" ? "Te hizo una pregunta" : "Esperando tu permiso"} · ${where}` : `${where} · ${runLine(e.run)}`;
  return (
    <button type="button" className="now-row" data-flip={e.task.id} data-st={st} title={e.task.title} onClick={() => navigate({ kind: "task", id: e.task.id })}>
      <StIcon st={st} />
      <span className="now-t">{e.task.title}</span>
      <span className="now-tm">{st === "queued" ? "" : clock(e.run.startedAt ?? e.run.createdAt)}</span>
      <span className="now-s">{sub}</span>
      {pct != null && st !== "queued" && (
        <span className={`now-bar${st === "waiting" ? " paused" : ""}`}>
          <i style={{ width: `${Math.min(100, pct)}%` }} />
        </span>
      )}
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

export function NowPanel({ open }: { open: boolean }) {
  const runs = useWork((s) => s.runs);
  const inbox = useWork((s) => s.inbox);
  const projects = useWork((s) => s.projects);
  const version = useWork((s) => s.tasksVersion);
  const [today, setToday] = useState<Task[] | null>(null);
  const [recent, setRecent] = useState<Task[] | null>(null);
  const [all, setAll] = useState(false);
  const day = localDate();

  useEffect(() => {
    void listTasks({ today: day }).then(setToday).catch(toastError);
    void listTasks({ recent: true, limit: 30 }).then(setRecent).catch(toastError);
  }, [version, day]);

  const projectOf = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p])), [projects]);
  // Lo que corre primero (por cuándo empezó) y luego lo que espera su turno.
  const working = useMemo(() => {
    const rank = (s: string) => (s === "queued" || s === "waiting" ? 1 : 0);
    return Object.values(runs)
      .filter((e) => ACTIVE_STATES.has(e.run.state))
      .sort((a, b) => rank(a.run.state) - rank(b.run.state) || (a.run.startedAt ?? a.run.createdAt) - (b.run.startedAt ?? b.run.createdAt));
  }, [runs]);
  const asks = useMemo(() => {
    const m: Record<string, "permission" | "question"> = {};
    for (const i of inbox) if (i.runId && (i.kind === "permission" || i.kind === "question")) m[i.runId] ??= i.kind;
    return m;
  }, [inbox]);
  const busy = new Set(working.map((e) => e.task.id));
  const todayList = (today ?? []).filter((t) => !busy.has(t.id));
  const shownToday = new Set(todayList.map((t) => t.id));
  // Lo que acaba de terminar pasa a Recientes en el mismo momento (sin esperar a la lista de Rust), así
  // su fila se desliza de «Trabajando» a «Recientes».
  const recentList = useMemo(() => {
    const finished = Object.values(runs)
      .filter((e) => !ACTIVE_STATES.has(e.run.state))
      .map((e) => ({ ...e.task, updatedAt: Math.max(e.task.updatedAt, e.run.endedAt ?? 0) }));
    const seen = new Set<string>();
    return [...finished, ...(recent ?? [])]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((t) => !seen.has(t.id) && seen.add(t.id) && !busy.has(t.id) && !shownToday.has(t.id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runs, recent, today]);
  const shownRecent = recentList.slice(0, all ? 30 : 5);

  // El reloj de lo que corre avanza cada segundo (solo mientras algo corre).
  useTick(1000, working.length > 0);
  const list = useRef<HTMLDivElement>(null);
  useFlip(list, [working.map((e) => `${e.task.id}:${e.run.state}`).join(), todayList.map((t) => t.id).join(), shownRecent.map((t) => t.id).join()]);

  return (
    <aside className="panel now-panel" id="now-panel" aria-label="Ahora" inert={!open}>
      <div className="col-head">
        <h1>Ahora</h1>
      </div>
      <div className="scroll" ref={list}>
        <div className="now-sec">
          <div className="now-head">
            <h4>Trabajando</h4>
            <Counter tone="run" value={working.length} />
          </div>
          {working.length === 0 && <div className="now-hint">{combo("Nada trabajando. Ctrl+K para empezar algo.")}</div>}
          {working.map((e) => (
            <RunRow key={e.task.id} e={e} project={projectOf[e.task.projectId]} asks={asks[e.run.id]} />
          ))}
        </div>
        <div className="now-sec">
          <div className="now-head">
            <h4>Para hoy</h4>
            <Counter tone="calm" value={todayList.length} />
          </div>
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
        </div>
        <div className="now-sec">
          <div className="now-head">
            <h4>Recientes</h4>
            <Counter tone="calm" value={recentList.length} />
          </div>
          {recent && recentList.length === 0 && <div className="now-hint">Todavía no hay tareas.</div>}
          {shownRecent.map((t) => (
            <TaskRow key={t.id} t={t} project={projectOf[t.projectId]} time={fmtAgo(t.updatedAt)} failed={openRunOfTask(runs, t.id)?.state === "failed"} background={backgroundOf(runs, t.id)} />
          ))}
          {recentList.length > 5 && (
            <button type="button" className="see-all" onClick={() => setAll((v) => !v)}>
              {all ? "Ver menos" : `Ver todas (${recentList.length}) ›`}
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
