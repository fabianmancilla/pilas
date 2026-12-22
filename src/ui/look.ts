/**
 * Aspecto (Ajustes › General): tema, vidrio y movimiento. Se guarda en esta computadora y se aplica a la raíz
 * antes de pintar nada: `data-theme` (tokens.css › noche), `data-glass` y `data-motion`. «Sistema» sigue a
 * macOS o a Windows y cambia con Pilas abierta; las ventanas aparte se enteran por `storage`.
 */
import { useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

export type Look = {
  theme: "system" | "day" | "night";
  glass: "frost" | "solid";
  motion: "full" | "reduced";
};
const KEY = "pilas-aspecto";
const DEFAULT: Look = { theme: "system", glass: "frost", motion: "full" };
const query = (q: string) => (typeof matchMedia === "function" ? matchMedia(q) : null);
const dark = query("(prefers-color-scheme: dark)");
const opaque = query("(prefers-reduced-transparency: reduce)");
const still = query("(prefers-reduced-motion: reduce)");

function load(): Look {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Look>;
    return {
      theme: v.theme === "day" || v.theme === "night" ? v.theme : "system",
      glass: v.glass === "solid" ? "solid" : "frost",
      motion: v.motion === "reduced" ? "reduced" : "full",
    };
  } catch {
    return DEFAULT;
  }
}

let look = load();
const listeners = new Set<() => void>();
export const isNight = () => (look.theme === "system" ? !!dark?.matches : look.theme === "night");
/** Sin desplazamientos: lo pediste en Ajustes o lo pide el sistema. */
export const isStill = () => look.motion === "reduced" || !!still?.matches;

function apply() {
  const d = document.documentElement.dataset;
  d.theme = isNight() ? "night" : "day";
  d.glass = look.glass === "solid" || opaque?.matches ? "solid" : "frost";
  d.motion = isStill() ? "reduced" : "full";
  listeners.forEach((l) => l());
}

/** La barra de la ventana (Windows) y los menús del sistema, del mismo tema. «Sistema» = `null`. */
function native() {
  try {
    void getCurrentWindow()
      .setTheme(look.theme === "system" ? null : look.theme === "night" ? "dark" : "light")
      .catch(() => undefined);
  } catch {
    /* sin Tauri (pruebas en el navegador) */
  }
}

/** Una sola vez, antes de pintar (main.tsx). */
export function startLook() {
  apply();
  if (look.theme !== "system") native();
  for (const m of [dark, opaque, still]) m?.addEventListener("change", apply);
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    look = load();
    apply();
  });
}

/** Cambia algo del aspecto. Con `from` (el botón que tocaste), la luz del tema se abre desde ahí. */
export function setLook(patch: Partial<Look>, from?: Element | null) {
  const before = isNight();
  look = { ...look, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(look));
  } catch {
    /* sin almacenamiento: vale para esta sesión */
  }
  if (patch.theme) native();
  if (isNight() === before || isStill() || !from || !document.startViewTransition) return apply();
  const r = from.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const far = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const vt = document.startViewTransition(apply);
  void vt.ready
    .then(() => document.documentElement.animate({ clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${far}px at ${x}px ${y}px)`] }, { duration: 520, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", pseudoElement: "::view-transition-new(root)" }))
    .catch(() => undefined);
}

export function useLook(): Look {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => look,
  );
}

/** Para lo que se dibuja con los colores del tema (Mermaid): vuelve a pintar al cambiar. */
export const useNight = () => useSyncExternalStore((l) => (listeners.add(l), () => void listeners.delete(l)), isNight);
