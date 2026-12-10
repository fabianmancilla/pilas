/**
 * Tarea (F1.8): el chat de su ejecución + encabezado (estado, "hecho cuando", fecha, notas,
 * proyecto, intento, modelo y permisos) + panel Trabajos + Aceptar / Pedir cambios / Otro intento /
 * Descartar. Sin ejecución: ▶ Ejecutar (su contexto va en el primer mensaje). Hecha o importada:
 * escribir continúa su conversación. Pestañas Conversación · Resultados (F2.7, `Results.tsx`).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { navigate } from "../nav";
import { RoutineRunBanner } from "./Routines";
import {
  getTask,
  localDate,
  permissionsGlobal,
  revertSummary,
  runAccept,
  runDialogReply,
  runDiscard,
  runPrompt,
  runSetOptions,
  runStop,
  runsOfTask,
  taskRun,
  GENERAL,
  RUN_STATE_LABEL,
  TASK_STATUS_LABEL,
  type PromptMode,
  fmtUsd,
  ownCost,
  ownTokens,
  type Run,
  type Task,
} from "../work/api";
import { rpc, setCurrentRun } from "../pi/bridge";
import { ACTIVE_STATES, adoptStarted, dispatchTo, useRunView } from "../pi/runViews";
import type { Item } from "../pi/store";
import { cacheTask, moveTaskNoted, noteRun, updateTaskNoted, useWork } from "../work/store";
import { MilestoneSelect } from "./Roadmap";
import { TaskProposals } from "./Proposal";
import { ModelSelect } from "../work/models";
import { ChatWindow, DialogCard, fmtTokens, PermissionsControl, RecallBlock, SubagentCard, ToolCard, type PermMode } from "../components/chat";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { EditableText, Glyph, PlanBlock, toast, toastError } from "../components/ui";
import { AttemptDialog, ChangesSummary, DiscardDialog, Results, appliedCount, shortPath, useRunChanges } from "./Results";
import { reducedMotion, replay } from "../ui";

/** Lo escrito en cada tarea sobrevive al cambiar de pantalla. */
const drafts = new Map<string, string>();
function useDraft(taskId: string): [string, (v: string) => void] {
  const [text, setText] = useState(() => drafts.get(taskId) ?? "");
  useEffect(() => setText(drafts.get(taskId) ?? ""), [taskId]);
  return [
    text,
    (v: string) => {
      drafts.set(taskId, v);
      setText(v);
    },
  ];
}

/** Trabajos del panel: los más recientes (los demás siguen en la conversación). */
const JOBS_SHOWN = 40;

/** Tokens y costo de este intento (sin lo que ya llevaba la conversación que continúa) y, con varios intentos, de toda la tarea. */
function RunUsage({ run, runs }: { run: Run; runs: Run[] }) {
  const t = ownTokens(run);
  const cost = ownCost(run);
  const task = runs.reduce((a, r) => a + ownCost(r), 0);
  const many = runs.length > 1;
  const why = ["Tokens de entrada / salida y costo de este intento."];
  if (run.extraCost > 0) why.push(`Modelo ${fmtUsd(cost - run.extraCost)} + Claude Code y subagentes ${fmtUsd(run.extraCost)}.`);
  if (run.costBase > 0) why.push(`No incluye ${fmtUsd(run.costBase)} de la conversación que continúa.`);
  if (many) why.push(`Toda la tarea (${runs.length} intentos): ${fmtUsd(task)}.`);
  return (
    <span className="usage" title={why.join("\n")}>
      ↑{fmtTokens(t.in)} ↓{fmtTokens(t.out)} · {fmtUsd(cost)}
      {many && <span className="muted"> · tarea {fmtUsd(task)}</span>}
    </span>
  );
}

