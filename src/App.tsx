/**
 * Estructura de la ventana (F1.6): barra superior (Ctrl+K, + Tarea), barra lateral con puntos
 * vivos y la vista de la ruta: Inicio · Proyecto › Tareas · Tarea. Pilas abre en Inicio.
 */
import { useEffect, useState } from "react";
import { Sidebar } from "./components/Sidebar";
import { CommandPalette } from "./components/CommandPalette";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Toasts } from "./components/ui";
import { HomeView } from "./views/Home";
import { ProjectView } from "./views/Project";
import { TaskView } from "./views/Task";
import { goBack, goForward, useRoute } from "./nav";
import { startWork, useWork } from "./work/store";
import "./App.css";

type Palette = { mode: "now" | "backlog" } | null;

export default function App() {
  const route = useRoute();
  const error = useWork((s) => s.error);
  const ready = useWork((s) => s.ready);
  const [palette, setPalette] = useState<Palette>(null);

  useEffect(() => {
    void startWork();
  }, []);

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

  const routeKey = route.kind === "home" ? "home" : `${route.kind}:${route.id}`;

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          Pilas<span>π</span>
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
            {route.kind === "project" && <ProjectView id={route.id} />}
            {route.kind === "task" && <TaskView id={route.id} />}
          </ErrorBoundary>
        )}
      </main>

      {palette && <CommandPalette initialMode={palette.mode} onClose={() => setPalette(null)} />}
      <Toasts />
    </div>
  );
}
