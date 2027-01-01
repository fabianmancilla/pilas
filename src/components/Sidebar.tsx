/**
 * Menú (docs/DESIGN.md › Menú): tus conversaciones por proyecto, con de quién es el turno. Arriba General y
 * «Agregar proyecto»; luego los proyectos con tareas abiertas, el último que usaste primero (y dentro, igual);
 * al final los que no tienen ninguna y los cerrados. De cada uno, tres y «N más»; lo pendiente siempre se ve. Al pie, el banco (los
 * lugares para tareas a la vez) y las vistas del sistema. Es un panel de orilla que se recoge hasta sus
 * íconos: ahí cada proyecto se ve por sus iniciales, con lo que corre o te espera en la esquina.
 */
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { navigate, openBeside, useActiveTask, useBeside, useRoute } from "../nav";
import { GENERAL, listProjects, type Project } from "../work/api";
import { ACTIVE_STATES } from "../pi/runViews";
import { bumpTasks, unarchiveProjectNoted, useWork } from "../work/store";
import type { Conversations } from "../work/conversations";
import { steady, visibleConvs, type Conv, type ConvState, type MenuGroup } from "../work/menu";
import { closeOverlay, Counter, EdgeHandle, Empty, Filo, Icon, IconButton, notify, ThemeButton, useFlip, useMarker, type FiloState, type IconName } from "../ui";
import { BrandMark, BrandWord } from "../ui/Brand";
import { kbd, modKey } from "../ui/keys";
import { useMemoryReview } from "../work/memory";
import { useSkillsReview } from "../work/skills";
import { Bank } from "./Bank";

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
            title={`Reabrir «${p.name}»: vuelve al menú con sus tareas`}
            onClick={() =>
              void unarchiveProjectNoted(p.id)
                .then(() => notify(`«${p.name}» volvió al menú.`))
                .catch((e) => notify(String(e), { tone: "error" }))
            }
          >
            <Icon name="folder" small />
            <span className="label">{p.name}</span>
            <span className="act">Reabrir</span>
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

/** Una vista del sistema (Equipo, Memoria, Rutinas, Ajustes): ícono y nombre. */
function Tool({ icon, label, tip, current, onClick, waits = 0, extra, says }: { icon: IconName; label: string; tip: string; current: boolean; onClick: () => void; /** Cuántas cosas esperan que decidas ahí. */ waits?: number; /** Un ícono de cómo va, y lo que quiere decir. */ extra?: React.ReactNode; says?: string }) {
  return (
    <button type="button" className="nav-tool" aria-current={current ? "page" : undefined} title={tip} aria-label={waits ? `${label}: ${waits} por revisar` : says ? `${label}: ${says}` : label} onClick={() => (closeOverlay(), onClick())}>
      <Icon name={icon} />
      <span className="label">{label}</span>
      {waits > 0 && <Counter value={waits} tone="calm" title="Esperan que decidas" />}
      {extra}
    </button>
  );
}

const FILO: Record<ConvState, FiloState> = { turn: "turn", fail: "fail", work: "work", queue: "queue", new: "done", idle: "seen" };
const SAYS: Record<ConvState, string> = { turn: "tu turno", fail: "falló", work: "trabajando", queue: "en cola", new: "entregó y no la has visto", idle: "" };

function ConvRow({ c, current, beside }: { c: Conv; current: boolean; /** A la vista, junto a la que usas. */ beside: boolean }) {
  // Lo que te espera se abre en la decisión; lo que entregó, en la entrega.
  const focus = c.st === "turn" ? "need" : c.st === "fail" || c.st === "new" ? "delivery" : undefined;
  return (
    <button
      type="button"
      className={`conv-row is-${c.st}${c.quiet ? " is-quiet" : ""}${beside ? " is-beside" : ""}`}
      data-flip={c.task.id}
      data-conv={c.task.id}
      aria-current={current ? "page" : undefined}
      title={c.task.title}
      onClick={(e) => (closeOverlay(), modKey(e) ? openBeside(c.task.id, focus) : navigate({ kind: "task", id: c.task.id, focus }))}
    >
      <Filo st={FILO[c.st]} k={c.k} label={SAYS[c.st] || undefined} />
      <span className="conv-t">{c.task.title}</span>
      {c.note && <small>{c.note}</small>}
    </button>
  );
}

