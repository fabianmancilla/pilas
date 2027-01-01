// Pruebas de engine/workers/claude-rpc.ts (Claude Code como quien hace la tarea) sin gastar: un Claude
// Code falso (fixtures/fake-claude-stream.mjs) en una carpeta temporal.
//   node engine/scripts/claude-worker-test.mjs
// Cubre: el protocolo RPC de Pi (get_state, prompt, stats, último texto), eventos traducidos (bash,
// write, edit), permisos con la política de Pilas (lo riesgoso pregunta con 🔐; «Rechazar» lo niega y
// Claude ve el motivo), dontAsk sin respuesta = no corre, archivo de sesión con formato de Pi,
// reanudar la conversación (--resume y costo acumulado) y /pilas-permissions; lo que escribes mientras
// trabaja (la fila); el trabajo de fondo; y el «Subagente de Pilas» (Claude lanza un Pi real con un modelo
// falso en localhost: permisos, turnos, tarjeta, costo, detenerlo y modelo no disponible).
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { ClaudeChanges } from "../lib/claude-changes.ts";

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
      waiters.get(m.id)({ ...m, after: events.length }); // cuántos eventos salieron antes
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

const waitFor = (fn, ms = 15_000) =>
  new Promise((r) => {
    const t0 = Date.now();
    const iv = setInterval(() => (fn() || Date.now() - t0 > ms) && (clearInterval(iv), r(fn())), 50);
  });
const count = (w, type) => w.events.filter((e) => e.type === type).length;
/** Órdenes que llegan juntas: el trabajador las lee de un jalón, sin que alcance a pasar nada en medio. */
const together = (w, orders) => {
  w.p.stdin.cork();
  const all = Promise.all(orders());
  w.p.stdin.uncork();
  return all;
};
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

