// Operar Pilas desde el chat (rutinas, tareas y proyectos), igual con los tres motores y sin gastar: la extensión de
// Pi y los trabajadores de verdad de Claude Code y de Codex, con sus CLI falsos y una Pilas falsa que contesta las
// consultas. Lo que decide Pilas (alcance, qué se confirma) se prueba en src-tauri/src/operate.rs.
//   node engine/scripts/operar-test.ts
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

let failed = 0;
const check = (ok: unknown, what: string, extra?: unknown) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}${ok || extra === undefined ? "" : `  → ${JSON.stringify(extra).slice(0, 900)}`}`);
  if (!ok) failed++;
};

const here = fileURLToPath(new URL(".", import.meta.url));
const dir = realpathSync(mkdtempSync(join(tmpdir(), "pilas-operar-")));
const project = join(dir, "tienda");
const agent = join(dir, "agent");
mkdirSync(join(project, ".git"), { recursive: true });
mkdirSync(agent, { recursive: true });
for (const k of ["PILAS_UNATTENDED", "PILAS_ALLOWED", "PILAS_PERMISSIONS", "PILAS_OPERATE"]) delete process.env[k];
Object.assign(process.env, { PI_CODING_AGENT_DIR: agent, CLAUDE_CONFIG_DIR: join(dir, "claude"), PILAS_MODELS_DIR: join(dir, "sin-modelos"), PILAS_MEMORY: "0", PILAS_RUN_ID: "r-1", PILAS_TELEGRAM: "1", PILAS_TURNS: "1", PILAS_CHANGES_DIR: join(dir, "cambios") });

const { askOptions, askTitle, decisionOf, GuardRuntime } = await import("../lib/guard-runtime.ts");
const { OPERATE_SPECS, OPERATE_TOOLS, operateEnabled, runOperate } = await import("../lib/operar.ts");
const { setTurnUI } = await import("../lib/turns.ts");
type Query = { kind: string; tool: string; args: any; mode: string; go?: boolean };

/** Una Pilas de mentira: anota cada consulta y contesta como operate.rs. */
function pilas() {
  const asked: Query[] = [];
  return {
    asked,
    answer(q: Query) {
      if (q.kind !== "operar") return null;
      asked.push(q);
      if (q.args.action === "list") return { text: "No hay rutinas." };
      if (q.args.title === "ajena") return { error: "Desde esta conversación solo se maneja lo del proyecto «Tienda»." };
      if (q.go) return { text: `Hecho: [${q.args.title}](pilas://rutina/rt-1)` };
      if (q.tool === "telegram_send") return { ask: { key: "telegram:mandar", reason: "mandarte «r.pdf» por Telegram", detail: "/x/r.pdf" }, always: q.args.files?.[0] === ".env" };
      const always = q.tool === "routine_manage";
      return { ask: { key: always ? "rutina:crear" : "tarea:crear", reason: `crear «${q.args.title}»`, detail: `Cuándo: ${q.args.when ?? "—"}` }, always };
    },
  };
}

