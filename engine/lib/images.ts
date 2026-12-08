/**
 * Capturas de pantalla en el contexto: solo las últimas `keep` llegan al modelo; las anteriores se
 * cambian por un texto corto. Efímero (hook `context`): la sesión guardada conserva todo.
 * Sin esto, cada captura (~1–2K tokens) se vuelve a enviar en cada llamada siguiente.
 */
export function stripOldImages<T extends { role?: string; content?: unknown }>(messages: T[], keep = 2): { messages: T[]; stripped: number } {
  let seen = 0;
  let stripped = 0;
  const out = messages.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    if (!Array.isArray(m.content) || !m.content.some((b: any) => b?.type === "image")) continue;
    if (m.role === "user") continue; // imágenes que pega el usuario: nunca se quitan
    if (seen < keep) {
      seen++;
      continue;
    }
    const content = (m.content as any[]).map((b) => {
      if (b?.type !== "image") return b;
      stripped++;
      return { type: "text", text: "[captura anterior omitida para ahorrar contexto]" };
    });
    out[i] = { ...m, content };
  }
  return { messages: out, stripped };
}
