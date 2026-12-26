/**
 * Estructura de la ventana: el menú (tus conversaciones por proyecto) y, en una conversación, su Ficha son
 * paneles de orilla (src/ui/shell.css); en medio va la vista de la ruta: Inicio · Proyecto · Tarea · Rutinas ·
 * Ajustes. Pilas abre en Inicio; cerrar la
 * ventana la oculta en la bandeja (F1.11).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Sidebar } from "./components/Sidebar";
import { CommandPalette } from "./components/CommandPalette";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { HomeView } from "./views/Home";
import { RunningPanel } from "./ui/work/Running";
import { ProjectView } from "./views/Project";
import { TaskView } from "./views/Task";
import { SettingsView } from "./views/Settings";
import { TeamView } from "./views/Team";
import { MemoryView } from "./views/Memory";
import { RoutinesView } from "./views/Routines";
import { SkillsView } from "./views/Skills";
import { closeNewProject, NewProjectView } from "./views/NewProject";
import { NewTaskView } from "./views/NewTask";
import { WelcomeView } from "./views/Welcome";
import { folderLeaf } from "./components/FolderChooser";
import { activeTask, currentRoute, focusPane, goBack, goForward, navigate, noteBesideShown, pressPane, useBeside, useRoute, type Pane, type Route } from "./nav";
import { answerQuit, startWork, useWork } from "./work/store";
import { markBack } from "./work/away";
import { appInfo } from "./work/api";
import { listen } from "@tauri-apps/api/event";
import { queueAsk } from "./work/vistaAsk";
import { useModels } from "./work/catalog";
import { useConversations } from "./work/conversations";
import { nextWaiting, type Conv } from "./work/menu";
import { useAutoClose } from "./work/useAutoClose";
import { markOnboardingChecked, onboardingChecked, onboardingDismissed, shouldAutoOpen } from "./work/onboarding";
import { installFolderDrop, onFolderDrop, useDropping } from "./work/drop";
import { closeOverlay, installTooltips, isPanelOpen, notify, panelClasses, ToastHost, togglePanel, usePanels } from "./ui";
import { GlassCanvas } from "./ui/GlassCanvas";
import { MAC } from "./ui/keys";
import { ShortcutHost } from "./ui/ShortcutSheet";
import { setPair } from "./ui/panels";
import "./App.css";

type Palette = { mode: "now" | "backlog" } | null;

/** «¿Salir de Pilas?» cuando algo trabaja (lo pide Rust: bandeja › Salir o `pilas --salir`). */
function QuitDialog({ active }: { active: number }) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && answerQuit(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const tareas = active === 1 ? "1 tarea está trabajando" : `${active} tareas están trabajando`;
  return (
    <div className="palette-overlay" onMouseDown={() => answerQuit(false)}>
      <div className="dialog" role="alertdialog" aria-labelledby="quit-title" onMouseDown={(e) => e.stopPropagation()}>
        <h2 id="quit-title">¿Salir de Pilas?</h2>
        <p>
          {tareas}. Si sales se detiene{active === 1 ? "" : "n"}; podrás continuar después escribiéndole{active === 1 ? "" : "s"}.
        </p>
        <p className="muted small">Para que terminen, solo cierra la ventana: Pilas sigue en la bandeja, junto al reloj.</p>
        <div className="dialog-actions">
          <button ref={cancel} onClick={() => answerQuit(false)}>
            Seguir trabajando
          </button>
          <button className="danger" onClick={() => answerQuit(true)}>
            Salir y detener
          </button>
        </div>
      </div>
    </div>
  );
}

/** Menos de esto (px) y dos conversaciones no se leen: se ve solo la que usas. */
const PAIR_MIN = 840;

