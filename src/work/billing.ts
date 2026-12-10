/**
 * Precios solo de lo que se paga por uso (src-tauri/src/billing.rs decide qué proveedores). Con un
 * plan (z.ai Coding Plan, la suscripción de Claude Code) o un modelo local, el «costo» que calcula Pi
 * es teórico: no se muestra. Tokens, tiempo y pasos se muestran siempre.
 */
import { useMemo } from "react";
import type { AgentItem, ModelCatalog } from "./api";
import { useModels } from "./models";
import { AGENT_PREFIX, CLAUDE_PREFIX, useAgentList } from "./workers";

export type Prices = {
  /** ¿Hay algún proveedor por uso con credenciales? Sin ninguno, no hay precios en ningún lado. */
  any: boolean;
  /** ¿Lo que hizo este «quién lo hace» (`runs.model`; vacío = el predeterminado) se cobra por uso? */
  pays: (model: string | null | undefined) => boolean;
};

export function pricesOf(catalog: ModelCatalog | null, agents: AgentItem[] | null): Prices {
  // Un Rust de antes no manda `payPerUse`: sin saber, no hay precios.
  const providers = new Set(catalog?.payPerUse ?? []);
  const provider = (m: string | null | undefined) => (m && m.includes("/") ? m.split("/")[0] : "");
  const real = (m: string | null | undefined): string | null => {
    if (!m) return catalog?.defaultModel ?? null;
    if (m.startsWith(CLAUDE_PREFIX)) return null;
    if (m.startsWith(AGENT_PREFIX)) {
      const own = agents?.find((a) => a.name === m.slice(AGENT_PREFIX.length))?.model;
      return own && !own.startsWith(AGENT_PREFIX) && !own.startsWith(CLAUDE_PREFIX) ? own : (catalog?.defaultModel ?? null);
    }
    return m;
  };
  return { any: providers.size > 0, pays: (m) => providers.has(provider(real(m))) };
}

export function usePrices(): Prices {
  const catalog = useModels();
  const agents = useAgentList();
  return useMemo(() => pricesOf(catalog, agents), [catalog, agents]);
}
