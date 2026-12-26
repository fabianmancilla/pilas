/**
 * Botones del sistema de diseño (docs/DESIGN.md › Acciones): dos tamaños fijos (32 y 28 px) y cuatro
 * variantes. Como máximo una principal por tarjeta, a la derecha, y su etiqueta dice el resultado.
 */
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { place } from "./place";
import { Icon, type IconName } from "./icons";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & {
  variant?: ButtonVariant;
  size?: "md" | "sm";
  icon?: IconName;
  /** Atajo que muestra su ayuda («Ctrl Z»). */
  kbd?: string;
  /** Enviando: un círculo que gira en lugar del ícono; no se puede volver a presionar. */
  sending?: boolean;
};

export function Button({ variant = "secondary", size = "md", icon, kbd, sending, className, children, ...rest }: ButtonProps) {
  const cls = ["btn", variant !== "secondary" && `btn--${variant}`, size === "sm" && "btn--sm", sending && "is-sending", className].filter(Boolean).join(" ");
  return (
    <button type="button" className={cls} data-kbd={kbd} aria-busy={sending || undefined} {...rest}>
      {sending ? <span className={`spin${variant === "primary" ? " light" : ""}`} /> : icon && <Icon name={icon} small />}
      {children}
    </button>
  );
}

export function IconButton({
  icon,
  label,
  kbd,
  className,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type" | "title"> & { icon: IconName; label: string; kbd?: string }) {
  return (
    <button type="button" className={["iconbtn", className].filter(Boolean).join(" ")} title={label} aria-label={label} data-kbd={kbd} {...rest}>
      <Icon name={icon} />
    </button>
  );
}

/**
 * Opción de un menú o de una lista (Select). `group` dibuja un encabezado la primera vez que aparece;
 * `selected` e `icon` son para las listas (rol listbox): la elegida lleva su palomita.
 */
export type MenuOption = {
  label: ReactNode;
  hint?: ReactNode;
  onSelect: () => void;
  key: string;
  selected?: boolean;
  icon?: IconName;
  group?: string;
};

/**
 * Menú que crece desde su botón: ↑/↓ entre opciones, Enter elige, Esc lo cierra y regresa el foco al
 * botón. Un clic afuera también lo cierra. Con `listbox` es una lista de elección (las opciones marcan
 * la elegida); los grupos (`group`) dibujan su encabezado.
 */
export function PopMenu({ options, onClose, below, empty, listbox, many, align = "end" }: { options: MenuOption[]; onClose: (refocus: boolean) => void; below?: boolean; empty?: ReactNode; listbox?: boolean; /** Se marcan varias: elegir una no cierra la lista. */ many?: boolean; /** De qué lado del control crece la lista: hacia la derecha (`start`) o hacia la izquierda (`end`). */ align?: "start" | "end" }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    if (ref.current) place(ref.current, !!below);
  }, [below]);
  useEffect(() => {
    // En una lista, el foco empieza en la opción elegida (si la hay) para no perderla de vista.
    (ref.current?.querySelector<HTMLButtonElement>("button[aria-selected=true]") ?? ref.current?.querySelector<HTMLButtonElement>("button"))?.focus({ preventScroll: true });
    const away = (e: PointerEvent) => {
      if (!ref.current?.parentElement?.contains(e.target as Node)) close.current(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, []);
  return (
    <div
      ref={ref}
      className={`pop-menu${below ? " below" : ""}${listbox ? " is-list" : ""}${align === "start" ? " is-start" : ""}`}
      role={listbox ? "listbox" : "menu"}
      aria-label={listbox ? "Opciones" : undefined}
      aria-multiselectable={many || undefined}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          const bs = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
          const i = bs.indexOf(document.activeElement as HTMLButtonElement);
          bs[(i + (e.key === "ArrowDown" ? 1 : -1) + bs.length) % bs.length]?.focus();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose(true);
        }
      }}
    >
      {options.length === 0 && empty ? <div className="pop-empty">{empty}</div> : null}
      {options.map((o, i) => (
        <Fragment key={o.key}>
          {o.group && options[i - 1]?.group !== o.group ? <div className="pop-group">{o.group}</div> : null}
          <button
            type="button"
            role={listbox ? "option" : "menuitem"}
            aria-selected={listbox ? !!o.selected : undefined}
            className={o.selected ? "is-selected" : undefined}
            onClick={() => {
              if (!many) onClose(false);
              o.onSelect();
            }}
          >
            {o.icon && <Icon name={o.icon} small />}
            <b>{o.label}</b>
            {o.hint && <small>{o.hint}</small>}
            {listbox && <span className="pop-check">{o.selected && <Icon name="check" small />}</span>}
          </button>
        </Fragment>
      ))}
    </div>
  );
}

/** Acción principal con variantes («Permitir ▾»): una sola perilla en un solo carril. */
export function SplitButton({
  label,
  icon,
  onClick,
  options,
  disabled,
  menuLabel = "Más opciones",
}: {
  label: ReactNode;
  icon?: IconName;
  onClick: () => void;
  options: MenuOption[];
  disabled?: boolean;
  menuLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const caret = useRef<HTMLButtonElement>(null);
  return (
    <span className="split-btn">
      <Button variant="primary" icon={icon} onClick={onClick} disabled={disabled}>
        {label}
      </Button>
      <button
        ref={caret}
        type="button"
        className="btn btn--primary split-caret"
        aria-label={menuLabel}
        title={menuLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="chev" small />
      </button>
      {open && (
        <PopMenu
          options={options}
          onClose={(refocus) => {
            setOpen(false);
            if (refocus) caret.current?.focus();
          }}
        />
      )}
    </span>
  );
}
