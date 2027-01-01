/**
 * Navegación (sin dependencias): Inicio · Proyecto (Conversaciones | Ruta | Artifacts | Rutinas | Skills | Historial) · Tarea · Memoria · Skills · Rutinas · Ajustes · Nuevo proyecto · Primera vez, con atrás/adelante
 * (Alt+← / Alt+→ y los botones laterales del ratón). Pilas siempre abre en Inicio.
 */
import { useSyncExternalStore } from "react";

export type ProjectTab = "tasks" | "route" | "artifacts" | "routines" | "notes" | "history";
/** Secciones de Ajustes (views/Settings.tsx); sin decir cuál, «general». */
export type SettingsSection = "general" | "permissions" | "models" | "connectors" | "telegram" | "blocks" | "desktop" | "pi";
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
  /** Skills (docs/UX-SKILLS.md): por revisar · los que hay · lo decidido. */
  | { kind: "skills"; tab?: "review" | "have" | "decided" }
  /** Conversación nueva en un proyecto (`id`), sin crear nada hasta que mandas el primer mensaje (views/NewTask.tsx). */
  | { kind: "new-task"; id: string }
  /** Primera vez: con qué va a trabajar Pilas (views/Welcome.tsx). */
  | { kind: "welcome" }
  /** «Abrir carpeta…» (`open`) o «Proyecto nuevo» (`new`); `chosen`: una carpeta ya elegida (la soltaste). */
  | { kind: "new-project"; focus?: "open" | "new"; chosen?: string; name?: string };

let current: Route = { kind: "home" };
const back: Route[] = [];
const forward: Route[] = [];
const listeners = new Set<() => void>();

const key = (r: Route) =>
  `${r.kind}:${"id" in r ? r.id : ""}:${r.kind === "project" ? (r.tab ?? "tasks") : ""}${r.kind === "routines" ? `:${r.prompt ?? ""}:${r.projectId ?? ""}` : ""}${r.kind === "task" ? `:${r.focus ?? ""}` : ""}${r.kind === "settings" ? `:${r.section ?? ""}` : ""}${r.kind === "skills" ? `:${r.tab ?? ""}` : ""}${r.kind === "team" ? `:${r.tab ?? ""}:${r.agent ?? ""}:${r.model ?? ""}` : ""}${r.kind === "new-project" ? `:${r.focus ?? ""}:${r.chosen ?? ""}:${r.name ?? ""}` : ""}${r.kind === "memory" ? `:${r.tab ?? ""}:${r.scope ?? ""}:${r.note ?? ""}:${r.bring ? 1 : 0}:${r.teach ? 1 : 0}` : ""}`;
const same = (a: Route, b: Route) => key(a) === key(b);
const emit = () => listeners.forEach((l) => l());

// ─── Dos conversaciones al lado ───
// La ruta es la de la izquierda; aquí, la que está a su derecha. `on`: la que usas (atajos y Ficha son suyos).
// `shown`: si de verdad se ve (lo dice App: hace falta una conversación a la izquierda y lugar para las dos).
type TaskFocus = Extract<Route, { kind: "task" }>["focus"];
export type Pane = "main" | "beside";
export type Beside = { id: string | null; focus?: TaskFocus; on: Pane; shown: boolean };
const ALONE: Beside = { id: null, on: "main", shown: false };
let beside: Beside = ALONE;
function setBeside(p: Partial<Beside>) {
  const next = { ...beside, ...p };
  if (next.id === beside.id && next.on === beside.on && next.shown === beside.shown && next.focus === beside.focus) return;
  beside = next;
  emit();
}
/** Abrirla a la derecha de la que ves; si no ves ninguna, se abre normal. */
export function openBeside(id: string, focus?: TaskFocus) {
  if (current.kind !== "task") return navigate({ kind: "task", id, focus });
  if (current.id !== id) setBeside({ id, focus, on: "beside" });
}
export const closeBeside = () => setBeside({ ...ALONE, focus: undefined });
/** Salir de una conversación: la que tenías al lado se queda; si no hay, a Inicio. */
export function leaveTask(pane: Pane) {
  const other = beside.shown ? beside.id : null;
  closeBeside();
  if (pane === "main") navigate(other ? { kind: "task", id: other } : { kind: "home" });
}
export const focusPane = (on: Pane) => void (beside.id && setBeside({ on }));
/** El último toque del ratón fue en la que no usabas (la volvió la que usas). */
let arrived = false;
export function pressPane(on: Pane) {
  arrived = beside.shown && beside.on !== on;
  focusPane(on);
}
/** ¿Este clic, además de tocar algo, te trajo a esta conversación? Se contesta una vez. */
export function justArrived(e: { detail: number }): boolean {
  const came = arrived && e.detail > 0; // con el teclado no hay toque
  arrived = false;
  return came;
}
export const noteBesideShown = (shown: boolean) => setBeside({ shown });
export const useBeside = () => useSyncExternalStore(subscribe, () => beside);
/** La conversación que usas: la de la izquierda o la de al lado. */
const activeId = () => (current.kind !== "task" ? null : beside.shown && beside.on === "beside" ? beside.id : current.id);
export const activeTask = activeId;
export const useActiveTask = () => useSyncExternalStore(subscribe, activeId);
/** ¿La tienes a la vista, sola o al lado? */
export const onScreen = (id: string) => current.kind === "task" && (current.id === id || (beside.shown && beside.id === id));

