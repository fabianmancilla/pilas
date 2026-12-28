/**
 * La figura de un agente (docs/UX-EQUIPO.md): una silueta y un color para reconocerlo en Equipo y en la
 * conversación. Se guarda en su archivo como `pilas_figura: pila-0` (src-tauri/src/agents.rs); sin ella, sale
 * del nombre, siempre la misma. La dibuja ui/AgentFigure.tsx.
 */
import type { AgentItem } from "./api";

export const SHAPES = ["pila", "circulo", "cuadro", "arco", "flor", "rombo", "triangulo", "pildora"] as const;
export type Shape = (typeof SHAPES)[number];
export const SHAPE_NAME: Record<Shape, string> = { pila: "Pila", circulo: "Círculo", cuadro: "Cuadro", arco: "Arco", flor: "Flor", rombo: "Rombo", triangulo: "Triángulo", pildora: "Píldora" };
/** Los `--cat-0` … `--cat-11` de tokens.css, con su nombre. */
export const HUE_NAME = ["Azul", "Verde agua", "Ámbar", "Morado", "Rosa", "Verde", "Celeste", "Mostaza", "Índigo", "Turquesa", "Terracota", "Gris"];
export const HUES = HUE_NAME.length;

export type Figure = { shape: Shape; hue: number };

export const figureText = (f: Figure) => `${f.shape}-${f.hue}`;

/** `pila-0` → la figura; lo que no se entiende (un archivo a mano) → null. */
export function parseFigure(s: string | null | undefined): Figure | null {
  const m = /^([a-z]+)-(\d{1,2})$/.exec(s ?? "");
  if (!m || !SHAPES.includes(m[1] as Shape) || +m[2] >= HUES) return null;
  return { shape: m[1] as Shape, hue: +m[2] };
}

/** Los de serie de pi-subagents: su nombre visible y su figura, también si los personalizas. */
export const BUILTIN_FACE: Record<string, { label: string; figure: Figure }> = {
  "general-purpose": { label: "General", figure: { shape: "circulo", hue: 4 } },
  Explore: { label: "Explorar", figure: { shape: "triangulo", hue: 6 } },
  Plan: { label: "Planear", figure: { shape: "arco", hue: 5 } },
};

const hash = (s: string) => [...s].reduce((a, c) => Math.imul(a ^ c.codePointAt(0)!, 16777619) >>> 0, 2166136261);

/** La de un agente: la guardada; si no, la de serie o una que sale de su nombre. */
export function figureOf(a: { name: string; label?: string; figure?: string | null }): Figure {
  const own = parseFigure(a.figure);
  if (own) return own;
  if (BUILTIN_FACE[a.name]) return BUILTIN_FACE[a.name].figure;
  const h = hash(a.name || a.label || "agente");
  return { shape: SHAPES[h % SHAPES.length], hue: Math.floor(h / SHAPES.length) % HUES };
}

/** Para un agente nuevo: la silueta y el color que menos se repiten entre los que ya hay. */
export function freshFigure(taken: Figure[]): Figure {
  const least = <T,>(all: readonly T[], used: T[]) => {
    const n = all.map((x) => used.filter((u) => u === x).length);
    return all[n.indexOf(Math.min(...n))];
  };
  return { shape: least(SHAPES, taken.map((f) => f.shape)), hue: least(Array.from({ length: HUES }, (_, i) => i), taken.map((f) => f.hue)) };
}

/** Cómo se llama y cómo se ve el que hizo una llamada: pi-subagents solo dice su tipo («revisor-de-pantallas»). */
export function agentFace(type: string, list: AgentItem[] | null): { label: string; figure: Figure } {
  const mine = list?.filter((a) => a.name === type) ?? [];
  const a = mine.find((x) => !x.projectId) ?? mine[0];
  if (a) return { label: a.label || type, figure: figureOf(a) };
  return BUILTIN_FACE[type] ?? { label: type, figure: figureOf({ name: type }) };
}
