/**
 * Pilas · el prompt que heredan los subagentes, sin herramientas ajenas.
 *
 * Un subagente de pi-subagents con `prompt_mode: append` (general-purpose, por ejemplo) recibe el prompt
 * del agente principal tal cual, con las líneas de herramientas que él no tiene: `claude_code`,
 * `memory_*`, `skill_manage`, `task_plan`, `SubagentWorkflow`… Gastan tokens en cada llamada y lo
 * invitan a llamar herramientas que no existen para él.
 *
 * El guardián (que corre en la sesión principal y dentro de cada subagente, en el mismo proceso) anota
 * con `rememberMainPrompt` las líneas por herramienta del agente principal y, dentro del subagente,
 * `withoutForeignTools` quita las de las herramientas que ese subagente no tiene. Solo quita renglones
 * idénticos a los que Pi escribió (`- nombre: descripción` y `- regla`): si el formato cambia, no quita
 * nada. Una regla que también es de una herramienta propia se queda.
 */

export type ToolText = { snippets: Record<string, string>; guidelines: Record<string, string[]> };
type PromptOptions = { toolSnippets?: Record<string, string>; toolGuidelines?: Record<string, string[]> };

const KEY = Symbol.for("pilas.mainPromptTools");

/** Sesión principal: sus líneas por herramienta (se actualizan en cada turno). */
export function rememberMainPrompt(o: PromptOptions): void {
  const guidelines: Record<string, string[]> = {};
  for (const [name, lines] of Object.entries(o.toolGuidelines ?? {})) guidelines[name] = [...lines];
  const text: ToolText = { snippets: { ...(o.toolSnippets ?? {}) }, guidelines };
  (globalThis as any)[KEY] = text;
}

export function mainPromptTools(): ToolText | undefined {
  return (globalThis as any)[KEY];
}

/** Quita un renglón completo (precedido por un salto y seguido de otro o del final), una vez. */
function dropLine(text: string, line: string): string {
  const needle = `\n${line}`;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    if (end === text.length || text[end] === "\n") return text.slice(0, at) + text.slice(end);
  }
  return text;
}

/**
 * El prompt de un subagente sin las líneas de las herramientas del principal que él no tiene.
 * `own`: sus herramientas (`systemPromptOptions.selectedTools`); `ownGuidelines`: sus reglas.
 */
export function withoutForeignTools(prompt: string, own: Iterable<string>, main: ToolText | undefined, ownGuidelines: Record<string, string[]> = {}): string {
  if (!main || !prompt) return prompt;
  const mine = new Set(own);
  const keep = new Set<string>();
  for (const name of mine) for (const l of [...(main.guidelines[name] ?? []), ...(ownGuidelines[name] ?? [])]) keep.add(l.trim());
  let out = prompt;
  for (const [name, snippet] of Object.entries(main.snippets)) {
    if (!mine.has(name) && snippet?.trim()) out = dropLine(out, `- ${name}: ${snippet.trim()}`);
  }
  for (const [name, lines] of Object.entries(main.guidelines)) {
    if (mine.has(name)) continue;
    for (const l of lines) if (l.trim() && !keep.has(l.trim())) out = dropLine(out, `- ${l.trim()}`);
  }
  return out;
}