function ProjectGroup({ g, openId, besideId, current, writing, hold, onNew }: { g: MenuGroup; openId: string | null; besideId: string | null; current: boolean; /** Estás escribiendo una nueva aquí. */ writing: boolean; hold: boolean; onNew: (projectId: string) => void }) {
  const [all, setAll] = useState(false);
  const p = g.project;
  const order = useRef<string[]>([]);
  const next = visibleConvs(g.convs, all, openId);
  const rows = steady(order.current, next.shown, hold, (c) => c.task.id);
  useLayoutEffect(() => {
    order.current = rows.map((c) => c.task.id);
  });
  const ask = g.convs.filter((c) => c.st === "turn" || c.st === "fail").length;
  const working = g.convs.some((c) => c.st === "work");
  return (
    <section className={`pj-group${g.convs.length || writing ? "" : " is-empty"}`} data-project={p.id}>
      <div className="pj-gh" data-flip={`p:${p.id}`}>
        <button type="button" className="nav-link proj" aria-current={current ? "page" : undefined} title={p.goal ? `${p.name}\n${p.goal}` : p.name} onClick={() => (closeOverlay(), navigate({ kind: "project", id: p.id }))}>
          <span className="init" aria-hidden="true">
            {initials(p.name)}
          </span>
          <span className="label">{p.name}</span>
          {working && <span className="live rail-live" aria-hidden="true" />}
          {ask > 0 && (
            <span className="counter rail-badge" aria-hidden="true">
              {ask}
            </span>
          )}
        </button>
        <IconButton icon="plus" className="pj-gx" label={`Nueva tarea en ${p.name}`} onClick={() => onNew(p.id)} />
      </div>
      <div className="conv-rows">
        {writing && (
          <button type="button" className="conv-row is-new" aria-current="page" data-flip={`nueva:${p.id}`} onClick={() => onNew(p.id)}>
            <Icon name="plus" small />
            <span className="conv-t">Nueva tarea</span>
          </button>
        )}
        {rows.map((c) => (
          <ConvRow key={c.task.id} c={c} current={openId === c.task.id} beside={openId !== c.task.id && besideId === c.task.id} />
        ))}
        {(next.more > 0 || all) && (
          <button type="button" className="conv-more" data-flip={`mas:${p.id}`} aria-expanded={all} onClick={() => setAll((v) => !v)}>
            {all ? "Ver menos" : `${next.more} más`}
          </button>
        )}
      </div>
    </section>
  );
}

/** Una luz detrás del vidrio por cada tarea que trabaja y otra si algo te espera: se nota sin leer nada. */
function Glow({ working, waiting }: { working: number; waiting: boolean }) {
  return (
    <div className="glow" aria-hidden="true">
      {[0, 1, 2, 3].map((i) => (
        <i key={i} className={i < working ? "is-on" : undefined} />
      ))}
      <b className={waiting ? "is-on" : undefined} />
    </div>
  );
}

