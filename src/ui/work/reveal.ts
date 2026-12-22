/**
 * Llevar a algo que está dentro de un turno plegado (o que todavía no se monta): la conversación abierta
 * despliega ese turno y avisa cuando ya está a la vista. Sin esto, un salto a la tarjeta de un subagente de
 * hace varios turnos no hacía nada.
 */
type Reveal = (itemId: string) => boolean;
const subs = new Set<Reveal>();

export function onReveal(f: Reveal): () => void {
  subs.add(f);
  return () => {
    subs.delete(f);
  };
}

/** `itemId`: el del mensaje o la herramienta. Contesta `false` si no está en la conversación abierta. */
export function revealItem(itemId: string): Promise<boolean> {
  const found = [...subs].some((f) => f(itemId));
  return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(found))));
}
