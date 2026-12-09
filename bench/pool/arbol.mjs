// RAM de Pilas completa: la ventana (pilas.exe + WebView2) y todo lo que cuelga de ella (procesos de Pi,
// servicio de embeddings, ayudantes), por árbol de procesos. Solo lee (Win32_Process).
// Uso: node bench/pool/arbol.mjs <pid de pilas.exe> [segundos] [cadaMs]
// Con segundos > 0 mide varias veces y dice el máximo (p. ej. mientras trabajan 4 tareas).
import { execFileSync } from "node:child_process";

const pid = Number(process.argv[2]);
const secs = Number(process.argv[3] ?? 0);
const every = Number(process.argv[4] ?? 2000);
if (!pid) {
  console.error("Uso: node bench/pool/arbol.mjs <pid de pilas.exe> [segundos] [cadaMs]");
  process.exit(1);
}

const MB = (b) => Math.round(Number(b ?? 0) / 1048576);

function kind(p) {
  const cmd = String(p.CommandLine ?? "");
  const name = String(p.Name ?? "").toLowerCase();
  if (p.ProcessId === pid) return "ventana (pilas.exe)";
  if (name === "msedgewebview2.exe") return "ventana (WebView2)";
  if (name === "node.exe" && /services[\\/]embed\.ts/.test(cmd)) return "servicio de embeddings";
  if (name === "node.exe" && /--mode rpc/.test(cmd)) return "Pi";
  if (name === "node.exe" && /helpers[\\/]/.test(cmd)) return "ayudantes";
  return "otros";
}

function snapshot() {
  const ps = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,WorkingSetSize,PrivatePageCount | ConvertTo-Json -Compress";
  const all = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { maxBuffer: 64 << 20 }).toString());
  const kids = new Map();
  for (const p of all) {
    if (!kids.has(p.ParentProcessId)) kids.set(p.ParentProcessId, []);
    kids.get(p.ParentProcessId).push(p);
  }
  const root = all.find((p) => p.ProcessId === pid);
  if (!root) return null;
  const tree = [];
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const p = stack.pop();
    if (seen.has(p.ProcessId)) continue;
    seen.add(p.ProcessId);
    tree.push(p);
    stack.push(...(kids.get(p.ProcessId) ?? []).filter((c) => c.ProcessId !== p.ProcessId));
  }
  const groups = {};
  for (const p of tree) {
    const g = (groups[kind(p)] ??= { n: 0, ws: 0, priv: 0 });
    g.n++;
    g.ws += MB(p.WorkingSetSize);
    g.priv += MB(p.PrivatePageCount);
  }
  const total = Object.values(groups).reduce((t, g) => ({ ws: t.ws + g.ws, priv: t.priv + g.priv }), { ws: 0, priv: 0 });
  return { groups, total, procs: tree.length };
}

const show = (s) =>
  Object.entries(s.groups)
    .sort((a, b) => b[1].ws - a[1].ws)
    .map(([k, g]) => `${k}: ${g.n} · ${g.ws} MB ws / ${g.priv} MB priv`)
    .join("\n  ");

const first = snapshot();
if (!first) {
  console.error(`No existe el proceso ${pid}.`);
  process.exit(1);
}
let max = first;
const until = Date.now() + secs * 1000;
while (Date.now() < until) {
  await new Promise((r) => setTimeout(r, every));
  const s = snapshot();
  if (!s) break;
  if (s.total.ws > max.total.ws) max = s;
}
console.log(`${secs ? "Máximo" : "Ahora"}: ${max.total.ws} MB ws / ${max.total.priv} MB priv en ${max.procs} procesos\n  ${show(max)}`);
