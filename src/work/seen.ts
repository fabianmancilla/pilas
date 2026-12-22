/**
 * Cuándo viste cada conversación por última vez: con eso el menú e Inicio saben qué «entregó» y no has
 * visto, y la conversación dónde empieza «Desde que te fuiste». Se guarda en esta ventana (localStorage).
 */
import { useSyncExternalStore } from "react";

const key = (taskId: string) => `pilas.vista.${taskId}`;
/** Desde cuándo se lleva la cuenta: lo que terminó antes no aparece todo de golpe como sin ver. */
const SINCE = "pilas.vista.desde";

function read(k: string): number {
  try {
    return Number(localStorage.getItem(k) || 0);
  } catch {
    return 0;
  }
}
function write(k: string, v: number) {
  try {
    localStorage.setItem(k, String(v));
  } catch {
    /* sin almacenamiento: vale para esta sesión */
  }
}

let since = read(SINCE);
if (!since) {
  since = Date.now();
  write(SINCE, since);
}

let version = 0;
const subs = new Set<() => void>();

/** La hora guardada al dejar la conversación (0 = nunca). */
export const lastSeen = (taskId: string) => read(key(taskId));

/** Igual, contando como vista toda la de antes de que se llevara la cuenta. */
export const seenAt = (taskId: string) => Math.max(since, lastSeen(taskId));

export function markSeen(taskId: string, at = Date.now()) {
  write(key(taskId), at);
  version++;
  subs.forEach((f) => f());
}

/** Cambia cada vez que dejas una conversación (para volver a calcular lo que no has visto). */
export function useSeenVersion(): number {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => {
        subs.delete(f);
      };
    },
    () => version,
  );
}
