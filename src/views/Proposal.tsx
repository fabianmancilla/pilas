/**
 * Propuestas de ruta (F4.3 «Planifica conmigo», F4.4 revisión semanal): lo que propuso el modelo y qué
 * cambia cada parte («nuevo», «Después → Ahora», «ya existe»). Se aplica todo o lo que marques, o se
 * descarta; nada cambia hasta que tú lo aplicas. Aparece en la Ruta del proyecto y en la
 * conversación que la propuso.
 */
import { useEffect, useState } from "react";
import { navigate } from "../nav";
import { Button } from "../ui";
import {
  HORIZONS,
  proposalApply,
  proposalDismiss,
  proposalsList,
  type ApplyReport,
  type Horizon,
  type Proposal,
  type ProposedTask,
} from "../work/api";
import { bumpRoadmap, bumpTasks, useWork } from "../work/store";
import { fmtAgo, fmtSince, toast, toastError } from "../components/ui";

/** Las propuestas de un proyecto o de una conversación; se recargan con la ruta. `null` = cargando. */
export function useProposals(projectId?: string, taskId?: string, openOnly = false): Proposal[] | null {
  const rev = useWork((s) => s.roadmapRev);
  const tasksVersion = useWork((s) => s.tasksVersion);
  const key = `${projectId ?? ""}|${taskId ?? ""}|${openOnly ? 1 : 0}`;
  const [state, setState] = useState<{ key: string; items: Proposal[] } | null>(null);
  useEffect(() => {
    let alive = true;
    void proposalsList({ projectId, taskId, openOnly })
      .then((items) => alive && setState({ key, items }))
      .catch(() => alive && setState({ key, items: [] }));
    return () => {
      alive = false;
    };
    // `key` resume projectId, taskId y openOnly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, rev, tasksVersion]);
  return state?.key === key ? state.items : null;
}

const H_LABEL: Record<Horizon, string> = Object.fromEntries(HORIZONS.map(([h, label]) => [h, label])) as Record<Horizon, string>;

type Line = { key: string; parent?: string; label: string; note: string; tone: "new" | "change" | "same" | "missing" | "archive"; indent: boolean };
type Group = { title: string; lines: Line[] };

/** Qué hace cada parte, contra cómo está hoy la ruta. */
function linesOf(p: Proposal): Group[] {
  const taskLine = (t: ProposedTask, key: string, parent: string | undefined, target: string | null | undefined): Line => {
    const indent = !!parent;
    if (!t.id) {
      const bits = ["nueva"];
      if (t.next) bits.push("a Siguiente");
      if (t.doneWhen) bits.push(`hecho cuando: ${t.doneWhen}`);
      return { key, parent, label: t.title, note: bits.join(" · "), tone: "new", indent };
    }
    const ref = p.refs.tasks[t.id];
    if (!ref) return { key, parent, label: t.title, note: "no la encontré", tone: "missing", indent };
    const bits: string[] = [];
    if (target !== undefined && target !== null && ref.milestoneId !== target) bits.push("a este hito");
    if (t.next && ref.status === "backlog") bits.push("a Siguiente");
    return { key, parent, label: ref.title, note: bits.length ? `ya existe · ${bits.join(" · ")}` : "ya existe, sin cambios", tone: bits.length ? "change" : "same", indent };
  };
  const groups: Group[] = [];
  for (const [h, label] of HORIZONS) {
    const lines: Line[] = [];
    p.body.milestones.forEach((m, i) => {
      if (m.horizon !== h) return;
      const key = `m${i}`;
      const ref = m.id ? p.refs.milestones[m.id] : undefined;
      let line: Line;
      if (m.id && !ref) {
        line = { key, label: m.title, note: "no lo encontré (sus tareas van sin hito)", tone: "missing", indent: false };
      } else if (ref) {
        const bits: string[] = [];
        if (ref.horizon !== m.horizon) bits.push(`${H_LABEL[ref.horizon]} → ${H_LABEL[m.horizon]}`);
        if (ref.title !== m.title) bits.push(`antes «${ref.title}»`);
        if (m.targetDate) bits.push(`para el ${m.targetDate}`);
        line = { key, label: m.title, note: bits.length ? bits.join(" · ") : "ya existe", tone: bits.length ? "change" : "same", indent: false };
      } else {
        line = { key, label: m.title, note: m.targetDate ? `nuevo · para el ${m.targetDate}` : "nuevo", tone: "new", indent: false };
      }
      lines.push(line);
      const target = ref ? m.id : null;
      m.tasks.forEach((t, j) => lines.push(taskLine(t, `m${i}.t${j}`, key, target)));
    });
    if (lines.length) groups.push({ title: label, lines });
  }
  if (p.body.tasks.length) groups.push({ title: "Sin hito", lines: p.body.tasks.map((t, j) => taskLine(t, `t${j}`, undefined, undefined)) });
  if (p.body.archive.length) {
    groups.push({
      title: "Archivar",
      lines: p.body.archive.map((a, k) => {
        const ref = p.refs.tasks[a.id];
        return ref
          ? { key: `a${k}`, label: ref.title, note: a.why ? `archivar · ${a.why}` : "archivar", tone: ref.status === "archived" ? "same" : "archive", indent: false }
          : { key: `a${k}`, label: a.id, note: "no la encontré", tone: "missing", indent: false };
      }),
    });
  }
  return groups;
}

function counts(p: Proposal): string {
  const nTasks = p.body.tasks.length + p.body.milestones.reduce((a, m) => a + m.tasks.length, 0);
  const parts = [`${p.body.milestones.length} ${p.body.milestones.length === 1 ? "hito" : "hitos"}`, `${nTasks} ${nTasks === 1 ? "tarea" : "tareas"}`];
  if (p.body.archive.length) parts.push(`${p.body.archive.length} para archivar`);
  return parts.join(" · ");
}

export function reportText(r: ApplyReport): string {
  const parts: string[] = [];
  const n = (k: number, one: string, many: string) => k && parts.push(`${k} ${k === 1 ? one : many}`);
  n(r.milestonesCreated, "hito nuevo", "hitos nuevos");
  n(r.milestonesUpdated, "hito cambiado", "hitos cambiados");
  n(r.tasksCreated, "tarea nueva", "tareas nuevas");
  n(r.tasksUpdated, "tarea movida", "tareas movidas");
  n(r.archived.length, "archivada", "archivadas");
  n(r.declined?.length ?? 0, "que no aceptaste", "que no aceptaste");
  return parts.length ? parts.join(", ") : "sin cambios";
}

/**
 * Una propuesta. `source`: muestra de qué conversación viene (en la Ruta). `project`: de qué proyecto
 * es (la revisión semanal propone para varios). `collapsed`: empieza con el resumen y *Revisar y aplicar*.
 */
export function ProposalCard({
  p,
  source,
  project,
  collapsed = false,
  onOpenRoute,
}: {
  p: Proposal;
  source?: string;
  project?: string;
  collapsed?: boolean;
  onOpenRoute?: () => void;
}) {
  const groups = linesOf(p);
  const all = groups.flatMap((g) => g.lines);
  const enabled = all.filter((l) => l.tone !== "missing" && l.tone !== "same").map((l) => l.key);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(enabled));
  const [open, setOpen] = useState(!collapsed);
  const [busy, setBusy] = useState(false);
  const isOpen = p.state === "open";

  const toggle = (line: Line) =>
    setPicked((s) => {
      const n = new Set(s);
      const on = !n.has(line.key);
      const keys = [line.key, ...(line.parent ? [] : all.filter((l) => l.parent === line.key).map((l) => l.key))];
      for (const k of keys) {
        if (on && enabled.includes(k)) n.add(k);
        else n.delete(k);
      }
      return n;
    });

  async function apply() {
    setBusy(true);
    try {
      // Lo que no cambia no hace falta mandarlo: un hito que ya existe recibe sus tareas aunque no se marque.
      const r = await proposalApply(p.id, [...picked]);
      bumpRoadmap();
      bumpTasks();
      const skipped = r.report.skipped.length ? ` (${r.report.skipped.length} ${r.report.skipped.length === 1 ? "no se pudo" : "no se pudieron"}: ${r.report.skipped.join("; ")})` : "";
      toast(`Listo: ${reportText(r.report)}${skipped}`, "info", onOpenRoute ? { label: "Ver la ruta", run: onOpenRoute } : undefined);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }

  async function dismiss() {
    setBusy(true);
    try {
      await proposalDismiss(p.id);
      bumpRoadmap();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }

  const stateLine =
    p.state === "applied"
      ? `Aplicada ${fmtSince(p.resolvedAt)}${p.result ? ` · ${reportText(p.result)}` : ""}`
      : p.state === "replaced"
        ? "Reemplazada por una más nueva"
        : p.state === "dismissed"
          ? `Descartada ${fmtSince(p.resolvedAt)}`
          : `Propuesta de Pilas · ${fmtAgo(p.createdAt)}`;

  return (
    <div className={`surface surface--line proposal is-${p.state}`}>
      <div className="proposal-head">
        {project ? (
          <>
            <b className="proposal-project">{project}</b>
            <span className="muted small">{isOpen ? fmtAgo(p.createdAt) : stateLine}</span>
          </>
        ) : (
          <span className="proposal-state">{stateLine}</span>
        )}
        {project && onOpenRoute && (
          <button type="button" className="linkbtn" onClick={onOpenRoute} title="Abrir la ruta de este proyecto">
            ver la ruta
          </button>
        )}
        {source && (
          <button type="button" className="linkbtn" onClick={() => navigate({ kind: "task", id: p.taskId })} title="Abrir la conversación que la propuso">
            de «{source}»
          </button>
        )}
        <div className="spacer" />
        <span className="muted small">{counts(p)}</span>
      </div>
      {p.body.summary && <p className="proposal-summary">{p.body.summary}</p>}
      {isOpen && !open && (
        <div className="proposal-actions">
          <Button variant="primary" onClick={() => setOpen(true)}>
            Revisar y aplicar
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => void dismiss()}>
            Descartar
          </Button>
        </div>
      )}
      {open && (isOpen || p.state === "applied") && (
        <div className="proposal-body">
          {groups.map((g) => (
            <div key={g.title} className="proposal-group">
              <div className="proposal-group-title">{g.title}</div>
              {g.lines.map((l) => (
                <label key={l.key} className={`proposal-line tone-${l.tone} ${l.indent ? "indent" : ""}`}>
                  {isOpen &&
                    (l.tone === "missing" || l.tone === "same" ? (
                      <span className="proposal-nocheck" aria-hidden>
                        {l.tone === "missing" ? "?" : "·"}
                      </span>
                    ) : (
                      <input type="checkbox" checked={picked.has(l.key)} disabled={busy} onChange={() => toggle(l)} />
                    ))}
                  <span className="proposal-text">
                    <span className="proposal-label">{l.label}</span>
                    <span className="proposal-note">{l.note}</span>
                  </span>
                </label>
              ))}
            </div>
          ))}
          {isOpen && (
            <div className="proposal-actions">
              <Button variant="primary" disabled={busy || picked.size === 0} onClick={() => void apply()}>
                {picked.size === enabled.length ? "Aplicar a la ruta" : `Aplicar lo marcado (${picked.size})`}
              </Button>
              <Button variant="ghost" disabled={busy} onClick={() => void dismiss()}>
                Descartar
              </Button>
              <span className="muted small">Nada cambia hasta que la apliques; después puedes mover todo a mano.</span>
            </div>
          )}
        </div>
      )}
      {!isOpen && p.state === "applied" && (
        <button type="button" className="linkbtn" onClick={() => setOpen((v) => !v)}>
          {open ? "ocultar el detalle" : "ver el detalle"}
        </button>
      )}
    </div>
  );
}

/** Tarea › panel: las propuestas de esta conversación (la última primero; las anteriores, plegadas).
 *  En la revisión semanal (`review`), una por proyecto: todas las que siguen abiertas a la vista. */
export function TaskProposals({ taskId, planning, review = false }: { taskId: string; planning: boolean; review?: boolean }) {
  const list = useProposals(undefined, taskId);
  const projects = useWork((s) => s.projects);
  const [showOld, setShowOld] = useState(false);
  if (list === null) return null;
  if (review) {
    const name = (id: string) => projects.find((x) => x.id === id)?.name ?? "otro proyecto";
    const route = (id: string) => () => navigate({ kind: "project", id, tab: "route" });
    const open = list.filter((p) => p.state === "open");
    const done = list.filter((p) => p.state !== "open");
    return (
      <>
        <div className="side-head">
          <h3>Propuestas</h3>
          <span className="muted">{open.length ? `${open.length} sin aplicar` : list.length ? "revisadas" : ""}</span>
        </div>
        {!list.length ? (
          <p className="muted small">Lo que proponga para la ruta de cada proyecto aparece aquí.</p>
        ) : (
          <div className="proposals">
            {open.map((p) => (
              <ProposalCard key={p.id} p={p} project={name(p.projectId)} collapsed={open.length > 1} onOpenRoute={route(p.projectId)} />
            ))}
            {done.length > 0 && (
              <button type="button" className="linkbtn" onClick={() => setShowOld((v) => !v)}>
                {showOld ? "ocultar las revisadas" : `${done.length} ${done.length === 1 ? "revisada" : "revisadas"}`}
              </button>
            )}
            {showOld && done.map((p) => <ProposalCard key={p.id} p={p} project={name(p.projectId)} collapsed onOpenRoute={route(p.projectId)} />)}
          </div>
        )}
      </>
    );
  }
  if (!list.length && !planning) return null;
  const [latest, ...older] = list;
  return (
    <>
      <div className="side-head">
        <h3>Propuesta</h3>
        {latest && <span className="muted">{latest.state === "open" ? "sin aplicar" : latest.state === "applied" ? "aplicada" : ""}</span>}
      </div>
      {!latest ? (
        <p className="muted small">Cuando Pilas proponga hitos y tareas, aparecen aquí para que apliques lo que quieras.</p>
      ) : (
        <div className="proposals">
          <ProposalCard p={latest} onOpenRoute={() => navigate({ kind: "project", id: latest.projectId, tab: "route" })} />
          {older.length > 0 && (
            <button type="button" className="linkbtn" onClick={() => setShowOld((v) => !v)}>
              {older.length === 1 ? (showOld ? "ocultar la anterior" : "1 anterior") : showOld ? "ocultar las anteriores" : `${older.length} anteriores`}
            </button>
          )}
          {showOld && older.map((p) => <ProposalCard key={p.id} p={p} collapsed />)}
        </div>
      )}
    </>
  );
}
