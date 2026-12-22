/** Errores de proveedor como los da Pi, en una frase. Lo usa engine/helpers/provider-key.ts. */
/** «401 {"error":{"message":"User not found."}}» → código y frase legibles. */
export function providerError(raw: string): { status: number; text: string } {
  // Formatos vistos: «401 {json}» (OpenRouter), «OpenAI API error (401): {json}», «429 Too Many Requests».
  const status = Number(/\b([45]\d\d)\b/.exec(raw)?.[1] ?? 0);
  let text = raw.replace(/^\s*\d{3}\b\s*/, "").trim();
  const i = raw.indexOf("{");
  const j = raw.lastIndexOf("}");
  if (i >= 0 && j > i) {
    try {
      const o = JSON.parse(raw.slice(i, j + 1));
      text = String(o?.error?.message ?? o?.message ?? (typeof o?.error === "string" ? o.error : "") ?? text) || text;
    } catch {
      /* no era JSON */
    }
  }
  return { status, text: text.slice(0, 200) };
}

/** ¿El error dice que la llave no sirve (y no otra cosa: saldo, límite, caída)? */
export function rejectsKey(e: { status: number; text: string }): boolean {
  return e.status === 401 || e.status === 403 || /invalid.*(key|token)|api key|unauthori[sz]ed|authentication/i.test(e.text);
}

/** z.ai rechazó la llamada por ir muchas a la vez o muy seguidas (1302, 1303, 1305). El 429 solo no basta: con
 *  ese mismo número dice que se acabó el plan (1308). Igual que src-tauri/src/runs.rs › too_many_at_once. */
export function tooManyAtOnce(raw: string | undefined): boolean {
  return !!raw && raw.includes("429") && /"130[235]"/.test(raw);
}
