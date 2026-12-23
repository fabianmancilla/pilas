// Lanza una instancia de Pilas AISLADA para probar la UI por CDP (scripts/ui/cdp.mjs).
//   node scripts/ui/lanzar-prueba.mjs [--dir <carpeta>] [--copiar [<pilas.db de origen>]] [--puerto 9223] [--escritorio] [--exe <pilas.exe>] [--bandeja] [--sin-vite]
//   node scripts/ui/lanzar-prueba.mjs [--dir <carpeta>] --salir      (sale de esa instancia, como Bandeja › Salir)
// - Todo vive en <carpeta>: base, proyectos, sesiones, perfil de WebView2 y la carpeta del agente
//   (memoria, skills, ajustes, permisos). No toca ~/.pilas ni la ventana real (pueden convivir: la
//   instancia de prueba tiene su propio «una sola instancia»).
// - La carpeta del agente se arma la primera vez (o con --copiar): copias de la memoria (VACUUM INTO),
//   los skills y los ajustes; auth.json y models.json van como enlaces duros (las llaves no se copian).
// - --copiar: empieza de nuevo con una copia de tu pilas.db real (o la que indiques) y de tu agente.
// - --primera-vez: agente vacío (sin cuentas ni ajustes), como quien acaba de instalar Pilas. Usa una
//   carpeta nueva (--dir) y nada se enlaza a tus credenciales.
// - Retrospectiva automática y escritorio apagados; --escritorio lo enciende (lanza cua-driver).
// - Vite (:1420, build de desarrollo): si no corre, lo arranca aparte y lo deja corriendo, para que la
//   instancia de prueba no sea su dueña (la Pilas que arranca Vite lo cierra al salir, devserver.rs, y
//   dejaría sin interfaz a tu Pilas si la abriste mientras tanto). --sin-vite: que lo arranque la
//   instancia, como hace tu Pilas al abrir. Luego: node scripts/ui/cdp.mjs 9223 eval "document.title"
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const next = argv[i + 1];
  return next && !next.startsWith("--") ? next : true;
};

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dir = resolve(opt("--dir") ?? join(process.env.LOCALAPPDATA ?? homedir(), "Temp", "pilas-ui-prueba"));
const port = String(opt("--puerto") ?? 9223);
const copy = opt("--copiar");
// --exe: otro ejecutable (p. ej. `cargo build --target-dir target/prueba` cuando tu Pilas abierta
// tiene tomado target/debug/pilas.exe y cargo no puede reemplazarlo).
const exe = resolve(opt("--exe") ?? join(root, "src-tauri", "target", "debug", "pilas.exe"));
if (!existsSync(exe)) {
  console.error(`No existe ${exe}: corre «cargo build» en src-tauri.`);
  process.exit(1);
}
const realAgent = join(homedir(), ".pilas", "agent");
const agent = join(dir, "agent");
const db = join(dir, "pilas.db");

async function vacuumInto(src, dst) {
  const { DatabaseSync } = await import("node:sqlite");
  for (const f of [dst, `${dst}-wal`, `${dst}-shm`]) rmSync(f, { force: true });
  const source = new DatabaseSync(src, { readOnly: true });
  source.exec(`VACUUM INTO '${dst.replaceAll("'", "''")}'`);
  source.close();
}

