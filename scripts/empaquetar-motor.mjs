// Motor para el instalador (Windows): la carpeta `engine/` con sus dependencias instaladas aparte, para que la
// Pilas instalada no dependa del repo (`pi.rs › engine_dir` la busca en `resources/engine`, junto al exe).
//
//   node scripts/empaquetar-motor.mjs            → src-tauri/target/engine-dist
//
// Lo corre `tauri build` solo (beforeBundleCommand de tauri.windows.conf.json); en desarrollo Pilas usa
// `engine/` del repo, con su propio node_modules, y esto no se ejecuta.
//
// 1) Copia el motor sin node_modules (extensiones, helpers, lib, scripts, services, skills, workers y los dos
//    package). El lockfile va completo: Ajustes › Pi instala versiones nuevas con `npm`, que lo necesita.
// 2) `npm ci` con las versiones exactas del lockfile (todo sale de registry.npmjs.org, con su integridad) y sin
//    scripts de instalación (allowScripts de engine/package.json: onnxruntime-node y protobufjs los traen
//    desactivados y `--ignore-scripts` deja lo mismo). Sin dependencias de desarrollo.
// 3) Fuera lo que Windows no carga: los binarios de onnxruntime-node de macOS y Linux (~155 MB) y los
//    prebuilds de `@img/sharp-*` y `pi-tui` de otras plataformas.
//
// La carpeta destino existe en el repo con un solo archivo, `.vacia` (versionado): tauri-build revisa los
// recursos al compilar cualquier cosa (`cargo check`, `cargo test`, la CI en macOS…) y falla si la carpeta de
// `resources` no existe. Aquí solo se borra lo demás (ese archivo viaja en el instalador: 427 bytes, sin efecto).
//
// Para actualizar el motor instalado: `tauri build` de nuevo (revisa siempre el lockfile actual).

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "engine");
const DEST = join(ROOT, "src-tauri", "target", "engine-dist");
const KEEP = new Set([".vacia"]);

if (!existsSync(join(SRC, "package-lock.json"))) {
  console.error("Falta engine/package-lock.json: corre «npm install» en engine/ y confirma el lockfile.");
  process.exit(1);
}

// Lo que el motor carga al arrancar (extensiones, trabajadores, ayudantes, librerías, guardián, servicios y
// skills) no puede importar de fuera de `engine/`: aquí solo viaja el motor, y en la Pilas instalada un `../src/…`
// es un módulo que no existe y Pi muere con «código 1».
const RUNTIME = ["extensions", "workers", "helpers", "lib", "guard", "services", "skills"];
const ESCAPES = /(?:from|import)\s*\(?\s*["']((?:\.\.\/)+)/g;
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.(?:ts|js|mjs)$/.test(e.name) ? [join(dir, e.name)] : [],
  );
}
const outside = [];
for (const name of RUNTIME) {
  const dir = join(SRC, name);
  if (!existsSync(dir)) continue;
  for (const f of files(dir)) {
    const rel = f.slice(SRC.length + 1).split(/[\\/]/).length - 1;
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(ESCAPES)) {
      if (m[1].split("/").length - 1 > rel) outside.push(`${f.slice(SRC.length + 1)} → ${m[1]}`);
    }
  }
}
if (outside.length) {
  console.error("El motor importa de fuera de engine/ (en la Pilas instalada no existe):");
  for (const o of outside) console.error(`  ${o}`);
  process.exit(1);
}

const t0 = Date.now();
mkdirSync(DEST, { recursive: true });
for (const e of readdirSync(DEST)) {
  if (!KEEP.has(e)) rmSync(join(DEST, e), { recursive: true, force: true });
}
// Todo el motor menos su node_modules (el del repo es el de desarrollo; el del instalador se instala aparte).
cpSync(SRC, DEST, {
  recursive: true,
  filter: (src) => src === SRC || dirname(src) !== SRC || !src.endsWith("node_modules"),
});
console.log(`Motor copiado sin node_modules → ${DEST}`);

const r = spawnSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
  cwd: DEST,
  stdio: "inherit",
  shell: true,
});
if (r.status !== 0) {
  console.error("npm ci falló: no se genera el motor para el instalador.");
  process.exit(1);
}

// 3) Fuera lo que Windows no carga. Solo rutas NOMBRADAS de binarios de otra plataforma: nunca «todo menos X»
//    (así se fue `@img/colour`, que sharp necesita en todas, y la memoria se quedó sin embeddings).
const nm = join(DEST, "node_modules");
function rmrf(p) {
  if (existsSync(p)) rmSync(p, { recursive: true, force: true });
}
const OTHER_OS = /^(darwin|linux|linuxmusl|freebsd|android|wasm32|webcontainers)\b/;
for (const p of ["darwin", "linux"]) rmrf(join(nm, "onnxruntime-node", "bin", "napi-v6", p));
for (const e of readdirSync(join(nm, "@img"))) {
  // Paquetes de plataforma de sharp: `sharp-<so>-<cpu>` y `sharp-libvips-<so>-<cpu>`.
  const os = e.match(/^sharp-(?:libvips-)?(.+)$/)?.[1];
  if (os && OTHER_OS.test(os)) rmrf(join(nm, "@img", e));
}
const tui = join(nm, "@earendil-works", "pi-tui", "native");
for (const e of readdirSync(tui)) {
  if (OTHER_OS.test(e)) rmrf(join(tui, e));
}

// 4) Lo empaquetado tiene que cargar: se importa, desde esa carpeta y en otro proceso, lo que toca la poda
//    (transformers.js arrastra sharp y onnxruntime-node). Sin esto, un motor a medias llegaba al instalador y
//    solo se notaba usando Pilas (la memoria buscaba por palabras en vez de por significado).
const LOADS = ["@huggingface/transformers"];
const probe = LOADS.map((m) => `await import(${JSON.stringify(m)});`).join("") + 'console.log("carga ok");';
const check = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { cwd: DEST, encoding: "utf8" });
if (check.status !== 0 || !check.stdout.includes("carga ok")) {
  console.error(`El motor empaquetado no carga (${LOADS.join(", ")}):\n${(check.stderr || check.stdout).trim().split("\n").slice(-6).join("\n")}`);
  process.exit(1);
}
// El cliente MCP de Pi se importa por ruta (engine/lib/conectores.ts).
for (const f of [join(nm, "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"), join(nm, "@earendil-works", "pi-coding-agent", "dist", "extensions", "mcp", "runtime.js"), join(nm, "@tintinweb", "pi-subagents", "src", "index.ts")]) {
  if (!existsSync(f)) {
    console.error(`Al motor empaquetado le falta ${f}`);
    process.exit(1);
  }
}

function size(p) {
  let n = 0;
  for (const e of readdirSync(p, { withFileTypes: true })) {
    const f = join(p, e.name);
    n += e.isDirectory() ? size(f) : statSync(f).size;
  }
  return n;
}
console.log(`Motor listo: ${DEST} (${(size(DEST) / 1048576).toFixed(0)} MB, ${((Date.now() - t0) / 1000).toFixed(0)} s)`);
