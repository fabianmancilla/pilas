/**
 * Navegación (sin dependencias): Inicio · Proyecto (Conversaciones | Ruta | Artifacts | Rutinas | Notas y skills | Historial) · Tarea · Rutinas · Ajustes · Nuevo proyecto · Primera vez, con atrás/adelante
 * (Alt+← / Alt+→ y los botones laterales del ratón). Pilas siempre abre en Inicio.
 */
import { useSyncExternalStore } from "react";

export type ProjectTab = "tasks" | "route" | "artifacts" | "routines" | "notes" | "history";
/** Secciones de Ajustes (views/Settings.tsx); sin decir cuál, «general». */
export type SettingsSection = "general" | "permissions" | "models" | "skills" | "blocks" | "desktop" | "pi";
export type Route =
  | { kind: "home" }
  /** `section`: abrir en esa sección (p. ej. «pi» desde el aviso de versión nueva). */
  | { kind: "settings"; section?: SettingsSection }
  /** Equipo: quién hace el trabajo. `agent`: el abierto (su archivo, «nuevo» o «serie:Explore»). */
  | { kind: "team"; tab?: "agents" | "models"; agent?: string; model?: string }
  /** `id`: la rutina abierta («new» = una nueva; `prompt` y `projectId` la empiezan, p. ej. desde Ctrl+K › Programar). */
  | { kind: "routines"; id?: string; prompt?: string; projectId?: string }
  | { kind: "project"; id: string; tab?: ProjectTab }
  /** `focus`: dónde abrirla — «proposals» (desde Inicio), «need» (la decisión que te espera), «delivery» (la entrega). */
  | { kind: "task"; id: string; focus?: "proposals" | "need" | "delivery" }
  /**
   * Memoria (docs/UX-MEMORIA.md): `tab` lo que sabe · mapa · cómo lo aprendió; `scope` «all», «global»,
   * «trash» o la clave de un proyecto; `note` la nota abierta; `bring` abre «Traer»; `teach` «Enseñar».
   */
  | { kind: "memory"; tab?: "know" | "map" | "learned"; scope?: string; note?: string; bring?: boolean; teach?: boolean }
  /** Primera vez: con qué va a trabajar Pilas (views/Welcome.tsx). */
  | { kind: "welcome" }
  /** «Abrir carpeta…» (`open`) o «Proyecto nuevo» (`new`); `chosen`: una carpeta ya elegida (la soltaste). */
  | { kind: "new-project"; focus?: "open" | "new"; chosen?: string; name?: string };

let current: Route = { kind: "home" };
const back: Route[] = [];
const forward: Route[] = [];
const listeners = new Set<() => void>();

const key = (r: Route) =>
  `${r.kind}:${"id" in r ? r.id : ""}:${r.kind === "project" ? (r.tab ?? "tasks") : ""}${r.kind === "routines" ? `:${r.prompt ?? ""}:${r.projectId ?? ""}` : ""}${r.kind === "task" ? `:${r.focus ?? ""}` : ""}${r.kind === "settings" ? `:${r.section ?? ""}` : ""}${r.kind === "team" ? `:${r.tab ?? ""}:${r.agent ?? ""}:${r.model ?? ""}` : ""}${r.kind === "new-project" ? `:${r.focus ?? ""}:${r.chosen ?? ""}:${r.name ?? ""}` : ""}${r.kind === "memory" ? `:${r.tab ?? ""}:${r.scope ?? ""}:${r.note ?? ""}:${r.bring ? 1 : 0}:${r.teach ? 1 : 0}` : ""}`;
const same = (a: Route, b: Route) => key(a) === key(b);
const emit = () => listeners.forEach((l) => l());

export function navigate(to: Route) {
  if (same(to, current)) return;
  // «Nuevo proyecto» es un solo lugar: cambiar su foco o la carpeta elegida no suma pasos al historial.
  if (!(to.kind === "new-project" && current.kind === "new-project")) {
    back.push(current);
    if (back.length > 50) back.shift();
  }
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

/** Hay a dónde volver (cerrar una vista que se abrió encima de otra). */
export const canGoBack = () => back.length > 0;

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
