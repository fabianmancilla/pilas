/**
 * Instancia única de memoria compartida entre extensiones (memory.ts, retro.ts).
 * Se guarda en globalThis para no depender de que el cargador de extensiones comparta módulos.
 */
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Embedder } from "./embedder.ts";
import { MemoryStore } from "./memory-store.ts";

export type MemoryRuntime = { dir: string; embedder: Embedder; store: MemoryStore };

const KEY = Symbol.for("pilas.memory.runtime");

export function memoryRuntime(): MemoryRuntime {
  const g = globalThis as Record<symbol, MemoryRuntime | undefined>;
  if (!g[KEY]) {
    const dir = join(getAgentDir(), "memory");
    const embedder = new Embedder();
    g[KEY] = { dir, embedder, store: new MemoryStore(join(dir, "memory.db"), embedder) };
  }
  return g[KEY]!;
}

/** Evento del bus de Pi para avisar que la memoria cambió (memory.ts vuelve a publicar a la UI). */
export const MEMORY_CHANGED = "pilas:memory-changed";
