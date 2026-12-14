/**
 * Orden de la lista de tareas del proyecto (decisión de Fabian, 14 dic): siguen los grupos por estado y,
 * dentro de cada uno, la última modificada arriba. «Modificada» = lo último que le pasó: que la editaras o
 * la movieras (`updatedAt`) o que el agente trabajara en ella (su ejecución empezó o terminó).
 * El tablero sigue con el orden manual (`position`).
 */
import type { Run, Task } from "./api";

export function lastTouched(t: Task, run: Run | null): number {
  return Math.max(t.updatedAt ?? 0, t.createdAt ?? 0, run?.createdAt ?? 0, run?.startedAt ?? 0, run?.endedAt ?? 0);
}

/** Copia ordenada: la última modificada primero; empate → la más nueva. */
export function byLastTouched(tasks: Task[], runFor: (t: Task) => Run | null): Task[] {
  return tasks
    .map((t) => ({ t, at: lastTouched(t, runFor(t)) }))
    .sort((a, b) => b.at - a.at || (b.t.createdAt ?? 0) - (a.t.createdAt ?? 0))
    .map((x) => x.t);
}
