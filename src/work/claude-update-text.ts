/** Qué dice el aviso de Claude Code en Equipo › Modelos (sin React, para probarlo con node). */
import type { ClaudeUpdateInfo, ClaudeUpdateResult } from "./api";

/** Dónde va «Actualizar Claude Code»: nada, ofrecerla, en curso, terminó o falló. */
export type ClaudeUpdateRun = { state: "idle" } | { state: "running" } | { state: "done"; result: ClaudeUpdateResult } | { state: "error"; error: string };

export type ClaudeUpdateNotice = { tone: "info" | "ok" | "error"; text: string; detail?: string; button?: string; busy?: boolean } | null;

export function claudeUpdateNotice(info: ClaudeUpdateInfo | null | undefined, run: ClaudeUpdateRun): ClaudeUpdateNotice {
  if (run.state === "running") return { tone: "info", text: "Actualizando Claude Code… puede tardar un par de minutos.", button: "Actualizando…", busy: true };
  if (run.state === "error") return { tone: "error", text: run.error.split("\n")[0], detail: run.error.split("\n").slice(1).join("\n") || undefined, button: "Reintentar" };
  if (run.state === "done") {
    const { before, after, output } = run.result;
    if (after && before !== after) return { tone: "ok", text: `Claude Code se actualizó a la ${after} (tenías la ${before ?? "anterior"}). Los modelos ya muestran su versión nueva.` };
    return { tone: "ok", text: `Claude Code sigue en la ${after ?? before ?? "misma versión"}: no había nada que instalar.`, detail: output || undefined };
  }
  if (!info?.installed || !info.available || !info.latest || !info.version) return null;
  return {
    tone: "info",
    text: `Hay una versión nueva de Claude Code (${info.latest}; tienes ${info.version}). Trae los modelos más nuevos.`,
    button: "Actualizar Claude Code",
  };
}
