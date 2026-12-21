/**
 * Pilas · evidencia de una nota (técnica 8, docs/UX-MEMORIA.md §20): los archivos y carpetas que cita y
 * que existían cuando se escribió, y los scripts de `package.json` que manda correr (`npm run build`,
 * `pnpm db:generate`). Antes de usarla (cuaderno, recuerdo de cada turno, lo que se pasa a subagentes)
 * se comprueba que sigan ahí; si falta alguno, la nota queda en duda con el motivo («ya no existe
 * src/x.ts», «ya no existe package.json › build»): una instrucción vieja que el agente seguiría aunque
 * lo correcto esté a la vista.
 *
 * Solo se guarda lo que existía al detectarlo: lo que parece ruta o comando pero no lo es nunca cuenta.
 * Un script se guarda como `script:<ruta absoluta de package.json>#<nombre>` (ninguna ruta empieza así).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";

const MAX_PATHS = 6;
const MAX_SCRIPTS = 3;
const SCRIPT = "script:";
// Quién corre scripts de package.json y cómo: `npm run x` / `npm run-script x` / `npm test|start|stop|restart`;
// pnpm, yarn y bun con `run x` o el nombre directo (`pnpm db:generate`, `yarn lint`). Lo que no sea un
// script del package.json (`npm install`, `pnpm add`) no cuenta: se comprueba contra el archivo.
const RUNNER = /(?:^|[\s"'`(«;&|])(npm|pnpm|yarn|bun)\s+(?:(?:-[\w-]+|--[\w-]+(?:=\S+)?)\s+)*(run(?:-script)?\s+)?([\w@:./-]+)/g;
const NPM_DIRECT = new Set(["test", "start", "stop", "restart"]);
// Absolutas de Windows (C:\… o C:/…), del usuario (~/…), relativas con separador (src/x.ts, .\a\b),
// nombres de archivo entre comillas invertidas (`Makefile.win`) y sueltos con una extensión de código
// o configuración (package.json, vercel.json): estos dos últimos, en la raíz del proyecto.
const WIN = /[A-Za-z]:[\\/][^\s"'`<>|*?,;()[\]{}]+/g;
const HOME = /~[\\/][^\s"'`<>|*?,;()[\]{}]+/g;
// macOS y Linux: absolutas con al menos dos tramos (/Users/x/repo; «/api» sola no cuenta).
const POSIX = /(?:^|[\s"'(«])(\/[\w@.-]+(?:\/[\w@.-]+)+)/g;
const REL = /(?:^|[\s"'(«])((?:\.{1,2}[\\/])?(?:[\w@.-]+[\\/])+[\w@.-]+)/g;
const TICKED = /`([\w@.-]+\.[A-Za-z0-9]{1,8})`/g;
const BARE = /(?:^|[\s"'(«])([\w@-]+(?:\.[\w@-]+)*\.(?:json|jsonc|ts|tsx|js|mjs|cjs|rs|toml|ya?ml|md|py|css|html|env|lock|ini|ps1|sh|sql|xml|gradle|csproj|sln))(?=$|[\s"'),.;:!?»])/g;

const tidy = (p: string) => p.replace(/[.,:;!?»)\]'"`]+$/, "");
// Lo que se genera o se borra solo (compilados, dependencias) no sostiene nada: que desaparezca
// tras un `cargo clean` no vuelve dudosa una nota.
const GENERATED = /[\\/](node_modules|target|dist|build|out|\.next|\.cache|__pycache__|\.turbo)([\\/]|$)/i;

/**
 * Rutas que la nota cita y que existen ahora (absolutas y normalizadas). Las relativas se resuelven
 * contra `base` (la raíz del proyecto de la nota); sin `base`, solo cuentan las absolutas.
 */