/** Carpeta del agente de prueba: copias de lo que se puede cambiar, enlaces a las credenciales. */
async function buildAgent() {
  const bin = join(agent, "bin");
  try {
    if (lstatSync(bin).isSymbolicLink()) rmdirSync(bin); // la unión, no lo que apunta
  } catch {
    /* no existía */
  }
  rmSync(agent, { recursive: true, force: true });
  mkdirSync(join(agent, "memory"), { recursive: true });
  // --primera-vez: como alguien que acaba de instalar Pilas (sin cuentas, ajustes, skills ni memoria).
  // Sin enlaces a tus credenciales: conectar o quitar un proveedor aquí nunca toca las reales.
  if (opt("--primera-vez")) {
    console.log(`agente de prueba VACÍO (primera vez) en ${agent}`);
    return;
  }
  for (const f of ["auth.json", "models.json"]) if (existsSync(join(realAgent, f))) linkSync(join(realAgent, f), join(agent, f));
  for (const f of ["settings.json", "subagents.json", "permissions.json", "models-store.json"]) {
    if (existsSync(join(realAgent, f))) copyFileSync(join(realAgent, f), join(agent, f));
  }
  if (existsSync(join(realAgent, "bin"))) symlinkSync(join(realAgent, "bin"), bin, "junction");
  // `filter`: sin él, `cpSync` cierra Node en Windows si la ruta lleva acentos (engine/lib/skills-store.ts › copyDir).
  if (existsSync(join(realAgent, "skills"))) cpSync(join(realAgent, "skills"), join(agent, "skills"), { recursive: true, filter: () => true });
  if (existsSync(join(realAgent, "memory", "core.md"))) copyFileSync(join(realAgent, "memory", "core.md"), join(agent, "memory", "core.md"));
  if (existsSync(join(realAgent, "memory", "memory.db"))) await vacuumInto(join(realAgent, "memory", "memory.db"), join(agent, "memory", "memory.db"));
  console.log(`agente de prueba en ${agent}`);
}

const env = {
  ...process.env,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  WEBVIEW2_USER_DATA_FOLDER: join(dir, "webview"),
  PILAS_DB: db,
  PILAS_PROJECTS_DIR: join(dir, "Pilas"),
  PILAS_SESSIONS_DIR: join(dir, "sessions"),
  PILAS_AGENT_DIR: agent,
  // Versiones de Pi propias (Ajustes › Pi): probar y cambiar aquí no toca la Pilas real.
  PILAS_PI_DIR: join(dir, "pi"),
  // Registro de modelos locales propio (dar de alta o quitar aquí no toca el de la Pilas real); el
  // motor (llama.cpp) es el mismo, por una unión.
  PILAS_MOTORES_DIR: join(dir, "motores"),
  PILAS_RETRO_CATCHUP: "0",
  PILAS_RETRO_MIN_TURNS: "99",
  ...(opt("--escritorio") ? {} : { PILAS_DESKTOP: "0" }),
};

if (opt("--salir")) {
  // Otra Pilas con la misma base le pasa «--salir» a la que corre y termina (tray.rs).
  const r = spawnSync(exe, ["--salir"], { env, windowsHide: true, timeout: 15_000 });
  if (r.status !== 0) {
    console.log(`no pude pedir salir (código ${r.status})`);
    process.exit(r.status ?? 1);
  }
  // Con tareas en curso o en cola, Salir pregunta primero en la ventana: decirlo en vez de dar por
  // hecho que cerró (si no, el siguiente lanzamiento se rinde ante la vieja y pruebas otro binario).
  const alive = () => {
    const ps = spawnSync("powershell", ["-NoProfile", "-Command", `(Get-Process pilas -ErrorAction SilentlyContinue | ? { $_.Path -eq '${exe.replaceAll("'", "''")}' }).Id`], { encoding: "utf8", windowsHide: true });
    return (ps.stdout || "").split(/\s+/).filter(Boolean);
  };
  let left = alive();
  for (let i = 0; i < 16 && left.length; i++) {
    spawnSync("powershell", ["-NoProfile", "-Command", "Start-Sleep -Milliseconds 500"], { windowsHide: true });
    left = alive();
  }
  if (!left.length) {
    console.log("la instancia de prueba salió");
    process.exit(0);
  }
  // --forzar solo con un ejecutable de prueba: target/debug/pilas.exe es también el de tu Pilas.
  if (argv.includes("--forzar") && /[\\/]target[\\/]prueba[\\/]/i.test(exe)) {
    for (const pid of left) spawnSync("taskkill", ["/F", "/T", "/PID", pid], { windowsHide: true });
    console.log(`cerré a la fuerza la instancia de prueba (pid ${left.join(", ")})`);
    process.exit(0);
  }
  console.log(`sigue abierta (pid ${left.join(", ")}): tiene tareas en curso o en cola y pregunta en su ventana antes de salir. Contesta ahí, o --salir --forzar con un --exe de target/prueba.`);
  process.exit(2);
}

