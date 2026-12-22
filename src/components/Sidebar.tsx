/**
 * Menú (docs/UX-INICIO-Y-NAVEGACION.md §3 B y §10): vistas del sistema arriba (Inicio, General), la
 * sección Proyectos con su «+», y Rutinas y Ajustes aparte, con lo que corre y lo que te necesita en cada
 * uno. Es un panel de orilla que se recoge hasta sus íconos: ahí los proyectos se ven por sus iniciales y
 * los contadores pasan a la esquina del ícono. Debajo de los proyectos, siempre a la vista, las dos
 * maneras de empezar uno: «Abrir carpeta…» y «Proyecto nuevo» (las dos abren «Nuevo proyecto», §11).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { navigate, useRoute } from "../nav";
import { GENERAL, listProjects, type Project } from "../work/api";
import { ACTIVE_STATES } from "../pi/runViews";
import { archiveProjectNoted, turnsTitle, unarchiveProjectNoted, useWork, waitingTurns } from "../work/store";
import { closeOverlay, collapse, Counter, Icon, IconButton, notify, replay, type IconName } from "../ui";
import { kbd } from "../ui/keys";
import { useQuietCount } from "../ui/work/Running";
import { useMemoryReview } from "../work/memory";

type Live = { working: boolean; attention: number; /** «Qué hace ahora» bajo el nombre del proyecto (solo si algo corre ahí). */ what: string | null; need: boolean; n: number };


