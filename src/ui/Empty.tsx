/**
 * Cuando no hay nada que enseñar (docs/DESIGN.md › Vacíos, carga y errores). Una pieza para los tres casos:
 *  - vacío: qué va a quedar aquí y, si se puede, cómo empezar (`action`);
 *  - `loading`: aún no llega. Tarda un momento en verse: lo de esta computadora casi siempre llega antes y nada parpadea;
 *  - `error`: qué falló, en una línea, y «Reintentar» (`onRetry`).
 * En una vista va al centro; dentro de una lista o de una tarjeta, en un renglón (`line`).
 */
import { useReducer, useState, type ReactNode } from "react";
import { Button } from "./Button";
import { Icon, type IconName } from "./icons";
import { QUIT_FROM } from "./keys";
import { needsRestart } from "../work/api";

export function Empty({
  icon,
  title,
  children,
  action,
  line,
  loading,
  error,
  onRetry,
}: {
  icon?: IconName;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  line?: boolean;
  loading?: boolean;
  error?: ReactNode;
  onRetry?: () => void;
}) {
  // Mientras carga puede fallar: manda el error.
  const what = error ? "is-error" : loading ? "is-loading" : "";
  return (
    <div className={["void", what, line && "is-line"].filter(Boolean).join(" ")} role={error ? "alert" : loading ? "status" : undefined}>
      {error ? <Icon name="alert" small={line} /> : loading ? <span className="spin" /> : icon && !line && <Icon name={icon} />}
      {title && !line && <b>{title}</b>}
      <p>{error ?? children ?? (loading ? "Cargando…" : null)}</p>
      {onRetry && error ? (
        <Button size="sm" icon="retry" onClick={onRetry}>
          Reintentar
        </Button>
      ) : (
        action
      )}
    </div>
  );
}

/** Qué decir cuando algo no se pudo leer. Con una Pilas abierta de antes (la ventana ya es nueva) no es una falla: falta reiniciarla. */
export const cantRead = (what: string, e: unknown) =>
  needsRestart(e) ? `Reinicia Pilas para ver ${what} (${QUIT_FROM} y ábrela otra vez).` : `No pude leer ${what}: ${String(e).replace(/^Error: /, "")}`;

/** Para lo que se carga: el error a la vista y cómo volver a pedirlo. `n` va en las dependencias del efecto que carga. */
export function useRetry() {
  const [error, setError] = useState<string | null>(null);
  const [n, again] = useReducer((x: number) => x + 1, 0);
  return { error, setError, n, retry: () => (setError(null), again()) };
}
