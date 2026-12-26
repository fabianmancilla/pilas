/**
 * Claude Code dentro de Pilas: el servidor local al que llaman sus hooks (engine/guard/claude-hook.mjs).
 * Lo usan la herramienta `claude_code` (engine/extensions/claude-code.ts) y Claude Code como quien hace
 * la tarea (engine/workers/claude-rpc.ts).
 *
 * - Cola de cambios (F2.7): antes de cada Edit/Write se toma el turno del archivo (nada se empalma con
 *   otras tareas) y después el cambio va al diario con sus copias (Resultados, deshacer).
 * - Permisos (solo el trabajador, `gate`): CADA herramienta pasa antes por `gate`, que decide como el
 *   guardián de Pi (permitir, negar con motivo o preguntarte). Si Pilas no responde, el hook niega.
 * - Herramientas de Pilas (solo el trabajador): Claude Code lanza el servidor MCP
 *   engine/workers/pilas-subagent-mcp.mjs (`--mcp-config`), que pide aquí cada subagente (`subagent`) y cada
 *   llamada a la memoria (`tools`) y espera su resultado; si la petición se corta (Claude la canceló o se
 *   cerró), se avisa con `signal`.
 */
import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fileKey, lineDelta, saveCopy, sha } from "../guard/files.ts";
import { goneWith } from "./guard-runtime.ts";
import { ASK_WAIT_S } from "./policy.ts";
import { acquireTurn, releaseTurn } from "./turns.ts";

export const HOOK = fileURLToPath(new URL("../guard/claude-hook.mjs", import.meta.url));
export const CONNECTOR_MCP = fileURLToPath(new URL("../workers/conector-mcp.ts", import.meta.url));
export const SUBAGENT_MCP = fileURLToPath(new URL("../workers/pilas-subagent-mcp.mjs", import.meta.url));
/** Herramientas de Claude Code que cambian archivos. */
export const WRITE_TOOLS = "Edit|Write|MultiEdit|NotebookEdit";
const isWrite = (tool: string) => WRITE_TOOLS.split("|").includes(tool);

type Pending = { abs: string; key: string; lease?: string; before: Buffer | null; tool: string };
/** Lo que decide `gate` sobre una herramienta (hook PreToolUse de Claude Code, tal cual). */
export type GateEvent = { tool_name: string; tool_input: Record<string, any>; tool_use_id?: string; cwd?: string };
/** `readOnly`: herramienta de un conector que dice que solo lee (Pi le pasa lo mismo al guardián). */
export type Gate = (ev: GateEvent, gone?: AbortSignal, hints?: { readOnly?: boolean }) => Promise<{ allow: true } | { allow: false; reason: string }>;
/** Un pedido de subagente (servidor MCP) → su resultado para Claude. */
export type SubagentRequest = { description?: unknown; task?: unknown; model?: unknown; toolUseId?: unknown };
export type SubagentHandler = (req: SubagentRequest, signal: AbortSignal) => Promise<{ text: string; isError: boolean }>;
/** Herramientas propias de Pilas (la memoria), con el esquema que ve Pi, y quién las corre. */
export type PilasTools = { specs: Array<{ name: string; description: string; inputSchema: unknown }>; run: (name: string, args: unknown, gone?: AbortSignal) => Promise<{ text: string; isError?: boolean }> };
/** Conectores de Pilas (conectores.ts) para este proceso, y qué hacer si uno no se conecta. */
export type Connectors = { agentDir: string; names: string[]; onProblem: (name: string, kind: "auth" | "error", detail: string) => void };
type Opts = { changes?: boolean; gate?: Gate; subagent?: { handler: SubagentHandler; models: unknown[] }; tools?: PilasTools; connectors?: Connectors };
/** Claude Code cambia lo raro de los nombres por `_` y deja `-`; aquí da igual cuál. */
const sameTool = (n: string) => n.replace(/[^A-Za-z0-9_]/g, "_");

/** Cambios (y, con `gate`, permisos) de un proceso de Claude Code. */
export class ClaudeChanges {
  private server?: Server;
  private readonly token = randomUUID();
  private readonly pending = new Map<string, Pending>();
  private settingsFile?: string;
  private mcpFile?: string;
  private url?: string;
  /** Las herramientas de los conectores que solo leen, por servidor (lo cuenta su puente). */
  private readonly readOnly = new Map<string, Set<string>>();
  /** Cambios que anotó (para el reporte). */
  count = 0;
  private readonly cwd: string;
  private readonly signal?: AbortSignal;
  private readonly opts: Opts;

  // Sin «parameter properties»: este archivo también corre con Node directo (TS que solo se borra).
  constructor(cwd: string, signal?: AbortSignal, opts: Opts = { changes: true }) {
    this.cwd = cwd;
    this.signal = signal;
    this.opts = opts;
  }