/** Lo que escribes mientras trabaja: el mismo contrato que Pi. Cada caso es su propia conversación, todas a la vez. */
async function queueTests() {
  const step = (command, ms, more = {}) => ({ tool: "Bash", command, ms, ...more });
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const open = async (id, plan, env = {}, args = ["--session-id", `r-fila-${id}`]) => {
    const w = start(args, plan, () => null, { FAKE_CLAUDE_LOG: join(dir, `fila-${id}.log`), FAKE_CLAUDE_ARGS_LOG: join(dir, `fila-${id}-args.log`), ...env });
    w.state = async () => (await w.req({ type: "get_state" })).data;
    w.say = async (message, how = "followUp", images) => (await w.req({ type: "prompt", message, streamingBehavior: how, images })).data.disposition;
    w.clear = async () => (await w.req({ type: "clear_queue" })).data;
    w.settled = (n = 1) => waitFor(() => count(w, "agent_settled") >= n, 20_000);
    w.queue = () => w.events.filter((e) => e.type === "queue_update").map((e) => e.followUp);
    w.file = (await w.state()).sessionFile;
    /** Lo que quedó en la conversación, en orden. */
    w.told = () =>
      readLines(w.file)
        .filter((e) => e.type === "message")
        .map(({ message: m }) => (m.role === "toolResult" ? "(paso)" : m.content.map((b) => b.text ?? (b.type === "toolCall" ? `→ ${b.arguments.command}` : `[${b.type}]`)).join(" ")));
    /** Lo que recibió Claude, en orden: tus mensajes y las órdenes. */
    w.got = () => readLines(join(dir, `fila-${id}.log`)).map((l) => (l.type === "user" ? l.message.content : l.request.subtype));
    /** Solo tus mensajes. */
    w.heard = () => readLines(join(dir, `fila-${id}.log`)).flatMap((l) => (l.type === "user" ? [[l.message.content].flat().map((b) => b.text ?? (b.type ? `[${b.type}]` : b)).join(" ")] : []));
    return w;
  };
  /** Una conversación que ya trabaja en «A» (`until`: el evento que lo dice). */
  const working = async (id, plan, env, until = "tool_execution_start") => {
    const w = await open(id, plan, env);
    await w.say("A", undefined);
    await waitFor(() => count(w, until) > 0);
    return w;
  };
  /** Detener en cuanto lo mandas: no alcanza a llegarle. */
  const tooSoon = (w, message, images) => together(w, () => [w.say(message, undefined, images), w.req({ type: "abort" })]);
  await Promise.all([
    (async () => {
      const w = await working("lee", [step("echo uno", 1500), step("echo dos")]);
      const said = [await w.say("igual"), await w.say("igual", "followUp", [{ type: "image", data: PNG, mimeType: "image/png" }])];
      check("fila: escribir mientras trabaja contesta «queued» y dice qué falta por leer", same(said, ["queued", "queued"]) && same(w.queue(), [["igual"], ["igual", "igual"]]) && (await w.state()).pendingMessageCount === 2, { said, queue: w.queue() });
      check("fila: no entra a la conversación hasta que lo lee", !w.told().includes("igual") && !w.events.some((e) => e.message?.role === "user" && e.message.content[0].text === "igual"), w.told());
      check("fila: la tarea termina aunque un solo `result` conteste los tres", await w.settled());
      check("fila: dos iguales (uno con imagen) entran una vez cada uno, en su lugar", same(w.told().slice(0, 7), ["A", "→ echo uno", "(paso)", "igual", "igual [image]", "→ echo dos", "(paso)"]) && w.told().length === 8, w.told());
      const at = (type, i) => w.events.map((e, k) => (e.type === type ? k : -1)).filter((k) => k >= 0)[i];
      check("fila: sale de la fila antes de entrar a la conversación", same(w.queue().slice(2), [["igual"], []]) && at("queue_update", 2) < w.events.findIndex((e) => e.type === "message_start" && e.message.content?.[0]?.text === "igual"), w.queue());
      check("fila: lo que ya leyó no se devuelve", same(await w.clear(), { steering: [], followUp: [] }) && w.queue().length === 4 && (await w.state()).pendingMessageCount === 0, w.queue());
      await w.stop();
    })(),
    (async () => {
      const w = await working("redacta", [], { FAKE_CLAUDE_REPLY_MS: "1500" }, "message_update");
      await w.say("B");
      await w.settled();
      check("fila: escrito mientras redacta su respuesta, abre su propio turno y la tarea termina una vez", same(w.told(), ["A", "listo: A", "B", "listo: B"]) && count(w, "agent_settled") === 1, w.told());
      await w.stop();
    })(),
    (async () => {
      const w = await working("saca", [step("echo uno", 1500)]);
      await w.say("B");
      await w.say("C con\n  su  texto tal cual ");
      const out = await w.clear();
      check("sacar de la fila: devuelve lo que no ha leído, en orden y tal como llegó", same(out, { steering: [], followUp: ["B", "C con\n  su  texto tal cual "] }) && same(w.queue().at(-1), []), { out, queue: w.queue() });
      await w.settled();
      check("sacar de la fila: ya no lo lee ni queda en la conversación", same(w.told(), ["A", "→ echo uno", "(paso)", "listo: A"]) && (await w.state()).pendingMessageCount === 0, w.told());
      // Recién escrito, antes de que le llegue: tampoco lo lee.
      const [, , early] = await together(w, () => [w.say("D", undefined), w.say("E"), w.clear()]);
      await w.settled(2);
      check("sacar de la fila algo que aún no le llegaba: no se le manda", same(early.followUp, ["E"]) && !w.got().includes("E"), { early, got: w.got() });
      await w.stop();
    })(),
    (async () => {
      const w = await working("detiene", [step("echo uno", 6000, { once: true })]);
      await w.say("B");
      const t0 = Date.now();
      await w.req({ type: "abort" });
      const took = Date.now() - t0;
      check("detener: contesta cuando el turno ya cerró, sin esperar al paso", w.events.at(-1)?.type === "agent_settled" && w.events.at(-1).aborted === true && took < 4000, { took, last: w.events.at(-1) });
      await new Promise((r) => setTimeout(r, 300));
      check("detener: lo que no leyó sigue en la fila y no se manda solo", count(w, "agent_start") === 1 && (await w.state()).pendingMessageCount === 1 && !w.told().includes("B"), w.told());
      check("detener: se le quita a Claude, sin cerrar el programa", w.got().includes("cancel_async_message") && readLines(join(dir, "fila-detiene-args.log")).length === 1, w.got());
      // Si no lo sacas, va después de lo que escribas (como con Pi).
      const next = await w.say("C", undefined);
      await w.settled(2);
      check("detener: si no lo sacas, lo lee después de tu siguiente mensaje", next === "started" && w.told().indexOf("C") > 0 && w.told().indexOf("B") > w.told().indexOf("C") && w.told().filter((x) => x === "B").length === 1 && (await w.state()).pendingMessageCount === 0, w.told());
      check("detener sin nada corriendo contesta", (await w.req({ type: "abort" })).success === true);
      await w.stop();
    })(),
    (async () => {
      const w = await working("vuelve", [step("echo uno", 6000, { once: true })]);
      await w.say("B");
      await w.req({ type: "abort" });
      const [out] = await together(w, () => [w.clear(), w.say("C", undefined)]);
      await w.settled(2);
      check("detener: sacarlo después lo devuelve y ya no lo lee, aunque escribas otra cosa a la vez", same(out.followUp, ["B"]) && same(w.queue().at(-1), []) && !w.told().includes("B") && w.told().at(-1) === "listo: C", { out, told: w.told() });
      await w.stop();
    })(),
    (async () => {
      const w = await working("cae", [step("echo uno", 1500, { once: true, dies: true })]);
      await w.say("B");
      await w.settled();
      const error = readLines(w.file).find((e) => e.message?.errorMessage)?.message.errorMessage;
      check("si Claude Code se cae: la tarea falla y lo que no leyó no se pierde", /se cerró/.test(error) && !w.told().includes("B") && same((await w.clear()).followUp, ["B"]), { error, told: w.told() });
      await w.say("C", undefined);
      await w.settled(2);
      check("y el siguiente mensaje sigue normal", w.told().at(-1) === "listo: C", w.told());
      await w.stop();
    })(),
    (async () => {
      const w = await working("cierra", [step("echo uno", 6000, { once: true })]);
      const [, said] = await together(w, () => [w.req({ type: "abort" }), w.say("D", "steer")]);
      await w.settled(2);
      check("lo que escribes mientras se detiene abre el siguiente turno: no se pierde", said === "started" && w.told().at(-1) === "listo: D" && w.told().filter((x) => x === "D").length === 1, { said, told: w.told() });
      await w.stop();
    })(),
    (async () => {
      const w = await working("corrige", [step("echo uno", 6000, { once: true })]);
      await w.say("B");
      const said = await w.say("C", "steer");
      await w.settled();
      check("corregir con algo en la fila: los dos entran una vez, se contestan y la tarea termina", said === "steered" && ["B", "C"].every((x) => w.told().filter((y) => y === x).length === 1) && /^listo: B\n(listo: )?C$/.test(w.told().filter((x) => x.startsWith("listo")).join("\n")) && count(w, "agent_settled") === 1, { said, told: w.told() });
      await w.stop();
    })(),
    (async () => {
      // El turno que Claude abre solo lee uno a medio paso («B») y otro llega cuando ya redacta («C»).
      const w = await working("fondo", [step("npm test", 300, { background: true, once: true, then: [step("echo uno", 1500)] })], { FAKE_CLAUDE_REPLY_MS: "1500", FAKE_CLAUDE_TMP: dir });
      await w.settled();
      await waitFor(() => count(w, "tool_execution_start") === 2);
      await w.say("B");
      await waitFor(() => w.events.some((e) => e.assistantMessageEvent?.delta?.startsWith("terminó")));
      await w.say("C");
      await w.settled(2);
      check("fila en el turno que Claude abre solo: los lee y la tarea termina", same(w.told().slice(-6), ["→ echo uno", "(paso)", "B", "terminó: npm test · listo: B", "C", "listo: C"]) && count(w, "agent_settled") === 2, w.told());
      await w.stop();
    })(),
    (async () => {
      const w = await working("viejo", [step("echo uno", 1500)], { FAKE_CLAUDE_OLD: "1" });
      await w.say("B");
      await w.settled();
      check("un Claude Code viejo (no repite lo que lee ni dice qué contestó): contesta los dos y termina", same(w.told(), ["A", "→ echo uno", "(paso)", "listo: A", "B", "→ echo uno", "(paso)", "listo: B"]) && same(w.queue(), [["B"], []]), w.told());
      await w.say("C", undefined);
      await waitFor(() => count(w, "tool_execution_start") === 3);
      await w.say("D");
      await w.req({ type: "abort" });
      check("y al detenerlo, lo que no se le puede quitar tampoco se pierde ni corre", w.events.at(-1)?.type === "agent_settled" && same((await w.clear()).followUp, ["D"]) && !w.told().includes("D"), w.told());
      await w.stop();
    })(),
    (async () => {
      const w = await working("sordo", [], { FAKE_CLAUDE_DEAF: "1", FAKE_CLAUDE_REPLY_MS: "60000" }, "message_update");
      await w.say("B");
      const t0 = Date.now();
      await w.req({ type: "abort" });
      const took = Date.now() - t0;
      check("si Claude Code no hace caso, se cierra y «detener» contesta en menos de los 10 s que espera Pilas", w.events.at(-1)?.type === "agent_settled" && took < 9000 && same((await w.clear()).followUp, ["B"]), { took, last: w.events.at(-1) });
      await w.stop();
    })(),
    (async () => {
      const w = await open("tarde", []);
      await tooSoon(w, "A", [{ type: "image", data: PNG, mimeType: "image/png" }]);
      await tooSoon(w, "B");
      await w.say("C", undefined);
      await w.settled(3);
      await tooSoon(w, "D"); // ya con el programa abierto
      await w.say("E", undefined);
      await w.settled(5);
      check("lo que detuviste antes de que le llegara va delante de lo siguiente, una vez y con su imagen", same(w.heard(), ["A\n\nB\n\nC [image]", "D\n\nE"]), w.heard());
      check("y en la conversación cada uno sigue en su lugar, una vez", same(w.told().filter((x) => !x.startsWith("listo")), ["A [image]", "B", "C", "D", "E"]) && w.told().at(-1) === "listo: D\n\nE", w.told());
      await w.stop();
    })(),
    (async () => {
      let w = await open("retoma", [], { PILAS_CLAUDE_BIN: join(dir, "no-existe.mjs") });
      const again = async () => (await w.stop(), (w = await open("retoma", [], {}, ["--session", w.file])));
      await w.say("A", undefined, [{ type: "image", data: PNG, mimeType: "image/png" }]); // se cierra sin decir nada
      await w.settled();
      await again();
      await tooSoon(w, "B");
      await again();
      await w.say("C", undefined);
      await w.settled();
      await again();
      await w.say("D", undefined);
      await w.settled();
      check("lo que no le llegó va delante de lo siguiente aunque la conversación la retome otro proceso, y ya no se repite", same(w.heard(), ["A\n\nB\n\nC [image]", "D"]), w.heard());
      await w.stop();
    })(),
    (async () => {
      const w = await open("relanza", [], { FAKE_CLAUDE_OLD: "1" });
      await together(w, () => [w.say("A", undefined), w.say("X", "steer")]);
      await w.settled();
      check("si hay que volver a lanzarlo, lleva todo lo que no le llegó: también la corrección", same(w.heard(), ["A\n\nX"]), w.heard());
      await w.stop();
    })(),
    (async () => {
      const w = await working("junto", [step("echo uno", 6000, { once: true })]);
      await together(w, () => [w.say("X", "steer"), w.req({ type: "abort" })]);
      await w.say("C", undefined);
      await w.settled(2);
      check("corregir y detener a la vez: la corrección va delante de lo siguiente, y lo que sí le llegó no se repite", same(w.heard(), ["A", "X\n\nC"]) && w.told().filter((x) => x === "X").length === 1, { heard: w.heard(), told: w.told() });
      await w.stop();
    })(),
  ]);
}

