/** Catálogo de modelos (una consulta por sesión de Pilas; Rust lo guarda en memoria). */
import { useEffect, useSyncExternalStore } from "react";
import { filterModels } from "../pi/bridge";
import { listModels, type ModelCatalog, type ModelInfo } from "./api";
import { checkClaudeUpdate } from "./claude-update";
import { AGENT_PREFIX, CLAUDE_PREFIX, CLI_PROVIDERS, CODEX_PREFIX, isAgent, isClaude, isCliWorker, isCodex, setClaudeNames, useAgentList, workerLabel } from "./workers";

let catalog: ModelCatalog | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** Vuelve a leer el catálogo (p. ej. tras cambiar el modelo predeterminado). `refresh`: pregunta otra
 * vez a Pi (proveedor recién conectado); si no, Rust lo da de memoria con los ajustes al día. */
export function reloadModels(refresh = false) {
  loading = null;
  return load(refresh);
}

/** El catálogo tal como está ahora (fuera de React). */
export const currentModels = () => catalog;

function load(refresh = false) {
  loading ??= listModels(refresh)
    .then((c) => {
      setClaudeNames(c.claudeNames);
      catalog = c;
      listeners.forEach((l) => l());
      // Una vez por sesión: ¿hay Claude Code nuevo? y, si cambió el CLI, a qué modelo apunta cada alias.
      void checkClaudeUpdate();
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
  // Un agente o Claude Code no es un modelo: tienen su propio grupo en el selector.
  if (current && !isAgent(current) && !isCliWorker(current) && !list.some((m) => `${m.provider}/${m.id}` === current)) {
    const [provider, ...rest] = current.split("/");
    list.unshift({ provider, id: rest.join("/"), context: "", reasoning: false, images: false });
  }
  return list;
}

/** Selector de quién lo hace: un modelo, o un agente de Equipo (`agente/<nombre>`; los de un proyecto
 *  solo en ese proyecto). "" = el predeterminado (del proyecto o de Pi). */
export function ModelSelect({
  value,
  onChange,
  fallback,
  disabled,
  clearable,
  title = "Quién lo hace",
  projectId,
}: {
  value: string;
  onChange: (v: string) => void;
  /** Lo que significa "predeterminado" aquí (p. ej. el modelo del proyecto). */
  fallback?: string | null;
  disabled?: boolean;
  /** Ofrece volver a "predeterminado" aunque ya haya un modelo elegido (proyecto, Ajustes). */
  clearable?: boolean;
  title?: string;
  /** Para ofrecer los agentes que solo valen en este proyecto. */
  projectId?: string | null;
}) {
  const c = useModels();
  const agents = useAgentList();
  const list = visibleModels(c, value || null);
  const def = fallback || c?.defaultModel;
  // Los de este proyecto ganan a los de todos con el mismo nombre (como find_agent en Rust); los
  // desactivados (`enabled: false`) no se ofrecen.
  const byName = new Map<string, NonNullable<typeof agents>[number]>();
  for (const a of agents ?? []) {
    if (a.disabled || (a.projectId && a.projectId !== projectId)) continue;
    const prev = byName.get(a.name);
    if (!prev || (a.projectId && !prev.projectId)) byName.set(a.name, a);
  }
  const mine = [...byName.values()];
  const models = list.filter((m) => !CLI_PROVIDERS.includes(m.provider));
  const claude = list.filter((m) => m.provider === "claude-code");
  const codex = list.filter((m) => m.provider === "codex-cli");
  // El elegido aunque ya no exista (o sea de otro proyecto): se ve qué tiene la tarea. Mientras la
  // lista carga no se sabe: se muestra sin «ya no existe».
  const missing = isAgent(value) && !mine.some((a) => AGENT_PREFIX + a.name === value);
  return (
    <select className="model-select" value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} title={title}>
      {(!value || clearable) && <option value="">{def ? `predeterminado (${workerLabel(def, agents)})` : c ? "predeterminado" : "cargando modelos…"}</option>}
      {models.length > 0 && (
        <optgroup label="Modelos">
          {models.map((m) => (
            <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
              {m.provider} / {m.id}
            </option>
          ))}
        </optgroup>
      )}
      {/* Claude Code hace la tarea entera con su CLI (engine/workers/claude-rpc.ts). */}
      {(claude.length > 0 || isClaude(value)) && (
        <optgroup label="Claude Code">
          {claude.map((m) => (
            <option key={m.id} value={CLAUDE_PREFIX + m.id}>
              {workerLabel(CLAUDE_PREFIX + m.id)}
            </option>
          ))}
          {isClaude(value) && !claude.some((m) => CLAUDE_PREFIX + m.id === value) && <option value={value}>{workerLabel(value)}</option>}
        </optgroup>
      )}
      {/* Codex CLI hace la tarea entera (engine/workers/codex-rpc.ts), dentro de su sandbox. */}
      {(codex.length > 0 || isCodex(value)) && (
        <optgroup label="Codex (en su sandbox)">
          {codex.map((m) => (
            <option key={m.id} value={CODEX_PREFIX + m.id} title="Tus permisos de Pilas, y además el sandbox de Codex: solo escribe en la carpeta del proyecto y sin internet (salvo en «auto»).">
              {workerLabel(CODEX_PREFIX + m.id)}
            </option>
          ))}
          {isCodex(value) && !codex.some((m) => CODEX_PREFIX + m.id === value) && <option value={value}>{workerLabel(value)}</option>}
        </optgroup>
      )}
      {(mine.length > 0 || missing) && (
        <optgroup label="Agentes">
          {mine.map((a) => (
            <option key={a.name} value={AGENT_PREFIX + a.name}>
              {a.label}
              {a.model ? ` · ${a.model.split("/").pop()}` : ""}
            </option>
          ))}
          {missing && <option value={value}>{workerLabel(value, agents)}{agents === null ? "" : " · ya no existe"}</option>}
        </optgroup>
      )}
    </select>
  );
}