  /** Arranca el servidor local y devuelve los argumentos extra para `claude`. */
  async start(): Promise<string[]> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((ok) => this.server!.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/${this.token}`;
    const cmd = (phase: string) => `"${process.execPath.replace(/\\/g, "/")}" "${HOOK.replace(/\\/g, "/")}" ${phase}`;
    const pre = this.opts.gate
      ? [{ matcher: "*", hooks: [{ type: "command", command: cmd("gate"), timeout: ASK_WAIT_S }] }]
      : [{ matcher: WRITE_TOOLS, hooks: [{ type: "command", command: cmd("pre"), timeout: 150 }] }];
    const settings = {
      // Un skill no corre comandos al cargarse (`!`…``): eso no pasaría por los permisos de Pilas.
      disableSkillShellExecution: true,
      hooks: {
        PreToolUse: pre,
        ...(this.opts.changes !== false ? { PostToolUse: [{ matcher: WRITE_TOOLS, hooks: [{ type: "command", command: cmd("post"), timeout: 60 }] }] } : {}),
      },
    };
    this.settingsFile = join(tmpdir(), `pilas-claude-${process.pid}-${this.token.slice(0, 8)}.json`);
    await writeFile(this.settingsFile, JSON.stringify(settings));
    const { subagent, tools, connectors } = this.opts;
    if (!subagent && !tools && !connectors?.names.length) return ["--settings", this.settingsFile];
    // Sin shell (rutas con espacios en Windows y macOS): lo de Pilas y un puente por conector.
    const node = (args: string[], env: Record<string, string>) => ({ type: "stdio", command: process.execPath, args, env: { PILAS_CC_URL: this.url!, ...env } });
    const mcp = {
      mcpServers: {
        ...(subagent || tools
          ? { pilas: node([SUBAGENT_MCP], { ...(subagent ? { PILAS_SUBAGENT_MODELS: JSON.stringify(subagent.models) } : {}), ...(tools ? { PILAS_TOOLS: JSON.stringify(tools.specs) } : {}) }) }
          : {}),
        ...Object.fromEntries((connectors?.names ?? []).map((n) => [n, node([CONNECTOR_MCP, n], { PI_CODING_AGENT_DIR: connectors!.agentDir })])),
      },
    };
    this.mcpFile = join(tmpdir(), `pilas-claude-mcp-${process.pid}-${this.token.slice(0, 8)}.json`);
    await writeFile(this.mcpFile, JSON.stringify(mcp));
    return ["--settings", this.settingsFile, "--mcp-config", this.mcpFile];
  }

  env(): Record<string, string> {
    return this.url ? { PILAS_CC_URL: this.url } : {};
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const prefix = `/${this.token}/`;
    if (req.method !== "POST" || !req.url?.startsWith(prefix)) {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    let out: Record<string, unknown> = {};
    const phase = req.url.slice(prefix.length);
    if (phase === "subagente") {
      await this.subagent(body, res);
      return;
    }
    try {
      const ev = JSON.parse(body);
      if (phase === "conector") this.connector(ev);
      else if (phase === "herramienta") out = await this.tool(ev, goneWith(res));
      else out = phase === "gate" ? await this.gate(ev, goneWith(res)) : phase === "pre" ? await this.pre(ev) : await this.post(ev);
    } catch (e) {
      // `gate` que falla niega (el hook también niega si no le llega respuesta); `pre`/`post` no frenan.
      if (phase === "gate") out = { decision: "deny", reason: `Pilas no pudo revisar esta acción (${e instanceof Error ? e.message : e}).` };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  }

  /** Una llamada a una herramienta de Pilas (ya pasó por `gate`). */
  private async tool(ev: any, gone: AbortSignal): Promise<Record<string, unknown>> {
    try {
      if (!this.opts.tools?.specs.some((t) => t.name === ev?.name)) throw new Error(`no existe «${ev?.name}»`);
      return await this.opts.tools.run(String(ev.name), ev.args ?? {}, gone);
    } catch (e) {
      return { text: `Pilas no pudo hacerlo (${e instanceof Error ? e.message : e}).`, isError: true };
    }
  }

  /** Lo que cuenta el puente de un conector: qué herramientas solo leen, o por qué no se conectó. */
  private connector(ev: any) {
    const c = this.opts.connectors;
    const server = String(ev?.server ?? "");
    if (!c?.names.includes(server)) return;
    if (Array.isArray(ev.tools)) this.readOnly.set(server, new Set(ev.tools.filter((t: any) => t?.readOnly === true).map((t: any) => sameTool(String(t.name)))));
    else if (ev.problem) c.onProblem(server, ev.problem === "auth" ? "auth" : "error", String(ev.detail ?? ""));
  }

  private hints(tool: string): { readOnly?: boolean } | undefined {
    const m = /^mcp__(.+?)__(.+)$/.exec(tool);
    return m && this.readOnly.get(m[1])?.has(sameTool(m[2])) ? { readOnly: true } : undefined;
  }

  /** «Subagente de Pilas»: corre mientras la petición siga abierta (si se corta, se detiene). */
  private async subagent(body: string, res: ServerResponse) {
    const stop = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) stop.abort();
    });
    let out: { text: string; isError: boolean };
    try {
      if (!this.opts.subagent) throw new Error("este proceso no lanza subagentes");
      out = await this.opts.subagent.handler(JSON.parse(body), stop.signal);
    } catch (e) {
      out = { text: `Pilas no pudo lanzar el subagente (${e instanceof Error ? e.message : e}).`, isError: true };
    }
    if (!res.destroyed) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  }

  /** Trabajador: permiso de CUALQUIER herramienta y, si escribe, el turno del archivo. */
  private async gate(ev: any, gone: AbortSignal): Promise<Record<string, unknown>> {
    const verdict = await this.opts.gate!(ev, gone, this.hints(String(ev?.tool_name ?? "")));
    if (!verdict.allow) return { decision: "deny", reason: verdict.reason };
    if (this.opts.changes !== false && isWrite(String(ev?.tool_name ?? ""))) {
      const r = await this.pre(ev);
      if (typeof r.block === "string") return { decision: "deny", reason: r.block };
    }
    return { decision: "allow" };
  }

  private target(ev: any): string | null {
    const p = ev?.tool_input?.file_path ?? ev?.tool_input?.notebook_path;
    if (typeof p !== "string" || !p) return null;
    return isAbsolute(p) ? p : resolve(typeof ev.cwd === "string" ? ev.cwd : this.cwd, p);
  }

  /** Antes de escribir: el turno del archivo y su contenido de antes. Lo pendiente de OTRAS
   *  herramientas no se toca aquí: con subagentes en paralelo puede que aún no escribieron. */
  private async pre(ev: any): Promise<Record<string, unknown>> {
    const abs = this.target(ev);
    if (!abs) return {};
    const key = await fileKey(abs);
    const turn = await acquireTurn(`file:${key}`, "claude_code", this.signal);
    if ("aborted" in turn) return { block: "Se canceló mientras esperaba el archivo." };
    const before = await readFile(abs).catch(() => null);
    this.pending.set(String(ev.tool_use_id ?? abs), { abs, key, lease: "lease" in turn ? turn.lease : undefined, before, tool: String(ev.tool_name ?? "") });
    return {};
  }

  /** Después de escribir: el cambio al diario (con copias) y el turno se suelta. */
  private async post(ev: any): Promise<Record<string, unknown>> {
    const id = ev?.tool_use_id && this.pending.has(String(ev.tool_use_id)) ? String(ev.tool_use_id) : this.target(ev);
    const p = id ? this.pending.get(id) : undefined;
    if (!p || !id) return {};
    this.pending.delete(id);
    await this.settle(p);
    return {};
  }

  private async settle(p: Pending) {
    let change: Record<string, unknown> | undefined;
    try {
      const after = await readFile(p.abs).catch(() => null);
      if (after && !(p.before && after.equals(p.before))) {
        const dir = process.env.PILAS_CHANGES_DIR || undefined;
        if (p.before) await saveCopy(dir, sha(p.before), p.before);
        const h = sha(after);
        await saveCopy(dir, h, after);
        const { added, removed } = lineDelta(p.before?.toString("utf-8") ?? "", after.toString("utf-8"));
        change = { path: p.abs, key: p.key, tool: "claude_code", before: p.before ? sha(p.before) : null, after: h, added, removed };
        this.count++;
      }
    } catch {
      // sin registro de este cambio, pero el turno se suelta igual
    }
    if (p.lease) releaseTurn(p.lease, change ? "escrito" : "sin cambios", undefined, change ? { change } : undefined);
  }

  /** Una herramienta terminó (su `tool_result` en la salida de Claude Code): si escribía y no hubo
   *  PostToolUse (falló o se negó), su turno se suelta ya. */
  async settleId(toolUseId: string) {
    const p = this.pending.get(toolUseId);
    if (!p) return;
    this.pending.delete(toolUseId);
    await this.settle(p);
  }

  /** Lee un evento de la salida de Claude Code (stream-json): suelta lo de cada `tool_result`. */
  onStreamEvent(ev: any) {
    if (ev?.type !== "user" || !Array.isArray(ev.message?.content)) return;
    for (const b of ev.message.content) if (b?.type === "tool_result" && b.tool_use_id) void this.settleId(String(b.tool_use_id));
  }

  /** Suelta todo lo pendiente; al terminar cada turno y al cerrar. */
  async settleAll() {
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) await this.settle(p);
  }

  async stop() {
    await this.settleAll();
    this.server?.close();
    if (this.settingsFile) await unlink(this.settingsFile).catch(() => undefined);
    if (this.mcpFile) await unlink(this.mcpFile).catch(() => undefined);
  }
}
