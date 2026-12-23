/**
 * Conectar o quitar un proveedor con llave de API desde Pilas, con el mismo mecanismo que
 * `pi auth login --api-key` (ModelRuntime.login → auth.json con el candado de Pi). La llave llega por
 * stdin (nunca en la línea de comandos, que otros procesos pueden leer) y no se imprime.
 *
 *   {"op":"set","provider":"openai","key":"…"}  → {"ok":true,"provider":"openai","model":"openai/…","models":12}
 *                                                 ó {"error":"…"}  (si la llave no funciona, se quita)
 *   {"op":"remove","provider":"openai"}          → {"ok":true}
 *
 * Lo lanza Rust (pi.rs › provider_key / provider_forget) con PI_CODING_AGENT_DIR.
 */
import { join } from "node:path";
import { getAgentDir, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { providerError, rejectsKey } from "../lib/provider-error.ts";
import { leave } from "../lib/helper-exit.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const reply = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);

async function main() {
  const input = JSON.parse((await readStdin()) || "{}") as { op?: string; provider?: string; key?: string };
  const provider = String(input.provider ?? "");
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(provider)) throw new Error("proveedor inválido");
  const dir = getAgentDir();
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });

  if (input.op === "remove") {
    await runtime.logout(provider);
    await runtime.settleCredentialWrites();
    return reply({ ok: true, provider });
  }
  if (input.op !== "set") throw new Error("operación inválida");
  const key = String(input.key ?? "").trim();
  if (key.length < 8 || /\s/.test(key)) throw new Error("esa no parece una llave de API");
  if (!runtime.getProvider(provider)) throw new Error(`Pi no conoce el proveedor «${provider}»`);

  // El login de llave de cada proveedor pregunta lo que necesita; si pide algo más que la llave
  // (cuenta, región…), se conecta desde la consola de Pi.
  let asked = 0;
  await runtime.login(provider, "api_key", {
    prompt: async () => {
      asked++;
      if (asked > 1) throw new Error("este proveedor pide más datos que la llave: conéctalo con `pi auth login` en una terminal");
      return key;
    },
    notify: () => undefined,
  });
  await runtime.settleCredentialWrites();

  // ¿Funciona? Una respuesta de una palabra con un modelo del proveedor (cuesta casi nada). Si la llave
  // no sirve, se quita: que no quede «conectado» algo que falla en la primera tarea.
  const registry = new ModelRegistry(runtime);
  await registry.refresh();
  const models = registry.getAvailable().filter((m: any) => m.provider === provider);
  if (!models.length) {
    await runtime.logout(provider);
    throw new Error("Pi no encontró modelos con esa llave");
  }
  const model = models.find((m: any) => !/opus|pro\b|ultra|reason/i.test(m.id)) ?? models[0];
  const r = await registry.complete(model, {
    systemPrompt: "Responde solo: ok",
    messages: [{ role: "user", content: "ok", timestamp: Date.now() }],
    maxTokens: 16,
  } as any);
  let warning: string | undefined;
  if (r.stopReason === "error") {
    const e = providerError(String(r.errorMessage ?? "error del proveedor"));
    // 401/403: la llave no sirve → se quita. Otro error (sin saldo 402, límite 429, caída 5xx, red):
    // la llave es buena, se queda, y se avisa.
    if (rejectsKey(e)) {
      await runtime.logout(provider);
      await runtime.settleCredentialWrites();
      throw new Error(`El proveedor rechazó la llave${e.status ? ` (${e.status})` : ""}: ${e.text}`);
    }
    warning = `la llave quedó, pero la prueba falló${e.status ? ` (${e.status})` : ""}: ${e.text}`;
  }
  reply({ ok: true, provider, model: `${model.provider}/${model.id}`, models: models.length, ...(warning ? { warning } : {}) });
}

main().then(
  () => leave(0),
  (err) => {
    reply({ error: err instanceof Error ? err.message : String(err) });
    leave(1);
  },
);
