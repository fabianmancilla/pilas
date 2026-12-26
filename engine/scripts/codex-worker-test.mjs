// Pruebas de engine/workers/codex-rpc.ts (Codex CLI como quien hace la tarea) sin gastar: un Codex falso
// (fixtures/fake-codex.mjs) en una carpeta temporal, y el mapeo de permisos de engine/lib/codex-policy.ts.
//   node engine/scripts/codex-worker-test.mjs
// Cubre: traducción de eventos JSONL de Codex al RPC de Pi (mensajes, comandos, parches, uso acumulado
// del hilo), permisos con la política de Pilas (lo riesgoso pregunta con 🔐; «Rechazar» lo niega y no
// corre), el sandbox de cada modo (y que NINGUNO pida danger-full-access ni saltarse el sandbox),
// vigilancia (sin hooks = se detiene), retomar el hilo con `exec resume`, detener (mata el árbol), y
// errores: Codex no instalado, sin sesión, error de la API.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ALL_MODES, FORBIDDEN, asPiCalls, codexError, parsePatch, permissionArgs, sandboxFor, usageDelta } from "../lib/codex-policy.ts";
import { cliCommand } from "../lib/cli-proc.ts";

const here = dirname(fileURLToPath(import.meta.url));
/** En Windows Codex corre los comandos con PowerShell: en Pi se ven como `powershell`. */
const SHELL = process.platform === "win32" ? "powershell" : "bash";
const worker = join(here, "..", "workers", "codex-rpc.ts");
const fake = join(here, "fixtures", "fake-codex.mjs");
let fail = 0;
const check = (name, ok, extra) => {
  console.log(`${ok ? "ok  " : "FALLA"}  ${name}${ok || extra === undefined ? "" : `  → ${JSON.stringify(extra).slice(0, 500)}`}`);
  if (!ok) fail++;
};

// ─────────── 1. Mapeo de permisos (sin procesos) ───────────

const hooks = { start: "h start", gate: "h gate", post: "h post" };
const expected = { mirar: ["read-only", false], estricto: ["workspace-write", true], seguro: ["workspace-write", true], auto: ["workspace-write", true] };
for (const mode of [...ALL_MODES, "desconocido"]) {
  const a = permissionArgs(mode, hooks);
  const s = sandboxFor(mode);
  const [sb, net] = expected[mode] ?? ["read-only", false];
  check(`modo ${mode} → sandbox ${sb}, red ${net ? "sí" : "no"}, aprobación never`, s.sandbox === sb && s.network === net && a.includes(`sandbox_mode="${sb}"`) && a.includes('approval_policy="never"') && a.includes(`sandbox_workspace_write.network_access=${net}`), a);
  check(`modo ${mode}: nada de danger-full-access ni saltarse el sandbox`, !a.some((x) => FORBIDDEN.some((f) => x.includes(f))), a);
  check(`modo ${mode}: hooks de Pilas, sin config de usuario ni reglas`, ["--ignore-user-config", "--ignore-rules", "--dangerously-bypass-hook-trust"].every((f) => a.includes(f)) && a.some((x) => x.startsWith("hooks.PreToolUse=") && x.includes('matcher="*"') && x.includes('"h gate"')) && a.some((x) => x.startsWith("hooks.SessionStart=")), a);
}
check("Windows: el sandbox que preparaste va explícito", permissionArgs("seguro", hooks, { windowsSandbox: "elevated" }).includes('windows.sandbox="elevated"'));
check("rutas de Windows en el hook: TOML válido (barras escapadas)", permissionArgs("seguro", { ...hooks, gate: '"C:\\Program Files\\nodejs\\node.exe" "C:\\x\\codex-hook.mjs" gate' }).some((x) => x.includes('command="\\"C:\\\\Program Files\\\\nodejs\\\\node.exe\\"')));

