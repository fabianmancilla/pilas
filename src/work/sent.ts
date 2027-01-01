/**
 * Tu mensaje aparece en cuanto lo mandas, sin esperar a que el motor lo repita. Cuando llega el suyo es el mismo renglón
 * (misma clave): nada vuelve a entrar ni brinca.
 */
import { useMemo, useState, useSyncExternalStore } from "react";
import type { Item } from "../pi/store";
import { returnsTo, watchBoxes } from "./drafts";

type Mine = Extract<Item, { kind: "user" }>;
const isMine = (x: Item): x is Mine => x.kind === "user" && !x.text.startsWith("/pilas-");

/** Lo primero que dijiste en una conversación que apenas se crea: se ve desde que abre, aunque el motor siga arrancando. */
const first = new Map<string, Sent>();
export const sayFirst = (taskId: string, text: string) => void (text.trim() && first.set(taskId, make(taskId, text.trim(), 0)));

/** `after`: cuántos tuyos había antes. `back`: si algo regresa a la caja después de mandarlo, ya no va en camino. */
type Sent = { item: Mine; after: number; back: number };
let seq = 0;
const make = (taskId: string, text: string, after: number): Sent => ({ item: { kind: "user", id: `mio-${++seq}`, text, at: Date.now() }, after, back: returnsTo(taskId) });

export function useSent(taskId: string, items: Item[]) {
  const [st, set] = useState(() => {
    const sent = first.get(taskId) ?? null;
    first.delete(taskId);
    return { sent, same: {} as Record<string, string> };
  });
  const back = useSyncExternalStore(watchBoxes, () => returnsTo(taskId));
  const mine = items.filter(isMine);
  const echo = st.sent && mine[st.sent.after];
  if (st.sent && st.sent.back !== back) set({ ...st, sent: null });
  else if (st.sent && echo) set({ sent: null, same: { ...st.same, [echo.id]: st.sent.item.id } });
  const [copies] = useState(() => new WeakMap<Item, Item>());
  const shown = useMemo(() => {
    const same = st.sent && echo ? { ...st.same, [echo.id]: st.sent.item.id } : st.same;
    const list = items.some((x) => same[x.id])
      ? items.map((x) => {
          const id = same[x.id];
          if (!id) return x;
          const had = copies.get(x) ?? { ...x, id };
          copies.set(x, had);
          return had;
        })
      : items;
    return st.sent && !echo ? [...list, st.sent.item] : list;
  }, [items, st, echo, copies]);
  return {
    items: shown,
    /** Va en camino: el motor todavía no lo repite. */
    waiting: st.sent && !echo ? st.sent.item.text : null,
    say: (text: string) => {
      // Un comando («/algo») no siempre vuelve como mensaje.
      if (text && !text.startsWith("/")) set((s) => ({ ...s, sent: make(taskId, text, mine.length) }));
    },
    unsay: () => set((s) => (s.sent ? { ...s, sent: null } : s)),
  };
}