/** Las secciones de Ajustes, en el orden de su índice. */
export const SETTINGS_SECTIONS: Array<[SettingsSection, string]> = [
  ["general", "General"],
  ["permissions", "Permisos"],
  ["models", "Modelos y gasto"],
  ["connectors", "Conectores"],
  ["telegram", "Telegram"],
  ["blocks", "Bloques"],
  ["desktop", "Escritorio"],
  ["pi", "Motor"],
];
/** «Ajustes › Conectores» dentro de un aviso del motor: dónde lo dice y a qué sección lleva. */
export function settingsIn(text: string): { at: number; said: string; to: Route } | null {
  const m = /Ajustes › (?:Control del )?(\p{L}+)/u.exec(text);
  const section = m && SETTINGS_SECTIONS.find(([, label]) => label.toLowerCase().startsWith(m[1].toLowerCase()))?.[0];
  return m && section ? { at: m.index, said: m[0], to: { kind: "settings", section } } : null;
}

/** Los enlaces que escriben las herramientas de Pilas (src-tauri/src/operate.rs): `pilas://rutina/rt-…`. */
export function routeOf(href: string | undefined): Route | null {
  const m = /^pilas:\/\/(rutina|tarea|proyecto|nota)\/([\w-]+)$/.exec(href ?? "");
  if (!m) return null;
  const id = m[2];
  return m[1] === "rutina" ? { kind: "routines", id } : m[1] === "tarea" ? { kind: "task", id } : m[1] === "nota" ? { kind: "memory", note: id } : { kind: "project", id };
}

/** `replace`: la vista de la que sales no queda en el historial (la conversación nueva se volvió esta tarea). */
export function navigate(to: Route, replace = false) {
  // La que ya está al lado se usa ahí; si no se veía, pasa a verse sola.
  if (to.kind === "task" && to.id === beside.id) {
    if (beside.shown && current.kind === "task") return setBeside({ on: "beside", focus: to.focus });
    beside = ALONE;
  } else if (beside.on !== "main") {
    beside = { ...beside, on: "main" };
    if (same(to, current)) return emit();
  }
  if (same(to, current)) return;
  // «Nuevo proyecto» es un solo lugar: cambiar su foco o la carpeta elegida no suma pasos al historial.
  if (!replace && !(to.kind === "new-project" && current.kind === "new-project")) {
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

let showNeed: (() => void) | null = null;
/** La conversación que usas enseña lo que te pide aunque ya estés en ella (⌘J). */
export function onShowNeed(f: () => void) {
  showNeed = f;
  return () => void (showNeed === f && (showNeed = null));
}
export const showNeedHere = () => showNeed?.();

/** Ruta actual fuera de React (p. ej. para sugerir el proyecto en Ctrl+K). */
export const currentRoute = () => current;

/** Hay a dónde volver (cerrar una vista que se abrió encima de otra). */
export const canGoBack = () => back.length > 0;

/** Cerrar «Nuevo proyecto»: regresa a donde estabas (o a Inicio si abriste Pilas aquí). */
export function closeNewProject() {
  if (canGoBack()) goBack();
  else navigate({ kind: "home" });
}

/** Dónde estás, para volver igual si la ventana se tiene que recargar (work/rescue.ts). */
export type NavState = { route: Route; beside: Beside };
export const navState = (): NavState => ({ route: current, beside });
export function restoreNav(s: NavState) {
  current = s.route;
  beside = s.beside;
  emit();
}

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
