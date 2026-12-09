/**
 * «Mientras no estabas» (F2.9). Si la ventana estuvo sin foco u oculta `AWAY_MIN_MS` o más, al volver
 * le pide a Rust lo que terminó en ese lapso (en revisión o con falla), lo que espera respuesta y lo
 * que costó. Inicio lo muestra en una franja; si vuelves en otra vista, un aviso lleva a Inicio.
 *
 * El momento en que te fuiste se guarda en localStorage (cada instancia de prueba tiene su propia
 * carpeta de WebView2), así también cuenta lo que pasó antes de cerrar Pilas.
 */
import { useSyncExternalStore } from "react";
import { awaySummary, fmtUsd, type AwaySummary } from "./api";
import { currentRoute, navigate } from "../nav";
import { toast } from "../components/ui";

const KEY = "pilas:leftAt";
/** Menos que esto es cambiar de ventana un momento, no irse. */
export const AWAY_MIN_MS = 5 * 60_000;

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

/** «3 listas para revisar · 1 falló · 2 te esperan · $0.12» */
export function awayText(a: AwaySummary): string {
  const parts: string[] = [];
  if (a.done) parts.push(a.done === 1 ? "1 lista para revisar" : `${a.done} listas para revisar`);
  if (a.failed) parts.push(a.failed === 1 ? "1 falló" : `${a.failed} fallaron`);
  if (a.waiting) parts.push(a.waiting === 1 ? "1 te espera" : `${a.waiting} te esperan`);
  if (a.cost > 0) parts.push(fmtUsd(a.cost));
  return parts.join(" · ");
}

/** «45 min», «2 h 10 min», «3 días» */
export function fmtSpan(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
  return `${Math.round(h / 24)} días`;
}

function leftAt(): number | null {
  const v = Number(localStorage.getItem(KEY));
  return v > 0 ? v : null;
}

function markLeft() {
  if (!leftAt()) localStorage.setItem(KEY, String(Date.now()));
}

/** Volviste: si fue un buen rato y pasó algo, el resumen. `test` acepta un `since` arbitrario (pruebas de UI). */
export async function markBack(since = leftAt()): Promise<Away | null> {
  localStorage.removeItem(KEY);
  if (!since || Date.now() - since < AWAY_MIN_MS) return null;
  const s = await awaySummary(since).catch(() => null);
  if (!s || s.done + s.failed + s.waiting === 0) return null;
  away = { ...s, since, until: Date.now() };
  emit();
  if (currentRoute().kind !== "home") {
    toast(`Mientras no estabas: ${awayText(away)}`, "info", { label: "Ver en Inicio", run: () => navigate({ kind: "home" }) });
  }
  return away;
}

/** Una vez al arrancar (App). */
export function watchAway() {
  const w = window as unknown as { __pilasAway?: boolean };
  if (w.__pilasAway) return; // recarga en caliente de Vite
  w.__pilasAway = true;
  window.addEventListener("blur", markLeft);
  window.addEventListener("focus", () => void markBack());
  window.addEventListener("pagehide", markLeft);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) markLeft();
    else if (document.hasFocus()) void markBack();
  });
  if (document.hasFocus()) void markBack();
}
