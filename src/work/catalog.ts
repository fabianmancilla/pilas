/**
 * El catálogo de modelos de la ventana (una consulta por sesión de Pilas; Rust lo guarda en memoria).
 * Aparte de models.tsx para que la tienda (store.ts) lo recargue sin depender de los componentes.
 */
import { useEffect, useSyncExternalStore } from "react";
import { listModels, type ModelCatalog } from "./api";
import { setClaudeNames } from "./workers";

let catalog: ModelCatalog | null = null;
let loading: Promise<void> | null = null;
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
      listeners.forEach((l) => l());
    })
    .catch(() => {
      loading = null; // se reintenta en el siguiente uso
    });
  return loading;
}

export function useModels(): ModelCatalog | null {
  useEffect(() => {
    if (!catalog) void load();
  }, []);
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => catalog,
  );
}
