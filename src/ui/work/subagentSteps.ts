/**
 * Pasos de un subagente, con su hora (docs/UX-CONVERSACION.md §12). Pi escribe la conversación de cada
 * subagente en su propio archivo al momento (pi-subagents la persiste y `pilas-bridge.ts` publica la
 * ruta); aquí se lee con `session_read` (sin arrancar nada) y se vuelve pasos como los de la tarea.
 *
 * Una sola lectura por archivo aunque lo muestren la tarjeta de la conversación y la lista de
 * Contexto: cada archivo tiene sus suscriptores y se vuelve a leer cada 2 s solo mientras el subagente
 * trabaja y alguien lo mira. Terminado, se lee una vez más (los últimos pasos) y queda en memoria.
 */
import { useEffect, useSyncExternalStore } from "react";
import { readSession } from "../../work/api";
import { itemsFromMessages, type Item } from "../../pi/store";

export type SubSteps = { items: Item[]; at: number; error?: string };

type Entry = { data: SubSteps | null; subs: Set<() => void>; live: boolean; timer?: ReturnType<typeof setTimeout>; reading: boolean; lastSize: number };

const POLL_MS = 2000;
const entries = new Map<string, Entry>();

function entry(file: string): Entry {
  let e = entries.get(file);
  if (!e) {
    e = { data: null, subs: new Set(), live: false, reading: false, lastSize: -1 };
    entries.set(file, e);
  }
  return e;
}

async function read(file: string) {
  const e = entry(file);
  if (e.reading) return;
  e.reading = true;
  try {
    const s = await readSession(file);
    // Las herramientas sin resultado siguen corriendo solo si el subagente sigue vivo.
    const items = itemsFromMessages(s.messages.filter((m) => m?.role !== "user" && m?.role !== "system"), { open: e.live });
    const size = s.messages.length;
    if (size !== e.lastSize || !e.data || e.data.error) {
      e.lastSize = size;
      e.data = { items, at: Date.now() };
      e.subs.forEach((l) => l());
    }
  } catch (err) {
    e.data = { items: e.data?.items ?? [], at: Date.now(), error: String(err) };
    e.subs.forEach((l) => l());
  } finally {
    e.reading = false;
  }
}

function schedule(file: string) {
  const e = entry(file);
  if (e.timer || !e.live || !e.subs.size) return;
  e.timer = setTimeout(async () => {
    e.timer = undefined;
    await read(file);
    schedule(file);
  }, POLL_MS);
}

const noSub = () => () => undefined;
const noSnap = () => null;

/**
 * Pasos del subagente cuya conversación está en `file` (null mientras no se sabe dónde). `live`:
 * sigue trabajando (se relee cada 2 s); al pasar a terminado se lee una última vez.
 */
export function useSubagentSteps(file: string | null | undefined, live: boolean): SubSteps | null {
  useEffect(() => {
    if (!file) return;
    const e = entry(file);
    const wasLive = e.live;
    e.live = live;
    const sub = () => undefined;
    e.subs.add(sub);
    if (!e.data || (wasLive && !live)) void read(file);
    schedule(file);
    return () => {
      e.subs.delete(sub);
      if (!e.subs.size && e.timer) {
        clearTimeout(e.timer);
        e.timer = undefined;
      }
    };
  }, [file, live]);
  const e = file ? entry(file) : null;
  return useSyncExternalStore(
    e
      ? (l: () => void) => {
          e.subs.add(l);
          return () => void e.subs.delete(l);
        }
      : noSub,
    e ? () => e.data : noSnap,
  );
}
