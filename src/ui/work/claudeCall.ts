/**
 * Claude Code lanzado por otro modelo (herramienta `claude_code`, engine/extensions/claude-code.ts), leído
 * como lo que es para ti: un subagente. Mientras corre, la salida es su avance, un renglón por paso; al
 * terminar, su reporte con un pie de datos. Puro: `node scripts/ui/conversacion-test.ts`.
 */
import type { Item } from "../../pi/store";

type ToolItem = Extract<Item, { kind: "tool" }>;

export type ClaudeCall = {
  desc: string;
  model?: string;
  /** Lo que ha hecho, lo último al final (solo mientras corre: después no queda guardado). */
  lines: string[];
  result?: string;
  turns?: number;
};

const VERB: Record<string, string> = { Read: "Lee", Edit: "Cambia", MultiEdit: "Cambia", Write: "Escribe", Bash: "Corre", Grep: "Busca", Glob: "Busca", WebFetch: "Lee", WebSearch: "Busca en internet", Task: "Lanza un subagente:", TodoWrite: "Actualiza su plan" };

/** «→ Bash npm test» → «Corre npm test»; lo que dijo va tal cual; los avisos del motor no son pasos. */
export function claudeLine(line: string): string | null {
  const t = line.trim();
  if (t.startsWith("→ ")) {
    const [name, ...rest] = t.slice(2).split(" ");
    return [VERB[name] ?? name, ...rest].join(" ").trim();
  }
  if (t.startsWith("💬")) return t.slice(2).trim() || null;
  return null;
}

export function claudeCall(t: ToolItem): ClaudeCall {
  const task = String(t.args.task ?? "").trim();
  const desc = task.split("\n")[0].replace(/^#+\s*/, "");
  const running = t.status === "running";
  const turns = Number(t.details?.numTurns ?? /\[Claude Code · [^\]]*?(\d+) turnos/.exec(t.output)?.[1]) || undefined;
  return {
    desc: desc.length > 140 ? `${desc.slice(0, 139)}…` : desc,
    model: running ? /^▶ [^\n(]*\(([^)\n]+)\)/m.exec(t.output)?.[1] : undefined,
    lines: running ? t.output.split("\n").map(claudeLine).filter((l): l is string => !!l) : [],
    result: t.status === "done" && t.output ? t.output.replace(/\s*\[Claude Code · [^\]]*\]\s*$/, "").trim() : undefined,
    turns,
  };
}
