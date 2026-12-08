// Medición: ¿Pi acepta --session-dir + --session-id + --name en RPC y reabre la misma sesión?
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const engine = join(import.meta.dirname, "..", "..", "engine");
const cli = join(engine, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const agentDir = join(homedir(), ".pilas", "agent");
const here = join(import.meta.dirname, ".work");
const mem = join(import.meta.dirname, "mem.ps1");
const sessDir = join(here, "sessions-test");
const cwd = join(here, "ws-session");
mkdirSync(cwd, { recursive: true });
mkdirSync(sessDir, { recursive: true });

function start(extra) {
  const args = [cli, "--mode", "rpc", "--agent-dir", agentDir, "--session-dir", sessDir, ...extra];
  const child = spawn("node", args, { cwd, env: { ...process.env, PI_SKIP_VERSION_CHECK: "1", PILAS_DESKTOP: "0" }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const waiters = new Map();
  let end; const ended = new Promise((r) => (end = r));
  let buf = "", stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  child.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    let k;
    while ((k = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, k).replace(/\r$/, ""); buf = buf.slice(k + 1);
      let v; try { v = JSON.parse(line); } catch { continue; }
      if (v.type === "response" && waiters.has(v.id)) { waiters.get(v.id)(v); waiters.delete(v.id); }
      if (v.type === "agent_end") end();
    }
  });
  const rpc = (cmd) => new Promise((res) => { const id = "x" + Math.random().toString(36).slice(2); waiters.set(id, res); child.stdin.write(JSON.stringify({ ...cmd, id }) + "\n"); setTimeout(() => res({ timeout: true }), 20000); });
  const kill = () => { try { execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" }); } catch {} };
  return { rpc, ended, kill, stderr: () => stderr };
}

const id = "run-spike-" + Date.now().toString(36);
let a = start(["--session-id", id, "--name", "Tarea de prueba: ñandú"]);
let st = await a.rpc({ type: "get_state" });
console.log("1) sessionFile:", st.data?.sessionFile, "· sessionName:", st.data?.sessionName, "· id:", st.data?.sessionId);
await a.rpc({ type: "set_model", provider: "zai", modelId: "glm-5-turbo" });
await a.rpc({ type: "prompt", message: "Recuerda esta clave: TUCAN-77. Responde solo: listo" });
await Promise.race([a.ended, new Promise((r) => setTimeout(r, 60000))]);
a.kill();
console.log("   archivos en session-dir:", readdirSync(sessDir));

let b = start(["--session-id", id]);
st = await b.rpc({ type: "get_state" });
const msgs = await b.rpc({ type: "get_messages" });
console.log("2) reabierta:", st.data?.sessionFile, "· nombre:", st.data?.sessionName, "· mensajes:", msgs.data?.messages?.length);
b.kill();

// Lectura sin proceso: rama activa = recorrer parentId desde la última entrada.
const file = st.data?.sessionFile;
if (file && existsSync(file)) {
  const { readFileSync } = await import("node:fs");
  const entries = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const byId = new Map(entries.filter((e) => e.id).map((e) => [e.id, e]));
  const types = {}; for (const e of entries) types[e.type] = (types[e.type] ?? 0) + 1;
  let cur = entries.filter((e) => e.id).at(-1); const path = [];
  while (cur) { path.push(cur); cur = cur.parentId ? byId.get(cur.parentId) : undefined; }
  const roles = path.reverse().filter((e) => e.type === "message").map((e) => e.message?.role);
  console.log("3) sin proceso: tipos", JSON.stringify(types), "· rama activa:", roles.join(" → "));
}
process.exit(0);
