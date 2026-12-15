/**
 * Qué hace AHORA el agente principal de una tarea, para «Corriendo ahora» en Contexto (TaskContext.tsx).
 * Los subagentes y los comandos en segundo plano van aparte (Agents.tsx › agentInfos); aquí, lo que corre en
 * la conversación misma: las herramientas que siguen abiertas o, si no hay, si piensa o escribe.
 */
import type { Item } from "../../pi/store";
import { describeTool, plain } from "./describe";
import { isAgentCall, type ToolItem } from "./group";

export type MainNow = {
  text: string;
  /** Desde cuándo (ms) para el reloj; 0 = sin reloj (en cola, te necesita). */
  since: number;
  running: boolean;
};

const ACTIVE = new Set(["queued", "starting", "working", "waiting", "needs_you"]);

export function mainNow(items: Item[], state: string | null | undefined): MainNow[] {
  if (!state || !ACTIVE.has(state)) return [];
  if (state === "needs_you") return [{ text: "Te necesita: espera tu respuesta", since: 0, running: false }];
  if (state === "queued" || state === "waiting") return [{ text: "En cola, espera su turno", since: 0, running: false }];
  if (state === "starting") return [{ text: "Arrancando", since: 0, running: true }];
  const open = items.filter((it): it is ToolItem => it.kind === "tool" && it.status === "running" && !isAgentCall(it));
  // Una sola fila: el agente principal es uno aunque tenga varias herramientas abiertas.
  const top = open[open.length - 1];
  if (top) return [{ text: `${plain(describeTool(top).act)}${open.length > 1 ? ` · y ${open.length - 1} más` : ""}`, since: top.startedAt, running: true }];
  const last = items[items.length - 1];
  if (last?.kind === "assistant" && last.streaming) {
    return [{ text: last.text.trim() ? "Escribe la respuesta" : "Piensa", since: last.at, running: true }];
  }
  return [{ text: "Piensa el siguiente paso", since: 0, running: true }];
}