// ─────────── 1. Cuándo se pregunta y cuándo se hace ───────────
{
  const run = async (tool: any, args: any, o: { mode?: string; say?: string; unattended?: boolean; allowed?: string[] } = {}) => {
    const p = pilas();
    setTurnUI({ input: async (_t, q) => JSON.stringify(p.answer(JSON.parse(q!))), setWidget: () => undefined });
    if (o.unattended) Object.assign(process.env, { PILAS_UNATTENDED: "1", PILAS_ALLOWED: JSON.stringify(o.allowed ?? []) });
    const rt = new GuardRuntime();
    delete process.env.PILAS_UNATTENDED;
    delete process.env.PILAS_ALLOWED;
    rt.setMode((o.mode ?? "auto") as any, false);
    const titles: string[] = [];
    const denied: string[] = [];
    rt.onDenied = (r) => denied.push(r.key);
    let options: string[] = [];
    rt.asker = async (r) => (titles.push(askTitle(r)), (options = askOptions(r)), decisionOf(o.say ?? "Permitir una vez"));
    return { p, rt, titles, denied, again: (a: any) => runOperate(tool, a, rt, "Pilas"), r: await runOperate(tool, args, rt, "Pilas"), options: () => options };
  };
  const rutina = { action: "create", title: "Pendientes", when: "cada lunes a las 9" };

  const a = await run("routine_manage", rutina);
  check(a.titles.length === 1 && a.titles[0] === "🔐 Pilas quiere crear «Pendientes»:\nCuándo: cada lunes a las 9", "una rutina se confirma aun con «Sin preguntar», con lo que va a hacer", a.titles);
  check(JSON.stringify(a.options()) === JSON.stringify(["Permitir una vez", "Rechazar"]), "sin «en esta sesión»: es el sí a esto", a.options());
  check(!a.r.isError && a.r.text.includes("pilas://rutina/rt-1") && a.p.asked.map((q) => q.go === true).join() === "false,true" && a.p.asked[0].mode === "auto", "y con el sí se hace, una vez", a);
  await a.again(rutina);
  check(a.titles.length === 2, "pedirla otra vez vuelve a preguntar");

  const no = await run("routine_manage", rutina, { say: "Rechazar" });
  check(no.r.isError && /dijo que no/.test(no.r.text) && no.p.asked.length === 1, "con el no, no se hace nada", no.r);
  const t = await run("task_manage", { action: "create", title: "Fotos" });
  check(!t.titles.length && !t.r.isError && t.p.asked.length === 2, "una tarea se crea directo", t.titles);
  for (const mode of ["estricto", "mirar"]) check((await run("task_manage", { action: "create", title: "Fotos" }, { mode })).titles.length === 1, `en «${mode}» también se pregunta por una tarea`);
  for (const mode of ["auto", "seguro", "estricto", "mirar"]) {
    const l = await run("routine_manage", { action: "list" }, { mode });
    check(!l.titles.length && l.r.text === "No hay rutinas." && l.p.asked.length === 1, `ver no pregunta (${mode})`);
  }
  const fuera = await run("task_manage", { action: "create", title: "ajena" });
  check(fuera.r.isError && /solo se maneja/.test(fuera.r.text) && !fuera.titles.length, "lo que Pilas no permite no llega a preguntarse", fuera.r);

  const sola = await run("routine_manage", rutina, { unattended: true });
  check(sola.r.isError && /sin supervisión/.test(sola.r.text) && sola.denied.join() === "rutina:crear" && !sola.titles.length && sola.p.asked.length === 1, "en una rutina nadie contesta: queda pendiente, con una clave que se puede permitir", sola);
  check(!(await run("routine_manage", rutina, { unattended: true, allowed: ["rutina:crear"] })).r.isError, "«Permitir y repetir» la deja");

  // A tu propio Telegram: no cambia nada, así que solo pregunta en «estricto» o si trae llaves.
  for (const [mode, n] of [["auto", 0], ["seguro", 0], ["mirar", 0], ["estricto", 1]] as const) {
    const m = await run("telegram_send", { files: ["r.pdf"] }, { mode });
    check(m.titles.length === n && !m.r.isError && m.p.asked.length === 2, `mandar por Telegram en «${mode}»: ${n ? "pregunta" : "directo"}`, m.titles);
  }
  check((await run("telegram_send", { files: [".env"] })).titles.length === 1, "un archivo con llaves se confirma aun con «Sin preguntar»");
  check(!(await run("telegram_send", { files: ["r.pdf"] }, { unattended: true, mode: "mirar" })).r.isError, "una rutina de «solo mirar» entrega su reporte");

  setTurnUI(undefined);
  const mudo = await runOperate("task_manage", { action: "list" }, new GuardRuntime(), "Pilas");
  check(mudo.isError && /no contestó/.test(mudo.text), "si Pilas no contesta, no se da por hecho", mudo);
}

// ─────────── 2. Los tres motores ───────────
const PLAN = [
  { tool: "routine_manage", input: { action: "create", title: "Pendientes", prompt: "Revisa.", when: "cada lunes a las 9" } },
  { tool: "task_manage", input: { action: "create", title: "Fotos" } },
  { tool: "routine_manage", input: { action: "create", title: "ajena", prompt: "x", when: "diario a las 9" } },
];
type Seen = { titles: string[]; asked: Query[]; ends: { name: string; error: boolean; text: string }[]; tools: any[] };

