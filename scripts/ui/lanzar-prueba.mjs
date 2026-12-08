// Lanza una instancia de Pilas AISLADA para probar la UI por CDP (scripts/ui/cdp.mjs).
//   node scripts/ui/lanzar-prueba.mjs [--dir <carpeta>] [--copiar [<pilas.db de origen>]] [--puerto 9223]
// - Base, proyectos, sesiones y perfil de WebView2 en <carpeta>: no toca ~/.pilas/pilas.db,
//   ~/.pilas/agent/sessions ni la ventana real (puede seguir abierta en la bandeja).
// - --copiar: empieza con una copia consistente (VACUUM INTO) de tu pilas.db real o de la que indiques.
// - Retro y escritorio apagados (no escriben en la memoria real ni lanzan cua-driver).
// - Requiere Vite en :1420 (build de desarrollo). Luego: node scripts/ui/cdp.mjs 9223 eval "document.title"
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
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
const exe = join(root, "src-tauri", "target", "debug", "pilas.exe");
if (!existsSync(exe)) {
  console.error(`No existe ${exe}: corre «cargo build» en src-tauri.`);
  process.exit(1);
}

for (const sub of ["Pilas", "sessions", "webview"]) mkdirSync(join(dir, sub), { recursive: true });
const db = join(dir, "pilas.db");
if (copy) {
  const src = copy === true ? join(homedir(), ".pilas", "pilas.db") : resolve(copy);
  if (resolve(src) === resolve(db)) {
    console.error("El origen y el destino son la misma base.");
    process.exit(1);
  }
  const { DatabaseSync } = await import("node:sqlite");
  for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f, { force: true });
  const source = new DatabaseSync(src, { readOnly: true });
  source.exec(`VACUUM INTO '${db.replaceAll("'", "''")}'`);
  source.close();
  console.log(`copia de ${src}`);
}

const env = {
  ...process.env,
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
  WEBVIEW2_USER_DATA_FOLDER: join(dir, "webview"),
  PILAS_DB: db,
  PILAS_PROJECTS_DIR: join(dir, "Pilas"),
  PILAS_SESSIONS_DIR: join(dir, "sessions"),
  PILAS_RETRO_CATCHUP: "0",
  PILAS_RETRO_MIN_TURNS: "99",
  PILAS_DESKTOP: "0",
};
// Start-Process deja la ventana independiente de esta terminal (como hija directa, WebView2 falla en algunas).
const quote = (s) => `'${s.replaceAll("'", "''")}'`;
const ps = `(Start-Process -FilePath ${quote(exe)} -WorkingDirectory ${quote(root)} -PassThru).Id`;
const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], { env, encoding: "utf8" });
if (r.status !== 0) {
  console.error(r.stderr || r.stdout);
  process.exit(1);
}
console.log(`pid ${r.stdout.trim()} · datos en ${dir} · CDP en ${port}`);
