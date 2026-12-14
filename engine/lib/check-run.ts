/**
 * Revisión tras editar: correr el comando, guardar la línea base y que no corran dos a la vez.
 *
 * - Procesos con `spawnTree`/`killTree` (process-tree.ts): al vencer el tiempo muere el árbol entero y,
 *   si Pi muere, el vigía se lleva lo que quedara (Windows: Job Object de Pilas + `taskkill /T`).
 * - Base por proyecto FUERA del repo: `<PILAS_HOME o ~/.pilas>/checks/<hash>.json`; registro en
 *   `checks/check.log` (por qué no se avisó: comando que falló, tiempo vencido, base creada).
 * - Una corrida a la vez por proyecto: en el proceso, un turno compartido por todas las sesiones
 *   (globalThis); entre procesos (dos conversaciones de Pilas en el mismo repo), un candado
 *   `<hash>.lock`. Si piden otra mientras corre, se repite al terminar (máximo 3 vueltas seguidas).
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readJsonFile, writeFileAtomic } from "./json-file.ts";
import { pilasDir } from "./pilas-home.ts";
import { killTree, spawnTree } from "./process-tree.ts";
import { checkKey, compareWithBase, parseOutput, sameCounts, type Check, type CheckError, type Command, type Counts } from "./check-core.ts";

export const MAX_ROUNDS = 3;
const MAX_OUTPUT = 4 * 1024 * 1024;
const LOCK_STALE_MS = 15 * 60_000;
const LOG_MAX = 512 * 1024;

export type RunResult = { code: number | null; output: string; timedOut: boolean; spawnError?: string; ms: number };
export type Outcome =
  | { kind: "ok"; fresh: CheckError[]; total: number; created: boolean; ms: number }
  | { kind: "failed" | "timeout" | "busy"; detail: string; ms: number };

export const checksDir = () => join(pilasDir(), "checks");
const hash = (key: string) => createHash("sha1").update(key).digest("hex").slice(0, 16);
export const baseFile = (c: Check) => join(checksDir(), `${hash(checkKey(c))}.json`);

type BaseFile = { v: 1; root: string; cwd: string; command: string; updatedAt: string; counts: Counts };

export function readBase(c: Check): Counts | undefined {
  const b = readJsonFile<BaseFile | null>(baseFile(c), null);
  return b && b.v === 1 && b.counts && typeof b.counts === "object" ? b.counts : undefined;
}

function writeBase(c: Check, counts: Counts) {
  const body: BaseFile = { v: 1, root: c.root, cwd: c.cwd, command: c.display, updatedAt: new Date().toISOString(), counts };
  writeFileAtomic(baseFile(c), JSON.stringify(body, null, 1));
}

export function log(line: string) {
  try {
    const dir = checksDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "check.log");
    try {
      if (statSync(file).size > LOG_MAX) renameSync(file, `${file}.1`);
    } catch {
      /* aún no existe */
    }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch {
    /* sin disco: el registro no es esencial */
  }
}

/** Corre un comando con tiempo límite; al vencer mata el árbol. Nunca rechaza. */
export function runCommand(cmd: Command, cwd: string, timeoutMs: number): Promise<RunResult> {
  const t0 = Date.now();
  return new Promise((resolveRun) => {
    let output = "";
    let timedOut = false;
    let done = false;
    const finish = (r: Omit<RunResult, "ms" | "output" | "timedOut">) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(hard);
      resolveRun({ ...r, output, timedOut, ms: Date.now() - t0 });
    };
    let child: ReturnType<typeof spawnTree>;
    try {
      child = spawnTree(cmd.bin, cmd.args, {
        cwd,
        shell: cmd.shell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CARGO_TERM_COLOR: "never" },
      });
    } catch (e) {
      resolveRun({ code: null, output: "", timedOut: false, spawnError: e instanceof Error ? e.message : String(e), ms: 0 });
      return;
    }
    const add = (d: Buffer) => {
      if (output.length < MAX_OUTPUT) output += d.toString("utf8");
    };
    child.stdout?.on("data", add);
    child.stderr?.on("data", add);
    let hard: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // Si un nieto deja abiertas las tuberías, no esperar para siempre.
      hard = setTimeout(() => finish({ code: null }), 5_000);
    }, timeoutMs);
    child.on("error", (e) => finish({ code: null, spawnError: e.message }));
    child.on("close", (code) => finish({ code }));
  });
}

