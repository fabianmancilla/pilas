// F2.0 · prueba técnica del canal de turnos (desechable). Hace de "Rust": recibe los pedidos de turno
// de la sonda (diálogo input "pilas:turno"), los concede con un cupo por modelo y verifica el contrato.
//
// Uso (desde la raíz del repo):
//   node bench/turnos/driver.mjs <escenario> [--cupo N] [--retraso ms] [--modelo prov/id]
//   escenarios: inmediato | retraso | subagente | paralelo | abortar | abortar-sub | error
// Agente aislado en $TURNOS_DIR (o <tmp>/pilas-turnos): copia de settings/subagents, enlaces duros a
// auth.json y models.json (las llaves no se copian ni se imprimen); el settings.json carga solo la sonda.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const engine = join(repo, "engine");
const cli = join(engine, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const realAgent = join(homedir(), ".pilas", "agent");
const agent = join(process.env.TURNOS_DIR ?? join(tmpdir(), "pilas-turnos"), "agent");

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const escenario = argv[0] ?? "inmediato";
const cupo = Number(opt("--cupo") ?? 1);
let retraso = Number(opt("--retraso") ?? (escenario === "retraso" ? 3000 : 0));
const modelo = opt("--modelo") ?? (escenario === "error" ? "zai/glm-5.3-highspeed" : "zai/glm-5-turbo");

const PROMPTS = {
  leer: 'Lee el archivo package.json de la carpeta actual con la herramienta read y responde solo con el valor del campo "name".',
  subagente:
    'Usa la herramienta Agent con subagent_type "Explore" para que un subagente lea package.json y te diga el valor del campo "name". Después respóndeme solo ese valor.',
  paralelo:
    'En UN SOLO mensaje llama dos veces a la herramienta Agent (subagent_type "Explore", en primer plano): un subagente que lea package.json y diga el campo "name", y otro que lea README.md y diga su primera línea. Después resume los dos resultados en dos líneas.',
  ok: "Responde solo: ok",
};

// ── agente aislado ──
rmSync(agent, { recursive: true, force: true });
mkdirSync(agent, { recursive: true });
for (const f of ["auth.json", "models.json"]) if (existsSync(join(realAgent, f))) linkSync(join(realAgent, f), join(agent, f));
if (existsSync(join(realAgent, "subagents.json"))) copyFileSync(join(realAgent, "subagents.json"), join(agent, "subagents.json"));
const settings = JSON.parse(readFileSync(join(realAgent, "settings.json"), "utf8"));
settings.extensions = [join(here, "probe.ts")];
writeFileSync(join(agent, "settings.json"), JSON.stringify(settings, null, 2));

// ── Pi ──
const t0 = performance.now();
const now = () => Math.round(performance.now() - t0);
const log = (s) => console.log(`${String(now()).padStart(6)} ms  ${s}`);
const child = spawn(
  process.execPath,
  [cli, "--mode", "rpc", "--no-session", "--agent-dir", agent, "-e", join(engine, "extensions", "subagents.ts")],
  { cwd: repo, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PI_SKIP_VERSION_CHECK: "1" } },
);
const write = (o) => child.stdin.write(JSON.stringify(o) + "\n");

const esperas = [];
let violaciones = 0;
let probeBuf = "";
child.stderr.setEncoding("utf8");
child.stderr.on("data", (d) => {
  probeBuf += d;
  let i;
  while ((i = probeBuf.indexOf("\n")) >= 0) {
    const line = probeBuf.slice(0, i).trim();
    probeBuf = probeBuf.slice(i + 1);
    if (!line) continue;
    const m = line.match(/obtiene \S+ tras ([\d.]+) ms/);
    if (m) esperas.push(Number(m[1]));
    if (line.includes("VIOLACIÓN")) violaciones++;
    if (line.startsWith("[sonda")) log(`  sonda│ ${line.replace(/^\[sonda [\d:.]+\] /, "")}`);
    else if (process.env.TURNOS_STDERR) log(`  stderr│ ${line.slice(0, 200)}`);
  }
});

