/**
 * Pilas · subagentes.
 *
 * Carga @tintinweb/pi-subagents (versión fijada en engine/package.json): herramientas
 * `Agent`, `SubagentWorkflow`, `get_subagent_result` y `steer_subagent`; subagentes en
 * paralelo y en segundo plano, cada uno con su propio modelo, prompt y herramientas.
 * El avance llega a la UI mediante pilas-bridge.ts.
 */
export { default } from "@tintinweb/pi-subagents/src/index.ts";
