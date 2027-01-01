/**
 * El logo dentro de la app: «¡Pilas!», el ¡ y el ! dibujados como dos pilas en su compartimento, una hacia arriba y otra
 * hacia abajo. Va SIN placa y del color del texto, así sigue al tema. La placa azul es el ícono de la app (Dock, barra de
 * tareas, instalador: src-tauri/icons y public/pilas.svg) y no se usa aquí.
 *
 * Dos dibujos, cada uno con sus piezas en píxeles enteros: 20 px de alto (menú) y 14 (la conversación). [x, y, ancho,
 * alto, radio] de cada pieza; la segunda pila es la primera girada 180°.
 */
type Piece = number[];
const DRAW: Record<20 | 14, { box: string; up: Piece[]; down: Piece[] }> = {
  20: { box: "7 6 18 20", up: [[8, 6, 6, 4, 1.3], [7, 12, 8, 14, 2.3]], down: [[17, 6, 8, 14, 2.3], [18, 22, 6, 4, 1.3]] },
  14: { box: "5 4 12 14", up: [[6, 4, 3, 2, 0.894], [5, 7, 5, 11, 1.581]], down: [[12, 4, 5, 11, 1.581], [13, 16, 3, 2, 0.894]] },
};

/** `size`: el alto. `live`: algo trabaja, y las dos pilas se encienden por turnos. */
export function BrandMark({ size = 20, live = false }: { size?: number; live?: boolean }) {
  const d = DRAW[size <= 16 ? 14 : 20];
  const [, , w, h] = d.box.split(" ").map(Number);
  // Cada pila en su propio dibujo: así son dos capas, y encenderlas por turnos no vuelve a pintar nada.
  const cell = (cls: string, ps: Piece[]) => (
    <svg className={cls} viewBox={d.box} width={(w / h) * size} height={size} fill="currentColor">
      {ps.map(([x, y, pw, ph, r]) => (
        <rect key={`${x}-${y}`} x={x} y={y} width={pw} height={ph} rx={r} />
      ))}
    </svg>
  );
  return (
    <span className={`brand-mark${live ? " is-live" : ""}`} aria-hidden="true">
      {cell("a", d.up)}
      {cell("b", d.down)}
    </span>
  );
}

export const BrandWord = () => <b className="brand-word">Pilas</b>;
