/**
 * Navegación (sin dependencias): Inicio · Proyecto · Tarea, con atrás/adelante
 * (Alt+← / Alt+→ y los botones laterales del ratón). Pilas siempre abre en Inicio.
 */
import { useSyncExternalStore } from "react";

export type Route = { kind: "home" } | { kind: "project"; id: string } | { kind: "task"; id: string };

let current: Route = { kind: "home" };
const back: Route[] = [];
const forward: Route[] = [];
const listeners = new Set<() => void>();

const same = (a: Route, b: Route) => a.kind === b.kind && ("id" in a ? a.id : "") === ("id" in b ? b.id : "");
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
