// Pruebas de engine/workers/claude-rpc.ts (Claude Code como quien hace la tarea) sin gastar: un Claude
// Code falso (fixtures/fake-claude-stream.mjs) en una carpeta temporal.
//   node engine/scripts/claude-worker-test.mjs
// Cubre: el protocolo RPC de Pi (get_state, prompt, stats, último texto), eventos traducidos (bash,
// write, edit), permisos con la política de Pilas (lo riesgoso pregunta con 🔐; «Rechazar» lo niega y
// Claude ve el motivo), dontAsk sin respuesta = no corre, archivo de sesión con formato de Pi,
// reanudar la conversación (--resume y costo acumulado) y /pilas-permissions.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const dir = mkdtempSync(join(tmpdir(), "pilas-ccw-"));
const project = join(dir, "proyecto");
const agent = join(dir, "agent");
const sessions = join(dir, "sesiones");
mkdirSync(join(project, ".git"), { recursive: true });
mkdirSync(agent, { recursive: true });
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
  const w = start(["--session-id", "r-prueba", "--name", "Mi tarea"], plan, (d) => (asked.push(d.title), { value: "Rechazar" }));
  const st = await w.req({ type: "get_state" });
  check("get_state: modelo claude-code/sonnet y archivo de sesión", st.success && st.data.model.provider === "claude-code" && st.data.model.id === "sonnet" && existsSync(st.data.sessionFile), st);
  const { resp, end } = await w.turn("Arregla a.txt");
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
} catch (e) {
  console.log("FALLA  excepción:", e?.stack ?? e);
  fail++;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `\n${fail} fallas` : "\ntodo OK");
process.exit(fail ? 1 : 0);
