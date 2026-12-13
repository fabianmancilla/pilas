// Probar un agente (Equipo › Agentes › Probar) con UN modelo, en una copia: tus archivos no cambian.
// Lo lanza src-tauri/src/agents.rs (uno por modelo, en paralelo). Entrada JSON por stdin:
//   { def: { name, instructions, tools: ["read", …], thinking: "medium", caps: "mirar"|"editar"|"todo", maxTurns },
//     model: "zai/glm-5.4", task: "…", folder: "C:/…" | null (null = carpeta vacía), agentDir, out }
// Salida: una línea JSON por evento ({phase:"copy"|"start"|"tool"|"toolEnd"|"denied"|"turn"}) y al final
// {done:true, ok, text, tools, denied, changes, tokens, ms, turns, error, sessionFile}.
//
// Corre el agente como lo corre pi-subagents en modo «replace»: sus instrucciones son TODO el prompt de
// sistema (`--system-prompt`, sin AGENTS.md: `-nc`), solo sus herramientas (`--tools`) y su pensamiento.
// Sin las extensiones `-e` de Pilas (los subagentes tampoco las reciben); el guardián sí carga (settings).
// Lo que pida permiso se NIEGA y se reporta (en la prueba nadie contesta); «Solo mirar» corre en modo mirar.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { killTree, spawnTree } from "../lib/process-tree.ts";

const engine = join(dirname(fileURLToPath(import.meta.url)), "..");
const say = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
const { def, model, task, folder, agentDir, out } = input;
const cli = input.cli || join(engine, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const started = Date.now();
mkdirSync(out, { recursive: true });

/** git que de verdad arranca (en algunos PATH el primero es un envoltorio que falla con EPERM). */
const GIT = [process.env.PILAS_GIT, "git", "C:/Program Files/Git/cmd/git.exe"].filter(Boolean).find((g) => {
  try {
    execFileSync(g, ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
});
/** Varias pruebas a la vez preparan su copia del mismo repo: si otra tiene el candado de git, reintenta. */
const git = (cwd, ...args) => {
  if (!GIT) throw new Error("no encontré git");
  for (let i = 0; ; i++) {
    try {
      return execFileSync(GIT, ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch (e) {
      if (i < 20 && /\.lock|another git process/i.test(String(e.stderr ?? e.message))) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150 + Math.random() * 250);
        continue;
      }
      throw e;
    }
  }
};
const HEAVY = new Set(["node_modules", ".git", "target", ".venv", "venv", "dist", "build", ".next", "__pycache__"]);

/** Tamaño y archivos de una carpeta (sin lo pesado), cortando al pasarse. */
function measure(dir, limit) {
  let bytes = 0;
  let files = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (HEAVY.has(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        bytes += statSync(p).size;
        files++;
      }
      if (bytes > limit.bytes || files > limit.files) throw new Error("grande");
    }
  };
  walk(dir);
  return { bytes, files };
}

/** Las copias de pruebas que quedaron (Pilas cerró a la fuerza la prueba): fuera las de más de 1 h. */
function sweepOld() {
  try {
    for (const e of readdirSync(tmpdir(), { withFileTypes: true })) {
      if (!e.isDirectory() || !e.name.startsWith("pilas-prueba-")) continue;
      const p = join(tmpdir(), e.name);
      if (Date.now() - statSync(p).mtimeMs > 3600_000) rmSync(p, { recursive: true, force: true });
    }
  } catch {
    /* lo que no se pudo, en la siguiente */
  }
}

/** Ruta real (junctions, subst, nombres cortos 8.3): git devuelve la real y se comparan. */
const real = (p) => {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
};

/** Archivos de la copia y su huella (tamaño + fecha): antes y después, para saber qué cambió el agente. */
function snapshot(c) {
  const map = new Map();
  let list;
  if (c.git) {
    list = git(c.root, "-c", "core.quotepath=false", "ls-files", "-co", "--exclude-standard", "-z").split("\0").filter(Boolean);
  } else {
    list = [];
    const walk = (d, rel) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (HEAVY.has(e.name)) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(join(d, e.name), r);
        else if (e.isFile()) list.push(r);
      }
    };
    walk(c.root, "");
  }
  for (const f of list) {
    if (f.startsWith(".pi/")) continue;
    try {
      const s = statSync(join(c.root, f));
      map.set(f, `${s.size}:${s.mtimeMs}`);
    } catch {
      /* borrado en el camino */
    }
  }
  return map;
}

