/**
 * Presencia (fase 3): lo que una ejecución hace y cuánto lleva sin novedad.
 *
 * «En silencio» = su proceso no manda nada hace un rato (pool.rs manda `runPulse` con la antigüedad y
 * `store.touch` guarda cuándo habló por última vez). Mientras el vigilante de Rust no la falle (5 min;
 * 15 con modelo local) la ventana lo dice y te deja actuar: a los 90 s aparece el aviso, a los 4 min
 * «¿se colgó?» con Reintentar y Detener. Un motor que deja de emitir no se ve como «sigue trabajando».
 */
import { type RunState } from "./api";
import { useWork } from "./store";
import { useTick } from "../components/ui";

export const SILENCE_SOFT_MS = 90_000;
export const SILENCE_HARD_MS = 240_000;
/** Cuando el vigilante de Rust da la ejecución por colgada (5 min; 15 con modelo local). */
export const STALL_FAIL_MS = 300_000;
export const STALL_FAIL_LOCAL_MS = 900_000;

/** Estados en los que la ejecución debería estar mandando algo. */
export const TALKING: ReadonlySet<RunState> = new Set(["working", "starting"]);

/** 1:05 · 12:40 · 1:02:07 */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

export type Silence = { ms: number; hard: boolean; local: boolean };

/** Cuánto lleva sin novedad la ejecución, si ya es para decirlo. `null` si habla o no aplica. */
export function silenceOf(run: { id: string; state: RunState; model: string | null } | null | undefined, touch: Record<string, number>, now = Date.now()): Silence | null {
  if (!run || !TALKING.has(run.state)) return null;
  const at = touch[run.id];
  if (!at) return null;
  const ms = now - at;
  if (ms < SILENCE_SOFT_MS) return null;
  const local = !!run.model && run.model.startsWith("local/");
  return { ms, hard: ms >= (local ? SILENCE_HARD_MS * 3 : SILENCE_HARD_MS), local };
}

/** React: el silencio de una ejecución, con reloj (tic cada 5 s solo cuando calla). */
export function useRunSilence(run: { id: string; state: RunState; model: string | null } | null): Silence | null {
  const touch = useWork((s) => s.touch[run?.id ?? ""]);
  const silent = !!run && TALKING.has(run.state) && !!touch && Date.now() - touch >= SILENCE_SOFT_MS;
  useTick(5000, silent);
  return silenceOf(run, touch ? { [run!.id]: touch } : {}, Date.now());
}

export function silenceText(ms: number): string {
  return `${clock(ms)} sin novedad`;
}
