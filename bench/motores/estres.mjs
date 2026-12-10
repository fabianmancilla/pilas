// Estabilidad de un motor con API OpenAI: arranca su servidor (o usa uno ya arrancado), lo carga
// varios minutos con peticiones reales (prompt largo + respuesta), corta peticiones a la mitad,
// lo reinicia N veces y registra errores, caídas, velocidad por petición y memoria.
// Uso: node estres.mjs <nombre> <minutos> <reinicios> -- <exe> <args del servidor...>
//   El servidor debe escuchar en 127.0.0.1:PUERTO (variable PUERTO, por defecto 8091).
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join, dirname } from "node:path";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const [nombre, minutos, reinicios] = argv.slice(0, sep);
const [exe, ...srvArgs] = argv.slice(sep + 1);
const PORT = Number(process.env.PUERTO || 8091);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = join(dirname(new URL(import.meta.url).pathname).replace(/^\/(\w:)/, "$1"), "estabilidad.jsonl");
const ps = (cmd) => execFileSync("powershell", ["-NoProfile", "-Command", cmd], { encoding: "utf8" }).trim();
const freeCommitGB = () => Number(ps("(Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory/1MB"));
const driverEvents = (since) => {
  try {
    return ps(`@(Get-WinEvent -FilterHashtable @{LogName='System'; StartTime=[datetime]'${since}'} -ErrorAction SilentlyContinue) | Where-Object { $_.Id -in 4101,141,117 -or $_.ProviderName -like '*amdkmdag*' } | ForEach-Object { \"$($_.TimeCreated) $($_.ProviderName) $($_.Id)\" }; exit 0`).split("\n").filter(Boolean);
  } catch { return []; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = new Date();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s]`, ...a);

let srv, srvLog = "", exits = [];
const external = exe === "externo"; // un servidor que arrancó otro (p. ej. `strata launch`): solo se usa
async function startServer() {
  srvLog = "";
  const t = Date.now();
  if (!external) {
    srv = spawn(exe, srvArgs, { stdio: ["ignore", "pipe", "pipe"], cwd: dirname(exe) });
    srv.stdout.on("data", (d) => (srvLog = (srvLog + d).slice(-20000)));
    srv.stderr.on("data", (d) => (srvLog = (srvLog + d).slice(-20000)));
    srv.on("exit", (c) => exits.push({ code: c, at: Math.round((Date.now() - t0) / 1000) }));
  } else srv = { exitCode: null };
  for (let i = 0; i < 600; i++) {
    if (srv.exitCode !== null) throw new Error(`el servidor se cerró al arrancar (${srv.exitCode}): ${srvLog.slice(-600)}`);
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) { const j = await r.json().catch(() => ({})); if (!j.status || j.status === "ok") return (Date.now() - t) / 1000; }
    } catch {}
    try { const r = await fetch(`${BASE}/v1/models`); if (r.ok) return (Date.now() - t) / 1000; } catch {}
    await sleep(1000);
  }
  throw new Error("el servidor no quedó listo en 10 min");
}
async function stopServer() {
  if (external || !srv || srv.exitCode !== null) return;
  try { execFileSync("taskkill", ["/T", "/F", "/PID", String(srv.pid)]); } catch {}
  await sleep(3000);
}

// Prompt largo con variación para que la caché no lo resuelva todo (~6K tokens).
const base = Array.from({ length: 220 }, (_, i) => `Línea ${i}: la función calcula el total de la factura ${i * 7} sumando impuestos y descuentos del cliente ${i % 13}.`).join("\n");
const prompt = (n) => `Petición ${n} (${Math.random().toString(36).slice(2)}).\n${base}\n\nResume en 5 viñetas qué hace este código y menciona un error posible.`;

async function ask(n, abortAfterMs) {
  const ctrl = new AbortController();
  const t = Date.now();
  if (abortAfterMs) setTimeout(() => ctrl.abort(), abortAfterMs);
  try {
    // En streaming: así se mide igual en cualquier motor (primer token = lectura del prompt; lo demás = escritura).
    const r = await fetch(`${BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: process.env.MODELO || "x", messages: [{ role: "user", content: prompt(n) }], max_tokens: 256, temperature: 0.7, stream: true, stream_options: { include_usage: true } }),
      signal: ctrl.signal,
    });
    if (!r.ok) return { n, ok: false, error: `${r.status} ${(await r.text()).slice(0, 200)}` };
    let first = 0, text = "", usage = {}, timings = {}, buf = "", deltas = 0;
    const dec = new TextDecoder();
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith("data:") || line === "data: [DONE]") continue;
        let j;
        try { j = JSON.parse(line.slice(5)); } catch { continue; }
        const d = j.choices?.[0]?.delta ?? {};
        const piece = (d.content ?? "") + (d.reasoning_content ?? "") + (d.reasoning ?? "");
        if (piece) { if (!first) first = Date.now(); text += piece; deltas++; }
        if (j.usage) usage = j.usage;
        if (j.timings) timings = j.timings;
      }
    }
    const end = Date.now();
    const gen = usage.completion_tokens ?? deltas;
    const ttft = first ? (first - t) / 1000 : null;
    return {
      n, ok: true, s: (end - t) / 1000, prompt: usage.prompt_tokens, gen, ttft,
      // del cliente (comparable entre motores)
      ppCliente: ttft && usage.prompt_tokens ? +(usage.prompt_tokens / ttft).toFixed(1) : undefined,
      tgCliente: first && gen > 1 ? +((gen - 1) / ((end - first) / 1000)).toFixed(1) : undefined,
      // del motor, si las reporta (llama.cpp)
      pp: timings.prompt_per_second ? +timings.prompt_per_second.toFixed(1) : undefined,
      tg: timings.predicted_per_second ? +timings.predicted_per_second.toFixed(1) : undefined,
      vacia: !text.trim(),
    };
  } catch (e) {
    return { n, ok: false, abortada: !!abortAfterMs && e.name === "AbortError", error: String(e).slice(0, 160) };
  }
}

