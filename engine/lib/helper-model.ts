/**
 * Pilas · el modelo de los ayudantes que trabajan fuera de una conversación (retrospectiva, cuidado
 * de la memoria): el barato de Ajustes; si no tiene cuenta, el que se indique de respaldo; si no, el
 * predeterminado o el primero con cuenta. Devuelve una función `complete` lista para usar.
 */
import { join } from "node:path";
import { getAgentDir, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { pickModel } from "./fallback-model.ts";
import { completeQuick } from "./thinking.ts";
import { textOf, type Complete } from "./retro-core.ts";

/** ¿Corre en esta máquina? (como `pi.rs › is_local_model`): proveedor local o una URL a esta máquina. */
export function isLocalModel(m: { provider?: string; baseUrl?: string }): boolean {
  return ["lmstudio", "ollama", "local"].includes(m.provider ?? "") || /\/\/(localhost|127\.|\[::1\])/i.test(m.baseUrl ?? "");
}

/**
 * `remoteOnly`: para trabajo en segundo plano sin nadie mirando (cuidar la memoria): nunca cargar un
 * modelo local pesado (la memoria unificada ya congeló Windows con dos).
 */
export async function helperModel(opts: { model?: string | null; fallbackModel?: string | null; envVar?: string; remoteOnly?: boolean }): Promise<{ complete: Complete; name: string } | undefined> {
  const dir = getAgentDir();
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });
  const registry = new ModelRegistry(runtime);
  // Sin esto `hasConfiguredAuth` aún no sabe de las cuentas (auth.json) ni de los modelos de models.json.
  await registry.refresh();
  // Solo un modelo con cuenta (el barato puede no tenerla).
  const pick = (spec?: string | null) => {
    if (!spec) return undefined;
    const [provider, ...rest] = spec.split("/");
    const m = registry.find(provider, rest.join("/"));
    return m && registry.hasConfiguredAuth(m) ? m : undefined;
  };
  const wanted = opts.model || (opts.envVar ? process.env[opts.envVar] : "") || "";
  let model = pick(wanted) ?? pick(opts.fallbackModel) ?? pickModel(registry, dir);
  if (model && opts.remoteOnly && isLocalModel(model)) {
    model = [pick(wanted), pick(opts.fallbackModel), pickModel(registry, dir), ...registry.getAvailable()].find((m) => m && !isLocalModel(m));
  }
  if (!model) return undefined;
  const name = `${model.provider}/${model.id}`;
  const complete: Complete = async (systemPrompt, prompt) => {
    // El nivel más bajo que admite el modelo, explícito (engine/lib/thinking.ts › quickReasoning).
    const r = await completeQuick(registry, model, { systemPrompt, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] });
    if (r.stopReason === "error") throw new Error(r.errorMessage ?? "error del modelo");
    return { text: textOf(r.content), model: name };
  };
  return { complete, name };
}
