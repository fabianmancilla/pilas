/**
 * El turno (v1, docs/DESIGN.md › Conversación): de tu instrucción hasta lo que Pilas entregó. Una línea
 * quieta arriba dice cuándo, cuánto tardó y cuánto trabajó; se pliega entero. Cuando terminó, cierra con
 * la entrega: una línea con los archivos que cambió y la entrada a «Ver cambios».
 */
import { useState, type ReactNode } from "react";
import { Icon } from "../icons";
import { hm, span } from "./time";

export function base(p: string): string {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}

export function Turn({
  n,
  start,
  end,
  steps,
  files,
  onOpenResults,
  children,
}: {
  /** Número del turno cuando la conversación está entera a la vista; si no, no se numera. */
  n: number | null;
  start: number;
  /** Cuándo terminó el turno; `null` si sigue abierto (algo todavía corre o escribe). */
  end: number | null;
  steps: number;
  files: string[];
  onOpenResults?: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  // Sin hora de fin conocida (0 en conversaciones sin marca de tiempo) cuenta como abierto: con `end && …`
  // React pintaba un «0» suelto en la línea y debajo del turno.
  const done = !!end && end > 0;
  return (
    <section className={`turn${open ? " open" : ""}`}>
      <button type="button" className="turn-cap" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <Icon name="chev" small className="chev" />
        <b>{n !== null ? `Turno ${n}` : "Turno"}</b>
        {start > 0 && (
          <span>
            {hm(start)}
            {done ? ` → ${hm(end!)}` : ""}
          </span>
        )}
        {done && start > 0 && <span>{span(end! - start)}</span>}
        {steps > 0 && <span>{steps} pasos</span>}
        {files.length > 0 && <span>{`${files.length} archivo${files.length > 1 ? "s" : ""}`}</span>}
        <span className="rule" />
      </button>
      <div className="turn-body" hidden={!open}>
        {children}
        {done && (steps > 0 || files.length > 0) && <Delivery steps={steps} files={files} onOpenResults={onOpenResults} />}
      </div>
    </section>
  );
}

/** La entrega: cierra un turno terminado con lo que quedó. Plana: una línea, no otra tarjeta. */
function Delivery({ steps, files, onOpenResults }: { steps: number; files: string[]; onOpenResults?: () => void }) {
  return (
    <div className="deliver" role="group" aria-label="Entrega">
      <Icon name="check" small className="ok" />
      <span className="lbl">Entregó</span>
      <span className="sum">{steps > 0 ? `${steps} pasos` : ""}</span>
      {files.slice(0, 4).map((f) => (
        <code key={f} title={f}>
          {base(f)}
        </code>
      ))}
      {files.length > 4 && <span className="muted">+{files.length - 4}</span>}
      {onOpenResults && files.length > 0 && (
        <button type="button" className="linkbtn" onClick={onOpenResults}>
          Ver cambios
        </button>
      )}
    </div>
  );
}
