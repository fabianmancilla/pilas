/**
 * Estructura de la ventana (F5.1): el menú y «Ahora» son paneles de orilla (src/ui/shell.css) y en medio
 * va la vista de la ruta: Inicio · Proyecto · Tarea · Rutinas · Ajustes. Pilas abre en Inicio; cerrar la
 * ventana la oculta en la bandeja (F1.11).
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Sidebar } from "./components/Sidebar";
import { Toolbar } from "./components/Toolbar";
import { CommandPalette } from "./components/CommandPalette";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { HomeView } from "./views/Home";
import { ActivityPanel } from "./views/NowPanel";
import { RunningPanel } from "./ui/work/Running";
import { ProjectSwitcher } from "./components/ProjectSwitcher";
import { ProjectView } from "./views/Project";
import { TaskView } from "./views/Task";
import { SettingsView } from "./views/Settings";
import { TeamView } from "./views/Team";
import { MemoryView } from "./views/Memory";
import { RoutinesView } from "./views/Routines";
import { closeNewProject, NewProjectView } from "./views/NewProject";
import { WelcomeView } from "./views/Welcome";
import { folderLeaf } from "./components/FolderChooser";
import { currentRoute, goBack, goForward, navigate, useRoute } from "./nav";
import { answerQuit, startWork, useWork } from "./work/store";
import { markBack } from "./work/away";
import { appInfo } from "./work/api";
import { listen } from "@tauri-apps/api/event";
import { queueAsk } from "./work/vistaAsk";
import { useModels } from "./work/catalog";
import { markOnboardingChecked, onboardingChecked, onboardingDismissed, shouldAutoOpen } from "./work/onboarding";
import { installFolderDrop, onFolderDrop, useDropping } from "./work/drop";
import { ACTIVE_STATES } from "./pi/runViews";
import { closeOverlay, installTooltips, isPanelOpen, notify, panelClasses, ToastHost, togglePanel, usePanels } from "./ui";
import { MAC } from "./ui/keys";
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

export default function App() {
  const route = useRoute();
  const error = useWork((s) => s.error);
  const ready = useWork((s) => s.ready);
  const quitAsk = useWork((s) => s.quitAsk);
  const returned = useWork((s) => s.returned);
  const runs = useWork((s) => s.runs);
  const panels = usePanels();
  const dropping = useDropping();
  const [palette, setPalette] = useState<Palette>(null);
  /** «En marcha»: lo que corre en todas las tareas (se abre en el pie del menú). */
  const [marcha, setMarcha] = useState(false);
  const [testInstance, setTestInstance] = useState(false);
  // Sin animar al abrir: los paneles aparecen ya en su lugar.
  const [settled, setSettled] = useState(false);
  const home = route.kind === "home";
  // La Tarea usa el mismo lugar de la orilla derecha para su «Contexto» (F5.3a): lo llena con un portal.
  const ctx = route.kind === "task";
  // La orilla derecha es «Actividad» en todas las vistas (en una tarea, con Contexto y Vista previa como pestañas).
  // Inicio ya es Actividad (su columna trae Corriendo · Entregó · Para hoy · Recientes): no lleva la orilla.
  // Las secciones del sistema (Equipo, Memoria, Rutinas, Ajustes) no llevan la orilla de Actividad: no trabajan ahí.
  const hasNow = !(route.kind === "home" || route.kind === "new-project" || route.kind === "welcome" || route.kind === "team" || route.kind === "memory" || route.kind === "routines" || route.kind === "settings");
  // Vistas que viven en su propio panel (ViewPanel, NewProject, Welcome): sin el margen ni el desplazamiento de `.main`.
  const flush = route.kind === "new-project" || route.kind === "team" || route.kind === "memory" || route.kind === "welcome" || route.kind === "project" || route.kind === "routines" || route.kind === "settings";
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

  const paletteOpen = !!palette;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => (p ? null : { mode: "now" }));
      } else if (mod && !e.shiftKey && (e.key.toLowerCase() === "b" || (MAC && e.code === "KeyB"))) {
        // Ctrl+B: el menú (completo o solo íconos); Ctrl+Alt+B: «Ahora» (en Inicio). En Mac, Opción cambia
        // la letra (⌥B = «∫»): ahí cuenta la tecla.
        e.preventDefault();
        if (!e.altKey) togglePanel("side");
        else if (document.getElementById("now-panel")) togglePanel("now");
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
      if (t && !t.closest(".nav-panel, .now-panel, .edge-handle, .palette-overlay, .toasts")) closeOverlay();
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

  // «Actividad» en la barra: cuenta lo que corre; en ámbar lo que te necesita (permiso, pregunta o falla).
  const now = useMemo(() => {
    const active = Object.values(runs).filter((e) => ACTIVE_STATES.has(e.run.state));
    const waiting = active.filter((e) => e.run.state === "needs_you").length + Object.values(runs).filter((e) => e.run.state === "failed").length;
    return { count: active.filter((e) => e.run.state !== "queued" && e.run.state !== "needs_you").length, waiting };
  }, [runs]);
  const sideOpen = isPanelOpen("side", panels);
  const nowOpen = isPanelOpen("now", panels);
  const nowTip = `${nowOpen ? "Ocultar" : "Mostrar"} la actividad${!ctx ? "" : " y el contexto"}${
    !nowOpen && now.count ? ` · ${[now.count - now.waiting > 0 && `${now.count - now.waiting} trabajando`, now.waiting > 0 && `${now.waiting} te necesita${now.waiting === 1 ? "" : "n"}`].filter(Boolean).join(", ")}` : ""
  }`;

  return (
    <div
      className={`app ${hasNow ? "has-now" : ""} ${panelClasses(panels, hasNow)} ${settled ? "" : "no-anim"}${dropping ? " is-dropping" : ""}${ctx && panels.nowW ? " has-preview" : ""}${MAC ? " is-mac" : ""}`}
      style={ctx && panels.nowW ? ({ "--now-w": `min(${panels.nowW}px, calc(100vw - var(--side-cur, var(--rail, 56px)) - 360px))` } as CSSProperties) : undefined}
    >
      <Toolbar
        testInstance={testInstance}
        sideOpen={sideOpen}
        now={hasNow ? { label: "Actividad", tip: nowTip, count: now.count, waiting: now.waiting } : null}
        onSearch={() => setPalette({ mode: "now" })}
      >
        <ProjectSwitcher />
      </Toolbar>
      <Sidebar onNewTask={() => setPalette({ mode: "now" })} running={marcha} onRunning={() => setMarcha((v) => !v)} />

      <main className={`main${home ? " main--home" : ""}${flush ? " main--flush" : ""}`}>
        {error && <div className="panel-error">No pude cargar el trabajo: {error}</div>}
        {ready && (
          <ErrorBoundary key={routeKey} name="vista">
            {route.kind === "home" && <HomeView />}
            {route.kind === "project" && <ProjectView id={route.id} tab={route.tab ?? "tasks"} />}
            {route.kind === "task" && <TaskView id={route.id} focus={route.focus} />}
            {route.kind === "settings" && <SettingsView section={route.section} />}
            {route.kind === "team" && <TeamView tab={route.tab} agent={route.agent} model={route.model} />}
            {route.kind === "memory" && <MemoryView tab={route.tab} scope={route.scope} note={route.note} bring={route.bring} teach={route.teach} />}
            {route.kind === "routines" && <RoutinesView id={route.id} prompt={route.prompt} projectId={route.projectId} />}
            {route.kind === "new-project" && <NewProjectView focus={route.focus} chosen={route.chosen} name={route.name} />}
            {route.kind === "welcome" && <WelcomeView />}
          </ErrorBoundary>
        )}
      </main>

      {/* La orilla solo existe donde tiene lugar (hasNow); sin ella no se renderiza ni apretada. */}
      {hasNow && !ctx && <ActivityPanel open={nowOpen} />}
      {ctx && (
        <aside className="panel now-panel ctx-panel" id="now-panel" aria-label="Actividad, contexto y vista previa" inert={!nowOpen}>
          {/* La tarea pone aquí sus pestañas (Actividad · Vista previa · Contexto) y lo de cada una (TaskSide.tsx). */}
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
      <ToastHost />
    </div>
  );
}
