/**
 * Un renglón que se abre (docs/DESIGN.md › Datos): qué es, cuánto, y al tocarlo el detalle ahí mismo. `strip` es
 * un dibujo del dato que se ve sin abrirlo. Sin `children` es solo el dato, no un botón.
 */
import { useRef, useState, type ReactNode } from "react";
import { Icon } from "./icons";
import { collapse } from "./motion";

export function Fold({ label, value, strip, title, children }: { label: string; value?: ReactNode; strip?: ReactNode; title?: string; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const toggle = async () => {
    if (open && body.current) await collapse(body.current, false);
    setOpen(!open);
    if (!open) requestAnimationFrame(() => body.current && void collapse(body.current, true));
  };
  const head = (
    <>
      <span className="fold-l">{label}</span>
      <span className="fold-v">{value}</span>
      {children != null && <Icon name="chev" small className="fold-c" />}
      {strip}
    </>
  );
  return (
    <div className={`fold-row${open ? " is-open" : ""}`}>
      {children != null ? (
        <button type="button" className="fold-h" aria-expanded={open} title={title} onClick={() => void toggle()}>
          {head}
        </button>
      ) : (
        <div className="fold-h" title={title}>
          {head}
        </div>
      )}
      {open && (
        <div ref={body} className="fold-b">
          {children}
        </div>
      )}
    </div>
  );
}
