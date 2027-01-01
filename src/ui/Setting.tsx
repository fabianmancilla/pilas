/**
 * Un ajuste (docs/DESIGN.md › Formularios): qué es y para qué sirve, juntos a la izquierda; su control, a la derecha.
 * Lo usan Ajustes y sus secciones. `Choices`, cuando lo que importa es comparar qué hace cada opción. `Switch`, el interruptor del sistema: encendido o apagado, en lugar de la casilla
 * del navegador (que se ve distinta en cada plataforma y no sigue los tokens).
 */
import { useId, type ReactNode } from "react";

export function Switch({ checked, onChange, id, label, disabled, title }: { checked: boolean; onChange: (on: boolean) => void; /** El `id` del ajuste: tocar su nombre también lo cambia. */ id?: string; /** Su nombre, si no hay un rótulo a la vista. */ label?: string; disabled?: boolean; title?: string }) {
  return <button type="button" id={id} className="sw" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} title={title} onClick={() => onChange(!checked)} />;
}

/** Una entre varias, con lo que hace cada una a la vista: para lo que conviene comparar antes de elegir. Se mueve con las flechas. */
export function Choices<V extends string>({ label, value, onChange, options }: { label: string; value: V; onChange: (v: V) => void; options: { value: V; label: string; help: string }[] }) {
  const name = useId();
  return (
    <div className="choices" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <label key={o.value} className="choice">
          <input type="radio" name={name} checked={o.value === value} onChange={() => onChange(o.value)} />
          <b>{o.label}</b>
          <span className="set-help">{o.help}</span>
        </label>
      ))}
    </div>
  );
}

export function SettingRow({ label, help, htmlFor, id, stack, children }: { label: ReactNode; /** Para qué sirve, en una o dos frases. */ help?: ReactNode; htmlFor?: string; /** `id` del rótulo, para `aria-labelledby`. */ id?: string; /** El control va debajo, a todo lo ancho. */ stack?: boolean; children?: ReactNode }) {
  return (
    <div className={`set-row${stack ? " is-stack" : ""}`}>
      <div className="set-txt">
        <label id={id} htmlFor={htmlFor}>
          {label}
        </label>
        {help && <div className="set-help">{help}</div>}
      </div>
      {children && <div className="set-ctl">{children}</div>}
    </div>
  );
}
