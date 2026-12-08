// Medición: ¿cuántas peticiones simultáneas acepta tu plan de z.ai por modelo?
// Uso: node bench/pool/concurrencia.mjs <N> <proveedor/modelo>
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const N = Number(process.argv[2] ?? 4);
const [provider, modelId] = (process.argv[3] ?? "zai/glm-5.4").split("/");
const repo = join(import.meta.dirname, "..", "..");
const engine = join(repo, "engine");
const cli = join(engine, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const agentDir = join(homedir(), ".pilas", "agent");
const exts = readdirSync(join(engine, "extensions")).filter((f) => /\.(ts|js)$/.test(f)).sort().map((f) => join(engine, "extensions", f));
const here = join(import.meta.dirname, ".work");
const mem = join(import.meta.dirname, "mem.ps1");
const T0 = performance.now();
const now = () => Math.round(performance.now() - T0);

function startOne(i) {
  const cwd = join(here, `ws${i}`);
  mkdirSync(cwd, { recursive: true });
  const args = [cli, "--mode", "rpc", "--agent-dir", agentDir, "--no-session"];
  for (const e of exts) args.push("-e", e);
  const child = spawn("node", args, { cwd, env: { ...process.env, PI_SKIP_VERSION_CHECK: "1", PILAS_DESKTOP: "0" }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const p = { i, child, waiters: new Map(), retries: [], errors: [], tStart: null, tEnd: null, text: "", done: null };
  p.finished = new Promise((r) => (p.done = r));
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString("utf8");
    let k;
    while ((k = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, k).replace(/\r$/, "");
      buf = buf.slice(k + 1);
      if (!line) continue;
      let v;
      try { v = JSON.parse(line); } catch { continue; }
      if (v.type === "response" && p.waiters.has(v.id)) { p.waiters.get(v.id)(v); p.waiters.delete(v.id); continue; }
      if (v.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(v.method)) {
        child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: v.id, cancelled: true }) + "\n");
      }
      if (v.type === "agent_start") p.tStart = now();
      if (v.type === "auto_retry_start") p.retries.push(`${now()}ms: ${String(v.errorMessage ?? "").slice(0, 160)}`);
      if (v.type === "message_end" && v.message?.role === "assistant") {
        if (v.message.errorMessage) p.errors.push(String(v.message.errorMessage).slice(0, 160));
        const t = (v.message.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
        if (t) p.text = t.slice(0, 40);
      }
      if (v.type === "agent_end") { p.tEnd = now(); p.done(); }
    }
  });
  p.rpc = (cmd, ms = 30000) => new Promise((res) => {
    const id = `s${Math.random().toString(36).slice(2)}`;
    p.waiters.set(id, res);
    child.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
    setTimeout(() => res({ timeout: true }), ms);
  });
  return p;
}

const procs = Array.from({ length: N }, (_, i) => startOne(i));
await Promise.all(procs.map((p) => p.rpc({ type: "get_state" })));
await Promise.all(procs.map((p) => p.rpc({ type: "set_model", provider, modelId })));
await new Promise((r) => setTimeout(r, 3000)); // que termine de cargar el embedder en todos
const tPrompt = now();
for (const p of procs) p.rpc({ type: "prompt", message: "Responde solo con la palabra: ok" });
await Promise.race([Promise.all(procs.map((p) => p.finished)), new Promise((r) => setTimeout(r, 150000))]);
console.log(`${N} a la vez · ${provider}/${modelId}`);
for (const p of procs) {
  console.log(`#${p.i}: fin ${p.tEnd ? p.tEnd - tPrompt : "—"} ms · reintentos ${p.retries.length} · texto "${p.text}"${p.errors.length ? " · error: " + p.errors[0] : ""}`);
  for (const r of p.retries.slice(0, 2)) console.log(`     ↻ ${r}`);
}
for (const p of procs) { try { execFileSync("taskkill", ["/T", "/F", "/PID", String(p.child.pid)], { stdio: "ignore" }); } catch {} }
process.exit(0);
