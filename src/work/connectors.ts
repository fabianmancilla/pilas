/** Conectores (servidores MCP): tipos y cómo se nombran. Puro; las llamadas están en api.ts. `node scripts/ui/conectores-ui-test.ts`. */

export type Connector = { name: string; kind: "web" | "local"; where: string; enabled: boolean; secrets: string[] };
export type ConnectorTool = { name: string; title: string; about: string; readOnly: boolean };
export type ConnectorCheck = { name: string; state: "ok" | "auth" | "error" | "off"; signedIn?: boolean; tools: ConnectorTool[]; error?: string };
export type FoundConnector = { from: string; /** Allá solo vale en este proyecto. */ project?: string; name: string; where: string; why?: string };
export type NewConnector = { name: string; url?: string; token?: string; command?: string; env?: Record<string, string> };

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
