import type { KeyboardEvent } from "react";

/** Teclado de un grupo de pestañas u opciones (patrón WAI-ARIA): una sola parada de Tab; flechas,
 * Inicio y Fin mueven el foco y eligen. En el contenedor `onKeyDown={rovingKeys}` y en cada opción
 * `tabIndex={tabStop(elegida)}`. */
export function rovingKeys(e: KeyboardEvent<HTMLElement>) {
  const back = e.key === "ArrowLeft" || e.key === "ArrowUp";
  const fwd = e.key === "ArrowRight" || e.key === "ArrowDown";
  if (!back && !fwd && e.key !== "Home" && e.key !== "End") return;
  const group = e.currentTarget;
  const items = [...group.querySelectorAll<HTMLElement>('[role="tab"], [role="radio"]')].filter(
    (el) => !el.hasAttribute("disabled") && el.closest('[role="tablist"], [role="radiogroup"]') === group,
  );
  const i = items.indexOf(document.activeElement as HTMLElement);
  if (i < 0) return;
  e.preventDefault();
  const n = items.length;
  const next = e.key === "Home" ? 0 : e.key === "End" ? n - 1 : (i + (back ? -1 : 1) + n) % n;
  items[next].focus();
  items[next].click();
}

/** La opción elegida es la única a la que llega Tab. */
export const tabStop = (selected: boolean) => (selected ? 0 : -1);
