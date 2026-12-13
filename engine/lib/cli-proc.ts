/**
 * Lanzar un CLI externo que hace la tarea (Codex CLI: engine/workers/codex-rpc.ts). Sin Pi: lo puede usar
 * cualquier trabajador.
 *
 * - `cliCommand`: un `.mjs`/`.ts` de pruebas va con Node; en Windows, el `codex.cmd` de npm se salta y se
 *   corre su `bin/<x>.js` con Node (sin cmd.exe de por medio, los argumentos con comillas llegan
 *   intactos); otro `.cmd`/`.bat`, por cmd con comillas.
 *
 * Lanzarlo y matarlo con todo lo que lance: `spawnTree`/`killTree` de process-tree.ts (los mismos de Claude
 * Code).
 */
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
