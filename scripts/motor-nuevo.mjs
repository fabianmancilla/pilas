// Una versión nueva de un motor para el manifiesto (`src-tauri/motores.json`): baja el archivo a una carpeta
// temporal, comprueba su SHA-256 contra el que publica GitHub (el `digest` del release), lo descomprime y calcula
// la huella del ejecutable. Al final imprime la entrada lista para pegar al final de `motores`.
//
//   node scripts/motor-nuevo.mjs <url del archivo> <id> <nombre> <versión> <carpeta> <exe> [AAAA-MM-DD]
//
// La url es la de descarga del release (`https://github.com/<org>/<repo>/releases/download/<etiqueta>/<archivo>`);
// de ahí salen el publicador, el SHA-256 publicado y el tamaño. Ejemplo:
//
//   node scripts/motor-nuevo.mjs https://github.com/Niko1221/Strata/releases/download/v0.2.45/strata-control-0.1.97-windows-x86_64.zip \
//     strata-control "Strata 0.2.45" 0.1.97 strata/control/0.1.97 serve/server.py
//
// Después: `cargo test --lib -- motores::` (revisa el manifiesto), volver a medir los modelos afectados con la
// versión nueva (Equipo › Modelos › «Medir otra vez») y anotar lo que cambió en docs/MOTORES-LOCALES.md.
// Nada de esto toca `~/.pilas`: solo baja a la carpeta temporal y calcula. Sin token: el API de GitHub permite
// 60 pedidos por hora desde una IP.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { pipeline } from "node:stream/promises";

const [url, id, nombre, version, carpeta, exe, fecha] = process.argv.slice(2);
if (!url || !id || !nombre || !version || !carpeta || !exe) {
  console.error("uso: node scripts/motor-nuevo.mjs <url> <id> <nombre> <versión> <carpeta> <exe> [AAAA-MM-DD]");
  process.exit(2);
}
const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/(.+)$/.exec(url);
if (!m) {
  console.error("la url no es la de descarga de un release de GitHub");
  process.exit(2);
}
const [, org, repo, tag, archivo] = m;
const plataforma = /windows(-|-rocm-)/.test(archivo) ? "windows-x86_64" : /macos-arm64/.test(archivo) ? "macos-arm64" : null;
if (!plataforma) {
  console.error("no reconozco la plataforma por el nombre del archivo (windows…, macos-arm64)");
  process.exit(2);
}

const sha256 = (p) => {
  const h = createHash("sha256");
  const fd = readFileSync(p);
  h.update(fd);
  return h.digest("hex");
};

// Lo que dice GitHub del archivo: su digest y su tamaño.
const release = await fetch(`https://api.github.com/repos/${org}/${repo}/releases/tags/${tag}`, { headers: { Accept: "application/vnd.github+json" } });
if (!release.ok) {
  console.error(`GitHub no dio el release ${tag} de ${org}/${repo}: HTTP ${release.status}`);
  process.exit(1);
}
const info = await release.json();
const asset = info.assets.find((a) => a.name === archivo);
const publicado = info.published_at;
if (!asset) {
  console.error(`el release ${tag} no trae ${archivo}`);
  process.exit(1);
}
const esperado = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? "")?.[1] ?? null;

const dir = join(tmpdir(), "pilas-motor-nuevo");
mkdirSync(dir, { recursive: true });
const bajado = join(dir, archivo);
console.error(`bajando ${archivo} (${(asset.size / 1048576).toFixed(1)} MiB)…`);
const r = await fetch(url);
if (!r.ok) {
  console.error(`no se pudo bajar: HTTP ${r.status}`);
  process.exit(1);
}
await pipeline(r.body, createWriteStream(bajado));
const sha = sha256(bajado);
const bytes = statSync(bajado).size;
if (bytes !== asset.size) {
  console.error(`el tamaño no coincide: bajé ${bytes} y GitHub dice ${asset.size}`);
  process.exit(1);
}
if (esperado && sha !== esperado) {
  console.error(`la huella no coincide con la que publica GitHub: bajé ${sha} y dice ${esperado}`);
  process.exit(1);
}
if (!esperado) console.error("aviso: GitHub no publica el digest de este archivo; la huella es la de lo que bajé");

// Descomprime (el tar de Windows y el de macOS leen zip y tar.gz) y busca el ejecutable.
const out = join(dir, "extraido");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const tar = spawnSync(process.platform === "win32" ? "C:\\Windows\\System32\\tar.exe" : "tar", ["-xf", bajado, "-C", out], { encoding: "utf8" });
if (tar.status !== 0) {
  console.error(`no se pudo descomprimir: ${tar.stderr}`);
  process.exit(1);
}
const buscar = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) {
      const r = buscar(p);
      if (r) return r;
    } else if (p.replace(/\\/g, "/").endsWith(`/${exe}`)) return p;
  }
  return null;
};
const encontrado = buscar(out);
if (!encontrado) {
  console.error(`el archivo no trae ${exe}`);
  process.exit(1);
}

const entrada = { id, nombre, version, plataforma, carpeta, exe, exe_sha256: sha256(encontrado), url, sha256: sha, bytes };
if (fecha) entrada.fecha = fecha;
console.log(JSON.stringify(entrada, null, 2));
console.error(`\npublicado: ${publicado ?? "?"} · ejecutable: ${encontrado.slice(out.length + 1)}`);
