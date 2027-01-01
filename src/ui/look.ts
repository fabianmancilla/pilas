/**
 * Aspecto (Ajustes › General): tema, vidrio y movimiento. Se guarda en esta computadora y se aplica a la raíz
 * antes de pintar nada: `data-theme` (tokens.css › noche), `data-glass` y `data-motion`. Pilas abre en noche
 * (Penumbra); el botón de la cabecera del menú pasa a la versión clara. «Sistema» sigue a macOS o a Windows y cambia
 * con Pilas abierta; las ventanas aparte se enteran por `storage`.
 */
import { useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { setSetting } from "../work/api";

export type Look = {
  theme: "system" | "day" | "night";
  glass: "frost" | "solid";
  motion: "full" | "reduced";
};
// La «-2» estrena Penumbra: el tema guardado con el diseño anterior no cuenta; el vidrio y el movimiento, sí.
const KEY = "pilas-aspecto-2";
const OLD = "pilas-aspecto";
const DEFAULT: Look = { theme: "night", glass: "frost", motion: "full" };
/** Lo que pide el sistema. Se guarda lo que dice el aviso: si se vuelve a preguntar, Chromium a veces contesta lo de antes. */
const asks = (q: string) => {
  const m = typeof matchMedia === "function" ? matchMedia(q) : null;
  const w = { matches: !!m?.matches };
  m?.addEventListener("change", (e) => {
    w.matches = e.matches;
    apply();
  });
  return w;
};
const dark = asks("(prefers-color-scheme: dark)");
const opaque = asks("(prefers-reduced-transparency: reduce)");
const still = asks("(prefers-reduced-motion: reduce)");
/** «Aumentar contraste» de macOS y los temas de contraste de Windows. */
const sharp = [asks("(prefers-contrast: more)"), asks("(forced-colors: active)")];

function load(): Look {
  try {
    const saved = localStorage.getItem(KEY);
    const v = JSON.parse(saved ?? localStorage.getItem(OLD) ?? "{}") as Partial<Look>;
    return {
      theme: saved && (v.theme === "day" || v.theme === "system") ? v.theme : DEFAULT.theme,
      glass: v.glass === "solid" ? "solid" : "frost",
      motion: v.motion === "reduced" ? "reduced" : "full",
    };
  } catch {
    return DEFAULT;
  }
}

let look = load();
const listeners = new Set<() => void>();
export const isNight = () => (look.theme === "system" ? dark.matches : look.theme === "night");
/** Sin desplazamientos: lo pediste en Ajustes o lo pide el sistema. */
export const isStill = () => look.motion === "reduced" || still.matches;

function apply() {
  const d = document.documentElement.dataset;
  d.theme = isNight() ? "night" : "day";
  const more = sharp.some((m) => m.matches);
  d.glass = look.glass === "solid" || opaque.matches || more ? "solid" : "frost";
  d.contrast = more ? "more" : "normal";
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

/** Rust pinta con esto el fondo de la ventana mientras la página carga (system.rs › desk). */
const tell = () => void setSetting("look:theme", look.theme).catch(() => undefined);

/** Una sola vez, antes de pintar (main.tsx). */
export function startLook() {
  apply();
  tell(); // también al abrir: pudo elegirse antes de que Rust lo guardara
  if (look.theme !== "system") native();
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
  if (patch.theme) {
    native();
    tell();
  }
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

/** Del oscuro al claro y de regreso, desde el botón que tocaste. */
export const toggleTheme = (from?: Element | null) => setLook({ theme: isNight() ? "day" : "night" }, from);

/** Avisa cuando cambia el aspecto, ya aplicado a la raíz (glass.ts). */
export function onLook(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** ¿Hay vidrio? No, si pediste «Sólido» o el sistema pide menos transparencia. */
export const useFrost = () => useSyncExternalStore(onLook, () => document.documentElement.dataset.glass !== "solid");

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
