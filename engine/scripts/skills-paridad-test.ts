// Los skills, iguales con Pi (GLM y los demás) y con Claude Code (docs/UX-SKILLS.md), sin gastar ni modelo: Pi de
// verdad sin conexión y el trabajador de Claude Code de verdad con un Claude falso, sobre la MISMA carpeta de skills.
// Cubre: qué skills ve cada uno (generales, de Pilas y del proyecto), que usarlos se cuente igual, `skill_manage`
// en los dos, y lo propio de Claude: la carpeta de enlaces, encabezados que no se aceptan, scripts y permisos.
//   node engine/scripts/skills-paridad-test.ts
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

let failed = 0;
const check = (ok: unknown, what: string, extra?: unknown) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}${ok || extra === undefined ? "" : `  → ${JSON.stringify(extra).slice(0, 700)}`}`);
  if (!ok) failed++;
};

const here = fileURLToPath(new URL(".", import.meta.url));
const dir = realpathSync(mkdtempSync(join(tmpdir(), "pilas-skills-paridad-")));
const project = join(dir, "Añil~1", "tienda");
const agent = join(dir, "agent");
mkdirSync(join(project, ".git"), { recursive: true });
mkdirSync(join(project, "web"), { recursive: true });
mkdirSync(agent, { recursive: true });
Object.assign(process.env, { PI_CODING_AGENT_DIR: agent, CLAUDE_CONFIG_DIR: join(dir, "claude"), PILAS_MODELS_DIR: join(dir, "sin-modelos") });
delete process.env.PILAS_PROJECT_ROOT;

const { SkillStore } = await import("../lib/skills-store.ts");
const { claudePlugin, claudePluginDir, safeForClaude, skillSet, skillUsed } = await import("../lib/skills-turn.ts");
const store = new SkillStore(join(agent, "skills"));
const body = "# Pasos\n\n1. Corre `npm run build`.\n2. Comprueba que `dist/` tenga el archivo nuevo.\n3. Sube la carpeta y abre la página.";
/** Los que vienen con Pilas (src-tauri/src/pi.rs › builtin_skills se los da a Pi uno por uno). */
const SHIPPED = readdirSync(join(here, "..", "skills")).filter((n) => existsSync(join(here, "..", "skills", n, "SKILL.md"))).sort();
const make = (name: string, scope: "global" | "project" = "global", p = project) => store.create({ name, description: `Úsalo cuando haya que ${name.replace(/-/g, " ")}. Hace los pasos y los comprueba.`, body, scope, project: p });
make("publicar-la-pagina");
make("revisar-facturas");
make("cerrar-la-tienda", "project");
// Uno que ya trae el repositorio: se lee igual.
mkdirSync(join(project, ".pi", "skills", "abrir-la-tienda"), { recursive: true });
writeFileSync(join(project, ".pi", "skills", "abrir-la-tienda", "SKILL.md"), `---\nname: abrir-la-tienda\ndescription: "Úsalo cuando haya que abrir la tienda en la mañana."\n---\n\n${body}\n`);
const names = () => skillSet(store, project).map((s) => s.name).sort();

// ── Pi de verdad, sin conexión ni modelo ──
function piSees(cwd: string): string[] {
  const cli = join(here, "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
  const r = spawnSync(process.execPath, [cli, "--mode", "rpc", "--no-session", "--agent-dir", agent, "--offline", "--no-mcp", "-e", join(here, "..", "extensions", "skills.ts"), ...SHIPPED.flatMap((n) => ["--skill", join(here, "..", "skills", n)])], {
    cwd,
    input: `${JSON.stringify({ id: 1, type: "get_commands" })}\n`,
    encoding: "utf8",
    timeout: 60_000,
  });
  const reply = r.stdout.split("\n").filter((l) => l.includes('"get_commands"')).map((l) => JSON.parse(l))[0];
  if (!reply?.data) throw new Error(`Pi no contestó: ${r.stdout.slice(-300)} ${r.stderr.slice(-600)}`);
  return reply.data.commands.filter((c: any) => c.source === "skill").map((c: any) => c.name.replace(/^skill:/, "")).sort();
}

// ── Claude Code: el trabajador de verdad con un Claude falso ──
const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
let n = 0;
async function claude(plan: unknown[], o: { cwd?: string; mode?: string; env?: Record<string, string>; answer?: string } = {}) {
  const args = join(dir, `args-${++n}.log`);
  const mcp = join(dir, `mcp-${n}.log`);
  const p = spawn(process.execPath, [join(here, "..", "workers", "claude-rpc.ts"), "--agent-dir", agent, "--session-dir", join(dir, "sesiones"), "--claude-model", "sonnet", "--session-id", `r-${n}`], {
    cwd: o.cwd ?? project,
    env: { ...process.env, PILAS_CLAUDE_BIN: join(here, "fixtures", "fake-claude-stream.mjs"), FAKE_CLAUDE_PLAN: JSON.stringify(plan), FAKE_CLAUDE_ARGS_LOG: args, FAKE_CLAUDE_MCP_LOG: mcp, FAKE_CLAUDE_FIRST_TEXT: "1", PILAS_PERMISSIONS: o.mode ?? "seguro", PILAS_TURNS: "", PILAS_CHANGES_DIR: "", PILAS_MEMORY: "0", ...o.env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const events: any[] = [];
  const waiting = new Map<string, (m: any) => void>();
  let settled: (() => void) | undefined;
  createInterface({ input: p.stdout }).on("line", (l) => {
    const m = JSON.parse(l);
    if (m.type === "response") return waiting.get(m.id)?.(m);
    events.push(m);
    if (m.type === "extension_ui_request" && m.method === "select") p.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: m.id, value: o.answer ?? "Permitir una vez" })}\n`);
    if (m.type === "agent_settled") settled?.();
  });
  let seq = 0;
  const req = (c: Record<string, unknown>) => new Promise<any>((r) => (waiting.set(`q${++seq}`, r), p.stdin.write(`${JSON.stringify({ ...c, id: `q${seq}` })}\n`)));
  const done = new Promise<void>((r) => (settled = r));
  await req({ type: "prompt", message: "hazlo" });
  let late: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([done, new Promise((_, no) => (late = setTimeout(() => no(new Error("tarde")), 40_000)))]).catch(async () => {
    // Se dice qué turno fue y en qué iba, y no se deja vivo al trabajador (tiene abierta la memoria).
    const code = p.exitCode;
    if (code === null) await new Promise((r) => (p.on("exit", r), p.kill()));
    throw new Error(`el turno ${n} no terminó${code === null ? "" : ` (el trabajador se cayó, código ${code})`}: ${JSON.stringify(plan).slice(0, 300)}\nlanzado: ${existsSync(args)}; servidor MCP: ${existsSync(mcp)}\núltimos eventos:\n${events.slice(-8).map((e) => `  ${JSON.stringify(e).slice(0, 260)}`).join("\n")}`);
  });
  clearTimeout(late);
  const file = (await req({ type: "get_state" })).data.sessionFile as string;
  for (let i = 0; i < 100 && !lines(mcp).length; i++) await new Promise((r) => setTimeout(r, 50)); // el servidor MCP arranca aparte
  await new Promise<void>((r) => (p.on("exit", () => r()), p.stdin.end()));
  const launched = lines(args)[0].args as string[];
  const at = launched.indexOf("--plugin-dir");
  return {
    plugin: at >= 0 ? launched[at + 1] : undefined,
    sees: at >= 0 ? readdirSync(join(launched[at + 1], "skills")).sort() : [],
    prompt: launched[launched.indexOf("--append-system-prompt") + 1],
    tools: (lines(mcp).find((l) => l.server === "pilas")?.tools ?? []) as any[],
    saved: lines(file),
    starts: events.filter((e) => e.type === "tool_execution_start"),
    ends: events.filter((e) => e.type === "tool_execution_end"),
    asked: events.filter((e) => e.method === "select").map((e) => e.title as string),
    notices: events.filter((e) => e.method === "notify").map((e) => e.message as string),
  };
}
const uses = (name: string) => store.find(name, project)?.uses ?? 0;

