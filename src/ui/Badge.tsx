/** Etiquetas planas (docs/DESIGN.md › Etiquetas): estado, datos y contadores. Sin relieve. */
import type { CSSProperties, ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import { useBump } from "./motion";

/** De quién es el turno (docs/DESIGN.md › Estado). `work`: trabaja Pilas, una gota con líquido; `queue`: la gota vacía;
 *  `turn`: te toca, un punto; `fail`: falló, una equis (el color solo no basta); `done`: entregó y no lo has visto, una
 *  palomita; `seen`: nada pendiente (guarda el lugar). */
export type FiloState = "work" | "turn" | "fail" | "queue" | "done" | "seen";

/**
 * El estado de lo que corre o te espera, igual en el menú, Inicio, el proyecto, los subagentes y los pasos.
 * `k` (0 a 1) es avance CONOCIDO (paso n de m): hasta ahí llega el líquido. Sin él, lo que trabaja va y
 * viene: un nivel inventado se leería como dato. El vidrio y el oleaje los dibuja glass.ts.
 * `at`: cuándo dio su última señal (ms); con él se agita al llegar una y se calma si no hay novedades.
 */
export function Filo({ st, k, at, label, className }: { st: FiloState; k?: number | null; at?: number; label?: string; className?: string }) {
  const known = st === "work" && k != null;
  return (
    <span
      className={["filo", `is-${st}`, st === "work" && !known && "is-open", className].filter(Boolean).join(" ")}
      style={known ? ({ "--k": Math.max(0.12, Math.min(1, k)) } as CSSProperties) : undefined}
      data-at={st === "work" ? at : undefined}
      title={label}
      aria-label={label}
      role={label ? "img" : undefined}
      aria-hidden={label ? undefined : true}
    >
      {st === "done" || st === "fail" ? <Icon name={st === "done" ? "check" : "x"} small /> : <i />}
    </span>
  );
}

/** El vocabulario de estados: la misma palabra, color e ícono en toda la app. */
export type StateTone = "need" | "review" | "fail" | "ok" | "routine" | "run" | "queued";

export function StateBadge({ tone, icon, children }: { tone: StateTone; icon?: IconName; children: ReactNode }) {
  return (
    <span className={`state-badge state-badge--${tone}`}>
      {tone === "run" ? <Filo st="work" /> : icon && <Icon name={icon} small />}
      {children}
    </span>
  );
}

/**
 * Dato que sirve para decidir («2 archivos», un comando en mono, «git»). Se corta con «…» si no cabe.
 * Sin caja — `accent`: dice a qué pertenece («ya es «Pilas»»); `warn`: una advertencia que puedes aceptar (vencida).
 * Con caja — `on`: lo vigente; `ok`, `err`: cómo salió; `attn`: revísalo antes de seguir. Con `onClick`, es un botón.
 * `small`: en filas densas (listas de carpetas, filas de tareas).
 */
export function Tag({
  code,
  title,
  icon,
  tone,
  small,
  onClick,
  children,
}: {
  code?: boolean;
  title?: string;
  icon?: IconName;
  tone?: "accent" | "warn" | "on" | "ok" | "err" | "attn";
  small?: boolean;
  onClick?: () => void;
  children: ReactNode;
}) {
  const cls = ["tag", code && "tag--code", tone && `tag--${tone}`, small && "tag--sm"].filter(Boolean).join(" ");
  const inside = (
    <>
      {icon && <Icon name={icon} small />}
      <span className="tag-text">{children}</span>
    </>
  );
  return onClick ? (
    <button type="button" className={cls} title={title} onClick={onClick}>
      {inside}
    </button>
  ) : (
    <span className={cls} title={title}>
      {inside}
    </span>
  );
}

/** El estado de una tarea donde se planea (tablero, ruta, listas de pendientes): lo que corre o te espera, con
 *  su filo; lo demás (siguiente, hecha, detenida…), con un ícono. */
export type TaskState = "working" | "waiting" | "queued" | "need" | "fail" | "review" | "doing" | "next" | "todo" | "done" | "stopped" | "archived";
const STATE_ICON: Partial<Record<TaskState, IconName>> = { doing: "play", next: "half", todo: "circle", done: "check", stopped: "stop", archived: "minus" };
/** Lo que corre, te espera o entregó, en filo; lo que no está en marcha no lleva. */
export const FILO_OF: Record<TaskState, FiloState> = { working: "work", waiting: "turn", need: "turn", queued: "queue", fail: "fail", review: "done", doing: "seen", next: "seen", todo: "seen", done: "seen", stopped: "seen", archived: "seen" };

export function StateIcon({ st, label, className }: { st: TaskState; label?: string; className?: string }) {
  const icon = STATE_ICON[st];
  return (
    <span className={["st-icon", st, className].filter(Boolean).join(" ")} title={label} aria-label={label} role={label ? "img" : undefined}>
      {icon ? <Icon name={icon} small /> : <Filo st={FILO_OF[st]} />}
    </span>
  );
}

/** Contador teñido: durazno = te necesita, lila = corre, gris = lo demás. Brinca cuando cambia. */
export function Counter({ value, tone = "warn", className, title }: { value: number; tone?: "warn" | "run" | "calm"; className?: string; title?: string }) {
  const ref = useBump<HTMLSpanElement>(value);
  return (
    <span ref={ref} className={["counter", tone !== "warn" && `counter--${tone}`, className].filter(Boolean).join(" ")} title={title}>
      {value}
    </span>
  );
}