/** Los proyectos archivados, plegados al final de la lista: de aquí vuelven. */
function ArchivedProjects({ projects }: { projects: Project[] }) {
  const [archived, setArchived] = useState<Project[]>([]);
  const [open, setOpen] = useState(false);
  // Se vuelven a pedir cuando cambia la lista de activos (archivar o desarchivar mueve uno de lado).
  useEffect(() => {
    let alive = true;
    void listProjects(true)
      .then((all) => alive && setArchived(all.filter((p) => p.archivedAt).sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [projects]);
  if (!archived.length) return null;
  return (
    <div className="proj-archived">
      <button type="button" className="proj-archived-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name="chev" small className="chev" />
        <span>Cerrados</span>
        <span className="n">{archived.length}</span>
      </button>
      {open &&
        archived.map((p) => (
          <button
            key={p.id}
            type="button"
            className="proj-archived-row"
            title={`Desarchivar «${p.name}»: vuelve a Proyectos con sus tareas`}
            onClick={() =>
              void unarchiveProjectNoted(p.id)
                .then(() => notify(`«${p.name}» volvió a Proyectos.`))
                .catch((e) => notify(String(e), { tone: "error" }))
            }
          >
            <Icon name="folder" small />
            <span className="label">{p.name}</span>
            <span className="act">Desarchivar</span>
          </button>
        ))}
    </div>
  );
}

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
  add,
  extra,
}: {
  icon: IconName;
  label: string;
  current: boolean;
  live?: Live;
  onClick: () => void;
  tip?: string;
  proj?: boolean;
  /** Una acción para empezar algo («Abrir carpeta…»), no un lugar: más tenue. */
  add?: boolean;
  extra?: React.ReactNode;
}) {
  const n = live?.attention ?? 0;
  const working = !!live?.working;
  const what = live?.what ?? null;
  return (
    <button
      type="button"
      className={`nav-link${proj ? " proj" : ""}${add ? " add" : ""}${what ? " has-what" : ""}`}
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
      <span className="nav-txt">
        <span className="label">{label}</span>
        {what && (
          <span className={`now-what${live?.need ? " is-need" : ""}`} aria-live="polite">
            {what}
          </span>
        )}
      </span>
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

export function Sidebar({ onNewTask, running, onRunning }: { onNewTask: () => void; /** «En marcha» abierta. */ running: boolean; onRunning: () => void }) {
  const route = useRoute();
  const projects = useWork((s) => s.projects);
  const runs = useWork((s) => s.runs);
  const inbox = useWork((s) => s.inbox);
  // Lo que Inicio muestra: los avisos abiertos que no son «para revisar» (un turno terminado es una entrega).
  const shown = useMemo(() => inbox.filter((i) => i.kind !== "review"), [inbox]);
  const pool = useWork((s) => s.pool);
  const routinesPaused = useWork((s) => s.routines.paused);
  // Proyecto de la tarea abierta, para resaltar su proyecto en el menú.
  const taskProject = useWork((s) => (route.kind === "task" ? (s.tasks[route.id]?.projectId ?? null) : null));
  const [listOpen, setListOpen] = useState(() => localStorage.getItem("pilas-proyectos") !== "0");
  const list = useRef<HTMLDivElement>(null);
  const known = useRef<Set<string> | null>(null);

  const live = useMemo(() => {
    const m: Record<string, Live> = {};
    const get = (id: string) => (m[id] ??= { working: false, attention: 0, what: null, need: false, n: 0 });
    for (const e of Object.values(runs)) {
      if (!ACTIVE_STATES.has(e.run.state)) continue;
      const l = get(e.task.projectId);
      l.working = true;
      if (e.run.state === "needs_you") l.need = true;
      else if (e.run.state !== "queued" && e.run.state !== "waiting") {
        l.n++;
        l.what ??= e.run.activity ?? null;
      }
    }
    for (const v of Object.values(m)) v.what = v.need ? "te necesita" : v.n > 1 ? `${v.n} trabajando` : v.n === 1 ? (v.what ?? "trabajando") : null;
    for (const i of shown) get(i.projectId ?? GENERAL).attention++;
    return m;
  }, [runs, shown]);
  const routineRunning = useMemo(() => Object.values(runs).some((e) => e.run.origin === "routine" && ACTIVE_STATES.has(e.run.state)), [runs]);

  // Un proyecto que acaba de aparecer (lo creaste, abriste una carpeta o volvió de archivados) se
  // resalta un momento en su lugar.
  useLayoutEffect(() => {
    const ids = new Set(projects.map((p) => p.id));
    const before = known.current;
    known.current = ids;
    if (!before) return;
    for (const id of ids) {
      if (before.has(id)) continue;
      const el = list.current?.querySelector<HTMLElement>(`[data-project="${id}"] > .nav-link`);
      if (el) replay(el, "flash-bg");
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
  const memoryReview = useMemoryReview();
  const quiet = useQuietCount();
  // Cuenta tareas, no subagentes: esos van en «En marcha».
  const poolText = [`${pool.active} de ${pool.maxActive} tareas`, pool.queued > 0 && `${pool.queued} en cola`].filter(Boolean).join(" · ");

  return (
    <aside className="panel nav-panel" id="nav-panel" aria-label="Navegación">
      <div className="nav-top">
        <button type="button" className="newtask" title="Nueva tarea" data-kbd="Ctrl K" onClick={onNewTask}>
          <Icon name="plus" />
          <span>Nueva tarea</span>
          <kbd>{kbd("Ctrl K")}</kbd>
        </button>
      </div>

      <div className="scroll">
        <nav className="nav" aria-label="Vistas">
          <NavLink icon="home" label="Inicio" current={route.kind === "home"} live={{ working: false, attention: shown.length, what: null, need: false, n: 0 }} onClick={() => navigate({ kind: "home" })} />
          {general && (
            <NavLink icon="tray" label="General" tip="General: tareas sueltas" current={isOn(GENERAL)} live={live[GENERAL]} onClick={() => navigate({ kind: "project", id: GENERAL })} />
          )}
        </nav>
        <div className="nav-sec">
          <h3>Proyectos</h3>
          <IconButton icon="plus" label="Abrir una carpeta o crear un proyecto" onClick={() => navigate({ kind: "new-project", focus: "new" })} />
          <IconButton icon="chev" label={listOpen ? "Ocultar proyectos" : "Mostrar proyectos"} aria-expanded={listOpen} onClick={() => void toggleList()} />
        </div>
        <div ref={list} className={`nav-projects${listOpen ? "" : " closed"}`}>
          {others.map((p) => (
            <div key={p.id} data-project={p.id} className="proj-row">
<div className="nav-item">
                              <NavLink proj icon="folder" label={p.name} tip={p.goal ? `${p.name}\n${p.goal}` : p.name} current={isOn(p.id)} live={live[p.id]} onClick={() => navigate({ kind: "project", id: p.id })} />
                <button type="button" className="nav-x" title="Cerrar el proyecto (vuelve desde Cerrados o con el conmutador de la barra)" aria-label={`Cerrar el proyecto ${p.name}`} onClick={(e) => { e.stopPropagation(); void archiveProjectNoted(p); }}>
                  <Icon name="check" small />
                </button>
              </div>
            </div>
          ))}
          <ArchivedProjects projects={projects} />
        </div>
        <div className="proj-add">
          {others.length === 0 && <p className="proj-empty">Cada proyecto trabaja en una carpeta: abre una que ya tengas o empieza uno nuevo.</p>}
          <NavLink
            add
            icon="folderOpen"
            label="Abrir carpeta…"
            tip="Abrir una carpeta que ya tienes"
            current={route.kind === "new-project" && route.focus !== "new"}
            onClick={() => navigate({ kind: "new-project", focus: "open" })}
          />
          <NavLink
            add
            icon="folderPlus"
            label="Proyecto nuevo"
            tip="Proyecto nuevo, con su propia carpeta"
            current={route.kind === "new-project" && route.focus === "new"}
            onClick={() => navigate({ kind: "new-project", focus: "new" })}
          />
        </div>
      </div>

      <div className="nav-bottom">
        <NavLink icon="agent" label="Equipo" tip="Equipo: los agentes y los modelos que hacen el trabajo" current={route.kind === "team"} onClick={() => navigate({ kind: "team" })} />
        <NavLink
          icon="mem"
          label="Memoria"
          tip={memoryReview > 0 ? `Memoria: ${memoryReview} ${memoryReview === 1 ? "nota espera" : "notas esperan"} que decidas` : "Memoria: lo que Pilas sabe, de dónde lo sacó; corregir, enseñar, llevar y traer"}
          current={route.kind === "memory"}
          onClick={() => navigate({ kind: "memory" })}
          extra={memoryReview > 0 ? <Counter value={memoryReview} tone="calm" title="Esperan que decidas" /> : undefined}
        />
        <NavLink
          icon="loop"
          label="Rutinas"
          tip={routinesPaused ? "Rutinas (en pausa: no corren a su hora)" : "Rutinas: lo que Pilas hace sola a su hora"}
          current={route.kind === "routines"}
          live={{ working: routineRunning, attention: 0, what: null, need: false, n: 0 }}
          onClick={() => navigate({ kind: "routines" })}
          extra={routinesPaused ? <span className="paused-tag">en pausa</span> : undefined}
        />
        <NavLink icon="gear" label="Ajustes" tip="Ajustes: modelos, permisos y skills" current={route.kind === "settings"} onClick={() => navigate({ kind: "settings" })} />
        <button
          type="button"
          className={`pool-meter${quiet ? " is-quiet" : ""}`}
          aria-expanded={running}
          onClick={onRunning}
          title={["Ver todo lo que corre y detenerlo", `Hasta ${pool.maxActive} tareas trabajando a la vez (Ajustes)`, waiting > 0 && `${waiting} esperando turno`, turnsTitle(pool.turns)].filter(Boolean).join("\n")}
        >
          <span>{poolText}</span>
          <div className="meter">
            <i style={{ width: `${Math.min(100, (pool.active / Math.max(1, pool.maxActive)) * 100)}%` }} />
          </div>
          {quiet > 0 && <Counter value={quiet} title={quiet === 1 ? "1 subagente sin novedad" : `${quiet} subagentes sin novedad`} />}
        </button>
      </div>
    </aside>
  );
}
