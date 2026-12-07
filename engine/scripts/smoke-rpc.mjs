// Prueba de humo del protocolo RPC de Pi, sin Tauri.
// Uso:  node scripts/smoke-rpc.mjs                 -> get_state, modelos, comandos, herramientas
//       node scripts/smoke-rpc.mjs lmstudio/lfm3-1.7b "di hola"   -> además manda un prompt
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const engine = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(engine, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const agentDir = join(homedir(), ".pilas", "agent");
const exts = readdirSync(join(engine, "extensions"))
  .filter((f) => /\.(ts|js)$/.test(f))
  .flatMap((f) => ["-e", join(engine, "extensions", f)]);

const [modelArg, promptArg] = process.argv.slice(2);
const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "--agent-dir", agentDir, ...exts], {
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, PI_SKIP_VERSION_CHECK: "1" },
});
child.stderr.on("data", (d) => process.stderr.write(`[stderr] ${d}`));

const pending = new Map();
const counts = {};
let settled;
const settledP = new Promise((r) => (settled = r));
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
    if (msg.type === "message_update" && msg.assistantMessageEvent?.type === "text_delta")
      process.stdout.write(msg.assistantMessageEvent.delta);
    if (msg.type === "agent_settled") settled(msg);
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
  console.log(`get_state ok (${Date.now() - t0} ms) model=${state.data?.model?.provider}/${state.data?.model?.id}`);
  const models = await req({ type: "get_available_models" });
  console.log("modelos:", models.data.models.map((m) => `${m.provider}/${m.id}`).join(", ") || "(ninguno)");
  const cmds = await req({ type: "get_commands" });
  console.log("comandos:", cmds.data.commands.map((c) => c.name).join(", ") || "(ninguno)");

  if (modelArg) {
    const [provider, ...rest] = modelArg.split("/");
    const set = await req({ type: "set_model", provider, modelId: rest.join("/") });
    console.log("set_model:", set.success ? "ok" : set.error);
    const p = await req({ type: "prompt", message: promptArg ?? "Responde solo: hola" });
    console.log("prompt:", JSON.stringify(p.data ?? p.error));
    process.stdout.write("respuesta: ");
    const s = await Promise.race([settledP, new Promise((_, r) => setTimeout(() => r(new Error("timeout run")), 180000))]);
    console.log(`\nagent_settled aborted=${s.aborted}`);
    const stats = await req({ type: "get_session_stats" });
    console.log("tokens:", JSON.stringify(stats.data.tokens), "contexto:", JSON.stringify(stats.data.contextUsage));
  }
  console.log("eventos:", JSON.stringify(counts));
} catch (e) {
  console.error("FALLO:", e.message);
  process.exitCode = 1;
} finally {
  if (process.exitCode) console.log("eventos:", JSON.stringify(counts));
  child.kill();
}
