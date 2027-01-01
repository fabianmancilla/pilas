/**
 * Proyecto › Historial (F2.4): un resumen por conversación terminada del proyecto (el episodio de la
 * retrospectiva: qué se pidió, qué se logró y qué quedó pendiente) con su tarea y lo que Pilas
 * aprendió de ella. Pilas lo escribe solo al terminar cada ejecución, una a la vez (retro.rs).
 */
import { cantRead, Empty, useRetry, Tag } from "../ui";
import { Icon } from "../ui/icons";
import { useEffect, useMemo, useState } from "react";
import { navigate } from "../nav";
import { projectHistory, type History, type HistoryEntry, type Project } from "../work/api";
import { ensureTasks, useWork } from "../work/store";
import { dayLabel, hm } from "../ui/work/time";

/** Etiqueta de una lección según lo que hizo la retrospectiva con ella. */
const lessonTag = (status: string) =>
  status === "saved" ? "aprendió" : status === "updated" ? "corrigió" : status === "similar" || status.startsWith("reforzada") ? "confirmó" : status;

function byDay(entries: HistoryEntry[]): Array<[string, HistoryEntry[]]> {
  const out: Array<[string, HistoryEntry[]]> = [];
  for (const e of entries) {
    const label = dayLabel(e.at);
    const last = out[out.length - 1];
    if (last && last[0] === label) last[1].push(e);
    else out.push([label, [e]]);
  }
  return out;
}

function HistoryCard({ e }: { e: HistoryEntry }) {
  const [full, setFull] = useState(false);
  const long = e.text.length > 420 || e.text.split("\n").length > 4;
  const lessons = (e.retro?.lessons ?? []).filter((l) => !l.status.startsWith("error"));
  const skills = e.retro?.skills ?? [];
  return (
    <article className="surface surface--line history-entry">
      <div className="history-meta">
        <span className="history-time">{hm(e.at)}</span>
        {e.taskId ? (
          <button type="button" className="linkbtn" onClick={() => navigate({ kind: "task", id: e.taskId! })} title="Abrir la tarea">
            {e.taskTitle}
          </button>
        ) : (
          <span className="muted">conversación fuera de una tarea</span>
        )}
      </div>
      <div className={`history-text ${full || !long ? "" : "clamp"}`}>{e.text}</div>
      {long && (
        <button type="button" className="linkbtn" aria-expanded={full} onClick={() => setFull((v) => !v)}>
          {full ? "Ver menos" : "Ver completo"}
        </button>
      )}
      {(lessons.length > 0 || skills.length > 0) && (
        <div className="history-learned">
          {lessons.map((l, i) => (
            <div key={i} className="retro-item">
              <Tag small>{lessonTag(l.status)}</Tag> {l.text}
            </div>
          ))}
          {skills.length > 0 && (
            <button type="button" className="linkbtn" onClick={() => navigate({ kind: "skills" })}>
              Propuso {skills.length === 1 ? `el skill «${skills[0].name}»` : `${skills.length} skills`}: {skills.length === 1 ? "revísalo" : "revísalos"} en Skills
            </button>
          )}
        </div>
      )}
    </article>
  );
}

export function ProjectHistory({ project }: { project: Project }) {
  const rev = useWork((s) => s.retro.rev);
  const jobs = useWork((s) => s.retro.jobs);
  const tasks = useWork((s) => s.tasks);
  const [h, setH] = useState<History | null>(null);
  const { error, setError, n, retry: again } = useRetry();

  useEffect(() => {
    let alive = true;
    projectHistory(project.id).then(
      (v) => alive && (setH(v), setError(null)),
      (e) => alive && setError(cantRead("el historial", e)),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, rev, n]);

  const pending = Object.entries(jobs).filter(([, j]) => j.projectId === project.id);
  const pendingTasks = pending.map(([, j]) => j.taskId).join(",");
  useEffect(() => {
    void ensureTasks(pendingTasks.split(","));
  }, [pendingTasks]);
  const days = useMemo(() => byDay(h?.entries ?? []), [h]);

  return (
    <div className="history">
      <p className="muted small knowledge-intro">
        Cuando una tarea termina (o su conversación se queda un rato sin uso), Pilas la repasa y deja aquí un resumen: qué se pidió, qué se logró y qué quedó
        pendiente. Lo que aprende queda en{" "}
        <button type="button" className="linkbtn" onClick={() => navigate({ kind: "memory", tab: "learned", scope: `project:${project.id}` })}>
          Memoria
        </button>
        .
      </p>
      {pending.length > 0 && (
        <div className="history-pending" aria-live="polite">
          {pending.map(([runId, j]) => (
            <div key={runId}>
              <Icon name="loop" small /> {j.state === "running" ? "Repasando" : "En cola para repasar"} «{(j.taskId && tasks[j.taskId]?.title) || "una conversación"}»…
            </div>
          ))}
        </div>
      )}
      {h?.memoryError && <div className="notice-error small"><Icon name="alert" small /> {h.memoryError}</div>}
      {h === null ? (
        <Empty loading error={error} onRetry={again} />
      ) : days.length === 0 ? (
        <Empty icon="clock" title="Sin historial todavía">Aparece al terminar su primera tarea: qué pidió, qué cambió y qué aprendió Pilas.</Empty>
      ) : (
        days.map(([label, entries]) => (
          <section key={label} className="history-day">
            <h3 className="history-day-title">{label}</h3>
            {entries.map((e) => (
              <HistoryCard key={e.noteId} e={e} />
            ))}
          </section>
        ))
      )}
    </div>
  );
}
