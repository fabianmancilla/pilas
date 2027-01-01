/**
 * Botones del sistema de diseño (docs/DESIGN.md › Acciones): dos tamaños fijos (32 y 28 px) y cuatro
 * variantes. Como máximo una principal por tarjeta, a la derecha, y su etiqueta dice el resultado.
 */
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type Ref } from "react";
import { place } from "./place";
import { Icon, type IconName } from "./icons";
import { useLeave } from "./motion";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & {
  ref?: Ref<HTMLButtonElement>;
  variant?: ButtonVariant;
  size?: "md" | "sm";
  icon?: IconName;
  /** Atajo que muestra su ayuda («Ctrl Z»). */
  kbd?: string;
  /** Enviando: un círculo que gira en lugar del ícono; no se puede volver a presionar. */
  sending?: boolean;
};

export function Button({ variant = "secondary", size = "md", icon, kbd, sending, className, children, onClick, ...rest }: ButtonProps) {
  const cls = ["btn", variant !== "secondary" && `btn--${variant}`, size === "sm" && "btn--sm", sending && "is-sending", className].filter(Boolean).join(" ");
  return (
    <button type="button" className={cls} data-kbd={kbd} aria-busy={sending || undefined} {...rest} onClick={sending ? undefined : onClick}>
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
  /** Elegirla enseña estas en su lugar (Esc regresa); sin ellas, corre `onSelect`. */
  sub?: MenuOption[];
};

/** A qué opción va una tecla: ↑/↓, Inicio, Fin o la letra con la que empieza (sin distinguir acentos). */
function goesTo(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }, i: number, bs: HTMLButtonElement[]): number {
  const at = { ArrowDown: (i + 1) % bs.length, ArrowUp: (Math.max(i, 0) + bs.length - 1) % bs.length, Home: 0, End: bs.length - 1 }[e.key];
  if (at !== undefined) return at;
  if (e.key.length !== 1 || e.key === " " || e.metaKey || e.ctrlKey || e.altKey) return -1;
  const flat = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const next = [...bs.keys()].map((n) => (n + i + 1) % bs.length);
  return next.find((n) => flat(bs[n].querySelector("b")?.textContent ?? "").startsWith(flat(e.key))) ?? -1;
}

/**
 * Menú que crece desde su botón: ↑/↓, Inicio, Fin o una letra van a cada opción, Enter elige, Esc o Tab lo cierran. Al elegir o cerrar con el teclado el foco
 * regresa al botón que lo abrió (el que lleva `aria-expanded` junto al menú), así que un diálogo abierto desde aquí también
 * sabe a dónde volver. Un clic afuera también lo cierra. Con `listbox` es una lista de elección (las opciones marcan la
 * elegida); los grupos (`group`) dibujan su encabezado.
 */
export function PopMenu({ options, onClose, below, empty, listbox, many, align = "end" }: { options: MenuOption[]; onClose: () => void; below?: boolean; empty?: ReactNode; listbox?: boolean; /** Se marcan varias: elegir una no cierra la lista. */ many?: boolean; /** De qué lado del control crece la lista: hacia la derecha (`start`) o hacia la izquierda (`end`). */ align?: "start" | "end" }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [inside, setInside] = useState<MenuOption | null>(null);
  const [mouse, setMouse] = useState(() => !document.activeElement?.matches("button:focus-visible, [tabindex]:focus-visible"));
  const list = inside?.sub?.map((o) => ({ ...o, group: String(inside.label) })) ?? options;
  const back = () => ref.current?.parentElement?.querySelector<HTMLElement>("[aria-expanded]")?.focus({ preventScroll: true });
  useLeave(ref);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    place(el, !!below);
    // Se llama como el botón que lo abrió.
    const by = el.parentElement?.querySelector("[aria-expanded]");
    el.setAttribute("aria-label", by?.getAttribute("aria-label") || by?.textContent || "Opciones");
  }, [below]);
  useEffect(() => {
    // En una lista, el foco empieza en la opción elegida (si la hay) para no perderla de vista. Con el ratón, en ninguna: la
    // primera no se vería marcada y Enter la elegiría.
    const chosen = ref.current?.querySelector<HTMLElement>("button[aria-selected=true]");
    (chosen ?? (mouse ? ref.current : ref.current?.querySelector<HTMLElement>("button")))?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inside]);
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (!ref.current?.parentElement?.contains(e.target as Node)) close.current();
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, []);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className={`pop-menu${below ? " below" : ""}${listbox ? " is-list" : ""}${align === "start" ? " is-start" : ""}`}
      role={listbox ? "listbox" : "menu"}
      aria-multiselectable={many || undefined}
      data-by={mouse ? "mouse" : undefined}
      onPointerMove={(e) => {
        if (!e.movementX && !e.movementY) return;
        if (!mouse) setMouse(true);
        // La que señalas es la que elige Enter.
        (e.target as Element).closest("button")?.focus({ preventScroll: true });
      }}
      onKeyDown={(e) => {
        const bs = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
        const i = bs.indexOf(document.activeElement as HTMLButtonElement);
        const to = goesTo(e, i, bs);
        if (bs[to]) {
          e.preventDefault();
          e.stopPropagation();
          setMouse(false);
          bs[to].focus();
        } else if (e.key === "Tab") {
          // Salir con Tab lo cierra y sigue desde su botón, no desde el principio de la ventana.
          back();
          onClose();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (inside) return setInside(null);
          back();
          onClose();
        }
      }}
    >
      {list.length === 0 && empty ? <div className="pop-empty">{empty}</div> : null}
      {list.map((o, i) => (
        <Fragment key={o.key}>
          {o.group && list[i - 1]?.group !== o.group ? <div className="pop-group">{o.group}</div> : null}
          <button
            type="button"
            role={listbox ? "option" : "menuitem"}
            aria-selected={listbox ? !!o.selected : undefined}
            className={o.selected ? "is-selected" : undefined}
            onClick={() => {
              if (o.sub) return setInside(o);
              if (!many) back(), onClose();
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
  return (
    <span className="split-btn">
      <Button variant="primary" icon={icon} onClick={onClick} disabled={disabled}>
        {label}
      </Button>
      <button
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
          onClose={() => setOpen(false)}
        />
      )}
    </span>
  );
}
