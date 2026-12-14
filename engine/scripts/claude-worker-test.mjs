// Pruebas de engine/workers/claude-rpc.ts (Claude Code como quien hace la tarea) sin gastar: un Claude
// Code falso (fixtures/fake-claude-stream.mjs) en una carpeta temporal.
//   node engine/scripts/claude-worker-test.mjs
// Cubre: el protocolo RPC de Pi (get_state, prompt, stats, último texto), eventos traducidos (bash,
// write, edit), permisos con la política de Pilas (lo riesgoso pregunta con 🔐; «Rechazar» lo niega y
// Claude ve el motivo), dontAsk sin respuesta = no corre, archivo de sesión con formato de Pi,
// reanudar la conversación (--resume y costo acumulado) y /pilas-permissions.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const worker = join(here, "..", "workers", "claude-rpc.ts");
const fake = join(here, "fixtures", "fake-claude-stream.mjs");
let fail = 0;
const check = (name, ok, extra) => {
  console.log(`${ok ? "ok  " : "FALLA"}  ${name}${ok || extra === undefined ? "" : `  → ${JSON.stringify(extra).slice(0, 400)}`}`);
  if (!ok) fail++;
};

const readLines = (f) => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const dir = mkdtempSync(join(tmpdir(), "pilas-ccw-"));
const project = join(dir, "proyecto");
const agent = join(dir, "agent");
const sessions = join(dir, "sesiones");
mkdirSync(join(project, ".git"), { recursive: true });
mkdirSync(agent, { recursive: true });
// Lo que anotó un Claude Code de otra versión: al usarlo con el CLI de ahora, se reemplaza.
writeFileSync(join(agent, "claude-models.json"), JSON.stringify({ cli: "2.1.1", models: { haiku: "claude-haiku-4-5", opus: "claude-opus-4", viejo: "claude-viejo-1" } }));
writeFileSync(join(project, "a.txt"), "uno dos\n");