function diffSnapshots(before, after) {
  const out = [];
  for (const [f, h] of after) {
    if (!before.has(f)) out.push({ status: "A", path: f });
    else if (before.get(f) !== h) out.push({ status: "M", path: f });
  }
  for (const f of before.keys()) if (!after.has(f)) out.push({ status: "D", path: f });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** La copia donde trabaja. Con git: un clon aparte (`--shared`: comparte los objetos, no las ramas,
 *  el stash, la configuración ni los hooks; sin `origin`) con tus cambios sin guardar y tus archivos
 *  nuevos; nada queda registrado en tu repositorio. Sin git: copia sin lo pesado. */
function prepare() {
  sweepOld();
  const tmp = mkdtempSync(join(tmpdir(), "pilas-prueba-"));
  const cleanup = () => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  if (!folder) return { cwd: tmp, root: tmp, cleanup, how: "carpeta vacía" };
  let root = null;
  try {
    root = git(folder, "rev-parse", "--show-toplevel");
  } catch {
    /* no es git */
  }
  try {
    if (root) {
      const realRoot = real(root);
      const rel = relative(realRoot, real(folder));
      if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`no entiendo dónde queda ${folder} dentro de ${root}`);
      let head;
      try {
        head = git(root, "rev-parse", "--verify", "HEAD");
      } catch {
        throw new Error("el repositorio no tiene commits todavía");
      }
      const base = git(root, "stash", "create"); // tus cambios sin guardar, sin tocarlos (vacío si no hay)
      git(tmp, "-c", "core.longpaths=true", "clone", "-q", "--shared", "--no-checkout", realRoot, ".");
      git(tmp, "remote", "remove", "origin"); // un `git push` de la prueba no llega a tu repositorio
      git(tmp, "-c", "core.longpaths=true", "checkout", "-q", "--detach", head);
      // Tus cambios sin guardar quedan SIN guardar en la copia (como los ve el agente en tu carpeta).
      if (base) git(tmp, "stash", "apply", "-q", base);
      // Y tus archivos nuevos (sin seguimiento, no ignorados).
      const untracked = git(root, "-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
      for (const f of untracked) {
        const to = join(tmp, f);
        mkdirSync(dirname(to), { recursive: true });
        cpSync(join(realRoot, f), to);
      }
      const cwd = rel ? join(tmp, rel) : tmp;
      mkdirSync(cwd, { recursive: true }); // una subcarpeta ignorada o vacía no viene en el clon
      return { cwd, root: tmp, git: true, how: base || untracked.length ? "copia con tus cambios sin guardar" : "copia de lo último guardado en git", cleanup };
    }
    measure(folder, { bytes: 300e6, files: 20000 });
    cpSync(folder, tmp, { recursive: true, filter: (src) => !HEAVY.has(src.split(/[\\/]/).pop()) });
    return { cwd: tmp, root: tmp, how: "copia de la carpeta", cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

const textOf = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text).join("") : "";

const result = { done: true, ok: false, model, text: "", tools: [], denied: [], changes: [], tokens: null, ms: 0, turns: 0, error: null, sessionFile: null, where: "" };
let copy = null;
let child = null;
try {
  say({ phase: "copy" });
  try {
    copy = prepare();
  } catch (e) {
    throw new Error(String(e.message) === "grande" ? "la carpeta es muy grande para copiarla (más de 300 MB o 20 000 archivos): prueba en una carpeta vacía" : `no pude preparar la copia: ${e.message}`);
  }
  result.where = copy.how;
  let before = new Map();
  try {
    before = snapshot(copy);
  } catch {
    /* sin lista de cambios */
  }
  copy.before = before;
  const promptFile = join(out, "instrucciones.md");
  writeFileSync(promptFile, def.instructions || "Haz la tarea que te pasen.");
  const args = [cli, "--mode", "rpc", "--agent-dir", agentDir, "--session-dir", out, "--system-prompt", promptFile, "-nc"];
  if (def.tools?.length) args.push("--tools", def.tools.join(","));
  if (def.thinking) args.push("--thinking", def.thinking);
  // spawnTree: en macOS/Linux, Pi en grupo propio para matarlo con lo que lancen sus herramientas.
  child = spawnTree(process.execPath, args, {
    cwd: copy.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, PI_SKIP_VERSION_CHECK: "1", PILAS_DESKTOP: "0", PILAS_PERMISSIONS: def.caps === "mirar" ? "mirar" : "seguro" },
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-3000)));
  const pending = new Map();
  let n = 0;
  const req = (cmd, ms = 30000) =>
    new Promise((resolve, reject) => {
      const id = `t${++n}`;
      pending.set(id, resolve);
      child.stdin.write(JSON.stringify({ ...cmd, id }) + "\n");
      setTimeout(() => reject(new Error(`Pi no respondió (${cmd.type})`)), ms);
    });
  let settle;
  const settled = new Promise((r) => (settle = r));
  const open = new Map();
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === "response" && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      } else if (msg.type === "message_update" && msg.assistantMessageEvent?.type === "text_delta") {
        result.text += msg.assistantMessageEvent.delta;
      } else if (msg.type === "message_start" && msg.message?.role === "assistant") {
        result.text = ""; // el informe es el ÚLTIMO texto del agente
      } else if (msg.type === "turn_start") {
        result.turns++;
        say({ phase: "turn", n: result.turns });
        if (def.maxTurns > 0 && result.turns > def.maxTurns) {
          result.error = `llegó al límite de ${def.maxTurns} pasos`;
          child.stdin.write(JSON.stringify({ type: "abort", id: "limite" }) + "\n");
        }
      } else if (msg.type === "tool_execution_start") {
        const t = { id: msg.toolCallId, name: msg.toolName, args: msg.args ?? {}, status: "running", output: "" };
        open.set(t.id, t);
        result.tools.push(t);
        say({ phase: "tool", tool: t });
      } else if (msg.type === "tool_execution_end") {
        const t = open.get(msg.toolCallId);
        if (t) {
          t.status = msg.isError ? "error" : "done";
          t.output = textOf(msg.result?.content).slice(0, 1500);
          t.blocked = msg.isError && /no autorizó|solo puede mirar|no tiene permiso/i.test(t.output);
          say({ phase: "toolEnd", tool: t });
        }
      } else if (msg.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(msg.method)) {
        // En la prueba nadie contesta: se niega y se anota (los diálogos internos `pilas:` no son permisos).
        const what = String(msg.message ?? msg.title ?? "").replace(/\s+/g, " ").slice(0, 300);
        if (!/^pilas:/.test(String(msg.title ?? ""))) {
          result.denied.push(what);
          say({ phase: "denied", what });
        }
        const reply = msg.method === "confirm" ? { confirmed: false } : msg.method === "select" ? { value: msg.options?.at(-1) } : { cancelled: true };
        child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: msg.id, ...reply }) + "\n");
      } else if (msg.type === "agent_settled") settle(msg);
    }
  });
  child.on("exit", (code) => settle({ exited: code }));
  child.on("error", (e) => settle({ exited: -1, spawnError: e.message }));
  await Promise.race([req({ type: "get_state" }, 60000), settled.then((e) => Promise.reject(new Error(`no pude arrancar Pi: ${e.spawnError ?? `código ${e.exited}`}`)))]);
  const [provider, ...rest] = String(model).split("/");
  const set = await req({ type: "set_model", provider, modelId: rest.join("/") });
  if (!set.success) throw new Error(`no pude usar ${model}: ${set.error ?? "modelo no disponible"}`);
  say({ phase: "start" });
  const sent = await req({ type: "prompt", message: task });
  if (!sent.success) throw new Error(`Pi no aceptó la tarea: ${sent.error ?? "sin detalle"}`);
  const end = await Promise.race([settled, new Promise((r) => setTimeout(() => r({ timeout: true }), 15 * 60_000))]);
  if (end.timeout) result.error = "pasaron 15 minutos sin terminar";
  if (end.exited !== undefined) throw new Error(`Pi se cerró (código ${end.exited}): ${stderr.trim().split("\n").slice(-2).join(" ")}`);
  try {
    const stats = await req({ type: "get_session_stats" });
    result.tokens = stats.data?.tokens ?? null;
    result.sessionFile = stats.data?.sessionFile ?? null;
  } catch {
    /* sin estadísticas */
  }
  if (!result.sessionFile) {
    try {
      const st = await req({ type: "get_state" });
      result.sessionFile = st.data?.sessionFile ?? null;
    } catch {
      /* */
    }
  }
  result.ok = !result.error && !end.aborted;
} catch (e) {
  result.error = String(e.message ?? e);
} finally {
  // Lo que cambió en la copia (antes de borrarla): solo lo que hizo el agente.
  if (copy?.before) {
    try {
      result.changes = diffSnapshots(copy.before, snapshot(copy));
    } catch {
      /* */
    }
  }
  if (child && child.exitCode === null) {
    if (process.platform === "win32") {
      try {
        execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch {
        /* ya salió */
      }
    } else killTree(child);
  }
  await new Promise((r) => setTimeout(r, 300));
  try {
    copy?.cleanup();
  } catch {
    /* se borra con el temporal del sistema */
  }
  result.ms = Date.now() - started;
  result.text = result.text.trim();
  for (const t of result.tools) if (t.status === "running") t.status = "error";
  writeFileSync(join(out, "resultado.json"), JSON.stringify(result, null, 1));
  say(result);
  process.exit(0);
}