/** Una conversación con su encabezado. Lo que tocas o enfocas la vuelve la que usas. */
function ConvPane({ pane, on, id, focus, others }: { pane: Pane; on: boolean; id: string; focus?: Extract<Route, { kind: "task" }>["focus"]; others: Conv[] }) {
  return (
    <section className={`pane${on ? " is-on" : ""}`} onPointerDownCapture={() => pressPane(pane)} onFocusCapture={() => focusPane(pane)}>
      {/* El encabezado lo llena Task.tsx con un portal y flota, esmerilado, sobre ella. */}
      <header className="cab-bar" id={`tb-slot-${pane}`} data-tauri-drag-region="deep" />
      <ErrorBoundary name="vista">
        <TaskView id={id} focus={focus} pane={pane} on={on} others={others} />
      </ErrorBoundary>
    </section>
  );
}

export default function App() {
  const route = useRoute();
  const error = useWork((s) => s.error);
  const ready = useWork((s) => s.ready);
  const quitAsk = useWork((s) => s.quitAsk);
  const returned = useWork((s) => s.returned);
  const panels = usePanels();
  const dropping = useDropping();
  const [palette, setPalette] = useState<Palette>(null);
  /** «En marcha»: lo que corre en todas las tareas (se abre en el pie del menú). */
  const [marcha, setMarcha] = useState(false);
  const [testInstance, setTestInstance] = useState(false);
  // Sin animar al abrir: los paneles aparecen ya en su lugar.
  const [settled, setSettled] = useState(false);
  // La orilla derecha solo existe en una conversación (su Ficha o «Artifacts»): la llena la tarea con un portal.
  const ctx = route.kind === "task";
  // Dos conversaciones al lado (nav.ts): si no caben, se ve la que usas y la otra espera a que haya lugar.
  const beside = useBeside();
  const main = useRef<HTMLElement>(null);
  const [room, setRoom] = useState(false);
  useLayoutEffect(() => {
    const el = main.current;
    if (!el) return;
    const measure = () => setRoom(el.clientWidth >= PAIR_MIN);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const second = route.kind === "task" && beside.id !== route.id ? beside.id : null;
  const pair = !!second && room;
  const left = !second || pair || beside.on === "main";
  const right = !!second && (pair || beside.on === "beside");
  useEffect(() => noteBesideShown(right), [right]);
  useEffect(() => setPair(!!second), [second]);
  // Atajo global (Ajustes › Pilas): Rust ya trajo la ventana al frente; abre la captura rápida.
  const capture = useWork((s) => s.capture);
  useEffect(() => {
    if (capture > 0) setPalette((p) => p ?? { mode: "now" });
  }, [capture]);

  // Lo que pides desde una «ventana aparte» de la vista previa va a tu mensaje en esa tarea (work/vistaAsk.ts).
  useEffect(() => {
    let off: (() => void) | undefined;
    let gone = false;
    void listen<{ taskId: string; text: string }>("vista-ask", (e) => {
      queueAsk(e.payload.taskId, e.payload.text);
      if (currentRoute().kind !== "task" || (currentRoute() as { id?: string }).id !== e.payload.taskId) navigate({ kind: "task", id: e.payload.taskId });
    }).then((u) => (gone ? u() : (off = u)));
    return () => {
      gone = true;
      off?.();
    };
  }, []);

  useEffect(() => {
    void startWork();
    void appInfo()
      .then((i) => setTestInstance(i.test))
      .catch(() => undefined);
    const off = installTooltips();
    // Soltar algo del Explorador sobre la ventana. Si ninguna vista espera una carpeta (la del proyecto
    // que estás cambiando, «Nuevo proyecto» ya abierta), se abre «Nuevo proyecto» con ella.
    const offDrop = installFolderDrop();
    const offDefault = onFolderDrop(({ folders, files }) => {
      if (!folders.length) {
        notify(`${files === 1 ? "Eso es un archivo" : "Eso son archivos"}: suelta una carpeta para abrirla como proyecto.`);
        return;
      }
      if (folders.length > 1) notify(`Elegí «${folderLeaf(folders[0])}»: suelta una carpeta a la vez.`);
      closeOverlay();
      navigate({ kind: "new-project", focus: "open", chosen: folders[0] });
    });
    const raf = requestAnimationFrame(() => requestAnimationFrame(() => setSettled(true)));
    return () => {
      off();
      offDrop();
      offDefault();
      cancelAnimationFrame(raf);
    };
  }, []);

  // Primera vez: sin ningún modelo de Pi, al arrancar se abre el asistente (una vez por arranque; work/onboarding.ts).
  const catalog = useModels();
  useEffect(() => {
    if (!ready || !catalog || onboardingChecked()) return;
    const open = shouldAutoOpen(catalog, currentRoute().kind, { dismissed: onboardingDismissed(), checked: false });
    markOnboardingChecked();
    if (open) navigate({ kind: "welcome" });
  }, [ready, catalog]);

  // Volviste después de un buen rato (lo decide Rust con los eventos de la ventana): el resumen.
  useEffect(() => {
    if (returned) void markBack(returned.since);
  }, [returned]);

  const routeKey = "id" in route ? `${route.kind}:${route.id}` : route.kind;
  // Ventana angosta: elegir otra vista recoge el panel que salió encima.
  useEffect(() => {
    closeOverlay();
  }, [routeKey]);

  const convs = useConversations();
  useAutoClose(convs.all, ready && convs.ready, [route.kind === "task" ? route.id : null, beside.id]);
  const goNext = useRef(() => undefined as void);
  goNext.current = () => {
    const next = nextWaiting(convs.groups, activeTask());
    if (next) navigate({ kind: "task", id: next.task.id, focus: next.st === "fail" ? "delivery" : "need" });
    else notify(convs.all.some((c) => c.st === "turn" || c.st === "fail") ? "Es la única que te espera." : "Nada te espera.");
  };
  const onNext = useCallback(() => goNext.current(), []);
  // Sin proyecto, «Nueva tarea o buscar» (⌘K). El «+» de un proyecto abre ahí una conversación nueva.
  const newTask = useCallback((projectId?: string) => {
    if (!projectId) return setPalette({ mode: "now" });
    closeOverlay();
    navigate({ kind: "new-task", id: projectId });
    // Si ya estabas en ella, el cursor vuelve a su caja.
    document.querySelector<HTMLElement>(".compose textarea")?.focus({ preventScroll: true });
  }, []);

  const paletteOpen = !!palette;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => (p ? null : { mode: "now" }));
      } else if (mod && !e.shiftKey && (e.key.toLowerCase() === "b" || (MAC && e.code === "KeyB"))) {
        // Ctrl+B: el menú (completo o solo íconos); Ctrl+Alt+B: la Ficha (en una conversación). En Mac, Opción cambia
        // la letra (⌥B = «∫»): ahí cuenta la tecla.
        e.preventDefault();
        if (!e.altKey) togglePanel("side");
        else if (document.getElementById("now-panel")) togglePanel("now");
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "j") {
        // Ctrl+J: la siguiente que te espera (otra vez: la que sigue).
        e.preventDefault();
        goNext.current();
      } else if (mod && !e.shiftKey && !e.altKey && (e.key === "1" || e.key === "2") && document.querySelector(".panes.is-pair")) {
        // Ctrl+1 y Ctrl+2: a la caja de la izquierda o de la derecha.
        e.preventDefault();
        document.querySelectorAll<HTMLElement>(".panes > .pane")[Number(e.key) - 1]?.querySelector<HTMLElement>(".compose textarea")?.focus({ preventScroll: true });
      } else if (e.key === "Escape" && !paletteOpen) {
        const p = closeOverlay();
        if (p) document.getElementById(`handle-${p}`)?.focus({ preventScroll: true });
        // «Nuevo proyecto» es una vista, no un diálogo, pero Esc la cierra igual (fuera de los campos).
        else if (!e.defaultPrevented && currentRoute().kind === "new-project" && !(e.target as Element | null)?.closest?.("input, textarea, select")) closeNewProject();
      } else if (e.altKey && e.key === "ArrowLeft") {
        e.preventDefault();
        goBack();
      } else if (e.altKey && e.key === "ArrowRight") {
        e.preventDefault();
        goForward();
      }
    };
    // Botones laterales del ratón: atrás / adelante.
    const onMouse = (e: MouseEvent) => {
      if (e.button === 3) goBack();
      if (e.button === 4) goForward();
    };
    // Un archivo soltado fuera de una zona no debe hacer que la ventana navegue a él.
    const stopFiles = (e: DragEvent) => {
      if (!e.defaultPrevented && e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    // Ventana angosta: un clic afuera del panel que salió lo recoge.
    const away = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t && !t.closest(".nav-panel, .now-panel, .edge-handle, [data-edge], .palette-overlay, .toasts")) closeOverlay();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mouseup", onMouse);
    window.addEventListener("dragover", stopFiles);
    window.addEventListener("drop", stopFiles);
    window.addEventListener("pointerdown", away);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mouseup", onMouse);
      window.removeEventListener("dragover", stopFiles);
      window.removeEventListener("drop", stopFiles);
      window.removeEventListener("pointerdown", away);
    };
  }, [paletteOpen]);

  const sideOpen = isPanelOpen("side", panels);
  const nowOpen = isPanelOpen("now", panels);

  return (
    <div
      className={`app ${ctx ? "has-now" : ""} ${panelClasses(panels, ctx)} ${settled ? "" : "no-anim"}${dropping ? " is-dropping" : ""}${ctx && panels.nowW ? " has-preview" : ""}${MAC ? " is-mac" : ""}`}
      style={ctx && panels.nowW ? ({ "--now-w": `min(${panels.nowW}px, calc(100vw - var(--side-cur, var(--rail, 56px)) - 4 * var(--gap) - 350px))` } as CSSProperties) : undefined}
    >
      <GlassCanvas />
      {/* La orilla de arriba también arrastra la ventana. */}
      <div className="drag-edge" data-tauri-drag-region aria-hidden="true" />
      <Sidebar convs={convs} testInstance={testInstance} sideOpen={sideOpen} onNewTask={newTask} running={marcha} onRunning={() => setMarcha((v) => !v)} onNext={onNext} />

      <main className="main" ref={main}>
        {error && <div className="panel-error">No pude cargar el trabajo: {error}</div>}
        {ready && route.kind === "task" && (
          <div className={`panes${pair ? " is-pair" : ""}`}>
            {left && <ConvPane key={route.id} pane="main" on={!right || beside.on === "main"} id={route.id} focus={route.focus} others={convs.all} />}
            {right && <ConvPane key={second} pane="beside" on={!left || beside.on === "beside"} id={second!} focus={beside.focus} others={convs.all} />}
          </div>
        )}
        {ready && route.kind !== "task" && (
          <ErrorBoundary key={routeKey} name="vista">
            {route.kind === "home" && <HomeView convs={convs} />}
            {route.kind === "project" && <ProjectView id={route.id} tab={route.tab ?? "tasks"} />}
            {route.kind === "settings" && <SettingsView section={route.section} />}
            {route.kind === "team" && <TeamView tab={route.tab} agent={route.agent} model={route.model} />}
            {route.kind === "memory" && <MemoryView tab={route.tab} scope={route.scope} note={route.note} bring={route.bring} teach={route.teach} />}
            {route.kind === "skills" && <SkillsView tab={route.tab} />}
            {route.kind === "routines" && <RoutinesView id={route.id} prompt={route.prompt} projectId={route.projectId} />}
            {route.kind === "new-task" && <NewTaskView projectId={route.id} />}
            {route.kind === "new-project" && <NewProjectView focus={route.focus} chosen={route.chosen} name={route.name} />}
            {route.kind === "welcome" && <WelcomeView />}
          </ErrorBoundary>
        )}
      </main>

      {ctx && (
        <aside className="panel now-panel ctx-panel" id="now-panel" aria-label="Ficha y Artifacts" inert={!nowOpen}>
          <div className="side-slot" id="ctx-slot" />
        </aside>
      )}

      {palette && <CommandPalette initialMode={palette.mode} onClose={() => setPalette(null)} />}
      {marcha && (
        <ErrorBoundary name="En marcha">
          <RunningPanel onClose={() => setMarcha(false)} />
        </ErrorBoundary>
      )}
      {quitAsk && <QuitDialog active={quitAsk.active} />}
      <ShortcutHost />
      <ToastHost />
    </div>
  );
}
