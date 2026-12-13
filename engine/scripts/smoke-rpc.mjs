// Prueba de humo del protocolo RPC de Pi, sin Tauri.
// Uso:  node scripts/smoke-rpc.mjs                 -> get_state, modelos, comandos, herramientas
//       node scripts/smoke-rpc.mjs lmstudio/lfm3-1.7b "di hola"   -> además manda un prompt
import { spawn } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { killTree, spawnTree } from "../lib/process-tree.ts";

const engine = join(dirname(fileURLToPath(import.meta.url)), "..");
// SMOKE_PI_DIR=<carpeta con node_modules/@earendil-works/pi-coding-agent>: otra versión de Pi (las extensiones siguen siendo las del repo).
const cli = join(process.env.SMOKE_PI_DIR || engine, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
// SMOKE_AGENT_DIR: otra carpeta del agente (p. ej. la de una instancia de prueba, con copia de la
// memoria), para probar lo que escribe en la memoria sin tocar la real.
const agentDir = process.env.SMOKE_AGENT_DIR || join(homedir(), ".pilas", "agent");
const exts = readdirSync(join(engine, "extensions"))
  .filter((f) => /\.(ts|js)$/.test(f))
  .flatMap((f) => ["-e", join(engine, "extensions", f)]);
// Skills que trae Pilas (engine/skills/*/SKILL.md), igual que proc.rs.
const builtinSkills = readdirSync(join(engine, "skills"), { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(engine, "skills", d.name, "SKILL.md")))
  .flatMap((d) => ["--skill", join(engine, "skills", d.name)]);

const [modelArg, promptArg] = process.argv.slice(2);
// SMOKE_PERSIST=1 guarda la sesión en disco (para probar la retrospectiva de sesiones anteriores).
const sessionArgs = process.env.SMOKE_PERSIST ? [] : ["--no-session"];
// SMOKE_ARGS="--no-skills" (u otros): argumentos extra para Pi, p. ej. medir el prompt sin la lista de skills.
const extraArgs = (process.env.SMOKE_ARGS ?? "").split(" ").filter(Boolean);
// spawnTree: en macOS/Linux, Pi en grupo propio para matarlo con todo lo que lance (servidores MCP).
const child = spawnTree(process.execPath, [cli, "--mode", "rpc", ...sessionArgs, ...extraArgs, "--agent-dir", agentDir, ...exts, ...builtinSkills], {
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, PI_SKIP_VERSION_CHECK: "1" },
});
// SMOKE_JSON=<archivo>: además, un resumen en JSON (lo lee scripts/pi-update.mjs al probar otra versión de Pi).
const AME_T0 = Date.now();
const report = { ok: false, error: null, reply: "", commands: [], widgets: [], notifies: [], dialogs: 0, stderr: "", tokens: null, counts: null };
child.stderr.on("data", (d) => {
  report.stderr = (report.stderr + d).slice(-4000);
  process.stderr.write(`[stderr] ${d}`);
});