// ── repartidor ──
const held = new Map(); // lease → { id, resource, who, at, sentAt }
const fila = []; // { id, lease, resource, who, at }
const st = { pedidos: 0, deSubagentes: 0, concedidos: 0, soltados: 0, abandonados: 0, desconocidos: 0, maxSimultaneos: 0, maxFila: 0 };
const ids = []; // ids de diálogo (para la concesión tardía del escenario abortar)
let retener = false; // no conceder nada
let retenerSub = false; // no conceder a subagentes
const short = (l) => String(l).slice(0, 8);
const enUso = (r) => [...held.values()].filter((h) => h.resource === r).length;
function pump() {
  for (let i = 0; i < fila.length; i++) {
    const q = fila[i];
    if (retener || (retenerSub && String(q.who).startsWith("sub:")) || enUso(q.resource) >= cupo) continue;
    fila.splice(i--, 1);
    const h = { ...q, sentAt: undefined };
    held.set(q.lease, h);
    st.maxSimultaneos = Math.max(st.maxSimultaneos, enUso(q.resource));
    const send = () => {
      if (!held.has(q.lease)) return; // lo soltaron mientras tanto
      h.sentAt = now();
      st.concedidos++;
      write({ type: "extension_ui_response", id: q.id, value: "ok" });
      log(`CONCEDE ${short(q.lease)} a ${q.who} (esperó ${h.sentAt - q.at} ms)`);
    };
    if (retraso) setTimeout(send, retraso);
    else send();
  }
}
function soltar(lease, why) {
  if (held.delete(lease)) {
    st.soltados++;
    log(`suelta ${short(lease)} (${why})`);
  } else {
    const i = fila.findIndex((q) => q.lease === lease);
    if (i >= 0) {
      fila.splice(i, 1);
      st.abandonados++;
      log(`retira de la fila ${short(lease)} (${why})`);
    } else {
      st.desconocidos++;
      log(`suelta desconocido ${short(lease)} (${why})`);
    }
  }
  pump();
}

// ── eventos de Pi ──
const pending = new Map();
let settled;
let settledP = new Promise((r) => (settled = r));
const nextSettled = () => (settledP = new Promise((r) => (settled = r)));
let firstAsk;
const firstAskP = new Promise((r) => (firstAsk = r));
let firstSubAsk;
const firstSubAskP = new Promise((r) => (firstSubAsk = r));
let empezoSinTurno = false;
const llamadasSinTurno = [];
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
    if (msg.type === "extension_ui_request") {
      if (msg.method === "input" && msg.title === "pilas:turno") {
        const info = JSON.parse(msg.placeholder);
        st.pedidos++;
        if (String(info.who).startsWith("sub:")) st.deSubagentes++;
        ids.push(msg.id);
        fila.push({ id: msg.id, lease: info.lease, resource: info.resource, who: info.who, at: now() });
        log(`PIDE ${short(info.lease)} ${info.who} ${info.resource}`);
        firstAsk();
        if (String(info.who).startsWith("sub:")) firstSubAsk();
        pump();
        st.maxFila = Math.max(st.maxFila, fila.length); // los que quedaron esperando
      } else if (msg.method === "setWidget" && msg.widgetKey === "pilas:turno" && msg.widgetLines?.[0]) {
        const { release, why } = JSON.parse(msg.widgetLines[0]);
        soltar(release, why);
      } else if (["select", "confirm", "input", "editor"].includes(msg.method)) {
        log(`otro diálogo (${msg.method}): ${String(msg.title).slice(0, 80)} → cancelado`);
        write({ type: "extension_ui_response", id: msg.id, cancelled: true });
      }
      continue;
    }
    if (msg.type === "message_start" && msg.message?.role === "assistant") {
      const conTurno = [...held.values()].some((h) => h.who === "principal" && h.sentAt !== undefined);
      empezoSinTurno = !conTurno;
      log(`principal: respuesta del modelo empieza${conTurno ? "" : " (sin turno concedido)"}`);
    }
    if (msg.type === "message_end" && msg.message?.role === "assistant") {
      // Al abortar, Pi cierra la corrida con un mensaje sintético `aborted` sin llamar al modelo: no cuenta.
      if (empezoSinTurno && msg.message.stopReason !== "aborted") llamadasSinTurno.push(now());
      empezoSinTurno = false;
      log(`principal: respuesta termina (stop=${msg.message.stopReason})`);
    }
    if (msg.type === "tool_execution_start") log(`principal: herramienta ${msg.toolName}`);
    if (msg.type === "auto_retry_start") log(`principal: reintento ${msg.attempt ?? "?"} en ${msg.delayMs ?? "?"} ms`);
    if (msg.type === "agent_settled") {
      log(`agent_settled aborted=${msg.aborted}`);
      settled(msg);
    }
  }
});

let n = 0;
const req = (cmd, timeout = 30000) =>
  new Promise((resolve, reject) => {
    const id = `t-${++n}`;
    pending.set(id, resolve);
    write({ ...cmd, id });
    setTimeout(() => reject(new Error(`timeout ${cmd.type}`)), timeout);
  });
const until = (p, ms, what) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error(`timeout: ${what}`)), ms))]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const check = (ok, text) => checks.push(`${ok ? "✓" : "✗"} ${text}`);

