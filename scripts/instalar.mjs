// Actualiza la Pilas instalada en esta Mac (/Applications/Pilas.app) con una compilación nueva.
//
//   npm run instalar                     construye si hace falta, espera a que cierres Pilas, la cambia y la abre
//   npm run instalar -- --construir      construye aunque nada haya cambiado
//   npm run instalar -- --sin-construir  nunca construye: usa el último bundle de src-tauri/target/release/bundle/macos
//   npm run instalar -- --ensayo         dice qué haría y no toca nada
//
// Se corre desde la terminal, fuera de Pilas: la app instalada no se toca desde una conversación (su guardián lo
// impide a propósito). Los datos (`~/.pilas` y los de la ventana) no se tocan. Cada paso queda en
// /tmp/pilas-instalar.log y la salida completa de la compilación en /tmp/pilas-instalar-build.log.
// Al ser una compilación sin firma de Apple, macOS vuelve a pedir Accesibilidad y Grabación de pantalla.
//
// El cambio se hace en tres pasos que no dejan a Pilas sin app si algo falla: la anterior se aparta dentro de
// Aplicaciones (así no hace falta permiso sobre la papelera), se copia la nueva, y solo entonces la anterior va a
// la papelera (o se borra si la papelera está cerrada: es solo una compilación, se reconstruye).

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const NUEVA = join(ROOT, "src-tauri", "target", "release", "bundle", "macos", "Pilas.app");
const BINARIA = join(NUEVA, "Contents", "MacOS", "pilas");
const INSTALADA = "/Applications/Pilas.app";
const LOG = "/tmp/pilas-instalar.log";
const LOG_BUILD = "/tmp/pilas-instalar-build.log";
const args = new Set(process.argv.slice(2));
const ensayo = args.has("--ensayo");
const nunca = args.has("--sin-construir");
const siempre = args.has("--construir");
/** Lo que cambia el resultado de una compilación (docs y pruebas no cuentan). */
const FUENTES = ["index.html", "vite.config.ts", "tsconfig.json", "package.json", "package-lock.json", "public", "src", "src-tauri/src", "src-tauri/icons", "src-tauri/capabilities", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/build.rs", "src-tauri/tauri.conf.json", "src-tauri/tauri.macos.conf.json", "engine", "scripts/empaquetar-motor.mjs"];

const d = new Date();
const p2 = (n) => String(n).padStart(2, "0");
const marca = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
const ANTERIOR = `/Applications/Pilas-anterior-${marca}.app`;
const papelera = join(homedir(), ".Trash", `Pilas-antigua-${marca}.app`);

const log = (s) => {
  console.log(s);
  try {
    appendFileSync(LOG, `${d.toLocaleDateString("es-MX")} ${new Date().toLocaleTimeString("es-MX")}  ${s}\n`);
  } catch {}
};
const fallar = (s) => {
  log(`\nERROR: ${s}`);
  process.exit(1);
};

if (process.platform !== "darwin") {
  fallar("En Windows, la instalada se actualiza con su instalador: npm run tauri build --bundles nsis");
}

// Una terminal que no arranca como login no trae a Rust en el PATH (vive en ~/.cargo/bin): se le agrega.
const hay = (cmd) => spawnSync(cmd, ["--version"], { stdio: "ignore" }).status === 0;
if (!hay("cargo")) {
  const rust = join(homedir(), ".cargo", "bin");
  if (existsSync(rust)) process.env.PATH = `${rust}:${process.env.PATH}`;
}
if (!hay("node")) fallar("No encuentro node: se necesita Node 22.18 o más nuevo en el PATH.");
if (!hay("cargo") || !hay("rustc")) {
  fallar("No encuentro Rust (cargo): instálalo con rustup («curl https://sh.rustup.rs -sSf | sh») o abre una terminal de login y vuelve a intentar.");
}

/** La hora del archivo más nuevo de estas rutas (sin node_modules, dist ni target). */
function masNuevo(rutas, prof = 0) {
  let max = 0;
  for (const r of rutas) {
    if (/(^|\/)(node_modules|dist|target|\.git)$/.test(r)) continue;
    let st;
    try {
      st = statSync(r);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (prof < 12) max = Math.max(max, masNuevo(readdirSync(r).map((n) => join(r, n)), prof + 1));
    } else {
      max = Math.max(max, st.mtimeMs);
    }
  }
  return max;
}

/** Corre un comando con su salida en pantalla; `true` si salió bien. */
const run = (cmd, argv) => {
  const r = spawnSync(cmd, argv, { stdio: "inherit" });
  if (r.status !== 0) log(`«${cmd} ${argv.join(" ")}» terminó con código ${r.status ?? `señal ${r.signal}`}.`);
  return r.status === 0;
};

/** Compila, con la salida en pantalla y también en LOG_BUILD. */
async function compilar() {
  rmSync(LOG_BUILD, { force: true });
  appendFileSync(LOG_BUILD, `$ npm run tauri build -- --bundles app\n`);
  log(`Compilando (2-3 minutos; la salida completa queda en ${LOG_BUILD})…`);
  const hijo = spawn("npm", ["run", "tauri", "--", "build", "--bundles", "app"], { stdio: ["inherit", "pipe", "pipe"], env: process.env });
  const tee = (chunk) => {
    process.stdout.write(chunk);
    try {
      appendFileSync(LOG_BUILD, chunk);
    } catch {}
  };
  hijo.stdout.on("data", tee);
  // Los avisos del compilador van por stderr y también importan.
  hijo.stderr.on("data", (chunk) => {
    process.stderr.write(chunk);
    try {
      appendFileSync(LOG_BUILD, chunk);
    } catch {}
  });
  const codigo = await new Promise((ok) => hijo.on("close", ok));
  if (codigo !== 0) {
    let cola = "";
    try {
      cola = readFileSync(LOG_BUILD, "utf8").trimEnd().split("\n").slice(-25).map((l) => `    ${l}`).join("\n");
    } catch {}
    fallar(`La compilación terminó con código ${codigo}. Lo último que dijo:\n${cola}`);
  }
}

// `pgrep -f` no ve los argumentos de una app abierta desde el Dock (salen vacíos); `comm` sí trae su ruta.
const corriendo = () => spawnSync("ps", ["-axo", "comm="], { encoding: "utf8" }).stdout.split("\n").some((l) => l.trim() === `${INSTALADA}/Contents/MacOS/pilas`);

try {
  const hayBundle = existsSync(BINARIA);
  if (!nunca) {
    // Nada más nuevo que el bundle: se reutiliza (a menos que se pida compilar).
    const nuevo = !hayBundle || masNuevo(FUENTES.map((f) => join(ROOT, f))) > statSync(BINARIA).mtimeMs;
    if (siempre || nuevo) {
      await compilar();
    } else {
      log("Nada cambió desde la última compilación: se reutiliza (para forzar, «--construir»).");
    }
  }
  if (!existsSync(BINARIA)) {
    fallar(`No hay compilación en ${NUEVA}. Corre «npm run instalar» sin «--sin-construir».`);
  }
  const cuando = statSync(BINARIA).mtime;
  const hayInstalada = existsSync(INSTALADA);
  log(`Nueva:    ${NUEVA} (compilada ${cuando.toLocaleString("es-MX")})`);
  log(`Cambia:   ${INSTALADA}${hayInstalada ? "" : " (todavía no está instalada)"}${hayInstalada ? ` → ${papelera}` : ""}`);
  if (ensayo) {
    log(`Pilas ${corriendo() ? "está" : "no está"} abierta. Ensayo: no se cambió nada.`);
    process.exit(0);
  }
  if (corriendo()) {
    log("\nSal de Pilas (⌘Q): en cuanto se cierre, la cambio y la abro. (Ctrl+C para cancelar)");
    const t0 = Date.now();
    while (corriendo()) {
      if (Date.now() - t0 > 15 * 60_000) fallar("Siguió abierta 15 minutos: no se cambió nada.");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
    log("Pilas cerrada.");
  }

  // 1) La anterior se aparta dentro de Aplicaciones (un renombre: instantáneo, sin permisos extra).
  if (hayInstalada) {
    try {
      renameSync(INSTALADA, ANTERIOR);
      log(`Apartada: ${ANTERIOR}`);
    } catch (e) {
      fallar(`No pude apartar la anterior (${e.message}). Si dice «Operation not permitted», cierra Pilas del todo y vuélvelo a intentar.`);
    }
  }
  // 2) La nueva entra; si no entra, la anterior vuelve a su lugar y no quedó en nada.
  if (!run("ditto", [NUEVA, INSTALADA])) {
    if (hayInstalada) renameSync(ANTERIOR, INSTALADA);
    fallar("La copia nueva no entró; la anterior sigue en su lugar.");
  }
  log(`Instalada: ${INSTALADA} (compilada ${cuando.toLocaleString("es-MX")})`);
  // 3) La anterior a la papelera; si la papelera no deja, se borra (se reconstruye con `npm run instalar`).
  if (hayInstalada) {
    try {
      mkdirSync(join(homedir(), ".Trash"), { recursive: true });
      renameSync(ANTERIOR, papelera);
      log(`La anterior quedó en la papelera (${papelera.split("/").pop()}).`);
    } catch {
      rmSync(ANTERIOR, { recursive: true, force: true });
      log("La anterior se borró (la papelera no estaba disponible).");
    }
  }
  if (!run("open", [INSTALADA])) log("No pude abrirla: ábrela tú desde Aplicaciones.");
  log("Listo: Pilas actualizada y abierta.\n");
} catch (e) {
  fallar(e?.message ?? String(e));
}
