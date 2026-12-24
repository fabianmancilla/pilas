/**
 * Capturas de pantalla en el contexto: las viejas se cambian por un texto corto. Efímero (hook `context`):
 * la sesión guardada conserva todo. Sin esto, cada captura (~1–4K tokens) se vuelve a enviar en cada llamada.
 *
 * Se quitan de a `group`, y quedan al menos las últimas `keep`. Quitar una cambia lo que el modelo ya había
 * leído y lo obliga a leer otra vez desde ahí: de una en una, eso pasaba con cada captura nueva (medido con
 * un modelo local: 17 veces y 355 s en una conversación).
 */
export function stripOldImages<T extends { role?: string; content?: unknown }>(messages: T[], keep = 2, group = 4): { messages: T[]; stripped: number } {
  const withImage = messages.filter((m) => m.role !== "user" && Array.isArray(m.content) && m.content.some((b: any) => b?.type === "image")).length;
  keep = withImage - Math.floor(Math.max(0, withImage - keep) / group) * group;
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
