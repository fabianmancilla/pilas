/**
 * La decisión (v1, docs/DESIGN.md › Conversación): una pregunta que te espera, con sus opciones como renglones.
 * La usan la pregunta con opciones del modelo (`:::opciones`), el permiso y la pregunta de Pi: el mismo
 * esqueleto para que se reconozca de inmediato — lo que cambia es la etiqueta (Pregunta · Permiso), el tono
 * y lo que se ve debajo de la pregunta.
 *
 * Cada opción es un renglón con su razón en una línea; la recomendada va marcada. Teclado: 1…n elige el
 * renglón, Enter lo manda (un clic manda directo). Nada se manda solo: Enter no hace nada hasta que eliges
 * con un número — un permiso no se concede por accidente.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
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
  const [sel, setSel] = useState<number | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // Teclado: 1…n elige, Enter manda. Solo cuando el foco no está en un campo (ahí las teclas son tuyas).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Con dos conversaciones al lado, las teclas son de la que usas.
      if (root.current?.closest(".pane:not(.is-on)")) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable)) return;
      if (!root.current || !root.current.isConnected || disabled) return;
      if (e.key === "Enter" && sel !== null) {
        e.preventDefault();
        onPick(options[sel].label);
      } else if (/^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const i = Number(e.key) - 1;
        if (i < options.length) {
          e.preventDefault();
          setSel(i);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sel, options, onPick, disabled]);
  return (
    <div ref={root} className={`dec${kind === "perm" ? " dec--perm" : ""}`} data-need={need} role="group" aria-label={LABEL[kind]}>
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
      <div className="dec-opts" role="radiogroup">
        {options.map((o, i) => {
          const on = i === sel;
          return (
            <button
              key={o.label}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={disabled}
              className={`dopt${on ? " is-on" : ""}${o.rec ? " is-rec" : ""}`}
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
                <kbd className="k">{i + 1}</kbd>
              </span>
            </button>
          );
        })}
      </div>
      <div className="dec-foot">
        {children}
        <span className="dec-keys">
          <kbd>1</kbd>…<kbd>{Math.min(options.length, 9)}</kbd> elige · <kbd>Enter</kbd> manda
        </span>
      </div>
    </div>
  );
}
