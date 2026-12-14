/**
 * Revisión tras editar (engine/extensions/check.ts): la parte sin Pi ni procesos, probada con
 * `node engine/scripts/check-test.ts`.
 *
 * - Qué correr en cada proyecto (`detectChecks`): script `typecheck` | `check-types` | `type-check` del
 *   package.json con el gestor del lockfile; si no hay, `tsc --noEmit` del node_modules local (nunca
 *   instala ni usa npx); `ruff check` si el proyecto lo configura y ruff ya está instalado; `cargo check`
 *   solo con PILAS_CHECK_CARGO=1 (compila dependencias y comparte el candado de target/ con `tauri dev`).
 * - Firmas estables (`parseOutput`): sin línea/columna ni prefijos de turbo/pnpm y con `/` en las rutas,
 *   para que mover código o correr en Windows no invente errores «nuevos».
 * - Línea base como multiconjunto (`compareWithBase`): nuevo = lo que excede a la base; si un error
 *   desaparece la base se achica (arreglado y vuelto a meter, sí avisa). Los nuevos no entran a la base.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";

export type CheckKind = "ts" | "ruff" | "cargo";
export type Command = { bin: string; args: string[]; shell: boolean };
export type Check = {
  kind: CheckKind;
  /** Raíz del proyecto (base y candado son por raíz + comando). */
  root: string;
  /** Carpeta donde corre (en un monorepo puede ser el paquete). */
  cwd: string;
  /** Uno por tsconfig en configs de «solución» (`files: []` + references). */
  commands: Command[];
  /** Cómo se ve el comando (aviso, log y clave de la base). */
  display: string;
  timeoutMs: number;
};
export type CheckError = { sig: string; text: string; file: string };
export type Counts = Record<string, number>;

export const TS_SCRIPTS = ["typecheck", "check-types", "type-check"] as const;

/** Qué archivos le importan a cada revisión (lo demás no dispara nada: cero costo). */
const RELEVANT: Record<CheckKind, RegExp> = {
  ts: /\.(m|c)?(t|j)sx?$|\.(vue|svelte)$|(^|[\\/])(tsconfig[^\\/]*\.json|package\.json)$/i,
  ruff: /\.pyi?$|(^|[\\/])(pyproject|ruff|\.ruff)\.toml$/i,
  cargo: /\.rs$|(^|[\\/])Cargo\.toml$/i,
};
const SKIP_DIRS = /(^|[\\/])(node_modules|\.git|dist|build|out|target|\.next|\.venv|venv|__pycache__)([\\/]|$)/i;

export function relevantKinds(file: string): CheckKind[] {
  if (SKIP_DIRS.test(file)) return [];
  return (Object.keys(RELEVANT) as CheckKind[]).filter((k) => RELEVANT[k].test(file));
}

// ---------- recorrer hacia arriba ----------

/** Carpetas de `start` hacia arriba hasta la raíz git (incluida). Sin git, se detiene antes de la
 *  carpeta del usuario: un package.json suelto en ~ no es un proyecto. */