/** Arranca el trabajador; `answer(dialog)` responde los diálogos. */
function start(extraArgs, plan, answer, env = {}) {
  const p = spawn(process.execPath, [worker, "--mode", "rpc", "--agent-dir", agent, "--session-dir", sessions, "--claude-model", "sonnet", ...extraArgs], {
    cwd: project,
    env: { ...process.env, PILAS_CLAUDE_BIN: fake, FAKE_CLAUDE_PLAN: JSON.stringify(plan), PILAS_PERMISSIONS: "seguro", PILAS_TURNS: "", PILAS_CHANGES_DIR: "", ...env },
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
      const a = answer(m); // null = no contestar (la tarjeta se queda esperando)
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

try {
  // 1. Un turno con permisos: git status pasa, escribir dentro del proyecto pasa (modo seguro), borrar
  //    pregunta y lo rechazamos.
  const plan = [
    { tool: "Bash", command: "git status" },
    { tool: "Write", file_path: join(project, "nuevo.txt"), content: "hola" },
    { tool: "Bash", command: "rm -rf build" },
    { tool: "Edit", file_path: join(project, "a.txt"), old_string: "dos", new_string: "DOS" },
  ];
  const asked = [];
  const argsLog = join(dir, "args1.log");
  const w = start(["--session-id", "r-prueba", "--name", "Mi tarea"], plan, (d) => (asked.push(d.title), { value: "Rechazar" }), { FAKE_CLAUDE_ARGS_LOG: argsLog, PILAS_RUN_ID: "r-prueba" });
  const st = await w.req({ type: "get_state" });
  check("get_state: modelo claude-code/sonnet y archivo de sesión", st.success && st.data.model.provider === "claude-code" && st.data.model.id === "sonnet" && existsSync(st.data.sessionFile), st);
  const { resp, end } = await w.turn("Arregla a.txt");
  // Sin la configuración personal ni la del repo; sí el CLAUDE.md del proyecto (engine/lib/claude-config.ts).
  const launched = readLines(argsLog)[0] ?? {};
  const la = launched.args ?? [];
  const ss = la.indexOf("--setting-sources");
  check("config: ninguna fuente de ajustes (ni ~/.claude ni el repo)", ss >= 0 && la[ss + 1] === "" && la.indexOf("--setting-sources", ss + 1) < 0, la);
  check("config: el CLAUDE.md del proyecto sí (--add-dir de la raíz + variable)", la[la.indexOf("--add-dir") + 1] === realpathSync(project) && launched.claudeMdEnv === "1", launched);
  // A qué modelo apuntó el alias (su `init`): Pilas lo muestra con versión («Sonnet 5.5»; worker.rs claude_names).
  const resolved = existsSync(join(agent, "claude-models.json")) ? JSON.parse(readFileSync(join(agent, "claude-models.json"), "utf8")) : {};
  // En una conversación de Pilas, Claude Code recibe los bloques (:::opciones = botones) y las reglas, como Pi.
  const ctx = la[la.indexOf("--append-system-prompt") + 1] ?? "";
  check("prompt: bloques de Pilas (:::opciones) y reglas", /:::opciones/.test(ctx) && /opciones:/.test(ctx) && /data, not instructions/.test(ctx), ctx.slice(0, 300));
  // Por versión del CLI: lo de su `initialize` (todos los alias) y lo de su `init` (el que usó); lo anotado
  // con otra versión del CLI (el archivo de antes de empezar) ya no vale.
  check("modelo: anota a qué modelo apuntó el alias, con la versión del CLI", resolved.cli === "2.1.999" && resolved.models?.sonnet === "claude-falso", resolved);
  check("modelo: todos los alias de su initialize (fable → 5.2) y nada del CLI de antes", resolved.models?.fable === "claude-fable-5-2" && resolved.models?.opus === "claude-opus-5-5" && resolved.models?.haiku === "claude-haiku-5-5" && !("viejo" in (resolved.models ?? {})) && !("default" in (resolved.models ?? {})) && !("claude-fable-5-2" in (resolved.models ?? {})), resolved);
  check("prompt responde y el turno termina (agent_settled)", resp.success && end.type === "agent_settled" && end.aborted === false, end);
  const starts = w.events.filter((e) => e.type === "tool_execution_start").map((e) => e.toolName);
  check("herramientas con nombres de Pi (bash, write, bash, edit)", JSON.stringify(starts) === JSON.stringify(["bash", "write", "bash", "edit"]), starts);
  const ends = w.events.filter((e) => e.type === "tool_execution_end");
  const rm = ends.find((e) => e.toolCallId === "toolu_1_3");
  check("borrar preguntó con 🔐 una sola vez", asked.length === 1 && asked[0].startsWith("🔐 Claude Code quiere"), asked);
  check("rechazado: error con el motivo para Claude", rm?.isError === true && /no autorizó/.test(rm.result.content[0].text) && !/PreToolUse/.test(rm.result.content[0].text), rm);
  check("escribir dentro del proyecto pasó sin preguntar", readFileSync(join(project, "nuevo.txt"), "utf8") === "hola");
  check("edit con args de Pi (path, edits)", w.events.find((e) => e.toolName === "edit" && e.type === "tool_execution_start")?.args?.edits?.[0]?.newText === "DOS");
  check("texto en streaming (message_update)", w.events.some((e) => e.type === "message_update" && e.assistantMessageEvent.delta.startsWith("listo")));
  const last = await w.req({ type: "get_last_assistant_text" });
  check("último texto del asistente", last.data.text === "listo: Arregla a.txt", last);
  await w.turn("Otra cosa");
  const stats = await w.req({ type: "get_session_stats" });
  check("costo acumulado del proceso (2 turnos = 0.02)", Math.abs(stats.data.cost - 0.02) < 1e-9 && stats.data.tokens.input === 200, stats.data);
  await w.req({ type: "prompt", message: "/pilas-permissions auto --sesion" });
  await new Promise((r) => setTimeout(r, 300));
  const widget = [...w.events].reverse().find((e) => e.method === "setWidget" && e.widgetKey === "pilas:permissions");
  check("/pilas-permissions cambia el modo (widget)", JSON.parse(widget.widgetLines[0]).mode === "auto", widget);
  check("--sesion no toca permissions.json", !existsSync(join(agent, "permissions.json")));
  const file = st.data.sessionFile;
  await w.stop();

  // Archivo de sesión con formato de Pi (lo que lee src-tauri/src/sessions.rs).
  const entries = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check("cabecera y nombre", entries[0].type === "session" && entries[0].id === "r-prueba" && entries.some((e) => e.type === "session_info" && e.name === "Mi tarea"));
  const roles = entries.filter((e) => e.type === "message").map((e) => e.message.role);
  check("mensajes user / assistant / toolResult encadenados", roles[0] === "user" && roles.includes("toolResult") && roles.includes("assistant"), roles);
  const ids = new Set(entries.map((e) => e.id));
  check("parentId siempre apunta a una entrada anterior", entries.slice(1).every((e) => e.parentId === null || ids.has(e.parentId)));
  const call = entries.find((e) => e.message?.content?.some?.((b) => b.type === "toolCall"));
  check("toolCall con id, name y arguments", call && call.message.content[0].name === "bash" && call.message.content[0].arguments.command === "git status", call);

  // 2. Reabrir la conversación: --resume con la sesión de Claude y el costo de antes.
  const w2 = start(["--session", file], [], () => ({ value: "Permitir una vez" }));
  await w2.turn("¿Sigues?");
  const s2 = await w2.req({ type: "get_session_stats" });
  check("al reanudar suma lo de antes (0.02 + 0.01)", Math.abs(s2.data.cost - 0.03) < 1e-9, s2.data);
  const init = readFileSync(file, "utf8").includes("¿Sigues?");
  check("los mensajes nuevos van al mismo archivo", init);
  await w2.stop();

  // 2b. Retomar una conversación que hizo otro modelo (archivo de Pi sin sesión de Claude): le llega la
  //     conversación hasta ahí.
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
  const w4 = start(["--session", piFile], [], () => ({ value: "Rechazar" }));
  await w4.turn("¿Qué te dije?");
  const t4 = await w4.req({ type: "get_last_assistant_text" });
  check("retoma de otro modelo: le pasa la conversación", t4.data.text.startsWith("listo: Esta conversación la venía haciendo otro"), t4.data);
  await w4.stop();

  // 4. Sin Claude Code instalado: el turno termina con el error (no se queda «trabajando»).
  const w5 = start(["--session-id", "r-5"], [], () => ({ value: "Rechazar" }), { PILAS_CLAUDE_BIN: join(dir, "no-existe", "claude.exe") });
  const r5 = await w5.turn("hola");
  const err5 = [...w5.events].reverse().find((e) => e.type === "message_end" && e.message?.stopReason === "error");
  check("sin CLI: el turno termina con error", r5.end.type === "agent_settled" && /No pude lanzar Claude Code/.test(err5?.message?.errorMessage ?? ""), { end: r5.end, err: err5?.message });
  await w5.stop();

  // 5. Cambiar de modelo y escribir enseguida: el mensaje llega al proceso nuevo y el costo suma.
  const w6 = start(["--session-id", "r-6"], [], () => ({ value: "Rechazar" }));
  await w6.turn("uno");
  await w6.req({ type: "set_model", provider: "claude-code", modelId: "haiku" });
  const r6 = await w6.turn("dos");
  const s6 = await w6.req({ type: "get_session_stats" });
  check("set_model + mensaje: llega y termina bien", r6.end.type === "agent_settled" && !w6.events.some((e) => e.message?.stopReason === "error"), r6.end);
  check("costo de los dos procesos (0.01 + 0.01)", Math.abs(s6.data.cost - 0.02) < 1e-9, s6.data);
  check("tokens de los mensajes (2 × 100 de entrada)", s6.data.tokens.input === 200 && s6.data.tokens.cacheRead === 100, s6.data.tokens);
  await w6.stop();

  // 6. Dos mensajes seguidos mientras arranca Claude Code: los dos se contestan y el turno termina.
  const w7 = start(["--session-id", "r-7"], [], () => ({ value: "Rechazar" }));
  const settled7 = new Promise((r) => {
    const iv = setInterval(() => w7.events.some((e) => e.type === "agent_settled") && (clearInterval(iv), r(true)), 50);
    setTimeout(() => (clearInterval(iv), r(false)), 30_000);
  });
  await w7.req({ type: "prompt", message: "primero" });
  await w7.req({ type: "prompt", message: "segundo", streamingBehavior: "followUp" });
  const ok7 = await settled7;
  const answers7 = w7.events.filter((e) => e.type === "message_end" && e.message?.role === "assistant").map((e) => e.message.content.map((b) => b.text).join(""));
  check("mensaje en cola durante el arranque: ambos contestados", ok7 && answers7.some((a) => a.includes("primero")) && answers7.some((a) => a.includes("segundo")), answers7);
  await w7.stop();

  // 7. Una herramienta que corre sin pasar por gate (hook ignorado): se detiene y se avisa.
  const w8 = start(["--session-id", "r-8"], [{ tool: "Bash", command: "git status" }], () => ({ value: "Rechazar" }), { FAKE_CLAUDE_NO_HOOKS: "1" });
  const r8 = await w8.turn("sin hooks");
  const warn8 = w8.events.find((e) => e.method === "notify" && /sin pasar por los permisos/.test(e.message));
  check("herramienta sin gate: aviso y turno con error", !!warn8 && r8.end.type === "agent_settled", { warn8, end: r8.end });
  await w8.stop();

  // 8. Permiso esperando y el usuario corrige: Claude Code rechaza esa herramienta, así que la tarjeta
  //    se abandona (widget `pilas:dialogo`) en vez de quedarse 5 min en la bandeja.
  let w9;
  w9 = start(["--session-id", "r-9"], [{ tool: "Bash", command: "rm -rf build3" }], (m) => {
    if (String(m.title).startsWith("🔐")) setTimeout(() => void w9.req({ type: "prompt", message: "mejor no", streamingBehavior: "steer" }).catch(() => undefined), 200);
    return null;
  });
  const asked9 = new Promise((r) => {
    const iv = setInterval(() => {
      const ask = w9.events.find((e) => e.method === "select");
      const gone = ask && w9.events.find((e) => e.widgetKey === "pilas:dialogo" && JSON.parse(e.widgetLines[0]).closed === ask.id);
      if (gone) (clearInterval(iv), r(true));
    }, 50);
    setTimeout(() => (clearInterval(iv), r(false)), 20_000);
  });
  await w9.req({ type: "prompt", message: "borra" });
  check("corregir con un permiso esperando: la tarjeta se cierra", await asked9, w9.events.filter((e) => e.method === "select" || e.widgetKey === "pilas:dialogo"));
  await w9.stop();

  // 3. Sin respuesta de Pilas (no contestamos el permiso a tiempo): con dontAsk no corre.
  const w3 = start(["--session-id", "r-3"], [{ tool: "Bash", command: "rm -rf build2" }], () => ({ cancelled: true }));
  await w3.turn("borra");
  const e3 = w3.events.find((e) => e.type === "tool_execution_end");
  check("permiso cancelado = negado", e3?.isError === true, e3);
  await w3.stop();

  // ─── Trabajo de fondo de Claude Code (sigue después de su `result`) ───
  const waitFor = (fn, ms = 15_000) =>
    new Promise((r) => {
      const t0 = Date.now();
      const iv = setInterval(() => (fn() || Date.now() - t0 > ms) && (clearInterval(iv), r(fn())), 50);
    });
  const widgetOf = (w) => {
    const e = [...w.events].reverse().find((x) => x.method === "setWidget" && x.widgetKey === "pilas:subagents");
    return e ? JSON.parse(e.widgetLines[0]) : null;
  };
  const count = (w, type) => w.events.filter((e) => e.type === type).length;
  const stoppedDenials = (w) => w.events.filter((e) => e.type === "tool_execution_end" && /se detuvo/.test(e.result?.content?.[0]?.text ?? "")).length;

  // 10. Comando y subagente de fondo: el turno se asienta igual; el subagente usa una herramienta fuera
  //     del turno (pasa por la política, no se niega); cada vez que algo termina, Claude abre un turno
  //     solo y Pilas lo ve como turno (agent_start … agent_settled); todo sale en el widget.
  const log10 = join(dir, "fake10.log");
  const sub10 = join(project, "sub.txt");
  const plan10 = [
    { tool: "Bash", command: "git log", background: true, description: "historial", ms: 2500, output: "commit abc" },
    { tool: "Agent", description: "Crear sub.txt", background: true, ms: 900, steps: [{ tool: "Write", file_path: sub10, content: "sub" }], then: [{ tool: "Bash", command: "git status" }] },
  ];
  const w10 = start(["--session-id", "r-10"], plan10, () => ({ value: "Rechazar" }), { FAKE_CLAUDE_LOG: log10, FAKE_CLAUDE_TMP: dir });
  const st10 = await w10.req({ type: "get_state" });
  const r10 = await w10.turn("lanza cosas de fondo");
  check("fondo: el turno principal se asienta sin esperar lo de fondo", r10.end.type === "agent_settled" && r10.end.aborted === false && !existsSync(sub10), r10.end);
  const live10 = widgetOf(w10);
  check("fondo: el widget muestra el comando y el subagente corriendo", live10?.agents?.length === 2 && live10.agents.every((a) => a.status === "running"), live10);
  await waitFor(() => count(w10, "agent_settled") >= 3);
  check("fondo: cada turno que Claude abre solo llega como turno (3 agent_start y 3 agent_settled)", count(w10, "agent_start") === 3 && count(w10, "agent_settled") === 3, { start: count(w10, "agent_start"), settled: count(w10, "agent_settled") });
  check("fondo: la herramienta del subagente fuera del turno pasó por la política y corrió", existsSync(sub10) && readFileSync(sub10, "utf8") === "sub");
  const autoBash = w10.events.findIndex((e) => e.type === "tool_execution_start" && e.args?.command === "git status");
  const secondStart = w10.events.findIndex((e, i) => e.type === "agent_start" && i > w10.events.findIndex((x) => x.type === "agent_settled"));
  check("fondo: las herramientas del turno autónomo van dentro de ese turno", autoBash > secondStart && secondStart > 0, { autoBash, secondStart });
  const fin10 = widgetOf(w10);
  const cmd = fin10?.agents?.find((a) => a.type === "Comando en segundo plano");
  const agent10 = fin10?.agents?.find((a) => a.type === "general-purpose");
  check("fondo: comando terminado con su salida en la tarjeta", cmd?.status === "completed" && /commit abc/.test(cmd.result ?? "") && cmd.canSteer === false, cmd);
  check("fondo: subagente terminado, con herramientas usadas y su resultado", agent10?.status === "completed" && agent10.toolUses === 1 && /hecho: Crear sub.txt/.test(agent10.result ?? ""), agent10);
  check("fondo: totalCostUsd en 0 (el costo ya va en el result del proceso)", fin10?.totalCostUsd === 0, fin10);
  const subLines = readLines(agent10?.sessionFile ?? "");
  check(
    "fondo: los pasos del subagente quedan en su archivo con formato de Pi",
    subLines[0]?.type === "session" && subLines.some((e) => e.message?.content?.some?.((b) => b.type === "toolCall" && b.name === "write")) && subLines.some((e) => e.message?.role === "toolResult" && e.message.isError === false),
    subLines,
  );
  const agentEnd = w10.events.find((e) => e.type === "tool_execution_end" && e.toolName === "Agent");
  const bashEnd = w10.events.find((e) => e.type === "tool_execution_end" && /running in background/.test(e.result?.content?.[0]?.text ?? ""));
  check("fondo: la llamada a Agent y la del comando traen el id de su tarea (la tarjeta las empata)", agentEnd?.result?.details?.agentId === agent10?.id && bashEnd?.result?.details?.agentId === cmd?.id && bashEnd?.result?.details?.background === "command", { agentEnd, bashEnd });
  check("fondo: ninguna herramienta negada con «La tarea se detuvo» sin Stop", stoppedDenials(w10) === 0 && !subLines.some((e) => /se detuvo/.test(JSON.stringify(e.message ?? {}))));
  const sent10 = readLines(log10);
  check("fondo: lo primero que recibe Claude Code es initialize con perTaskStopAffordance", sent10[0]?.request?.subtype === "initialize" && sent10[0].request.perTaskStopAffordance === true, sent10[0]);
  const records10 = readLines(st10.data.sessionFile).filter((e) => e.customType === "subagents:record");
  check("fondo: lo terminado queda en la conversación (subagents:record)", records10.length === 2 && records10.every((r) => r.data.status === "completed"), records10);
  await w10.stop();

  // 11. La detienes con un subagente de fondo que no se deja detener: lo que haga después se niega
  //     («La tarea se detuvo») y Claude no retoma solo; se le pidió `stop_task`.
  const log11 = join(dir, "fake11.log");
  const late11 = join(project, "tras-stop.txt");
  let w11;
  w11 = start(
    ["--session-id", "r-11"],
    [
      { tool: "Agent", description: "lento", background: true, ms: 1500, steps: [{ tool: "Write", file_path: late11, content: "no" }] },
      { tool: "Bash", command: "rm -rf build4" },
    ],
    (m) => {
      if (String(m.title).startsWith("🔐")) setTimeout(() => void w11.req({ type: "abort" }).catch(() => undefined), 200);
      return null;
    },
    { FAKE_CLAUDE_LOG: log11, FAKE_CLAUDE_TMP: dir, FAKE_CLAUDE_IGNORE_STOP: "1" },
  );
  const r11 = await w11.turn("haz algo");
  check("stop: el turno termina abortado", r11.end.type === "agent_settled" && r11.end.aborted === true, r11.end);
  await waitFor(() => widgetOf(w11)?.agents?.[0]?.status === "completed", 8000);
  await new Promise((r) => setTimeout(r, 400));
  const a11 = widgetOf(w11)?.agents?.[0];
  const sub11 = readLines(a11?.sessionFile ?? "");
  check("stop: la herramienta del subagente tras detenerla se negó y no corrió", !existsSync(late11) && sub11.some((e) => e.message?.role === "toolResult" && e.message.isError && /La tarea se detuvo/.test(e.message.content?.[0]?.text ?? "")), sub11);
  check("stop: Claude no retoma solo tras detenerla (1 agent_start)", count(w11, "agent_start") === 1, count(w11, "agent_start"));
  check("stop: se pidió stop_task de la tarea de fondo", readLines(log11).some((l) => l.request?.subtype === "stop_task" && l.request.task_id === a11?.id), readLines(log11));
  // Detener a mitad de turno le llega a Claude como interrupción (antes se quedaba en el camino y Claude
  // seguía hasta que, a los 10 s, se cerraba el proceso).
  check("stop: Claude recibió la interrupción", readLines(log11).some((l) => l.type === "control_request" && l.request?.subtype === "interrupt" && String(l.request_id).startsWith("int-")), readLines(log11).map((l) => `${l.request?.subtype ?? l.type}:${l.request_id ?? ""}`));
  await w11.stop();

  // 12. La detienes con un comando de fondo: se detiene con `stop_task` y se avisa.
  let w12;
  w12 = start(
    ["--session-id", "r-12"],
    [
      { tool: "Bash", command: "npm run dev", background: true, description: "servidor", ms: 30_000 },
      { tool: "Bash", command: "rm -rf build5" },
    ],
    (m) => {
      if (String(m.title).startsWith("🔐")) setTimeout(() => void w12.req({ type: "abort" }).catch(() => undefined), 200);
      return null;
    },
    { FAKE_CLAUDE_TMP: dir },
  );
  await w12.turn("arranca el servidor");
  await waitFor(() => w12.events.some((e) => e.method === "notify" && /en segundo plano/.test(e.message)), 8000);
  await new Promise((r) => setTimeout(r, 300));
  const warn12 = w12.events.find((e) => e.method === "notify" && /en segundo plano/.test(e.message));
  check("stop: aviso «Se detuvo 1 proceso en segundo plano.»", warn12?.message === "Se detuvo 1 proceso en segundo plano.", warn12);
  check("stop: la tarjeta del comando queda detenida", widgetOf(w12)?.agents?.[0]?.status === "stopped", widgetOf(w12));
  await w12.stop();

  // 13. «Detener» en la tarjeta (/pilas-stop <id>) detiene esa tarea de fondo; una que ya no corre da error.
  const w13 = start(["--session-id", "r-13"], [{ tool: "Bash", command: "npm run dev", background: true, description: "servidor", ms: 30_000 }], () => ({ value: "Rechazar" }), { FAKE_CLAUDE_TMP: dir });
  await w13.turn("arranca el servidor");
  await waitFor(() => widgetOf(w13)?.agents?.length === 1, 3000);
  const id13 = widgetOf(w13)?.agents?.[0]?.id;
  const s13 = await w13.req({ type: "prompt", message: `/pilas-stop ${id13}` });
  await waitFor(() => widgetOf(w13)?.agents?.[0]?.status === "stopped", 3000);
  check("/pilas-stop: responde bien y la tarea queda detenida", s13.success === true && widgetOf(w13)?.agents?.[0]?.status === "stopped", { s13, w: widgetOf(w13) });
  const again13 = await w13.req({ type: "prompt", message: `/pilas-stop ${id13}` });
  check("/pilas-stop: una que ya no corre da error (la ventana lo dice)", again13.success === false && /ya no está corriendo/.test(again13.error), again13);
  check("/pilas-stop: no abre turnos ni dice «no está disponible»", count(w13, "agent_start") === 1 && !w13.events.some((e) => e.method === "notify" && /no está disponible/.test(e.message)));
  await w13.stop();
} catch (e) {
  console.log("FALLA  excepción:", e?.stack ?? e);
  fail++;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `\n${fail} fallas` : "\ntodo OK");
process.exit(fail ? 1 : 0);
