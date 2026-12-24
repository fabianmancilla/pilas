/**
 * Razonamiento de mensajes anteriores: el de los más viejos se queda en su primera frase. Van completos el del
 * mensaje en curso y los de al menos los `keep` anteriores. Medido en una conversación real con Qwen4, donde el
 * razonamiento era la parte más grande del contexto (35 %):
 *
 * - Quitarlo entero: deja de razonar (su plantilla pone un bloque vacío por respuesta y él imita ese historial).
 * - Recortar todo lo anterior: razona, pero 4 de 12 veces casi nada.
 * - Dejar completos los 2 últimos mensajes: razona igual que con todo (12 de 12) y ahorra una cuarta parte.
 *
 * Se recorta de a `group` mensajes: recortar cambia lo que el motor ya había leído y lo obliga a leer otra vez
 * desde ahí.
 */
export function trimOldThinking<T extends { role?: string; content?: unknown }>(messages: T[], keep = 2, group = 4): { messages: T[]; trimmed: number } {
  const turns = messages.flatMap((m, i) => (m.role === "user" ? [i] : []));
  const old = Math.floor(Math.max(0, turns.length - 1 - keep) / group) * group;
  const last = old ? turns[old] : -1;
  let trimmed = 0;
  const out = messages.map((m, i) => {
    if (i > last || m.role !== "assistant" || !Array.isArray(m.content)) return m;
    let touched = false;
    const content = (m.content as any[]).map((b) => {
      if (b?.type !== "thinking" || typeof b.thinking !== "string") return b;
      const thinking = firstSentence(b.thinking);
      if (thinking.length >= b.thinking.length) return b;
      touched = true;
      trimmed++;
      return { ...b, thinking };
    });
    return touched ? { ...m, content } : m;
  });
  return { messages: out, trimmed };
}

/** La primera frase (hasta 240 letras) o, si no termina antes, las primeras 200. */
export function firstSentence(text: string): string {
  const t = text.trim();
  return (/^.{20,240}?[.!?:](?=\s|$)/s.exec(t)?.[0] ?? t.slice(0, 200)).trim();
}