try {
  const state = await req({ type: "get_state" });
  log(`Pi listo (modelo inicial ${state.data?.model?.provider}/${state.data?.model?.id})`);
  const [provider, ...rest] = modelo.split("/");
  const set = await req({ type: "set_model", provider, modelId: rest.join("/") });
  log(`set_model ${modelo}: ${set.success ? "ok" : set.error}`);
  log(`escenario=${escenario} cupo=${cupo} retraso=${retraso} ms`);

  if (escenario === "abortar-sub") {
    // El principal pide los subagentes; a ellos no se les concede y se aborta mientras esperan.
    retenerSub = true;
    await req({ type: "prompt", message: PROMPTS.subagente });
    await until(firstSubAskP, 90000, "primer pedido de un subagente");
    await sleep(2000);
    const tAbort = now();
    const ab = await req({ type: "abort" });
    log(`abort → ${ab.success ? "ok" : ab.error}`);
    let cortó = true;
    try {
      await until(settledP, 10000, "settled tras abort");
    } catch {
      cortó = false;
      log("el abort NO terminó la corrida en 10 s: concedo para destrabar");
      retenerSub = false;
      pump();
      await until(settledP, 90000, "settled tras conceder");
    }
    check(cortó, `abortar con un subagente esperando turno termina la corrida (${now() - tAbort} ms)`);
    check(st.abandonados >= 1, `el subagente avisó que abandonó su pedido (abandonados=${st.abandonados})`);
    retenerSub = false;
  } else if (escenario === "abortar") {
    retener = true;
    await req({ type: "prompt", message: PROMPTS.leer });
    await until(firstAskP, 60000, "primer pedido");
    await sleep(2000);
    const tAbort = now();
    const ab = await req({ type: "abort" });
    log(`abort → ${ab.success ? "ok" : ab.error}`);
    let cortó = true;
    try {
      await until(settledP, 8000, "settled tras abort");
    } catch {
      cortó = false;
      log("el abort NO terminó la corrida en 8 s: concedo para destrabar");
      retener = false;
      pump();
      await until(settledP, 60000, "settled tras conceder");
    }
    check(cortó, `abortar mientras espera turno termina la corrida (${now() - tAbort} ms)`);
    check(st.abandonados >= 1 && fila.length === 0, `la sonda avisó que abandonó el pedido (abandonados=${st.abandonados}, en fila=${fila.length})`);
    // Concesión tardía del pedido abortado: Pi debe ignorarla sin romperse.
    for (const id of ids) write({ type: "extension_ui_response", id, value: "ok" });
    await sleep(800);
    check(child.exitCode === null, "una concesión tardía (diálogo ya cerrado) no rompe a Pi");
    retener = false;
    nextSettled();
    await req({ type: "prompt", message: PROMPTS.ok });
    await until(settledP, 120000, "segundo prompt");
    check(held.size === 0, "la sesión sigue funcionando después: nuevo turno pedido, concedido y soltado");
  } else {
    const prompt = escenario === "subagente" ? PROMPTS.subagente : escenario === "paralelo" ? PROMPTS.paralelo : escenario === "error" ? PROMPTS.ok : PROMPTS.leer;
    await req({ type: "prompt", message: prompt });
    await until(settledP, 240000, "agent_settled");
  }
  await sleep(500);

  // ── verificación ──
  check(st.pedidos > 0, `hubo pedidos de turno (${st.pedidos})`);
  check(st.pedidos === st.soltados + st.abandonados, `cada pedido se soltó o se abandonó (pedidos ${st.pedidos} = soltados ${st.soltados} + abandonados ${st.abandonados})`);
  check(held.size === 0 && fila.length === 0, `no quedan turnos tomados ni en fila (tomados ${held.size}, fila ${fila.length})`);
  check(violaciones === 0, `ninguna llamada al modelo sin turno según la sonda (violaciones ${violaciones})`);
  check(llamadasSinTurno.length === 0, `la sesión principal nunca empezó a responder sin turno concedido (${llamadasSinTurno.length})`);
  check(st.maxSimultaneos <= cupo, `nunca más de ${cupo} turno(s) a la vez por modelo (máx. ${st.maxSimultaneos})`);
  if (escenario === "retraso") check(esperas.length > 0 && esperas.every((w) => w >= retraso - 5), `cada llamada esperó el retraso (${esperas.join(", ")} ms)`);
  if (escenario === "subagente") check(st.deSubagentes >= 1, `el subagente pidió turno por la sesión principal (${st.deSubagentes} pedidos)`);
  if (escenario === "paralelo") {
    check(st.deSubagentes >= 2, `los dos subagentes pidieron turno (${st.deSubagentes} pedidos de subagentes)`);
    check(cupo > 1 || st.maxFila >= 1, `con cupo ${cupo}, alguien esperó en la fila (máx. en fila ${st.maxFila})`);
  }
  console.log("\n== resumen");
  console.log(JSON.stringify({ escenario, cupo, retraso, modelo, ...st, esperasSonda_ms: esperas }));
  for (const c of checks) console.log(c);
  if (checks.some((c) => c.startsWith("✗"))) process.exitCode = 1;
} catch (e) {
  console.error("FALLO:", e.message);
  process.exitCode = 1;
} finally {
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.on("exit", () => process.exit());
    setTimeout(() => process.exit(), 5000);
  } else {
    child.kill();
    process.exit();
  }
}
