/**
 * Las vistas, cada una en su archivo: al abrir, Pilas solo trae Inicio. Las demás llegan al acercarte al menú o, sin prisa, un
 * momento después (`bringViews`): al navegar ya están y se montan en el mismo cuadro.
 *
 * Sin `React.lazy` ni Suspense: si el archivo no había llegado, React espera al menos 300 ms antes de enseñar la vista.
 */
import { createElement, useEffect, useLayoutEffect, useState, type FunctionComponent } from "react";
import { LostFile } from "../components/ErrorBoundary";
import type { SettingsSection } from "../nav";
import { Empty } from "../ui/Empty";

type View<P> = FunctionComponent<P> & { bring: () => Promise<unknown> };

/** Mientras llega, una vista deja su hoja puesta y, si tarda, lo dice; lo que flota no deja nada. */
const Sheet = () => (
  <div className="task lienzo" aria-busy="true">
    <Empty loading />
  </div>
);
const Nothing = () => null;

/** ⌘K todavía no llega: lo que tecleas no cae en la caja de atrás ni manda lo que tenía. */
function Hush({ onClose }: { onClose: () => void }) {
  useLayoutEffect(() => {
    const hush = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", hush, true);
    return () => window.removeEventListener("keydown", hush, true);
  }, [onClose]);
  return null;
}

/** `wait`: lo que se ve si aún no llega. */
function lazy<P extends object>(load: () => Promise<FunctionComponent<P>>, wait: FunctionComponent<P> = Sheet): View<P> {
  let ready: FunctionComponent<P> | undefined;
  const bring = () => load().then((c) => (ready = c));
  function Lazy(p: P) {
    const [C, set] = useState(() => ready);
    useEffect(() => {
      if (C) return;
      // Si no se pudo traer, lo dice quien cuida los errores de la vista, como con cualquier otra falla.
      const fail = (e: unknown) => (console.error(e), set(() => { throw new LostFile(); }));
      bring().then((c) => set(() => c), fail);
    }, [C]);
    return createElement(C ?? wait, p);
  }
  return Object.assign(Lazy, { bring });
}

export const TaskView = lazy(() => import("./Task").then((m) => m.TaskView));
export const ProjectView = lazy(() => import("./Project").then((m) => m.ProjectView));
export const NewTaskView = lazy(() => import("./NewTask").then((m) => m.NewTaskView));
export const TeamView = lazy(() => import("./Team").then((m) => m.TeamView));
export const MemoryView = lazy(() => import("./Memory").then((m) => m.MemoryView));
export const RoutinesView = lazy(() => import("./Routines").then((m) => m.RoutinesView));
export const SkillsView = lazy(() => import("./Skills").then((m) => m.SkillsView));
export const SettingsView = lazy<{ section?: SettingsSection }>(() => import("./Settings").then((m) => m.SettingsView));
export const NewProjectView = lazy(() => import("./NewProject").then((m) => m.NewProjectView));
export const WelcomeView = lazy(() => import("./Welcome").then((m) => m.WelcomeView));
export const CommandPalette = lazy(() => import("../components/CommandPalette").then((m) => m.CommandPalette), Hush);
export const RunningPanel = lazy(() => import("../ui/work/Running").then((m) => m.RunningPanel), Nothing);

/** ⌘K va primero: después de pedirla se escribe de corrido. Luego, de lo que más se abre a lo que menos. */
const VIEWS = [CommandPalette, TaskView, ProjectView, NewTaskView, TeamView, MemoryView, RoutinesView, SkillsView, SettingsView, NewProjectView, RunningPanel, WelcomeView];
let asked = false;
/** De una en una, para no juntar trabajo; la que falla o no llega no detiene a las demás. */
export async function bringViews() {
  if (asked) return;
  asked = true;
  for (const v of VIEWS) await Promise.race([v.bring().catch(() => undefined), new Promise((ok) => setTimeout(ok, 3000))]);
}
