/**
 * Movimiento (docs/UX-INICIO-Y-NAVEGACION.md §4.7): duraciones y curvas iguales a los tokens de CSS.
 * Con «reducir animaciones» de Windows no hay desplazamientos: solo cambios de estado.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

export const EASE_OUT = "cubic-bezier(0.2, 0.8, 0.2, 1)";
export const EASE_IN = "cubic-bezier(0.4, 0, 1, 1)";

const media = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
/** «Reducir animaciones» (se lee cada vez: Windows lo puede cambiar con Pilas abierta). */
export const reducedMotion = () => !!media?.matches;

/** Vuelve a correr una animación de CSS quitando y poniendo su clase. */
export function replay(el: Element | null | undefined, cls: string) {
  if (!el) return;
  el.classList.remove(cls);
  void (el as HTMLElement).offsetWidth;
  el.classList.add(cls);
}

/** Un contador que cambia da un brinco corto para que se note (no al aparecer). */
export function useBump<T extends HTMLElement>(value: unknown): RefObject<T | null> {
  const ref = useRef<T>(null);
  const prev = useRef(value);
  useEffect(() => {
    if (prev.current === value) return;
    prev.current = value;
    if (!reducedMotion()) replay(ref.current, "bump");
  }, [value]);
  return ref;
}

/**
 * Listas que se reacomodan (FLIP): cada hijo con `data-flip="<clave>"` se desliza de donde estaba a donde
 * quedó; lo nuevo entra desde arriba y se resalta. `deps` = lo que cambia el orden. Las posiciones se miden
 * dentro del contenedor: si te desplazaste entre un cambio y otro, eso no cuenta como movimiento.
 */
export function useFlip(container: RefObject<HTMLElement | null>, deps: unknown[], /** Ya cargó: lo que aparece al llenarse la lista no es nuevo. */ ready = true) {
  const last = useRef<Map<string, number> | null>(null);
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const els = [...root.querySelectorAll<HTMLElement>("[data-flip]")];
    const zero = root.getBoundingClientRect().top - root.scrollTop;
    const now = new Map(els.map((el) => [el.dataset.flip!, el.getBoundingClientRect().top - zero]));
    const prev = last.current;
    last.current = ready ? now : null;
    if (!prev || reducedMotion()) return;
    for (const el of els) {
      const was = prev.get(el.dataset.flip!);
      if (was == null) {
        el.animate([{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "none" }], { duration: 280, easing: EASE_OUT });
        replay(el, "flash-bg");
        continue;
      }
      const dy = was - now.get(el.dataset.flip!)!;
      if (Math.abs(dy) > 1) el.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 420, easing: EASE_OUT });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/** Abre o cierra una lista animando su alto (plegar Proyectos). */
export async function collapse(el: HTMLElement, open: boolean) {
  if (reducedMotion()) return;
  el.style.overflow = "hidden";
  const h = el.scrollHeight;
  const frames = open ? [{ height: "0px", opacity: 0 }, { height: `${h}px`, opacity: 1 }] : [{ height: `${h}px`, opacity: 1 }, { height: "0px", opacity: 0 }];
  await el.animate(frames, { duration: open ? 260 : 200, easing: open ? EASE_OUT : EASE_IN }).finished.catch(() => undefined);
  el.style.overflow = "";
}
