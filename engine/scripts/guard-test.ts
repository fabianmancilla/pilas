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

// 3. Turnos (F2.1, PILAS_TURNS=1): pedir antes de cada llamada y soltar al terminar; los subagentes
//    piden por la UI principal; abortar avisa; el escritorio se pide en la primera acción del turno.
{
  process.env.PILAS_TURNS = "1";
  const calls: Array<{ kind: "input" | "widget"; title: string; data: any }> = [];
  let reply: (signal?: AbortSignal) => Promise<string | undefined> = async () => "ok";
  const ui = {
    input: (title: string, placeholder?: string, opts?: { signal?: AbortSignal }) => {
      calls.push({ kind: "input", title, data: JSON.parse(placeholder ?? "null") });
      return reply(opts?.signal);
    },
    setWidget: (key: string, lines?: string[]) => calls.push({ kind: "widget", title: key, data: lines ? JSON.parse(lines[0]) : null }),
    confirm: async () => true,
  };
  const make = () => {
    const h: Record<string, Function> = {};
    guard({ on: (ev: string, fn: Function) => (h[ev] = fn) } as any);
    return h;
  };
  const h = make();
  const remote = { provider: "zai", id: "glm-5.4", baseUrl: "https://api.z.ai" };
  const main = { hasUI: true, ui, cwd: process.cwd(), model: remote, sessionManager: {} };
  const assistantEnd = { message: { role: "assistant" } };
  await h.session_start({}, main);

  await h.context({ messages: [] }, main);
  const ask1 = calls.at(-1);
  check("pide turno del modelo antes de llamarlo", ask1?.kind === "input" && ask1.title === "pilas:turno" && ask1.data.resource === "model:zai/glm-5.4" && ask1.data.who === "El agente principal");
  await h.context({ messages: [] }, main);
  check("no pide dos veces para la misma llamada", calls.length === 1);
  await h.message_end(assistantEnd, main);
  const rel1 = calls.at(-1);
  check("lo suelta en message_end", rel1?.kind === "widget" && rel1.data.release === ask1?.data.lease && rel1.data.why === "message_end");

  await h.context({ messages: [] }, { ...main, model: { provider: "lmstudio", id: "qwen3" } });
  check("un modelo local pide el recurso local", calls.at(-1)?.data.resource === "local:lmstudio/qwen3");
  await h.message_end(assistantEnd, main);

  const sub = make();
  const subCtx = { hasUI: false, cwd: process.cwd(), model: remote, sessionManager: { getSessionName: () => "Explore#1a2b" } };
  await sub.session_start({}, subCtx);
  await sub.context({ messages: [] }, subCtx);
  check("el subagente pide por la UI de la sesión principal", calls.at(-1)?.data.who === "El subagente Explore#1a2b");
  await sub.message_end(assistantEnd, subCtx);

  const ac = new AbortController();
  reply = (signal) => new Promise((res) => signal?.addEventListener("abort", () => res(undefined), { once: true }));
  const waiting = h.context({ messages: [] }, { ...main, signal: ac.signal });
  await sleep(10);
  ac.abort();
  await waiting;
  check("abortar mientras espera avisa «abandonado»", calls.at(-1)?.kind === "widget" && calls.at(-1)?.data.why === "abandonado");
  const n = calls.length;
  await h.context({ messages: [] }, { ...main, signal: ac.signal });
  check("con el signal ya abortado no pide nada", calls.length === n);
  reply = async () => "ok";

  guardRuntime().mode = "auto"; // sin preguntas de permiso en esta parte
  await h.tool_call({ toolName: "mcp__escritorio__click", input: {} }, main);
  const desk = calls.at(-1);
  check("la primera acción de escritorio pide el escritorio", desk?.kind === "input" && desk.data.resource === "desktop");
  await h.tool_call({ toolName: "mcp__escritorio__type_text", input: {} }, main);
  check("las siguientes del mismo turno no vuelven a pedirlo", calls.at(-1) === desk);
  await h.agent_end({}, main);
  check("al terminar el turno del agente suelta el escritorio", calls.at(-1)?.data.release === desk?.data.lease);
  reply = (signal) => new Promise((res) => signal?.addEventListener("abort", () => res(undefined), { once: true }));
  const ac2 = new AbortController();
  const blocked = h.tool_call({ toolName: "mcp__escritorio__click", input: {} }, { ...main, signal: ac2.signal });
  await sleep(10);
  ac2.abort();
  check("cancelar mientras espera el escritorio bloquea la acción", (await blocked)?.block === true);
  reply = async () => "ok";

  delete process.env.PILAS_TURNS;
  const before = calls.length;
  await h.context({ messages: [] }, main);
  await h.tool_call({ toolName: "mcp__escritorio__click", input: {} }, main);
  check("sin PILAS_TURNS (fuera de Pilas) no pide turnos", calls.length === before);
}

console.log(fail ? `\n${fail} fallas` : "\ntodo OK");
process.exit(fail ? 1 : 0);
