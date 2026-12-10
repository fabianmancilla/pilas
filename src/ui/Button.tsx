/**
 * Botones del sistema de diseño (docs/DESIGN.md › Acciones): dos tamaños fijos (32 y 28 px) y cuatro
 * variantes. Como máximo una principal por tarjeta, a la derecha, y su etiqueta dice el resultado.
 */
import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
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

export type MenuOption = { label: ReactNode; hint?: ReactNode; onSelect: () => void; key: string };

/**
 * Menú que crece desde su botón: ↑/↓ entre opciones, Enter elige, Esc lo cierra y regresa el foco al
 * botón. Un clic afuera también lo cierra.
 */
export function PopMenu({ options, onClose, below, empty }: { options: MenuOption[]; onClose: (refocus: boolean) => void; below?: boolean; empty?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
    const away = (e: PointerEvent) => {
      if (!ref.current?.parentElement?.contains(e.target as Node)) close.current(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, []);
  return (
    <div
      ref={ref}
      className={`pop-menu${below ? " below" : ""}`}
      role="menu"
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
      {options.map((o) => (
        <button
          key={o.key}
          type="button"
          role="menuitem"
          onClick={() => {
            onClose(false);
            o.onSelect();
          }}
        >
          <b>{o.label}</b>
          {o.hint && <small>{o.hint}</small>}
        </button>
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