const pending = new Map();
const counts = {};
let settled;
let settledP = new Promise((r) => (settled = r));
const nextSettled = () => (settledP = new Promise((r) => (settled = r)));
let retroDone;
const retroP = new Promise((r) => (retroDone = r));
let buf = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).replace(/\r$/, "");
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "response" && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
      continue;
    }
    counts[msg.type] = (counts[msg.type] ?? 0) + 1;
    if (process.env.SMOKE_VERBOSE && msg.type !== "message_update")
      console.error(`[evento] ${JSON.stringify(msg).slice(0, 300)}`);
    // SMOKE_AME=1: cuenta cada tipo de pedazo del mensaje (text/thinking/toolcall _start/_delta/_end) y su hora,
    // para ver qué manda en vivo cada proveedor (algunos mandan la llamada a una herramienta de golpe).
    if (process.env.SMOKE_AME && msg.type === "message_update") {
      const t = msg.assistantMessageEvent?.type ?? "?";
      report.ame ??= {};
      const ms = Date.now() - AME_T0;
      report.ame[t] ??= { n: 0, first: ms };
      report.ame[t].n += 1;
      report.ame[t].last = ms;
      // Cuánto pesa cada evento (si trae `partial`, el mensaje entero hasta ahora, crece con cada pedazo).
      const bytes = JSON.stringify(msg).length;
      report.ame[t].maxBytes = Math.max(report.ame[t].maxBytes ?? 0, bytes);
      report.ame[t].totalBytes = (report.ame[t].totalBytes ?? 0) + bytes;
      report.ame[t].sample ??= JSON.stringify(msg).slice(0, 600);
    }
    if (msg.type === "message_update" && msg.assistantMessageEvent?.type === "text_delta") {
      report.reply += msg.assistantMessageEvent.delta;
      process.stdout.write(msg.assistantMessageEvent.delta);
    }
    if (msg.type === "extension_ui_request" && msg.widgetKey && !report.widgets.includes(msg.widgetKey)) report.widgets.push(msg.widgetKey);
    if (msg.type === "agent_settled") settled(msg);
    if (msg.type === "extension_ui_request" && msg.widgetKey === "pilas:memory" && msg.widgetLines?.[0]) {
      const m = JSON.parse(msg.widgetLines[0]);
      const r = m.lastRecall;
      const line = `motor=${m.engine} notas=${JSON.stringify(m.counts)} núcleo=${m.coreTokens}tok` +
        (r ? ` | recuerdo ${r.tokens}tok ${r.ms}ms: ${r.notes.map((n) => `${n.id}(${n.score})`).join(", ")}` : " | sin recuerdo");
      if (line !== globalThis.__lastMem) console.error(`[memoria] ${line}`);
      globalThis.__lastMem = line;
    }
    if (msg.type === "extension_ui_request" && msg.widgetKey === "pilas:subagents" && msg.widgetLines?.[0]) {
      const snap = JSON.parse(msg.widgetLines[0]);
      const line = snap.agents
        .map((a) => `${a.id.slice(0, 8)}:${a.type}:${a.status}:${a.model ?? "?"}:tools=${a.toolUses ?? 0}` +
          (a.lastSteer ? `:steer="${a.lastSteer}"` : "") +
          (a.result ? `:result=…${a.result.slice(-80).replace(/\s+/g, " ")}` : ""))
        .join(" | ");
      if (line && line !== globalThis.__lastSnap) console.error(`[subagentes] ${line}`);
      globalThis.__lastSnap = line;
      // SMOKE_STEER="msg" corrige al primer subagente activo; SMOKE_STOP=1 detiene al segundo.
      const active = snap.agents.filter((a) => a.status === "running");
      if (process.env.SMOKE_STEER && active[0] && !globalThis.__steered) {
        globalThis.__steered = true;
        req({ type: "prompt", message: `/pilas-steer ${active[0].id} ${process.env.SMOKE_STEER}` })
          .then((r) => console.error(`[steer] ${JSON.stringify(r.data ?? r.error)}`));
      }
      if (process.env.SMOKE_STOP && active[1] && !globalThis.__stopped) {
        globalThis.__stopped = true;
        req({ type: "prompt", message: `/pilas-stop ${active[1].id}` }, 20000)
          .then((r) => console.error(`[stop] ${JSON.stringify(r.data ?? r.error)}`));
      }
    }
    if (msg.type === "extension_ui_request" && msg.widgetKey === "pilas:retro" && msg.widgetLines?.[0]) {
      const r = JSON.parse(msg.widgetLines[0]);
      if (r.running) console.error(`[retro] corriendo: ${r.running}`);
      else if (r.last && r.last.at !== globalThis.__lastRetroAt) {
        globalThis.__lastRetroAt = r.last.at;
        const mine = r.last.sessionFile === globalThis.__sessionFile;
        console.error(`[retro] listo${mine ? " (esta sesión)" : " (sesión anterior)"} ${r.last.model}: ${JSON.stringify({ episode: r.last.episode?.text, lessons: r.last.lessons, feedback: r.last.feedback, skills: r.last.skills, frictions: r.last.frictions, error: r.last.error }, null, 1).slice(0, 3000)}`);
        if (mine) retroDone(r.last);
      }
    }
    if (msg.type === "extension_ui_request" && msg.method === "notify") {
      console.error(`[notify:${msg.notifyType ?? "info"}] ${msg.message}`);
      report.notifies.push({ type: msg.notifyType ?? "info", message: String(msg.message ?? "").slice(0, 500) });
    }
    if (msg.type === "extension_ui_request" && msg.widgetKey === "pilas:permissions" && msg.widgetLines?.[0]) {
      const line = msg.widgetLines[0];
      if (line !== globalThis.__lastPerm) console.error(`[permisos] ${line}`);
      globalThis.__lastPerm = line;
    }
    // Diálogos: SMOKE_APPROVE = once | session | deny (por defecto deny). Siempre se responden.
    if (msg.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(msg.method)) {
      const mode = process.env.SMOKE_APPROVE ?? "deny";
      report.dialogs++;
      console.error(`[diálogo:${msg.method}] ${String(msg.title ?? "").replace(/\n/g, " ⏎ ")} ${msg.options ? JSON.stringify(msg.options) : ""} → ${mode}`);
      const reply =
        msg.method === "confirm"
          ? { confirmed: mode !== "deny" }
          : msg.method === "select"
            ? mode === "deny"
              ? { value: msg.options?.at(-1) }
              : { value: msg.options?.[mode === "session" ? 1 : 0] }
            : { cancelled: true };
      child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: msg.id, ...reply }) + "\n");
    }
  }
});