try {
  const queue = queueTests();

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
  // En una conversación de Pilas, Claude Code recibe los bloques (:::opciones = botones) y las reglas, como Pi.
  const ctx = la[la.indexOf("--append-system-prompt") + 1] ?? "";
  check("prompt: bloques de Pilas (:::opciones) y reglas", /:::opciones/.test(ctx) && /opciones:/.test(ctx) && /data, not instructions/.test(ctx), ctx.slice(0, 300));
  check("prompt responde y el turno termina (agent_settled)", resp.success && end.type === "agent_settled" && end.aborted === false, end);
  check("contesta que lo tiene cuando ya está en la conversación", w.events.slice(0, resp.after).some((e) => e.type === "message_end" && e.message.role === "user"), w.events.slice(0, resp.after).map((e) => e.type));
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

  const frictionIn = (f) => readLines(f).filter((e) => e.customType === "pilas-friction").map((e) => e.data);
  const err1 = frictionIn(file);
  check("lo que falló queda registrado con su comando, como con Pi", err1.length === entries.filter((e) => e.message?.role === "toolResult" && e.message.isError).length && err1[0].kind === "error_herramienta" && err1[0].detail.startsWith('bash {"command":"rm -rf build"} → ') && err1[0].at > 0, err1);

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

  // 2c. Ida y vuelta: otro modelo siguió la conversación y vuelve a Claude. Le llega solo lo de en medio, una vez.
  {
    const byOther = (asked, said) => {
      const last = readLines(file).at(-1).id;
      const e = (id, parentId, message) => `${JSON.stringify({ type: "message", id, parentId, message })}\n`;
      appendFileSync(file, e(`${asked}-1`, last, { role: "user", content: [{ type: "text", text: asked }] }) + e(`${asked}-2`, `${asked}-1`, { role: "assistant", content: [{ type: "text", text: said }], provider: "zai", model: "glm-5.4" }));
    };
    const answerOf = async (w, message) => (await w.turn(message), (await w.req({ type: "get_last_assistant_text" })).data.text);
    const backLog = join(dir, "vuelta.jsonl");
    byOther("busca el error", "Era la zona horaria");
    const w6 = start(["--session", file], [], () => null, { FAKE_CLAUDE_ARGS_LOG: backLog });
    const b1 = await answerOf(w6, "sigue tú");
    const mine = readLines(file).filter((e) => e.customType === "pilas-claude").at(-1).data.sessionId;
    check("al volver a Claude: sigue su sesión y le cuenta lo del otro modelo", b1.startsWith("listo: Desde tu última respuesta") && b1.includes("Era la zona horaria") && !b1.includes("Arregla a.txt") && readLines(backLog)[0].args.join(" ").includes(`--resume ${mine}`), b1);
    check("lo que ves en la conversación es tu mensaje, sin el relevo", readLines(file).filter((e) => e.message?.role === "user").at(-1).message.content[0].text === "sigue tú");
    check("el siguiente mensaje ya no lo repite", (await answerOf(w6, "y ahora")) === "listo: y ahora");
    await w6.stop();
    const w7 = start(["--session", file], [], () => null);
    check("ni al reabrirla", (await answerOf(w7, "otra vez")) === "listo: otra vez");
    await w7.stop();

    // 2d. Claude Code ya borró su conversación: abre otra con todo lo dicho, en el mismo mensaje.
    byOther("prueba", "Pasa");
    const w8 = start(["--session", file], [], () => null, { FAKE_CLAUDE_GONE: mine });
    const g1 = await answerOf(w8, "sigue");
    check("si ya borró la suya, recibe la conversación completa sin repetir el mensaje", g1.startsWith("listo: Esta conversación la venía haciendo otro") && ["Arregla a.txt", "zona horaria", "Pasa"].every((s) => g1.includes(s)), g1);
    const fresh = readLines(file).filter((e) => e.customType === "pilas-claude").at(-1).data;
    check("sin error a la vista, y ya con una suya", fresh.sessionId !== mine && !fresh.missed && !readLines(file).some((e) => e.message?.role === "assistant" && e.message.stopReason === "error"), fresh);
    check("y sigue normal", (await answerOf(w8, "gracias")) === "listo: gracias");
    await w8.stop();
  }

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

  // 5b. Razonamiento (docs/UX-RAZONAMIENTO.md): `--effort` del nivel elegido; «auto» = que decida Claude Code.
  const argsEffort = join(dir, "args-effort.log");
  const we = start(["--session-id", "r-effort"], [], () => ({ value: "Rechazar" }), { FAKE_CLAUDE_ARGS_LOG: argsEffort });
  const se0 = await we.req({ type: "set_thinking_level", level: "xhigh" });
  await we.turn("uno");
  const stE = await we.req({ type: "get_state" });
  await we.req({ type: "set_thinking_level", level: "auto" });
  await we.turn("dos");
  const runsE = readLines(argsEffort).map((l) => l.args);
  const effortOfArgs = (a) => (a.includes("--effort") ? a[a.indexOf("--effort") + 1] : null);
  check("razonamiento: --effort xhigh y get_state lo dice", se0.success && effortOfArgs(runsE[0] ?? []) === "xhigh" && stE.data.thinkingLevel === "xhigh", { se0, runsE: runsE.map(effortOfArgs), st: stE.data?.thinkingLevel });
  check("razonamiento: «auto» arranca otro proceso sin --effort", runsE.length === 2 && effortOfArgs(runsE[1]) === null, runsE.map(effortOfArgs));
  await we.stop();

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
  //    se abandona (widget `pilas:dialogo`) en vez de quedarse para siempre en la bandeja (los permisos no vencen).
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
  const file9 = (await w9.req({ type: "get_state" })).data.sessionFile;
  check("tu corrección a media tarea queda registrada", frictionIn(file9).some((f) => f.kind === "correccion_usuario" && f.detail === "mejor no"), frictionIn(file9));
  await w9.stop();

  // 8b. Muere quien preguntó (el proceso del hook) fuera de una corrección: la tarjeta también se cierra. Y el
  //     hook va con el tope de siete días: Claude Code lo cortaría a los 10 minutos.
  {
    const mine = new ClaudeChanges(project, undefined, {
      changes: false,
      gate: (_ev, gone) => new Promise((r) => gone.addEventListener("abort", () => (orphan.closed = true, r({ allow: false, reason: "se fue" })))),
    });
    const orphan = { closed: false };
    const [, settings] = await mine.start();
    const h = JSON.parse(readFileSync(settings, "utf8")).hooks.PreToolUse[0].hooks[0];
    check("el hook de permisos espera siete días", h.timeout === 604800, h);
    const c = spawn(h.command, { shell: true, env: { ...process.env, ...mine.env() }, stdio: ["pipe", "pipe", "inherit"], detached: process.platform !== "win32" });
    c.stdin.end(JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf x" } }));
    await new Promise((r) => setTimeout(r, 700));
    check("mientras no contestas, sigue esperando", c.exitCode === null && !orphan.closed);
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(c.pid), "/T", "/F"]);
    else process.kill(-c.pid, "SIGKILL");
    for (let i = 0; i < 100 && !orphan.closed; i++) await new Promise((r) => setTimeout(r, 50));
    check("muere el hook: la pregunta se retira", orphan.closed);
    await mine.stop();
  }

  // 8c. La carga de la conversación: cada respuesta guarda cuánto le cabe a SU modelo (no al chico que usó de
  //     paso), y si se llenó y resumió lo anterior, Pilas se entera con los mismos eventos que con Pi.
  {
    const w9 = start(["--session-id", "r-carga"], [{ tool: "compact" }], () => null);
    const file = (await w9.req({ type: "get_state" })).data.sessionFile;
    await w9.turn("hola");
    const kept = readLines(file).filter((e) => e.type === "message" && e.message.role === "assistant").at(-1)?.message.usage;
    check("la respuesta guarda cuánto le cabe a su modelo", kept?.contextWindow === 1_000_000 && kept.input === 100 && kept.cacheRead === 50, kept);
    await w9.turn("otra");
    const live = w9.events.filter((e) => e.type === "message_end").at(-1)?.message.usage;
    check("y desde el segundo turno se sabe en vivo", live?.contextWindow === 1_000_000, live);
    const start9 = w9.events.findIndex((e) => e.type === "compaction_start");
    const end9 = w9.events.find((e) => e.type === "compaction_end");
    check("se llenó: avisa que resume y cuánto quedó", start9 >= 0 && end9?.result.tokensBefore === 967_817 && end9.result.tokensAfter === 177_496 && !end9.aborted, end9);
    await w9.stop();
  }

  // 8d. «Otro camino» (sessions.rs › fork_before): sale de una copia de la conversación de Claude hasta ese punto,
  //     sin mandarle la transcripción; si Claude no puede abrirlo, lo dice y el siguiente mensaje sí la lleva.
  {
    const log = join(dir, "args-camino.log");
    const file = join(dir, "camino.jsonl");
    const m = (id, parentId, role, text) => ({ type: "message", id, parentId, message: { role, content: [{ type: "text", text }] } });
    const fork = [{ type: "session", version: 3, id: "r-camino", cwd: project }, m("a", null, "user", "ROJO"), m("b", "a", "assistant", "ok"), { type: "custom", customType: "pilas-claude", id: "c", parentId: "b", data: { fork: { sessionId: "S-1", at: "u-1" } } }];
    writeFileSync(file, fork.map((e) => `${JSON.stringify(e)}\n`).join(""));
    const w10 = start(["--session", file], [], () => null, { FAKE_CLAUDE_ARGS_LOG: log });
    await w10.turn("VERDE");
    const a = readLines(log).at(-1).args.join(" ");
    check("otro camino: copia la conversación de Claude hasta ese punto", a.includes("--resume S-1 --fork-session --resume-session-at u-1"), a);
    check("sin repetirle la transcripción", (await w10.req({ type: "get_last_assistant_text" })).data.text === "listo: VERDE");
    const own = readLines(file).filter((e) => e.customType === "pilas-claude").at(-1).data;
    check("y desde ahí tiene la suya, con su punto", own.sessionId?.startsWith("fake-") && own.at?.startsWith("uuid-") && !own.fork, own);
    await w10.stop();
    const w11 = start(["--session", file], [], () => null, { FAKE_CLAUDE_ARGS_LOG: log });
    await w11.turn("sigue");
    const again = readLines(log).at(-1).args.join(" ");
    check("al reabrirla sigue la suya, sin volver a copiar", again.includes(`--resume ${own.sessionId}`) && !again.includes("--fork-session"), again);
    await w11.stop();

    const file2 = join(dir, "camino2.jsonl");
    writeFileSync(file2, fork.map((e) => `${JSON.stringify(e)}\n`).join(""));
    const w12 = start(["--session", file2], [], () => null, { FAKE_CLAUDE_NO_FORK: "1" });
    const lost = await w12.turn("VERDE");
    const why = w12.events.filter((e) => e.type === "message_end").at(-1)?.message.errorMessage ?? "";
    check("si no puede abrir ese punto, lo dice claro", /Mándalo otra vez/.test(why), { why, lost });
    await w12.turn("VERDE");
    const told = (await w12.req({ type: "get_last_assistant_text" })).data.text;
    check("y al mandarlo otra vez lleva la transcripción, y tu mensaje una vez", /^listo: Esta conversación la venía haciendo[^]+Ahora sigue tú:\nVERDE$/.test(told) && told.split("VERDE").length === 2, told);
    await w12.stop();
  }

  // 3. Sin respuesta de Pilas (no contestamos el permiso a tiempo): con dontAsk no corre.
  const w3 = start(["--session-id", "r-3"], [{ tool: "Bash", command: "rm -rf build2" }], () => ({ cancelled: true }));
  await w3.turn("borra");
  const e3 = w3.events.find((e) => e.type === "tool_execution_end");
  check("permiso cancelado = negado", e3?.isError === true, e3);
  await w3.stop();

  // ─── Trabajo de fondo de Claude Code (sigue después de su `result`) ───
  const widgetOf = (w) => {
    const e = [...w.events].reverse().find((x) => x.method === "setWidget" && x.widgetKey === "pilas:subagents");
    return e ? JSON.parse(e.widgetLines[0]) : null;
  };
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
  const file11 = (await w11.req({ type: "get_state" })).data.sessionFile;
  check("stop: queda registrado que la detuviste", frictionIn(file11).filter((f) => f.kind === "turno_abortado").length === 1, frictionIn(file11));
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

  // ─── «Subagente de Pilas»: Claude Code lanza un Pi con otro modelo (engine/lib/pi-subagent.ts) ───
  // Un proveedor OpenAI-compatible falso en localhost («faux/m», con precio para medir el costo): si la
  // tarea dice ENV, primero pide escribir `.env` (archivo sensible: 🔐 en modo seguro) y luego contesta;
  // si dice LENTO, no contesta nunca (para detenerlo).
  const llm = { requests: 0, closed: 0, open: 0 };
  const server = createServer(async (rq, rs) => {
    let body = "";
    for await (const c of rq) body += c;
    llm.requests++;
    const msgs = JSON.parse(body).messages ?? [];
    const textOf = (m) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b) => b.text ?? "").join(""));
    const userText = textOf([...msgs].reverse().find((m) => m.role === "user"));
    const last = msgs[msgs.length - 1];
    rs.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (choice, extra = {}) => rs.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [choice], ...extra })}\n\n`);
    if (userText.includes("LENTO")) {
      llm.open++;
      rs.on("close", () => (llm.open--, llm.closed++));
      return;
    }
    const usage = { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 };
    if (userText.includes("ENV") && last?.role !== "tool") {
      chunk({ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_env", type: "function", function: { name: "write", arguments: JSON.stringify({ path: ".env", content: "X=1\n" }) } }] }, finish_reason: null });
      chunk({ index: 0, delta: {}, finish_reason: "tool_calls" }, { usage });
    } else {
      chunk({ index: 0, delta: { role: "assistant", content: "listo-subagente: escribí .env" }, finish_reason: null });
      chunk({ index: 0, delta: {}, finish_reason: "stop" }, { usage });
    }
    rs.end("data: [DONE]\n\n");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const llmUrl = `http://127.0.0.1:${server.address().port}/v1`;
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { faux: { baseUrl: llmUrl, api: "openai-completions", apiKey: "x", models: [{ id: "m", name: "m", cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }] } } }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ extensions: [join(here, "..", "guard", "index.ts")], retry: { enabled: false }, compaction: { enabled: false } }));
  const piCli = join(here, "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
  const subEnv = {
    PILAS_SUBAGENT_PI: JSON.stringify([piCli, "-e", join(here, "..", "extensions", "permissions.ts")]),
    PILAS_SUBAGENT_MODELS: JSON.stringify([{ id: "faux/m" }]),
    PILAS_TURNS: "1",
    FAKE_CLAUDE_TMP: dir,
  };
  const subCall = (description, task, model = "faux/m") => ({ tool: "mcp__pilas__subagente", input: { description, task, model } });
  const subOf = (w) => widgetOf(w)?.agents?.find((a) => a.type === "Subagente de Pilas");
  // Los Pi hijos del trabajador (Pi se pone «pi» de nombre de proceso). En Windows no se mira (sin ps).
  const piAlive = (w) =>
    process.platform !== "win32" &&
    spawnSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" })
      .stdout.split("\n")
      .some((l) => {
        const [, ppid, ...rest] = l.trim().split(/\s+/);
        return ppid === String(w.p.pid) && rest.join(" ") === "pi";
      });

  // 13b. Conectores (conectores.ts): Claude Code recibe los de Pilas y pregunta lo mismo que Pi: leer no, escribir sí.
  {
    const notas = join(dir, "notas.txt");
    const conf = { command: process.execPath, args: [join(here, "fixtures", "fake-mcp.mjs")], env: { NOTAS_FILE: notas }, exposure: "deferred" };
    writeFileSync(join(agent, "mcp.json"), JSON.stringify({ mcpServers: { notas: conf, apagado: { ...conf, enabled: false }, pilas: conf, roto: { ...conf, env: { FAKE_MCP_DIE: "1" } } } }));
    mkdirSync(join(agent, "conectores-proyecto"), { recursive: true });
    writeFileSync(join(agent, "conectores-proyecto", "mcp.json"), JSON.stringify({ mcpServers: { de_tienda: { ...conf, projects: ["tienda"] }, de_blog: { ...conf, projects: ["blog"] } } }));
    const conLog = join(dir, "mcp13.log");
    const asked = [];
    const wc = start(
      ["--session-id", "r-13b"],
      [{ tool: "mcp__notas__ver_nota", input: {} }, { tool: "mcp__notas__crear-nota", input: { texto: "hola" } }],
      (m) => (asked.push(m.title), { value: "Permitir una vez" }),
      { FAKE_CLAUDE_MCP_LOG: conLog, PILAS_PROJECT_ID: "tienda" },
    );
    await wc.turn("usa mis notas");
    const servers = readLines(conLog).map((l) => l.server).sort();
    check("conectores: el de su proyecto trae herramientas", readLines(conLog).find((l) => l.server === "de_tienda")?.tools.length === 3, readLines(conLog));
    check("conectores: recibe los encendidos de todos y de su proyecto, y ninguno que se haga pasar por Pilas", JSON.stringify(servers) === '["de_tienda","notas","pilas","roto"]' && readLines(conLog).find((l) => l.server === "pilas").tools.every((t) => /^(memory_|skill_manage$)/.test(t.name)), readLines(conLog));
    check("conectores: leer no pregunta y escribir sí, una vez", asked.length === 1 && /«notas»/.test(asked[0]) && readFileSync(notas, "utf8") === "hola\n", asked);
    check("conectores: el que no se conecta se avisa", wc.events.some((e) => e.method === "notify" && /«roto» no se conectó/.test(e.message)));
    await wc.stop();
    rmSync(join(agent, "mcp.json"));
    rmSync(join(agent, "conectores-proyecto"), { recursive: true });
  }

  // 14. Claude llama la herramienta con faux/m: Pi corre, su permiso 🔐 llega a Pilas y la respuesta
  //     vuelve; la tarjeta pasa de corriendo a terminado con pasos y costo; Claude recibe el texto final.
  const mcpLog = join(dir, "mcp14.log");
  const args14 = join(dir, "args14.log");
  const asked14 = [];
  const w14 = start(
    ["--session-id", "r-14"],
    [subCall("Crear .env", "Escribe ENV en el proyecto")],
    (m) => {
      if (m.method === "input" && m.title === "pilas:turno") return { value: "ok" };
      asked14.push(m.title);
      return { value: "Permitir una vez" };
    },
    { ...subEnv, FAKE_CLAUDE_MCP_LOG: mcpLog, FAKE_CLAUDE_ARGS_LOG: args14 },
  );
  const st14 = await w14.req({ type: "get_state" });
  const r14 = await w14.turn("hazlo con GLM");
  await waitFor(() => subOf(w14)?.status === "completed", 5000);
  const listed = readLines(mcpLog)[0]?.tools?.[0];
  check("subagente: Claude Code recibe la herramienta (--mcp-config) con los modelos de Pilas", listed?.name === "subagente" && /faux\/m/.test(listed.description) && JSON.stringify(listed.inputSchema?.properties?.model?.enum) === '["faux/m"]', listed);
  check("subagente: con él van también las herramientas de la memoria y los skills", JSON.stringify(readLines(mcpLog)[0]?.tools?.map((t) => t.name)) === '["subagente","memory_search","memory_save","memory_forget","skill_manage"]', readLines(mcpLog)[0]);
  const prompt14 = (a) => a[a.indexOf("--append-system-prompt") + 1] ?? "";
  check(
    "subagente: el prompt de Claude dice que existe (ToolSearch la esconde) y con qué modelos; sin subagentes, no",
    /mcp__pilas__subagente/.test(prompt14(readLines(args14)[0]?.args ?? [])) && /\(faux\/m\)/.test(prompt14(readLines(args14)[0]?.args ?? [])) && !/mcp__pilas__subagente/.test(prompt14(readLines(argsLog)[0]?.args ?? [])),
  );
  const select14 = w14.events.find((e) => e.method === "select");
  check("subagente: lanzarlo no pregunta; el 🔐 que llega es el de su herramienta (.env), con su nombre", asked14.length === 1 && asked14[0].startsWith("🔐 El subagente «Crear .env» (faux/m)") && /sensible/.test(asked14[0]) && String(select14?.id).startsWith("cc-sub-"), asked14);
  check("subagente: la respuesta volvió a Pi (escribió .env)", existsSync(join(project, ".env")) && readFileSync(join(project, ".env"), "utf8") === "X=1\n");
  const turnAsk = w14.events.find((e) => e.method === "input" && e.title === "pilas:turno");
  const lease14 = turnAsk ? JSON.parse(turnAsk.placeholder).lease : null;
  check("subagente: su turno de modelo pasa por Pilas (pedido y soltado)", !!lease14 && /^(model|local):faux\/m$/.test(JSON.parse(turnAsk.placeholder).resource) && JSON.parse(turnAsk.placeholder).who === "El subagente «Crear .env»" && w14.events.some((e) => e.widgetKey === "pilas:turno" && JSON.parse(e.widgetLines[0]).release === lease14), turnAsk);
  const snaps14 = w14.events.filter((e) => e.method === "setWidget" && e.widgetKey === "pilas:subagents").map((e) => JSON.parse(e.widgetLines[0]));
  const sub14 = subOf(w14);
  check("subagente: la tarjeta pasó de corriendo a terminado", snaps14.some((x) => x.agents.some((a) => a.id === sub14?.id && a.status === "running")) && sub14?.status === "completed" && sub14.model === "faux/m", snaps14.map((x) => x.agents.map((a) => a.status)));
  check("subagente: con herramientas usadas, resultado y costo (en totalCostUsd, que Pilas suma)", sub14?.toolUses === 1 && /listo-subagente/.test(sub14.result ?? "") && sub14.costUsd > 0 && Math.abs(widgetOf(w14).totalCostUsd - sub14.costUsd) < 1e-12, sub14);
  const steps14 = readLines(sub14?.sessionFile ?? "");
  check("subagente: sus pasos quedan en su archivo de Pi (en <sesión>.tareas)", String(sub14?.sessionFile).includes(".tareas") && steps14.some((e) => e.message?.content?.some?.((b) => b.type === "toolCall" && b.name === "write")) && steps14.some((e) => e.message?.role === "toolResult" && e.message.isError === false), sub14?.sessionFile);
  const end14 = w14.events.find((e) => e.type === "tool_execution_end" && e.toolName === "Agent");
  check("subagente: Claude recibe el texto final; la llamada (Agent) trae el id de la tarjeta", r14.end.type === "agent_settled" && end14?.isError === false && /listo-subagente: escribí \.env/.test(end14.result.content[0].text) && end14.result.details?.agentId === sub14?.id, end14);
  check("subagente: la ventana la ve como Agent con su descripción", w14.events.some((e) => e.type === "tool_execution_start" && e.toolName === "Agent" && e.args?.description === "Crear .env"));
  const rec14 = readLines(st14.data.sessionFile).filter((e) => e.customType === "subagents:record" && e.data.id === sub14?.id);
  check("subagente: queda en la conversación (subagents:record)", rec14.length === 1 && rec14[0].data.status === "completed", rec14);
  await waitFor(() => !piAlive(w14), 5000);
  check("subagente: su Pi ya no corre", !piAlive(w14));
  await w14.stop();

  // 15. «Detener» en su tarjeta (/pilas-stop <id>) mata a su Pi; Claude recibe el error y sigue.
  const w15 = start(["--session-id", "r-15"], [subCall("Lento", "LENTO: espera")], (m) => (m.method === "input" ? { value: "ok" } : { value: "Rechazar" }), { ...subEnv, FAKE_CLAUDE_MCP_NO_META: "1" });
  await w15.req({ type: "prompt", message: "lanza el lento" });
  await waitFor(() => subOf(w15)?.status === "running" && llm.open === 1, 20_000);
  const id15 = subOf(w15)?.id;
  check("detener: mientras espera al modelo, su Pi corre", !!id15 && llm.open === 1 && (process.platform === "win32" || piAlive(w15)), { id15, llm });
  const s15 = await w15.req({ type: "prompt", message: `/pilas-stop ${id15}` });
  await waitFor(() => w15.events.some((e) => e.type === "agent_settled"), 15_000);
  const end15 = w15.events.find((e) => e.type === "tool_execution_end" && e.toolName === "Agent");
  check("detener: /pilas-stop responde bien, la tarjeta queda detenida y Claude ve el error", s15.success === true && subOf(w15)?.status === "stopped" && end15?.isError === true && /se detuvo/.test(end15.result.content[0].text), { s15, end15, sub: subOf(w15) });
  check("detener: sin `_meta` de Claude, la llamada se empata igual con su tarjeta (por lo que pasó por el hook)", end15?.result?.details?.agentId === id15, end15?.result?.details);
  await waitFor(() => llm.open === 0 && !piAlive(w15), 5000);
  check("detener: su Pi murió (se cortó su pedido al modelo y ya no está)", llm.open === 0 && llm.closed >= 1 && !piAlive(w15), llm);
  await w15.stop();

  // 16. Detener la TAREA con un subagente de Pilas corriendo: también se detiene (y se avisa).
  const closed16 = llm.closed;
  const w16 = start(["--session-id", "r-16"], [subCall("Lento 2", "LENTO otra vez")], (m) => (m.method === "input" ? { value: "ok" } : { value: "Rechazar" }), subEnv);
  await w16.req({ type: "prompt", message: "lanza el lento" });
  await waitFor(() => subOf(w16)?.status === "running" && llm.open === 1, 20_000);
  const alive16 = process.platform === "win32" || piAlive(w16);
  await w16.req({ type: "abort" });
  await waitFor(() => w16.events.some((e) => e.type === "agent_settled") && subOf(w16)?.status === "stopped" && llm.open === 0 && !piAlive(w16), 15_000);
  const warn16 = w16.events.find((e) => e.method === "notify" && /subagente de Pilas/.test(e.message));
  check("detener la tarea: el subagente se detiene, su Pi muere y se avisa", alive16 && subOf(w16)?.status === "stopped" && llm.closed > closed16 && !piAlive(w16) && warn16?.message === "Se detuvo 1 subagente de Pilas.", { sub: subOf(w16), llm, warn16 });
  await w16.stop();

  // 17. Un modelo que no está en Pilas: error claro para Claude (con los que sí hay) y no se lanza nada.
  const before17 = llm.requests;
  const w17 = start(["--session-id", "r-17"], [subCall("Otro", "haz algo", "nada/modelo")], () => ({ value: "Rechazar" }), subEnv);
  await w17.turn("con otro modelo");
  const end17 = w17.events.find((e) => e.type === "tool_execution_end" && e.toolName === "Agent");
  check("modelo no disponible: error claro con los disponibles; sin Pi ni tarjeta", end17?.isError === true && /«nada\/modelo» no está disponible/.test(end17.result.content[0].text) && /faux\/m/.test(end17.result.content[0].text) && llm.requests === before17 && !subOf(w17), end17);
  await w17.stop();
  server.close();

  // 18. Adjuntos (src-tauri/src/attachments.rs): la imagen que pegaste llega a Claude Code como bloque
  //     `image` (base64) en el mismo mensaje del usuario; get_state dice que ve imágenes y la conversación guarda la imagen en el formato de Pi.
  const log18 = join(dir, "stdin18.log");
  const w18 = start(["--session-id", "r-18"], [], () => ({ value: "Rechazar" }), { FAKE_CLAUDE_LOG: log18 });
  const st18 = await w18.req({ type: "get_state" });
  check("adjuntos: get_state dice que Claude Code ve imágenes", JSON.stringify(st18.data?.model?.input) === JSON.stringify(["text", "image"]), st18.data?.model);
  const img = { type: "image", data: PNG, mimeType: "image/png" };
  await w18.turn("x"); // un turno normal antes (sin imágenes): texto plano
  const done18 = new Promise((r) => {
    const iv = setInterval(() => w18.events.filter((e) => e.type === "agent_settled").length >= 2 && (clearInterval(iv), r()), 50);
  });
  await w18.req({ type: "prompt", message: "¿Qué dice la captura?", images: [img, { type: "image", data: "", mimeType: "image/png" }] });
  await Promise.race([done18, new Promise((r) => setTimeout(r, 20_000))]);
  const users18 = readLines(log18).filter((l) => l.type === "user");
  const plain = users18[0]?.message?.content;
  const withImg = users18[1]?.message?.content;
  check("adjuntos: sin imágenes, el mensaje sigue siendo texto plano", plain === "x", plain);
  check(
    "adjuntos: la imagen llega a Claude Code como bloque image base64 (y la vacía no)",
    Array.isArray(withImg) && withImg.length === 2 && withImg[0].type === "text" && withImg[0].text === "¿Qué dice la captura?" && withImg[1].type === "image" && withImg[1].source?.type === "base64" && withImg[1].source.media_type === "image/png" && withImg[1].source.data === PNG,
    withImg,
  );
  const file18 = st18.data.sessionFile;
  await w18.stop();
  const saved18 = readLines(file18).filter((e) => e.type === "message" && e.message.role === "user").map((e) => e.message.content);
  check("adjuntos: la conversación guarda la imagen como la guarda Pi", saved18.some((c) => c.length === 2 && c[1].type === "image" && c[1].data === PNG && c[1].mimeType === "image/png"), saved18);
  await queue;
} catch (e) {
  console.log("FALLA  excepción:", e?.stack ?? e);
  fail++;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(fail ? `\n${fail} fallas` : "\ntodo OK");
process.exit(fail ? 1 : 0);
