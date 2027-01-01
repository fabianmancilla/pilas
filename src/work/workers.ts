/**
 * Quién hace una tarea (src-tauri/src/worker.rs): el selector de «modelo» elige en un solo valor un
 * modelo (`proveedor/id`), un agente (`agente/<nombre>`), Claude Code (`claude-code/<modelo>`) o Codex CLI
 * (`codex-cli/<modelo>`; `codex-cli/predeterminado` = el modelo que Codex elija).
 * Aquí: la lista de agentes compartida (Equipo y los selectores) y cómo se llama cada valor.
 */
import { useEffect, useSyncExternalStore } from "react";
import { agentsList, type AgentItem } from "./api";

export const AGENT_PREFIX = "agente/";
export const CLAUDE_PREFIX = "claude-code/";
/** Codex CLI hace la tarea entera (engine/workers/codex-rpc.ts). No es `openai-codex/…` (ChatGPT dentro de Pi). */
export const CODEX_PREFIX = "codex-cli/";
/** Nombre con versión de cada modelo de Claude Code («Opus 5.6»): llega con el catálogo (src-tauri/src/claude_models.rs). */
let claudeNames: Record<string, string> = {};
export function setClaudeNames(names: Record<string, string> | undefined) {
  if (names) claudeNames = names;
}
/** «Opus 5.6». Uno que ya no está en el catálogo (una tarea de antes) se lee de su propio nombre:
 *  `claude-opus-5-5` → «Opus 5.5», `opus` → «Opus». */
export function claudeModelName(id: string): string {
  if (claudeNames[id]) return claudeNames[id];
  const m = /^(?:claude-)?([a-z]+)((?:-\d{1,2})*)(?:-\d{8})?$/.exec(id);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)}${m[2] ? ` ${m[2].slice(1).replace(/-/g, ".")}` : ""}` : id;
}

let list: AgentItem[] | null = null;
let loading: Promise<AgentItem[]> | null = null;
/** La Pilas abierta tiene un Rust de antes (sin agentes). */
let old = false;
/** Por qué no se pudieron leer: la lista se queda como estaba, no vacía. */
let failed: string | null = null;
const listeners = new Set<() => void>();

export function reloadAgents(): Promise<AgentItem[]> {
  loading = agentsList()
    .then((l) => {
      list = l;
      failed = null;
      return l;
    })
    .catch((e) => {
      old = /command \S+ not found/i.test(String(e));
      if (old) list = [];
      else failed = String(e);
      loading = null; // se reintenta en el siguiente uso
      return list ?? [];
    })
    .finally(() => listeners.forEach((l) => l()));
  return loading;
}

const onList = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
export function useAgentList(): AgentItem[] | null {
  useEffect(() => {
    if (!list && !loading) void reloadAgents();
  }, []);
  return useSyncExternalStore(onList, () => list);
}
export const useAgentsError = () => useSyncExternalStore(onList, () => failed);

export const agentsNeedRestart = () => old;

export const isAgent = (v: string | null | undefined) => !!v && v.startsWith(AGENT_PREFIX);
export const isClaude = (v: string | null | undefined) => !!v && v.startsWith(CLAUDE_PREFIX);
export const isCodex = (v: string | null | undefined) => !!v && v.startsWith(CODEX_PREFIX);
/** Un CLI externo (Claude Code o Codex) hace la tarea: no es un modelo de Pi. */
export const isCliWorker = (v: string | null | undefined) => isClaude(v) || isCodex(v);
/** Proveedores del catálogo que son CLIs externos (tienen su grupo en el selector, no son modelos de Pi). */
export const CLI_PROVIDERS = ["claude-code", "codex-cli"];


/** «glm-5.3-flash» → «GLM 5.3 Flash», «gpt-5.3-codex» → «GPT-5.3 Codex». Los demás (los locales) se quedan con su nombre de archivo. */
const spoken = (id: string) => {
  const m = /^(glm|gpt)-([\d.]+)((?:-[a-z]+)*)$/i.exec(id);
  return m ? `${m[1].toUpperCase()}${/gpt/i.test(m[1]) ? "-" : " "}${m[2]}${m[3].replace(/-([a-z])/gi, (_, c: string) => ` ${c.toUpperCase()}`)}` : id;
};

/** Un modelo del catálogo (`proveedor/id`) como se lee: «Opus 5.6», «GLM 5.4». El proveedor lo dice su grupo en la lista. */
export function modelName(value: string): string {
  const id = value.slice(value.lastIndexOf("/") + 1);
  return isClaude(value) || id in claudeNames || id.startsWith("claude-") ? claudeModelName(id) : spoken(id);
}

/** Nombre para mostrar: «Revisor de cambios (agente)», «Claude Code · Sonnet» o el modelo. */
export function workerLabel(value: string, agents: AgentItem[] | null = list, short = false): string {
  if (isClaude(value)) {
    const id = value.slice(CLAUDE_PREFIX.length);
    const name = claudeModelName(id);
    return `Claude Code · ${name}`;
  }
  if (isCodex(value)) return `Codex · ${spoken(value.slice(CODEX_PREFIX.length))}`;
  if (isAgent(value)) {
    const name = value.slice(AGENT_PREFIX.length);
    const a = agents?.find((x) => x.name === name);
    return short ? (a?.label ?? name) : `${a?.label ?? name} (agente)`;
  }
  return modelName(value);
}
