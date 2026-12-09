/**
 * Inicio (F1.9): Necesita tu atención · En curso · Hoy · Recientes.
 * Se responde desde aquí sin abrir la tarea: permisos y preguntas con opciones, aceptar revisiones.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { navigate } from "../nav";
import {
  allowAndRetry,
  getSetting,
  listTasks,
  localDate,
  openRoutineOutput,
  promoteRoutineRun,
  resolveInbox,
  routineOutcome,
  runAccept,
  runDialogReply,
  runPrompt,
  runRoutineNow,
  setSetting,
  TASK_STATUS_LABEL,
  type ImportReportView,
  type InboxItem,
  type Project,
  type Task,
} from "../work/api";
import { dialogAnswered, ACTIVE_STATES } from "../pi/runViews";
import { bumpRoutines, ensureTasks, moveTaskNoted, noteRun, noteTask, openRunOfTask, turnsTitle, useWork, waitingTurns, type RunEntry } from "../work/store";
import { fmtAgo, fmtDue, fmtElapsed, Glyph, runLine, Section, toast, toastError, useTick } from "../components/ui";
import { awayText, dismissAway, fmtSpan, useAway } from "../work/away";

const KIND: Record<string, string> = {
  permission: "Permiso",
  question: "Pregunta",
  review: "Para revisar",
  failure: "Falló",
  routine: "Rutina",
  info: "Aviso",
};

type DialogPayload = { dialogId?: string; method?: string; request?: { options?: string[]; title?: string; message?: string; placeholder?: string } };

function parsePayload(p: string | null): DialogPayload {
  if (!p) return {};
  try {
    return JSON.parse(p) as DialogPayload;
  } catch {
    return {};
  }
}

/** El aviso en texto: sin marcas de Markdown (**negritas**, `código`, # títulos) ni renglones vacíos, que
 *  en las pocas líneas de la tarjeta solo estorban. */
function plain(md: string): string {
  return md
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\n\s*\n/g, "\n")
    .trim();
}

