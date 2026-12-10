/** Etiquetas planas (docs/DESIGN.md › Etiquetas): estado, datos y contadores. Sin relieve. */
import type { ReactNode } from "react";
import { Icon, type IconName } from "./icons";
import { useBump } from "./motion";

/** El vocabulario de estados: la misma palabra, color e ícono en toda la app. */
export type StateTone = "need" | "review" | "fail" | "ok" | "routine";

export function StateBadge({ tone, icon, children }: { tone: StateTone; icon?: IconName; children: ReactNode }) {
  return (
    <span className={`state-badge state-badge--${tone}`}>
      {icon && <Icon name={icon} small />}
      {children}
    </span>
  );
}

/** Dato que sirve para decidir («2 archivos», un comando en mono). Se corta con «…» si no cabe. */
export function Tag({ code, title, children }: { code?: boolean; title?: string; children: ReactNode }) {
  return (
    <span className={`tag${code ? " tag--code" : ""}`} title={title}>
      <span className="tag-text">{children}</span>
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
