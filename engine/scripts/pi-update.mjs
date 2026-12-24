// Versiones de Pi para Pilas (Ajustes › Pi): ver si hay una nueva, instalarla aparte y probarla
// antes de usarla. Lo llama src-tauri/src/pi_update.rs; también sirve a mano.
//
//   node engine/scripts/pi-update.mjs check <versión en uso>
//       -> {"latest","date","notes":[{version,date,text}]}   (notas solo de lo posterior a la versión en uso)
//   node engine/scripts/pi-update.mjs try <carpeta de versiones> <versión> <Pi en uso: carpeta con node_modules> <modelo> [carpeta del agente]
//       -> una línea JSON por paso ({"step","state","detail"}) y al final {"done":true,"ok",...};
//          el resultado también queda en <carpeta>/<versión>/prueba.json
//
// Cada versión vive en <carpeta de versiones>/<versión>/node_modules (instalada con npm, ~150 MB).
// Las extensiones siguen siendo las de engine/extensions: Pi les da su propia copia de
// @earendil-works/* (módulos virtuales), así que corren con la versión que las carga.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = "@earendil-works/pi-coding-agent";
const engine = join(dirname(fileURLToPath(import.meta.url)), "..");
const smoke = join(engine, "scripts", "smoke-rpc.mjs");
const say = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const cliIn = (dir) => join(dir, "node_modules", PKG, "dist", "bundle", "cli.js");
const versionIn = (dir) => {
  try {
    return JSON.parse(readFileSync(join(dir, "node_modules", PKG, "package.json"), "utf8")).version;
  } catch {
    return null;
  }
};

/** 1.10.0 > 1.9.0 */
export function newer(a, b) {
  const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
}

/** Secciones `## [x.y.z] - fecha` del CHANGELOG posteriores a `from`. */
function notesAfter(md, from) {
  const out = [];
  const parts = md.split(/^## /m).slice(1);
  for (const p of parts) {
    const m = /^\[?(\d+\.\d+\.\d+[^\]\s]*)\]?(?:\s*-\s*(\S+))?/.exec(p);
    if (!m) continue;
    if (!newer(m[1], from)) continue;
    out.push({ version: m[1], date: m[2] ?? null, text: p.slice(p.indexOf("\n") + 1).trim().slice(0, 6000) });
  }
  return out;
}