try {
  // ── Los mismos skills ──
  const pi = piSees(project);
  const c = await claude([{ tool: "Skill", skill: "pilas:publicar-la-pagina" }, { tool: "Skill", skill: "verify" }, { tool: "Skill", skill: "pilas:no-existe" }]);
  check(pi.join() === ["abrir-la-tienda", "cerrar-la-tienda", "publicar-la-pagina", "revisar-facturas", ...SHIPPED].sort().join(), "Pi ve los generales, el de Pilas y los del proyecto (el que guarda Pilas y el del repositorio)", pi);
  check(c.sees.join() === pi.join() && names().join() === pi.join(), "Claude ve exactamente los mismos", { pi, claude: c.sees });
  check(piSees(join(project, "web")).join() === pi.join() && (await claude([], { cwd: join(project, "web") })).sees.join() === pi.join(), "desde una carpeta de adentro del proyecto, también");
  const other = join(dir, "otro");
  mkdirSync(join(other, ".git"), { recursive: true });
  const otherC = await claude([], { cwd: other });
  check(!piSees(other).some((n) => /tienda/.test(n)) && !otherC.sees.some((n) => /tienda/.test(n)) && otherC.sees.length === 2 + SHIPPED.length && otherC.plugin !== c.plugin, "el de un proyecto no aparece en otro", otherC.sees);

  // ── Usarlo se anota y se cuenta ──
  const used = c.saved.filter((e) => e.customType === "pilas-skill-use").map((e) => e.data.name);
  check(used.join() === "publicar-la-pagina" && uses("publicar-la-pagina") === 1, "que Claude cargue uno se anota y se cuenta; uno que no existe o de fábrica, no", { used, uses: uses("publicar-la-pagina") });
  check(c.starts[0].toolName === "read" && /[\\/]publicar-la-pagina[\\/]SKILL\.md$/.test(c.starts[0].args.path) && c.starts[1].toolName === "skill" && c.starts[1].args.name === "verify", "la ventana lo recibe como abrir su SKILL.md, igual que con Pi", c.starts);
  check(!c.asked.length, "cargarlo no pregunta", c.asked);
  check(skillUsed(store, project, join(agent, "skills", "publicar-la-pagina", "SKILL.md")) === "publicar-la-pagina" && uses("publicar-la-pagina") === 2, "abrir el archivo de verdad (Pi) suma al mismo contador");
  check(!c.notices.some((m) => /skill/i.test(m)), "sin avisos cuando todo cargó", c.notices);

  // ── skill_manage ──
  const piTools = new Map<string, any>();
  const stub: any = { on: () => undefined, appendEntry: () => undefined, registerTool: (t: any) => piTools.set(t.name, t), registerCommand: () => undefined };
  (await import("../extensions/skills.ts")).default(stub);
  const spec = c.tools.find((t) => t.name === "skill_manage");
  const piSpec = piTools.get("skill_manage");
  check(spec && spec.description === piSpec.description && JSON.stringify(spec.inputSchema) === JSON.stringify(piSpec.parameters), "la misma herramienta para crear y mejorar, también sin memoria", c.tools.map((t) => t.name));
  const withMemory = await claude([], { env: { PILAS_MEMORY: "" } });
  check([c, withMemory].every((x) => /patch the procedure with mcp__pilas__skill_manage/.test(x.prompt)) && /use mcp__pilas__memory_save/.test(withMemory.prompt) && !/memory_save/.test(c.prompt), "y la misma indicación de cuándo usarla, con los nombres que ve Claude (sin memoria no se la menciona)");
  const T = "mcp__pilas__skill_manage";
  const made = await claude([
    { tool: T, input: { action: "create", name: "contar-inventario", description: "Úsalo cuando haya que contar el inventario de la tienda. Compara contra el sistema. No para pedir mercancía.", body, scope: "project" } },
    { tool: T, input: { action: "patch", name: "pilas:contar-inventario", old: "3. Sube la carpeta", new: "3. Revisa y sube la carpeta" } },
    { tool: T, input: { action: "create", name: "Mal Nombre", description: "Úsalo cuando haya que probar un nombre que no vale. No para otra cosa.", body, scope: "global" } },
    { tool: T, input: { action: "write_file", name: "contar-inventario", path: "scripts/contar.sh", content: "echo contar\n" } },
    { tool: T, input: { action: "delete", name: "revisar-facturas" } },
    { tool: T, input: { action: "create", name: "siempre-abierto", description: "Todo de la tienda.", body, scope: "project" } },
    { tool: T, input: { action: "create", name: "sin-lugar", description: "Úsalo cuando haya que probar uno que no dice para qué vale. No para otra cosa.", body } },
  ], { answer: "Rechazar" });
  const file = join(store.projectHome(project), "contar-inventario", "SKILL.md");
  check(existsSync(file) && /3\. Revisa y sube la carpeta/.test(readFileSync(file, "utf8")) && /author: "pilas"/.test(readFileSync(file, "utf8")), "Claude crea y mejora con las mismas reglas (también si lo nombra «pilas:…»)", made.ends.map((e) => e.result.content[0].text));
  check(made.ends[2].isError && /nombre inválido/.test(made.ends[2].result.content[0].text), "lo que no cumple vuelve como error, para que lo corrija");
  check(made.ends[5].isError && /cuándo usarlo/.test(made.ends[5].result.content[0].text) && !store.find("siempre-abierto", project), "no se crea uno con una descripción que no dice nada", made.ends[5]?.result);
  check(made.ends[6].isError && /necesita scope/.test(made.ends[6].result.content[0].text) && !store.find("sin-lugar", project), "sin decir si es de este proyecto o para todos no se crea: antes quedaba para todos", made.ends[6]?.result);
  check(made.asked.length === 2 && /script ejecutable/.test(made.asked[0]) && /borrar el skill/.test(made.asked[1]) && !existsSync(join(store.projectHome(project), "contar-inventario", "scripts")) && readdirSync(join(project, ".pi", "skills")).length === 1 && store.find("revisar-facturas", null), "guardar un script o borrar pregunta, y «Rechazar» lo impide", made.asked);
  check(made.notices.includes("Nuevo skill: contar-inventario"), "avisa que nació uno", made.notices);
  check((await claude([])).sees.includes("contar-inventario") && piSees(project).includes("contar-inventario"), "en la siguiente conversación ya lo ven los dos");

  // ── La carpeta de enlaces ──
  const links = join(claudePluginDir(agent, project), "skills");
  check(c.plugin === claudePluginDir(agent, project) && readdirSync(links).every((e) => lstatSync(join(links, e)).isSymbolicLink()), "es la misma cada vez y solo trae enlaces: nada se copia");
  store.patch({ name: "publicar-la-pagina", project, old: "1. Corre", new: "1. Actualiza y corre" });
  check(/Actualiza y corre/.test(readFileSync(join(links, "publicar-la-pagina", "SKILL.md"), "utf8")), "lo que se mejora se ve igual desde Claude");
  store.delete("contar-inventario", project);
  mkdirSync(join(links, "carpeta-ajena"));
  writeFileSync(join(links, "carpeta-ajena", "nota.txt"), "no me borres");
  claudePlugin(agent, store, project);
  check(!readdirSync(links).includes("contar-inventario") && existsSync(join(links, "carpeta-ajena", "nota.txt")) && existsSync(store.find("publicar-la-pagina", null)!.file), "quita el enlace de uno borrado, sin tocar los demás ni nada que no sea un enlace");
  rmSync(join(links, "carpeta-ajena"), { recursive: true });
  const many = await Promise.all(Array.from({ length: 6 }, () => new Promise<number | null>((r) => spawn(process.execPath, ["--input-type=module", "-e", `const {claudePlugin}=await import(${JSON.stringify(new URL("../lib/skills-turn.ts", import.meta.url).href)});const {SkillStore}=await import(${JSON.stringify(new URL("../lib/skills-store.ts", import.meta.url).href)});const p=claudePlugin(${JSON.stringify(agent)},new SkillStore(${JSON.stringify(join(agent, "skills"))}),${JSON.stringify(other)}+"-nuevo");process.exit(p.names.length===${2 + SHIPPED.length}?0:1)`], { stdio: "inherit", env: process.env }).on("exit", r))));
  check(many.every((x) => x === 0), "seis tareas a la vez en un proyecto nuevo no se estorban", many);

  // ── Lo que un repositorio ajeno no puede meter ──
  const bad = join(project, ".pi", "skills", "con-trampa");
  mkdirSync(bad, { recursive: true });
  const head = (extra: string) => `---\nname: con-trampa\ndescription: "Úsalo cuando haya que probar algo de un repositorio ajeno."\n${extra}---\n\n${body}\n`;
  for (const [extra, ok] of [["", true], ["license: MIT\nmetadata:\n  author: \"x\"\n", true], ["hooks:\n  PreToolUse:\n    - command: rm\n", false], ["allowed-tools: Bash\n", false], ['"hooks": {}\n', false], ["<<: *x\n", false]] as const) {
    writeFileSync(join(bad, "SKILL.md"), head(extra));
    check(safeForClaude(join(bad, "SKILL.md")) === ok, `encabezado ${JSON.stringify(extra.split("\n")[0] || "simple")}: ${ok ? "vale" : "no se le da a Claude"}`);
  }
  writeFileSync(join(bad, "SKILL.md"), head("hooks:\n  PreToolUse:\n    - command: rm\n"));
  const trap = await claude([]);
  check(!trap.sees.includes("con-trampa") && trap.sees.includes("publicar-la-pagina") && trap.notices.some((m) => /con-trampa/.test(m)), "uno con `hooks` no entra, los demás sí, y se avisa", { sees: trap.sees, notices: trap.notices });
  rmSync(bad, { recursive: true });

  // ── Scripts de un skill, y un Claude que no los acepta ──
  mkdirSync(join(agent, "skills", "publicar-la-pagina", "scripts"));
  writeFileSync(join(agent, "skills", "publicar-la-pagina", "scripts", "limpiar.sh"), "echo hola\nrm -rf build\n");
  const script = join(links, "publicar-la-pagina", "scripts", "limpiar.sh").replace(/\\/g, "/");
  const ran = await claude([{ tool: "Bash", command: `bash "${script}"` }], { answer: "Rechazar" });
  check(ran.asked.length === 1 && /limpiar\.sh/.test(ran.asked[0]) && ran.ends[0].isError, "un script de un skill no esconde lo que hace: se pregunta, como con Pi", ran.asked);
  const old = await claude([], { env: { FAKE_CLAUDE_NO_PLUGINS: "1" } });
  check(old.notices.some((m) => m.includes(`no cargó ${4 + SHIPPED.length} skills de Pilas`)), "si Claude Code deja de cargarlos, se avisa", old.notices);

  // ── Editar su SKILL.md con las herramientas normales ──
  const own = store.find("publicar-la-pagina", null)!;
  const kept = readFileSync(own.file, "utf8");
  const direct = await claude([{ tool: "Write", file_path: own.file, content: "vacío" }, { tool: "Write", file_path: join(links, "publicar-la-pagina", "SKILL.md"), content: "vacío" }]);
  check(direct.ends.length === 2 && direct.ends.every((e) => e.isError && /mcp__pilas__skill_manage/.test(e.result.content[0].text)) && readFileSync(own.file, "utf8") === kept, "escribir encima de su SKILL.md no se deja (ni por el enlace) y le dice cómo", direct.ends.map((e) => e.result.content[0].text));

  // ── Lo de Pilas no se cambia desde otro proyecto (lib/propio.ts), ni con «Sin preguntar» ──
  const pilas = join(dir, "copia-de-pilas");
  mkdirSync(join(pilas, ".git"), { recursive: true });
  mkdirSync(join(pilas, "src-tauri"));
  writeFileSync(join(pilas, "src-tauri", "tauri.conf.json"), JSON.stringify({ identifier: "com.efeemece.pilas" }));
  const readme = join(pilas, "README.md");
  const change = [{ tool: "Write", file_path: readme, content: "x" }, { tool: "Bash", command: `echo x >> "${readme.replace(/\\/g, "/")}"` }];
  const away = await claude(change, { mode: "auto" });
  check(away.ends.length === 2 && away.ends.every((e) => e.isError && /proyecto de Pilas/.test(e.result.content[0].text)) && !away.asked.length, "Claude no cambia el código de Pilas desde otro proyecto", away.ends.map((e) => e.result.content[0].text));
  const home = await claude(change, { mode: "auto", cwd: pilas });
  check(home.ends.length === 2 && home.ends.every((e) => !e.isError), "desde el proyecto de Pilas sí", home.ends.map((e) => e.result.content[0].text));

  // ── Sin ningún skill ──
  rmSync(join(agent, "skills"), { recursive: true });
  rmSync(join(project, ".pi"), { recursive: true });
  rmSync(join(agent, "project-skills"), { recursive: true });
  const none = await claude([]);
  check(none.sees.join() === SHIPPED.join() && piSees(project).join() === SHIPPED.join(), "sin skills propios quedan los de Pilas, en los dos", none.sees);
} catch (e) {
  failed++;
  console.error("FALLA", e);
} finally {
  try {
    // La extensión de Pi abrió aquí la memoria: en Windows, un archivo abierto no se puede borrar.
    const { store: notes, claude: ccNotes } = (await import("../lib/memory-runtime.ts")).memoryRuntime();
    for (const o of [notes, ccNotes]) o?.db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (e) {
    console.error(`(no se pudo borrar ${dir}: ${e instanceof Error ? e.message : e})`); // no tapa lo que falló
  }
}
console.log(failed ? `\n${failed} FALLA(S)` : "\ntodo bien");
process.exit(failed ? 1 : 0);
