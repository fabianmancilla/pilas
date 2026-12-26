/** Conectores (servidores MCP): tipos y cómo se nombran. Puro; las llamadas están en api.ts. `node scripts/ui/conectores-ui-test.ts`. */

export type Connector = { name: string; kind: "web" | "local"; where: string; enabled: boolean; secrets: string[]; /** Solo en estos proyectos; sin él, en todos. */ projects?: string[] };
export type ConnectorTool = { name: string; title: string; about: string; readOnly: boolean };
export type ConnectorCheck = { name: string; state: "ok" | "auth" | "error" | "off"; signedIn?: boolean; tools: ConnectorTool[]; error?: string };
export type FoundConnector = { from: string; /** Allá solo vale en este proyecto. */ project?: string; folder?: string; name: string; where: string; why?: string };
export type NewConnector = { name: string; url?: string; token?: string; command?: string; env?: Record<string, string>; projects?: string[] };
type Place = { id: string; name: string; folder?: string | null };

/** `linear_equipo` → «Linear equipo». */
export const connectorLabel = (name: string) => {
  const t = name.replace(/[_-]+/g, " ").trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
};
/** `mcp__notas__crear-nota` (Claude Code) y `mcp__notas__crear_nota` (Pi) → «Notas: crear nota». */
export function connectorTool(tool: string): string | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  return m && `${connectorLabel(m[1])}: ${m[2].replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()}`;
}

/** Los nombres de los proyectos donde vale. */
export const whereNames = (projects: string[] | undefined, places: Place[]) => places.filter((p) => projects?.includes(p.id)).map((p) => p.name);
/** Dónde vale, dicho corto: un nombre largo no se corta, se cuenta (completo, en el `title`). */
export function whereLabel(projects: string[] | undefined, places: Place[]): string {
  if (!projects) return "En todos";
  const names = whereNames(projects, places);
  if (!names.length) return "En ninguno";
  return names.length > 1 ? `En ${names.length} proyectos` : names[0].length > 24 ? "En 1 proyecto" : `Solo en ${names[0]}`;
}
/** Marcar o quitar uno. «Todos» (null) y los proyectos se excluyen: elegir uno es «solo ahí». */
export const toggleWhere = (projects: string[] | undefined, id: string | null): string[] | undefined =>
  id === null ? undefined : !projects ? [id] : projects.includes(id) ? projects.filter((p) => p !== id) : [...projects, id];
/** El proyecto de Pilas que está en esa misma carpeta. */
export function projectAt(folder: string | undefined, places: Place[]): Place | undefined {
  const norm = (f: string) => {
    const p = f.replace(/\\/g, "/").replace(/\/+$/, "");
    return /^[A-Za-z]:/.test(p) ? p.toLowerCase() : p;
  };
  return folder ? places.find((p) => p.folder && norm(p.folder) === norm(folder)) : undefined;
}

/** «NOMBRE=valor», una por renglón. */
export function readEnv(text: string): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (const line of text.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) return `No entiendo «${line.slice(0, 40)}»: va NOMBRE=valor, una por renglón.`;
    out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}