export function upDirs(start: string, home = homedir()): string[] {
  const dirs: string[] = [];
  let dir = resolve(start);
  const homeR = resolve(home);
  for (;;) {
    dirs.push(dir);
    if (existsSync(join(dir, ".git"))) return dirs;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  // Sin raíz git: solo lo que está por debajo de ~ (o todo, si el proyecto está fuera de ~).
  const i = dirs.indexOf(homeR);
  return i >= 0 ? dirs.slice(0, i) : dirs.slice(0, -1);
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

function readJson(path: string): any {
  try {
    return JSON.parse(stripJsonComments(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

/** JSON con comentarios y comas finales (tsconfig): respeta las cadenas ("./src/*" no es un comentario). */
export function stripJsonComments(text: string): string {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/^\uFEFF/, "").replace(/,(\s*[}\]])/g, "$1");
}

// ---------- TypeScript ----------

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

/** Gestor del proyecto: `packageManager` del package.json o el lockfile (buscando hacia arriba). */
export function packageManager(dirs: string[]): PackageManager {
  for (const d of dirs) {
    const field = String(readJson(join(d, "package.json"))?.packageManager ?? "");
    const m = /^(npm|pnpm|yarn|bun)@/.exec(field);
    if (m) return m[1] as PackageManager;
    if (isFile(join(d, "pnpm-lock.yaml"))) return "pnpm";
    if (isFile(join(d, "yarn.lock"))) return "yarn";
    if (isFile(join(d, "bun.lockb")) || isFile(join(d, "bun.lock"))) return "bun";
    if (isFile(join(d, "package-lock.json"))) return "npm";
  }
  return "npm";
}

/** `<pm> run <script>`. En Windows npm/pnpm/yarn son `.cmd` y Node ya no los lanza sin shell
 *  (CVE-2024-27980): va por cmd, con argumentos fijos (el script es uno de TS_SCRIPTS). */
export function scriptCommand(pm: PackageManager, script: string, platform: NodeJS.Platform = process.platform): Command {
  return { bin: pm, args: ["run", script], shell: platform === "win32" };
}

/** tsc del node_modules local, con el Node que corre a Pi (sin shell ni `.cmd` en ningún sistema). */
export function tscCommand(tscJs: string, project: string, node = process.execPath): Command {
  return { bin: node, args: [tscJs, "--noEmit", "--pretty", "false", "-p", project], shell: false };
}

const hasWorkspaces = (d: string) =>
  isFile(join(d, "pnpm-workspace.yaml")) || isFile(join(d, "turbo.json")) || isFile(join(d, "lerna.json")) || !!readJson(join(d, "package.json"))?.workspaces;
const hasLockfile = (d: string) =>
  ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock"].some((f) => isFile(join(d, f)));

/** Configs a revisar: el tsconfig, o sus `references` si es de «solución» (`files: []`). */
export function tsconfigTargets(tsconfig: string): string[] {
  const json = readJson(tsconfig);
  const refs: string[] = Array.isArray(json?.references) ? json.references.map((r: any) => String(r?.path ?? "")).filter(Boolean) : [];
  const solution = Array.isArray(json?.files) && json.files.length === 0 && !json?.include;
  if (!solution || !refs.length) return [tsconfig];
  return refs
    .map((r) => resolve(dirname(tsconfig), r))
    .map((p) => (isFile(p) ? p : join(p, "tsconfig.json")))
    .filter(isFile);
}

function detectTs(dirs: string[], platform: NodeJS.Platform): Check | undefined {
  // El package.json más cercano (o, sin ninguno, el tsconfig.json más cercano).
  let pkgIdx = dirs.findIndex((d) => isFile(join(d, "package.json")));
  if (pkgIdx < 0) pkgIdx = dirs.findIndex((d) => isFile(join(d, "tsconfig.json")));
  if (pkgIdx < 0) return undefined;
  const nearest = dirs[pkgIdx];
  // Monorepo: la raíz es la carpeta más alta con workspaces. Un paquete con lockfile propio va solo.
  let root = nearest;
  if (!hasLockfile(nearest)) {
    for (const d of dirs.slice(pkgIdx + 1)) if (hasWorkspaces(d)) root = d;
  }
  const places = root === nearest ? [root] : [root, nearest];
  const above = dirs.slice(dirs.indexOf(nearest));
  for (const dir of places) {
    const scripts = readJson(join(dir, "package.json"))?.scripts ?? {};
    const script = TS_SCRIPTS.find((s) => typeof scripts[s] === "string");
    if (!script) continue;
    const pm = packageManager(dirs.slice(dirs.indexOf(dir)));
    return { kind: "ts", root, cwd: dir, commands: [scriptCommand(pm, script, platform)], display: `${pm} run ${script}`, timeoutMs: 120_000 };
  }
  for (const dir of places) {
    const tsconfig = join(dir, "tsconfig.json");
    if (!isFile(tsconfig)) continue;
    const tscJs = above.map((d) => join(d, "node_modules", "typescript", "bin", "tsc")).find(isFile);
    if (!tscJs) continue;
    const targets = tsconfigTargets(tsconfig);
    if (!targets.length) continue;
    const shown = targets.map((t) => (basename(t) === "tsconfig.json" && dirname(t) === dir ? "." : relative(dir, t).replace(/\\/g, "/")));
    return { kind: "ts", root, cwd: dir, commands: targets.map((t) => tscCommand(tscJs, t)), display: `tsc --noEmit -p ${shown.join(" -p ")}`, timeoutMs: 120_000 };
  }
  return undefined;
}

// ---------- Python (ruff) ----------

/** `ruff` ya instalado: el del entorno del proyecto o uno del PATH. Nunca se instala. */
export function findRuff(root: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const exe = platform === "win32" ? "ruff.exe" : "ruff";
  const venvs = [".venv", "venv"].map((v) => join(root, v, platform === "win32" ? "Scripts" : "bin", exe));
  const path = (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : delimiter).filter(Boolean);
  return [...venvs, ...path.map((d) => join(d, exe))].find(isFile);
}

function detectRuff(dirs: string[], env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Check | undefined {
  // Solo si el proyecto configura ruff (sin eso las reglas por defecto son ruido ajeno al proyecto).
  const root = dirs.find((d) => {
    if (isFile(join(d, "ruff.toml")) || isFile(join(d, ".ruff.toml"))) return true;
    try {
      return /^\s*\[tool\.ruff/m.test(readFileSync(join(d, "pyproject.toml"), "utf8"));
    } catch {
      return false;
    }
  });
  if (!root) return undefined;
  const ruff = findRuff(root, env, platform);
  if (!ruff) return undefined;
  return { kind: "ruff", root, cwd: root, commands: [{ bin: ruff, args: ["check", "--output-format=concise", "--quiet", "."], shell: false }], display: "ruff check", timeoutMs: 60_000 };
}

// ---------- Rust (cargo) ----------

function detectCargo(dirs: string[], platform: NodeJS.Platform): Check | undefined {
  const idx = dirs.findIndex((d) => isFile(join(d, "Cargo.toml")));
  if (idx < 0) return undefined;
  let root = dirs[idx];
  for (const d of dirs.slice(idx + 1)) {
    try {
      if (/^\s*\[workspace\]/m.test(readFileSync(join(d, "Cargo.toml"), "utf8"))) root = d;
    } catch {
      /* sin Cargo.toml ahí */
    }
  }
  return { kind: "cargo", root, cwd: root, commands: [{ bin: platform === "win32" ? "cargo.exe" : "cargo", args: ["check", "--message-format", "short", "--quiet"], shell: false }], display: "cargo check", timeoutMs: 300_000 };
}

/**
 * Revisiones para un archivo editado (o, sin archivo, para una carpeta: Claude Code y subagentes no
 * dicen qué tocaron). `kinds` limita a las que le importan al archivo.
 */
export function detectChecks(
  start: string,
  opts: { kinds?: CheckKind[]; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; home?: string } = {},
): Check[] {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const kinds = new Set<CheckKind>(opts.kinds ?? ["ts", "ruff", "cargo"]);
  if (env.PILAS_CHECK_CARGO !== "1") kinds.delete("cargo");
  const dir = isDir(start) ? start : dirname(start);
  const dirs = upDirs(dir, opts.home);
  if (!dirs.length) return [];
  const out: Check[] = [];
  if (kinds.has("ts")) {
    const c = detectTs(dirs, platform);
    if (c) out.push(c);
  }
  if (kinds.has("ruff")) {
    const c = detectRuff(dirs, env, platform);
    if (c) out.push(c);
  }
  if (kinds.has("cargo")) {
    const c = detectCargo(dirs, platform);
    if (c) out.push(c);
  }
  // Apagador por proyecto: un archivo `.pilas-sin-revision` en la raíz.
  return out.filter((c) => !isFile(join(c.root, ".pilas-sin-revision")));
}

/** Clave de base y candado: raíz + comando (si el comando cambia, la base anterior ya no vale). */
export function checkKey(c: Pick<Check, "root" | "cwd" | "display">): string {
  return `${resolve(c.root)}\n${resolve(c.cwd)}\n${c.display}`;
}

// ---------- salida → firmas ----------

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g;

/** Ruta comparable: `/`, relativa a donde corrió si venía absoluta. */
function normPath(file: string, cwd: string): string {
  let f = file.trim();
  if (isAbsolute(f) || /^[A-Za-z]:[\\/]/.test(f)) {
    const rel = relative(cwd, f);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) f = rel;
  }
  return f.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Prefijo de turbo (`web:typecheck: `) o de pnpm -r (`packages/web typecheck: `): queda en la firma
 *  solo el paquete (dos paquetes con `src/a.ts` no chocan) y se quita del archivo. */
function splitPrefix(head: string): { pkg: string; file: string } {
  const i = head.lastIndexOf(": ");
  if (i < 0) return { pkg: "", file: head };
  const prefix = head.slice(0, i).trim();
  return { pkg: prefix.split(/[: ]/)[0], file: head.slice(i + 2) };
}

const TS_PLAIN = /^(.*?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const TS_PRETTY = /^(.*?):(\d+):(\d+) - error (TS\d+): (.*)$/;
const TS_GLOBAL = /^(?:(.*?): )?error (TS\d+): (.*)$/;
const LOC = /^(.*?):(\d+):(\d+): (.*)$/;

/** Errores de la salida de una revisión (las advertencias no cuentan). */
export function parseOutput(kind: CheckKind, output: string, cwd: string): CheckError[] {
  const out: CheckError[] = [];
  for (const raw of output.replace(ANSI, "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    if (kind === "ts") {
      const m = TS_PLAIN.exec(line) ?? TS_PRETTY.exec(line);
      if (m) {
        const { pkg, file } = splitPrefix(m[1]);
        const f = normPath(file, cwd);
        out.push({ sig: `${pkg ? `${pkg}|` : ""}${f}: ${m[4]}: ${m[5].trim()}`, text: `${pkg ? `${pkg}: ` : ""}${f}(${m[2]},${m[3]}): error ${m[4]}: ${m[5].trim()}`, file: f });
        continue;
      }
      const g = TS_GLOBAL.exec(line.trim());
      if (g) {
        const pkg = g[1] ? splitPrefix(`${g[1]}: x`).pkg : "";
        out.push({ sig: `${pkg ? `${pkg}|` : ""}${g[2]}: ${g[3].trim()}`, text: `${pkg ? `${pkg}: ` : ""}error ${g[2]}: ${g[3].trim()}`, file: "" });
      }
    } else {
      const m = LOC.exec(line.trim());
      if (!m) continue;
      const f = normPath(m[1], cwd);
      let rest = m[4].trim();
      if (kind === "cargo") {
        const e = /^error(\[\w+\])?: (.*)$/.exec(rest);
        if (!e) continue; // warning/note: no cuentan
        rest = `error${e[1] ?? ""}: ${e[2].trim()}`;
      } else {
        rest = rest.replace(/^(\S+) \[\*\] /, "$1 ");
      }
      out.push({ sig: `${f}: ${rest}`, text: `${f}:${m[2]}:${m[3]}: ${rest}`, file: f });
    }
  }
  return out;
}

// ---------- base ----------

export function toCounts(errors: CheckError[]): Counts {
  const c: Counts = {};
  for (const e of errors) c[e.sig] = (c[e.sig] ?? 0) + 1;
  return c;
}

/**
 * Sin base: esta corrida es la base (no avisa). Con base: nuevo = las apariciones de cada firma que
 * exceden a la base; la base siguiente se queda con el mínimo (se achica, nunca crece).
 */
export function compareWithBase(base: Counts | undefined, current: CheckError[]): { fresh: CheckError[]; next: Counts; created: boolean } {
  if (!base) return { fresh: [], next: toCounts(current), created: true };
  const cur = toCounts(current);
  const next: Counts = {};
  for (const [sig, n] of Object.entries(base)) {
    const keep = Math.min(n, cur[sig] ?? 0);
    if (keep > 0) next[sig] = keep;
  }
  // Las primeras `base[sig]` apariciones de cada firma son las de antes; las que sobran, nuevas.
  const old: Counts = { ...base };
  const fresh: CheckError[] = [];
  for (const e of current) {
    if ((old[e.sig] ?? 0) > 0) old[e.sig]--;
    else fresh.push(e);
  }
  return { fresh, next, created: false };
}

export function sameCounts(a: Counts | undefined, b: Counts): boolean {
  if (!a) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

// ---------- aviso ----------

export const MAX_NOTE_LINES = 10;

const LABEL: Record<CheckKind, { model: string; user: string }> = {
  ts: { model: "Type check", user: "Revisión de tipos" },
  cargo: { model: "Type check", user: "Revisión de tipos" },
  ruff: { model: "Lint", user: "Revisión de lint" },
};

export type NoteBlock = { kind: CheckKind; display: string; where: string; errors: CheckError[] };

/** El aviso para el modelo (en inglés, como el resto del engine). Hasta MAX_NOTE_LINES errores en total. */
export function formatNote(blocks: NoteBlock[]): string {
  const parts: string[] = [];
  let budget = MAX_NOTE_LINES;
  for (const b of blocks) {
    if (!b.errors.length) continue;
    const n = b.errors.length;
    const shown = b.errors.slice(0, Math.max(0, budget));
    budget -= shown.length;
    const head = `${LABEL[b.kind].model} after your edits (${b.display}${b.where ? ` in ${b.where}` : ""}): ${n} new error${n === 1 ? "" : "s"} (pre-existing ones are ignored):`;
    const more = n - shown.length;
    parts.push([head, ...shown.map((e) => e.text), ...(more > 0 ? [`… and ${more} more`] : [])].join("\n"));
  }
  if (!parts.length) return "";
  return `${parts.join("\n\n")}\nFix them if your changes caused them; if not, say so briefly.`;
}

/** El aviso discreto para la ventana (en español). */
export function formatNotice(b: Pick<NoteBlock, "kind" | "display" | "errors">): string {
  const n = b.errors.length;
  return `${LABEL[b.kind].user} (${b.display}): ${n} ${n === 1 ? "error nuevo" : "errores nuevos"} tras los cambios; se ${n === 1 ? "lo" : "los"} paso al agente.`;
}

export function formatCleared(b: Pick<NoteBlock, "kind" | "display">): string {
  return `${LABEL[b.kind].user} (${b.display}): ya no hay errores nuevos.`;
}
