// Motor para la Pilas instalada (Windows y macOS): la carpeta `engine/` con sus dependencias instaladas aparte,
// para que no dependa del repo (`pi.rs › engine_dir` la busca en `resources/engine`, junto al exe, o en
// `Pilas.app/Contents/Resources/engine`).
//
//   node scripts/empaquetar-motor.mjs            → src-tauri/target/engine-dist
//
// Lo corre `tauri build` solo (beforeBundleCommand de tauri.<so>.conf.json); en desarrollo Pilas usa
// `engine/` del repo, con su propio node_modules, y esto no se ejecuta.
//
// 1) Copia el motor sin node_modules (extensiones, helpers, lib, scripts, services, skills, workers y los dos
//    package). El lockfile va completo: Ajustes › Pi instala versiones nuevas con `npm`, que lo necesita.
// 2) `npm ci` con las versiones exactas del lockfile (todo sale de registry.npmjs.org, con su integridad) y sin
//    scripts de instalación (allowScripts de engine/package.json: onnxruntime-node y protobufjs los traen
//    desactivados y `--ignore-scripts` deja lo mismo). Sin dependencias de desarrollo.
// 3) Fuera lo que este sistema no carga: los binarios de onnxruntime-node (~155 MB) y los prebuilds de
//    `@img/sharp-*` y `pi-tui` de otras plataformas.
// 4) En macOS, su propio Node (el oficial, con huella fija) en `node/`, con su npm: Ajustes › Pi lo usa. El
//    instalador de Windows todavía usa el Node del sistema.
//
// La carpeta destino existe en el repo con un solo archivo, `.vacia` (versionado): tauri-build revisa los
// recursos al compilar cualquier cosa (`cargo check`, `cargo test`, la CI en macOS…) y falla si la carpeta de
// `resources` no existe. Aquí solo se borra lo demás (ese archivo viaja con la app: solo texto, sin efecto).
//
// Para actualizar el motor instalado: `tauri build` de nuevo (revisa siempre el lockfile actual).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "engine");
const DEST = join(ROOT, "src-tauri", "target", "engine-dist");
const KEEP = new Set([".vacia"]);
const MAC = process.platform === "darwin";
/** Subirlo es a propósito: versión y huellas de https://nodejs.org/dist/v<versión>/SHASUMS256.txt */
const NODE = {
  version: "22.22.3",
  sha256: {
    arm64: "0da7ff74ef8611328c8212f17943368713a2ad953fb7d89a8c8a0eae87c23207",
    x64: "45830ba752fa0d892c6dcd640946669801293cac820a33591ded40ac075198ec",
  },
};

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

// 3) Fuera lo que este sistema no carga. Solo rutas NOMBRADAS de binarios de otra plataforma: nunca «todo menos X»
//    (así se fue `@img/colour`, que sharp necesita en todas, y la memoria se quedó sin embeddings).
const nm = join(DEST, "node_modules");
function rmrf(p) {
  if (existsSync(p)) rmSync(p, { recursive: true, force: true });
}
const OTHER_OS = MAC ? /^(win32|linux|linuxmusl|freebsd|android|wasm32|webcontainers)\b/ : /^(darwin|linux|linuxmusl|freebsd|android|wasm32|webcontainers)\b/;
for (const p of [MAC ? "win32" : "darwin", "linux"]) rmrf(join(nm, "onnxruntime-node", "bin", "napi-v6", p));
for (const e of readdirSync(join(nm, "@img"))) {
  // Paquetes de plataforma de sharp: `sharp-<so>-<cpu>` y `sharp-libvips-<so>-<cpu>`.
  const os = e.match(/^sharp-(?:libvips-)?(.+)$/)?.[1];
  if (os && OTHER_OS.test(os)) rmrf(join(nm, "@img", e));
}
const tui = join(nm, "@earendil-works", "pi-tui", "native");
for (const e of readdirSync(tui)) {
  if (OTHER_OS.test(e)) rmrf(join(tui, e));
}

// Para navegadores: con Node, transformers.js usa onnxruntime-node (mismos vectores sin él; 140 MB).
if (MAC) rmrf(join(nm, "onnxruntime-web"));

// 4) Node propio (macOS).
const ownNode = join(DEST, "node", "bin", "node");
if (MAC) {
  const name = `node-v${NODE.version}-darwin-${process.arch}`;
  const tgz = join(ROOT, "src-tauri", "target", `${name}.tar.gz`);
  const good = (bytes) => createHash("sha256").update(bytes).digest("hex") === NODE.sha256[process.arch];
  if (!existsSync(tgz) || !good(readFileSync(tgz))) {
    const res = await fetch(`https://nodejs.org/dist/v${NODE.version}/${name}.tar.gz`, { signal: AbortSignal.timeout(300_000) });
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!res.ok || !good(bytes)) {
      console.error(`No pude bajar ${name} con la huella esperada (HTTP ${res.status}).`);
      process.exit(1);
    }
    writeFileSync(tgz, bytes);
  }
  mkdirSync(join(DEST, "node"));
  // Sin `bin/npm` ni `bin/npx`: son enlaces y al copiar los recursos dejarían de serlo.
  const x = spawnSync("/usr/bin/tar", ["-xzf", tgz, "-C", join(DEST, "node"), "--strip-components=1", `${name}/bin/node`, `${name}/lib/node_modules/npm`, `${name}/LICENSE`], { stdio: "inherit" });
  if (x.status !== 0) process.exit(1);
  // Los accesos de línea de comandos de los paquetes también son enlaces, y el motor no los usa.
  rmrf(join(nm, ".bin"));
  rmrf(join(nm, "sharp", "node_modules", ".bin"));
}

// 5) Lo empaquetado tiene que cargar: se importa, desde esa carpeta y en otro proceso, lo que toca la poda
//    (transformers.js arrastra sharp y onnxruntime-node). Sin esto, un motor a medias llegaba al instalador y
//    solo se notaba usando Pilas (la memoria buscaba por palabras en vez de por significado).
const LOADS = ["@huggingface/transformers"];
const probe = LOADS.map((m) => `await import(${JSON.stringify(m)});`).join("") + 'console.log("carga ok");';
// Con el Node que va a usar.
const check = spawnSync(MAC ? ownNode : process.execPath, ["--input-type=module", "-e", probe], { cwd: DEST, encoding: "utf8" });
if (check.status !== 0 || !check.stdout.includes("carga ok")) {
  console.error(`El motor empaquetado no carga (${LOADS.join(", ")}):\n${(check.stderr || check.stdout).trim().split("\n").slice(-6).join("\n")}`);
  process.exit(1);
}
// El cliente MCP de Pi se importa por ruta (engine/lib/conectores.ts).
for (const f of [join(nm, "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"), join(nm, "@earendil-works", "pi-coding-agent", "dist", "extensions", "mcp", "runtime.js"), join(nm, "@tintinweb", "pi-subagents", "src", "index.ts"), ...(MAC ? [join(DEST, "node", "lib", "node_modules", "npm", "bin", "npm-cli.js")] : [])]) {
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
