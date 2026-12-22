/**
 * Los turnos de una conversación: de cada mensaje tuyo hasta el siguiente. Sale de los mensajes, sin
 * agruparlos en partes, así una conversación de cientos de turnos se lista completa sin montarla. Puro:
 * `node scripts/ui/turnos-test.ts`.
 */
import type { Item } from "../../pi/store";

export type TurnSpan = {
  /** El de tu mensaje. */
  id: string;
  n: number;
  /** Sus mensajes: `items.slice(from, to)`. */
  from: number;
  to: number;
  text: string;
  /** Cuándo lo pediste y lo último que se sabe de él (ms; 0 = sin hora, registro viejo). */
  at: number;
  end: number;
  /** Algo sigue corriendo o escribiéndose. */
  open: boolean;
};

/** Cuántos turnos del final se ven completos; los de antes, en un renglón. */
export const OPEN_TURNS = 2;

function times(it: Item): { end: number; open: boolean } {
  if (it.kind !== "tool") return { end: it.at, open: it.kind === "assistant" && it.streaming };
  if (it.status === "running") return { end: it.startedAt, open: true };
  return { end: it.startedAt + (it.durationMs ?? 0) + (it.waitedMs ?? 0), open: false };
}

export function turnsOf(items: Item[]): TurnSpan[] {
  const out: TurnSpan[] = [];
  let cur: TurnSpan | null = null;
  items.forEach((it, i) => {
    if (it.kind === "user") {
      cur = { id: it.id, n: out.length + 1, from: i, to: i + 1, text: it.text, at: it.at, end: it.at, open: false };
      out.push(cur);
      return;
    }
    if (!cur) return;
    const t = times(it);
    cur.to = i + 1;
    if (t.end > cur.end) cur.end = t.end;
    if (t.open) cur.open = true;
  });
  return out;
}

/** Alto de su barra en la pila (px): crece con lo que duró, sin que uno larguísimo se coma a los demás. */
export function barHeight(ms: number): number {
  return Math.round(3 + 20 * Math.sqrt(Math.min(1, Math.max(0, ms) / 3_000_000)));
}
