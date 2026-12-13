/**
 * Lanzar y matar un CLI externo que hace la tarea (Codex CLI: engine/workers/codex-rpc.ts). Sin Pi: lo
 * puede usar cualquier trabajador.
 *
 * - `cliCommand`: un `.mjs`/`.ts` de pruebas va con Node; en Windows, el `codex.cmd` de npm se salta y se
 *   corre su `bin/<x>.js` con Node (sin cmd.exe de por medio, los argumentos con comillas llegan
 *   intactos); otro `.cmd`/`.bat`, por cmd con comillas.
 * - `killTree`: mata el proceso Y lo que haya lanzado (los comandos del agente). En Windows,
 *   `taskkill /T /F`. En Unix se recorre el árbol con `ps` (pid → hijos) y se manda SIGTERM a todos y,
 *   si no salen, SIGKILL: el CLI queda en el grupo de procesos del trabajador (Rust lo crea con
 *   `platform::prepare`), así que si Pilas suelta al trabajador de golpe, `killpg` también se lo lleva.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export type CliCommand = { bin: string; argv: string[]; shell: boolean };

/** Cómo lanzar `bin` con `args`. `npmPackage`: el paquete de npm del CLI (p. ej. `@openai/codex`). */
export function cliCommand(bin: string, args: string[], npmPackage?: string, platform: NodeJS.Platform = process.platform): CliCommand {
  if (/\.(m?js|ts)$/i.test(bin)) return { bin: process.execPath, argv: [bin, ...args], shell: false };
  if (/\.(cmd|bat)$/i.test(bin)) {
    // El shim de npm (`%APPDATA%\npm\codex.cmd`) solo corre `node <prefijo>\node_modules\<paquete>\bin\<x>.js`.
    if (npmPackage) {
      const js = npmEntry(dirname(bin), npmPackage, bin.replace(/^.*[\\/]/, "").replace(/\.(cmd|bat)$/i, ""));
      if (js) return { bin: process.execPath, argv: [js, ...args], shell: false };
    }
    const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
    return { bin: q(bin), argv: args.map(q), shell: platform === "win32" };
  }
  return { bin, argv: args, shell: false };
}

/** `<prefijo>/node_modules/<paquete>/bin/<nombre>.js` (o `.mjs`) si existe. */
function npmEntry(prefix: string, pkg: string, name: string): string | undefined {
  const base = join(prefix, "node_modules", ...pkg.split("/"), "bin");
  for (const f of [`${name}.js`, `${name}.mjs`]) {
    const p = join(base, f);
    if (existsSync(p)) return p;
  }
  return undefined;
}

/** Los descendientes de `pid` (hijos, nietos…) según `ps`; vacío si no se pudo leer. */
export function descendants(pid: number): number[] {
  const r = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid="], { encoding: "utf8" });
  if (r.status !== 0 || !r.stdout) return [];
  const kids = new Map<number, number[]>();
  for (const line of r.stdout.split("\n")) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (!Number.isFinite(p) || !Number.isFinite(pp)) continue;
    const list = kids.get(pp) ?? [];
    list.push(p);
    kids.set(pp, list);
  }
  const out: number[] = [];
  const queue = [pid];
  while (queue.length) {
    for (const k of kids.get(queue.shift()!) ?? []) {
      if (k === process.pid || out.includes(k)) continue;
      out.push(k);
      queue.push(k);
    }
  }
  return out;
}

const signal = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(pid, sig);
  } catch {
    /* ya no existe */
  }
};

/** Mata `c` y todo lo que lanzó. `graceMs`: cuánto esperar entre SIGTERM y SIGKILL (Unix). */
export function killTree(c: ChildProcess | undefined, graceMs = 2000) {
  if (!c || c.exitCode !== null || c.signalCode !== null || c.pid === undefined) return;
  const pid = c.pid;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }).on("error", () => undefined);
    return;
  }
  // Los descendientes se leen ANTES de matar al padre (después quedarían huérfanos, colgados de init).
  const tree = [pid, ...descendants(pid)];
  for (const p of tree) signal(p, "SIGTERM");
  setTimeout(() => {
    for (const p of [...tree, ...descendants(pid)]) signal(p, "SIGKILL");
  }, graceMs).unref();
}
