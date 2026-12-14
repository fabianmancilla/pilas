#!/usr/bin/env node
/**
 * Lanzador de los helpers de Office:  node run.mjs <helper> [args…]   (helper = scripts/<helper>.py)
 *                                     node run.mjs --list
 *
 * La primera vez prepara un Python propio en ~/.pilas/tools/office-py-<huella>/ (o en $PILAS_HOME/tools;
 * no toca el sistema). Windows: Scripts/python.exe; macOS/Linux: bin/python3.
 * - `uv venv` con Python 3.12 + `uv pip install --require-hashes --only-binary :all:` de requirements.txt
 *   (versiones exactas con SHA-256; solo ruedas ya compiladas: instalar no ejecuta código de nadie);
 * - la huella es el SHA-256 de requirements.txt: cambiar una versión arma un entorno nuevo y borra el viejo;
 * - candado por carpeta (mkdir atómico) para que dos tareas a la vez no lo armen dos veces.
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = join(HERE, "scripts");
const REQS = join(HERE, "requirements.txt");
const WIN = process.platform === "win32";
// Igual que engine/lib/pilas-home.ts: PILAS_HOME es una Pilas aparte (pruebas); sin ella, ~/.pilas.
const TOOLS = join(process.env.PILAS_HOME?.trim() ? resolve(process.env.PILAS_HOME.trim()) : join(homedir(), ".pilas"), "tools");
const say = (m) => process.stderr.write(`${m}\n`);

function helpers() {
  return readdirSync(SCRIPTS)
    .filter((f) => f.endsWith(".py") && !f.startsWith("_") && !["office_bridge.py", "office_mac.py", "docx_common.py"].includes(f))
    .map((f) => f.slice(0, -3))
    .sort();
}

function findUv() {
  const cands = [process.env.PILAS_UV];
  if (WIN) {
    const where = spawnSync("where", ["uv"], { encoding: "utf8", windowsHide: true });
    if (where.status === 0) cands.push(...where.stdout.split(/\r?\n/));
    const la = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    cands.push(join(la, "Microsoft", "WinGet", "Links", "uv.exe"), join(homedir(), ".local", "bin", "uv.exe"), join(homedir(), ".cargo", "bin", "uv.exe"));
    const pk = join(la, "Microsoft", "WinGet", "Packages");
    if (existsSync(pk)) for (const d of readdirSync(pk)) if (d.startsWith("astral-sh.uv_")) cands.push(join(pk, d, "uv.exe"));
  } else {
    // La app abierta desde Finder no hereda el PATH de la terminal: también las rutas típicas.
    for (const d of (process.env.PATH ?? "").split(":")) if (d) cands.push(join(d, "uv"));
    cands.push(join(homedir(), ".local", "bin", "uv"), join(homedir(), ".cargo", "bin", "uv"), "/opt/homebrew/bin/uv", "/usr/local/bin/uv");
  }
  return cands.map((c) => c?.trim()).find((c) => c && existsSync(c));
}

/** El python del entorno: Scripts/python.exe en Windows, bin/python3 en macOS/Linux. */
const venvPython = (dir) => (WIN ? join(dir, "Scripts", "python.exe") : join(dir, "bin", "python3"));

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, env: { ...process.env, UV_NO_CONFIG: "1" } });
  if (r.status !== 0) throw new Error(`${args.slice(0, 2).join(" ")} falló: ${(r.stderr || r.stdout || String(r.error)).trim().slice(-800)}`);
  return r.stdout;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureEnv() {
  const tag = createHash("sha256").update(readFileSync(REQS)).digest("hex").slice(0, 12);
  const dir = join(TOOLS, `office-py-${tag}`);
  const py = venvPython(dir);
  if (existsSync(join(dir, "listo"))) return py;
  mkdirSync(TOOLS, { recursive: true });
  const lock = `${dir}.candado`;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (existsSync(join(dir, "listo"))) return py;
      // Un candado de más de 10 min es de un proceso que murió.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 600_000) rmSync(lock, { recursive: true, force: true });
      } catch {}
      await sleep(1000);
    }
  }
  try {
    if (existsSync(join(dir, "listo"))) return py;
    const uv = findUv();
    if (!uv) throw new Error("no encontré uv (https://docs.astral.sh/uv/) para preparar el Python de Office");
    say("Preparando las herramientas de Office (solo la primera vez, ~1 min)…");
    const tmp = `${dir}.armando-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    run(uv, ["venv", "--quiet", "--relocatable", "--no-project", "--python", "3.12", tmp]);
    const tpy = venvPython(tmp);
    run(uv, ["pip", "install", "--quiet", "--python", tpy, "--require-hashes", "--only-binary", ":all:", "--no-deps", "-r", REQS]);
    run(tpy, ["-c", "import pptx, openpyxl, docx, pypdfium2, PIL, lxml"]);
    writeFileSync(join(tmp, "listo"), `${new Date().toISOString()}\n`);
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
    // Los entornos de versiones anteriores sobran.
    for (const d of readdirSync(TOOLS)) {
      if (/^office-py-[0-9a-f]{12}$/.test(d) && d !== `office-py-${tag}`) rmSync(join(TOOLS, d), { recursive: true, force: true });
    }
    say("Herramientas de Office listas.");
    return py;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

const [name, ...args] = process.argv.slice(2);
if (!name || name === "--list" || name === "-h" || name === "--help") {
  for (const h of helpers()) {
    const doc = readFileSync(join(SCRIPTS, `${h}.py`), "utf8").match(/"""([^\n]*)/)?.[1]?.trim() ?? "";
    console.log(`${h.padEnd(20)} ${doc}`);
  }
  process.exit(name ? 0 : 2);
}
if (!/^[a-z0-9_]+$/.test(name) || !helpers().includes(name)) {
  say(`no existe el helper «${name}». Disponibles: ${helpers().join(", ")}`);
  process.exit(2);
}
let py;
try {
  py = await ensureEnv();
} catch (e) {
  say(String(e?.message ?? e));
  process.exit(1);
}
const child = spawn(py, [join(SCRIPTS, `${name}.py`), ...args], {
  stdio: "inherit",
  windowsHide: true,
  env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" },
});
child.on("exit", (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
child.on("error", (e) => {
  say(String(e.message));
  process.exit(1);
});