const rec = { cuando: t0.toISOString(), nombre, args: srvArgs.join(" "), arranques: [], peticiones: 0, fallas: [], cortes: 0, recuperoTrasCorte: 0, commitLibreMin: 99, pp: [], tg: [], ppCliente: [], tgCliente: [], ttft: [] };
let n = 0;
try {
  for (let ciclo = 0; ciclo <= Number(reinicios); ciclo++) {
    const listo = await startServer();
    rec.arranques.push(+listo.toFixed(1));
    log(`arranque ${ciclo + 1}: listo en ${listo.toFixed(1)} s`);
    const fin = Date.now() + (ciclo === 0 ? Number(minutos) * 60_000 : 60_000);
    while (Date.now() < fin) {
      n++;
      // Cada 5.ª petición se corta a los 2 s (a media lectura del prompt) y luego se comprueba que siga respondiendo.
      const r = await ask(n, n % 5 === 0 ? 2000 : 0);
      rec.peticiones++;
      if (n % 5 === 0) {
        rec.cortes++;
        const despues = await ask(++n);
        rec.peticiones++;
        if (despues.ok) rec.recuperoTrasCorte++;
        else rec.fallas.push({ tras: "corte", ...despues });
      } else if (!r.ok) rec.fallas.push(r);
      else {
        if (r.pp) rec.pp.push(r.pp);
        if (r.tg) rec.tg.push(r.tg);
        if (r.ppCliente) rec.ppCliente.push(r.ppCliente);
        if (r.tgCliente) rec.tgCliente.push(r.tgCliente);
        if (r.ttft) rec.ttft.push(r.ttft);
        if (r.vacia) rec.fallas.push({ n, vacia: true });
      }
      if (n % 6 === 0) { rec.commitLibreMin = Math.min(rec.commitLibreMin, freeCommitGB()); log(`${n} peticiones · último pp ${r.ppCliente ?? "-"} tg ${r.tgCliente ?? "-"} · fallas ${rec.fallas.length}`); }
      if (srv.exitCode !== null) { rec.fallas.push({ n, caida: true, log: srvLog.slice(-400) }); break; }
    }
    await stopServer();
  }
} catch (e) {
  rec.fallas.push({ fatal: String(e).slice(0, 500) });
  await stopServer();
}
const med = (a) => (a.length ? +a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(1) : null);
const stat = (a) => ({ mediana: med(a), min: a.length ? Math.min(...a) : null, max: a.length ? Math.max(...a) : null });
const sum = { ...rec, pp: stat(rec.pp), tg: stat(rec.tg), ppCliente: stat(rec.ppCliente), tgCliente: stat(rec.tgCliente), ttft: stat(rec.ttft), salidasInesperadas: exits.filter((x) => x.code !== 1 && x.code !== null).length, eventosDriver: driverEvents(t0.toISOString()), segundos: Math.round((Date.now() - t0) / 1000) };
appendFileSync(OUT, JSON.stringify(sum) + "\n");
console.log(JSON.stringify({ nombre, peticiones: sum.peticiones, fallas: sum.fallas.length, cortes: sum.cortes, recupero: sum.recuperoTrasCorte, arranques: sum.arranques, ppMotor: sum.pp, tgMotor: sum.tg, ppCliente: sum.ppCliente, tgCliente: sum.tgCliente, ttft: sum.ttft, commitLibreMin: sum.commitLibreMin, eventosDriver: sum.eventosDriver }, null, 1));
if (sum.fallas.length) console.log("FALLAS:", JSON.stringify(sum.fallas.slice(0, 5)));