export function Sidebar({
  convs,
  testInstance,
  sideOpen,
  onNewTask,
  running,
  onRunning,
  onNext,
}: {
  convs: Conversations;
  /** Instancia de prueba: base, memoria y skills aparte. */
  testInstance: boolean;
  sideOpen: boolean;
  /** Con proyecto, una conversación nueva en él; sin decirlo, «Nueva tarea o buscar» (⌘K). */
  onNewTask: (projectId?: string) => void;
  /** «En marcha» abierta. */
  running: boolean;
  onRunning: () => void;
  /** Ir a la siguiente que te espera. */
  onNext: () => void;
}) {
  const ready = useWork((s) => s.ready);
  const error = useWork((s) => s.error);
  const route = useRoute();
  const projects = useWork((s) => s.projects);
  const runs = useWork((s) => s.runs);
  const routinesPaused = useWork((s) => s.routines.paused);
  const active = useWork((s) => s.pool.active);
  const list = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const known = useRef<Set<string> | null>(null);
  const [hold, setHold] = useState(false);
  const order = useRef<string[]>([]);
  const groups = steady(order.current, convs.groups, hold, (g) => g.project.id);
  useLayoutEffect(() => {
    order.current = groups.map((g) => g.project.id);
  });
  const openId = useActiveTask();
  // Con dos al lado, la otra.
  const pair = useBeside();
  const besideId = !pair.shown || route.kind !== "task" ? null : openId === pair.id ? route.id : pair.id;
  // La misma cuenta que «Tu turno» en Inicio: asuntos por atender (una conversación puede traer dos).
  const waiting = useWork((s) => s.inbox.filter((i) => i.kind !== "review" && !i.resolvedAt).length);
  const routineRunning = useMemo(() => Object.values(runs).some((e) => e.run.origin === "routine" && ACTIVE_STATES.has(e.run.state)), [runs]);
  const memoryReview = useMemoryReview();
  const skillsReview = useSkillsReview();
  useFlip(list, [groups.map((g) => `${g.project.id}:${g.convs.map((c) => `${c.task.id}${c.st === "idle" ? "" : "!"}`)}`).join(), hold], { ready: convs.ready });

  // Si la lista sigue abajo, lo dice una flecha: la orilla puede caer entre dos filas y parecer que ahí acaba.
  const end = useRef<HTMLElement>(null);
  useEffect(() => {
    const io = new IntersectionObserver((es) => scroll.current?.classList.toggle("has-more", !es[es.length - 1].isIntersecting), { root: scroll.current });
    io.observe(end.current!);
    return () => io.disconnect();
  }, []);

  // Un solo marcador viaja a lo elegido.
  useMarker(scroll, '.nav-link[aria-current="page"], .conv-row[aria-current="page"]');

  // Un proyecto que acaba de aparecer (lo creaste, abriste una carpeta o volvió de cerrados) queda a la vista;
  // `useFlip` lo resalta.
  useLayoutEffect(() => {
    const ids = new Set(projects.map((p) => p.id));
    const before = known.current;
    known.current = ids;
    if (!before?.size) return;
    for (const id of ids) if (!before.has(id)) list.current?.querySelector(`[data-project="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [projects]);
  // La conversación abierta queda a la vista en el menú (llegaste por un aviso, por ⌘J o con ⌘K).
  useEffect(() => {
    if (openId) list.current?.querySelector(`[data-conv="${CSS.escape(openId)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [openId]);

  return (
    <aside className="panel nav-panel" id="nav-panel" aria-label="Navegación">
      <Glow working={active} waiting={waiting > 0} />
      {/* La ventana se arrastra desde aquí (lo que no es botón); en macOS, los semáforos van al principio. */}
      <header className="nav-head" data-tauri-drag-region="deep">
        <div className="nav-brand">
          <BrandMark live={active > 0} />
          <BrandWord />
          {testInstance && (
            <em className="test-tag" title="Instancia de prueba: base, memoria y skills aparte. Nada de lo que hagas aquí cambia tu Pilas.">
              Prueba
            </em>
          )}
        </div>
        <ThemeButton />
        <EdgeHandle panel="side" controls="nav-panel" label="Menú" tip={sideOpen ? "Dejar solo los íconos" : "Mostrar el menú completo"} kbd="Ctrl B" />
      </header>
      <div className="nav-top">
        <button type="button" className="newtask" title="Nueva tarea o buscar" data-kbd="Ctrl K" onClick={() => onNewTask()}>
          <Icon name="plus" />
          <span>Nueva tarea o buscar</span>
          <kbd>{kbd("Ctrl K")}</kbd>
        </button>
      </div>

      <div
        ref={scroll}
        className="scroll nav-scroll"
        onPointerEnter={() => {
          list.current?.querySelectorAll("[data-flip]").forEach((e) => e.getAnimations().forEach((a) => a.finish()));
          setHold(true);
        }}
        onPointerLeave={() => setHold(false)}
      >
        <i className="ind" aria-hidden="true" />
        <nav className="nav" aria-label="Inicio">
          <button type="button" className="nav-link" aria-current={route.kind === "home" ? "page" : undefined} title="Inicio" onClick={() => (closeOverlay(), navigate({ kind: "home" }))}>
            <Icon name="home" />
            <span className="label">Inicio</span>
            {waiting > 0 && (
              <span className="counter rail-badge" aria-hidden="true">
                {waiting}
              </span>
            )}
          </button>
          {waiting > 0 && (
            <button type="button" className="nav-ask" title="Ir a la siguiente que te espera" data-kbd="Ctrl J" onClick={() => (closeOverlay(), onNext())}>
              {waiting} en tu turno
            </button>
          )}
        </nav>
        {convs.failed && (
          <div className="proj-empty">
            <Empty line error={convs.failed} onRetry={bumpTasks} />
          </div>
        )}
        <div ref={list} className="pj-groups" role="navigation" aria-label="Conversaciones por proyecto">
          {groups.map((g) => (
            <Fragment key={g.project.id}>
              <ProjectGroup g={g} openId={openId} besideId={besideId} current={route.kind === "project" && route.id === g.project.id} writing={route.kind === "new-task" && route.id === g.project.id} hold={hold} onNew={onNewTask} />
              {g.project.id === GENERAL && (
                <button type="button" className="nav-link add" data-flip="agregar" aria-current={route.kind === "new-project" ? "page" : undefined} title="Abrir una carpeta que ya tienes o empezar un proyecto nuevo" onClick={() => (closeOverlay(), navigate({ kind: "new-project", focus: "open" }))}>
                  <Icon name="folderPlus" />
                  <span className="label">Agregar proyecto</span>
                </button>
              )}
            </Fragment>
          ))}
        </div>
        {ready && !error && projects.length <= 1 && <p className="proj-empty">Cada proyecto trabaja en una carpeta: abre una que ya tengas o empieza uno nuevo.</p>}
        <ArchivedProjects projects={projects} />
        <i ref={end} className="nav-end" />
      </div>
      <i className="nav-more" aria-hidden="true">
        <Icon name="chev" small />
      </i>

      <Bank convs={convs.all} open={running} onOpen={onRunning} />
      <nav className="nav-tools" aria-label="Sistema">
        <Tool icon="agent" label="Equipo" tip="Equipo: los agentes y los modelos que hacen el trabajo" current={route.kind === "team"} onClick={() => navigate({ kind: "team" })} />
        <Tool
          icon="mem"
          label="Memoria"
          tip={memoryReview > 0 ? `Memoria: ${memoryReview} ${memoryReview === 1 ? "nota espera" : "notas esperan"} que decidas` : "Memoria: lo que Pilas sabe, de dónde lo sacó; corregir, enseñar, llevar y traer"}
          current={route.kind === "memory"}
          onClick={() => navigate({ kind: "memory" })}
          waits={memoryReview}
        />
        <Tool
          icon="steps"
          label="Skills"
          tip={skillsReview > 0 ? `Skills: ${skillsReview} ${skillsReview === 1 ? "propuesta espera" : "propuestas esperan"} que decidas` : "Skills: los procedimientos que Pilas sigue paso a paso"}
          current={route.kind === "skills"}
          onClick={() => navigate({ kind: "skills" })}
          waits={skillsReview}
        />
        <Tool
          icon="loop"
          label="Rutinas"
          tip={routinesPaused ? "Rutinas (en pausa: no corren a su hora)" : "Rutinas: lo que Pilas hace sola a su hora"}
          current={route.kind === "routines"}
          onClick={() => navigate({ kind: "routines" })}
          extra={routinesPaused ? <Icon name="clock" small /> : routineRunning ? <span className="live" /> : undefined}
          says={routinesPaused ? "en pausa" : routineRunning ? "corre una" : undefined}
        />
        <Tool icon="gear" label="Ajustes" tip="Ajustes: permisos, avisos y gasto" current={route.kind === "settings"} onClick={() => navigate({ kind: "settings" })} />
      </nav>
    </aside>
  );
}
