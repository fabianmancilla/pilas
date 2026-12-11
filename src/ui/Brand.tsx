/**
 * Marca de Pilas en la app: el símbolo («Pila marcada», el dibujo de 24 px en su placa) y la palabra
 * en Rubik con el espaciado de menú. Los trazos vienen de `brandPaths.ts`, generado por
 * pilas-diseno/logo/generar_final.py (no se editan a mano). La palabra toma el color del texto
 * (`currentColor`), así sigue al tema; el símbolo lleva sus colores.
 */
import { BRAND_MARK_SVG, BRAND_WORD } from "./brandPaths";

const MARK_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(BRAND_MARK_SVG)}`;

export function BrandMark({ size = 24 }: { size?: number }) {
  return <img className="brand-mark" src={MARK_URL} width={size} height={size} alt="" draggable={false} />;
}

export function BrandWord({ height = 14 }: { height?: number }) {
  const [, , w, h] = BRAND_WORD.viewBox.split(" ").map(Number);
  return (
    <svg className="brand-word" viewBox={BRAND_WORD.viewBox} width={(w / h) * height} height={height} role="img" aria-label="Pilas">
      <path d={BRAND_WORD.d} fill="currentColor" />
    </svg>
  );
}
