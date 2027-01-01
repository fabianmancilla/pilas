/**
 * Paneles de orilla (docs/UX-INICIO-Y-NAVEGACION.md §10): el menú (`side`) se recoge hasta sus íconos y la
 * orilla derecha de una conversación (`now`: su Ficha o «Artifacts») sale de la pantalla: empieza guardada y
 * se abre cuando la pides. En ventanas anchas se acomodan junto a la vista y Pilas recuerda cómo los
 * dejaste; en angostas salen encima y se recogen solos.
 */
import { useSyncExternalStore } from "react";
import { markPanels, ms } from "./motion";

export type PanelId = "side" | "now";
type Dock = Record<PanelId, boolean>;
export type PanelState = {
  /** Ventanas anchas: afuera (true) o recogido. Se guarda. */
  dock: Dock;
  /** Ventanas angostas: el que salió encima de la lista. */
  open: PanelId | null;
  /** Ventana angosta (< 900 px): los paneles salen encima de la lista. */
  overlay: boolean;
  /** La sombra de fondo se va junto con un panel que se guarda (no de golpe). */
  scrimOut: boolean;
  /** Ancho del panel de la orilla derecha cuando muestra «Artifacts» (px); `null` = el de siempre. */
  nowW: number | null;
  /** La orilla derecha muestra «Artifacts» (views/Task.tsx). No se guarda ni toca tu preferencia de la
   *  Ficha: al cerrarlo, la orilla queda como estaba. En ventanas angostas no hay lugar: va en el visor. */
  art: boolean;
  /** Con «Artifacts» al lado y sin lugar para los tres, el menú se recoge a sus íconos y vuelve al cerrarlo. */
  yielded: boolean;
  /** Hay dos conversaciones al lado: el menú también cede si no caben. */
  pair: boolean;
};
/** Menos de esto y la conversación quedaría demasiado angosta con el menú abierto. */
const ROOM = 1240;
/** Lo mismo con dos conversaciones: menú, dos hojas legibles y, si está, la Ficha. */
const cramped = (now: boolean) => window.innerWidth < 1150 + (now ? 350 : 0);

const KEY = "pilas-paneles";
const narrow = typeof matchMedia === "function" ? matchMedia("(max-width: 899px)") : null;

function load(): Dock {
  try {
    // `ficha`: antes ahí iba «Actividad», abierta en todas las vistas; esa preferencia (`now`) ya no aplica.
    const d = JSON.parse(localStorage.getItem(KEY) ?? "{}") as { side?: boolean; ficha?: boolean };
    return { side: d.side !== false, now: d.ficha === true };
  } catch {
    return { side: true, now: false };
  }
}

let state: PanelState = { dock: load(), open: null, overlay: !!narrow?.matches, scrimOut: false, nowW: null, art: false, yielded: false, pair: false };
const listeners = new Set<() => void>();
function set(patch: Partial<PanelState>) {
  const was = state;
  markPanels();
  state = { ...state, ...patch };
  // El panel de la derecha tarda en irse y se llevaría el foco: antes, regresa al botón que lo abrió.
  if (((was.art && !state.art) || (isPanelOpen("now", was) && !isPanelOpen("now"))) && document.activeElement?.closest(".now-panel"))
    document.querySelector<HTMLElement>('.pane.is-on .cab-btn[data-edge="now"][aria-pressed="true"]')?.focus({ preventScroll: true });
  listeners.forEach((l) => l());
}
// Al cambiar el tamaño de la ventana los paneles se acomodan sin oscurecer nada.
narrow?.addEventListener("change", () => set({ overlay: narrow.matches, open: null, scrimOut: false }));

export function usePanels(): PanelState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => state,
  );
}

export const getPanels = () => state;
export const isPanelOpen = (p: PanelId, s: PanelState = state) => (s.overlay ? s.open === p : p === "now" ? s.dock.now || s.art : s.dock.side && !s.yielded);

let scrimTimer = 0;
export function setPanel(p: PanelId, open: boolean) {
  if (state.overlay) {
    if (!open && state.open === p) {
      clearTimeout(scrimTimer);
      scrimTimer = window.setTimeout(() => set({ scrimOut: false }), ms("panel") + 40);
      set({ open: null, scrimOut: true });
    } else if (open) {
      set({ open: p });
    }
    return;
  }
  const dock = { ...state.dock, [p]: open };
  try {
    localStorage.setItem(KEY, JSON.stringify({ side: dock.side, ficha: dock.now }));
  } catch {
    /* sin almacenamiento: vale para esta sesión */
  }
  set(p === "now" ? { dock, art: false, yielded: state.pair && cramped(open) } : { dock, yielded: false });
}

export const togglePanel = (p: PanelId) => setPanel(p, !isPanelOpen(p));

/** «Artifacts» en la orilla derecha. */
export function setArt(on: boolean) {
  if (state.art !== on) set({ art: on, yielded: state.pair ? cramped(on || state.dock.now) : on && window.innerWidth < ROOM });
}

/** Entró o salió una segunda conversación. */
export function setPair(on: boolean) {
  if (state.pair !== on) set({ pair: on, yielded: on ? cramped(state.dock.now || state.art) : state.art && window.innerWidth < ROOM });
}

/** «Artifacts» ensancha la orilla derecha (docs/UX-VISTA-PREVIA.md); `null` la regresa. */
export function setNowWidth(px: number | null) {
  if (state.nowW !== px) set({ nowW: px });
}

/** Ventana angosta: elegir algo, un clic afuera o Esc recogen el panel que salió encima. */
export function closeOverlay(): PanelId | null {
  const p = state.open;
  if (state.overlay && p) setPanel(p, false);
  return p;
}

/** Clases de la raíz `.app`: con ellas el acomodo cambia de una vez y `glidePanels` (motion.ts) lleva cada cosa a su lugar. */
export function panelClasses(s: PanelState, hasNow: boolean): string {
  const sideOpen = isPanelOpen("side", s);
  return [
    !sideOpen && "rail",
    !s.overlay && !sideOpen && "side-closed",
    hasNow && !s.overlay && !isPanelOpen("now", s) && "now-closed",
    s.overlay && s.open === "side" && "side-open",
    hasNow && s.overlay && s.open === "now" && "now-open",
    s.scrimOut && "scrim-out",
  ]
    .filter(Boolean)
    .join(" ");
}
