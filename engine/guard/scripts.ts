/**
 * Los scripts que ejecuta un comando (lib/policy.ts › scriptPaths), leídos para que la política revise su
 * contenido: hasta 64 KB de cada uno. Lo que no existe o no se puede leer se ignora (el comando se juzga como
 * antes). Lo usan el guardián de Pi (guard/index.ts) y, con los scripts de los skills, Claude Code
 * (workers/claude-rpc.ts).
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { builtinScript, scriptPaths } from "../lib/policy.ts";
import { BUILTIN_SKILLS } from "../lib/skills-turn.ts";
import { resolveLikePi } from "./files.ts";

export type ScriptText = { path: string; text: string };

export function readScripts(command: string, tool: string, cwd: string): ScriptText[] {
  const out: ScriptText[] = [];
  for (const p of scriptPaths(command, tool === "powershell" ? "powershell" : "bash")) {
    try {
      const abs = resolveLikePi(p, cwd);
      if (builtinScript(realpathSync.native(abs), BUILTIN_SKILLS)) continue; // parte de Pilas (policy.ts)
      const st = statSync(abs);
      if (st.isFile() && st.size <= 1_000_000) out.push({ path: abs, text: readFileSync(abs, "utf8").slice(0, 64_000) });
    } catch {
      /* no existe o no se puede leer */
    }
  }
  return out;
}
