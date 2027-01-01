/**
 * Un diálogo: el velo, la caja y lo que se espera de él. Mientras está abierto, lo de atrás no recibe foco ni clics
 * (`inert`), así que Tab se queda adentro sin contar elementos; Esc y el clic afuera lo cierran, y al cerrar el foco vuelve
 * a donde estaba. Se va desvaneciéndose. Los menús que abra viven en <body>, fuera de lo que se apaga.
 */
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { focused } from "./focus";
import { useLeave } from "./motion";
import { Over } from "./Over";

/** Las capas abiertas, de abajo hacia arriba: las teclas son de la última. */
const layers: Array<RefObject<HTMLElement | null>> = [];
export const onTop = (box: RefObject<HTMLElement | null>) => layers[layers.length - 1] === box;
/** Lo de un diálogo, para cualquier capa que tape la app (la paleta, el visor). `box`: dónde entra el foco. */
export function useModal(box: RefObject<HTMLElement | null>, onClose: () => void) {
  // Al primer render, antes de que algo de adentro tome el foco.
  const [back] = useState(focused);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const app = document.getElementById("root");
    layers.push(box);
    if (app) app.inert = true;
    if (!box.current?.contains(document.activeElement)) box.current?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || !onTop(box)) return;
      e.preventDefault();
      close.current();
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      layers.splice(layers.indexOf(box), 1);
      if (!layers.length && app) app.inert = false;
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

export function Dialog({ label, alert, className, onClose, children }: { label: string; alert?: boolean; className?: string; onClose: () => void; children: ReactNode }) {
  const veil = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useLeave(veil);
  useModal(box, onClose);
  return (
    <Over>
      <div ref={veil} className="palette-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        <div ref={box} className={`dialog${className ? ` ${className}` : ""}`} role={alert ? "alertdialog" : "dialog"} aria-modal="true" aria-label={label} tabIndex={-1}>
          {children}
        </div>
      </div>
    </Over>
  );
}
