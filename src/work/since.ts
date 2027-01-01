/**
 * Desde cuándo trabaja en lo que le pediste. `startedAt` es la primera vez que arrancó esa conversación (db.rs › run_apply)
 * y no cambia al seguirla: contestarle dos días después decía «50 h» en el banco, en Inicio y en «En marcha». Sobrevive a
 * que la ventana se recargue (rescue.ts), no a cerrar Pilas: ahí ya nada trabaja.
 */
import { ACTIVE_STATES } from "../pi/runViews";
import type { Run } from "./api";

const KEY = "pilas:desde";
const saved = (): Array<[string, number]> => {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? "[]");
  } catch {
    return [];
  }
};
const again = new Map(saved());

/** Volvió a trabajar después de haber terminado: el reloj empieza ahora. */
export function noteSince(prev: Run | undefined, run: Run) {
  if (!prev || ACTIVE_STATES.has(prev.state) || !ACTIVE_STATES.has(run.state)) return;
  again.set(run.id, Date.now());
  try {
    sessionStorage.setItem(KEY, JSON.stringify([...again]));
  } catch {
    // Sin lugar para guardarlo: solo se pierde al recargar.
  }
}

export const workingSince = (run: Run) => Math.max(again.get(run.id) ?? 0, run.startedAt ?? run.createdAt);
