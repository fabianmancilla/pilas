// Banco del agente: corre las tareas de tareas.mjs con Pi (extensiones de Pilas) contra un llama-server
// local por configuración y mide si las resuelve (tests ocultos), llamadas a herramientas, errores, tokens y tiempo.
//
//   node bench/agente/correr.mjs --verificar                 -> comprueba tareas + soluciones de referencia (sin modelo)
//   node bench/agente/correr.mjs <configs.json> [--tareas a,b] [--semillas 2] [--configs x,y]
//
// configs.json: [{ "nombre", "exe", "args": [...llama-server], "thinking": "off"|"high", "thinkingFormat": "qwen-chat-template" }]
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, appendFileSync, rmSync, existsSync, cpSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { TAREAS } from "./tareas.mjs";
import { SOLUCIONES } from "./soluciones.mjs";

const AQUI = dirname(fileURLToPath(import.meta.url));
const REPO = join(AQUI, "..", "..");
const ENGINE = join(REPO, "engine");
const CLI = join(ENGINE, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const SCRATCH = process.env.BANCO_DIR || join(homedir(), "AppData/Local/hermes/cache/scratch/agente");
const PORT = 8095;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// git desde spawnSync a veces falla con EPERM según el PATH: ruta fija si existe.
const GIT = process.env.GIT || (existsSync("C:/Program Files/Git/cmd/git.exe") ? "C:/Program Files/Git/cmd/git.exe" : "git");
const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };

// El entorno que ve Pi dentro de Pilas (src-tauri/src/shellenv.rs): sin las variables que apagan la
// traducción de rutas de Git Bash, TEMP/TMP de Windows y sin herramientas empaquetadas de la terminal
// desde la que se corre el banco (Hermes deja un rg en WindowsApps que bash no puede ejecutar).
function entornoPilas() {
  const env = { ...process.env };
  delete env.MSYS_NO_PATHCONV; delete env.MSYS2_ARG_CONV_EXCL;
  const temp = join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Temp");
  for (const k of ["TEMP", "TMP"]) if (!/^[A-Za-z]:[\\/]/.test(env[k] ?? "")) env[k] = temp;
  const pk = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  if (pk) env[pk] = env[pk].split(";").filter((p) => !/\\WindowsApps\\NousResearch/i.test(p)).join(";");
  return env;
}

