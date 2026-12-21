/** Etiquetas planas (docs/DESIGN.md › Etiquetas): estado, datos y contadores. Sin relieve. */
import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import { useBump } from "./motion";

/** El vocabulario de estados: la misma palabra, color e ícono en toda la app. */
export type StateTone = "need" | "review" | "fail" | "ok" | "routine" | "run" | "queued";

export function StateBadge({ tone, icon, children }: { tone: StateTone; icon?: IconName; children: ReactNode }) {
  return (
    <span className={`state-badge state-badge--${tone}`}>
      {tone === "run" ? <span className="live" aria-hidden="true" /> : icon && <Icon name={icon} small />}
      {children}
    </span>
  );
}

/**
 * Dato que sirve para decidir («2 archivos», un comando en mono, «git»). Se corta con «…» si no cabe.
 * `accent`: dice a qué pertenece («ya es «Pilas»»); `warn`: una advertencia que puedes aceptar (vencida);
 * `small`: en filas densas (listas de carpetas, filas de tareas).
 */
export function Tag({
  code,
  title,
  icon,
  tone,
  small,
  children,
}: {
  code?: boolean;
  title?: string;
  icon?: IconName;
  tone?: "accent" | "warn";
  small?: boolean;
  children: ReactNode;
}) {
  const cls = ["tag", code && "tag--code", tone && `tag--${tone}`, small && "tag--sm"].filter(Boolean).join(" ");
  return (
    <span className={cls} title={title}>
      {icon && <Icon name={icon} small />}
      <span className="tag-text">{children}</span>
    </span>
  );
}

/** El estado de una tarea o conversación en un ícono (Actividad, filas del proyecto, tablero, ruta): el
 *  mismo vocabulario en toda la app. `working` gira; `need` y `waiting` en ámbar; `fail` en rojo. */
export type TaskState = "working" | "waiting" | "queued" | "need" | "fail" | "review" | "doing" | "next" | "todo" | "done" | "stopped" | "archived";
const STATE_ICON: Record<Exclude<TaskState, "working">, IconName> = {
  waiting: "alert",
  queued: "clock",
  need: "alert",
  fail: "fail",
  review: "eye",
  doing: "play",
  next: "half",
  todo: "circle",
  done: "check",
  stopped: "stop",
  archived: "minus",
};

export function StateIcon({ st, label, className }: { st: TaskState; label?: string; className?: string }) {
  return (
    <span className={["st-icon", st, className].filter(Boolean).join(" ")} title={label} aria-label={label} role={label ? "img" : undefined}>
      {st === "working" ? <span className="spin" aria-hidden="true" /> : <Icon name={STATE_ICON[st]} small />}
    </span>
  );
}

/** Contador teñido: ámbar = te necesita, azul = corre, gris = lo demás. Brinca cuando cambia. */
export function Counter({ value, tone = "warn", className, title }: { value: number; tone?: "warn" | "run" | "calm"; className?: string; title?: string }) {
  const ref = useBump<HTMLSpanElement>(value);
  return (
    <span ref={ref} className={["counter", tone !== "warn" && `counter--${tone}`, className].filter(Boolean).join(" ")} title={title}>
      {value}
    </span>
  );
}
