/**
 * Menú (docs/UX-INICIO-Y-NAVEGACION.md §3 B y §10): vistas del sistema arriba (Inicio, General), la
 * sección Proyectos con su «+», y Rutinas y Ajustes aparte, con lo que corre y lo que te necesita en cada
 * uno. Es un panel de orilla que se recoge hasta sus íconos: ahí los proyectos se ven por sus iniciales y
 * los contadores pasan a la esquina del ícono.
 */
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { navigate, useRoute } from "../nav";
import { createProject, GENERAL, type Project } from "../work/api";
import { ACTIVE_STATES } from "../pi/runViews";
import { refreshProjects, turnsTitle, useWork, waitingTurns } from "../work/store";
import { closeOverlay, collapse, Counter, Icon, IconButton, notify, replay, type IconName } from "../ui";
import { toastError } from "./ui";

type Live = { working: boolean; attention: number };

/** Iniciales para la barra de íconos: «Viaje Oaxaca» → VO, «Mudanza a Puebla» → MP, «Pilas» → Pi. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => w.length > 2 || /\d/.test(w));
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  const w = words[0] ?? name.trim();
  return w.slice(0, 1).toUpperCase() + w.slice(1, 2).toLowerCase();
}

function NavLink({
  icon,
  label,
  current,
  live,
  onClick,
  tip,
  proj,
  extra,
}: {
  icon: IconName;
  label: string;
  current: boolean;
  live?: Live;
  onClick: () => void;
  tip?: string;
  proj?: boolean;
  extra?: React.ReactNode;
}) {
  const n = live?.attention ?? 0;
  const working = !!live?.working;
  return (
    <button
      type="button"
      className={`nav-link${proj ? " proj" : ""}`}
      aria-current={current ? "page" : undefined}
      title={tip ?? label}
      onClick={() => {
        closeOverlay();
        onClick();
      }}
    >
      <Icon name={icon} />
      {/* Las iniciales y el contador del riel repiten lo de al lado: los lectores de pantalla no los leen dos veces. */}
      {proj && (
        <span className="init" aria-hidden="true">
          {initials(label)}
        </span>
      )}
      <span className="label">{label}</span>
      {extra}
      {working && <span className="live" />}
      {n > 0 && <Counter value={n} />}
      {working && <span className="live rail-live" aria-hidden="true" />}
      {n > 0 && (
        <span className="counter rail-badge" aria-hidden="true">
          {n}
        </span>
      )}
    </button>
  );
}

/** Nuevo proyecto en dos pasos: «+» → nombre → Enter. La carpeta y el objetivo son opcionales. */
function NewProjectForm({ onDone }: { onDone: (p: Project | null) => void }) {
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [folder, setFolder] = useState("");
  const [more, setMore] = useState(false);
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
      className="newproj"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onDone(null);
        }
      }}
    >
      <input autoFocus aria-label="Nombre del proyecto" placeholder="Nombre del proyecto" value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
      {more ? (
        <>
          <input aria-label="Objetivo" placeholder="Objetivo (opcional)" value={goal} disabled={busy} onChange={(e) => setGoal(e.target.value)} />
          <input
            className="mono"
            aria-label="Carpeta"
            placeholder="Carpeta (opcional)"
            title="Una carpeta que ya existe (p. ej. un repositorio). Si la dejas vacía, Pilas crea ~/Pilas/<Nombre>."
            value={folder}
            disabled={busy}
            onChange={(e) => setFolder(e.target.value)}
          />
          <p className="hint">Enter crea · Esc cancela</p>
        </>
      ) : (
        <button type="button" className="more" onClick={() => setMore(true)}>
          Carpeta u objetivo…
        </button>
      )}
      {/* Enter en cualquier campo envía el formulario. */}
      <button type="submit" hidden />
    </form>
  );
}

