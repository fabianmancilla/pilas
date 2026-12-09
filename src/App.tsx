/**
 * Estructura de la ventana (F1.6): barra superior (Ctrl+K, + Tarea), barra lateral con puntos
 * vivos y la vista de la ruta: Inicio · Proyecto (Tareas | Notas y skills) · Tarea · Ajustes.
 * Pilas abre en Inicio; cerrar la ventana la oculta en la bandeja (F1.11).
 */
import { useEffect, useRef, useState } from "react";
import { Sidebar } from "./components/Sidebar";
import { CommandPalette } from "./components/CommandPalette";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Toasts } from "./components/ui";
import { HomeView } from "./views/Home";
import { ProjectView } from "./views/Project";
import { TaskView } from "./views/Task";
import { SettingsView } from "./views/Settings";
import { RoutinesView } from "./views/Routines";
import { goBack, goForward, useRoute } from "./nav";
import { answerQuit, startWork, useWork } from "./work/store";
import { markBack } from "./work/away";
import { appInfo } from "./work/api";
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
  const [palette, setPalette] = useState<Palette>(null);
  const [testInstance, setTestInstance] = useState(false);
  // Atajo global (Ajustes › Pilas): Rust ya trajo la ventana al frente; abre la captura rápida.
  const capture = useWork((s) => s.capture);
  useEffect(() => {
    if (capture > 0) setPalette((p) => p ?? { mode: "now" });
  }, [capture]);

  useEffect(() => {
    void startWork();
    void appInfo()
      .then((i) => setTestInstance(i.test))
      .catch(() => undefined);
  }, []);

  // Volviste después de un buen rato (lo decide Rust con los eventos de la ventana): el resumen.
  useEffect(() => {
    if (returned) void markBack(returned.since);
  }, [returned]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => (p ? null : { mode: "now" }));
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
    window.addEventListener("keydown", onKey);
    window.addEventListener("mouseup", onMouse);
    window.addEventListener("dragover", stopFiles);
    window.addEventListener("drop", stopFiles);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mouseup", onMouse);
      window.removeEventListener("dragover", stopFiles);
      window.removeEventListener("drop", stopFiles);
    };
  }, []);

  const routeKey = "id" in route ? `${route.kind}:${route.id}` : route.kind;

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          Pilas<span>π</span>
          {testInstance && (
            <em className="test-chip" title="Instancia de prueba: base, memoria y skills aparte. Nada de lo que hagas aquí cambia tu Pilas.">
              PRUEBA
            </em>
          )}
        </div>
        <button className="omnibox" onClick={() => setPalette({ mode: "now" })} title="Captura rápida e ir a… (Ctrl+K)">
          <span>Buscar o crear…</span>
          <kbd>Ctrl K</kbd>
        </button>
        <div className="spacer" />
        <button className="primary" onClick={() => setPalette({ mode: "backlog" })} title="Agregar una tarea (Ctrl+K)">
          + Tarea
        </button>
      </header>

      <Sidebar />

      <main className="main">
        {error && <div className="panel-error">No pude cargar el trabajo: {error}</div>}
        {ready && (
          <ErrorBoundary key={routeKey} name="vista">
            {route.kind === "home" && <HomeView />}
            {route.kind === "project" && <ProjectView id={route.id} tab={route.tab ?? "tasks"} />}
            {route.kind === "task" && <TaskView id={route.id} />}
            {route.kind === "settings" && <SettingsView />}
            {route.kind === "routines" && <RoutinesView id={route.id} prompt={route.prompt} projectId={route.projectId} />}
          </ErrorBoundary>
        )}
      </main>

      {palette && <CommandPalette initialMode={palette.mode} onClose={() => setPalette(null)} />}
      {quitAsk && <QuitDialog active={quitAsk.active} />}
      <Toasts />
    </div>
  );
}
