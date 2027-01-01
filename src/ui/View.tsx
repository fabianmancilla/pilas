/**
 * La vista de una sección (docs/DESIGN.md › Vistas; F5.4): el panel de vidrio donde vive, su encabezado
 * (título, una frase, acciones a la derecha y lo que la sección necesite debajo) y sus pestañas. Lo usan
 * Proyecto, Equipo, Memoria, Rutinas y Ajustes; Inicio (Actividad) y la Tarea (lienzo) tienen la suya.
 *
 *   <ViewPanel id="team" title="Equipo" sub="…" tabs={<ViewTabs … />}>
 *     <ViewBody>…</ViewBody>
 *   </ViewPanel>
 *
 * `scrollAll`: el encabezado se desplaza con el contenido (encabezados altos, como el del proyecto con su
 * carpeta); sin él, el encabezado y las pestañas se quedan y solo el cuerpo se desplaza.
 */
import { createContext, useContext, useRef, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { Counter } from "./Badge";
import { Icon, type IconName } from "./icons";
import { useMarker } from "./motion";
import { rovingKeys, tabStop } from "./roving";

const ScrollAll = createContext(false);

export function ViewPanel({
  id,
  title,
  sub,
  actions,
  meta,
  tabs,
  scrollAll,
  className,
  children,
}: {
  /** Prefijo de ids (el título es `${id}-title`) y clase de la vista (`.${id}`). */
  id: string;
  /** Sin título no hay encabezado (una página interna pone el suyo, como un agente abierto en Equipo). */
  title?: ReactNode;
  sub?: ReactNode;
  /** A la derecha del título: botones chicos de la sección («Traer…», «Cerrar proyecto»). */
  actions?: ReactNode;
  /** Debajo de la frase: lo que la sección necesita a la vista (la carpeta y los predeterminados del proyecto). */
  meta?: ReactNode;
  tabs?: ReactNode;
  scrollAll?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const head = title !== undefined && (
    <>
      <header className="vp-head" data-tauri-drag-region="deep">
        <div className="vp-title">
          <h1 id={`${id}-title`}>{title}</h1>
          {actions && <div className="vp-actions">{actions}</div>}
        </div>
        {sub && <div className="vp-sub">{sub}</div>}
        {meta && <div className="vp-meta">{meta}</div>}
      </header>
      {tabs}
    </>
  );
  return (
    <div className={["view", id, className].filter(Boolean).join(" ")}>
      <section className={`panel view-panel ${id}-panel${scrollAll ? " is-scroll-all" : ""}`} aria-labelledby={title !== undefined ? `${id}-title` : undefined}>
        <ScrollAll.Provider value={!!scrollAll}>
          {scrollAll ? (
            <div className="scroll vp-scroll">
              {head}
              {children}
            </div>
          ) : (
            <>
              {head}
              {children}
            </>
          )}
        </ScrollAll.Provider>
      </section>
    </div>
  );
}

/** El cuerpo de la vista: se desplaza solo (salvo con `scrollAll`) y centra una columna de lectura. `wide`
 *  la deja ocupar todo el ancho (tableros, columnas). */
export function ViewBody({ children, wide, className, ref }: { children: ReactNode; wide?: boolean; className?: string; ref?: Ref<HTMLDivElement> }) {
  const all = useContext(ScrollAll);
  const inner = <div ref={ref} className={["vp-inner", wide ? "is-wide" : "", className].filter(Boolean).join(" ")}>{children}</div>;
  return all ? <div className="vp-body">{inner}</div> : <div className="scroll vp-scroll vp-body">{inner}</div>;
}

export type ViewTab<K extends string> = { key: K; label: ReactNode; count?: number; countTitle?: string; icon?: IconName };

/** Pestañas de la vista: subrayado del acento en la elegida; ←/→ mueven y eligen (una sola parada de Tab).
 *  `end` va a la derecha en el mismo renglón (Lista · Tablero). */
export function ViewTabs<K extends string>({
  tabs,
  value,
  onPick,
  label,
  end,
  className,
}: {
  tabs: ViewTab<K>[];
  value: K;
  onPick: (k: K) => void;
  label: string;
  end?: ReactNode;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  useMarker(box, '[aria-selected="true"]');
  return (
    <div className={["vp-tabs-row", className].filter(Boolean).join(" ")}>
      <div ref={box} className="vp-tabs" role="tablist" aria-label={label} onKeyDown={rovingKeys}>
        <i className="ind" aria-hidden="true" />
        {tabs.map((t) => (
          <button key={t.key} type="button" className="vp-tab" role="tab" aria-selected={value === t.key} tabIndex={tabStop(value === t.key)} onClick={() => onPick(t.key)}>
            {t.icon && <Icon name={t.icon} small />}
            {t.label}
            {!!t.count && <Counter value={t.count} tone="calm" title={t.countTitle} />}
          </button>
        ))}
      </div>
      {end && <div className="vp-tabs-end">{end}</div>}
    </div>
  );
}

/** Elegir uno entre pocos que cambian cómo se ve o qué se arma (Lista · Tablero; Cada día · Ciertos días…):
 *  un carril tallado con la opción elegida en relieve. Teclado: ←/→ eligen. */
export type SegmentedOption<V extends string> = {
  value: V;
  /** Sin `label`, solo el ícono: entonces `ariaLabel` (o `title`) dice qué es. */
  label?: ReactNode;
  icon?: IconName;
  title?: string;
  ariaLabel?: string;
};

export function Segmented<V extends string>({
  value,
  options,
  onChange,
  label,
  labelledBy,
  size = "md",
  role = "radiogroup",
  block,
  disabled,
  className,
}: {
  value: V;
  options: SegmentedOption<V>[];
  onChange: (v: V) => void;
  /** Qué se elige (lector de pantalla); o `labelledBy` si ya hay un rótulo visible. */
  label?: string;
  labelledBy?: string;
  size?: "md" | "sm";
  /** `tablist` cuando cambia qué se ve (Lista · Tablero); `radiogroup` cuando es un dato de un formulario. */
  role?: "radiogroup" | "tablist";
  /** Ocupa todo el ancho, con las opciones repartidas (un campo de formulario). */
  block?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const item = role === "tablist" ? "tab" : "radio";
  const box = useRef<HTMLDivElement>(null);
  useMarker(box, ".is-on");
  return (
    <div
      ref={box}
      className={["segmented", size === "sm" && "segmented--sm", block && "segmented--block", className].filter(Boolean).join(" ")}
      role={role}
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-disabled={disabled || undefined}
      onKeyDown={(e: KeyboardEvent<HTMLElement>) => rovingKeys(e)}
    >
      <i className="ind" aria-hidden="true" />
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role={item}
            {...(role === "tablist" ? { "aria-selected": on } : { "aria-checked": on })}
            tabIndex={tabStop(on || (o === options[0] && !options.some((x) => x.value === value)))}
            className={[on && "is-on", o.label === undefined && "is-icon"].filter(Boolean).join(" ") || undefined}
            title={o.title ?? (o.label === undefined ? o.ariaLabel : undefined)}
            aria-label={o.ariaLabel}
            disabled={disabled}
            onClick={() => onChange(o.value)}
          >
            {o.icon && <Icon name={o.icon} small />}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** Un grupo con su rótulo dentro de una vista (Backlog · Siguiente; Modelos · Permisos): rótulo en versalitas
 *  con su número y, a la derecha, un enlace o acción chica. Sin caja: la caja la pone lo que va dentro. */
export function ViewSection({
  title,
  count,
  end,
  children,
  className,
  id,
}: {
  title: ReactNode;
  count?: number | string;
  end?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section className={["vsec", className].filter(Boolean).join(" ")} aria-labelledby={id} data-flip={typeof title === "string" ? `h:${title}` : undefined}>
      <div className="vsec-head">
        <h2 id={id}>
          {title}
          {count !== undefined && <span className="vsec-count">{count}</span>}
        </h2>
        {end && <div className="vsec-end">{end}</div>}
      </div>
      {children}
    </section>
  );
}
