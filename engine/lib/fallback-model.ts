/**
 * Qué modelo usar cuando no se pidió uno (títulos, retrospectivas, borradores de agentes): el
 * predeterminado de Pi (`defaultProvider` + `defaultModel` de settings.json) si tiene cuenta y, si no,
 * el primero que tenga cuenta. Antes caía en `zai/glm-5-turbo`, que solo existe para quien usa z.ai.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Registry = {
  find(provider: string, id: string): any;
  hasConfiguredAuth(model: any): boolean;
  getAvailable(): any[];
};

/** `proveedor/id` del predeterminado en settings.json, o `undefined`. */
export function settingsDefault(agentDir: string): string | undefined {
  try {
    const s = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
    const p = typeof s.defaultProvider === "string" ? s.defaultProvider : "";
    const m = typeof s.defaultModel === "string" ? s.defaultModel : "";
    return p && m ? `${p}/${m}` : undefined;
  } catch {
    return undefined;
  }
}

/** El modelo pedido si existe y tiene cuenta; si no, el predeterminado; si no, el primero con cuenta. */
export function pickModel(registry: Registry, agentDir: string, ...wanted: (string | null | undefined)[]): any | undefined {
  for (const spec of [...wanted, settingsDefault(agentDir)]) {
    if (!spec) continue;
    const [provider, ...rest] = spec.split("/");
    const m = registry.find(provider, rest.join("/"));
    if (m && registry.hasConfiguredAuth(m)) return m;
  }
  return registry.getAvailable()[0];
}
