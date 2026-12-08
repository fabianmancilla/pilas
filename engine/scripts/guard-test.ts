// Prueba del guardián sin modelos reales: node engine/scripts/guard-test.ts
// (PI_CODING_AGENT_DIR apunta a ~/.pilas/agent; PILAS_PERMISSIONS evita escribir el modo).
process.env.PILAS_PERMISSIONS ??= "seguro";
const { LocalModels, guardRuntime } = await import("../lib/guard-runtime.ts");
const guard = (await import("../guard/index.ts")).default;

let fail = 0;
const check = (name: string, ok: boolean) => {
  if (!ok) fail++;
  console.log(`${ok ? "ok   " : "FALLA"} ${name}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 1. Peticiones: el mismo modelo local en paralelo pasa; otro modelo espera a que terminen.
{
  const lm = new LocalModels();
  const r1 = await lm.acquire("lmstudio/a");
  const r2 = await lm.acquire("lmstudio/a");
  check("mismo modelo local en paralelo no espera", true);
  let gotB = false;
  const pB = lm.acquire("lmstudio/b").then((r) => ((gotB = true), r));
  await sleep(30);
  check("otro modelo local espera mientras A está en vuelo", !gotB && lm.waiting === 1);
  r1();
  await sleep(30);
  check("sigue esperando si A aún tiene una petición", !gotB);
  r2();
  const rB = await pB;
  check("B entra cuando A terminó", gotB && lm.inUse() === "lmstudio/b");
  rB();
  rB(); // liberar dos veces no descuadra
  check("liberación idempotente", lm.inUse() === undefined);
}

// 2. Lanzar subagentes: rechaza otro modelo local si ya hay uno en uso.
{
  const handlers: Record<string, Function> = {};
  const pi = { on: (ev: string, fn: Function) => (handlers[ev] = fn) } as any;
  guard(pi);
  const models = [
    { provider: "lmstudio", id: "lfm3-1.7b", name: "LFM3" },
    { provider: "lmstudio", id: "qwen/qwen4-35b-a3b", name: "Qwen4 35B" },
    { provider: "zai", id: "glm-5-turbo", name: "GLM-5 turbo", baseUrl: "https://api.z.ai" },
  ];
  const reg = { find: (p: string, id: string) => models.find((m) => m.provider === p && m.id === id), getAvailable: () => models };
  const mainCtx = { hasUI: true, cwd: process.cwd(), model: models[0], modelRegistry: reg, sessionManager: {} };
  await handlers.agent_start({}, mainCtx); // el principal corre con LFM3 (local)
  const spawn = (model: string) => handlers.tool_call({ toolName: "Agent", input: { subagent_type: "Explore", prompt: "x", model } }, mainCtx);
  const b1 = await spawn("lmstudio/qwen/qwen4-35b-a3b");
  check("rechaza subagente con OTRO modelo local", b1?.block === true && /un solo modelo local/.test(b1.reason));
  check("acepta subagente con el MISMO modelo local", (await spawn("lmstudio/lfm3-1.7b")) === undefined);
  check("acepta subagente con modelo remoto", (await spawn("zai/glm-5-turbo")) === undefined);
  check("resuelve nombres aproximados (qwen4)", (await spawn("qwen4"))?.block === true);
  await handlers.agent_end({}, mainCtx);
  check("al terminar la corrida, el modelo queda libre", (await spawn("qwen4")) === undefined && guardRuntime().local.inUse() === undefined);
}

console.log(fail ? `\n${fail} fallas` : "\ntodo OK");
process.exit(fail ? 1 : 0);
