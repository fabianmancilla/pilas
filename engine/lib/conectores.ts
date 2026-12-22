/**
 * Conectores (servidores MCP): UNA lista para todos los que hacen tareas, `mcp.json` en la carpeta del agente.
 *
 * - Pi (GLM y los demás) la lee solo, con su cliente MCP y su inicio de sesión (`mcp-auth.json`).
 * - Claude Code los recibe por un puente (engine/workers/conector-mcp.ts, uno por conector) que usa ese mismo
 *   cliente y esa misma sesión: se conecta una vez y sirve para los dos, con las mismas herramientas y permisos.
 *
 * El cliente de Pi con su almacén de sesiones no es parte de lo que el paquete exporta: se importa por ruta del Pi
 * del motor (versión fija). `engine/scripts/conectores-test.ts` falla si cambia de lugar o de forma.
 */
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/** Los que Pilas usa para lo suyo: su nombre decide permisos (policy.ts), nadie más puede llamarse así. */
const RESERVED = new Set(["pilas", "escritorio"]);
/** Sin `__`, que separa servidor y herramienta en `mcp__servidor__herramienta`; sin `-`, que Pi cambia y Claude no. */
const NAME = /^[a-z0-9]+(_[a-z0-9]+)*$/;
export const validName = (n: string) => NAME.test(n) && n.length <= 32 && !RESERVED.has(n);

/** «Linear (equipo)» → `linear_equipo`. */
export function toName(text: string): string {
  const n = text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32)
    .replace(/_+$/, "");
  return RESERVED.has(n) ? `${n}_mcp` : n;
}

export type ServerConfig = Record<string, any> & { url?: string; command?: string; args?: string[]; env?: Record<string, string>; headers?: Record<string, string>; enabled?: boolean };
export type Entry = { name: string; config: ServerConfig; source: string };
type Tool = { name: string; title?: string; description?: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> };
/** `McpServerConnection` de Pi, lo que se usa de ella. */
export type Connection = {
  state: "connecting" | "connected" | "needs-auth" | "failed" | "disconnected" | "closed";
  error?: string;
  tools: Tool[];
  hasResources: boolean;
  instructions?: string;
  challenge?: unknown;
  oauthUrl?: string;
  oauthSettings(): unknown;
  getClient(): Promise<unknown>;
  reconnect(): Promise<void>;
  callTool(name: string, args: Record<string, unknown>, opts?: { signal?: AbortSignal; onProgress?: (p: any) => void }): Promise<Record<string, any>>;
  readResource(uri: string, opts?: { signal?: AbortSignal }): Promise<unknown>;
  allResources(opts?: { signal?: AbortSignal }): Promise<unknown[]>;
  allResourceTemplates(opts?: { signal?: AbortSignal }): Promise<unknown[]>;
  close(): Promise<void>;
};

/** Las piezas de MCP de Pi (por ruta: su paquete no las exporta). */
export async function piMcp() {
  const at = (rel: string) => new URL(`./extensions/mcp/${rel}`, import.meta.resolve("@earendil-works/pi-coding-agent")).href;
  const [runtime, config] = await Promise.all([import(at("runtime.js")), import(at("config.js"))]);
  return { ...runtime, ...config } as {
    McpServerConnection: new (o: Record<string, unknown>) => Connection;
    McpOAuthCredentialStore: new () => { forServer(name: string, url: string): unknown; remove(name: string, url: string): boolean; tokens(name: string, url: string): unknown };
    McpSignInCancelledError: new (...a: any[]) => Error;
    createDefaultTransport: unknown;
    signInMcpServer(o: Record<string, unknown>): Promise<void>;
    loadMcpConfig(o: { agentDir: string; cwd: string; projectTrusted: boolean }): { servers: Entry[]; errors: string[] };
    addMcpServerConfig(path: string, name: string, config: ServerConfig): boolean;
    removeMcpServerConfig(path: string, name: string): boolean;
  };
}

export const configPath = (agentDir: string) => join(agentDir, "mcp.json");

/** Los encendidos, solo sus nombres (sin cargar el cliente de Pi: esto corre en cada arranque de Claude Code). */
export function enabledNames(agentDir: string): string[] {
  try {
    const servers = JSON.parse(readFileSync(configPath(agentDir), "utf8")).mcpServers ?? {};
    return Object.keys(servers).filter((n) => validName(n) && servers[n]?.enabled !== false);
  } catch {
    return []; // sin archivo, o ilegible (Ajustes › Conectores dice por qué)
  }
}

export async function connect(entry: Entry, cwd: string, onTools: (c: Connection) => void = () => {}): Promise<Connection> {
  const pi = await piMcp();
  // La sesión (`mcp-auth.json`) sale de PI_CODING_AGENT_DIR.
  return new pi.McpServerConnection({ entry, cwd, createTransport: pi.createDefaultTransport, credentials: new pi.McpOAuthCredentialStore(), onTools });
}

/** Guarda o reemplaza uno. `deferred`: el modelo sabe que existe y pide sus herramientas cuando las necesita, igual
 *  que hace Claude Code; así ninguna conversación paga sus descripciones de entrada. */