export function TaskView({ id, focus }: { id: string; focus?: "proposals" }) {
  const cached = useWork((s) => s.tasks[id]);
  // Desde Inicio («Revisar propuestas»): directo en sus propuestas, resaltadas un momento.
  useEffect(() => {
    if (focus !== "proposals") return;
    let tries = 0;
    const t = window.setInterval(() => {
      const el = document.querySelector<HTMLElement>(".task .proposal");
      if (!el && ++tries < 25) return;
      clearInterval(t);
      if (!el) return;
      el.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
      replay(el, "is-flash");
    }, 120);
    return () => clearInterval(t);
  }, [focus, id]);
  const projects = useWork((s) => s.projects);
  const openRuns = useWork((s) => s.runs);
  const [task, setTask] = useState<Task | null>(cached ?? null);
  const [missing, setMissing] = useState(false);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [draft, setDraft] = useDraft(id);
  const [draftModel, setDraftModel] = useState("");
  const [draftPerm, setDraftPerm] = useState<PermMode | null>(null);
  const [globalPerm, setGlobalPerm] = useState<PermMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const [showLog, setShowLog] = useState(false);
  /** Conversación o Resultados (F2.7). */
  const [tab, setTab] = useState<"chat" | "results">("chat");
  const [attemptOpen, setAttemptOpen] = useState(false);
  /** Descartar con cambios en la carpeta: cuántos archivos (abre el diálogo). */
  const [discardApplied, setDiscardApplied] = useState<number | null>(null);
  /** Ejecución para la que ya se eligió la pestaña al abrir (en revisión con cambios → Resultados). */
  const autoTab = useRef<string | null>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  const reloadRuns = useCallback(async () => {
    try {
      setRuns(await runsOfTask(id));
    } catch (e) {
      toastError(e);
    }
  }, [id]);

  useEffect(() => {
    setTask(cached ?? null);
    setMissing(false);
    setRuns(null);
    setPicked(null);
    setTab("chat");
    setAttemptOpen(false);
    setDiscardApplied(null);
    autoTab.current = null;
    setDraftModel("");
    setDraftPerm(null);
    void getTask(id)
      .then((t) => {
        if (!t) return setMissing(true);
        setTask(t);
        cacheTask(t);
      })
      .catch(toastError);
    void reloadRuns();
    void permissionsGlobal()
      .then((m) => setGlobalPerm(m))
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  useEffect(() => {
    if (cached) setTask(cached);
  }, [cached]);

  // Cambios de las ejecuciones abiertas (estado, actividad, costo) sin volver a consultar.
  useEffect(() => {
    if (!runs) return;
    let changed = false;
    let vanished = false;
    const next = runs.map((r) => {
      const e = openRuns[r.id];
      if (e && e.run !== r) {
        changed = true;
        return e.run;
      }
      if (!e && r.state !== "closed") vanished = true; // se cerró (aceptada, descartada, movida)
      return r;
    });
    for (const e of Object.values(openRuns)) {
      if (e.task.id === id && !next.some((r) => r.id === e.run.id)) {
        next.push(e.run);
        changed = true;
      }
    }
    if (vanished) void reloadRuns();
    else if (changed) setRuns(next.sort((a, b) => a.attempt - b.attempt));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRuns]);

  const last = runs && runs.length ? runs[runs.length - 1] : null;
  const shown = (picked && runs?.find((r) => r.id === picked)) || last;
  const isLast = !shown || shown.id === last?.id; // sin intentos también se escribe (▶ Ejecutar)
  const view = useRunView(shown ?? null);
  const project = projects.find((p) => p.id === task?.projectId);
  const files = useRunChanges(shown?.id ?? null);

  // Resultados empieza arriba (el encabezado del intento) al cambiar de pestaña o de intento.
  useEffect(() => {
    resultsRef.current?.scrollTo(0, 0);
  }, [tab, shown?.id]);

  // Al abrir una tarea en revisión que cambió archivos, se ve primero lo que hizo (Resultados).
  useEffect(() => {
    if (!shown || files === null || autoTab.current === shown.id) return;
    autoTab.current = shown.id;
    if (shown.state === "review" && files.length > 0) setTab("results");
  }, [shown, files]);

  // Los paneles (memoria, skills, …) y `rpc()` hablan con la ejecución abierta.
  useEffect(() => {
    setCurrentRun(isLast && last ? last.id : null);
    return () => setCurrentRun(null);
  }, [isLast, last?.id]);

  const jobs = useMemo(
    () => (view?.items ?? []).filter((it): it is Extract<Item, { kind: "tool" }> => it.kind === "tool").reverse(),
    [view?.items],
  );

  if (missing) return <div className="view-empty">Esta tarea no existe.</div>;
  if (!task || runs === null) return <div className="view-empty">Cargando…</div>;

  const active = !!last && ACTIVE_STATES.has(last.state);
  const starting = last?.state === "queued" || last?.state === "starting";
  /** En cola: por qué espera (admission.rs), p. ej. «en cola: otra tarea trabaja en este repositorio». */
  const queuedWhy = last?.state === "queued" ? (last.activity ?? "en cola") : null;
  const working = active && !starting;
  const canContinue = !!last && last.state === "closed" && runs.some((r) => r.sessionFile);
  const permMode: PermMode =
    (last && !["closed"].includes(last.state) ? ((view?.permissions?.mode as PermMode | undefined) ?? (last.permissionMode as PermMode | null)) : null) ??
    draftPerm ??
    (project?.permissionMode as PermMode | null) ??
    globalPerm ??
    "seguro";
  const openRunForOptions = last && last.state !== "closed" ? last : null;
  // Al continuar sin elegir otro, sigue el modelo de la conversación (task_run hace lo mismo).
  const modelValue = openRunForOptions ? (openRunForOptions.model ?? "") : draftModel || (canContinue ? (last?.model ?? "") : "");

  async function act(fn: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }

  const options = () => ({
    model: openRunForOptions ? undefined : draftModel || undefined,
    permissionMode: openRunForOptions ? undefined : (draftPerm ?? undefined),
  });

  async function started(r: { run: Run; task: Task }, previousSession?: string | null) {
    adoptStarted(r.run, previousSession);
    noteRun(r.run, r.task);
    setPicked(null);
    setDraft("");
    await reloadRuns();
  }

  const execute = () => act(async () => started(await taskRun({ taskId: id, message: draft.trim() || undefined, ...options() })));

  function send(mode: PromptMode) {
    const text = draft.trim();
    if (!text) return;
    return act(async () => {
      if (!last) {
        await started(await taskRun({ taskId: id, message: text, ...options() }));
      } else if (last.state === "closed") {
        const prevSession = [...runs!].reverse().find((r) => r.sessionFile)?.sessionFile;
        await started(await taskRun({ taskId: id, message: text, continueLast: true, model: draftModel || undefined, permissionMode: draftPerm ?? undefined }), prevSession);
      } else {
        await runPrompt(last.id, text, working && mode === "prompt" ? "steer" : mode);
        setDraft("");
      }
    });
  }

  const stop = () =>
    act(async () => {
      if (!last) return;
      await rpc({ type: "clear_queue" }).catch(() => undefined);
      await runStop(last.id);
    });
  const accept = () =>
    act(async () => {
      const r = await runAccept(last!.id);
      noteRun(r.run, r.task);
      await reloadRuns();
      toast("Tarea hecha.");
    });
  async function doDiscard(undo: boolean) {
    const r = await runDiscard(last!.id, undo);
    noteRun(r.run, r.task);
    setDiscardApplied(null);
    await reloadRuns();
    const undone = r.reverted ? ` ${revertSummary(r.reverted)}` : "";
    toast(`Descartada: la tarea volvió a Siguiente.${undone}`, r.reverted?.skipped.length ? "error" : "info");
  }
  // Si los intentos dejaron cambios en la carpeta, se pregunta qué hacer con ellos.
  const discard = () =>
    act(async () => {
      const n = await appliedCount(runs ?? []);
      if (n > 0) setDiscardApplied(n);
      else await doDiscard(false);
    });
  const newAttempt = () => setAttemptOpen(true);
  async function attemptStarted(run: Run) {
    adoptStarted(run);
    const t = await getTask(id);
    if (t) noteRun(run, t);
    setDraft("");
    setPicked(null);
    setAttemptOpen(false);
    setTab("chat");
    autoTab.current = run.id;
    await reloadRuns();
  }

  async function pickModel(v: string) {
    if (!openRunForOptions) return setDraftModel(v);
    if (v) await runSetOptions(openRunForOptions.id, { model: v }).catch(toastError);
  }
  async function pickPerm(m: PermMode) {
    if (!openRunForOptions) return setDraftPerm(m);
    await runSetOptions(openRunForOptions.id, { permissionMode: m })
      .catch(toastError);
  }

  const replyDialog = (dialogId: string, reply: Record<string, unknown> | null) => {
    if (!shown) return;
    if (reply) void runDialogReply(shown.id, dialogId, reply).catch(toastError);
    dispatchTo(shown.id, { type: "dialogDone", id: dialogId });
  };

  // ── Acciones según el estado ──
  let actions: React.ReactNode = null;
  if (task.status === "archived") {
    actions = (
      <button onClick={() => void act(() => moveTaskNoted(id, "backlog"))} disabled={busy}>
        Desarchivar
      </button>
    );
  } else if (!last) {
    actions = (
      <button className="primary" onClick={() => void execute()} disabled={busy} title="Pilas recibe el título, «hecho cuando», las notas y el objetivo del proyecto, más lo que escribas abajo">
        ▶ Ejecutar
      </button>
    );
  } else if (last.state === "review") {
    actions = (
      <>
        <button className="primary" onClick={() => void accept()} disabled={busy} title="Marcar la tarea como hecha">
          ✓ Aceptar
        </button>
        <button onClick={() => newAttempt()} disabled={busy} title="Conversación nueva con el contexto de la tarea: otro modelo o Claude Code, desde cero o encima de lo que hay">
          ↻ Otro intento
        </button>
        <button className="ghost" onClick={() => void discard()} disabled={busy} title="Cerrar este intento; la tarea vuelve a Siguiente">
          Descartar
        </button>
      </>
    );
  } else if (last.state === "failed" || last.state === "stopped") {
    actions = (
      <>
        <button onClick={() => newAttempt()} disabled={busy} title="Conversación nueva con el contexto de la tarea: otro modelo o Claude Code, desde cero o encima de lo que hay">
          ↻ Otro intento
        </button>
        <button className="ghost" onClick={() => void discard()} disabled={busy} title="Cerrar este intento; la tarea vuelve a Siguiente">
          Descartar
        </button>
      </>
    );
  } else if (last.state === "closed" && task.status === "done") {
    actions = (
      <button className="ghost" onClick={() => void act(() => moveTaskNoted(id, "next"))} disabled={busy} title="Volver a Siguiente sin ejecutar">
        Reabrir
      </button>
    );
  } else if (last.state === "closed") {
    // Descartada o regresada al plan: empezar de cero (o escribir abajo para continuar la conversación).
    actions = (
      <button className="primary" onClick={() => void execute()} disabled={busy} title="Conversación nueva con el contexto de la tarea; para seguir la anterior, escribe abajo">
        ▶ Ejecutar de nuevo
      </button>
    );
  }

  const composerDisabled = busy || starting || !isLast || task.status === "archived";
  const placeholder = !isLast
    ? "Estás viendo un intento anterior."
    : !last
      ? "Instrucciones para empezar (opcional). Enter ejecuta."
      : working
        ? "Corrige el rumbo (Enter) o encola para después (⏭)…"
        : queuedWhy
          ? "En cola: empieza sola en cuanto haya lugar."
          : starting
            ? "Arrancando…"
          : last.state === "review"
            ? "Pide cambios o sigue la conversación…"
            : last.state === "closed"
              ? canContinue
                ? "Escribe para continuar esta conversación…"
                : "Escribe para empezar de nuevo…"
              : "Escribe para continuar…";
  const today = localDate();
  const subagents = view?.subagents?.agents ?? [];
  const activeSubagents = subagents.filter((a) => a.status === "running" || a.status === "queued").length;
  const activeJobs = jobs.filter((j) => j.status === "running").length + activeSubagents;

  return (
    <div className="task">
      <header className="task-head">
        <div className="crumbs">
          <button className="link" onClick={() => navigate({ kind: "project", id: task.projectId })}>
            ‹ {project?.name ?? "Proyecto"}
          </button>
        </div>
        <div className="task-title-row">
          <Glyph task={task} run={last && last.state !== "closed" ? last : null} />
          <h1>
            <EditableText value={task.title} placeholder="Título" onSave={(v) => { if (v) void updateTaskNoted(id, { title: v }).catch(toastError); }} />
          </h1>
          {last && last.state !== "closed" ? (
            <span className={`pill run-${last.state}`} title={last.error ?? `Tarea: ${TASK_STATUS_LABEL[task.status]}`}>
              {queuedWhy ?? RUN_STATE_LABEL[last.state]}
              {last.activity && working ? ` · ${last.activity}` : ""}
            </span>
          ) : (
            <span className={`pill st-${task.status}`}>{TASK_STATUS_LABEL[task.status]}</span>
          )}
          <div className="spacer" />
          <div className="row-actions">{actions}</div>
        </div>
        <div className="task-fields">
          <span className="field-label">Hecho cuando</span>
          <EditableText
            className="done-when"
            value={task.doneWhen}
            placeholder="¿Cómo sabremos que está hecha?"
            onSave={(v) => updateTaskNoted(id, { doneWhen: v }).catch(toastError)}
          />
          <input
            type="date"
            className="due"
            value={task.dueDate ?? ""}
            title="Fecha"
            onChange={(e) => void updateTaskNoted(id, { dueDate: e.target.value }).catch(toastError)}
          />
          <button
            className={`icon-btn sun ${task.today ? "on" : ""}`}
            title={task.today ? "Quitar de Hoy" : "Para hoy"}
            aria-pressed={task.today}
            onClick={() => void updateTaskNoted(id, { today: !task.today }).catch(toastError)}
          >
            ☀
          </button>
          <button className={`link ${task.notes ? "has" : ""}`} onClick={() => setShowNotes((v) => !v)}>
            {showNotes ? "Ocultar notas" : task.notes ? "Notas •" : "Notas"}
          </button>
          {task.dueDate && task.dueDate < today && task.status !== "done" && <span className="chip late">vencida</span>}
          <select
            className="project-move"
            value={task.projectId}
            title="Mover la tarea a otro proyecto"
            onChange={(e) => void updateTaskNoted(id, { projectId: e.target.value }).catch(toastError)}
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.id === GENERAL ? "General" : p.name}
              </option>
            ))}
          </select>
          <MilestoneSelect task={task} />
        </div>
        {showNotes && (
          <div className="notes">
            <EditableText multiline value={task.notes} placeholder="Notas, enlaces, contexto (Ctrl+Enter guarda)…" onSave={(v) => updateTaskNoted(id, { notes: v }).catch(toastError)} />
          </div>
        )}
        <div className="run-meta">
          {runs.length > 1 ? (
            <select className="attempt" value={shown?.id ?? ""} onChange={(e) => setPicked(e.target.value === last?.id ? null : e.target.value)} title="Intentos de esta tarea">
              {runs.map((r) => (
                <option key={r.id} value={r.id}>
                  Intento {r.attempt} de {runs.length}
                  {r.via === "claude_code" ? " · Claude Code" : r.model ? ` · ${r.model}` : ""}
                </option>
              ))}
            </select>
          ) : last ? (
            <span className="muted">Intento 1</span>
          ) : (
            <span className="muted">Sin ejecutar</span>
          )}
          <ModelSelect value={modelValue} onChange={(v) => void pickModel(v)} fallback={project?.defaultModel} disabled={busy || starting || !isLast} />
          <PermissionsControl mode={permMode} perm={view?.permissions ?? null} disabled={busy || starting || !isLast} onChange={(m) => void pickPerm(m)} />
          {shown && (
            <span className="mono cwd" title={shown.cwd}>
              {shortPath(shown.cwd)}
            </span>
          )}
          <div className="spacer" />
          {shown && <RunUsage run={shown} runs={runs ?? []} />}
        </div>
        <ChangesSummary files={files} onOpen={() => setTab("results")} />
        <RoutineRunBanner task={task} run={shown ?? null} />
      </header>

      <div className="task-body">
        <section className="chat">
          {shown && (
            <div className="tabs" role="tablist">
              <button role="tab" aria-selected={tab === "chat"} className={tab === "chat" ? "on" : ""} onClick={() => setTab("chat")}>
                Conversación
              </button>
              <button role="tab" aria-selected={tab === "results"} className={tab === "results" ? "on" : ""} onClick={() => setTab("results")}>
                Resultados{files?.length ? ` · ${files.length === 1 ? "1 archivo" : `${files.length} archivos`}` : ""}
              </button>
            </div>
          )}
          {tab === "results" && shown ? (
            <div className="stream results-stream" ref={resultsRef}>
              <ErrorBoundary name="Resultados">
                <Results run={shown} runs={runs} files={files} items={view?.items ?? []} onShowChat={() => setTab("chat")} />
              </ErrorBoundary>
            </div>
          ) : (
          <ChatWindow items={view?.items ?? []} resetKey={shown?.id ?? task.id}>
            {!last && (
              <div className="empty">
                <h2>Lista para ejecutar</h2>
                <p>
                  Al ejecutarla, Pilas recibe el título{task.doneWhen ? ", «hecho cuando»" : ""}
                  {task.notes ? ", las notas" : ""}
                  {project && project.id !== GENERAL && project.goal ? " y el objetivo del proyecto" : ""} en el primer mensaje. Puedes agregar instrucciones abajo.
                </p>
              </div>
            )}
            {last && view && view.items.length === 0 && <div className="empty muted">{queuedWhy ? `${queuedWhy[0].toUpperCase()}${queuedWhy.slice(1)}. Empieza sola en cuanto haya lugar.` : starting ? "Arrancando…" : "Sin mensajes todavía."}</div>}
          </ChatWindow>
          )}

          {!!view?.dialogs.length && isLast && (
            <div className="dialogs">
              {view.dialogs.map((d) => (
                <DialogCard key={d.id} d={d} onReply={(reply) => replyDialog(d.id, reply)} />
              ))}
            </div>
          )}

          {view && (view.queue.steering.length > 0 || view.queue.followUp.length > 0) && (
            <div className="queue">
              En cola: {[...view.queue.steering.map((s) => `↪ ${s}`), ...view.queue.followUp.map((s) => `⏭ ${s}`)].join(" · ")}
            </div>
          )}

          {!isLast ? (
            <div className="composer composer-note">
              Viendo el intento {shown?.attempt} (cerrado).{" "}
              <button className="link" onClick={() => setPicked(null)}>
                Ir al último
              </button>
            </div>
          ) : (
            <div className="composer">
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    if (!last && !draft.trim()) void execute();
                    else void send("prompt");
                  }
                }}
                placeholder={placeholder}
                disabled={composerDisabled}
                rows={3}
              />
              <div className="composer-actions">
                {working ? (
                  <>
                    <button onClick={() => void send("steer")} disabled={!draft.trim() || busy} title="Se entrega tras la herramienta en curso">
                      ↪ Corregir
                    </button>
                    <button onClick={() => void send("follow_up")} disabled={!draft.trim() || busy} title="Se entrega cuando termine">
                      ⏭ Después
                    </button>
                    <button className="danger" onClick={() => void stop()} disabled={busy}>
                      ■ Parar
                    </button>
                  </>
                ) : !last ? (
                  <button className="primary" onClick={() => void execute()} disabled={composerDisabled}>
                    ▶ Ejecutar
                  </button>
                ) : (
                  <button className="primary" onClick={() => void send("prompt")} disabled={composerDisabled || !draft.trim()}>
                    {last.state === "review" ? "Pedir cambios" : "Enviar"}
                  </button>
                )}
              </div>
            </div>
          )}
        </section>

        <aside className="side">
          <ErrorBoundary name="Propuesta">
            <TaskProposals taskId={task.id} planning={task.kind === "planning"} review={task.kind === "review"} />
          </ErrorBoundary>
          <ErrorBoundary name="Plan">
            <PlanBlock run={shown ?? null} />
          </ErrorBoundary>
          <ErrorBoundary name="Memoria">
            <RecallBlock
              mem={view?.memory ?? null}
              retro={view?.retro ?? null}
              projectId={task.projectId}
              runId={shown?.id ?? null}
              sessionFile={shown?.sessionFile ?? null}
              canRetro={!!shown?.sessionFile}
              onError={toastError}
            />
          </ErrorBoundary>
          {subagents.length > 0 && (
            <>
              <div className="side-head">
                <h3>Subagentes</h3>
                <span className="muted">{activeSubagents > 0 ? `${activeSubagents} activos` : `${subagents.length} terminados`}</span>
              </div>
              <div className="subagents">
                {subagents.map((a) => (
                  <ErrorBoundary key={a.id} name="subagente">
                    <SubagentCard a={a} onError={toastError} />
                  </ErrorBoundary>
                ))}
              </div>
            </>
          )}
          <div className="side-head">
            <h3>Trabajos</h3>
            <span className="muted">{activeJobs > 0 ? `${activeJobs} en curso` : "sin trabajos activos"}</span>
          </div>
          <div className="jobs">
            {jobs.length === 0 && <p className="muted small">Aquí aparecen herramientas y subagentes (Claude Code, etc.) con su avance en vivo.</p>}
            {jobs.slice(0, JOBS_SHOWN).map((j) => (
              <ToolCard key={j.id} item={j} />
            ))}
            {jobs.length > JOBS_SHOWN && <p className="muted small">y {jobs.length - JOBS_SHOWN} anteriores (en la conversación).</p>}
          </div>
          {view && (
            <>
              <button className="log-toggle" onClick={() => setShowLog((v) => !v)}>
                {showLog ? "Ocultar" : "Ver"} registro del motor ({view.log.length})
              </button>
              {showLog && <pre className="log">{view.log.slice(-150).join("\n")}</pre>}
            </>
          )}
        </aside>
      </div>
      {attemptOpen && (
        <AttemptDialog task={task} project={project} runs={runs} draft={draft} onClose={() => setAttemptOpen(false)} onStarted={(run) => void attemptStarted(run).catch(toastError)} />
      )}
      {discardApplied !== null && (
        <DiscardDialog applied={discardApplied} busy={busy} onClose={() => setDiscardApplied(null)} onDiscard={(undo) => void act(() => doDiscard(undo))} />
      )}
    </div>
  );
}
