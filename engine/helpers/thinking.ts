/**
 * Razonamiento de cada modelo (docs/UX-RAZONAMIENTO.md): qué niveles cambian de verdad la petición
 * (engine/lib/thinking.ts). No manda nada a ningún proveedor: arma cada petición y la corta antes de salir.
 *
 *   echo '{}' | node engine/helpers/thinking.ts
 *   → {"models":{"zai/glm-5.4":{"levels":["low","high","max"],"switch":false,"alias":{…}},…},"ms":180}
 *
 * Lo lanza Rust (src-tauri/src/pi.rs › models_list) con PI_CODING_AGENT_DIR = ~/.pilas/agent.
 */
import { join } from "node:path";
import { getAgentDir, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { choicesOf } from "../lib/thinking.ts";
import { leave } from "../lib/helper-exit.ts";

async function main() {
  const started = Date.now();
  const dir = getAgentDir();
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });
  const registry = new ModelRegistry(runtime);
  await registry.refresh();
  const models: Record<string, unknown> = {};
  // Uno por uno: la captura cambia `fetch` mientras arma la petición.
  for (const m of registry.getAvailable()) {
    if (!m.reasoning) continue;
    try {
      models[`${m.provider}/${m.id}`] = await choicesOf(registry, m);
    } catch {
      /* ese modelo queda sin opciones: el resto sigue */
    }
  }
  process.stdout.write(`${JSON.stringify({ models, ms: Date.now() - started })}\n`);
}

main().then(
  () => leave(0),
  (err) => {
    process.stdout.write(`${JSON.stringify({ error: err instanceof Error ? err.message : String(err) })}\n`);
    leave(1);
  },
);
