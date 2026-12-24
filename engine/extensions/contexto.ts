/**
 * Pilas · lo que se le vuelve a mandar al modelo en cada llamada (hook `context`: la sesión guardada conserva
 * todo). En su propia extensión porque vale también sin control del escritorio, donde antes no se quitaba nada.
 *
 * - Capturas viejas (`lib/images.ts`), con cualquier modelo.
 * - Razonamiento de mensajes anteriores (`lib/old-thinking.ts`), con los modelos locales que corren en Splash
 *   (`PILAS_RECORTA`, de pool.rs). Los de proveedores tienen más contexto y cada uno decide qué hace con él.
 * - Quién contestó qué, si la conversación cambió de modelo (`lib/relay.ts`).
 *
 * Y si la conversación creció con un modelo de más contexto y a este no le cabe ni para resumirla, el resumen lo
 * arma Pilas, sin modelo.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripOldImages } from "../lib/images.ts";
import { trimOldThinking } from "../lib/old-thinking.ts";
import { digest, filesOf, markAuthors, summaryChars } from "../lib/relay.ts";

const KEEP_IMAGES = Number(process.env.PILAS_KEEP_SCREENSHOTS) || 2;
const TRIM = new Set((process.env.PILAS_RECORTA ?? "").split(",").filter(Boolean));

export default function (pi: ExtensionAPI) {
  pi.on("context", async (event: any, ctx: any) => {
    const images = stripOldImages(event.messages as any[], KEEP_IMAGES);
    const model = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    const thinking = TRIM.has(model) ? trimOldThinking(images.messages) : { messages: images.messages, trimmed: 0 };
    const authors = markAuthors(thinking.messages, model);
    if (images.stripped || thinking.trimmed || authors.marked) return { messages: authors.messages };
  });

  pi.on("session_before_compact", async (event: any, ctx: any) => {
    const { messagesToSummarize, turnPrefixMessages, previousSummary, firstKeptEntryId, tokensBefore } = event.preparation;
    const old = [...messagesToSummarize, ...(turnPrefixMessages ?? [])];
    const room = (ctx?.model?.contextWindow ?? 0) - Math.min(ctx?.model?.maxTokens ?? 0, (ctx?.model?.contextWindow ?? 0) / 4);
    // Tres letras por token: con código y español nunca se queda corto.
    if (!room || summaryChars(old) / 3 < room) return;
    const told = digest(old, Math.min(60_000, room / 2));
    const files = filesOf(old).slice(-40);
    const summary = [
      "La conversación ya no cabía en este modelo. Esto es lo que se dijo, sin los resultados de las herramientas; lo más viejo va resumido:",
      ...(previousSummary ? [previousSummary] : []),
      told.text,
      ...(files.length ? [`Archivos que se escribieron o editaron: ${files.join(", ")}`] : []),
    ].join("\n\n");
    return { compaction: { summary, firstKeptEntryId, tokensBefore } };
  });
}