function materializar(dir, archivos) {
  for (const [p, c] of Object.entries(archivos)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), c); }
}
function git(dir, ...a) { const r = spawnSync(GIT, a, { cwd: dir, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a[0]}: ${r.error ?? r.stderr}`); return r.stdout ?? ""; }
function prepararRepo(dir, tarea) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  materializar(dir, tarea.archivos);
  git(dir, "init", "-q"); git(dir, "add", "-A");
  git(dir, "-c", "user.name=banco", "-c", "user.email=banco@local", "commit", "-qm", "inicio");
}
function correrTests(dir, ocultos) {
  const d = join(dir, "test-oculto");
  rmSync(d, { recursive: true, force: true });
  materializar(d, ocultos);
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "test-oculto/"], { cwd: dir, encoding: "utf8", timeout: 90000 });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  const n = (k) => Number(out.match(new RegExp(`^# ${k} (\\d+)`, "m"))?.[1] ?? 0);
  return { ok: r.status === 0, pass: n("pass"), fail: n("fail"), salida: r.status === 0 ? "" : out.slice(-1500) };
}

if (process.argv.includes("--verificar")) {
  // Cada tarea: el repo inicial debe FALLAR los ocultos y la solución de referencia debe pasarlos (y los visibles).
  let mal = 0;
  for (const t of TAREAS) {
    const dir = join(SCRATCH, "verificar", t.id);
    prepararRepo(dir, t);
    const antes = correrTests(dir, t.ocultos);
    materializar(dir, SOLUCIONES[t.id] ?? {});
    const despues = correrTests(dir, t.ocultos);
    const vis = existsSync(join(dir, "test")) ? spawnSync(process.execPath, ["--test", "test/"], { cwd: dir, encoding: "utf8" }).status === 0 : true;
    const bien = !antes.ok && despues.ok && vis;
    if (!bien) mal++;
    console.log(`${bien ? "ok " : "MAL"} ${t.id}: inicial ${antes.pass}/${antes.pass + antes.fail} · referencia ${despues.pass}/${despues.pass + despues.fail} · visibles ${vis ? "ok" : "fallan"}${despues.ok ? "" : "\n" + despues.salida}`);
  }
  process.exit(mal ? 1 : 0);
}

const configs = JSON.parse(readFileSync(process.argv[2], "utf8")).filter((c) => !arg("--configs") || arg("--configs").split(",").includes(c.nombre));
const tareas = TAREAS.filter((t) => !arg("--tareas") || arg("--tareas").split(",").includes(t.id));
const semillas = Number(arg("--semillas") ?? 1);
const OUT = arg("--salida") ?? join(AQUI, "resultados.jsonl");
const LIMITE = Number(process.env.BANCO_LIMITE_MIN ?? 15) * 60000;

function agentDir(c) {
  const d = join(SCRATCH, "agent-" + c.nombre);
  mkdirSync(d, { recursive: true });
  const real = join(homedir(), ".pilas", "agent");
  writeFileSync(join(d, "settings.json"), JSON.stringify({
    defaultProvider: "banco", defaultModel: "m", defaultThinkingLevel: c.thinking,
    extensions: [join(ENGINE, "guard", "index.ts")], defaultTools: ["+tool_search"], retry: { maxRetries: 2, baseDelayMs: 1000 },
  }, null, 2));
  cpSync(join(real, "subagents.json"), join(d, "subagents.json"));
  writeFileSync(join(d, "models.json"), JSON.stringify({ providers: { banco: {
    baseUrl: `http://127.0.0.1:${PORT}/v1`, api: "openai-completions", apiKey: "local",
    models: [{ id: "m", name: c.nombre, reasoning: c.thinking !== "off", contextWindow: 65536, maxTokens: 16384, compat: { thinkingFormat: c.thinkingFormat ?? "qwen-chat-template" } }],
  } } }, null, 2));
  return d;
}

async function servidor(c) {
  const log = join(SCRATCH, `servidor-${c.nombre}.log`);
  writeFileSync(log, "");
  const srv = spawn(c.exe, [...c.args, "--host", "127.0.0.1", "--port", String(PORT), "--no-webui", "--jinja"], { stdio: ["ignore", "pipe", "pipe"] });
  const st = { parseErr: 0, tail: "", acc: 0, gen: 0 };
  const on = (d) => {
    const s = d.toString(); appendFileSync(log, s); st.tail = (st.tail + s).slice(-3000);
    st.parseErr += (s.match(/[Ff]ailed to parse|parse error|Invalid tool call/g) ?? []).length;
    for (const m of s.matchAll(/draft acceptance = [\d.]+ \(\s*(\d+) accepted \/\s*(\d+) generated\)/g)) { st.acc += Number(m[1]); st.gen += Number(m[2]); }
  };
  srv.stdout.on("data", on); srv.stderr.on("data", on);
  let salio = null; srv.on("exit", (code) => (salio = code));
  const t0 = Date.now();
  while (Date.now() - t0 < 300000 && salio === null) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return { srv, st, arranque: (Date.now() - t0) / 1000 }; } catch {}
    await sleep(1000);
  }
  srv.kill();
  throw new Error(`llama-server no arrancó (${salio}): ${st.tail.slice(-800)}`);
}

