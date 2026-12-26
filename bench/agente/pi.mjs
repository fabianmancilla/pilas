// Lo común de los bancos del agente (correr.mjs, bloques.mjs): Pi en modo RPC con las extensiones de
// Pilas contra un llama-server local, con el entorno que ve Pi dentro de Pilas.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, appendFileSync, cpSync, readdirSync, existsSync, linkSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

export const AQUI = dirname(fileURLToPath(import.meta.url));
export const REPO = join(AQUI, "..", "..");
export const ENGINE = join(REPO, "engine");
const CLI = join(ENGINE, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
export const SCRATCH = process.env.BANCO_DIR || join(tmpdir(), "pilas-banco-agente");
export const PORT = Number(process.env.BANCO_PUERTO ?? 8095);
const WIN = process.platform === "win32";
/** El motor de Pilas en esta plataforma (`ENGINE` en src-tauri/src/local.rs); BANCO_MOTOR usa otro. */
const MOTORES = process.env.PILAS_MOTORES_DIR || join(homedir(), ".pilas", "motores");
const MOTOR = process.env.BANCO_MOTOR || (WIN ? join(MOTORES, "llamacpp-rocm-lemonade", "b1412", "llama-server.exe") : join(MOTORES, "llamacpp-metal", "b13656", "llama-server"));
/** Cierra un proceso y sus hijos (en Windows no basta con cerrar al padre). */
function cerrar(p) {
  if (WIN) return void spawnSync("taskkill", ["/T", "/F", "/PID", String(p.pid)]);
  try { process.kill(-p.pid, "SIGKILL"); } catch { p.kill("SIGKILL"); }
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Un tope de tiempo que no deja vivo al banco cuando ya terminó. */
const tope = (ms) => new Promise((r) => setTimeout(r, ms, null).unref());
export const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };

// El entorno que ve Pi dentro de Pilas (src-tauri/src/shellenv.rs): sin las variables que apagan la
// traducción de rutas de Git Bash, TEMP/TMP de Windows y sin herramientas empaquetadas de la terminal
// desde la que se corre el banco (Hermes deja un rg en WindowsApps que bash no puede ejecutar).
export function entornoPilas() {
  const env = { ...process.env };
  if (!WIN) return env;
  delete env.MSYS_NO_PATHCONV; delete env.MSYS2_ARG_CONV_EXCL;
  const temp = join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Temp");
  for (const k of ["TEMP", "TMP"]) if (!/^[A-Za-z]:[\\/]/.test(env[k] ?? "")) env[k] = temp;
  const pk = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  if (pk) env[pk] = env[pk].split(";").filter((p) => !/\\WindowsApps\\NousResearch/i.test(p)).join(";");
  return env;
}

/** Los modelos locales de Pilas tal como corren: el servidor sale de ~/.pilas/motores/modelos.json (el de los que no
 * corren en llama.cpp, de lo que Pilas le escribió a su repartidor) y lo que ve Pi, del proveedor `local` del
 * models.json que generó Pilas (--agente <carpeta> para otra instancia). */
export function delRegistro() {
  const reg = JSON.parse(readFileSync(join(MOTORES, "modelos.json"), "utf8"));
  const agente = arg("--agente") ?? join(homedir(), ".pilas", "agent");
  const pi = JSON.parse(readFileSync(join(agente, "models.json"), "utf8")).providers?.local?.models ?? [];
  const rep = join(agente, "motor-local-motores.json");
  const motores = existsSync(rep) ? JSON.parse(readFileSync(rep, "utf8")).motores : {};
  return reg.modelos.map((m) => {
    const vista = pi.find((x) => x.id === m.id);
    if (!vista) throw new Error(`${m.id} no está en ${join(agente, "models.json")}: abre Pilas una vez (lo genera) o usa --agente`);
    const comun = { nombre: m.id, thinking: vista.reasoning ? "high" : "off", compat: vista.compat, niveles: vista.thinkingLevelMap, contexto: m.contexto };
    if (motores[m.id]) {
      const [exe, ...args] = motores[m.id].cmd;
      return { ...comun, id: m.id, exe, args, env: motores[m.id].env };
    }
    const args = ["-m", m.archivo, "-c", String(m.contexto), "-ngl", "99", "-fa", "on", "-np", "1"];
    if (m.proyector) args.push("--mmproj", m.proyector);
    if (m.adaptador) args.push("--lora", m.adaptador);
    if (m.borrador) args.push("-md", m.borrador, "-ngld", "99");
    for (const [k, v] of Object.entries(m.ajustes ?? {})) v === true ? args.push("--" + k) : v !== false && args.push("--" + k, String(v));
    return { ...comun, exe: MOTOR, args };
  });
}

/** Modelos remotos con un nivel de razonamiento: «remoto:zai/glm-5.4@max,zai/glm-5-turbo@off». Usan las
 * cuentas de ~/.pilas/agent (enlaces duros a auth.json y models.json; nunca se copian ni se muestran). */
export function remotos(lista) {
  return lista.split(",").filter(Boolean).map((s) => {
    const [modelo, thinking = "medium"] = s.split("@");
    return { nombre: `${modelo.split("/").pop()}@${thinking}`, remoto: modelo, thinking };
  });
}

/** configs.json, «registro» o «remoto:…», filtradas por --configs. */
export function leerConfigs(fuente) {
  const all = fuente === "registro" ? delRegistro() : fuente.startsWith("remoto:") ? remotos(fuente.slice(7)) : JSON.parse(readFileSync(fuente, "utf8"));
  return all.filter((c) => !arg("--configs") || arg("--configs").split(",").includes(c.nombre));
}

export function agentDir(c) {
  const d = join(SCRATCH, "agent-" + c.nombre);
  mkdirSync(d, { recursive: true });
  const real = join(homedir(), ".pilas", "agent");
  if (c.remoto) {
    const [provider, ...id] = c.remoto.split("/");
    writeFileSync(join(d, "settings.json"), JSON.stringify({
      defaultProvider: provider, defaultModel: id.join("/"), defaultThinkingLevel: c.thinking,
      extensions: [join(ENGINE, "guard", "index.ts")], defaultTools: ["+tool_search"], retry: { maxRetries: 3, baseDelayMs: 2000 },
    }, null, 2));
    if (existsSync(join(real, "subagents.json"))) cpSync(join(real, "subagents.json"), join(d, "subagents.json"));
    for (const f of ["auth.json", "models.json"]) if (!existsSync(join(d, f)) && existsSync(join(real, f))) linkSync(join(real, f), join(d, f));
    return d;
  }
  writeFileSync(join(d, "settings.json"), JSON.stringify({
    defaultProvider: "banco", defaultModel: c.id ?? "m", defaultThinkingLevel: c.thinking,
    extensions: [join(ENGINE, "guard", "index.ts")], defaultTools: ["+tool_search"], retry: { maxRetries: 2, baseDelayMs: 1000 },
  }, null, 2));
  if (existsSync(join(real, "subagents.json"))) cpSync(join(real, "subagents.json"), join(d, "subagents.json"));
  writeFileSync(join(d, "models.json"), JSON.stringify({ providers: { banco: {
    baseUrl: `http://127.0.0.1:${PORT}/v1`, api: "openai-completions", apiKey: "local",
    models: [{ id: c.id ?? "m", name: c.nombre, reasoning: c.thinking !== "off", contextWindow: c.contexto ?? 65536, maxTokens: Number(process.env.BANCO_MAX_SALIDA ?? 16384), ...(c.niveles ? { thinkingLevelMap: c.niveles } : {}), compat: c.compat ?? { thinkingFormat: c.thinkingFormat ?? "qwen-chat-template" } }],
  } } }, null, 2));
  return d;
}

export async function servidor(c) {
  if (c.remoto) return { srv: null, st: { parseErr: 0, tail: "", acc: 0, gen: 0 }, arranque: 0 };
  const log = join(SCRATCH, `servidor-${c.nombre}.log`);
  writeFileSync(log, "");
  // Con `id`, es el comando de su propio motor, completo: solo falta decirle el puerto y la llave.
  const poner = (s) => s.replaceAll("{puerto}", String(PORT)).replaceAll("{llave}", "local");
  const args = c.id ? c.args.map(poner) : [...c.args, "--host", "127.0.0.1", "--port", String(PORT), "--no-webui", "--jinja"];
  const env = { ...process.env, ...Object.fromEntries(Object.entries(c.env ?? {}).map(([k, v]) => [k, poner(v)])) };
  const srv = spawn(c.exe, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: !WIN });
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
  throw new Error(`el motor no arrancó (${salio}): ${st.tail.slice(-800)}`);
}

