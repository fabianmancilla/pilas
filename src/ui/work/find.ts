/**
 * Buscar dentro de una conversación: en los mensajes, no en lo que está pintado, así encuentra también lo de
 * los turnos plegados y lo que la ventana todavía no monta. Mira lo que escribiste, lo que Pilas contestó y
 * qué hizo cada paso (su comando, su archivo, lo que buscó); la salida de los pasos no: son miles de líneas
 * que taparían lo demás. Puro: `node scripts/ui/buscar-test.ts`.
 */
import type { Item } from "../../pi/store";
import { leaf } from "./describe";
import type { TurnSpan } from "./turns";

export type Hit = {
  /** El mensaje o paso donde está y cuál de sus apariciones es (0 = la primera). */
  itemId: string;
  nth: number;
  /** Su turno (`null`: antes de tu primer mensaje). */
  turnId: string | null;
  who: "me" | "pilas" | "step";
  /** El pedazo donde aparece, en tres: antes, lo encontrado y después. */
  before: string;
  match: string;
  after: string;
};

/** Más que esto no se recorre a mano: se dice «500+» y se afina la búsqueda. */
export const MAX_HITS = 500;

/** Sin acentos ni mayúsculas y **del mismo largo**: una posición aquí sirve en el texto original. */
export function fold(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(s)) return s.toLowerCase();
  let out = "";
  for (const c of s) {
    const f = c.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
    out += f.length === c.length ? f : c;
  }
  return out;
}

/** De los datos de un paso, los que dicen qué hizo. */
const SAYS = ["description", "task", "command", "path", "file_path", "pattern", "query", "url", "prompt"];

export function textOf(it: Item): string {
  if (it.kind === "user" || it.kind === "assistant") return it.text;
  if (it.kind !== "tool") return "";
  return SAYS.map((k) => {
    const v = it.args?.[k];
    if (typeof v !== "string") return "";
    // De un archivo, lo que el paso enseña: con la ruta entera, el nombre del proyecto saldría en todos.
    return k === "path" || k === "file_path" ? leaf(v) : v;
  })
    .filter(Boolean)
    .join(" · ");
}

// Un mensaje que cambia es un objeto nuevo (store.ts): guardar por objeto nunca devuelve algo viejo.
const folded = new WeakMap<Item, { text: string; low: string }>();
function lowOf(it: Item) {
  let f = folded.get(it);
  if (!f) {
    const text = textOf(it);
    folded.set(it, (f = { text, low: fold(text) }));
  }
  return f;
}

const squash = (s: string) => s.replace(/\s+/g, " ");

export function findIn(items: Item[], turns: TurnSpan[], query: string): Hit[] {
  const q = fold(query.trim());
  const out: Hit[] = [];
  if (!q) return out;
  let t = -1;
  for (let i = 0; i < items.length; i++) {
    while (t + 1 < turns.length && turns[t + 1].from <= i) t++;
    const it = items[i];
    const { text, low } = lowOf(it);
    let at = low.indexOf(q);
    for (let nth = 0; at >= 0; nth++) {
      const end = at + q.length;
      out.push({
        itemId: it.id,
        nth,
        turnId: t >= 0 ? turns[t].id : null,
        who: it.kind === "user" ? "me" : it.kind === "assistant" ? "pilas" : "step",
        before: `${at > 34 ? "…" : ""}${squash(text.slice(Math.max(0, at - 34), at)).trimStart()}`,
        match: squash(text.slice(at, end)),
        after: `${squash(text.slice(end, end + 90)).trimEnd()}${end + 90 < text.length ? "…" : ""}`,
      });
      if (out.length >= MAX_HITS) return out;
      at = low.indexOf(q, end);
    }
  }
  return out;
}

/** El que toca al buscar: el primero desde el turno que estás leyendo (si no hay después, el primero de todos). */
export function firstFrom(hits: Hit[], turns: TurnSpan[], reading: string | null): number {
  const from = turns.findIndex((t) => t.id === reading);
  if (from < 0) return 0;
  const order = new Map(turns.map((t, i) => [t.id, i]));
  const i = hits.findIndex((h) => h.turnId !== null && (order.get(h.turnId) ?? -1) >= from);
  return Math.max(0, i);
}
