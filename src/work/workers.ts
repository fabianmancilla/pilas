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
/** Alias que entiende `claude --model` (cada uno apunta al más nuevo de su familia). */
export const CLAUDE_MODELS: [string, string][] = [
  ["opus", "Opus"],
  ["sonnet", "Sonnet"],
  ["haiku", "Haiku"],
  ["fable", "Fable"],
];
/** Nombre con versión de cada alias («Opus 5.5»): llega con el catálogo de modelos (worker.rs `claude_names`). */
let claudeNames: Record<string, string> = {};
export function setClaudeNames(names: Record<string, string> | undefined) {
  if (names) claudeNames = names;
}
/** «Opus 5.5» (o «Opus» con un Rust de antes, que no manda versiones). */
export const claudeModelName = (alias: string) => claudeNames[alias] ?? CLAUDE_MODELS.find(([k]) => k === alias)?.[1] ?? alias;

let list: AgentItem[] | null = null;
let loading: Promise<AgentItem[]> | null = null;
/** La Pilas abierta tiene un Rust de antes (sin agentes). */
let old = false;
const listeners = new Set<() => void>();

export function reloadAgents(): Promise<AgentItem[]> {
  loading = agentsList()
    .then((l) => {
      list = l;
      return l;
    })
    .catch((e) => {
      old = /command \S+ not found/i.test(String(e));
      list = [];
      return [] as AgentItem[];
    })
    .finally(() => listeners.forEach((l) => l()));
  return loading;
}

export function useAgentList(): AgentItem[] | null {
  useEffect(() => {
    if (!list && !loading) void reloadAgents();
  }, []);
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => list,
  );
}

export const agentsNeedRestart = () => old;

export const isAgent = (v: string | null | undefined) => !!v && v.startsWith(AGENT_PREFIX);
export const isClaude = (v: string | null | undefined) => !!v && v.startsWith(CLAUDE_PREFIX);
export const isCodex = (v: string | null | undefined) => !!v && v.startsWith(CODEX_PREFIX);
/** Un CLI externo (Claude Code o Codex) hace la tarea: no es un modelo de Pi. */
export const isCliWorker = (v: string | null | undefined) => isClaude(v) || isCodex(v);
/** Proveedores del catálogo que son CLIs externos (tienen su grupo en el selector, no son modelos de Pi). */
export const CLI_PROVIDERS = ["claude-code", "codex-cli"];


/** Nombre para mostrar: «Revisor de cambios (agente)», «Claude Code · Sonnet» o el modelo. */
export function workerLabel(value: string, agents: AgentItem[] | null = list, short = false): string {
  if (isClaude(value)) {
    const id = value.slice(CLAUDE_PREFIX.length);
    const name = claudeModelName(id);
    return short ? `Claude Code · ${name}` : `Claude Code · ${name}`;
  }
  if (isCodex(value)) return `Codex · ${value.slice(CODEX_PREFIX.length)}`;
  if (isAgent(value)) {
    const name = value.slice(AGENT_PREFIX.length);
    const a = agents?.find((x) => x.name === name);
    return short ? (a?.label ?? name) : `${a?.label ?? name} (agente)`;
  }
  return short ? (value.split("/").pop() ?? value) : value;
}
