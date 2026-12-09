/** Barra lateral: Inicio, General, proyectos con puntos vivos (● trabajando · número = te necesita), Rutinas y Ajustes. */
import { useMemo, useState } from "react";
import { navigate, useRoute } from "../nav";
import { createProject, GENERAL, type Project } from "../work/api";
import { ACTIVE_STATES } from "../pi/runViews";
import { refreshProjects, turnsTitle, useWork, waitingTurns } from "../work/store";
import { toastError } from "./ui";

type Live = { working: boolean; attention: number };

function NavItem({ label, active, live, onClick, title }: { label: string; active: boolean; live?: Live; onClick: () => void; title?: string }) {
  return (
    <button className={`nav-item ${active ? "active" : ""}`} onClick={onClick} title={title ?? label} aria-current={active ? "page" : undefined}>
      <span className="nav-label">{label}</span>
      {live?.working && <span className="live-dot" title="trabajando" />}
      {!!live?.attention && (
        <span className="badge" title={`${live.attention} te necesita${live.attention === 1 ? "" : "n"}`}>
          {live.attention}
        </span>
      )}
    </button>
  );
}

function NewProjectForm({ onDone }: { onDone: (p: Project | null) => void }) {
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  async function create() {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      const p = await createProject(name.trim(), goal.trim() || undefined, folder.trim() || undefined);
      await refreshProjects();
      onDone(p);
    } catch (e) {
      toastError(e);
      setBusy(false);
    }
  }
  return (
    <form
      className="new-project"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
      onKeyDown={(e) => e.key === "Escape" && onDone(null)}
    >
      <input autoFocus placeholder="Nombre (p. ej. Viaje Oaxaca)" value={name} onChange={(e) => setName(e.target.value)} />
      <input placeholder="Objetivo (opcional)" value={goal} onChange={(e) => setGoal(e.target.value)} />
      <input
        className="mono"
        placeholder="Carpeta (opcional)"
        title="Una carpeta que ya existe (p. ej. un repositorio). Si la dejas vacía, Pilas crea ~/Pilas/<Nombre>."
        value={folder}
        onChange={(e) => setFolder(e.target.value)}
      />
      <div className="row-actions">
        <button type="submit" className="primary" disabled={!name.trim() || busy}>
          Crear
        </button>
        <button type="button" onClick={() => onDone(null)}>
          Cancelar
        </button>
      </div>
    </form>
  );
}

export function Sidebar() {
  const route = useRoute();
  const projects = useWork((s) => s.projects);
  const runs = useWork((s) => s.runs);
  const inbox = useWork((s) => s.inbox);
  const pool = useWork((s) => s.pool);
  // Proyecto de la tarea abierta, para resaltar su proyecto en la barra.
  const taskProject = useWork((s) => (route.kind === "task" ? (s.tasks[route.id]?.projectId ?? null) : null));
  const [adding, setAdding] = useState(false);

  const live = useMemo(() => {
    const m: Record<string, Live> = {};
    const get = (id: string) => (m[id] ??= { working: false, attention: 0 });
    for (const e of Object.values(runs)) if (ACTIVE_STATES.has(e.run.state)) get(e.task.projectId).working = true;
    for (const i of inbox) if (i.projectId) get(i.projectId).attention++;
    return m;
  }, [runs, inbox]);

  // Rutinas: ● si alguna corre ahora; ⏸ si están en pausa desde la bandeja.
  const routineRunning = useMemo(() => Object.values(runs).some((e) => e.run.origin === "routine" && ACTIVE_STATES.has(e.run.state)), [runs]);
  const routinesPaused = useWork((s) => s.routines.paused);

  const isOn = (id: string) => (route.kind === "project" && route.id === id) || (route.kind === "task" && taskProject === id);
  const general = projects.find((p) => p.id === GENERAL);
  const others = projects.filter((p) => p.id !== GENERAL);

  return (
    <nav className="sidebar" aria-label="Navegación">
      <NavItem label="Inicio" active={route.kind === "home"} live={{ working: false, attention: inbox.length }} onClick={() => navigate({ kind: "home" })} />
      {general && <NavItem label="General" active={isOn(GENERAL)} live={live[GENERAL]} onClick={() => navigate({ kind: "project", id: GENERAL })} title="Tareas sueltas, sin proyecto" />}

      <div className="nav-section">Proyectos</div>
      {others.map((p) => (
        <NavItem key={p.id} label={p.name} active={isOn(p.id)} live={live[p.id]} onClick={() => navigate({ kind: "project", id: p.id })} title={p.goal || p.name} />
      ))}
      {adding ? (
        <NewProjectForm
          onDone={(p) => {
            setAdding(false);
            if (p) navigate({ kind: "project", id: p.id });
          }}
        />
      ) : (
        <button className="nav-add" onClick={() => setAdding(true)}>
          + Proyecto
        </button>
      )}

      <div className="nav-gap" />
      <NavItem
        label={routinesPaused ? "Rutinas ⏸" : "Rutinas"}
        active={route.kind === "routines"}
        live={{ working: routineRunning, attention: 0 }}
        onClick={() => navigate({ kind: "routines" })}
        title={routinesPaused ? "Rutinas (en pausa: no corren a su hora)" : "Lo que Pilas hace sola a su hora, aunque la ventana esté cerrada"}
      />

      <div className="nav-spacer" />
      <NavItem label="Ajustes" active={route.kind === "settings"} onClick={() => navigate({ kind: "settings" })} title="Modelos, permisos, memoria y skills globales; salir de Pilas" />
      <div className="nav-foot" title={[`Hasta ${pool.maxActive} trabajando a la vez (Ajustes)`, turnsTitle(pool.turns)].filter(Boolean).join(" · ")}>
        {pool.active > 0 ? `${pool.active} trabajando` : "nada trabajando"}
        {pool.queued > 0 && ` · ${pool.queued} en cola`}
        {waitingTurns(pool.turns) > 0 && ` · ${waitingTurns(pool.turns)} esperando turno`}
      </div>
    </nav>
  );
}
