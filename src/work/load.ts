/**
 * La carga de una conversación: cuánto se vuelve a leer en cada mensaje y cuánto cabe. Sale de la última
 * respuesta (lo que leyó más lo que escribió), igual con GLM que con Claude Code. Codex solo dice el total de
 * todo el hilo, que no es lo mismo: ahí no se enseña nada antes que un número falso.
 * Puro: `node scripts/ui/carga-test.ts`.
 */
import type { Item } from "../pi/store";

export type Load = { tokens: number; /** Cuánto cabe; `null` = el motor no lo dijo (se usa el del catálogo). */ window: number | null };

/** Desde aquí conviene seguir en otra: cerca del tope el motor resume lo anterior por su cuenta. Un modelo local
 *  resume antes, al 75 % (`reserva` en local.rs): necesita ese lugar para contestar. */
export const fullAt = (model: string | null | undefined) => (model?.startsWith("local/") ? 0.65 : 0.8);

export function loadOf(m: any): Load | null {
  if (m?.role !== "assistant" || m.provider === "codex-cli") return null;
  const u = m.usage ?? {};
  const tokens = [u.input, u.cacheRead, u.cacheWrite, u.output].reduce((a: number, v) => a + (Number(v) || 0), 0);
  return tokens > 0 ? { tokens, window: Number(u.contextWindow) || null } : null;
}

/** La de una conversación guardada: la última respuesta que la dijo, con el tope más reciente que se sepa. */
export function loadFrom(messages: any[]): Load | null {
  let out: Load | null = null;
  for (const m of messages ?? []) out = nextLoad(out, loadOf(m));
  return out;
}

/** Un turno puede no decir el tope (Claude lo dice al terminar): vale el de antes. */
export const nextLoad = (prev: Load | null, now: Load | null): Load | null => (now ? { tokens: now.tokens, window: now.window ?? prev?.window ?? null } : prev);

/** «1M», «272K» del catálogo de modelos → tokens. */
export function windowFrom(label: string | undefined): number | null {
  const m = /^([\d.]+)\s*([KM])$/i.exec(label?.trim() ?? "");
  return m ? Math.round(Number(m[1]) * (m[2].toUpperCase() === "M" ? 1_000_000 : 1000)) : null;
}

/** «829 mil», «1 millón», «1.2 millones». */
export function tokensText(n: number): string {
  if (n < 1000) return String(n);
  if (n < 999_500) return `${Math.round(n / 1000)} mil`;
  const m = Math.round(n / 100_000) / 10;
  return m === 1 ? "1 millón" : `${m} millones`;
}

// ─────────────── Seguir en una nueva ───────────────

/** Lo que se le pide a esta conversación. Es un mensaje tuyo, a la vista, y también la señal de que lo que
 *  contesta es el resumen: así el botón para seguir sale igual después de cerrar y abrir Pilas. */
export const HANDOFF_ASK =
  "Vamos a seguir en una conversación nueva. Escribe el resumen para retomar esto sin leer esta: qué busco y lo que ya decidí (con mis palabras), " +
  "qué quedó hecho y comprobado, qué falta con el siguiente paso exacto, y los archivos, ramas y comandos que importan, con sus rutas. No hagas nada más.";

/** El resumen, si lo último que pediste fue eso y ya lo terminó de escribir. */
export function handoffOf(items: Item[]): string | null {
  let i = items.length - 1;
  while (i >= 0 && items[i].kind !== "user") i--;
  if (i < 0 || (items[i] as { text: string }).text.trim() !== HANDOFF_ASK) return null;
  const said = items.slice(i + 1).filter((x): x is Extract<Item, { kind: "assistant" }> => x.kind === "assistant");
  if (!said.length || said.some((x) => x.streaming || x.error)) return null;
  return said.map((x) => x.text.trim()).filter(Boolean).join("\n\n") || null;
}

export const handoffMessage = (summary: string) =>
  `Esta tarea viene de otra conversación que ya iba muy cargada. Este es su resumen:\n\n${summary}\n\n` +
  "Compruébalo contra los archivos antes de darlo por hecho. Dime en dos líneas qué sigue y espera mi indicación.";
