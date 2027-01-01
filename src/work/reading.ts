/**
 * En qué orden se leen los cambios de un intento y cuáles ya viste (views/Results.tsx). Primero el código, por carpeta y de más a
 * menos renglones; luego las pruebas; al final lo que casi nadie lee: candados, compilados y generados.
 *
 * Lo visto se guarda en esta computadora con la hora del último cambio: si el agente vuelve a tocar el archivo, deja de estar visto.
 */
import { useSyncExternalStore } from "react";
import type { FileChange } from "./api";

const AUTO = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|go\.sum|Package\.resolved)$|(^|\/)(dist|build|target|\.next|__snapshots__|generated)\/|\.(min\.(js|css)|map|snap)$/i;
const TEST = /(^|\/)(tests?|pruebas?|__tests__|specs?|e2e)\/|[._-](test|spec|prueba)\.[a-z]+$/i;

export type Tier = "code" | "test" | "auto";
export const tierOf = (path: string): Tier => (AUTO.test(path) ? "auto" : TEST.test(path) ? "test" : "code");
const RANK: Record<Tier, number> = { code: 0, test: 1, auto: 2 };

/** `rel`: la ruta dentro de la carpeta de la tarea, con «/». */
export function inReadingOrder<T extends Pick<FileChange, "added" | "removed">>(files: T[], rel: (f: T) => string): T[] {
  const size = (f: T) => f.added + f.removed;
  const all = files.map((f) => {
    const path = rel(f), tier = tierOf(path);
    return { f, path, tier, dir: `${tier}:${path.slice(0, path.lastIndexOf("/") + 1)}` };
  });
  const weight = new Map<string, number>();
  for (const x of all) weight.set(x.dir, (weight.get(x.dir) ?? 0) + size(x.f));
  return all
    .sort((a, b) => RANK[a.tier] - RANK[b.tier] || weight.get(b.dir)! - weight.get(a.dir)! || a.dir.localeCompare(b.dir) || size(b.f) - size(a.f) || a.path.localeCompare(b.path))
    .map((x) => x.f);
}

const key = (runId: string) => `pilas.leido.${runId}`;
const cache = new Map<string, Record<string, number>>();
const subs = new Set<() => void>();
function read(runId: string): Record<string, number> {
  let v = cache.get(runId);
  if (!v) {
    try {
      v = JSON.parse(localStorage.getItem(key(runId)) ?? "{}") as Record<string, number>;
    } catch {
      v = {};
    }
    cache.set(runId, v);
  }
  return v;
}
export function markRead(runId: string, f: Pick<FileChange, "key" | "lastAt">, on: boolean) {
  const { [f.key]: _, ...rest } = read(runId);
  const next = on ? { ...rest, [f.key]: f.lastAt } : rest;
  cache.set(runId, next);
  try {
    if (Object.keys(next).length) localStorage.setItem(key(runId), JSON.stringify(next));
    else localStorage.removeItem(key(runId));
  } catch {
    /* sin almacenamiento: vale mientras Pilas siga abierta */
  }
  subs.forEach((s) => s());
}
/** ¿Ya viste este archivo como está ahora? */
export function useRead(runId: string) {
  const v = useSyncExternalStore(
    (s) => (subs.add(s), () => void subs.delete(s)),
    () => read(runId),
  );
  return (f: Pick<FileChange, "key" | "lastAt">) => (v[f.key] ?? 0) >= f.lastAt;
}
