// Medición: ¿cuánto cuesta un proceso Pi de Pilas y qué pasa con N a la vez?
// Uso: node bench/pool/procesos.mjs <N> [esperaMs] [--compartido]
//   --compartido: como Pilas desde F2.3, un solo servicio de embeddings (engine/services/embed.ts)
//                 para todos los procesos; su memoria se suma aparte.
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const SHARED = process.argv.includes("--compartido");
const N = Number(args[0] ?? 1);
const SETTLE = Number(args[1] ?? 15000);
const repo = join(import.meta.dirname, "..", "..");
const engine = join(repo, "engine");
const cli = join(engine, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const agentDir = join(homedir(), ".pilas", "agent");
const exts = readdirSync(join(engine, "extensions")).filter((f) => /\.(ts|js)$/.test(f)).sort().map((f) => join(engine, "extensions", f));
const here = join(import.meta.dirname, ".work");
const mem = join(import.meta.dirname, "mem.ps1");

// Servicio compartido (F2.3): el mismo que lanza Pilas.
let service = null;
const shared = {};
if (SHARED) {
  const token = `bench-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  service = spawn("node", [join(engine, "services", "embed.ts")], {
    cwd: engine,
    env: { ...process.env, PILAS_EMBED_TOKEN: token, PILAS_EMBED_PORT: "0" },
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const port = await new Promise((ok) => createInterface({ input: service.stdout }).once("line", (l) => ok(JSON.parse(l).port)));
  Object.assign(shared, { PILAS_EMBED_URL: `http://127.0.0.1:${port}`, PILAS_EMBED_TOKEN: token });
  console.log(`servicio de embeddings en ${shared.PILAS_EMBED_URL} (pid ${service.pid})`);
}

function startOne(i) {
  const cwd = join(here, `ws${i}`);
  mkdirSync(cwd, { recursive: true });
  const args = [cli, "--mode", "rpc", "--agent-dir", agentDir, "--no-session"];
  for (const e of exts) args.push("-e", e);
  const t0 = performance.now();
  const child = spawn("node", args, { cwd, env: { ...process.env, PI_SKIP_VERSION_CHECK: "1", ...shared }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const p = { i, child, t0, readyMs: null, stderr: [], widgets: new Set(), memEngine: null, waiters: new Map() };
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
      if (v.type === "extension_ui_request") {
        if (v.method === "setWidget") {
          p.widgets.add(v.widgetKey);
          if (v.widgetKey === "pilas:memory") {
            try { const s = JSON.parse((v.widgetLines ?? [])[0] ?? "{}"); p.memEngine = s.engine ?? p.memEngine; } catch {}
          }
        }
        if (["select", "confirm", "input", "editor"].includes(v.method)) {
          child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: v.id, cancelled: true }) + "\n");
        }
      }
    }
  });
  child.stderr.on("data", (d) => p.stderr.push(...d.toString("utf8").split(/\r?\n/).filter(Boolean)));
  p.rpc = (cmd) => new Promise((res) => {
    const id = `s${Math.random().toString(36).slice(2)}`;
    p.waiters.set(id, res);
    child.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
  });
  return p;
}

const procs = Array.from({ length: N }, (_, i) => startOne(i));
await Promise.all(procs.map(async (p) => {
  const r = await p.rpc({ type: "get_state" });
  p.readyMs = Math.round(performance.now() - p.t0);
  p.model = r?.data?.model ? `${r.data.model.provider}/${r.data.model.id}` : "?";
}));
console.log("listos (ms):", procs.map((p) => p.readyMs).join(", "), "· modelo:", procs[0].model);
const pids = procs.map((p) => p.child.pid).concat(service ? [service.pid] : []);
const memory = () => [].concat(JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", mem, "-Pids", pids.join(",")]).toString()));
const show = (ms) => ms.map((m) => `${m.root === service?.pid ? "servicio: " : ""}${m.wsMB} MB ws / ${m.privMB} MB priv [${m.names}]`).join(" | ");
const total = (ms) => `total ${ms.reduce((n, m) => n + m.wsMB, 0)} MB ws / ${ms.reduce((n, m) => n + m.privMB, 0)} MB priv`;
const m0 = memory();
console.log("RAM al estar listos:", show(m0), "·", total(m0));
await new Promise((r) => setTimeout(r, SETTLE));
const m1 = memory();
console.log(`RAM tras ${SETTLE / 1000}s:`, show(m1), "·", total(m1));
console.log("motor de memoria:", procs.map((p) => p.memEngine).join(", "));
console.log("widgets:", [...procs[0].widgets].join(", "));
const errs = procs.flatMap((p) => p.stderr.filter((l) => /error|busy|locked|EBUSY|EPERM|SQLITE/i.test(l)).map((l) => `#${p.i}: ${l.slice(0, 200)}`));
console.log("stderr con errores:", errs.length ? "\n  " + errs.slice(0, 12).join("\n  ") : "ninguno");
for (const pid of pids) { try { execFileSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" }); } catch {} }
process.exit(0);
