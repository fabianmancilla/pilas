import { useSyncExternalStore } from "react";
import { RETRY_MESSAGE, runPrompt } from "./api";

/** Lo que escribes y todavía no mandas: en cada tarea (su id) y en cada formulario. Sobrevive a irte, a un Esc de más y a un
 *  rescate (rescue.ts). */
export const drafts = new Map<string, string>();
const boxes = new Set<() => void>();

/** Cajas con un mensaje que ni empezó a leer: ahí «Reintentar» es mandarlo otra vez. */
const unsent = new Set<string>();
export const toResend = (taskId: string) => (unsent.has(taskId) ? (drafts.get(taskId)?.trim() ?? "") : "");

function write(taskId: string, text: string) {
  drafts.set(taskId, text);
  if (!text.trim()) unsent.delete(taskId);
  boxes.forEach((again) => again());
}

/** Cuántas veces ha regresado algo a cada caja: lo que se veía en camino ya no va a llegar (sent.ts). */
const returned = new Map<string, number>();
export const returnsTo = (taskId: string) => returned.get(taskId) ?? 0;

/** Lo que ya nadie va a leer regresa a su caja, antes de lo que lleves escrito. */
export function giveBack(taskId: string, texts: string[], resend: boolean) {
  returned.set(taskId, returnsTo(taskId) + 1);
  if (resend) unsent.add(taskId);
  write(taskId, [...texts, drafts.get(taskId)?.trim()].filter(Boolean).join("\n\n"));
}

/** «Reintentar» desde Inicio. */
export async function retryRun(runId: string, taskId: string | null) {
  const text = taskId ? toResend(taskId) : "";
  if (!taskId || !text) return runPrompt(runId, RETRY_MESSAGE);
  write(taskId, "");
  try {
    return await runPrompt(runId, text);
  } catch (e) {
    giveBack(taskId, [text], true);
    throw e;
  }
}

export const watchBoxes = (again: () => void) => (boxes.add(again), () => void boxes.delete(again));

/** Lo que llevas escrito en una caja, y cómo cambiarlo. `start`: lo que dice si no la has tocado. */
export function useDraft(box: string, start = ""): [string, (v: string) => void] {
  const text = useSyncExternalStore(
    watchBoxes,
    () => drafts.get(box) ?? start,
  );
  return [text, (v) => write(box, v)];
}
