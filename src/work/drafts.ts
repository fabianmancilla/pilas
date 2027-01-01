import { useCallback, useSyncExternalStore } from "react";

/** Lo que escribes en cada tarea y todavía no mandas: sobrevive al cambiar de pantalla (y a un rescate, rescue.ts). */
export const drafts = new Map<string, string>();
const boxes = new Set<() => void>();

function write(taskId: string, text: string) {
  drafts.set(taskId, text);
  boxes.forEach((again) => again());
}

/** Lo que ya nadie va a leer regresa a su caja, antes de lo que lleves escrito. */
export const giveBack = (taskId: string, texts: string[]) => write(taskId, [...texts, drafts.get(taskId)?.trim()].filter(Boolean).join("\n\n"));

/** Lo que llevas escrito en una caja, y cómo cambiarlo. */
export function useDraft(taskId: string): [string, (v: string) => void] {
  const text = useSyncExternalStore(
    useCallback((again) => (boxes.add(again), () => void boxes.delete(again)), []),
    () => drafts.get(taskId) ?? "",
  );
  return [text, (v) => write(taskId, v)];
}
