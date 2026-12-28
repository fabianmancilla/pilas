/**
 * La figura de un agente (work/figures.ts): una silueta de color con los dos ojos del logo. En la conversación
 * lleva su estado en la esquina: la gota si trabaja, la palomita al entregar; en cola, los ojos cerrados. Va
 * siempre junto al nombre, así que un lector de pantalla no la anuncia. Lo que no es un agente (Claude Code, un comando
 * de fondo) lleva un ícono en el mismo lugar.
 */
import type { CSSProperties, ReactNode } from "react";
import type { Figure, Shape } from "../work/figures";
import { Icon, type IconName } from "./icons";

/** Silueta en 32×32 y la altura de sus ojos. */
const BODY: Record<Shape, [ReactNode, number]> = {
  pila: [
    <>
      <rect x="11.2" y="1.4" width="9.6" height="3.8" rx="1.7" />
      <rect x="5.2" y="6.8" width="21.6" height="23.4" rx="6.4" />
    </>,
    17,
  ],
  circulo: [<circle cx="16" cy="16" r="13.4" />, 15.5],
  cuadro: [<rect x="3.6" y="3.6" width="24.8" height="24.8" rx="7.4" />, 15.5],
  arco: [<path d="M3.6 16a12.4 12.4 0 0 1 24.8 0v8.6a4 4 0 0 1-4 4H7.6a4 4 0 0 1-4-4z" />, 16],
  flor: [
    <>
      <circle cx="10.4" cy="10.4" r="7.8" />
      <circle cx="21.6" cy="10.4" r="7.8" />
      <circle cx="10.4" cy="21.6" r="7.8" />
      <circle cx="21.6" cy="21.6" r="7.8" />
      <rect x="9" y="9" width="14" height="14" />
    </>,
    16,
  ],
  rombo: [<rect x="5" y="5" width="22" height="22" rx="6" transform="rotate(45 16 16)" />, 16],
  triangulo: [<path d="M16 7.4 25.4 24.2H6.6z" strokeWidth="7.6" strokeLinejoin="round" />, 19.5],
  pildora: [<rect x="1.4" y="6.6" width="29.2" height="18.8" rx="9.4" />, 16],
};

export function AgentFigure({ figure, size = 32, asleep, corner, className }: { figure: Figure | IconName; size?: number; /** En cola: con los ojos cerrados. */ asleep?: boolean; /** Su estado (la gota, la palomita…). */ corner?: ReactNode; className?: string }) {
  const cls = ["fig", asleep && "is-asleep", corner && "has-corner", className].filter(Boolean).join(" ");
  if (typeof figure === "string")
    return (
      <span className={`${cls} is-icon`} style={{ "--fig": `${size}px` } as CSSProperties}>
        <Icon name={figure} />
        {corner && <span className="fig-corner">{corner}</span>}
      </span>
    );
  const [body, eyes] = BODY[figure.shape];
  return (
    <span className={cls} style={{ "--fig": `${size}px`, "--c": `var(--cat-${figure.hue})` } as CSSProperties}>
      <svg viewBox="0 0 32 32" aria-hidden="true">
        <g className="fig-body">{body}</g>
        <g className="fig-eyes">
          <rect x="10.3" y={eyes - 3.7} width="3.6" height="7.4" rx="1.8" />
          <rect x="18.1" y={eyes - 3.7} width="3.6" height="7.4" rx="1.8" />
        </g>
      </svg>
      {corner && <span className="fig-corner">{corner}</span>}
    </span>
  );
}
