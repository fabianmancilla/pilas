/** El lienzo del vidrio (glass.ts), detrás de toda la ventana. Se apaga con «Vidrio: Sólido». */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { startGlass } from "./glass";
import { useFrost } from "./look";

export function GlassCanvas() {
  const cv = useRef<HTMLCanvasElement>(null);
  const frost = useFrost();
  // Si el sistema quita el contexto gráfico (cambio de gráfica, suspensión), se monta otro lienzo; a la tercera seguida, se queda
  // sólido. Uno que aguantó cinco minutos no cuenta: Pilas puede pasar semanas abierta.
  const [{ n, left }, setTurn] = useState({ n: 0, left: 3 });
  useEffect(() => {
    const el = cv.current;
    if (!frost || !el || !left) return;
    let t = 0;
    const since = performance.now();
    const lost = () => void (t = window.setTimeout(() => setTurn((was) => ({ n: was.n + 1, left: performance.now() - since > 300_000 ? 3 : was.left - 1 })), 1500));
    el.addEventListener("webglcontextlost", lost);
    return () => {
      clearTimeout(t);
      el.removeEventListener("webglcontextlost", lost);
    };
  }, [frost, n, left]);
  useLayoutEffect(() => (frost && cv.current ? (startGlass(cv.current) ?? undefined) : undefined), [frost, n]);
  // La llave cambia el lienzo: uno que perdió su contexto no se puede volver a usar.
  return <canvas key={`${frost}-${n}`} ref={cv} className="glass" aria-hidden="true" />;
}
