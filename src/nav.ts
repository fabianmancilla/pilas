/**
 * Navegación (sin dependencias): Inicio · Proyecto (Tareas | Ruta | Rutinas | Notas y skills | Historial) · Tarea · Rutinas · Ajustes, con atrás/adelante
 * (Alt+← / Alt+→ y los botones laterales del ratón). Pilas siempre abre en Inicio.
 */
import { useSyncExternalStore } from "react";

export type ProjectTab = "tasks" | "route" | "routines" | "notes" | "history";
export type Route =
  | { kind: "home" }
  | { kind: "settings" }
  /** `id`: la rutina abierta («new» = una nueva; `prompt` y `projectId` la empiezan, p. ej. desde Ctrl+K › Programar). */
  | { kind: "routines"; id?: string; prompt?: string; projectId?: string }
  | { kind: "project"; id: string; tab?: ProjectTab }
  /** `focus`: dónde abrirla («proposals» = directo en sus propuestas, desde Inicio). */
  | { kind: "task"; id: string; focus?: "proposals" };

let current: Route = { kind: "home" };
const back: Route[] = [];
const forward: Route[] = [];
const listeners = new Set<() => void>();

const key = (r: Route) =>
  `${r.kind}:${"id" in r ? r.id : ""}:${r.kind === "project" ? (r.tab ?? "tasks") : ""}${r.kind === "routines" ? `:${r.prompt ?? ""}:${r.projectId ?? ""}` : ""}${r.kind === "task" ? `:${r.focus ?? ""}` : ""}`;
const same = (a: Route, b: Route) => key(a) === key(b);
const emit = () => listeners.forEach((l) => l());

export function navigate(to: Route) {
  if (same(to, current)) return;
  back.push(current);
  if (back.length > 50) back.shift();
  forward.length = 0;
  current = to;
  emit();
}

export function goBack() {
  const r = back.pop();
  if (!r) return;
  forward.push(current);
  current = r;
  emit();
}

export function goForward() {
  const r = forward.pop();
  if (!r) return;
  back.push(current);
  current = r;
  emit();
}

/** Ruta actual fuera de React (p. ej. para sugerir el proyecto en Ctrl+K). */
export const currentRoute = () => current;

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function useRoute(): Route {
  return useSyncExternalStore(subscribe, () => current);
}

// Recarga en caliente (Vite; la Pilas de uso diario corre así): este módulo guarda estado de toda la
// ventana. Si un cambio lo alcanza, volver a ejecutarlo dejaría una copia nueva y vacía mientras la
// ventana sigue suscrita a la vieja, así que mejor se recarga la ventana entera.
if (import.meta.hot) {
  import.meta.hot.accept(() => location.reload());
}
