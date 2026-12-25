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

// Como Pi: varios manejadores del mismo evento corren en orden; el primero que devuelve algo decide.
function onto(h: Record<string, Function>) {
  return (ev: string, fn: Function) => {
    const prev = h[ev];
    h[ev] = prev ? async (...a: unknown[]) => (await prev(...a)) ?? (await fn(...a)) : fn;
  };
}

// 2. Lanzar subagentes: rechaza otro modelo local si ya hay uno en uso.
{
  const handlers: Record<string, Function> = {};
  const pi = { on: onto(handlers) } as any;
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
    guard({ on: onto(h) } as any);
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

// 4. Cola de cambios por archivo (F2.6): edit/write toman el turno del archivo, no pisan versiones que
//    la conversación no vio, registran el cambio y guardan copias; git no descarta cambios de otras.
{
  const { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { sha, lineDelta } = await import("../guard/files.ts");
  const pkg: any = await import("@earendil-works/pi-coding-agent");
  const dir = mkdtempSync(join(tmpdir(), "pilas-archivos-"));
  const copies = join(dir, "copias");
  process.env.PILAS_CHANGES_DIR = copies;
  process.env.PILAS_TURNS = "1";
  const prevMode = guardRuntime().mode;
  const calls: Array<{ kind: "input" | "widget"; title: string; data: any }> = [];
  let grant: (data: any) => string | undefined = () => "ok";
  let query: (data: any) => any = () => [];
  const ui = {
    input: async (title: string, placeholder?: string) => {
      const data = JSON.parse(placeholder ?? "null");
      calls.push({ kind: "input", title, data });
      return title === "pilas:consulta" ? JSON.stringify(query(data)) : grant(data);
    },
    setWidget: (key: string, lines?: string[]) => calls.push({ kind: "widget", title: key, data: lines ? JSON.parse(lines[0]) : null }),
    confirm: async () => true,
  };
  const h: Record<string, Function> = {};
  const tools: Record<string, any> = {};
  guard({ on: onto(h), registerTool: (t: any) => (tools[t.name] = t) } as any);
  const ctx = { hasUI: true, ui, cwd: dir, sessionManager: {} };
  await h.session_start({}, ctx);
  const same = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);
  check(
    "reemplaza edit y write por las mismas herramientas de Pi (0 tokens de más)",
    same(tools.edit, pkg.createEditToolDefinition(dir)) && same(tools.write, pkg.createWriteToolDefinition(dir)),
  );
  const run = (name: string, params: any) => tools[name].execute(`t${calls.length}`, params, undefined, undefined, ctx);
  const fails = async (name: string, params: any) => {
    try {
      await run(name, params);
      return "";
    } catch (e: any) {
      return String(e?.message ?? e);
    }
  };
  const read = (path: string) => h.tool_result({ toolName: "read", input: { path }, isError: false }, ctx);
  const file = join(dir, "notas.md");
  const text = () => readFileSync(file, "utf8");
  const copy = (s: string) => existsSync(join(copies, sha(s).slice(0, 2), `${sha(s)}.gz`));

  writeFileSync(file, "uno\ndos\ntres\n");
  await run("edit", { path: "notas.md", edits: [{ oldText: "dos", newText: "DOS" }] });
  const ask = calls.find((c) => c.kind === "input" && c.title === "pilas:turno");
  const rel = calls.find((c) => c.kind === "widget");
  check("edit pide el turno de su archivo", ask?.data.resource?.startsWith("file:") && ask.data.resource.toLowerCase().endsWith("notas.md"));
  const ch = rel?.data.change;
  check(
    "lo suelta con el cambio: hash de antes y de después, +1 −1",
    rel?.data.release === ask?.data.lease && rel?.data.why === "escrito" && ch?.before === sha("uno\ndos\ntres\n") && ch?.after === sha("uno\nDOS\ntres\n") && ch?.added === 1 && ch?.removed === 1 && ch?.tool === "edit",
  );
  check("guarda copia de antes y de después", copy("uno\ndos\ntres\n") && copy("uno\nDOS\ntres\n"));

  // Otra tarea cambió el archivo después (Pilas lo dice al conceder) y esta conversación no vio esa versión.
  writeFileSync(file, "uno\nDOS\ntres\ncuatro (de la otra tarea)\n");
  grant = () => JSON.stringify({ ok: true, other: { title: "Tarea A", after: sha(text()), at: Date.now() - 5000, state: "working" } });
  const m1 = await fails("edit", { path: "notas.md", edits: [{ oldText: "tres", newText: "TRES" }] });
  check("no pisa una versión de otra tarea que no ha visto", /Tarea A/.test(m1) && /Vuelve a leerlo/.test(m1) && text().includes("cuatro") && !text().includes("TRES"));
  check("y suelta el turno sin cambio", calls.at(-1)?.kind === "widget" && calls.at(-1)?.data.why === "sin cambios" && !calls.at(-1)?.data.change);
  check("write tampoco", /Tarea A/.test(await fails("write", { path: "notas.md", content: "x\n" })) && text().includes("cuatro"));
  await read("notas.md");
  await run("edit", { path: "notas.md", edits: [{ oldText: "tres", newText: "TRES" }] });
  check("después de leer esa versión, edita y conserva lo de la otra tarea", text() === "uno\nDOS\nTRES\ncuatro (de la otra tarea)\n");
  grant = () => "ok";

  // Cambió fuera (editor) desde que lo leyó: write no sobrescribe; edit sí sigue.
  await read("notas.md");
  writeFileSync(file, text() + "cinco (desde el editor)\n");
  const m2 = await fails("write", { path: "notas.md", content: "todo nuevo\n" });
  check("write no sobrescribe cambios que no vio", /cambió desde que lo leíste/.test(m2) && text().includes("cinco"));
  await run("edit", { path: "notas.md", edits: [{ oldText: "uno", newText: "UNO" }] });
  check("edit sí sigue (su oldText exacto protege lo demás)", text().startsWith("UNO") && text().includes("cinco"));
  await run("write", { path: "notas.md", content: "todo nuevo\n" });
  check("tras su propio cambio, write sí sobrescribe", text() === "todo nuevo\n");

  calls.length = 0;
  await run("write", { path: "sub/nuevo.txt", content: "hola\nmundo\n" });
  const ch2 = calls.find((c) => c.kind === "widget")?.data.change;
  check("write crea un archivo nuevo (antes: no existía; +2)", readFileSync(join(dir, "sub", "nuevo.txt"), "utf8") === "hola\nmundo\n" && ch2?.before === null && ch2?.added === 2 && ch2?.tool === "write");

  // Dos ediciones a la vez al mismo archivo (mismo proceso): las dos quedan.
  writeFileSync(file, "a\nb\nc\n");
  await read("notas.md");
  await Promise.all([
    run("edit", { path: "notas.md", edits: [{ oldText: "a", newText: "A" }] }),
    run("edit", { path: "notas.md", edits: [{ oldText: "c", newText: "C" }] }),
  ]);
  check("dos ediciones a la vez al mismo archivo: ninguna se pierde", text() === "A\nb\nC\n");

  // Sin Pilas (smoke, Pi a mano): no pide turnos ni consulta.
  delete process.env.PILAS_TURNS;
  calls.length = 0;
  await run("edit", { path: "notas.md", edits: [{ oldText: "b", newText: "B" }] });
  check("sin Pilas edita sin pedir turnos", calls.length === 0 && text() === "A\nB\nC\n");
  process.env.PILAS_TURNS = "1";

  // git: no descartar cambios sin aceptar de otra tarea en el repositorio.
  guardRuntime().setMode("seguro", false);
  query = () => [{ title: "Tarea A", files: [join(dir, "notas.md")] }];
  const bash = (command: string) => h.tool_call({ toolName: "bash", input: { command } }, ctx);
  const b1 = await bash("git checkout -- .");
  check("git checkout -- . se frena si otra tarea tiene cambios", b1?.block === true && /Tarea A/.test(b1.reason) && /notas\.md/.test(b1.reason));
  check("git stash también", (await bash("git stash"))?.block === true);
  check("restaurar un archivo de otra tarea también", (await bash("git restore notas.md"))?.block === true);
  check("restaurar solo archivos propios sí pasa (con el permiso de siempre)", (await bash("git restore mio.ts")) === undefined);
  query = () => [];
  check("sin cambios de otras tareas, git sigue como siempre", (await bash("git checkout -- .")) === undefined);
  calls.length = 0;
  await bash("git status && npm test");
  check("un comando que no descarta no consulta a Pilas", !calls.some((c) => c.title === "pilas:consulta"));

  // Una Pilas de antes (sin PILAS_CHANGES_DIR): ni turnos de archivo ni consultas (la consulta le
  // llegaría al usuario como pregunta).
  delete process.env.PILAS_CHANGES_DIR;
  calls.length = 0;
  query = () => [{ title: "Tarea A", files: [join(dir, "notas.md")] }];
  await run("edit", { path: "notas.md", edits: [{ oldText: "B", newText: "b" }] });
  await bash("git checkout -- .");
  check("con una Pilas de antes no pide turnos de archivo ni consulta", calls.length === 0 && text() === "A\nb\nC\n");
  process.env.PILAS_CHANGES_DIR = copies;

  check("líneas: cambiar una = +1 −1; archivo nuevo de 2 = +2", same(lineDelta("a\nb\n", "a\nB\n"), { added: 1, removed: 1 }) && same(lineDelta("", "x\ny\n"), { added: 2, removed: 0 }));
  guardRuntime().setMode(prevMode, false);
  delete process.env.PILAS_TURNS;
  delete process.env.PILAS_CHANGES_DIR;
  rmSync(dir, { recursive: true, force: true });
}

// 7. Agentes de «Solo mirar» (Equipo): su permiso manda en sus subagentes, sin preguntar.
{
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync: rm } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: j } = await import("node:path");
  const dir = mkdtempSync(j(tmpdir(), "pilas-agente-"));
  mkdirSync(j(dir, ".git"));
  mkdirSync(j(dir, ".pi", "agents"), { recursive: true });
  writeFileSync(j(dir, ".pi", "agents", "revisor.md"), '---\nname: revisor\ndisplay_name: "Revisor"\npilas_permisos: mirar\n---\nRevisa.\n');
  writeFileSync(j(dir, ".pi", "agents", "editor.md"), "---\nname: editor\npilas_permisos: editar\n---\nEdita.\n");
  const h: Record<string, Function> = {};
  guard({ on: onto(h), registerTool: () => undefined, getAllTools: () => [] } as any);
  let asked = 0;
  guardRuntime().ask = (async () => ((asked++), "once")) as any;
  const sub = (type: string) => ({ hasUI: false, cwd: dir, sessionManager: { getSessionName: () => `${type}#ab12` } });
  const call = (type: string, toolName: string, input: any) => h.tool_call({ toolName, input }, sub(type));
  const w = await call("revisor", "bash", { command: "rm -rf build" });
  check("agente de solo mirar: un comando que escribe se niega sin preguntar", w?.block === true && /solo puede mirar/.test(w.reason) && asked === 0);
  check("agente de solo mirar: git diff sí pasa", (await call("revisor", "bash", { command: "git diff" })) === undefined);
  const e = await call("revisor", "write", { path: "x.txt", content: "x" });
  check("agente de solo mirar: escribir un archivo se niega", e?.block === true);
  check("otro agente (editar) sigue el modo de la tarea", (await call("editor", "bash", { command: "npm test" })) === undefined);
  // El agente como quien hace la tarea (sesión principal, PILAS_AGENT_PERM ya resuelto): su permiso manda.
  process.env.PILAS_AGENT_PERM = "mirar";
  const main = await h.tool_call({ toolName: "bash", input: { command: "rm -rf build" } }, { hasUI: true, cwd: dir, sessionManager: { getSessionName: () => "Tarea" } });
  check("agente de solo mirar como quien hace la tarea: niega sin preguntar", main?.block === true && /solo puede mirar/.test(main.reason) && asked === 0);
  // …y también en los subagentes que lance, aunque su tipo (editor) sí pueda editar.
  check("sus subagentes heredan «Solo mirar» (gana el más estricto)", (await call("editor", "write", { path: "x.txt", content: "x" }))?.block === true);
  delete process.env.PILAS_AGENT_PERM;
  delete (guardRuntime() as any).ask; // vuelve el de verdad
  rm(dir, { recursive: true, force: true });
}

