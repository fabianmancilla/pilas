/** Catálogo de modelos (una consulta por sesión de Pilas; Rust lo guarda en memoria). */
import { useEffect, useSyncExternalStore } from "react";
import { filterModels } from "../pi/bridge";
import { listModels, type ModelCatalog, type ModelInfo } from "./api";

let catalog: ModelCatalog | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** Vuelve a leer el catálogo (p. ej. tras cambiar el modelo predeterminado). `refresh`: pregunta otra
 * vez a Pi (proveedor recién conectado); si no, Rust lo da de memoria con los ajustes al día. */
export function reloadModels(refresh = false) {
  loading = null;
  return load(refresh);
}

function load(refresh = false) {
  loading ??= listModels(refresh)
    .then((c) => {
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

/** Modelos permitidos (`enabledModels`) + el actual aunque quede fuera del filtro. */
export function visibleModels(c: ModelCatalog | null, current?: string | null): ModelInfo[] {
  if (!c) return [];
  const list = filterModels(c.models, c.enabledPatterns);
  if (current && !list.some((m) => `${m.provider}/${m.id}` === current)) {
    const [provider, ...rest] = current.split("/");
    list.unshift({ provider, id: rest.join("/"), context: "", reasoning: false, images: false });
  }
  return list;
}

/** Selector de modelo: "" = el predeterminado (del proyecto o de Pi). */
export function ModelSelect({
  value,
  onChange,
  fallback,
  disabled,
  clearable,
  title = "Modelo",
}: {
  value: string;
  onChange: (v: string) => void;
  /** Lo que significa "predeterminado" aquí (p. ej. el modelo del proyecto). */
  fallback?: string | null;
  disabled?: boolean;
  /** Ofrece volver a "predeterminado" aunque ya haya un modelo elegido (proyecto, Ajustes). */
  clearable?: boolean;
  title?: string;
}) {
  const c = useModels();
  const list = visibleModels(c, value || null);
  const def = fallback || c?.defaultModel;
  return (
    <select className="model-select" value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} title={title}>
      {(!value || clearable) && <option value="">{def ? `predeterminado (${def})` : c ? "predeterminado" : "cargando modelos…"}</option>}
      {list.map((m) => (
        <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
          {m.provider} / {m.id}
        </option>
      ))}
    </select>
  );
}
