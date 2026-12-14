/**
 * Pilas · qué configuración de Claude Code carga cuando Pilas lo lanza (el trabajador claude-rpc.ts y la
 * herramienta `claude_code`).
 *
 * Decisión de Fabian (14-dic-2026): nada de la configuración personal de quien usa Pilas — ni `~/.claude`
 * (hooks, permisos, skills, MCP, plugins) ni un `CLAUDE.md` de su carpeta personal o de carpetas arriba
 * del proyecto —, pero sí el `CLAUDE.md` del proyecto en que trabaja.
 *
 * Cómo (comprobado con Claude Code 2.1.319 real, palabras testigo que el modelo no podía adivinar):
 * - `--setting-sources ""`: ninguna fuente de ajustes. Ni los del usuario ni los `.claude/settings*.json`
 *   del repositorio (que podrían traer hooks que corren sin pasar por los permisos de Pilas). Con la
 *   fuente `project` el `CLAUDE.md` del proyecto sí entra, pero también los de TODAS las carpetas de
 *   arriba (incluido `~/CLAUDE.md`) y los hooks del repo: por eso no se usa.
 * - `--add-dir <carpeta>` + `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1`: carga el `CLAUDE.md` de cada
 *   carpeta que se le da, sin subir a las de arriba. Se le dan de la raíz del proyecto a `cwd`.
 * Lo que trae Claude Code de fábrica (sus skills y agentes integrados) sigue igual, y la sesión con la
 * cuenta del usuario también (no vive en los ajustes).
 */
import { homedir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import { projectRoot } from "./project.ts";

/** Carpetas cuyo `CLAUDE.md` se carga: de la raíz del proyecto a `cwd`, nunca la carpeta personal. */
export function claudeMdDirs(cwd: string, home = homedir()): string[] {
  const here = resolve(cwd);
  const root = projectRoot(here);
  const dirs: string[] = [];
  const rel = relative(root, here);
  // `cwd` fuera de la raíz (no debería pasar): solo `cwd`.
  if (rel.startsWith("..") || resolve(root, rel) !== here) dirs.push(here);
  else {
    for (let d = here; ; d = dirname(d)) {
      dirs.unshift(d);
      if (d === root || dirname(d) === d) break;
    }
  }
  const h = resolve(home);
  const norm = (p: string) => (sep === "\\" ? p.toLowerCase() : p);
  return dirs.filter((d) => norm(d) !== norm(h));
}

/** Argumentos y variables para lanzar Claude Code sin la configuración personal del usuario. */
export function claudeIsolation(cwd: string, home = homedir()): { args: string[]; env: Record<string, string> } {
  const args = ["--setting-sources", ""];
  for (const d of claudeMdDirs(cwd, home)) args.push("--add-dir", d);
  return { args, env: { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" } };
}
