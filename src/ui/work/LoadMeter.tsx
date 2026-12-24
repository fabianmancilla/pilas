/**
 * Cuánto lleva la conversación (work/load.ts), junto a los controles de la caja de escribir. Es un dato, no una
 * alarma: gris, y su arco pasa a naranja cerca del tope. Un clic dice qué significa y ofrece seguir en otra.
 */
import { useRef, useState } from "react";
import { tokensText, type Load } from "../../work/load";
import { PopMenu, type MenuOption } from "../Button";

const R = 5.5;
const AROUND = 2 * Math.PI * R;

export function LoadMeter({ load, full, options }: { load: Load; /** Desde qué parte pasa a naranja (`fullAt`). */ full: number; options: MenuOption[] }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const k = load.window ? Math.min(1, load.tokens / load.window) : null;
  const n = tokensText(load.tokens);
  const said = `${n}${n.includes("mill") ? " de" : ""} tokens${load.window ? ` de ${tokensText(load.window)}` : ""}`;
  return (
    <span className="load">
      <button
        ref={button}
        type="button"
        className={`load-btn${k !== null && k >= full ? " is-full" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Carga de la conversación: ${said}`}
        title={`Lleva ${said}. Cada mensaje la vuelve a leer completa; al llenarse, el modelo resume lo anterior y pierde detalle.`}
        onClick={() => setOpen((v) => !v)}
      >
        {k !== null && (
          <svg viewBox="0 0 14 14" aria-hidden="true">
            <circle cx="7" cy="7" r={R} />
            <circle cx="7" cy="7" r={R} className="on" strokeDasharray={`${Math.max(0.03, k) * AROUND} ${AROUND}`} />
          </svg>
        )}
        {k !== null ? `${Math.max(1, Math.round(k * 100))} %` : tokensText(load.tokens)}
      </button>
      {open && (
        <PopMenu
          options={options.map((o) => ({ ...o, group: `Lleva ${said}` }))}
          onClose={(refocus) => {
            setOpen(false);
            if (refocus) button.current?.focus();
          }}
        />
      )}
    </span>
  );
}
