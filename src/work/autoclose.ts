/**
 * Cerrar solas las conversaciones quietas (Ajustes › Trabajo y avisos): las que ya viste, no te piden nada y
 * llevan días sin moverse. Cerrar es lo mismo que el botón: siguen en Cerradas y se retoman escribiéndoles. Lo hace
 * la ventana, y solo con Pilas al frente, para que lo veas y lo puedas deshacer.
 * `quietOnes` es puro: se prueba con `node scripts/ui/autoclose-test.ts`.
 */
import type { Conv } from "./menu";

export const AUTOCLOSE_KEY = "conversations.autoclose_days";
/** 0: nunca. */
export const AUTOCLOSE_DAYS = [0, 3, 7, 14, 30];
export const AUTOCLOSE_DEFAULT = 7;
const DAY = 86_400_000;

export const readDays = (v: string | null): number => (v !== null && AUTOCLOSE_DAYS.includes(Number(v)) ? Number(v) : AUTOCLOSE_DEFAULT);

/** Las que toca cerrar. `seenAt`: abrirla cuenta como moverla. `open`: las que tienes a la vista. */
export function quietOnes(convs: Conv[], days: number, now: number, seenAt: (id: string) => number, open: ReadonlySet<string>): Conv[] {
  if (!days) return [];
  return convs.filter((c) => c.st === "idle" && !c.extra && c.task.status === "review" && !!c.run && (c.run.state === "review" || c.run.state === "stopped") && !open.has(c.task.id) && now - Math.max(c.at, seenAt(c.task.id)) > days * DAY);
}

/** El aviso, con «Deshacer». */
export function closedText(titles: string[], days: number): string {
  const since = days === 1 ? "un día" : `${days} días`;
  return titles.length === 1 ? `Cerré «${titles[0]}»: ${since} sin moverse.` : `Cerré ${titles.length} conversaciones con más de ${since} sin moverse. Siguen en Cerradas.`;
}
