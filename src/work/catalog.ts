/**
 * El catálogo de modelos de la ventana (una consulta por sesión de Pilas; Rust lo guarda en memoria).
 * Aparte de models.tsx para que la tienda (store.ts) lo recargue sin depender de los componentes.
 */
import { useEffect, useSyncExternalStore } from "react";
import { listModels, type ModelCatalog } from "./api";
import { setClaudeNames } from "./workers";

let catalog: ModelCatalog | null = null;
let loading: Promise<void> | null = null;
let failed: string | null = null;
let tries = 0;
const listeners = new Set<() => void>();

/** Vuelve a leer el catálogo (p. ej. tras cambiar el modelo predeterminado, o al llegar `modelsChanged`).
 *  `refresh`: pregunta otra vez a Pi (proveedor recién conectado); si no, Rust lo da de memoria con los
 *  ajustes y los modelos de Claude al día. */
export function reloadModels(refresh = false) {
  loading = null;
  return load(refresh);
}

function load(refresh = false) {
  loading ??= listModels(refresh)
    .then((c) => {
      setClaudeNames(c.claudeNames);
      catalog = c;
      failed = null;
      listeners.forEach((l) => l());
    })
    .catch((e) => {
      loading = null; // se reintenta en el siguiente uso, y solo mientras no haya ninguno
      failed = String(e);
      if (!catalog && ++tries < 6) setTimeout(() => !catalog && void load(), 2000 * tries);
      listeners.forEach((l) => l());
    });
  return loading;
}

const onCatalog = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
export function useModels(): ModelCatalog | null {
  useEffect(() => {
    if (!catalog) void load();
  }, []);
  return useSyncExternalStore(onCatalog, () => catalog);
}
/** Por qué no hay catálogo todavía. */
export const useModelsError = () => useSyncExternalStore(onCatalog, () => failed);
