/**
 * Proyecto › Historial (F2.4): un resumen por conversación terminada del proyecto (el episodio de la
 * retrospectiva: qué se pidió, qué se logró y qué quedó pendiente) con su tarea y lo que Pilas
 * aprendió de ella. Pilas lo escribe solo al terminar cada ejecución, una a la vez (retro.rs).
 */
import { Icon } from "../ui/icons";
import { useEffect, useMemo, useState } from "react";
import { navigate } from "../nav";
import { projectHistory, type History, type HistoryEntry, type Project } from "../work/api";
import { ensureTasks, useWork } from "../work/store";

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** «Hoy», «Ayer» o «Lunes 7 dic» (con año si no es este). */
export function dayLabel(ms: number, now = new Date()): string {
  const d = new Date(ms);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayKey(d) === dayKey(now)) return "Hoy";
  if (dayKey(d) === dayKey(yesterday)) return "Ayer";
  const opts: Intl.DateTimeFormatOptions = { weekday: "long", day: "numeric", month: "short" };
  if (d.getFullYear() !== now.getFullYear()) opts.year = "numeric";
  const s = d.toLocaleDateString("es-MX", opts).replace(".", "");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const timeOf = (ms: number) => new Date(ms).toLocaleTimeString("es-MX", { hour: "numeric", minute: "2-digit" });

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

function HistoryCard({ e, projectId }: { e: HistoryEntry; projectId: string }) {
  const [full, setFull] = useState(false);
  const lessons = (e.retro?.lessons ?? []).filter((l) => !l.status.startsWith("error"));
  const skills = e.retro?.skills ?? [];
  return (
    <article className="history-entry">
      <div className="history-meta">
        <span className="history-time">{timeOf(e.at)}</span>
        {e.taskId ? (
          <button className="link" onClick={() => navigate({ kind: "task", id: e.taskId! })} title="Abrir la tarea">
            {e.taskTitle}
          </button>
        ) : (
          <span className="muted">conversación fuera de una tarea</span>
        )}
      </div>
      <div className={`history-text ${full ? "" : "clamp"}`} title={full ? undefined : "Clic para ver completo"} onClick={() => setFull((v) => !v)}>
        {e.text}
      </div>
      {(lessons.length > 0 || skills.length > 0) && (
        <div className="history-learned">
          {lessons.map((l, i) => (
            <div key={i} className="retro-item">
              <span className="retro-tag">{lessonTag(l.status)}</span> {l.text}
            </div>
          ))}
          {skills.length > 0 && (
            <button className="link small" onClick={() => navigate({ kind: "memory", tab: "learned", scope: `project:${projectId}` })}>
              Propuso {skills.length === 1 ? `el skill «${skills[0].name}»` : `${skills.length} skills`}: revísalo en Memoria › Cómo lo aprendió →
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
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    projectHistory(project.id).then(
      (v) => alive && (setH(v), setError(null)),
      (e) =>
        alive &&
        setError(
          /not found/i.test(String(e))
            ? "Para ver el historial, cierra Pilas desde la bandeja (Salir) y vuelve a abrirla: esta ventana corre con una versión anterior."
            : String(e),
        ),
    );
    return () => {
      alive = false;
    };
  }, [project.id, rev]);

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
        <button className="link" onClick={() => navigate({ kind: "memory", tab: "learned", scope: `project:${project.id}` })}>
          Memoria
        </button>
        .
      </p>
      {pending.length > 0 && (
        <div className="history-pending" aria-live="polite">
          {pending.map(([runId, j]) => (
            <div key={runId}>
              {j.state === "running" ? "Repasando" : "En cola para repasar"} «{(j.taskId && tasks[j.taskId]?.title) || "una conversación"}»…
            </div>
          ))}
        </div>
      )}
      {(error || h?.memoryError) && <div className="notice-error small"><Icon name="alert" small /> {error ?? h?.memoryError}</div>}
      {h === null && !error ? (
        <p className="empty-note">Cargando…</p>
      ) : days.length === 0 ? (
        <p className="empty-note">Todavía no hay historial en este proyecto: aparece al terminar su primera tarea.</p>
      ) : (
        days.map(([label, entries]) => (
          <section key={label} className="history-day">
            <h3 className="history-day-title">{label}</h3>
            {entries.map((e) => (
              <HistoryCard key={e.noteId} e={e} projectId={project.id} />
            ))}
          </section>
        ))
      )}
    </div>
  );
}
