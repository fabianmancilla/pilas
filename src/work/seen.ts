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

/** La hora guardada al dejar la conversación (0 = nunca). Se guarda en negativo si la marcaste como no vista. */
export const lastSeen = (taskId: string) => Math.abs(read(key(taskId)));
export const leftUnseen = (taskId: string) => read(key(taskId)) < 0;

/** Igual, contando como vista toda la de antes de que se llevara la cuenta. */
export const seenAt = (taskId: string) => (leftUnseen(taskId) ? lastSeen(taskId) : Math.max(since, lastSeen(taskId)));

function note(taskId: string, at: number) {
  write(key(taskId), at);
  version++;
  subs.forEach((f) => f());
}
export const markSeen = (taskId: string) => note(taskId, Date.now());
/** «Marcar como no vista»: lo que entregó a las `at` vuelve a ser nuevo, aunque la tengas abierta. */
export const markUnseen = (taskId: string, at: number) => note(taskId, 1 - at);
/** La abriste: vuelve a contar. Al dejarla queda como vista, salvo que hayas dicho que no. */
export const opened = (taskId: string) => void (leftUnseen(taskId) && write(key(taskId), lastSeen(taskId)));
export const leftIt = (taskId: string) => void (leftUnseen(taskId) || markSeen(taskId));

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
