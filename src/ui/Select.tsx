/**
 * Lista de elección del sistema de diseño (docs/DESIGN.md › Acciones): sustituye al `<select>` nativo
 * (que en cada plataforma se ve distinto y no sigue los tokens). Es un botón con la opción elegida y, al
 * abrirlo, la lista del DS (PopMenu en modo listbox): ↑/↓, Enter elige, Esc cierra y devuelve el foco;
 * la elegida lleva palomita y el foco empieza en ella.
 *
 * `variant`:
 * - `button` (por defecto): la tecla 3D del sistema, para formularios y encabezados.
 * - `quiet`: texto plano con un caret, para lo que vive en una línea de estado (modelo, permisos).
 *
 * En una línea estrecha, el botón cerrado puede decir menos que la lista: `short` de cada opción (p. ej.
 * «alto» en vez de «razonamiento alto») y `icon` del control, que dice QUÉ se elige (el de la opción, si
 * trae uno, gana).
 */
import { useRef, useState, type ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import { PopMenu } from "./Button";
import { useBump } from "./motion";

export type SelectOption<V extends string = string> = {
  value: V;
  label: ReactNode;
  hint?: ReactNode;
  icon?: IconName;
  group?: string;
  /** Lo que dice el botón cerrado con esta opción elegida; la lista siempre muestra `label`. */
  short?: ReactNode;
};

export function Select<V extends string>({
  value,
  options,
  onChange,
  disabled,
  title,
  variant = "button",
  size = "md",
  className,
  ariaLabel,
  below,
  align = "end",
  icon,
}: {
  value: V | "";
  options: SelectOption<V>[];
  onChange: (value: V) => void;
  disabled?: boolean;
  title?: string;
  variant?: "button" | "quiet";
  size?: "md" | "sm";
  className?: string;
  ariaLabel?: string;
  /** La lista crece hacia abajo (encabezados); por defecto crece hacia arriba (cajas de abajo). */
  below?: boolean;
  /** La lista crece hacia la derecha desde el control (`start`) o hacia la izquierda (`end`, por defecto). */
  align?: "start" | "end";
  /** Ícono del botón cuando la opción elegida no trae uno: qué se está eligiendo. */
  icon?: IconName;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const current = options.find((o) => o.value === value);
  // La etiqueta brinca cuando el valor cambia: se nota qué se eligió sin leer la lista.
  const label = useBump<HTMLSpanElement>(value);
  const cls = ["select", variant === "quiet" ? "select--quiet" : "", className].filter(Boolean).join(" ");
  return (
    <span className={cls}>
      <button
        ref={btn}
        type="button"
        className={variant === "quiet" ? "select-btn" : `btn select-btn${size === "sm" ? " btn--sm" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={title}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {(current?.icon ?? icon) && <Icon name={(current?.icon ?? icon)!} small />}
        <span ref={label} className="select-label">
          {current ? (current.short ?? current.label) : "…"}
        </span>
        <Icon name="chev" small className="select-caret" />
      </button>
      {open && (
        <PopMenu
          listbox
          below={below}
          align={align}
          options={options.map((o) => ({ key: o.value, label: o.label, hint: o.hint, icon: o.icon, group: o.group, selected: o.value === value, onSelect: () => onChange(o.value) }))}
          onClose={(refocus) => {
            setOpen(false);
            if (refocus) btn.current?.focus();
          }}
        />
      )}
    </span>
  );
}

/** Lo mismo cuando se pueden marcar varias: cada una con su palomita, y la lista sigue abierta hasta que sales de ella. */
export function SelectMany({ label, options, onToggle, disabled, title, ariaLabel, below, align = "end", icon }: {
  /** Lo que dice el botón cerrado: el resumen de lo marcado. */
  label: string;
  options: (Omit<SelectOption, "short"> & { selected: boolean })[];
  onToggle: (value: string) => void;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  below?: boolean;
  align?: "start" | "end";
  icon?: IconName;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const text = useBump<HTMLSpanElement>(label);
  return (
    <span className="select select--quiet">
      <button ref={btn} type="button" className="select-btn" aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel && `${ariaLabel}: ${label}`} title={title} disabled={disabled} onClick={() => setOpen((v) => !v)}>
        {icon && <Icon name={icon} small />}
        <span ref={text} className="select-label">
          {label}
        </span>
        <Icon name="chev" small className="select-caret" />
      </button>
      {open && (
        <PopMenu
          listbox
          many
          below={below}
          align={align}
          options={options.map((o) => ({ key: o.value, label: o.label, hint: o.hint, icon: o.icon, group: o.group, selected: o.selected, onSelect: () => onToggle(o.value) }))}
          onClose={(refocus) => {
            setOpen(false);
            if (refocus) btn.current?.focus();
          }}
        />
      )}
    </span>
  );
}