// Lo de Pilas no se cambia desde otro proyecto, ni en «Sin preguntar» ni en un subagente (lib/propio.ts), y las
// instrucciones de las carpetas de arriba no entran (lib/claude-config.ts).
{
  const { mkdirSync: mk, mkdtempSync: tmp, realpathSync: rp, rmSync: rm, writeFileSync: wf } = await import("node:fs");
  const { join: j } = await import("node:path");
  const base = rp(tmp(j((await import("node:os")).tmpdir(), "pilas-propio-g-")));
  const [pilas, tienda] = [j(base, "pilas"), j(base, "tienda")];
  for (const d of [j(pilas, ".git"), j(pilas, "src-tauri"), j(tienda, ".git")]) mk(d, { recursive: true });
  wf(j(pilas, "src-tauri", "tauri.conf.json"), JSON.stringify({ identifier: "com.efeemece.pilas" }));
  const before = { cwd: process.cwd(), mode: guardRuntime().mode };
  guardRuntime().setMode("auto", false);
  const h: Record<string, Function> = {};
  guard({ on: onto(h), registerTool: () => undefined, getAllTools: () => [] } as any);
  const ctx = (cwd: string, hasUI = true) => ({ hasUI, ui: { setWidget: () => undefined }, cwd, sessionManager: { getSessionName: () => "general-purpose#1" } });
  const sh = (command: string, c: any) => h.tool_call({ toolName: "bash", input: { command } }, c);
  const touch = `echo x >> "${pilas.replace(/\\/g, "/")}/README.md"`;
  process.chdir(tienda);
  const a = await sh(touch, ctx(tienda));
  check("«Sin preguntar» desde otro proyecto: no cambia el código de Pilas, y dice qué hacer", a?.block === true && /proyecto de Pilas/.test(a.reason) && /qué opciones tiene/.test(a.reason));
  check("un subagente tampoco", (await sh(touch, ctx(tienda, false)))?.block === true);
  check("leerlo sí", (await sh(`git -C "${pilas.replace(/\\/g, "/")}" log --oneline`, ctx(tienda))) === undefined);
  process.chdir(pilas);
  check("desde su proyecto sí", (await sh(touch, ctx(pilas))) === undefined);
  const o = { contextFiles: [{ path: j(base, "CLAUDE.md"), content: "de arriba" }, { path: j(tienda, "CLAUDE.md"), content: "suyo" }], toolSnippets: {}, toolGuidelines: {} };
  await h.before_agent_start({ systemPromptOptions: o, systemPrompt: "" }, ctx(tienda));
  check("solo entran las instrucciones del proyecto", o.contextFiles.length === 1 && o.contextFiles[0].content === "suyo");
  process.chdir(before.cwd);
  guardRuntime().setMode(before.mode, false);
  rm(base, { recursive: true, force: true });
}

