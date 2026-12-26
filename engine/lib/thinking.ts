/**
 * Pilas · razonamiento de cada modelo (docs/UX-RAZONAMIENTO.md).
 *
 * Pi ofrece siete niveles (`off` … `max`) y los recorta a lo que admite cada modelo, pero algunos de esos
 * niveles mandan exactamente la misma petición (GLM-5-Turbo: bajo, medio y alto = «pensar sí»). Aquí se
 * averigua qué cambia DE VERDAD: se arma la petición de cada nivel sin mandarla (se intercepta `fetch`
 * antes de que salga) y se juntan los niveles cuyas peticiones son iguales. Nada de listas por
 * proveedor escritas a mano: un modelo nuevo llega con sus opciones.
 */
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";

export const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Level = (typeof LEVELS)[number];
export const isLevel = (v: unknown): v is Level => typeof v === "string" && (LEVELS as readonly string[]).includes(v);

/** Lo que se puede elegir en un modelo: `levels` en orden (uno por petición distinta; el representante
 *  de cada grupo es el nivel más alto del grupo), `switch` cuando solo hay «no» y «sí», y `alias`: cada
 *  nivel que Pi admite → su representante (Pi dice «medium» en GLM-5-Turbo; se muestra «sí» = «high»). */
export type Choices = { levels: Level[]; switch: boolean; alias: Partial<Record<Level, Level>> };

/** El nivel de los ayudantes (títulos, retrospectiva, cuidado de la memoria): el más bajo que el modelo
 *  admite, explícito. Con `complete` (sin nivel) Pi manda «sin razonar», y z.ai documenta que
 *  GLM-5.4/5.3 lo rechazan con error (por ahora el plan de código lo acepta).
 *  Un local que se apaga con `enable_thinking` va apagado aunque en las tareas no se ofrezca (Qwen4, local.rs ›
 *  switch_and_levels): un ayudante solo escribe texto, no dice haber hecho algo. */
export function quickReasoning(model: any): { reasoning?: Level } {
  if (model?.compat?.chatTemplateKwargs?.enable_thinking) return {};
  let levels: string[] = [];
  try {
    levels = model?.reasoning ? (getSupportedThinkingLevels(model) as string[]) : [];
  } catch {
    /* modelo raro: como antes */
  }
  const low = levels.find(isLevel);
  return low && low !== "off" ? { reasoning: low } : {};
}


/** Los campos de la petición que no dependen del nivel (el texto, las herramientas, el flujo). */
const NOISE = new Set(["messages", "input", "contents", "system", "systemInstruction", "tools", "stream", "stream_options", "prompt_cache_key", "metadata", "user", "store"]);

function shape(body: string): string {
  try {
    const o = JSON.parse(body);
    const keep: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) if (!NOISE.has(k)) keep[k] = o[k];
    return JSON.stringify(keep);
  } catch {
    return body;
  }
}

/** La petición que saldría con `level`, sin mandarla. `undefined` si el proveedor no pasa por `fetch`. */
async function requestFor(registry: any, model: any, level: Level): Promise<string | undefined> {
  const real = globalThis.fetch;
  let body: string | undefined;
  globalThis.fetch = (async (_url: any, init?: any) => {
    body = typeof init?.body === "string" ? init.body : init?.body ? String(init.body) : "";
    throw new Error("pilas:capturada");
  }) as typeof fetch;
  try {
    // `streamSimple` es el camino de las conversaciones (traduce `reasoning` al formato del proveedor).
    const opts = level === "off" ? {} : { reasoning: level };
    await Promise.race([
      registry.streamSimple(model, { systemPrompt: "x", messages: [{ role: "user", content: "x", timestamp: 0 }] }, opts).result(),
      new Promise((r) => setTimeout(r, 4000)),
    ]);
  } catch {
    /* lo esperado: la captura corta la petición */
  } finally {
    globalThis.fetch = real;
  }
  return body;
}

/** Las opciones reales de un modelo (ver arriba). Sin poder armar la petición: los niveles de Pi. */
export async function choicesOf(registry: any, model: any): Promise<Choices> {
  const self = (levels: Level[]): Choices => ({ levels, switch: levels.length === 2 && levels[0] === "off", alias: Object.fromEntries(levels.map((l) => [l, l])) });
  if (!model?.reasoning) return self(["off"]);
  const levels = (getSupportedThinkingLevels(model) as string[]).filter(isLevel);
  if (levels.length <= 1) return self(levels);
  const groups: { shape: string; members: Level[] }[] = [];
  for (const level of levels) {
    const body = await requestFor(registry, model, level);
    if (body === undefined) return self(levels);
    const s = shape(body);
    const g = groups.find((x) => x.shape === s);
    if (g) g.members.push(level);
    else groups.push({ shape: s, members: [level] });
  }
  // El representante es el más alto del grupo (los niveles vienen de menor a mayor).
  const alias: Partial<Record<Level, Level>> = {};
  for (const g of groups) for (const m of g.members) alias[m] = g.members[g.members.length - 1];
  const out = groups.map((g) => g.members[g.members.length - 1]);
  return { levels: out, switch: out.length === 2 && out[0] === "off", alias };
}

/** El nivel con el que arranca un modelo: el suyo de Ajustes (`modelThinkingLevels`), si no el general
 *  (`defaultThinkingLevel`, «medium» si falta), recortado a lo que admite. */
export function startLevel(settings: any, key: string, model: any, choices: Choices): Level {
  const raw = settings?.modelThinkingLevels?.[key] ?? settings?.defaultThinkingLevel ?? "medium";
  const want: Level = isLevel(raw) ? raw : "medium";
  let clamped: string = want;
  try {
    clamped = model?.reasoning ? clampThinkingLevel(model, want) : "off";
  } catch {
    /* sin Pi a la mano: el más cercano */
  }
  return (isLevel(clamped) && choices.alias[clamped]) || nearest(choices.levels, want);
}

/** El elegible más cercano a `want` (empate: el de arriba, como Pi con «medium» → «high» en GLM-5.4). */
export function nearest(levels: Level[], want: Level): Level {
  if (levels.length === 0) return "off";
  if (levels.includes(want)) return want;
  const i = LEVELS.indexOf(want);
  let best = levels[0];
  let dist = Infinity;
  for (const l of levels) {
    const d = Math.abs(LEVELS.indexOf(l) - i);
    if (d < dist || (d === dist && LEVELS.indexOf(l) > LEVELS.indexOf(best))) {
      best = l;
      dist = d;
    }
  }
  return best;
}

/** Una respuesta corta de un ayudante con el nivel más bajo del modelo (`quickReasoning`), por el mismo
 *  camino que las conversaciones (`streamSimple`). */
export async function completeQuick(registry: any, model: any, context: any): Promise<any> {
  return registry.streamSimple(model, context, quickReasoning(model)).result();
}
