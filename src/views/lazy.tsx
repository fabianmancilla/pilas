/**
 * Las vistas, cada una en su archivo: al abrir, Pilas solo trae Inicio. Las demás llegan al acercarte al menú o, sin prisa, un
 * momento después (`bringViews`): al navegar ya están y se montan en el mismo cuadro.
 *
 * Sin `React.lazy` ni Suspense: si el archivo no había llegado, React espera al menos 300 ms antes de enseñar la vista.
 */
import { createElement, useEffect, useState, type FunctionComponent, type ReactNode } from "react";
import type { SettingsSection } from "../nav";

type View<P> = FunctionComponent<P> & { bring: () => Promise<unknown> };

/** `wait`: lo que se ve si aún no llega. Una vista deja su hoja puesta; lo que flota, nada. */
function lazy<P extends object>(load: () => Promise<FunctionComponent<P>>, wait: ReactNode = <div className="task lienzo" aria-busy="true" />): View<P> {
  let ready: FunctionComponent<P> | undefined;
  const bring = () => load().then((c) => (ready = c));
  function Lazy(p: P) {
    const [C, set] = useState(() => ready);
    useEffect(() => {
      if (C) return;
      // Si no se pudo traer, lo dice quien cuida los errores de la vista, como con cualquier otra falla.
      const fail = (e: unknown) => set(() => { throw e; });
      bring().then((c) => set(() => c), fail);
    }, [C]);
    return C ? createElement(C, p) : wait;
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
export const CommandPalette = lazy(() => import("../components/CommandPalette").then((m) => m.CommandPalette), null);
export const RunningPanel = lazy(() => import("../ui/work/Running").then((m) => m.RunningPanel), null);

/** De lo que más se abre a lo que menos; de una en una, para no juntar trabajo. */
const VIEWS = [TaskView, CommandPalette, ProjectView, NewTaskView, TeamView, MemoryView, RoutinesView, SkillsView, SettingsView, NewProjectView, RunningPanel, WelcomeView];
let asked = false;
export async function bringViews() {
  if (asked) return;
  asked = true;
  for (const v of VIEWS) await v.bring().catch(() => undefined);
}
