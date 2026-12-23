/**
 * Pilas · la fricción de una conversación (docs/UX-MEMORIA.md §21 y §24): lo que salió mal o corregiste,
 * igual con cualquier motor. Queda como entradas `pilas-friction` en la sesión (no entran al contexto):
 *   error_herramienta · correccion_usuario (le escribiste a media tarea para corregir) · turno_abortado
 *
 * La usan la extensión de Pi (engine/extensions/retro.ts), los trabajadores de Claude Code y Codex, la
 * retrospectiva (retro-core.ts) y el cuidado de la memoria (memory-tend.ts).
 */
export type Entry = { type: string; id?: string; timestamp?: string; customType?: string; data?: any; message?: any };
export type Friction = { kind: string; detail: string; at: number };

export function clip(s: unknown, n: number): string {
  const t = typeof s === "string" ? s : s == null ? "" : JSON.stringify(s);
  const one = t.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

export function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((b) => b?.type === "text").map((b) => b.text).join(" ");
}

/** Lo que dejan los trabajadores en una herramienta que se cortó al detener la tarea. */
export const INTERRUPTED = "(interrumpido)";
/** ¿La cortaste tú, al detener o corregir? No es un error de la herramienta: eso ya queda como corrección o
 *  como turno detenido. Claude Code la devuelve con su propia frase (un permiso que rechazas dice otra cosa). */
export const cutByYou = (text: string) => text === INTERRUPTED || /^The user doesn't want to proceed with this tool use/.test(text);

const made = (kind: string, detail: string, at: number): Friction => ({ kind, detail: clip(detail, 400), at });
export const toolError = (tool: string, args: unknown, text: string, at = Date.now()) => made("error_herramienta", `${tool} ${clip(args, 150)} → ${clip(text, 250)}`, at);
export const correction = (text: string, at = Date.now()) => made("correccion_usuario", text, at);
export const stopped = (at = Date.now()) => made("turno_abortado", "el usuario detuvo el turno", at);

/**
 * La fricción de una sesión guardada. Las conversaciones con Claude Code y Codex de antes de que la
 * anotaran no traen sus errores: ahí se sacan de las herramientas que fallaron.
 */
export function frictionsOf(entries: Entry[]): Friction[] {
  const own = entries.filter((e) => e.type === "custom" && e.customType === "pilas-friction" && e.data).map((e) => e.data as Friction);
  if (own.some((f) => f.kind === "error_herramienta")) return own;
  const args = new Map<string, unknown>();
  const failed: Friction[] = [];
  for (const e of entries) {
    const m = e.type === "message" ? e.message : undefined;
    if (m?.role === "assistant" && Array.isArray(m.content)) for (const b of m.content) if (b?.type === "toolCall" && b.id) args.set(b.id, b.arguments);
    if (m?.role !== "toolResult" || !m.isError) continue;
    const text = textOf(m.content);
    if (cutByYou(text)) continue;
    failed.push(toolError(m.toolName ?? "tool", args.get(m.toolCallId), text, Number(m.timestamp) || Date.parse(e.timestamp ?? "") || 0));
  }
  return failed.length ? [...failed.filter((f) => f.at > 0), ...own].sort((a, b) => a.at - b.at) : own;
}
