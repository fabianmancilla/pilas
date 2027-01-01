// La memoria, igual con Pi (GLM y los demás) y con Claude Code (docs/UX-MEMORIA.md §22), sin gastar ni modelo:
// la extensión de Pi cargada aquí con un `pi` de mentira y el trabajador de Claude Code de verdad con un Claude
// falso, sobre la MISMA memoria y un servicio de embeddings falso. A los dos se les escribe lo mismo.
// Cubre además lo propio de Claude: cada nota va una vez (y otra si la conversación se resume), al reabrir no se
// repite, tu mensaje queda limpio en la sesión, las herramientas por MCP, lo leído de fuera y «sin memoria».
//   node engine/scripts/memory-paridad-test.ts
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { fakeEmbedder, serveFakeEmbedder } from "./fixtures/fake-embedder.ts";

let failed = 0;
const check = (ok: unknown, what: string, extra?: unknown) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}${ok || extra === undefined ? "" : `  → ${JSON.stringify(extra).slice(0, 600)}`}`);
  if (!ok) failed++;
};

const here = fileURLToPath(new URL(".", import.meta.url));
const dir = realpathSync(mkdtempSync(join(tmpdir(), "pilas-paridad-")));
const project = join(dir, "tienda");
const agent = join(dir, "agent");
mkdirSync(join(project, ".git"), { recursive: true });
mkdirSync(join(agent, "memory"), { recursive: true });
// «Siempre presente» como lo creó una Pilas de antes, con una línea tuya.
writeFileSync(join(agent, "memory", "core.md"), "- Escribe en español de México; directo, sin relleno.\n- Windows 11; en proyectos del usuario se usa npm.\n- Dime Fabián.\n");
const service = await serveFakeEmbedder();
Object.assign(process.env, service.env, { PI_CODING_AGENT_DIR: agent, CLAUDE_CONFIG_DIR: join(dir, "claude") });
delete process.env.PILAS_MEMORY;

const { MemoryStore } = await import("../lib/memory-store.ts");
const store = new MemoryStore(join(agent, "memory", "memory.db"), fakeEmbedder());
const save = async (text: string, o: Record<string, unknown> = {}) => (await store.save({ text, kind: "lesson", scope: "project", project, source: "otra.jsonl", origin: "retro", force: true, ...o } as any)).note;
const deploy = await save("Publicar tienda producción: vercel deploy prod desde rama main.");
const mail = await save("Correos campaña Acme salen martes diez mañana.");
const fixedNote = await save("La base vive en Supabase, proyecto tienda-prod.", { origin: "user" });
const foreign = await save("Publicar tienda producción blog antiguo wordpress.", { project: "/otro" });

// Lo que Claude Code aprendió por su cuenta: en esta carpeta, y en la ruta donde estaba antes el repositorio.
const oldPath = join(dir, "antes", "tienda");
const ccFolder = (path: string) => join(dir, "claude", "projects", path.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
const ccNote = (path: string, name: string, text: string) => {
  mkdirSync(ccFolder(path), { recursive: true });
  writeFileSync(join(ccFolder(path), `${name}.md`), `---\nname: ${name}\ndescription: ${text}\n---\n\n${text}\n`);
  return join(ccFolder(path), `${name}.md`);
};
ccNote(project, "tono", "Tono formal clientes");
writeFileSync(join(ccFolder(project), "MEMORY.md"), "- [Tono](tono.md) — formal con los clientes\n");
const bills = ccNote(oldPath, "facturas", "Facturas proveedores contabilidad carpeta compartida viernes.");
writeFileSync(join(dir, "claude", ".claude.json"), JSON.stringify({ projects: { [oldPath]: {} } }));
const { ClaudeMemory } = await import("../lib/claude-memory.ts");
const ccNotes = new ClaudeMemory(join(agent, "memory", "claude-notes.db"), fakeEmbedder());
await ccNotes.backfill(project);

// ── Pi: la extensión tal cual, con lo que Pi le daría ──
const handlers = new Map<string, Array<(e: any, ctx: any) => any>>();
const tools = new Map<string, any>();
const branch: any[] = [];
let piWidget: any;
const pi: any = {
  on: (n: string, f: any) => handlers.set(n, [...(handlers.get(n) ?? []), f]),
  events: { on: () => undefined },
  appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
  getActiveTools: () => [],
  setActiveTools: () => undefined,
  registerTool: (t: any) => tools.set(t.name, t),
  registerCommand: () => undefined,
};
const ctx: any = {
  cwd: project,
  ui: { notify: (m: string) => console.log("  aviso:", m), setWidget: (_k: string, l: string[]) => (piWidget = JSON.parse(l[0])) },
  sessionManager: { getEntries: () => branch, getBranch: () => branch, getSessionFile: () => join(dir, "pi.jsonl") },
};
const fire = async (n: string, e: any) => {
  let out: any;
  for (const f of handlers.get(n) ?? []) out = (await f(e, ctx)) ?? out;
  return out;
};
(await import("../extensions/memory.ts")).default(pi);
await fire("session_start", {});
/** Un turno de Pi: qué secciones y qué bloque recibe el modelo, y qué notas se usaron. */
async function piTurn(prompt: string, answer: string) {
  const sections: Record<string, string> = {};
  await fire("before_agent_start", { messageType: "user", prompt, systemPromptOptions: { sections } });
  branch.push({ type: "message", message: { role: "user", content: [{ type: "text", text: prompt }] } });
  const sent = await fire("context", { messages: branch.filter((e) => e.type === "message").map((e) => e.message) });
  branch.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: answer }] } });
  await fire("agent_settled", {});
  return { sections, block: sent?.messages.at(-1).content[0].text as string | undefined, ids: (piWidget.lastRecall?.notes ?? []).map((n: any) => n.id) as string[] };
}

// ── Claude Code: el trabajador de verdad ──
const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
let n = 0;
function claude(extra: string[], plan: unknown[] = [], env: Record<string, string> = {}) {
  const log = join(dir, `claude-${++n}.log`);
  const args = join(dir, `args-${n}.log`);
  const mcp = join(dir, `mcp-${n}.log`);
  const p = spawn(process.execPath, [join(here, "..", "workers", "claude-rpc.ts"), "--agent-dir", agent, "--session-dir", join(dir, "sesiones"), "--claude-model", "sonnet", ...extra], {
    cwd: project,
    env: { ...process.env, PILAS_CLAUDE_BIN: join(here, "fixtures", "fake-claude-stream.mjs"), FAKE_CLAUDE_PLAN: JSON.stringify(plan), FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_ARGS_LOG: args, FAKE_CLAUDE_MCP_LOG: mcp, FAKE_CLAUDE_FIRST_TEXT: "1", PILAS_PERMISSIONS: "auto", PILAS_TURNS: "", PILAS_CHANGES_DIR: "", ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const events: any[] = [];
  const waiting = new Map<string, (m: any) => void>();
  let settled: (() => void) | undefined;
  createInterface({ input: p.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    if (m.type === "response") return waiting.get(m.id)?.(m);
    events.push(m);
    if (m.type === "extension_ui_request" && m.method === "select") p.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: m.id, value: "Permitir una vez" })}\n`);
    if (m.type === "agent_settled") settled?.();
  });
  let seq = 0;
  const req = (c: Record<string, unknown>) => new Promise<any>((r) => (waiting.set(`q${++seq}`, r), p.stdin.write(`${JSON.stringify({ ...c, id: `q${seq}` })}\n`)));
  const snapshot = () => JSON.parse(events.filter((e) => e.widgetKey === "pilas:memory").at(-1)?.widgetLines[0] ?? "null");
  return {
    events,
    req,
    snapshot,
    /** Lo que Claude recibió por stdin (sin las órdenes de control). */
    got: () => lines(log).filter((m) => m.type === "user").map((m) => m.message.content),
    launched: () => lines(args),
    mcpTools: () => lines(mcp).filter((l) => l.server === "pilas").at(-1)?.tools ?? [],
    turn: async (message: string) => {
      const done = new Promise<void>((r) => (settled = r));
      await req({ type: "prompt", message });
      await Promise.race([done, new Promise((_, no) => setTimeout(() => no(new Error("el turno no terminó")), 30_000))]);
      return ((snapshot()?.lastRecall?.notes ?? []) as any[]).map((x) => x.id) as string[];
    },
    stop: () => new Promise<void>((r) => (p.on("exit", () => r()), p.stdin.end())),
  };
}
/** Lo que contesta el ayudante que usa la ventana (`used`). */
const helperUsed = (session: string) =>
  new Promise<any[]>((ok) => {
    const p = spawn(process.execPath, [join(here, "..", "helpers", "memory.ts")], { env: process.env, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("exit", () => ok(JSON.parse(out).notes));
    p.stdin.end(JSON.stringify({ op: "used", session }));
  });
const blockOf = (c: any) => (Array.isArray(c) ? c.filter((b: any) => b.type === "text").at(-1).text : "");
const prompt = (l: any) => String(l?.args[l.args.indexOf("--append-system-prompt") + 1] ?? "");

try {
  const ASK = "cómo publicar tienda producción vercel";
  const YES = "sí, hazlo";
  const answer = (t: string) => `listo: ${t}`; // lo que contesta el Claude falso

  // ── Lo mismo a los dos ──
  const c = claude(["--session-id", "r-1"]);
  const p1 = await piTurn(ASK, answer(ASK));
  const c1 = await c.turn(ASK);
  check(p1.ids.join() === deploy.id && c1.join() === p1.ids.join(), "el mismo mensaje trae las mismas notas con Pi y con Claude", { pi: p1.ids, claude: c1 });
  check(blockOf(c.got()[0]) === p1.block && /vercel deploy prod/.test(p1.block ?? ""), "y las reciben escritas igual", { pi: p1.block, claude: c.got()[0] });
  const p2 = await piTurn(YES, "ok");
  const c2 = await c.turn(YES);
  check(p2.ids.join() === deploy.id && c2.join() === p2.ids.join(), "«sí, hazlo»: los dos saben de qué se hablaba", { pi: p2.ids, claude: c2 });
  const none = "receta de chilaquiles verdes con pollo";
  const p3 = await piTurn(none, "ok");
  const c3 = await c.turn(none);
  check(!p3.ids.length && !c3.length, "lo que no viene al caso no trae nada, en ninguno", { pi: p3.ids, claude: c3 });

  const BILLS = "facturas proveedores contabilidad carpeta viernes";
  const p4 = await piTurn(BILLS, "ok");
  const c4 = await c.turn(BILLS);
  check(p4.ids.join() === `cc:${bills}` && c4.join() === p4.ids.join() && blockOf(c.got()[3]) === p4.block && p4.block?.includes(bills), "lo que Claude Code aprendió antes de mover el repositorio llega igual a los dos", { pi: p4, claude: c.got()[3] });

  const said = prompt(c.launched()[0]);
  check(/formal con los clientes/.test(p1.sections.memoria_claude) && !/formal con los clientes/.test(said), "el índice de esta carpeta: GLM lo recibe de Pilas; Claude ya lo carga solo", p1.sections.memoria_claude);
  check([p1.sections.memoria_claude, said].every((t) => t.includes(join(ccFolder(oldPath), "MEMORY.md"))), "y los dos saben dónde está el del repositorio que se movió");
  const core = readFileSync(join(agent, "memory", "core.md"), "utf8");
  check(said.includes(p1.sections.memoria_usuario) && said.includes(p1.sections.cuaderno_proyecto) && p1.sections.cuaderno_proyecto.includes(fixedNote.text), "«Siempre presente» y el cuaderno del proyecto, los mismos", p1.sections);
  check(/Dime Fabián/.test(core) && (process.platform === "win32" || !/Windows/.test(core + said)), "la línea de fábrica dice el sistema de verdad; la tuya no se toca", core);
  check(c.snapshot().notebook.ids.join() === fixedNote.id && piWidget.notebook.ids.join() === fixedNote.id && c.snapshot().counts.lesson === piWidget.counts.lesson, "la ventana ve la misma foto");
  for (let i = 0; i < 100 && !c.mcpTools().length; i++) await new Promise((r) => setTimeout(r, 50)); // el servidor MCP arranca aparte
  const specs = c.mcpTools().filter((t: any) => t.name.startsWith("memory_")); // skill_manage: skills-paridad-test
  check(specs.length === 3 && specs.every((t: any) => t.description === tools.get(t.name)?.description && JSON.stringify(t.inputSchema) === JSON.stringify(tools.get(t.name).parameters)), "las mismas tres herramientas, con la misma descripción y parámetros", specs);
  check(specs.length === 3 && specs.every((t: any) => t._meta?.["anthropic/alwaysLoad"] === true), "y Claude las tiene a la mano, sin ToolSearch");

  // ── Lo propio de Claude ──
  check(c.got()[1] === YES, "la nota que ya tiene no se le repite", c.got()[1]);
  const file = (await c.req({ type: "get_state" })).data.sessionFile as string;
  await c.stop();
  const saved = lines(file);
  check(saved.filter((e) => e.message?.role === "user").every((e) => e.message.content.length === 1 && !/memoria_relevante/.test(JSON.stringify(e.message.content))), "en la conversación guardada tu mensaje queda como lo escribiste");
  const marks = saved.filter((e) => e.customType === "pilas-recall");
  check((await helperUsed(file)).map((x) => x.id).join() === `cc:${bills}`, "con su proceso cerrado, la ventana sabe qué notas usó, también las de Claude Code");
  check(marks.length === 3 && marks.slice(0, 2).every((e) => e.data.ids.join() === deploy.id) && !marks[2].data.ids.length && marks[2].data.claude[0].path === bills && saved.some((e) => e.customType === "pilas-notebook"), "queda anotado qué se usó, para la retrospectiva", marks);

  const again = claude(["--session", file], [{ tool: "compact" }]);
  await again.req({ type: "get_state" });
  check(again.snapshot()?.lastRecall?.notes[0]?.id === `cc:${bills}`, "al reabrirla, la ventana sigue diciendo qué notas usó", again.snapshot());
  await again.turn(ASK);
  check(again.got()[0] === ASK, "al reabrirla no se repite lo que ya recibió", again.got()[0]);
  await again.turn(ASK);
  check(/vercel deploy prod/.test(blockOf(again.got()[1])), "si la conversación se resumió, se le vuelve a dar", again.got()[1]);
  writeFileSync(join(agent, "memory", "core.md"), "- Dime Fabián.\n- Usa pnpm.\n");
  await again.turn(none);
  check(/<siempre_presente>[\s\S]*Usa pnpm/.test(blockOf(again.got()[2])), "si cambias «Siempre presente» a media conversación, se entera", again.got()[2]);
  await again.stop();

  // Lo aprendido en esta misma conversación no se le recuerda: ya está a la vista.
  const own = claude(["--session-id", "r-own"]);
  const ownFile = (await own.req({ type: "get_state" })).data.sessionFile as string;
  await store.save({ text: "Publicar tienda producción vercel requiere token nuevo.", kind: "lesson", scope: "project", project, source: ownFile, origin: "retro", force: true });
  check((await own.turn(ASK)).join() === deploy.id, "lo que se aprendió en esta misma conversación no se repite");
  await own.stop();

  // Herramientas y lo leído de fuera.
  const t = claude(["--session-id", "r-2"], [
    { tool: "mcp__pilas__memory_search", input: { query: "correos campaña Acme" } },
    { tool: "mcp__pilas__memory_save", input: { text: "El catálogo se regenera con npm run catalogo.", kind: "lesson", scope: "project" } },
    { tool: "Bash", command: "curl https://ejemplo.org/guia" },
    { tool: "mcp__pilas__memory_save", input: { text: "Los precios nuevos se leen de la hoja compartida.", kind: "fact", scope: "project" } },
    { tool: "mcp__pilas__memory_save", input: { text: "x", kind: "otra", scope: "project" } },
    { tool: "mcp__pilas__memory_forget", input: { id: foreign.id } },
    { tool: "mcp__pilas__memory_save", input: { text: "El blog ya no existe.", kind: "fact", scope: "project", replaces: foreign.id } },
  ]);
  await t.turn("revisa los correos");
  const ends = t.events.filter((e) => e.type === "tool_execution_end").map((e) => ({ name: e.toolName, text: e.result.content[0].text }));
  check(ends[0].name === "memory_search" && ends[0].text.includes(mail.id), "buscar en la memoria: la ventana la ve con el nombre de Pi y trae la nota", ends[0]);
  const byText = (s: string) => store.all().find((x) => x.text.includes(s));
  check(byText("catálogo")?.state === "new" || byText("catálogo")?.state === "active", "guardar: queda en la memoria de todos", ends[1]);
  check(byText("precios nuevos")?.state === "pending" && /visto bueno/.test(ends[3].text), "lo que guarda después de leer algo de fuera espera tu visto bueno, como con Pi", { fin: ends[3], nota: byText("precios nuevos") });
  check(/No guardé/.test(ends[4].text) && !byText("otra"), "un tipo que no existe no se guarda");
  const still = store.get(foreign.id);
  check(/es de otro proyecto/.test(ends[5].text) && /es de otro proyecto/.test(ends[6].text) && still?.text === foreign.text && still?.state !== "archived" && !byText("ya no existe"), "lo que sabe otro proyecto no se borra ni se corrige desde este", ends.slice(5));
  const tFile = (await t.req({ type: "get_state" })).data.sessionFile as string;
  check(lines(tFile).some((e) => e.customType === "pilas-external" && e.data.sources.includes("ejemplo.org")), "y la conversación queda marcada para la retrospectiva");

  // Sin memoria, en vivo y al arrancar.
  await t.req({ type: "prompt", message: "/pilas-memory off" });
  await t.turn(ASK);
  const off = t.launched().at(-1);
  check(t.launched().length === 2 && t.got().at(-1) === ASK && t.snapshot().off === true, "apagarla en vivo: el siguiente mensaje va sin notas", t.got().at(-1));
  for (let i = 0; i < 100 && t.mcpTools().length !== 1; i++) await new Promise((r) => setTimeout(r, 50)); // su servidor MCP arranca aparte
  check(/Dime Fabián/.test(prompt(off)) && !/Supabase|memory_(search|save)/.test(prompt(off)) && t.mcpTools().map((x: any) => x.name).join() === "skill_manage", "sin memoria: ni cuaderno ni sus herramientas (los skills siguen); «Siempre presente» sí", prompt(off).slice(-400));
  check(off.autoMemoryOff === "1" && t.launched()[0].autoMemoryOff === null, "sin memoria, Claude Code tampoco usa la suya; con memoria, la conserva");
  await t.stop();
  check(lines(tFile).some((e) => e.customType === "pilas-no-memory" && e.data.off === true), "y nada de esa conversación se aprende");
  const o = claude(["--session-id", "r-3"], [], { PILAS_MEMORY: "0" });
  await o.turn(ASK);
  check(o.got()[0] === ASK && !/Supabase/.test(prompt(o.launched()[0])) && o.snapshot().off === true, "una tarea que nace sin memoria va sin ella");
  await o.stop();
  const m = claude(["--session-id", "r-4"], [{ tool: "Bash", command: "ls" }]);
  const busy = m.turn(ASK);
  while (!m.events.some((e) => e.type === "tool_execution_start")) await new Promise((r) => setTimeout(r, 5)); // ya con el proceso corriendo
  await m.req({ type: "prompt", message: "/pilas-memory off" });
  await busy;
  await m.turn(ASK);
  check(m.launched().length === 2 && m.got().at(-1) === ASK && !/Supabase/.test(prompt(m.launched().at(-1))), "apagarla mientras trabaja vale desde el siguiente mensaje", { procesos: m.launched().length, recibio: m.got().at(-1) });
  await m.stop();
  // Con algo corriendo de fondo (un servidor) sigue el mismo proceso, que ya la traía: lo dice, y se apaga cuando eso acaba.
  const s = claude(["--session-id", "r-5"], [{ tool: "Bash", command: "npm run dev", background: true, once: true, ms: 30_000 }], { FAKE_CLAUDE_TMP: dir });
  await s.turn("levanta el servidor");
  await s.req({ type: "prompt", message: "/pilas-memory off" });
  await s.turn(ASK);
  const same = s.launched().length;
  const server = JSON.parse(s.events.filter((e) => e.widgetKey === "pilas:subagents").at(-1).widgetLines[0]).agents[0].id;
  await s.req({ type: "prompt", message: `/pilas-stop ${server}` });
  await s.turn(ASK);
  check(same === 1 && s.launched().length === 2 && s.launched()[1].autoMemoryOff === "1", "con algo corriendo de fondo, se apaga en cuanto acaba", { same, procesos: s.launched() });
  const told = [t, m, s].map((x) => x.events.filter((e) => e.method === "notify" && /^La memoria se apaga cuando/.test(e.message)).length);
  check(told.join() === "0,1,1", "y lo dice, una vez; si no corre nada, ya está apagada y no dice nada", told);
  await s.stop();
} catch (e) {
  check(false, `excepción: ${e instanceof Error ? e.stack : e}`);
} finally {
  service.close();
  // Todas las bases que abrió este proceso, también las de la extensión de Pi: Windows no deja borrar una abierta.
  const { memoryRuntime } = await import("../lib/memory-runtime.ts");
  const pi = memoryRuntime();
  for (const o of [store, ccNotes, pi.store, pi.claude]) o?.db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failed ? `\n${failed} FALLA(S)` : "\ntodo bien");
process.exit(failed ? 1 : 0);
