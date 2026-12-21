/**
 * Lo que una ventana aparte de la vista previa (views/PreviewWindow.tsx) manda a tu mensaje: «Pedir que lo
 * arregle» y «Señalar». Llega a la ventana principal como el evento `vista-ask` (preview.rs ›
 * preview_to_main); App lo encola y abre esa tarea, y la tarea lo suma a lo que estés escribiendo.
 */
const pending = new Map<string, string[]>();
const EVENT = "pilas:vista-ask";

export function queueAsk(taskId: string, text: string) {
  pending.set(taskId, [...(pending.get(taskId) ?? []), text]);
  window.dispatchEvent(new CustomEvent(EVENT, { detail: taskId }));
}

/** Lo que espera para esa tarea (y lo saca de la fila). */
export function takeAsks(taskId: string): string[] {
  const xs = pending.get(taskId) ?? [];
  pending.delete(taskId);
  return xs;
}

/** Avisa cuando llega algo para esa tarea. */
export function onAsk(taskId: string, run: () => void): () => void {
  const on = (e: Event) => (e as CustomEvent<string>).detail === taskId && run();
  window.addEventListener(EVENT, on);
  return () => window.removeEventListener(EVENT, on);
}

/** Suma un pedido a lo que ya escribiste (en otro renglón). */
export const appendTo = (draft: string, text: string) => (draft.trim() ? `${draft.trimEnd()}\n${text}` : text);
