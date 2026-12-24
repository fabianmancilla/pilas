/**
 * Pilas · lo que se le vuelve a mandar al modelo en cada llamada (hook `context`: la sesión guardada conserva
 * todo). En su propia extensión porque vale también sin control del escritorio, donde antes no se quitaba nada.
 *
 * - Capturas viejas (`lib/images.ts`), con cualquier modelo.
 * - Razonamiento de mensajes anteriores (`lib/old-thinking.ts`), con los modelos locales que corren en Splash
 *   (`PILAS_RECORTA`, de pool.rs). Los de proveedores tienen más contexto y cada uno decide qué hace con él.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripOldImages } from "../lib/images.ts";
import { trimOldThinking } from "../lib/old-thinking.ts";

const KEEP_IMAGES = Number(process.env.PILAS_KEEP_SCREENSHOTS) || 2;
const TRIM = new Set((process.env.PILAS_RECORTA ?? "").split(",").filter(Boolean));

export default function (pi: ExtensionAPI) {
  pi.on("context", async (event: any, ctx: any) => {
    const images = stripOldImages(event.messages as any[], KEEP_IMAGES);
    const model = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    const thinking = TRIM.has(model) ? trimOldThinking(images.messages) : { messages: images.messages, trimmed: 0 };
    if (images.stripped || thinking.trimmed) return { messages: thinking.messages };
  });
}