/** Un trabajador de verdad (Claude Code o Codex) con su CLI falso. */
async function worker(file: string, args: string[], env: Record<string, string>, say: string, mode = "auto"): Promise<Omit<Seen, "tools">> {
  const p = pilas();
  const c = spawn(process.execPath, [join(here, "..", "workers", file), "--agent-dir", agent, "--session-dir", join(dir, "sesiones"), "--session-id", "r-1", ...args], { cwd: project, env: { ...process.env, PILAS_PERMISSIONS: mode, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  const events: any[] = [];
  const titles: string[] = [];
  await new Promise<void>((ok, no) => {
    const late = setTimeout(() => (c.kill(), no(new Error(`${file} no terminó: ${JSON.stringify(events.slice(-5)).slice(0, 900)}`))), 60_000);
    createInterface({ input: c.stdout }).on("line", (l) => {
      const m = JSON.parse(l);
      events.push(m);
      const reply = (value: string) => c.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: m.id, value })}\n`);
      if (m.method === "input" && m.title === "pilas:consulta") reply(JSON.stringify(p.answer(JSON.parse(m.placeholder))));
      else if (m.method === "input") reply("ok"); // turnos
      if (m.method === "select") (titles.push(m.title), reply(say));
      if (m.type === "agent_settled") (clearTimeout(late), ok());
    });
    c.stdin.write(`${JSON.stringify({ id: "q1", type: "prompt", message: "hazlo" })}\n`);
  });
  await new Promise<void>((r) => (c.on("exit", () => r()), c.stdin.end()));
  const ends = events.filter((e) => e.type === "tool_execution_end").map((e) => ({ name: e.toolName, error: e.isError === true, text: e.result.content[0].text as string }));
  return { titles, asked: p.asked, ends };
}

const log = (name: string) => join(dir, name);
const first = (f: string) => JSON.parse(readFileSync(f, "utf8").trim().split("\n")[0]);
const engines: Record<string, (say: string) => Promise<Seen>> = {
  "El agente principal": async (say) => {
    const p = pilas();
    setTurnUI({ input: async (_t, q) => JSON.stringify(p.answer(JSON.parse(q!))), setWidget: () => undefined });
    const { guardRuntime } = await import("../lib/guard-runtime.ts");
    guardRuntime().setMode("auto", false);
    const titles: string[] = [];
    guardRuntime().asker = async (r) => (titles.push(askTitle(r)), decisionOf(say));
    const tools: any[] = [];
    (await import("../extensions/operar.ts")).default({ registerTool: (t: any) => tools.push(t) } as any);
    const ends = [];
    for (const s of PLAN) {
      const r = await tools.find((t) => t.name === s.tool).execute("1", s.input).then((x: any) => ({ error: false, text: x.content[0].text }), (e: Error) => ({ error: true, text: e.message }));
      ends.push({ name: s.tool, ...r });
    }
    return { titles, asked: p.asked, ends, tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })) };
  },
  "Claude Code": async (say) => {
    const f = log(`claude-${say}.log`);
    const plan = PLAN.map((s) => ({ ...s, tool: `mcp__pilas__${s.tool}` }));
    const r = await worker("claude-rpc.ts", ["--claude-model", "sonnet"], { PILAS_CLAUDE_BIN: join(here, "fixtures", "fake-claude-stream.mjs"), FAKE_CLAUDE_PLAN: JSON.stringify(plan), FAKE_CLAUDE_MCP_LOG: f }, say);
    return { ...r, tools: first(f).tools };
  },
  Codex: async (say) => {
    const f = log(`codex-${say}.log`);
    const plan = PLAN.map((s) => ({ ...s, tool: `mcp__pilas__${s.tool}` }));
    const r = await worker("codex-rpc.ts", ["--codex-model", "x"], { PILAS_CODEX_BIN: join(here, "fixtures", "fake-codex.mjs"), FAKE_CODEX_PLAN: JSON.stringify(plan), FAKE_CODEX_MCP_LOG: f }, say);
    return { ...r, tools: first(f) };
  },
};
try {
  for (const [who, go] of Object.entries(engines)) {
    const yes = await go("Permitir una vez");
    const spec = (t: any) => JSON.stringify([t.name, t.description, t.inputSchema.required, Object.keys(t.inputSchema.properties)]);
    const mine = yes.tools.filter((t) => t.name in OPERATE_SPECS).map(spec);
    check(mine.join() === OPERATE_TOOLS.map((n) => spec({ name: n, description: OPERATE_SPECS[n].description, inputSchema: OPERATE_SPECS[n].parameters })).join(), `${who}: recibe las cuatro, idénticas`, mine);
    check(yes.titles.length === 1 && yes.titles[0] === `🔐 ${who} quiere crear «Pendientes»:\nCuándo: cada lunes a las 9`, `${who}: confirma la rutina y nada más`, yes.titles);
    check(yes.ends.map((e) => `${e.name}:${e.error}`).join() === "routine_manage:false,task_manage:false,routine_manage:true", `${who}: se ven con el mismo nombre y dicen si se hizo`, yes.ends);
    check(yes.ends[0].text.includes("(pilas://rutina/rt-1)") && /solo se maneja/.test(yes.ends[2].text), `${who}: el modelo lee lo que contestó Pilas`, yes.ends);
    check(yes.asked.filter((q) => q.go).length === 2 && JSON.stringify(yes.asked[0].args) === JSON.stringify(PLAN[0].input), `${who}: a Pilas le llega lo que pidió`, yes.asked);
    const no = await go("Rechazar");
    check(no.ends[0].error && /dijo que no/.test(no.ends[0].text) && no.asked.filter((q) => q.go).length === 1, `${who}: con el no, la rutina no se crea`, no.ends);
  }
  // El guardián no pregunta por su cuenta (sería dos veces, o negar que una rutina lea tus tareas): decide runOperate.
  const { classify } = await import("../lib/policy.ts");
  const twice = OPERATE_TOOLS.flatMap((t) => ["seguro", "estricto", "auto", "mirar"].filter((m) => classify(m as any, t, { action: "create" }, project, project)));
  check(!twice.length, "el guardián se las deja a operar.ts", twice);
  const LOOK = [{ tool: "mcp__pilas__task_manage", input: { action: "list" } }, { tool: "mcp__pilas__task_manage", input: { action: "create", title: "Fotos" } }];
  for (const [who, file, model, env] of [
    ["Claude Code", "claude-rpc.ts", ["--claude-model", "sonnet"], { PILAS_CLAUDE_BIN: join(here, "fixtures", "fake-claude-stream.mjs"), FAKE_CLAUDE_PLAN: JSON.stringify(LOOK) }],
    ["Codex", "codex-rpc.ts", ["--codex-model", "x"], { PILAS_CODEX_BIN: join(here, "fixtures", "fake-codex.mjs"), FAKE_CODEX_PLAN: JSON.stringify(LOOK) }],
  ] as const) {
    const r = await worker(file, [...model], env, "Permitir una vez", "mirar");
    check(!r.ends[0].error && !r.ends[1].error && r.titles.length === 1 && r.titles[0].includes("crear «Fotos»"), `${who} en «mirar»: ver no pregunta y crear pregunta una sola vez`, r);
  }
  check(!operateEnabled({ PILAS_TURNS: "1", PILAS_CHANGES_DIR: "x" }) && !operateEnabled({ PILAS_RUN_ID: "r" }) && !operateEnabled({ ...process.env, PILAS_OPERATE: "0" }), "fuera de una conversación de Pilas no están");
  // Van en cada llamada al modelo: que no crezcan sin querer.
  const weight = JSON.stringify(OPERATE_TOOLS.map((n) => ({ name: n, description: OPERATE_SPECS[n].description, parameters: OPERATE_SPECS[n].parameters }))).length;
  check(weight < 6500, `pesan ${weight} letras (≈ ${Math.round(weight / 4)} tokens)`, weight);
} catch (e) {
  check(false, "las pruebas terminan", e instanceof Error ? e.message : e);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failed ? `\n${failed} fallaron` : "\ntodo bien");
process.exit(failed ? 1 : 0);
