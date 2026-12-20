/**
 * Pilas · bloques con forma (F5.3b, docs/UX-CONVERSACION.md §5). Le dice al modelo qué bloques puede
 * escribir en su respuesta («:::resultado …», «:::opciones …»); la ventana los pinta con el sistema de
 * diseño. El texto sale del mismo catálogo que usa la ventana (`engine/lib/blocks-spec.ts`; la ventana lo
 * reexporta desde `src/ui/blocks/spec.ts`): una sola fuente.
 *
 * Solo en conversaciones de Pilas (`PILAS_RUN_ID`, lo pone el pool) y no en rutinas sin supervisión (su
 * resultado va a un aviso de Inicio, que es texto). `PILAS_BLOCKS=0` lo apaga; `=1` lo fuerza (medir).
 * Costo: una sección estable del prompt de sistema (se cachea).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { promptText } from "../lib/blocks-spec.ts";

export function blocksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.PILAS_BLOCKS === "0") return false;
  if (env.PILAS_BLOCKS === "1") return true;
  return !!env.PILAS_RUN_ID && env.PILAS_UNATTENDED !== "1";
}

export default function (pi: ExtensionAPI) {
  if (!blocksEnabled()) return;
  const text = promptText();
  pi.on("before_agent_start", async (event) => {
    event.systemPromptOptions.sections["bloques_pilas"] = text;
  });
}
