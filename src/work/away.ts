/**
 * «Mientras no estabas» (F2.9). Rust sabe cuándo te fuiste (la ventana perdió el foco o se ocultó en
 * la bandeja) y cuándo volviste (presence.rs). Si fue un buen rato manda `returned {since}`, y aquí se
 * pide el resumen (`away_summary`): lo que terminó, lo que espera respuesta y lo que costó. Inicio lo
 * muestra en una franja; en otra vista, un aviso lleva a Inicio.
 *
 * No se decide con la página: en WebView2 `document.hasFocus()` y `visibilityState` no cambian al
 * ocultar la ventana en la bandeja.
 */
import { useSyncExternalStore } from "react";
import { awaySummary, fmtUsd, type AwaySummary } from "./api";
import { currentRoute, navigate } from "../nav";
import { notify } from "../ui/toast";

export type Away = AwaySummary & { since: number; until: number };

let away: Away | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

export function useAway(): Away | null {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => away,
  );
}

export function dismissAway() {
  away = null;
  emit();
}

/** «3 entregaron · 1 falló · 2 nuevas te esperan · $0.12». «Nuevas»: junto a «Tu turno 5», «2 te esperan» no cuadraba. */
export function awayText(a: AwaySummary): string {
  const parts: string[] = [];
  if (a.done) parts.push(a.done === 1 ? "1 entregó" : `${a.done} entregaron`);
  if (a.failed) parts.push(a.failed === 1 ? "1 falló" : `${a.failed} fallaron`);
  if (a.waiting) parts.push(a.waiting === 1 ? "1 nueva te espera" : `${a.waiting} nuevas te esperan`);
  if (a.routines) parts.push(a.routines === 1 ? "1 rutina corrió" : `${a.routines} rutinas corrieron`);
  if (a.cost > 0) parts.push(fmtUsd(a.cost));
  return parts.join(" · ");
}

/** «45 min», «2 h 10 min», «3 días» (al menos «1 min»). */
export function fmtSpan(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${Math.max(1, min)} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} días`;
}

/** Volviste (evento `returned` de Rust): si pasó algo, el resumen. */
export async function markBack(since: number): Promise<Away | null> {
  const s = await awaySummary(since).catch(() => null);
  if (!s || s.done + s.failed + s.waiting + (s.routines ?? 0) === 0) return null;
  away = { ...s, since, until: Date.now() };
  emit();
  if (currentRoute().kind !== "home") {
    notify(`Mientras no estabas: ${awayText(away)}`, { action: { label: "Ver en Inicio", run: () => navigate({ kind: "home" }) } });
  }
  return away;
}
