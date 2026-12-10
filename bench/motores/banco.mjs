// Banco de motores locales: corre llama-bench (o un comando dado) con guardas de memoria y registra
// rendimiento, memoria usada y eventos del driver. Uno a la vez.
// Uso: node banco.mjs <motor> <modelo.gguf> [args extra de llama-bench...]
//   motor = carpeta en ~/.pilas/motores (p. ej. llamacpp-vulkan/b13146)
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, statSync, existsSync, readdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";

const [motor, modelo, ...extra] = process.argv.slice(2);
const OUT = join(dirname(new URL(import.meta.url).pathname).replace(/^\/(\w:)/, "$1"), "resultados.jsonl");
const exe = join(homedir(), ".pilas", "motores", motor, "llama-bench.exe");

const ps = (cmd) => execFileSync("powershell", ["-NoProfile", "-Command", cmd], { encoding: "utf8" }).trim();
const freeCommitGB = () => Number(ps("(Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory/1MB"));
const gpuGB = () => {
  const v = ps("$d=((Get-Counter '\\GPU Adapter Memory(*)\\Dedicated Usage').CounterSamples|Measure-Object CookedValue -Sum).Sum; $s=((Get-Counter '\\GPU Adapter Memory(*)\\Shared Usage').CounterSamples|Measure-Object CookedValue -Sum).Sum; \"$($d/1GB) $($s/1GB)\"").split(" ");
  return { dedicada: +Number(v[0]).toFixed(2), compartida: +Number(v[1]).toFixed(2) };
};
const driverEvents = (sinceIso) => {
  try {
    return ps(`@(Get-WinEvent -FilterHashtable @{LogName='System'; StartTime=[datetime]'${sinceIso}'} -ErrorAction SilentlyContinue) | Where-Object { $_.Id -in 4101,141,117 -or $_.ProviderName -like '*amdkmdag*' } | ForEach-Object { \"$($_.TimeCreated) $($_.ProviderName) $($_.Id)\" }; exit 0`)
      .split("\n").filter(Boolean);
  } catch {
    return []; // sin eventos, Get-WinEvent termina con error
  }
};

// Tamaño del modelo (todas las partes si viene partido).
const parts = /-00001-of-0000\d\.gguf$/.test(modelo)
  ? readdirSync(dirname(modelo)).filter((f) => f.startsWith(basename(modelo).replace(/-00001-of-.*/, ""))).map((f) => join(dirname(modelo), f))
  : [modelo];
const sizeGB = parts.reduce((a, p) => a + statSync(p).size, 0) / 1e9;

const libre = freeCommitGB();
const need = sizeGB * 1.1 + 8;
if (libre < need) {
  console.log(`NO CORRO: commit libre ${libre.toFixed(1)} GB < ${need.toFixed(1)} GB necesarios para ${sizeGB.toFixed(1)} GB de modelo`);
  process.exit(2);
}
if (!existsSync(exe)) throw new Error(`no existe ${exe}`);

const t0 = new Date();
const args = ["-m", modelo, "-ngl", "99", "-fa", "1", "-r", "3", "-o", "json", ...extra];
console.log(`${t0.toLocaleTimeString()} ${motor} · ${basename(modelo)} (${sizeGB.toFixed(1)} GB) · commit libre ${libre.toFixed(1)} GB · ${args.slice(2).join(" ")}`);

let minCommit = libre;
let peakGpu = { dedicada: 0, compartida: 0 };
const sampler = setInterval(() => {
  try {
    minCommit = Math.min(minCommit, freeCommitGB());
    const g = gpuGB();
    if (g.dedicada + g.compartida > peakGpu.dedicada + peakGpu.compartida) peakGpu = g;
  } catch {}
}, 4000);

const child = spawn(exe, args, { cwd: dirname(exe), stdio: ["ignore", "pipe", "pipe"] });
let out = "", err = "";
child.stdout.on("data", (d) => (out += d));
child.stderr.on("data", (d) => (err += d));
const limit = setTimeout(() => { err += "\n[TIEMPO AGOTADO 25 min]"; child.kill(); }, 25 * 60_000);
const code = await new Promise((r) => child.on("close", r));
clearTimeout(limit);
clearInterval(sampler);
const secs = (Date.now() - t0.getTime()) / 1000;

let rows = [];
try { rows = JSON.parse(out); } catch {}
const eventos = driverEvents(t0.toISOString());
const devLine = (err.match(/(Vulkan0|ROCm0|using device[^\n]*|ggml_vulkan: [^\n]*|ggml_cuda_init[^\n]*|found \d+ ROCm devices[^\n]*)/) || [""])[0];
const res = rows.map((r) => ({ prueba: r.n_prompt ? `pp${r.n_prompt}` : `tg${r.n_gen}`, profundidad: r.n_depth ?? 0, tps: +r.avg_ts.toFixed(1), desv: +r.stddev_ts.toFixed(1), ub: r.n_ubatch, backend: r.backends }));
const rec = { cuando: t0.toISOString(), motor, modelo: basename(modelo), gb: +sizeGB.toFixed(1), args: args.slice(2).join(" "), codigo: code, segundos: Math.round(secs), commitLibreMin: +minCommit.toFixed(1), gpuPico: peakGpu, eventosDriver: eventos, dispositivo: devLine, resultados: res, error: code === 0 ? undefined : err.trim().split("\n").slice(-6).join(" | ") };
appendFileSync(OUT, JSON.stringify(rec) + "\n");
for (const r of res) console.log(`  ${r.prueba}${r.profundidad ? " @" + r.profundidad : ""}: ${r.tps} ± ${r.desv} tok/s`);
console.log(`  código ${code} · ${Math.round(secs)} s · commit libre mín ${minCommit.toFixed(1)} GB · GPU pico ${peakGpu.dedicada}+${peakGpu.compartida} GB · eventos del driver: ${eventos.length}`);
if (code !== 0) console.log("  ERROR:", rec.error);
