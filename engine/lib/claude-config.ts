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

/**
 * Las instrucciones que se quedan de las que cargó Pi (`contextFiles`): las del proyecto, con las mismas carpetas que
 * Claude Code, y las de Pilas (`agentDir`). Pi sube hasta la raíz del disco: sin esto, el `CLAUDE.md` de tu carpeta
 * personal entraba en todos los proyectos con GLM y los modelos locales.
 */
export function projectContextFiles<F extends { path: string }>(files: F[], cwd: string, agentDir: string, home = homedir()): F[] {
  const norm = (p: string) => (sep === "\\" ? resolve(p).toLowerCase() : resolve(p));
  const mine = new Set([agentDir, ...claudeMdDirs(cwd, home)].map(norm));
  return files.filter((f) => mine.has(norm(dirname(f.path))));
}

/** Argumentos y variables para lanzar Claude Code sin la configuración personal del usuario. */
export function claudeIsolation(cwd: string, home = homedir()): { args: string[]; env: Record<string, string> } {
  // `--strict-mcp-config`: solo los conectores de Pilas. Sin ella entran los de tu cuenta de claude.ai, en todos los
  // proyectos y nada más con Claude (Ajustes › Conectores es la única lista: engine/lib/conectores.ts).
  const args = ["--setting-sources", "", "--strict-mcp-config"];
  for (const d of claudeMdDirs(cwd, home)) args.push("--add-dir", d);
  return { args, env: { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" } };
}