function InboxCard({ item, task, project }: { item: InboxItem; task?: Task; project?: Project }) {
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const payload = parsePayload(item.payload);
  // Resultado de una rutina (F3.4): cómo terminó, lo que no se permitió y su archivo.
  const routine = item.kind === "routine" ? routineOutcome(item) : null;
  const isDialog = (item.kind === "permission" || item.kind === "question") && !!payload.dialogId && !!item.runId;
  const open = () => item.taskId && navigate({ kind: "task", id: item.taskId });
  // Llegaste aquí con un clic en el aviso de Windows (F2.5): se marca y se trae a la vista.
  const attention = useWork((s) => s.attention);
  const flash = !!attention && attention.itemId === item.id;
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (flash) ref.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [flash, attention?.seq]);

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
  const reply = (r: Record<string, unknown>) =>
    act(async () => {
      await runDialogReply(item.runId!, payload.dialogId!, r);
      dialogAnswered(item.runId!, payload.dialogId!);
    });

  let actions: React.ReactNode;
  if (isDialog && payload.method === "select" && payload.request?.options?.length) {
    actions = payload.request.options.map((o, i) => (
      <button key={o} className={i === 0 ? "primary" : /rechaz|cancel|no\b|deneg/i.test(o) ? "danger" : ""} disabled={busy} onClick={() => void reply({ value: o })}>
        {o}
      </button>
    ));
  } else if (isDialog && payload.method === "confirm") {
    actions = (
      <>
        <button className="primary" disabled={busy} onClick={() => void reply({ confirmed: true })}>
          Sí
        </button>
        <button className="danger" disabled={busy} onClick={() => void reply({ confirmed: false })}>
          No
        </button>
      </>
    );
  } else if (isDialog && (payload.method === "input" || payload.method === "editor")) {
    // Pide texto: se escribe aquí, sin abrir la tarea.
    const send = () => text.trim() && void reply({ value: text });
    actions = (
      <div className="inbox-reply">
        <textarea
          rows={payload.method === "editor" ? 5 : 2}
          value={text}
          placeholder={payload.request?.placeholder || "Tu respuesta"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && payload.method === "input") {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="row-actions">
          <button className="primary" disabled={busy || !text.trim()} onClick={send}>
            Enviar
          </button>
          <button disabled={busy} onClick={() => void reply({ cancelled: true })}>
            Cancelar
          </button>
          <button onClick={open}>Ver</button>
        </div>
      </div>
    );
  } else if (isDialog) {
    actions = (
      <button className="primary" onClick={open}>
        Responder
      </button>
    );
  } else if (item.kind === "question" && item.runId) {
    // Terminó su turno con una pregunta: la respuesta sigue la misma conversación.
    const send = () =>
      text.trim() &&
      void act(async () => {
        await runPrompt(item.runId!, text.trim());
        setText("");
      });
    actions = (
      <div className="inbox-reply">
        <textarea
          rows={2}
          value={text}
          placeholder="Respóndele aquí (Enter envía · Mayús+Enter, otra línea)"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="row-actions">
          <button className="primary" disabled={busy || !text.trim()} onClick={send}>
            Responder
          </button>
          <button onClick={open}>Ver</button>
          <button disabled={busy} onClick={() => void act(() => resolveInbox(item.id, "archivado"))}>
            Archivar
          </button>
        </div>
      </div>
    );
  } else if (item.kind === "review" && item.runId) {
    actions = (
      <>
        <button onClick={open}>Ver</button>
        <button
          className="primary"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              const r = await runAccept(item.runId!);
              noteRun(r.run, r.task);
            })
          }
        >
          ✓ Aceptar
        </button>
      </>
    );
  } else if (routine) {
    const runId = item.runId;
    actions = (
      <>
        {routine.outcome === "denied" && runId && (
          <button
            className="primary"
            disabled={busy}
            title="Se lo permito a esta rutina desde ahora y la corro otra vez"
            onClick={() =>
              void act(async () => {
                const run = await allowAndRetry(runId);
                bumpRoutines();
                toast("Le di los permisos y la estoy repitiendo.", "info", { label: "Ver", run: () => navigate({ kind: "task", id: run.taskId }) });
              })
            }
          >
            Permitir y repetir
          </button>
        )}
        {routine.outcome === "failed" && routine.routineId && (
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              void act(async () => {
                await runRoutineNow(routine.routineId!);
                await resolveInbox(item.id, "repetida");
                bumpRoutines();
              })
            }
          >
            Repetir
          </button>
        )}
        {/* Revisión semanal (F4.4): abre la corrida, con el resumen y lo que propone para cada proyecto. */}
        {item.taskId && routine.proposals?.length ? (
          <button className="primary" onClick={open} title="El resumen de la semana y lo que propone para cada proyecto; aplicas lo que quieras">
            {routine.proposals.length === 1 ? "Revisar la propuesta" : `Revisar ${routine.proposals.length} propuestas`}
          </button>
        ) : (
          item.taskId && <button onClick={open}>Ver</button>
        )}
        {runId && routine.outcome !== "failed" && !routine.proposals?.length && (
          <button
            disabled={busy}
            title="La pasa a Siguiente en su proyecto, con su conversación"
            onClick={() =>
              void act(async () => {
                const t = await promoteRoutineRun(runId);
                noteTask(t);
                toast(`«${t.title}» está en Siguiente.`);
              })
            }
          >
            Crear tarea
          </button>
        )}
        {routine.file && <button onClick={() => void openRoutineOutput(routine.file!).catch(toastError)}>Abrir archivo</button>}
        <button disabled={busy} onClick={() => void act(() => resolveInbox(item.id, "visto"))}>
          ✓ Visto
        </button>
      </>
    );
  } else {
    actions = (
      <>
        {item.taskId && <button onClick={open}>Ver</button>}
        <button disabled={busy} onClick={() => void act(() => resolveInbox(item.id, "archivado"))}>
          Archivar
        </button>
      </>
    );
  }

  return (
    <article ref={ref} key={flash ? `flash-${attention!.seq}` : "card"} className={`inbox-card k-${item.kind} ${flash ? "flash" : ""}`}>
      <div className="inbox-meta">
        <span className="kind">{KIND[item.kind] ?? item.kind}</span>
        {routine ? (
          <button className="link" onClick={() => routine.routineId && navigate({ kind: "routines", id: routine.routineId })} title="Abrir la rutina">
            {project && project.id !== "general" ? `${project.name} · ` : ""}↻ {item.title}
          </button>
        ) : task && (
          <button className="link" onClick={open} title="Abrir la tarea">
            {project && project.id !== "general" ? `${project.name} · ` : ""}
            {task.title}
          </button>
        )}
        <span className="muted">{fmtAgo(item.createdAt)}</span>
      </div>
      {!routine && item.title && item.title !== task?.title && <div className="inbox-title">{item.title}</div>}
      {item.body && <div className="inbox-body">{plain(item.body)}</div>}
      {!!routine?.denied?.length && (
        <ul className="denied-list">
          {routine.denied.map((d) => (
            <li key={d.key} className="mono">
              {d.detail}
            </li>
          ))}
        </ul>
      )}
      <div className="row-actions">{actions}</div>
    </article>
  );
}

