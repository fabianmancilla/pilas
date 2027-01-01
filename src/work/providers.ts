/**
 * Proveedores que se conectan desde Pilas (una sola lista: Equipo › Modelos › «Conectar» y el asistente de
 * primera vez). Sin React ni Tauri: se prueba con node (scripts/ui/primera-vez-test.ts).
 */

/** docs/DESARROLLO.md: el Coding Plan no incluye los `*-highspeed` (z.ai responde 429, código 1311). */
export const HIGHSPEED = "Los modelos *-highspeed no entran en el Coding Plan: z.ai los rechaza (error 429, código 1311). Déjalos ocultos.";

/**
 * Id de Pi, nombre, para qué sirve y dónde se saca la llave (página oficial). `oauth`: Pi trae inicio de
 * sesión con la cuenta (engine/lib/provider-oauth.ts › OAUTH_PROVIDERS); `only` = sin llave.
 */
export type Connectable = { id: string; name: string; sub?: string; keys?: string; oauth?: "also" | "only"; note?: string };

export const CONNECTABLE: Connectable[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    sub: "Claude, con llave de API · con Pro o Max, usa Claude Code",
    keys: "https://console.anthropic.com/settings/keys",
    note: "¿Tienes Claude Pro o Max? Elige Claude Code como quien hace la tarea: usa su propio login. Pilas no inicia sesión de Claude dentro de Pi.",
  },
  { id: "openai-codex", name: "ChatGPT · Codex", sub: "GPT con tu plan de ChatGPT Plus o Pro", oauth: "only" },
  { id: "openai", name: "OpenAI", sub: "GPT y la serie o", keys: "https://platform.openai.com/api-keys", oauth: "also" },
  { id: "google", name: "Google", sub: "Gemini", keys: "https://aistudio.google.com/apikey" },
  { id: "github-copilot", name: "GitHub Copilot", sub: "con tu suscripción de Copilot", oauth: "only" },
  { id: "openrouter", name: "OpenRouter", sub: "cientos de modelos con una sola llave", keys: "https://openrouter.ai/settings/keys", oauth: "also" },
  { id: "zai", name: "z.ai", sub: "GLM · Coding Plan", keys: "https://z.ai/manage-apikey/apikey-list" },
  { id: "kimi-coding", name: "Kimi Code", sub: "con tu suscripción de Kimi", oauth: "only" },
  { id: "deepseek", name: "DeepSeek", keys: "https://platform.deepseek.com/api_keys" },
  { id: "moonshotai", name: "Moonshot AI", sub: "Kimi, con llave de API", keys: "https://platform.moonshot.ai/console/api-keys" },
  { id: "mistral", name: "Mistral", keys: "https://console.mistral.ai/api-keys" },
  { id: "xai", name: "xAI", sub: "Grok, con llave o con SuperGrok / X Premium", keys: "https://console.x.ai", oauth: "also" },
  { id: "meta", name: "Meta", sub: "con tu suscripción de Muse", oauth: "only" },
  { id: "groq", name: "Groq", keys: "https://console.groq.com/keys" },
];

/** El nombre de un proveedor para la persona; uno que no está en la lista (los modelos de este equipo) dice el suyo. */
export const providerName = (id: string) => CONNECTABLE.find((c) => c.id === id)?.name ?? (id === "local" ? "En este equipo" : id);

/** z.ai: el mismo Coding Plan con dos endpoints; el de China es otro proveedor de Pi. */
export const ZAI_REGIONS = [
  { id: "zai", label: "Internacional · z.ai", keys: "https://z.ai/manage-apikey/apikey-list" },
  { id: "zai-coding-cn", label: "China · bigmodel.cn", keys: "https://docs.bigmodel.cn/cn/coding-plan/quick-start" },
] as const;
export type ZaiRegion = (typeof ZAI_REGIONS)[number]["id"];

/** ¿Ya está conectado? z.ai cuenta con cualquiera de sus dos regiones. */
export const isConnected = (id: string, connected: Set<string>) => connected.has(id) || (id === "zai" && connected.has("zai-coding-cn"));

/** Asistente de primera vez: suscripciones, llaves a la vista y el resto plegado («Ver los otros N»). */
export const SUBSCRIPTIONS = ["openai-codex", "zai", "github-copilot", "kimi-coding"];
export const KEYS_SHOWN = ["anthropic", "openai", "google", "openrouter"];

export function onboardingGroups(list: Connectable[] = CONNECTABLE) {
  const pick = (ids: string[]) => ids.map((id) => list.find((x) => x.id === id)).filter((x): x is Connectable => !!x);
  const taken = new Set([...SUBSCRIPTIONS, ...KEYS_SHOWN]);
  return { subs: pick(SUBSCRIPTIONS), keys: pick(KEYS_SHOWN), more: list.filter((x) => !taken.has(x.id)) };
}
