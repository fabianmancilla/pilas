/** Catálogo de modelos (una consulta por sesión de Pilas; Rust lo guarda en memoria). */
import { useEffect, useSyncExternalStore } from "react";
import { Select, type SelectOption } from "../ui";
import { filterModels } from "../pi/bridge";
import { listModels, type ModelCatalog, type ModelInfo, type ThinkingInfo } from "./api";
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

// ─────────────── Razonamiento (docs/UX-RAZONAMIENTO.md) ───────────────

const SHORT: Record<string, string> = { off: "no", minimal: "mínimo", low: "bajo", medium: "medio", high: "alto", xhigh: "muy alto", max: "máximo", ultra: "ultra" };
const HINT: Record<string, string> = { off: "responde directo", minimal: "lo justo", low: "más rápido", xhigh: "más lento", max: "lo más profundo y lo más lento", ultra: "reparte el trabajo en subagentes" };

/** «bajo», «alto», «máximo»…; en un modelo de «no»/«sí», «sí». */
export function thinkingShort(level: string, t?: ThinkingInfo | null): string {
  if (t?.switch) return level === "off" ? "no" : "sí";
  return SHORT[level] ?? level;
}

/** Como se lee junto al modelo: «razonamiento alto», «sin razonamiento», «con razonamiento». */
export function thinkingLabel(level: string, t?: ThinkingInfo | null): string {
  if (level === "off") return "sin razonamiento";
  if (t?.switch) return "con razonamiento";
  return `razonamiento ${SHORT[level] ?? level}`;
}

/** Qué se puede elegir en `model` (un `proveedor/id`, `claude-code/…` o `codex-cli/…`); null en los
 *  agentes (su nivel está en el agente) y en los modelos sin nada que elegir. */
export function thinkingFor(c: ModelCatalog | null, model: string | null | undefined): ThinkingInfo | null {
  if (!c || !model || isAgent(model)) return null;
  const [provider, ...rest] = model.split("/");
  const t = c.models.find((m) => m.provider === provider && m.id === rest.join("/"))?.thinking;
  return t && t.levels.length > 1 ? t : null;
}

/** Razonamiento junto al modelo: solo los niveles que cambian algo en ese modelo (los de Pi que mandan
 *  lo mismo van juntos). `value` = el elegido para esto (`""` = el del modelo). Elegir el del modelo
 *  vuelve a `""`. En Claude Code y Codex, `""` = que decida el CLI (o el guardado en Equipo › Modelos). */
export function ThinkingSelect({
  model,
  value,
  onChange,
  quiet,
  compact,
  disabled,
  below,
  className,
}: {
  model: string | null | undefined;
  value: string;
  onChange: (v: string) => void;
  quiet?: boolean;
  /** Línea estrecha (la caja de la tarea): el botón dice ícono + «alto»; la lista, «razonamiento alto». */
  compact?: boolean;
  disabled?: boolean;
  below?: boolean;
  className?: string;
}) {
  const c = useModels();
  const t = thinkingFor(c, model);
  if (!t) return null;
  const who = model?.startsWith(CODEX_PREFIX) ? "Codex" : "Claude Code";
  const start = t.start;
  const short = (l: string) => (compact ? thinkingShort(l, t) : undefined);
  const options: SelectOption<string>[] = [];
  if (t.cli) options.push({ value: "", label: start ? thinkingLabel(start, t) : "razonamiento automático", short: compact ? (start ? thinkingShort(start, t) : "auto") : undefined, hint: start ? "predeterminado" : `lo decide ${who}` });
  for (const l of t.levels) {
    if (t.cli && l === start) continue;
    options.push({ value: l, label: thinkingLabel(l, t), short: short(l), hint: !t.cli && l === start ? "predeterminado" : HINT[l] });
  }
  const shown = value ? (t.alias[value] ?? value) : t.cli ? "" : (start ?? "");
  if (shown && !options.some((o) => o.value === shown)) options.push({ value: shown, label: thinkingLabel(shown, t), short: short(shown) });
  const title = t.cli
    ? `Cuánto piensa ${who} antes de actuar. Más razonamiento = más lento y más uso de tu plan.`
    : "Cuánto piensa el modelo antes de responder: más razonamiento suele acertar más en lo difícil, pero tarda más. El predeterminado de cada modelo se cambia en Equipo › Modelos.";
  return (
    <Select
      variant={quiet ? "quiet" : "button"}
      align="start"
      className={["thinking-select", className].filter(Boolean).join(" ")}
      ariaLabel="Razonamiento"
      value={shown}
      options={options}
      onChange={(v) => onChange(!t.cli && v === start ? "" : v)}
      disabled={disabled}
      title={title}
      below={below}
      icon={compact ? "think" : undefined}
    />
  );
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
  quiet,
  below,
}: {
  value: string;
  onChange: (v: string) => void;
  /** Lo que significa "predeterminado" aquí (p. ej. el modelo del proyecto). */
  fallback?: string | null;
  disabled?: boolean;
  /** Texto plano en una línea de estado (la caja de escribir); por defecto, la tecla del sistema. */
  quiet?: boolean;
  /** La lista crece hacia abajo (encabezados y formularios). */
  below?: boolean;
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
  const options: SelectOption<string>[] = [];
  if (!value || clearable) options.push({ value: "", label: def ? `predeterminado (${workerLabel(def, agents)})` : c ? "predeterminado" : "cargando modelos…" });
  for (const m of models) options.push({ value: `${m.provider}/${m.id}`, label: `${m.provider} / ${m.id}`, group: "Modelos" });
  // Claude Code hace la tarea entera con su CLI (engine/workers/claude-rpc.ts).
  if (claude.length > 0 || isClaude(value)) {
    for (const m of claude) options.push({ value: CLAUDE_PREFIX + m.id, label: workerLabel(CLAUDE_PREFIX + m.id), group: "Claude Code" });
    if (isClaude(value) && !claude.some((m) => CLAUDE_PREFIX + m.id === value)) options.push({ value, label: workerLabel(value), group: "Claude Code" });
  }
  // Codex CLI hace la tarea entera (engine/workers/codex-rpc.ts), dentro de su sandbox.
  if (codex.length > 0 || isCodex(value)) {
    for (const m of codex)
      options.push({ value: CODEX_PREFIX + m.id, label: workerLabel(CODEX_PREFIX + m.id), group: "Codex (en su sandbox)", hint: "Solo escribe en la carpeta del proyecto y sin internet (salvo en «auto»)" });
    if (isCodex(value) && !codex.some((m) => CODEX_PREFIX + m.id === value)) options.push({ value, label: workerLabel(value), group: "Codex (en su sandbox)" });
  }
  if (mine.length > 0 || missing) {
    for (const a of mine) options.push({ value: AGENT_PREFIX + a.name, label: `${a.label}${a.model ? ` · ${a.model.split("/").pop()}` : ""}`, group: "Agentes" });
    if (missing) options.push({ value, label: `${workerLabel(value, agents)}${agents === null ? "" : " · ya no existe"}`, group: "Agentes" });
  }
  return <Select variant={quiet ? "quiet" : "button"} align="start" className="model-select" ariaLabel="Quién lo hace" value={value} options={options} onChange={onChange} disabled={disabled} title={title} below={below} />;
}