async function check(current) {
  const r = await fetch(`https://registry.npmjs.org/${PKG.replace("/", "%2f")}`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`npm respondió ${r.status}`);
  const doc = await r.json();
  const latest = doc["dist-tags"]?.latest;
  const out = { latest, date: doc.time?.[latest] ?? null, notes: [] };
  if (latest && current && newer(latest, current)) {
    try {
      const c = await fetch(`https://unpkg.com/${PKG}@${latest}/CHANGELOG.md`, { signal: AbortSignal.timeout(20000) });
      if (c.ok) out.notes = notesAfter(await c.text(), current);
    } catch {
      // sin notas: no impide nada
    }
  }
  say(out);
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, windowsHide: true });
    let out = "";
    child.stdout?.on("data", (d) => (out = (out + d).slice(-6000)));
    child.stderr?.on("data", (d) => (out = (out + d).slice(-6000)));
    const timer = opts.timeout ? setTimeout(() => child.kill(), opts.timeout) : null;
    child.on("error", (e) => resolve({ code: -1, out: String(e) }));
    child.on("exit", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

/** El npm que viene con este Node (en macOS, el que Pilas lleva adentro); si no está ahí, el del PATH. */
function npm(args, opts) {
  const own = join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(own)) {
    // Los scripts de instalación de los paquetes llaman a `node`: que sea este, aunque el sistema no tenga.
    const env = { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}` };
    return run(process.execPath, [own, ...args], { ...opts, env });
  }
  return run("npm", args, { ...opts, shell: process.platform === "win32" });
}

async function install(root, version) {
  const dir = join(root, version);
  if (versionIn(dir) === version) return dir;
  const tmp = join(root, `${version}.tmp`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  writeFileSync(join(tmp, "package.json"), JSON.stringify({ private: true, type: "module", dependencies: { [PKG]: version } }, null, 2));
  const r = await npm(["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: tmp, timeout: 600000 });
  if (r.code !== 0 || versionIn(tmp) !== version) {
    rmSync(tmp, { recursive: true, force: true });
    throw new Error(`npm install falló: ${r.out.trim().split("\n").slice(-3).join(" ")}`);
  }
  rmSync(dir, { recursive: true, force: true });
  renameSync(tmp, dir);
  return dir;
}

/** Una conversación corta con Pi de `piDir` y las extensiones de Pilas; devuelve el resumen de smoke-rpc. */
async function smokeWith(piDir, model, prompt, { cwd, agentDir, approve } = {}) {
  const json = join(mkdtempSync(join(tmpdir(), "pilas-pi-")), "r.json");
  const env = { ...process.env, SMOKE_PI_DIR: piDir, SMOKE_JSON: json, PILAS_DESKTOP: "0" };
  if (agentDir) env.SMOKE_AGENT_DIR = agentDir;
  if (approve) env.SMOKE_APPROVE = approve;
  const r = await run(process.execPath, [smoke, model, prompt], { cwd: cwd ?? engine, env, timeout: 240000 });
  try {
    return JSON.parse(readFileSync(json, "utf8"));
  } catch {
    return { ok: false, error: `la prueba no terminó (código ${r.code}): ${r.out.trim().split("\n").slice(-2).join(" ")}` };
  } finally {
    rmSync(dirname(json), { recursive: true, force: true });
  }
}

const problems = (rep) => {
  const p = [];
  if (!rep.ok) p.push(rep.error ?? "falló");
  if (rep.aborted) p.push("se interrumpió");
  for (const n of rep.notifies ?? []) if (n.type === "error") p.push(n.message);
  const err = /(error|failed to load|cannot find|is not a function|TypeError)[^\n]*/i.exec(rep.stderr ?? "");
  if (err) p.push(err[0].slice(0, 300));
  return p;
};

async function tryVersion(root, version, currentDir, model, agentDir) {
  const checks = [];
  const step = (step, state, detail) => say({ step, state, detail });
  const record = (key, name, ok, detail) => {
    checks.push({ key, name, ok, detail });
    step(key, ok ? "ok" : "fail", detail);
  };
  const result = { done: true, ok: false, version, model, at: new Date().toISOString(), checks, prompt: null };
  const dir = join(root, version);
  try {
    step("install", "run", `Instalando Pi ${version} aparte…`);
    await install(root, version);
    record("install", "Instalar aparte", true, `en ${dir}`);

    step("start", "run", "Arrancando…");
    const v = await run(process.execPath, [cliIn(dir), "--version"], { env: { ...process.env, PI_SKIP_VERSION_CHECK: "1" }, timeout: 60000 });
    record("start", "Arranca", v.code === 0 && v.out.includes(version), v.code === 0 ? `pi ${v.out.trim()}` : v.out.trim().slice(-300));

    step("chat", "run", "Conversación corta con las extensiones de Pilas…");
    const before = await smokeWith(currentDir, model, "di ok", { agentDir });
    const after = await smokeWith(dir, model, "di ok", { agentDir });
    const pChat = problems(after);
    // Las extensiones de Pilas publican sus widgets y comandos al arrancar: si faltan, no cargaron.
    const lost = [...(before.widgets ?? []).filter((w) => !(after.widgets ?? []).includes(w)), ...(before.commands ?? []).filter((c) => !(after.commands ?? []).includes(c))];
    if (lost.length) pChat.push(`faltan: ${lost.join(", ")}`);
    if (!after.reply?.trim()) pChat.push("no respondió");
    record("chat", "Conversación y extensiones", pChat.length === 0, pChat.length ? pChat.join(" · ") : `respondió «${after.reply.trim().slice(0, 60)}» · ${after.widgets?.length ?? 0} extensiones · ${after.commands?.length ?? 0} comandos`);
    // Tamaño del prompt: lo que entró, en caché o no (la segunda llamada suele leerlo de la caché).
    const size = (t) => (t ? (t.input ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0) : null);
    result.prompt = { before: size(before.tokens), after: size(after.tokens) };

    step("tools", "run", "Editar un archivo con permiso…");
    const work = mkdtempSync(join(tmpdir(), "pilas-pi-edit-"));
    writeFileSync(join(work, "a.txt"), "hola\n");
    const tools = await smokeWith(dir, model, "Usa la herramienta edit para cambiar 'hola' por 'adiós' en a.txt. Después responde solo: listo.", { cwd: work, agentDir, approve: "once" });
    const text = existsSync(join(work, "a.txt")) ? readFileSync(join(work, "a.txt"), "utf8") : "";
    rmSync(work, { recursive: true, force: true });
    const pTools = problems(tools);
    if (!text.includes("adiós")) pTools.push("el archivo no cambió");
    if (!(tools.counts?.tool_execution_end > 0)) pTools.push("no usó herramientas");
    record("tools", "Herramientas y permisos", pTools.length === 0, pTools.length ? pTools.join(" · ") : `editó el archivo (${tools.counts.tool_execution_end} herramientas${tools.dialogs ? `, ${tools.dialogs} permiso${tools.dialogs > 1 ? "s" : ""}` : ""})`);

    result.ok = checks.every((c) => c.ok);
  } catch (e) {
    record("error", "Error", false, String(e.message ?? e));
  }
  if (existsSync(dir)) writeFileSync(join(dir, "prueba.json"), JSON.stringify(result, null, 1));
  say(result);
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === "check") await check(args[0]);
  else if (cmd === "try") await tryVersion(args[0], args[1], args[2], args[3] || "zai/glm-5-turbo", args[4]);
  else throw new Error("uso: pi-update.mjs check <versión> | try <carpeta> <versión> <Pi en uso> <modelo> [agente]");
} catch (e) {
  say({ error: String(e.message ?? e) });
  process.exitCode = 1;
}