let n = 0;
const req = (cmd, timeout = 30000) =>
  new Promise((resolve, reject) => {
    const id = `smoke-${++n}`;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
    setTimeout(() => reject(new Error(`timeout ${cmd.type}`)), timeout);
  });

try {
  const t0 = Date.now();
  const state = await req({ type: "get_state" });
  globalThis.__sessionFile = state.data?.sessionFile;
  console.log(`get_state ok (${Date.now() - t0} ms) model=${state.data?.model?.provider}/${state.data?.model?.id}`);
  const models = await req({ type: "get_available_models" });
  console.log("modelos:", models.data.models.map((m) => `${m.provider}/${m.id}`).join(", ") || "(ninguno)");
  const cmds = await req({ type: "get_commands" });
  console.log("comandos:", cmds.data.commands.map((c) => c.name).join(", ") || "(ninguno)");
  report.commands = cmds.data.commands.map((c) => c.name);

  if (modelArg) {
    const [provider, ...rest] = modelArg.split("/");
    const set = await req({ type: "set_model", provider, modelId: rest.join("/") });
    console.log("set_model:", set.success ? "ok" : set.error);
    const p = await req({ type: "prompt", message: promptArg ?? "Responde solo: hola" });
    console.log("prompt:", JSON.stringify(p.data ?? p.error));
    process.stdout.write("respuesta: ");
    const s = await Promise.race([settledP, new Promise((_, r) => setTimeout(() => r(new Error("timeout run")), 180000))]);
    console.log(`\nagent_settled aborted=${s.aborted}`);
    // SMOKE_FOLLOWUP="msg": segundo turno en la misma sesión
    if (process.env.SMOKE_FOLLOWUP) {
      nextSettled();
      process.stdout.write("\nrespuesta 2: ");
      await req({ type: "prompt", message: process.env.SMOKE_FOLLOWUP });
      await Promise.race([settledP, new Promise((_, r) => setTimeout(() => r(new Error("timeout run 2")), 180000))]);
      console.log("");
    }
    // SMOKE_RETRO=1: retrospectiva de esta sesión, espera el resultado
    if (process.env.SMOKE_RETRO) {
      await req({ type: "prompt", message: "/pilas-retro" });
      await Promise.race([retroP, new Promise((_, r) => setTimeout(() => r(new Error("timeout retro")), 240000))]);
    }
    // SMOKE_LINGER=ms: sigue escuchando tras el primer agent_settled (subagentes en segundo plano)
    if (process.env.SMOKE_LINGER) await new Promise((r) => setTimeout(r, Number(process.env.SMOKE_LINGER)));
    const stats = await req({ type: "get_session_stats" });
    console.log("tokens:", JSON.stringify(stats.data.tokens), "contexto:", JSON.stringify(stats.data.contextUsage));
    report.tokens = stats.data.tokens;
    report.aborted = !!s.aborted;
    if (process.env.SMOKE_CHECK_EPHEMERAL) {
      const msgs = await req({ type: "get_messages" });
      const leaked = (msgs.data.messages ?? msgs.data).filter((m) => m.role === "user" && JSON.stringify(m.content).includes("memoria_relevante"));
      console.log(`memoria guardada en mensajes del usuario: ${leaked.length ? "SÍ (mal)" : "no (efímera, bien)"}`);
      const anywhere = (msgs.data.messages ?? msgs.data).filter((m) => JSON.stringify(m).includes("memoria_relevante")).map((m) => m.role);
      if (anywhere.length) console.log(`  (la etiqueta aparece en mensajes con rol: ${anywhere.join(", ")})`);
    }
  }
  console.log("eventos:", JSON.stringify(counts));
  report.ok = true;
} catch (e) {
  console.error("FALLO:", e.message);
  report.error = e.message;
  process.exitCode = 1;
} finally {
  report.counts = counts;
  if (process.env.SMOKE_JSON) writeFileSync(process.env.SMOKE_JSON, JSON.stringify(report, null, 1));
  if (process.exitCode) console.log("eventos:", JSON.stringify(counts));
  // Matar el árbol completo (Pi + servidores MCP como cua-driver); child.kill() deja huérfanos en Windows.
  // Después salir: algo (lectores de la tubería, temporizadores) mantenía vivo al script.
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.on("exit", () => process.exit());
    setTimeout(() => process.exit(), 5000);
  } else {
    killTree(child);
    process.exit();
  }
}