/** Corre la revisión (todas sus partes) y la compara contra la base, que actualiza. */
export async function runCheck(c: Check): Promise<Outcome> {
  const t0 = Date.now();
  let output = "";
  let anyFailed = false;
  for (const cmd of c.commands) {
    const r = await runCommand(cmd, c.cwd, c.timeoutMs);
    if (r.timedOut) return { kind: "timeout", detail: `venció a los ${Math.round(c.timeoutMs / 1000)} s`, ms: Date.now() - t0 };
    if (r.spawnError) return { kind: "failed", detail: `no arrancó: ${r.spawnError}`, ms: Date.now() - t0 };
    output += `${r.output}\n`;
    if (r.code !== 0) anyFailed = true;
  }
  const errors = parseOutput(c.kind, output, c.cwd);
  // Falló pero sin errores reconocibles: no es de tipos (script que no existe, falta node_modules…).
  if (anyFailed && !errors.length) {
    const tail = output.trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 300);
    return { kind: "failed", detail: `salió con error sin errores reconocibles: ${tail}`, ms: Date.now() - t0 };
  }
  const base = readBase(c);
  const { fresh, next, created } = compareWithBase(base, errors);
  if (!sameCounts(base, next)) writeBase(c, next);
  return { kind: "ok", fresh, total: errors.length, created, ms: Date.now() - t0 };
}

// ---------- una a la vez ----------

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
};

/** Candado entre procesos (carpeta creada de forma atómica con el pid dentro). */
async function acquireLock(c: Check, maxWaitMs: number): Promise<(() => void) | undefined> {
  const dir = join(checksDir(), `${hash(checkKey(c))}.lock`);
  mkdirSync(checksDir(), { recursive: true });
  const until = Date.now() + maxWaitMs;
  for (;;) {
    try {
      mkdirSync(dir);
      writeFileSync(join(dir, "owner"), String(process.pid), "utf8");
      return () => rmSync(dir, { recursive: true, force: true });
    } catch (e: any) {
      if (e?.code !== "EEXIST") return undefined;
    }
    // ¿De un proceso que murió o de hace mucho? Se quita.
    try {
      const pid = Number(readFileSync(join(dir, "owner"), "utf8"));
      const age = Date.now() - statSync(dir).mtimeMs;
      if ((pid > 0 && pid !== process.pid && !alive(pid)) || age > LOCK_STALE_MS) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
    } catch {
      /* recién creado, aún sin owner */
    }
    if (Date.now() > until) return undefined;
    await new Promise((r) => setTimeout(r, 500));
  }
}

type Slot = { running: boolean; waiting: Array<(o: Outcome) => void> };
const SLOTS = Symbol.for("pilas.check.slots");

/**
 * Pide una revisión que empiece DESPUÉS de esta llamada. Si ya corre una del mismo proyecto, se anota
 * y la siguiente vuelta la atiende (todas las que se anotaron mientras tanto comparten esa vuelta).
 */
export function requestCheck(c: Check, run: (c: Check) => Promise<Outcome> = runCheck): Promise<Outcome> {
  const g = globalThis as Record<symbol, Map<string, Slot> | undefined>;
  const slots = (g[SLOTS] ??= new Map());
  const key = checkKey(c);
  let slot = slots.get(key);
  if (!slot) slots.set(key, (slot = { running: false, waiting: [] }));
  const s = slot;
  const p = new Promise<Outcome>((res) => s.waiting.push(res));
  if (!s.running) void loop(c, s, run).finally(() => slots.get(key) === s && !s.running && !s.waiting.length && slots.delete(key));
  return p;
}

async function loop(c: Check, s: Slot, run: (c: Check) => Promise<Outcome>) {
  s.running = true;
  let last: Outcome | undefined;
  try {
    for (let round = 0; s.waiting.length && round < MAX_ROUNDS; round++) {
      const batch = s.waiting.splice(0);
      const release = await acquireLock(c, c.timeoutMs * 2 + 30_000);
      if (!release) {
        last = { kind: "busy", detail: "otro proceso tiene el candado de este proyecto", ms: 0 };
      } else {
        try {
          last = await run(c);
        } catch (e) {
          last = { kind: "failed", detail: e instanceof Error ? e.message : String(e), ms: 0 };
        } finally {
          release();
        }
      }
      for (const res of batch) res(last);
    }
    // Más de MAX_ROUNDS seguidas: quienes quedaron reciben la última (la siguiente edición pedirá otra).
    if (s.waiting.length && last) for (const res of s.waiting.splice(0)) res(last);
  } finally {
    s.running = false;
  }
}