export async function save(agentDir: string, name: string, config: ServerConfig) {
  if (!validName(name)) throw new Error(`«${name}» no sirve como nombre: usa minúsculas, números y _`);
  const pi = await piMcp();
  const path = configPath(agentDir);
  pi.addMcpServerConfig(path, name, { exposure: "deferred", ...config });
  protect(path);
}

/** Puede llevar llaves: solo tú lo lees (en Windows ya lo cubre la carpeta del usuario). */
export function protect(path: string) {
  if (process.platform !== "win32" && existsSync(path)) chmodSync(path, 0o600);
}

/** Un valor literal para `mcp.json`: Pi ejecuta lo que empieza con `!` y cambia `$NOMBRE` por la variable. */
export const literal = (v: string) => v.replace(/\$/g, "$$$$").replace(/^!/, "$!");

/** Un valor de la configuración de Claude Code o Cursor: ahí solo `${NOMBRE}` y `${NOMBRE:-otro}` son variables. */
export function fromClaude(v: string, env: NodeJS.ProcessEnv = process.env): string {
  return v
    .split(/(\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\})/)
    .map((part, i) => {
      if (i % 2 === 0) return i === 0 ? literal(part) : part.replace(/\$/g, "$$$$");
      const [, name, other] = /^\$\{([A-Za-z0-9_]+)(?::-([^}]*))?\}$/.exec(part)!;
      return other !== undefined && !env[name] ? other.replace(/\$/g, "$$$$") : `\${${name}}`;
    })
    .join("");
}

/** «npx -y "@x/y" --ruta 'a b'» → sus partes. Sin shell: ni variables ni `&&`. */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  let cur: string | null = null;
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && line[i + 1] === '"') cur += line[++i]; // las demás \\ son de una ruta de Windows
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur ??= "";
    } else if (/\s/.test(c)) {
      if (cur !== null) out.push(cur);
      cur = null;
    } else cur = (cur ?? "") + c;
  }
  if (quote) throw new Error("falta cerrar unas comillas");
  if (cur !== null) out.push(cur);
  return out;
}

/** Dónde se conecta, para enseñarlo: sin los parámetros de la dirección ni las llaves que vayan en el comando. */
export function shown(c: ServerConfig): string {
  const clean = (s: string) => s.replace(/(\/\/[^/:@\s]*):[^@\s]+@/g, "$1:•••@");
  if (c.url) return clean(c.url.replace(/[?#].*$/, ""));
  const secret = /(key|token|secret|password|passwd|pwd)$/i;
  return [c.command, ...(c.args ?? []).map((a, i, all) => (i > 0 && /^--?/.test(all[i - 1]) && secret.test(all[i - 1]) ? "•••" : a.replace(/^(--?[\w-]*(?:key|token|secret|password|passwd|pwd))=.+$/i, "$1=•••")))].map((s) => clean(String(s))).join(" ");
}

/** Una entrada de otro programa, como la guarda Pi. Si no sirve, por qué. */
export function convert(raw: any): ServerConfig | string {
  if (!raw || typeof raw !== "object") return "no se entiende";
  const map = (o: any) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, fromClaude(String(v))]));
  if (raw.type === "sse") return "usa SSE, una forma vieja de conectarse: busca su dirección nueva (suele terminar en /mcp)";
  if (typeof raw.url === "string") return { url: raw.url, ...(raw.headers ? { headers: map(raw.headers) } : {}) };
  if (typeof raw.command === "string") return { command: raw.command, ...(raw.args?.length ? { args: raw.args.map(String) } : {}), ...(raw.env && Object.keys(raw.env).length ? { env: map(raw.env) } : {}) };
  return "no dice a dónde conectarse";
}

/** Los que ya tienes en Claude Code, Claude Desktop y Cursor. Solo se leen, y solo al pedirlo. */
export function others(home = homedir(), platform = process.platform): { from: string; project?: string; name: string; raw: any }[] {
  const desktop = platform === "darwin" ? join(home, "Library/Application Support/Claude") : join(process.env.APPDATA ?? join(home, "AppData/Roaming"), "Claude");
  const read = (path: string) => {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return {};
    }
  };
  const claude = read(join(home, ".claude.json"));
  // Los de un solo proyecto, al final: aquí valdrían en todos, y eso se dice (Connectors.tsx).
  const sources: [string, any, string?][] = [
    ["Claude Code", claude.mcpServers],
    ["Claude Desktop", read(join(desktop, "claude_desktop_config.json")).mcpServers],
    ["Cursor", read(join(home, ".cursor/mcp.json")).mcpServers],
    ...Object.entries(claude.projects ?? {}).map(([dir, p]: [string, any]): [string, any, string] => ["Claude Code", p?.mcpServers, basename(dir)]),
  ];
  const seen = new Set<string>();
  return sources.flatMap(([from, servers, project]) =>
    Object.entries(servers ?? {}).flatMap(([name, raw]) => {
      const id = toName(name);
      if (!id || seen.has(id)) return [];
      seen.add(id);
      return [{ from, ...(project ? { project } : {}), name: id, raw }];
    }),
  );
}
