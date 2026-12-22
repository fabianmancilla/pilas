/**
 * «En marcha»: lo que corre de fondo en cada tarea (subagentes y comandos), dicho igual sin importar el
 * motor. Puro: sin React ni Tauri, se prueba con `node scripts/ui/en-marcha-test.ts`.
 *
 * La lista la lleva Rust (`BackgroundItem`, runs.rs) y llega de TODAS las tareas, no solo de la abierta.
 */
import { describeTool, plain } from "../ui/work/describe";

export type BackgroundItem = {
  id: string;
  kind: string | null;
  /** Su tipo («Explore», «Comando en segundo plano»). */
  type: string | null;
  description: string | null;
  model: string | null;
  status: string;
  startedAt: number | null;
  /** Su última señal; no cuenta que pase el tiempo. */
  lastAt: number | null;
  now: { tool: string; args: Record<string, unknown>; running: boolean; at: number } | null;
  /** Comandos: sus últimas líneas. */
  tail: string | null;
  sessionFile: string | null;
  canSteer: boolean | null;
};

/** `quiet`: lleva rato sin señales. `ended`: ya no corre (se queda en su renglón mientras lo miras). */
export type RunningState = "quiet" | "run" | "queued" | "ended";

/** A partir de aquí un subagente se marca. Los sanos han callado hasta 10 min: se avisa, no se detiene. */
export const QUIET_MS = 3 * 60_000;

export const isCommand = (it: BackgroundItem) => it.kind === "command";

/** Cuánto lleva sin señales (0 si no se sabe). */
export const silentFor = (it: BackgroundItem, now: number) => (it.lastAt ? Math.max(0, now - it.lastAt) : 0);

/**
 * `asking`: la tarea espera tu respuesta (un permiso): el subagente calla por ti, no porque se trabara. Un
 * comando nunca se marca: un servidor puede pasar horas sin escribir y estar bien.
 */
export function runningState(it: BackgroundItem, now: number, asking = false): RunningState {
  if (it.status === "queued") return "queued";
  if (it.status !== "running") return "ended";
  return !isCommand(it) && !asking && silentFor(it, now) >= QUIET_MS ? "quiet" : "run";
}

const RANK: Record<RunningState, number> = { quiet: 0, run: 1, queued: 2, ended: 3 };

/** Primero el callado, luego los que trabajan y al final los que esperan lugar; en cada grupo, por llegada. */
export function sortRunning(items: BackgroundItem[], now: number, asking = false): BackgroundItem[] {
  return items
    .map((it, i) => ({ it, i, r: RANK[runningState(it, now, asking)] }))
    .sort((a, b) => a.r - b.r || (a.it.startedAt ?? 0) - (b.it.startedAt ?? 0) || a.i - b.i)
    .map((x) => x.it);
}

/**
 * El orden que se pinta. Con el cursor encima (`hold`) ninguna fila cambia de lugar ni desaparece: lo que
 * terminó se queda en su renglón como «ya no corre» y lo nuevo entra al final. Así «Detener» no se te mueve
 * justo cuando lo ibas a pulsar.
 */
export function steadyOrder(shown: BackgroundItem[], items: BackgroundItem[], now: number, hold: boolean, asking = false): BackgroundItem[] {
  if (!hold || !shown.length) return sortRunning(items, now, asking);
  const live = new Map(items.map((it) => [it.id, it]));
  const kept = shown.map((it) => live.get(it.id) ?? { ...it, status: "ended" });
  const known = new Set(shown.map((it) => it.id));
  return [...kept, ...items.filter((it) => !known.has(it.id))];
}

export type RunningCount = { alive: number; quiet: number; run: number; queued: number };

export function countRunning(items: BackgroundItem[], now: number, asking = false): RunningCount {
  const n: RunningCount = { alive: 0, quiet: 0, run: 0, queued: 0 };
  for (const it of items) {
    const st = runningState(it, now, asking);
    if (st === "ended") continue;
    n.alive++;
    n[st]++;
  }
  return n;
}

/** «1 sin novedad · 2 trabajando · 4 en cola». */
export function countText(n: RunningCount): string {
  return [n.quiet && `${n.quiet} sin novedad`, n.run && `${n.run} trabajando`, n.queued && `${n.queued} en cola`].filter(Boolean).join(" · ");
}

/** Minutos enteros: «3 min», «1 h 5 min»; menos de uno, «<1 min». */
export function minutes(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "<1 min";
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

/** Cómo se llama: lo que se le pidió. */
export const runningName = (it: BackgroundItem) => it.description?.trim() || it.type || (isCommand(it) ? "Comando" : "Subagente");

/** Qué hace ahora, en una línea. */
export function runningNow(it: BackgroundItem): string {
  if (it.status === "queued") return "Espera lugar para empezar";
  if (isCommand(it)) return it.tail?.trim().split("\n").pop()?.trim() || "Todavía no escribe nada";
  if (!it.now) return "Pensando";
  const d = describeTool({ name: it.now.tool, args: it.now.args, output: "", status: it.now.running ? "running" : "done" });
  // Sin herramienta abierta, el modelo piensa o escribe: lo último que hizo ayuda más que «pensando».
  return plain(it.now.running ? d.act : `Lo último: ${d.title}`);
}

/** «6 min sin novedad», «Trabajando · 4 min», «En cola»; un comando dice hace cuánto escribió. */
export function runningWhen(it: BackgroundItem, now: number, asking = false): string {
  const st = runningState(it, now, asking);
  if (st === "ended") return "Ya no corre";
  if (st === "queued") return "En cola";
  if (st === "quiet") return `${minutes(silentFor(it, now))} sin novedad`;
  const age = it.startedAt ? ` · ${minutes(now - it.startedAt)}` : "";
  return `${isCommand(it) ? "Corriendo" : "Trabajando"}${age}`;
}