async function correrTarea(c, agent, t, dir, st) {
  const exts = readdirSync(join(ENGINE, "extensions")).filter((f) => /\.(ts|js)$/.test(f))
    .flatMap((f) => ["-e", join(ENGINE, "extensions", f)]);
  const pi = spawn(process.execPath, [CLI, "--mode", "rpc", "--no-session", "--agent-dir", agent, ...exts], {
    cwd: dir, stdio: ["pipe", "pipe", "pipe"],
    env: { ...entornoPilas(), PI_SKIP_VERSION_CHECK: "1", PI_CODING_AGENT_DIR: agent, PILAS_PERMISSIONS: "auto", PILAS_DESKTOP: "0", PILAS_RETRO: "0", PILAS_RETRO_CATCHUP: "0", PILAS_RETRO_MIN_TURNS: "99" },
  });
  const r = { herramientas: {}, errores: {}, erroresTexto: [], llamadasModelo: 0, dialogos: 0, abortada: false };
  const pend = new Map(); let id = 0, settled, buf = "", stderr = "";
  const listo = new Promise((res) => (settled = res));
  const req = (m) => new Promise((res) => { const i = "r" + ++id; pend.set(i, res); pi.stdin.write(JSON.stringify({ ...m, id: i }) + "\n"); });
  pi.stderr.on("data", (d) => (stderr = (stderr + d).slice(-2000)));
  pi.stdout.setEncoding("utf8");
  pi.stdout.on("data", (ch) => {
    buf += ch; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, ""); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.type === "response" && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); continue; }
      if (m.type === "tool_execution_start") r.herramientas[m.toolName] = (r.herramientas[m.toolName] ?? 0) + 1;
      if (m.type === "tool_execution_end" && m.isError) {
        r.errores[m.toolName] = (r.errores[m.toolName] ?? 0) + 1;
        if (r.erroresTexto.length < 12) r.erroresTexto.push(`${m.toolName}: ${JSON.stringify(m.result?.content?.[0]?.text ?? m.result).slice(0, 160)}`);
      }
      if (m.type === "message_end" && m.message?.role === "assistant") r.llamadasModelo++;
      if (m.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(m.method)) {
        r.dialogos++;
        pi.stdin.write(JSON.stringify({ type: "extension_ui_response", id: m.id, cancelled: true }) + "\n");
      }
      if (m.type === "agent_settled") settled(m);
    }
  });
  const t0 = Date.now(), parse0 = st.parseErr, acc0 = st.acc, gen0 = st.gen;
  await req({ type: "get_state" });
  const sm = await req({ type: "set_model", provider: "banco", modelId: "m" });
  if (!sm.success) throw new Error("set_model: " + JSON.stringify(sm).slice(0, 300));
  await req({ type: "set_thinking_level", level: c.thinking });
  await req({ type: "prompt", message: t.prompt });
  const fin = await Promise.race([listo, sleep(LIMITE).then(() => null)]);
  if (!fin) { r.abortada = true; await Promise.race([req({ type: "abort" }), sleep(15000)]); await Promise.race([listo, sleep(30000)]); }
  r.segundos = Math.round((Date.now() - t0) / 1000);
  const stats = await Promise.race([req({ type: "get_session_stats" }), sleep(10000).then(() => null)]);
  r.tokens = stats?.data?.tokens ?? null;
  r.erroresParseo = st.parseErr - parse0;
  r.aceptacion = st.gen > gen0 ? +((st.acc - acc0) / (st.gen - gen0)).toFixed(3) : null;
  pi.stdin.end(); await sleep(1500);
  spawnSync("taskkill", ["/T", "/F", "/PID", String(pi.pid)]);
  if (stderr.includes("Error") && !r.llamadasModelo) r.stderr = stderr.slice(-600);
  return r;
}

mkdirSync(SCRATCH, { recursive: true });
for (const c of configs) {
  const agent = agentDir(c);
  console.log(`\n== ${c.nombre}: arrancando llama-server`);
  const { srv, st, arranque } = await servidor(c);
  console.log(`listo en ${arranque.toFixed(0)} s`);
  try {
    for (let s = 1; s <= semillas; s++) for (const t of tareas) {
      const dir = join(SCRATCH, "trabajo", c.nombre, `${t.id}-s${s}`);
      prepararRepo(dir, t);
      let r;
      try { r = await correrTarea(c, agent, t, dir, st); } catch (e) { r = { error: String(e).slice(0, 400) }; }
      const tests = correrTests(dir, t.ocultos);
      const diff = (() => { try { return git(dir, "diff", "--stat", "HEAD").trim().split("\n").pop() ?? ""; } catch (e) { return String(e).slice(0, 120); } })();
      const fila = { cuando: new Date().toISOString(), config: c.nombre, tarea: t.id, semilla: s, resuelta: tests.ok, pass: tests.pass, fail: tests.fail, ...r, diff };
      appendFileSync(OUT, JSON.stringify(fila) + "\n");
      const herr = Object.values(r.herramientas ?? {}).reduce((a, b) => a + b, 0), err = Object.values(r.errores ?? {}).reduce((a, b) => a + b, 0);
      console.log(`${tests.ok ? "✓" : "✗"} ${t.id} s${s}: ${r.segundos ?? "-"} s · ${herr} herramientas (${err} con error) · ${r.llamadasModelo ?? "-"} turnos · salida ${r.tokens?.output ?? "-"} tok${r.abortada ? " · ABORTADA" : ""}${r.error ? " · " + r.error : ""}`);
    }
  } finally {
    srv.kill(); spawnSync("taskkill", ["/T", "/F", "/PID", String(srv.pid)]); await sleep(5000);
  }
}
