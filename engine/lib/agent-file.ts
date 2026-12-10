/**
 * Definiciones de agentes (los `.md` de pi-subagents) vistas desde el guardián: dado el tipo de un
 * subagente y su carpeta, qué permiso le puso Pilas (`pilas_permisos: mirar | editar | todo`).
 *
 * Busca como pi-subagents (gana el primero): `<proyecto>/.pi/agents`, `<proyecto>/.agents/agents` y
 * `<carpeta del agente>/agents`. El tipo es el `name:` del frontmatter o, si falta, el nombre del archivo.
 * Sin archivo o sin la clave → `null` (el agente sigue el modo de permisos de la tarea).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

export type AgentPerm = "mirar" | "editar" | "todo";

/** Frontmatter `clave: valor` de un `.md` (solo lo plano; listas y comillas como texto). */
export function frontmatter(text: string): Record<string, string> {
  const t = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(t);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v.startsWith('"') && v.endsWith('"')) {
      try {
        v = JSON.parse(v);
      } catch {
        v = v.slice(1, -1);
      }
    } else if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1).replace(/''/g, "'");
    out[kv[1]] = v;
  }
  return out;
}

const cache = new Map<string, { at: number; perm: AgentPerm | null }>();

/** El permiso de un tipo de agente (con caché de 5 s: los subagentes llaman en cada herramienta). */
export function agentPerm(type: string, projectRoot: string, agentDir: string): AgentPerm | null {
  const key = `${type}\n${projectRoot}\n${agentDir}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 5000) return hit.perm;
  let perm: AgentPerm | null = null;
  for (const dir of [join(projectRoot, ".pi", "agents"), join(projectRoot, ".agents", "agents"), join(agentDir, "agents")]) {
    if (!existsSync(dir)) continue;
    let found = false;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".md")) continue;
      const path = join(dir, f);
      try {
        if (!statSync(path).isFile()) continue;
        const fm = frontmatter(readFileSync(path, "utf8"));
        if ((fm.name || basename(f, ".md")) !== type) continue;
        const p = fm.pilas_permisos;
        perm = p === "mirar" || p === "editar" || p === "todo" ? p : null;
        found = true;
        break;
      } catch {
        /* ilegible: se ignora */
      }
    }
    if (found) break;
  }
  cache.set(key, { at: Date.now(), perm });
  return perm;
}

/** Tipo de un subagente a partir del nombre de su sesión (`Explore#1a2b3c4d` → `Explore`). */
export function agentTypeOf(sessionName: string | undefined): string | null {
  if (!sessionName) return null;
  const i = sessionName.lastIndexOf("#");
  return i > 0 ? sessionName.slice(0, i) : null;
}
