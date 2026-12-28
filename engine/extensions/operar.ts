/**
 * Pilas · operar Pilas desde el chat: `routine_manage`, `task_manage`, `project_manage` y, con Telegram emparejado,
 * `telegram_send` (engine/lib/operar.ts, las mismas que reciben Claude Code y Codex). Solo la sesión principal: los subagentes no cargan esta extensión.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardRuntime } from "../lib/guard-runtime.ts";
import { OPERATE_SPECS, OPERATE_TOOLS, operateEnabled, runOperate } from "../lib/operar.ts";

export default function (pi: ExtensionAPI) {
  if (!operateEnabled()) return;
  for (const name of OPERATE_TOOLS) {
    const s = OPERATE_SPECS[name];
    pi.registerTool({
      name,
      label: s.label,
      description: s.description,
      promptSnippet: s.snippet,
      parameters: s.parameters as any,
      async execute(_id, params, signal) {
        const r = await runOperate(name, params, guardRuntime(), "El agente principal", signal);
        if (r.isError) throw new Error(r.text); // así Pi lo marca como error y el modelo lo lee
        return { content: [{ type: "text" as const, text: r.text }], details: {} };
      },
    });
  }
}