function RunRow({ e, project }: { e: RunEntry; project?: Project }) {
  return (
    <button className="list-row" onClick={() => navigate({ kind: "task", id: e.task.id })}>
      <Glyph task={e.task} run={e.run} />
      <span className="row-main">
        <span className="row-title">
          {project && project.id !== "general" ? <span className="muted">{project.name} · </span> : null}
          {e.run.origin === "routine" && <span title="Rutina">↻ </span>}
          {e.task.title}
        </span>
        <span className="row-sub">{runLine(e.run)}</span>
      </span>
      <span className="row-end muted">{fmtElapsed(e.run.startedAt ?? e.run.createdAt)}</span>
    </button>
  );
}

/** «Mientras no estabas» (F2.9): lo que terminó y lo que espera desde que la ventana se quedó sola un buen rato. */
function AwayNotice() {
  const a = useAway();
  if (!a) return null;
  const list = a.tasks.map((t) => `${t.failed ? "✗" : "✓"} ${t.title}`).join("\n");
  return (
    <div className="notice-bar away-bar" title={list || undefined}>
      <span>
        <strong>Mientras no estabas</strong> <span className="muted">({fmtSpan(a.until - a.since)})</span>: {awayText(a)}
      </span>
      <button className="link" onClick={dismissAway}>
        Entendido
      </button>
    </div>
  );
}

function ImportNotice() {
  const [report, setReport] = useState<ImportReportView | null>(null);
  useEffect(() => {
    void getSetting("import:last")
      .then((v) => {
        const r = v ? (JSON.parse(v) as ImportReportView) : null;
        if (r && r.imported > 0) setReport(r);
      })
      .catch(() => undefined);
  }, []);
  if (!report) return null;
  return (
    <div className="notice-bar">
      Importé {report.imported} conversaciones anteriores como tareas hechas
      {report.projectsCreated.length ? ` (proyecto nuevo: ${report.projectsCreated.join(", ")})` : ""}. Puedes abrirlas y continuarlas.
      <button
        className="link"
        onClick={() => {
          setReport(null);
          void setSetting("import:last", "");
        }}
      >
        Entendido
      </button>
    </div>
  );
}