export function Sidebar({ onNewTask, testInstance }: { onNewTask: () => void; testInstance: boolean }) {
  const route = useRoute();
  const projects = useWork((s) => s.projects);
  const runs = useWork((s) => s.runs);
  const inbox = useWork((s) => s.inbox);
  const pool = useWork((s) => s.pool);
  const routinesPaused = useWork((s) => s.routines.paused);
  // Proyecto de la tarea abierta, para resaltar su proyecto en el menú.
  const taskProject = useWork((s) => (route.kind === "task" ? (s.tasks[route.id]?.projectId ?? null) : null));
  const [adding, setAdding] = useState(false);
  const [listOpen, setListOpen] = useState(() => localStorage.getItem("pilas-proyectos") !== "0");
  const list = useRef<HTMLDivElement>(null);
  const created = useRef<string | null>(null);

  const live = useMemo(() => {
    const m: Record<string, Live> = {};
    const get = (id: string) => (m[id] ??= { working: false, attention: 0 });
    for (const e of Object.values(runs)) if (ACTIVE_STATES.has(e.run.state)) get(e.task.projectId).working = true;
    for (const i of inbox) get(i.projectId ?? GENERAL).attention++;
    return m;
  }, [runs, inbox]);
  const routineRunning = useMemo(() => Object.values(runs).some((e) => e.run.origin === "routine" && ACTIVE_STATES.has(e.run.state)), [runs]);

  // El proyecto recién creado se resalta un momento en su lugar.
  useLayoutEffect(() => {
    if (!created.current) return;
    const el = list.current?.querySelector<HTMLElement>(`[data-project="${created.current}"] > .nav-link`);
    if (el) {
      replay(el, "flash-bg");
      created.current = null;
    }
  }, [projects]);

  const isOn = (id: string) => (route.kind === "project" && route.id === id) || (route.kind === "task" && taskProject === id);
  const general = projects.find((p) => p.id === GENERAL);
  const others = projects.filter((p) => p.id !== GENERAL);
  const toggleList = async () => {
    const open = !listOpen;
    localStorage.setItem("pilas-proyectos", open ? "1" : "0");
    if (open) {
      setListOpen(true);
      requestAnimationFrame(() => list.current && void collapse(list.current, true));
    } else {
      if (list.current) await collapse(list.current, false);
      setListOpen(false);
    }
  };
  const waiting = waitingTurns(pool.turns);
  const poolText = [`${pool.active} trabajando · máx ${pool.maxActive}`, pool.queued > 0 && `${pool.queued} en cola`].filter(Boolean).join(" · ");

  return (
    <aside className="panel nav-panel" id="nav-panel" aria-label="Navegación">
      <div className="nav-top">
        <div className="nav-brand">
          <span>Pilas</span>
          <sup>π</sup>
          {testInstance && (
            <em className="test-tag" title="Instancia de prueba: base, memoria y skills aparte. Nada de lo que hagas aquí cambia tu Pilas.">
              PRUEBA
            </em>
          )}
        </div>
        <button type="button" className="newtask" title="Nueva tarea" data-kbd="Ctrl K" onClick={onNewTask}>
          <Icon name="plus" />
          <span>Nueva tarea</span>
          <kbd>Ctrl K</kbd>
        </button>
      </div>

      <div className="scroll">
        <nav className="nav" aria-label="Vistas">
          <NavLink icon="home" label="Inicio" current={route.kind === "home"} live={{ working: false, attention: inbox.length }} onClick={() => navigate({ kind: "home" })} />
          {general && (
            <NavLink icon="tray" label="General" tip="General: tareas sueltas" current={isOn(GENERAL)} live={live[GENERAL]} onClick={() => navigate({ kind: "project", id: GENERAL })} />
          )}
        </nav>
        <div className="nav-sec">
          <h3>Proyectos</h3>
          <IconButton
            icon="plus"
            label="Nuevo proyecto"
            onClick={() => {
              if (!listOpen) void toggleList();
              setAdding(true);
            }}
          />
          <IconButton icon="chev" label={listOpen ? "Ocultar proyectos" : "Mostrar proyectos"} aria-expanded={listOpen} onClick={() => void toggleList()} />
        </div>
        <div ref={list} className={`nav-projects${listOpen ? "" : " closed"}`}>
          {adding && (
            <NewProjectForm
              onDone={(p) => {
                setAdding(false);
                if (p) {
                  created.current = p.id;
                  notify(`Proyecto «${p.name}» creado.`);
                  closeOverlay();
                  navigate({ kind: "project", id: p.id });
                }
              }}
            />
          )}
          {others.map((p) => (
            <div key={p.id} data-project={p.id}>
              <NavLink proj icon="folder" label={p.name} tip={p.goal ? `${p.name}\n${p.goal}` : p.name} current={isOn(p.id)} live={live[p.id]} onClick={() => navigate({ kind: "project", id: p.id })} />
            </div>
          ))}
        </div>
      </div>

      <div className="nav-bottom">
        <NavLink
          icon="loop"
          label="Rutinas"
          tip={routinesPaused ? "Rutinas (en pausa: no corren a su hora)" : "Rutinas: lo que Pilas hace sola a su hora"}
          current={route.kind === "routines"}
          live={{ working: routineRunning, attention: 0 }}
          onClick={() => navigate({ kind: "routines" })}
          extra={routinesPaused ? <span className="paused-tag">en pausa</span> : undefined}
        />
        <NavLink icon="gear" label="Ajustes" tip="Ajustes: modelos, permisos, memoria y skills" current={route.kind === "settings"} onClick={() => navigate({ kind: "settings" })} />
        <div className="pool-meter" title={[`Hasta ${pool.maxActive} tareas trabajando a la vez (Ajustes)`, waiting > 0 && `${waiting} esperando turno`, turnsTitle(pool.turns)].filter(Boolean).join("\n")}>
          <span>{poolText}</span>
          <div className="meter">
            <i style={{ width: `${Math.min(100, (pool.active / Math.max(1, pool.maxActive)) * 100)}%` }} />
          </div>
        </div>
      </div>
    </aside>
  );
}