const patch = "*** Begin Patch\n*** Add File: nuevo.txt\n+hola\n+mundo\n*** Update File: a.txt\n@@\n uno\n-dos\n+DOS\n*** Delete File: viejo.txt\n*** End Patch";
const files = parsePatch(patch);
check("parche: add / update / delete", files.length === 3 && files[0].kind === "add" && files[0].content === "hola\nmundo" && files[1].edits[0].oldText === "uno\ndos" && files[1].edits[0].newText === "uno\nDOS" && files[2].kind === "delete", files);
const calls = asPiCalls("apply_patch", { command: patch }, "darwin");
check("apply_patch → write + edit + edit (cada archivo pasa por la política)", calls.map((c) => c.name).join() === "write,edit,edit", calls);
check("Bash → bash (Unix) y powershell (Windows)", asPiCalls("Bash", { command: "ls" }, "darwin")[0].name === "bash" && asPiCalls("Bash", { command: "ls" }, "win32")[0].name === "powershell");
check("uso acumulado del hilo → la diferencia del turno", JSON.stringify(usageDelta({ input_tokens: 300, cached_input_tokens: 120, output_tokens: 30 }, { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 })) === JSON.stringify({ input: 120, cacheRead: 80, cacheWrite: 0, output: 20 }));
check("error de la API sin el JSON alrededor", codexError(JSON.stringify({ type: "error", error: { message: "modelo no soportado" } })) === "modelo no soportado");
const shim = cliCommand("C:\\npm\\codex.cmd", ["exec"], "@openai/codex", "win32");
check("un .cmd sin paquete de npm al lado va por cmd con comillas", shim.shell === true && shim.bin === '"C:\\npm\\codex.cmd"', shim);

// ─────────── 2. El trabajador con un Codex falso ───────────

const dir = mkdtempSync(join(tmpdir(), "pilas-cxw-"));
const project = join(dir, "proyecto");
const agent = join(dir, "agent");
const sessions = join(dir, "sesiones");
const argsLog = join(dir, "args.jsonl");
mkdirSync(join(project, ".git"), { recursive: true });
mkdirSync(agent, { recursive: true });
writeFileSync(join(project, "a.txt"), "uno dos\n");

