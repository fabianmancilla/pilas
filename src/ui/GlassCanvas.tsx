/** El lienzo del vidrio (glass.ts), detrás de toda la ventana. Se apaga con «Vidrio: Sólido». */
import { useLayoutEffect, useRef } from "react";
import { startGlass } from "./glass";
import { useFrost } from "./look";

export function GlassCanvas() {
  const cv = useRef<HTMLCanvasElement>(null);
  const frost = useFrost();
  useLayoutEffect(() => (frost && cv.current ? (startGlass(cv.current) ?? undefined) : undefined), [frost]);
  // La llave cambia el lienzo: uno que perdió su contexto no se puede volver a usar.
  return <canvas key={String(frost)} ref={cv} className="glass" aria-hidden="true" />;
}
