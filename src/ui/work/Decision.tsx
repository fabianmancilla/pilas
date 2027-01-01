/**
 * La decisión (v1, docs/DESIGN.md › Conversación): una pregunta que te espera, con sus opciones como renglones.
 * La usan la pregunta con opciones del modelo (`:::opciones`), el permiso y la pregunta de Pi: el mismo
 * esqueleto para que se reconozca de inmediato — lo que cambia es la etiqueta (Pregunta · Permiso), el tono
 * y lo que se ve debajo de la pregunta.
 *
 * Cada opción es un renglón con su razón en una línea; la recomendada va marcada. Teclado: ↑/↓ van a cada renglón y Enter
 * manda el que tiene el foco (un clic manda directo). En una pregunta también sirve su número: en la caja se marca aquí y Enter
 * lo manda. Si las opciones ya son números («1», «3», «5»), el número es la respuesta y no el lugar. Un permiso o una
 * confirmación no se contestan con números: un «1» que era del mensaje los aceptaría.
 */
import { createContext, useContext, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { StateBadge } from "../Badge";
import { Icon } from "../icons";

const LABEL = { ask: "Pregunta", perm: "Permiso", confirm: "Confirma" } as const;

export type DecisionOption = {
  label: string;
  /** Por qué elegirlo, en una línea. */
  why?: ReactNode;
  /** La recomendada: marcada y primera con el teclado. */
  rec?: boolean;
};

/** Un número solo en la caja elige ese renglón: aquí se marca y `go` lo manda (views/Task.tsx). */
export type BoxPick = { /** El número, de 1 a 9. */ n: number | null; go: { current: (() => void) | null } };
export const NO_PICK: BoxPick = { n: null, go: { current: null } };
export const PickFromBox = createContext<BoxPick>(NO_PICK);

export function Decision({
  kind,
  title,
  detail,
  options,
  onPick,
  left,
  need,
  disabled,
  children,
}: {
  /** `confirm`: el sí a algo en particular; su detalle es texto para leer, no un comando. */
  kind: "ask" | "perm" | "confirm";
  /** La pregunta, tal como se lee. */
  title: ReactNode;
  /** El comando o el cuerpo (va en mono, hundido). */
  detail?: ReactNode;
  options: DecisionOption[];
  /** Manda la respuesta con la etiqueta de la opción. */
  onPick: (label: string) => void;
  /** Segundos que le quedan antes de que se rechace solo. */
  left?: number;
  /** Qué es lo que te necesita (`[data-need]`), para el salto de «Te pide…». */
  need?: string;
  /** Ya no se puede contestar aquí (no es lo último): los renglones se ven pero no se presionan. */
  disabled?: boolean;
  /** Algo después de las opciones (la nota de «o escribe otra cosa abajo»). */
  children?: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const { n, go } = useContext(PickFromBox);
  const byNumber = kind === "ask" && !disabled;
  const lead = (o: DecisionOption) => /^[\d.,]*\d/.exec(o.label.trim())?.[0];
  const counts = options.some(lead);
  /** De qué renglón es ese número; si dos dicen lo mismo («1 semana», «1 mes»), de ninguno: se manda como lo escribiste. */
  const rowOf = (num: number): number => {
    if (!counts) return num - 1;
    const own = options.flatMap((o, i) => (lead(o) === String(num) ? [i] : []));
    return own.length === 1 ? own[0] : -1;
  };
  // El número que ya estaba en la caja cuando llegó la pregunta no era para ella.
  const [old, setOld] = useState(n);
  if (old !== null && n !== old) setOld(null);
  const row = n === null ? -1 : rowOf(n);
  const mark = need && byNumber && n !== old && options[row] ? row : null;
  useLayoutEffect(() => {
    if (mark === null) return;
    go.current = () => onPick(options[mark].label);
    return () => void (go.current = null);
  });
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const rows = [...(root.current?.querySelectorAll<HTMLButtonElement>(".dopt:not(:disabled)") ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const to = byNumber && /^[1-9]$/.test(e.key) ? rowOf(Number(e.key)) : e.key === "ArrowDown" ? (at + 1) % rows.length : e.key === "ArrowUp" ? (Math.max(at, 0) + rows.length - 1) % rows.length : -1;
    if (!rows[to]) return;
    e.preventDefault();
    rows[to].focus();
  };
  return (
    <div ref={root} className={`surface dec${kind === "perm" ? " dec--perm" : ""}`} data-need={need} role="group" aria-label={LABEL[kind]} onKeyDown={onKeyDown}>
      <div className="dec-head">
        <StateBadge tone="need" icon={kind === "perm" ? "lock" : "ask"}>
          {LABEL[kind]}
        </StateBadge>
        {left !== undefined && (
          <span className="dec-left" title={kind === "ask" ? "Si no respondes, se cancela" : "Si no respondes, se rechaza"}>
            <Icon name="clock" small />
            {left >= 60 ? `${Math.ceil(left / 60)} min` : `${left} s`}
          </span>
        )}
      </div>
      <h3 className="dec-q">{title}</h3>
      {detail && <pre className={`dec-detail out${kind === "confirm" ? " out--text" : ""}`}>{detail}</pre>}
      <div className="dec-opts">
        {options.map((o, i) => {
          return (
            <button
              key={o.label}
              type="button"
              disabled={disabled}
              aria-keyshortcuts={byNumber && !counts ? String(i + 1) : undefined}
              className={`dopt${i === mark ? " is-on" : ""}${o.rec ? " is-rec" : ""}`}
              onClick={() => onPick(o.label)}
            >
              <span className="radio" aria-hidden="true" />
              <span className="l">
                <b>{o.label}</b>
                {o.why && <span>{o.why}</span>}
              </span>
              <span className="dside">
                {o.rec && (
                  <span className="rec">
                    <Icon name="check" small />
                    Recomendada
                  </span>
                )}
                {byNumber && !counts && (
                  <kbd className="k" aria-hidden="true">
                    {i + 1}
                  </kbd>
                )}
              </span>
            </button>
          );
        })}
      </div>
      <div className="dec-foot">
        {children}
        {byNumber && (
          <span className="dec-keys">
            {!counts && (
              <>
                <kbd>1</kbd>…<kbd>{Math.min(options.length, 9)}</kbd> elige ·{" "}
              </>
            )}
            <kbd>Enter</kbd> manda
          </span>
        )}
      </div>
    </div>
  );
}
