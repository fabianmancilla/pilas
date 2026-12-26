/**
 * Razonamiento (docs/UX-RAZONAMIENTO.md) sin modelos ni red: qué niveles cambian la petición, el nivel de
 * los ayudantes y el más cercano.   node engine/scripts/thinking-test.ts
 */
import assert from "node:assert/strict";
import { choicesOf, nearest, quickReasoning, startLevel } from "../lib/thinking.ts";

let fails = 0;
async function check(name: string, fn: () => unknown) {
  try {
    await fn();
    console.log(`OK  ${name}`);
  } catch (e) {
    fails++;
    console.log(`MAL ${name}: ${e instanceof Error ? e.message : e}`);
  }
}

/** Un registro falso: arma la petición como lo haría el proveedor y la manda por `fetch` (que la prueba
 *  intercepta igual que en la vida real). `body(level)` = lo que cambia con el nivel. */
function fakeRegistry(body: (level: string | undefined) => Record<string, unknown>) {
  return {
    streamSimple(_model: any, _ctx: any, opts: any) {
      const p = (async () => {
        await fetch("https://ejemplo.invalid/v1/chat", { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "x" }], stream: true, ...body(opts?.reasoning) }) });
        return { stopReason: "stop", content: [] };
      })();
      return { result: () => p };
    },
  };
}

// Modelos con la forma del catálogo de Pi (pi-ai › getSupportedThinkingLevels los lee igual).
const glm54 = { id: "glm-5.4", provider: "zai", api: "openai-completions", reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" } };
const turbo = { id: "glm-5-turbo", provider: "zai", api: "openai-completions", reasoning: true };
const plain = { id: "lfm", provider: "lmstudio", api: "openai-completions", reasoning: false };

await check("GLM-5.4: bajo, alto y máximo (cada uno pide otro reasoning_effort)", async () => {
  const c = await choicesOf(fakeRegistry((l) => ({ thinking: { type: "enabled" }, reasoning_effort: l })), glm54);
  assert.deepEqual(c.levels, ["low", "high", "max"]);
  assert.equal(c.switch, false);
});

await check("GLM-5-Turbo: solo «no» y «sí» (bajo, medio y alto mandan lo mismo)", async () => {
  const c = await choicesOf(fakeRegistry((l) => ({ thinking: { type: l ? "enabled" : "disabled" } })), turbo);
  assert.deepEqual(c.levels, ["off", "high"]);
  assert.equal(c.switch, true);
  assert.equal(c.alias.medium, "high", "Pi dice «medium»: se muestra como «sí»");
  assert.equal(c.alias.off, "off");
});

await check("lo que no cambia con el nivel no cuenta (mensajes, herramientas, flujo)", async () => {
  let n = 0;
  const c = await choicesOf(fakeRegistry((l) => ({ thinking: { type: l ? "enabled" : "disabled" }, tools: [n++], prompt_cache_key: `k${n}` })), turbo);
  assert.deepEqual(c.levels, ["off", "high"]);
});

await check("sin razonamiento: nada que elegir", async () => {
  const c = await choicesOf(fakeRegistry(() => ({})), plain);
  assert.deepEqual(c.levels, ["off"]);
});

await check("un proveedor que no pasa por fetch: los niveles de Pi tal cual", async () => {
  const registry = { streamSimple: () => ({ result: async () => ({ stopReason: "error" }) }) };
  const c = await choicesOf(registry, glm54);
  assert.deepEqual(c.levels, ["low", "high", "max"]);
});

await check("fetch vuelve a ser el de siempre", async () => {
  const before = globalThis.fetch;
  await choicesOf(fakeRegistry((l) => ({ reasoning_effort: l })), glm54);
  assert.equal(globalThis.fetch, before);
});

await check("ayudantes: el nivel más bajo que admite el modelo, explícito", () => {
  assert.deepEqual(quickReasoning(glm54), { reasoning: "low" }, "GLM-5.4 no se puede apagar (z.ai da error con «disabled»)");
  assert.deepEqual(quickReasoning(turbo), {}, "Turbo sí se apaga: sin nivel = «sin razonar»");
  assert.deepEqual(quickReasoning(plain), {});
});

await check("Qwen4 local: en las tareas no se ofrece apagarlo; los ayudantes sí van sin razonar", async () => {
  // Como sale de src-tauri/src/local.rs › provider_json.
  const qwen4 = {
    id: "qwen4-35b-a3b", provider: "local", api: "openai-completions", reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null },
    compat: { thinkingFormat: "chat-template", chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" }, reasoning_effort: { $var: "thinking.effort", omitWhenOff: true }, preserve_thinking: true } },
  };
  const c = await choicesOf(fakeRegistry((l) => ({ chat_template_kwargs: { enable_thinking: !!l, ...(l ? { reasoning_effort: l } : {}) } })), qwen4);
  assert.deepEqual(c.levels, ["low", "high", "xhigh"]);
  assert.equal(startLevel({}, "local/qwen4-35b-a3b", qwen4, c), "high", "arranca igual que antes");
  assert.equal(startLevel({ modelThinkingLevels: { "local/qwen4-35b-a3b": "off" } }, "local/qwen4-35b-a3b", qwen4, c), "low", "un «no» guardado sube a «bajo»");
  assert.deepEqual(quickReasoning(qwen4), {});
});

await check("el más cercano (empate: el de arriba, como Pi)", () => {
  assert.equal(nearest(["low", "high", "max"], "medium"), "high");
  assert.equal(nearest(["low", "high", "max"], "xhigh"), "max");
  assert.equal(nearest(["off", "high"], "minimal"), "off");
  assert.equal(nearest([], "high"), "off");
});

await check("con qué arranca: el del modelo en Ajustes, si no el general", async () => {
  const c = await choicesOf(fakeRegistry((l) => ({ reasoning_effort: l })), glm54);
  assert.equal(startLevel({}, "zai/glm-5.4", glm54, c), "high", "«medium» de Pi → alto");
  assert.equal(startLevel({ modelThinkingLevels: { "zai/glm-5.4": "max" } }, "zai/glm-5.4", glm54, c), "max");
});

console.log(fails ? `${fails} FALLA(S)` : "todo bien");
process.exit(fails ? 1 : 0);