export function citedPaths(text: string, base: string | null): string[] {
  const out = new Set<string>();
  const consider = (raw: string, relativeOk: boolean) => {
    const p = tidy(raw);
    if (p.length < 3 || /^[a-z]+:\/\//i.test(p) || p.includes("://")) return;
    let abs: string;
    if (p.startsWith("~")) abs = join(homedir(), p.slice(2));
    else if (isAbsolute(p) && (/^[A-Za-z]:/.test(p) || (process.platform !== "win32" && p.startsWith("/")))) abs = p;
    else if (relativeOk && base) abs = resolve(base, p);
    else return;
    abs = normalize(abs);
    if (GENERATED.test(abs)) return;
    if (existsSync(abs)) out.add(abs);
  };
  const scrubbed = text.replace(/https?:\/\/\S+/g, " ");
  for (const m of scrubbed.matchAll(WIN)) consider(m[0], false);
  for (const m of scrubbed.matchAll(HOME)) consider(m[0], false);
  if (process.platform !== "win32") for (const m of scrubbed.matchAll(POSIX)) consider(m[1], false);
  for (const m of scrubbed.matchAll(REL)) if (!/^[A-Za-z]:/.test(m[1]) && !m[1].startsWith("/")) consider(m[1], true);
  for (const m of scrubbed.matchAll(TICKED)) consider(m[1], true);
  for (const m of scrubbed.matchAll(BARE)) consider(m[1], true);
  return [...out].slice(0, MAX_PATHS);
}

/** Los scripts del `package.json` del proyecto que la nota manda correr y que existen ahora. */
export function citedScripts(text: string, base: string | null): string[] {
  if (!base) return [];
  const pkg = normalize(join(base, "package.json"));
  const scripts = scriptsOf(pkg);
  if (!scripts) return [];
  const out = new Set<string>();
  for (const m of text.replace(/https?:\/\/\S+/g, " ").matchAll(RUNNER)) {
    const [, runner, run, raw] = m;
    const name = raw.replace(/[.,:;!?»)\]'"`]+$/, "");
    if (runner === "npm" && !run && !NPM_DIRECT.has(name)) continue;
    if (Object.hasOwn(scripts, name)) out.add(`${SCRIPT}${pkg}#${name}`);
  }
  return [...out].slice(0, MAX_SCRIPTS);
}

/** Todo lo que sostiene una nota: sus archivos y sus scripts. */
export function citedEvidence(text: string, base: string | null): string[] {
  return [...citedPaths(text, base), ...citedScripts(text, base)];
}

const isScript = (e: string) => e.startsWith(SCRIPT);
function splitScript(e: string): { pkg: string; name: string } {
  const body = e.slice(SCRIPT.length);
  const at = body.lastIndexOf("#");
  return { pkg: body.slice(0, at), name: body.slice(at + 1) };
}

// Los scripts de un package.json, releído solo si cambió (tamaño y fecha). `null` = no hay o no se lee.
const pkgs = new Map<string, { key: string; scripts: Record<string, unknown> | null }>();
function scriptsOf(pkg: string): Record<string, unknown> | null {
  let key: string;
  try {
    const st = statSync(pkg);
    key = `${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
  const c = pkgs.get(pkg);
  if (c?.key === key) return c.scripts;
  let scripts: Record<string, unknown> | null = null;
  try {
    const j = JSON.parse(readFileSync(pkg, "utf8"));
    scripts = j && typeof j.scripts === "object" && j.scripts ? j.scripts : {};
  } catch {
    scripts = null;
  }
  pkgs.set(pkg, { key, scripts });
  return scripts;
}

// Comprobar si existe un archivo (o un script) es barato, pero cada turno lo hace por varias notas: 30 s de memoria.
const seen = new Map<string, { at: number; ok: boolean }>();
export function exists(entry: string, now = Date.now()): boolean {
  const c = seen.get(entry);
  if (c && now - c.at < 30_000) return c.ok;
  let ok: boolean;
  if (isScript(entry)) {
    const { pkg, name } = splitScript(entry);
    const scripts = scriptsOf(pkg);
    ok = !!scripts && Object.hasOwn(scripts, name);
  } else ok = existsSync(entry);
  seen.set(entry, { at: now, ok });
  return ok;
}

/** Olvida lo que se sabía de qué existe (pruebas; o cuando algo acaba de borrarse a propósito). */
export function clearEvidenceCache() {
  seen.clear();
  pkgs.clear();
}

/** Lo de su evidencia que ya no existe (vacío = todo sigue ahí). */
export function missingEvidence(n: { evidence: string[] }): string[] {
  return n.evidence.filter((p) => !exists(p));
}

/** Cómo mostrar una ruta: relativa al proyecto si está dentro; si no, con `~` para tu carpeta. Un script,
 *  como `package.json › build`. */
export function showPath(path: string, base: string | null): string {
  if (isScript(path)) {
    const { pkg, name } = splitScript(path);
    return `${showPath(pkg, base)} › ${name}`;
  }
  if (base) {
    const r = relative(base, path);
    if (r && !r.startsWith("..") && !isAbsolute(r)) return r.replace(/\\/g, "/");
  }
  const home = homedir();
  return path.toLowerCase().startsWith(home.toLowerCase()) ? `~${path.slice(home.length).replace(/\\/g, "/")}` : path;
}