// Permisos sin vencimiento: una pregunta compartida se retira solo cuando ya nadie la espera, y la tarjeta se cierra.
{
  const rt = guardRuntime();
  const asked: { gone: AbortSignal; answer: (d: "once" | "deny") => void }[] = [];
  const before = rt.asker;
  rt.asker = (_req, gone) => new Promise((r) => asked.push({ gone, answer: r }));
  const req = { who: "x", reason: "borrar", detail: "rm -rf build", key: "k-espera", tool: "bash" };
  const [a, b] = [new AbortController(), new AbortController()];
  const pa = rt.ask(req, undefined, a.signal);
  const pb = rt.ask(req, undefined, b.signal);
  check("dos que piden lo mismo comparten una pregunta", asked.length === 1);
  a.abort();
  check("el que se fue recibe «no»", (await pa) === "deny");
  check("y la pregunta sigue abierta para el otro", !asked[0].gone.aborted);
  asked[0].answer("once");
  check("al contestar, el otro sigue", (await pb) === "once");
  const c = new AbortController();
  const pc = rt.ask(req, undefined, c.signal);
  c.abort();
  check("si se va el único que esperaba, la pregunta se retira", (await pc) === "deny" && asked[1].gone.aborted);
  const pd = rt.ask(req);
  check("y volver a pedirlo pregunta otra vez (no se cuelga de la vieja)", asked.length === 3);
  asked[2].answer("once");
  check("sin señal también se contesta", (await pd) === "once");

  // La extensión de Pi: sin tope de tiempo, y al abandonarse cierra su tarjeta por título.
  const h: Record<string, Function> = {};
  (await import("../extensions/permissions.ts")).default({ on: onto(h), registerCommand: () => undefined } as any);
  const widgets: [string, string[] | undefined][] = [];
  let opts: any;
  const ui = {
    select: (_t: string, _o: string[], o: any) => ((opts = o), new Promise((r) => o.signal.addEventListener("abort", () => r(undefined)))),
    setWidget: (k: string, l: string[] | undefined) => void widgets.push([k, l]),
    notify: () => undefined,
  };
  await h.session_start({}, { ui });
  const e = new AbortController();
  const pe = rt.ask(req, undefined, e.signal);
  await sleep(20);
  check("el permiso de Pi no lleva tope de tiempo", opts && opts.timeout === undefined);
  e.abort();
  await pe;
  await sleep(20);
  const closed = widgets.find(([k]) => k === "pilas:dialogo");
  check("detenida: su tarjeta se cierra", !!closed && JSON.parse(closed[1]![0]).closedTitle === "🔐 x quiere borrar:\nrm -rf build");
  rt.asker = before;
}

console.log(fail ? `\n${fail} fallas` : "\ntodo OK");
process.exit(fail ? 1 : 0);