for (const sub of ["Pilas", "sessions", "webview"]) mkdirSync(join(dir, sub), { recursive: true });
if (copy) {
  const src = copy === true ? join(homedir(), ".pilas", "pilas.db") : resolve(copy);
  if (resolve(src) === resolve(db)) {
    console.error("El origen y el destino son la misma base.");
    process.exit(1);
  }
  await vacuumInto(src, db);
  console.log(`copia de ${src}`);
}
// --primera-vez siempre rehace el agente: una carpeta armada antes tendría enlaces a tus credenciales.
if (copy || opt("--primera-vez") || !existsSync(agent)) await buildAgent();
buildMotores();

/** `<dir>/motores`: copia del registro (si no hay uno) y uniones a los motores instalados.
 * `--sin-motor`: sin uniones (para probar «Falta el motor» y su descarga). */
function buildMotores() {
  const real = join(homedir(), ".pilas", "motores");
  const mine = join(dir, "motores");
  if (opt("--primera-vez")) {
    // Sin modelos locales dados de alta (los motores sí, por si das de alta uno desde Equipo).
    rmSync(join(mine, "modelos.json"), { force: true });
    mkdirSync(mine, { recursive: true });
    for (const e of existsSync(real) ? readdirSync(real, { withFileTypes: true }) : []) {
      if (e.isDirectory() && !existsSync(join(mine, e.name))) symlinkSync(join(real, e.name), join(mine, e.name), "junction");
    }
    return;
  }
  mkdirSync(mine, { recursive: true });
  for (const f of ["modelos.json", "publicadores.json"]) {
    if ((copy || !existsSync(join(mine, f))) && existsSync(join(real, f))) copyFileSync(join(real, f), join(mine, f));
  }
  if (!existsSync(real) || argv.includes("--sin-motor")) return;
  for (const e of readdirSync(real, { withFileTypes: true })) {
    if (e.isDirectory() && !existsSync(join(mine, e.name))) symlinkSync(join(real, e.name), join(mine, e.name), "junction");
  }
}

// Start-Process deja la ventana independiente de esta terminal (como hija directa, WebView2 falla en algunas).
const quote = (s) => `'${s.replaceAll("'", "''")}'`;
/** ¿Atiende Vite? (`localhost`: ::1 o 127.0.0.1; Node prueba las dos). */
const viteUp = () =>
  new Promise((ok) => {
    const s = connect({ host: "localhost", port: 1420 });
    s.setTimeout(500);
    s.once("connect", () => (s.destroy(), ok(true)));
    s.once("error", () => ok(false));
    s.once("timeout", () => (s.destroy(), ok(false)));
  });
if (!argv.includes("--sin-vite") && !(await viteUp())) {
  const log = join(dir, "vite.log");
  const vite = join(root, "node_modules", "vite", "bin", "vite.js");
  const start = `Start-Process -FilePath ${quote(process.execPath)} -ArgumentList ${quote(`"${vite}"`)} -WorkingDirectory ${quote(root)} -WindowStyle Hidden -RedirectStandardOutput ${quote(log)} -RedirectStandardError ${quote(`${log}.err`)}`;
  // stdio «ignore»: con -Redirect*, Start-Process hereda sus handles a Vite; si fueran tuberías de
  // spawnSync, este esperaría hasta que Vite terminara.
  spawnSync("powershell.exe", ["-NoProfile", "-Command", start], { stdio: "ignore" });
  const t0 = Date.now();
  while (!(await viteUp())) {
    if (Date.now() - t0 > 30_000) {
      console.error(`Vite no respondió en 30 s (${log})`);
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log(`arranqué Vite aparte (${Date.now() - t0} ms; sigue corriendo)`);
}

// --bandeja: como al arrancar con Windows (oculta, solo en la bandeja; system.rs).
const extra = argv.includes("--bandeja") ? " -ArgumentList '--bandeja'" : "";
const ps = `(Start-Process -FilePath ${quote(exe)}${extra} -WorkingDirectory ${quote(root)} -PassThru).Id`;
const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], { env, encoding: "utf8" });
if (r.status !== 0) {
  console.error(r.stderr || r.stdout);
  process.exit(1);
}
console.log(`pid ${r.stdout.trim()} · datos en ${dir} · CDP en ${port}`);