function start(extraArgs, plan, answer, env = {}) {
  const p = spawn(process.execPath, [worker, "--mode", "rpc", "--agent-dir", agent, "--session-dir", sessions, "--codex-model", "gpt-prueba", ...extraArgs], {
    cwd: project,
    env: { ...process.env, PILAS_CODEX_BIN: fake, FAKE_CODEX_PLAN: JSON.stringify(plan), FAKE_CODEX_ARGS_LOG: argsLog, PILAS_PERMISSIONS: "seguro", PILAS_TURNS: "", PILAS_CHANGES_DIR: "", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events = [];
  const waiters = new Map();
  let seq = 0;
  let settled;
  p.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
  createInterface({ input: p.stdout }).on("line", (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.type === "response" && waiters.has(m.id)) {
      waiters.get(m.id)(m);
      waiters.delete(m.id);
      return;
    }
    events.push(m);
    if (m.type === "extension_ui_request" && ["select", "input", "confirm"].includes(m.method)) {
      const a = answer(m);
      if (a) p.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: m.id, ...a })}\n`);
    }
    if (m.type === "agent_settled") settled?.(m);
  });
  const req = (cmd) =>
    new Promise((resolve, reject) => {
      const id = `t${++seq}`;
      waiters.set(id, resolve);
      p.stdin.write(`${JSON.stringify({ ...cmd, id })}\n`);
      setTimeout(() => reject(new Error(`sin respuesta a ${cmd.type}`)), 30_000);
    });
  const turn = async (message) => {
    const done = new Promise((r) => (settled = r));
    const resp = await req({ type: "prompt", message });
    return { resp, end: await Promise.race([done, new Promise((r) => setTimeout(() => r({ timeout: true }), 60_000))]) };
  };
  const stop = () => new Promise((r) => (p.stdin.end(), p.on("exit", r), setTimeout(r, 5000)));
  return { p, events, req, turn, stop };
}
const lastArgs = () => JSON.parse(readFileSync(argsLog, "utf8").trim().split("\n").pop());
const errorOf = (w) => [...w.events].reverse().find((e) => e.type === "message_end" && e.message?.stopReason === "error")?.message?.errorMessage ?? "";

try {
  // 2a. Un turno: git status pasa, el parche dentro del proyecto pasa (modo seguro), borrar pregunta y lo
  //     rechazamos (no corre ni aparece como hecho).
  const plan = [
    { tool: "Bash", command: "git status" },
    { tool: "apply_patch", patch: `*** Begin Patch\n*** Update File: ${join(project, "a.txt")}\n@@\n-uno dos\n+uno DOS\n*** End Patch` },
    { tool: "Bash", command: "rm -rf build" },
    { tool: "apply_patch", patch: `*** Begin Patch\n*** Add File: ${join(project, "nuevo.txt")}\n+hola\n*** End Patch` },
  ];
  const asked = [];
  const w = start(["--session-id", "r-prueba", "--name", "Mi tarea"], plan, (d) => (asked.push(d.title), { value: "Rechazar" }));
  const st = await w.req({ type: "get_state" });
  check("get_state: modelo codex-cli/gpt-prueba y archivo de sesión", st.success && st.data.model.provider === "codex-cli" && st.data.model.id === "gpt-prueba" && existsSync(st.data.sessionFile), st);
  const { resp, end } = await w.turn("Arregla a.txt");
  check("prompt responde y el turno termina (agent_settled)", resp.success && end.type === "agent_settled" && end.aborted === false, end);
  const a1 = lastArgs();
  check("lanzó `codex exec --json … -m gpt-prueba -` (mensaje por stdin)", a1[0] === "exec" && a1[1] !== "resume" && a1.includes("--json") && a1[a1.indexOf("-m") + 1] === "gpt-prueba" && a1[a1.length - 1] === "-", a1);
  check("modo seguro → workspace-write con red", a1.includes('sandbox_mode="workspace-write"') && a1.includes("sandbox_workspace_write.network_access=true"), a1);
  const starts = w.events.filter((e) => e.type === "tool_execution_start").map((e) => e.toolName);
  check(`herramientas con nombres de Pi (${SHELL}, edit, ${SHELL} negado, write)`, JSON.stringify(starts) === JSON.stringify([SHELL, "edit", SHELL, "write"]), starts);
  check("borrar preguntó con 🔐 una sola vez", asked.length === 1 && asked[0].startsWith("🔐 Codex quiere") && /borrar/.test(asked[0]), asked);
  const denied = w.events.find((e) => e.type === "tool_execution_end" && e.toolName === SHELL && e.isError);
  check("rechazado: error con el motivo y NO corrió", !!denied && /no autorizó/.test(denied.result.content[0].text) && !w.events.some((e) => e.type === "tool_execution_end" && /simulado\) rm -rf/.test(e.result?.content?.[0]?.text ?? "")), denied);
  check("el comando se muestra como lo escribió el modelo (sin `zsh -lc`)", w.events.find((e) => e.type === "tool_execution_start" && e.toolName === SHELL)?.args?.command === "git status");
  check("edit con args de Pi (path, edits) sacados del parche", w.events.find((e) => e.type === "tool_execution_start" && e.toolName === "edit")?.args?.edits?.[0]?.newText === "uno DOS");
  check("el parche dentro del proyecto pasó sin preguntar", readFileSync(join(project, "a.txt"), "utf8") === "uno DOS\n" && readFileSync(join(project, "nuevo.txt"), "utf8") === "hola\n");
  check("texto final (message_update)", w.events.some((e) => e.type === "message_update" && e.assistantMessageEvent.delta === "listo: Arregla a.txt"));
  const last = await w.req({ type: "get_last_assistant_text" });
  check("último texto del asistente", last.data.text === "listo: Arregla a.txt", last);
  await w.turn("Otra cosa");
  const a2 = lastArgs();
  check("el segundo mensaje retoma el hilo: `codex exec resume … <hilo> -`", a2[0] === "exec" && a2[1] === "resume" && /^fake-thread-/.test(a2[a2.length - 2]), a2);
  const stats = await w.req({ type: "get_session_stats" });
  check("tokens: la diferencia de cada turno (2 × 60 de entrada, 2 × 40 de caché, 2 × 10 de salida)", stats.data.tokens.input === 120 && stats.data.tokens.cacheRead === 80 && stats.data.tokens.output === 20 && stats.data.cost === 0, stats.data);
  await w.req({ type: "prompt", message: "/pilas-permissions mirar --sesion" });
  await new Promise((r) => setTimeout(r, 300));
  const widget = [...w.events].reverse().find((e) => e.method === "setWidget" && e.widgetKey === "pilas:permissions");
  const snap = JSON.parse(widget.widgetLines[0]);
  check("/pilas-permissions cambia el modo y dice qué limita Codex", snap.mode === "mirar" && /solo lectura/.test(snap.codex), snap);
  await w.turn("Y ahora en mirar");
  check("modo mirar → el siguiente proceso es read-only", lastArgs().includes('sandbox_mode="read-only"'), lastArgs());
  const file = st.data.sessionFile;
  await w.stop();

  const entries = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check("cabecera y nombre", entries[0].type === "session" && entries[0].id === "r-prueba" && entries.some((e) => e.type === "session_info" && e.name === "Mi tarea"));
  const roles = entries.filter((e) => e.type === "message").map((e) => e.message.role);
  check("mensajes user / assistant / toolResult", roles[0] === "user" && roles.includes("toolResult") && roles.includes("assistant"), roles);
  const ids = new Set(entries.map((e) => e.id));
  check("parentId siempre apunta a una entrada anterior", entries.slice(1).every((e) => e.parentId === null || ids.has(e.parentId)));
  check("el hilo de Codex queda en la sesión", entries.some((e) => e.type === "custom" && e.customType === "pilas-codex" && /^fake-thread-/.test(e.data.threadId)));

  // 2a'. Lo de Pilas no se cambia desde otro proyecto, ni con «Sin preguntar» (lib/propio.ts); y sabe dónde está.
  const pilas = join(dir, "copia-de-pilas");
  mkdirSync(join(pilas, ".git"), { recursive: true });
  mkdirSync(join(pilas, "src-tauri"));
  writeFileSync(join(pilas, "src-tauri", "tauri.conf.json"), JSON.stringify({ identifier: "com.efeemece.pilas" }));
  const readme = join(pilas, "README.md").replace(/\\/g, "/");
  const own = start(["--session-id", "r-propio"], [{ tool: "Bash", command: `touch "${readme}"` }, { tool: "apply_patch", patch: `*** Begin Patch\n*** Add File: ${readme}\n+hola\n*** End Patch` }], () => ({ value: "Rechazar" }), { PILAS_PERMISSIONS: "auto", PILAS_RUN_ID: "r-propio" });
  await own.turn("cambia Pilas");
  const noes = own.events.filter((e) => e.type === "tool_execution_end");
  check("no cambia el código de Pilas desde otro proyecto", noes.length === 2 && noes.every((e) => e.isError && /proyecto de Pilas/.test(e.result.content[0].text)) && !existsSync(readme), noes.map((e) => e.result?.content?.[0]?.text));
  await own.stop();

  // 2b. Reabrir la conversación: retoma el mismo hilo y el uso sigue sumando bien.
  const w2 = start(["--session", file], [], () => ({ value: "Rechazar" }), { PILAS_PERMISSIONS: "seguro" });
  await w2.turn("¿Sigues?");
  const a3 = lastArgs();
  check("al reabrir: `exec resume` con el hilo guardado", a3[1] === "resume" && a3[a3.length - 2] === a2[a2.length - 2], a3);
  const s2 = await w2.req({ type: "get_session_stats" });
  check("al reabrir suma bien (4 turnos × 60 de entrada)", s2.data.tokens.input === 240, s2.data.tokens);
  await w2.stop();

  // 2c. Retomar una conversación que hizo otro modelo: le llega la conversación hasta ahí.
  const piFile = join(sessions, "de-pi.jsonl");
  writeFileSync(
    piFile,
    [
      { type: "session", version: 3, id: "r-pi", cwd: project },
      { type: "message", id: "a1", parentId: null, message: { role: "user", content: [{ type: "text", text: "Hola GLM" }] } },
      { type: "message", id: "a2", parentId: "a1", message: { role: "assistant", content: [{ type: "text", text: "Hola, soy GLM" }], provider: "zai", model: "glm-5.4" } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n",
  );
  const w3 = start(["--session", piFile], [], () => ({ value: "Rechazar" }));
  await w3.turn("¿Qué te dije?");
  const t3 = await w3.req({ type: "get_last_assistant_text" });
  check("retoma de otro modelo: le pasa la conversación", t3.data.text.startsWith("listo: Esta conversación la venía haciendo otro") && t3.data.text.includes("Hola GLM"), t3.data);
  await w3.stop();

  // 2d. Ida y vuelta: otro modelo siguió la conversación y vuelve a Codex. Le llega solo lo de en medio, una vez.
  {
    const lastId = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1).id;
    const entry = (id, parentId, message) => `${JSON.stringify({ type: "message", id, parentId, message })}\n`;
    appendFileSync(file, entry("g1", lastId, { role: "user", content: [{ type: "text", text: "busca el error" }] }) + entry("g2", "g1", { role: "assistant", content: [{ type: "text", text: "Era la zona horaria" }], provider: "zai", model: "glm-5.4" }));
    const w6 = start(["--session", file], [], () => ({ value: "Rechazar" }));
    await w6.turn("sigue tú");
    const b1 = (await w6.req({ type: "get_last_assistant_text" })).data.text;
    check("al volver a Codex: sigue su hilo y le cuenta lo del otro modelo", b1.startsWith("listo: Desde tu última respuesta") && b1.includes("Era la zona horaria") && !b1.includes("¿Sigues?") && lastArgs()[1] === "resume", b1);
    await w6.turn("y ahora");
    check("el siguiente mensaje ya no lo repite", (await w6.req({ type: "get_last_assistant_text" })).data.text === "listo: y ahora");
    await w6.stop();
  }

  // 2b. Razonamiento (docs/UX-RAZONAMIENTO.md): `-c model_reasoning_effort=<nivel>`; «auto» = el del modelo.
  const we = start(["--session-id", "r-effort"], [], () => ({ value: "Rechazar" }));
  const se = await we.req({ type: "set_thinking_level", level: "high" });
  await we.turn("uno");
  const effortArg = (a) => a.find((x) => typeof x === "string" && x.startsWith("model_reasoning_effort=")) ?? null;
  const e1 = effortArg(lastArgs());
  const stE = await we.req({ type: "get_state" });
  await we.req({ type: "set_thinking_level", level: "auto" });
  await we.turn("dos");
  const e2 = effortArg(lastArgs());
  check("razonamiento: -c model_reasoning_effort=high y get_state lo dice", se.success && e1 === "model_reasoning_effort=high" && stE.data.thinkingLevel === "high", { e1, st: stE.data?.thinkingLevel });
  check("razonamiento: «auto» ya no lo pasa", e2 === null, e2);
  await we.stop();

  // 3. Errores: Codex no instalado, sin sesión, error de la API.
  const w4 = start(["--session-id", "r-4"], [], () => ({ value: "Rechazar" }), { PILAS_CODEX_BIN: join(dir, "no-existe", "codex") });
  const r4 = await w4.turn("hola");
  check("sin Codex instalado: el turno termina con error claro", r4.end.type === "agent_settled" && /No pude lanzar Codex/.test(errorOf(w4)), { end: r4.end, err: errorOf(w4) });
  await w4.stop();
  const w5 = start(["--session-id", "r-5"], [], () => ({ value: "Rechazar" }), { FAKE_CODEX_FAIL: "login" });
  const r5 = await w5.turn("hola");
  check("sin sesión: dice que corras `codex login`", r5.end.type === "agent_settled" && /codex login/.test(errorOf(w5)) && /no tiene sesión/.test(errorOf(w5)), errorOf(w5));
  await w5.stop();
  const w6 = start(["--session-id", "r-6"], [], () => ({ value: "Rechazar" }), { FAKE_CODEX_FAIL: "api" });
  await w6.turn("hola");
  check("error de la API: el mensaje de Codex, sin JSON", errorOf(w6).startsWith("The 'x' model is not supported"), errorOf(w6));
  await w6.stop();

  // 4. Vigilancia: hooks que no se cargaron (o una herramienta que no pasó por el hook) → se detiene.
  const w7 = start(["--session-id", "r-7"], [{ tool: "Bash", command: "git status" }], () => ({ value: "Rechazar" }), { FAKE_CODEX_NO_HOOKS: "1" });
  const r7 = await w7.turn("sin hooks");
  const warn7 = w7.events.find((e) => e.method === "notify" && /sin pasar por los permisos/.test(e.message));
  check("sin hooks: aviso, turno con error y la herramienta no se muestra como hecha", !!warn7 && r7.end.type === "agent_settled" && /permisos de Pilas/.test(errorOf(w7)) && !w7.events.some((e) => e.type === "tool_execution_end" && !e.isError), { warn7, err: errorOf(w7) });
  await w7.stop();

  // 5. «Solo mirar»: el parche pregunta; aunque lo permitas, el sandbox read-only no escribe.
  const w8 = start(["--session-id", "r-8"], [{ tool: "apply_patch", patch: `*** Begin Patch\n*** Add File: ${join(project, "mirar.txt")}\n+x\n*** End Patch` }], () => ({ value: "Permitir una vez" }), { PILAS_PERMISSIONS: "mirar" });
  await w8.turn("escribe");
  check("mirar: preguntó, y el sandbox read-only no dejó escribir", w8.events.some((e) => e.method === "select") && !existsSync(join(project, "mirar.txt")) && lastArgs().includes('sandbox_mode="read-only"'));
  check("mirar: la conversación dice que Codex no aplicó el cambio", w8.events.some((e) => e.type === "tool_execution_end" && e.isError && /no aplicó/.test(e.result.content[0].text)));
  const f8 = readFileSync((await w8.req({ type: "get_state" })).data.sessionFile, "utf8").split("\n").filter((l) => l.includes('"pilas-friction"')).map((l) => JSON.parse(l).data);
  check("lo que falló queda registrado, como con Pi", f8.some((f) => f.kind === "error_herramienta" && /no aplicó/.test(f.detail)), f8);
  await w8.stop();

  // 6. Detener a media herramienta: se mata el árbol (Codex y el comando que lanzó).
  const pidFile = join(dir, "hijo.pid");
  const w9 = start(["--session-id", "r-9"], [{ tool: "sleep", ms: 30_000 }], () => ({ value: "Rechazar" }), { FAKE_CODEX_PIDFILE: pidFile });
  const settled9 = new Promise((r) => {
    const iv = setInterval(() => w9.events.some((e) => e.type === "agent_settled") && (clearInterval(iv), r(true)), 50);
    setTimeout(() => (clearInterval(iv), r(false)), 20_000);
  });
  await w9.req({ type: "prompt", message: "duerme" });
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
  const child = Number(existsSync(pidFile) ? readFileSync(pidFile, "utf8") : 0);
  await w9.req({ type: "abort" });
  const ok9 = await settled9;
  const end9 = w9.events.find((e) => e.type === "agent_settled");
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      process.kill(child, 0);
    } catch {
      alive = false;
    }
  }
  check("detener: turno abortado y el comando hijo de Codex murió", ok9 && end9?.aborted === true && child > 0 && !alive, { ok9, end9, child, alive });
  const frictionIn = async (w) => readFileSync((await w.req({ type: "get_state" })).data.sessionFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.customType === "pilas-friction").map((e) => e.data);
  const f9 = await frictionIn(w9);
  check("detener: queda registrado, y lo cortado no cuenta como error", f9.length === 1 && f9[0].kind === "turno_abortado", f9);
  await w9.stop();

  // 10. Adjuntos (src-tauri/src/attachments.rs): la imagen que pegaste le llega a Codex con `--image`
  //     (después del `-` del stdin, si no `--image` se lo come), al abrir el hilo y al retomarlo; el archivo
  //     temporal existe mientras corre y se borra al terminar. get_state dice que ve imágenes.
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
  const imgLog = join(dir, "images10.jsonl");
  const w10 = start(["--session-id", "r-10"], [], () => ({ value: "Rechazar" }), { FAKE_CODEX_IMAGES_LOG: imgLog });
  const st10 = await w10.req({ type: "get_state" });
  check("adjuntos: get_state dice que Codex ve imágenes", JSON.stringify(st10.data?.model?.input) === JSON.stringify(["text", "image"]), st10.data?.model);
  const turnImg = async (message) => {
    const done = new Promise((r) => {
      const n = w10.events.filter((e) => e.type === "agent_settled").length;
      const iv = setInterval(() => w10.events.filter((e) => e.type === "agent_settled").length > n && (clearInterval(iv), r()), 50);
      setTimeout(() => (clearInterval(iv), r()), 30_000);
    });
    const resp = await w10.req({ type: "prompt", message, images: [{ type: "image", data: PNG, mimeType: "image/png" }] });
    await done;
    return resp;
  };
  await turnImg("¿Qué dice la captura?");
  await turnImg("¿Y ahora?");
  const seen10 = existsSync(imgLog) ? readFileSync(imgLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  const a10 = readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).slice(-2);
  check("adjuntos: la imagen le llega a Codex al abrir el hilo y al retomarlo (--image, con su contenido)", seen10.length === 2 && seen10.every((s) => s.length === 1 && s[0].data === PNG && /\.png$/.test(s[0].path)), seen10);
  check("adjuntos: --image va después del `-` (no se come el stdin) y `resume` también la lleva", a10.length === 2 && a10.every((a) => a.indexOf("--image") > a.indexOf("-")) && a10[1][1] === "resume", a10);
  check("adjuntos: el archivo temporal de la imagen se borra al terminar", seen10.length === 2 && seen10.every((s) => !existsSync(s[0].path)), seen10.map((s) => s[0]?.path));
  const file10 = st10.data.sessionFile;
  await w10.stop();
  const users10 = readFileSync(file10, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.type === "message" && e.message.role === "user");
  check("adjuntos: la conversación guarda la imagen como la guarda Pi", users10.length === 2 && users10.every((e) => e.message.content[1]?.type === "image" && e.message.content[1].data === PNG), users10.map((e) => e.message.content.map((b) => b.type)));

  // 11. Conectores (engine/lib/conectores.ts): los de todos y los de su proyecto, con el mismo permiso que con los demás
  //     modelos: leer no pregunta, escribir sí. Una variable que mencionan le llega aunque Codex vacíe el entorno.
  {
    const notas = join(dir, "notas11.txt");
    const conf = { command: process.execPath, args: [join(here, "fixtures", "fake-mcp.mjs")], env: { NOTAS_FILE: notas, NOTAS_KEY: "${LLAVE_DE_NOTAS}" }, exposure: "deferred" };
    mkdirSync(join(agent, "conectores-proyecto"), { recursive: true });
    writeFileSync(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { notas: conf, apagado: { ...conf, enabled: false }, roto: { ...conf, env: { FAKE_MCP_DIE: "1" } } } }));
    writeFileSync(join(agent, "conectores-proyecto", "mcp.json"), JSON.stringify({ mcpServers: { de_tienda: { ...conf, projects: ["tienda"] }, de_blog: { ...conf, projects: ["blog"] } } }));
    const asked11 = [];
    const steps = [{ tool: "mcp__notas__ver_nota", input: {} }, { tool: "mcp__de_tienda__crear-nota", input: { texto: "hola" } }, { tool: "mcp__roto__ver_nota", input: {} }];
    const w11 = start(["--session-id", "r-11"], steps, (d) => (asked11.push(d.title), { value: "Permitir una vez" }), { PILAS_PROJECT_ID: "tienda", LLAVE_DE_NOTAS: "secreta" });
    await w11.turn("usa mis notas");
    const names = [...new Set(lastArgs().map((a) => /^mcp_servers\.(\w+)\./.exec(a)?.[1]).filter(Boolean))].sort();
    check("conectores: los encendidos de todos y de su proyecto", JSON.stringify(names) === '["de_tienda","notas","roto"]', names);
    const ends = w11.events.filter((e) => e.type === "tool_execution_end").map((e) => e.result?.content?.[0]?.text ?? "");
    check("conectores: leen y escriben, con su llave", ends.some((t) => /sin notas/.test(t)) && ends.some((t) => t === "guardada con secreta") && readFileSync(notas, "utf8") === "hola\n", ends);
    check("conectores: el que no se conecta se avisa y no detiene a los demás", ends.some((t) => /«roto» no se pudo conectar/.test(t)) && w11.events.some((e) => e.method === "notify" && /«roto» no se conectó/.test(e.message)), ends);
    check("conectores: escribir pregunta", asked11.some((t) => /«de_tienda»/.test(t)), asked11);
    check("conectores: leer no pregunta", !asked11.some((t) => /«notas»/.test(t)), asked11);
    await w11.stop();
    const wNo = start(["--session-id", "r-11b"], [steps[1]], (d) => (d.title, { value: "Rechazar" }), { PILAS_PROJECT_ID: "tienda" });
    await wNo.turn("guarda otra");
    check("conectores: si dices que no, no lo hace", readFileSync(notas, "utf8") === "hola\n");
    await wNo.stop();
    rmSync(join(agent, "mcp.json"));
    rmSync(join(agent, "conectores-proyecto"), { recursive: true });
  }
} catch (e) {
  console.log("FALLA  excepción:", e?.stack ?? e);
  fail++;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `\n${fail} fallas` : "\ntodo OK");
process.exit(fail ? 1 : 0);