export function HomeView() {
  const inbox = useWork((s) => s.inbox);
  const runs = useWork((s) => s.runs);
  const tasks = useWork((s) => s.tasks);
  const projects = useWork((s) => s.projects);
  const pool = useWork((s) => s.pool);
  const version = useWork((s) => s.tasksVersion);
  const [today, setToday] = useState<Task[] | null>(null);
  const [recent, setRecent] = useState<Task[] | null>(null);
  const day = localDate();
  const anyWorking = useMemo(() => Object.values(runs).some((e) => ACTIVE_STATES.has(e.run.state)), [runs]);
  useTick(anyWorking ? 5_000 : 30_000);

  useEffect(() => {
    void listTasks({ today: day }).then(setToday).catch(toastError);
    void listTasks({ recent: true, limit: 8 }).then(setRecent).catch(toastError);
  }, [version, day]);
  useEffect(() => {
    void ensureTasks(inbox.map((i) => i.taskId));
  }, [inbox]);

  const projectOf = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p])), [projects]);
  // Agrupado por proyecto (los más recientes primero dentro de cada uno).
  const groups = useMemo(() => {
    const m = new Map<string, InboxItem[]>();
    for (const i of [...inbox].sort((a, b) => b.createdAt - a.createdAt)) {
      const k = i.projectId ?? "general";
      m.set(k, [...(m.get(k) ?? []), i]);
    }
    return [...m.entries()];
  }, [inbox]);
  const working = useMemo(
    () => Object.values(runs).filter((e) => ACTIVE_STATES.has(e.run.state)).sort((a, b) => (a.run.startedAt ?? a.run.createdAt) - (b.run.startedAt ?? b.run.createdAt)),
    [runs],
  );

  return (
    <div className="home">
      <ImportNotice />
      <AwayNotice />
      <div className="home-cols">
        <Section title="Necesita tu atención" count={inbox.length}>
          {inbox.length === 0 && <p className="empty-note">Nada pendiente. Las preguntas, permisos, resultados para revisar y de las rutinas aparecen aquí.</p>}
          {groups.map(([pid, items]) => (
            <div key={pid} className="inbox-group">
              {groups.length > 1 && <div className="group-label">{projectOf[pid]?.name ?? "General"}</div>}
              {items.map((i) => (
                <InboxCard key={i.id} item={i} task={i.taskId ? tasks[i.taskId] : undefined} project={i.projectId ? projectOf[i.projectId] : undefined} />
              ))}
            </div>
          ))}
        </Section>

        <div className="home-side">
          <Section
            title="En curso"
            count={working.length}
            extra={
              pool.queued > 0 || waitingTurns(pool.turns) > 0 ? (
                <span className="muted" title={[`Hasta ${pool.maxActive} trabajando a la vez (Ajustes)`, turnsTitle(pool.turns)].filter(Boolean).join(" · ")}>
                  {[pool.queued > 0 && `${pool.queued} en cola`, waitingTurns(pool.turns) > 0 && `${waitingTurns(pool.turns)} esperando turno`].filter(Boolean).join(" · ")}
                </span>
              ) : undefined
            }
          >
            {working.length === 0 && <p className="empty-note">Nada trabajando. Ctrl+K para empezar algo.</p>}
            {working.map((e) => (
              <RunRow key={e.run.id} e={e} project={projectOf[e.task.projectId]} />
            ))}
          </Section>

          <Section title="Hoy" count={today?.length}>
            {today?.length === 0 && <p className="empty-note">Nada para hoy. Marca tareas con ☀ o ponles fecha.</p>}
            {today?.map((t) => {
              const due = t.dueDate ? fmtDue(t.dueDate, day) : null;
              const run = openRunOfTask(runs, t.id);
              return (
                <div key={t.id} className="list-row">
                  <input
                    type="checkbox"
                    title="Marcar como hecha"
                    disabled={!!run && ACTIVE_STATES.has(run.state)}
                    onChange={() => void moveTaskNoted(t.id, "done").catch(toastError)}
                  />
                  <button className="row-main link-row" onClick={() => navigate({ kind: "task", id: t.id })}>
                    <span className="row-title">
                      {t.projectId !== "general" && projectOf[t.projectId] ? <span className="muted">{projectOf[t.projectId].name} · </span> : null}
                      {t.title}
                    </span>
                  </button>
                  {due && <span className={`chip ${due.late ? "late" : ""}`}>{due.isToday ? "hoy" : due.text}</span>}
                </div>
              );
            })}
          </Section>

          <Section title="Recientes">
            {recent?.length === 0 && <p className="empty-note">Todavía no hay tareas.</p>}
            {recent?.map((t) => (
              <button key={t.id} className="list-row" onClick={() => navigate({ kind: "task", id: t.id })}>
                <Glyph task={t} run={openRunOfTask(runs, t.id)} />
                <span className="row-main">
                  <span className="row-title">{t.title}</span>
                  <span className="row-sub">
                    {projectOf[t.projectId]?.name ?? ""} · {TASK_STATUS_LABEL[t.status].toLowerCase()}
                  </span>
                </span>
                <span className="row-end muted">{fmtAgo(t.updatedAt)}</span>
              </button>
            ))}
          </Section>
        </div>
      </div>
    </div>
  );
}
