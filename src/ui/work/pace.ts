/**
 * El texto a ritmo parejo (docs/UX-CONVERSACION.md): el modelo lo manda a golpes; aquí sale por palabras completas, a lo más
 * `LAG` detrás de lo que ya llegó. Lo que ya estaba escrito al abrir no se vuelve a escribir, y al terminar sale lo que falte.
 */
import { useEffect, useRef, useState } from "react";
import { reducedMotion } from "../motion";

/** Lo más que se atrasa lo que se ve de lo que ya llegó, en ms. */
export const LAG = 280;
/** Cada cuánto se escribe: un golpe por cuadro volvería a leer el Markdown 60 veces por segundo sin que se note. */
export const BEAT = 48;

/** Hasta dónde mostrar: avanza `want` letras y termina la palabra en la que cae. */
export function nextCut(text: string, from: number, want: number): number {
  const to = Math.min(text.length, from + Math.max(1, Math.round(want)));
  if (to >= text.length) return text.length;
  const rest = /^\S*\s?/.exec(text.slice(to, to + 32))![0].length;
  return to + rest;
}

export function usePaced(text: string, live: boolean): string {
  const [shown, setShown] = useState(text.length);
  const all = useRef(text);
  all.current = text;
  useEffect(() => {
    if (!live || reducedMotion()) return;
    let n = all.current.length;
    let last = performance.now();
    setShown(n);
    const beat = setInterval(() => {
      const now = performance.now();
      const dt = now - last;
      last = now;
      const left = all.current.length - n;
      if (left <= 0) return;
      // Más atrasado, más rápido: así nunca se queda a más de `LAG`. Lo que llegó con la ventana oculta sale de una vez.
      n = dt > 1000 ? all.current.length : nextCut(all.current, n, (left * dt) / LAG);
      setShown(n);
    }, BEAT);
    return () => clearInterval(beat);
  }, [live]);
  return live && !reducedMotion() ? text.slice(0, shown) : text;
}