export async function apagar(srv) {
  if (!srv) return;
  // En Windows, primero el árbol completo: muerto el padre, ya no se sabe qué procesos abrió.
  if (!WIN) { srv.kill(); await sleep(1500); }
  cerrar(srv); await sleep(5000);
}

/** Un pedido a Pi en `dir`. Devuelve herramientas, errores, turnos, tokens, tiempo y el texto de las respuestas. */
export async function correrPi(c, agent, prompt, dir, st, { limiteMs = 15 * 60000, env = {} } = {}) {
  const exts = readdirSync(join(ENGINE, "extensions")).filter((f) => /\.(ts|js)$/.test(f))
    .flatMap((f) => ["-e", join(ENGINE, "extensions", f)]);
  const pi = spawn(process.execPath, [CLI, "--mode", "rpc", "--no-session", "--agent-dir", agent, ...exts], {
    cwd: dir, stdio: ["pipe", "pipe", "pipe"], detached: !WIN,
    env: { ...entornoPilas(), PI_SKIP_VERSION_CHECK: "1", PI_CODING_AGENT_DIR: agent, PILAS_PERMISSIONS: "auto", PILAS_DESKTOP: "0", PILAS_RETRO: "0", PILAS_RETRO_CATCHUP: "0", PILAS_RETRO_MIN_TURNS: "99", ...env },
  });
  const r = { herramientas: {}, errores: {}, erroresTexto: [], llamadasModelo: 0, dialogos: 0, abortada: false, respuestas: [] };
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
      if (m.type === "message_end" && m.message?.role === "assistant") {
        r.llamadasModelo++;
        const txt = (m.message.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("");
        if (txt.trim()) r.respuestas.push(txt);
      }
      if (m.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(m.method)) {
        r.dialogos++;
        pi.stdin.write(JSON.stringify({ type: "extension_ui_response", id: m.id, cancelled: true }) + "\n");
      }
      if (m.type === "agent_settled") settled(m);
    }
  });
  const t0 = Date.now(), parse0 = st.parseErr, acc0 = st.acc, gen0 = st.gen;
  await req({ type: "get_state" });
  const [provider, ...mid] = (c.remoto ?? `banco/${c.id ?? "m"}`).split("/");
  const sm = await req({ type: "set_model", provider, modelId: mid.join("/") });
  if (!sm.success) throw new Error("set_model: " + JSON.stringify(sm).slice(0, 300));
  await req({ type: "set_thinking_level", level: c.thinking });
  r.razonamiento = (await req({ type: "get_state" })).data?.thinkingLevel;
  await req({ type: "prompt", message: prompt });
  const fin = await Promise.race([listo, tope(limiteMs)]);
  if (!fin) { r.abortada = true; await Promise.race([req({ type: "abort" }), tope(15000)]); await Promise.race([listo, tope(30000)]); }
  r.segundos = Math.round((Date.now() - t0) / 1000);
  const stats = await Promise.race([req({ type: "get_session_stats" }), tope(10000)]);
  r.tokens = stats?.data?.tokens ?? null;
  r.erroresParseo = st.parseErr - parse0;
  r.aceptacion = st.gen > gen0 ? +((st.acc - acc0) / (st.gen - gen0)).toFixed(3) : null;
  pi.stdin.end(); await sleep(1500);
  cerrar(pi);
  if (stderr.includes("Error") && !r.llamadasModelo) r.stderr = stderr.slice(-600);
  return r;
}
