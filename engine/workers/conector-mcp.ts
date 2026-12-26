#!/usr/bin/env node
/**
 * Pilas · un conector (engine/lib/conectores.ts) para Claude Code y Codex: servidor MCP por stdio, uno por conector,
 * que lanza Claude Code (`--mcp-config`, lo escribe engine/lib/claude-changes.ts) o Codex (`-c mcp_servers.…`,
 * engine/lib/codex-policy.ts). Del otro lado usa el cliente MCP de Pi con su misma lista y su misma sesión: así todos
 * ven las mismas herramientas, con el mismo nombre.
 *
 * No decide permisos: eso lo hace el hook `gate`, como con cualquier herramienta. Le cuenta a Pilas (PILAS_CC_URL)
 * cuáles solo leen, para que no se pregunte por algo que GLM hace sin preguntar, y si no pudo conectarse.
 *
 *   node conector-mcp.ts <nombre>        con PI_CODING_AGENT_DIR, PILAS_CC_URL y PILAS_PROJECT_ID
 */
import { request } from "node:http";
import { createInterface } from "node:readline";
import { connect, type Connection, findFor } from "../lib/conectores.ts";

const name = process.argv[2] ?? "";
const agentDir = process.env.PI_CODING_AGENT_DIR ?? "";
/** Lo que Claude Code espera al arrancar; si el conector tarda más, sus herramientas aparecen cuando estén. */
const HELLO_MS = 5_000;
const LIST_MS = 20_000;

const out = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
const reply = (id: unknown, result: unknown) => out({ jsonrpc: "2.0", id, result });
const fail = (id: unknown, message: string, code = -32603) => out({ jsonrpc: "2.0", id, error: { code, message } });
const wait = (p: Promise<unknown>, ms: number) => {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise((ok) => (t = setTimeout(ok, ms)))]).finally(() => clearTimeout(t));
};

/** A Pilas (el trabajador). Sin Pilas, el conector sirve igual. */
const tell = (body: unknown) =>
  new Promise<void>((ok) => {
    if (!process.env.PILAS_CC_URL) return ok();
    const req = request(`${process.env.PILAS_CC_URL}/conector`, { method: "POST", headers: { "content-type": "application/json" }, timeout: 3_000 }, (res) => res.resume().on("close", ok));
    req.on("error", () => ok()).on("timeout", () => req.destroy());
    req.end(JSON.stringify(body));
  });

let conn: Connection | undefined;
let listed = false;
const why = () =>
  conn?.state === "needs-auth"
    ? `El conector «${name}» pide iniciar sesión. No lo reintentes: dile al usuario que abra Pilas › Ajustes › Conectores e inicie sesión.`
    : `El conector «${name}» no se pudo conectar${conn?.error ? `: ${conn.error.slice(0, 400)}` : "."}`;
/** Las que solo leen, antes de que Claude pueda usarlas. */
const tellTools = () => tell({ server: name, tools: conn!.tools.map((t) => ({ name: t.name, readOnly: t.annotations?.readOnlyHint === true })) });

const ready = (async () => {
  const entry = await findFor(agentDir, name, process.env.PILAS_PROJECT_ID);
  if (!entry) throw new Error("ya no está en la lista de este proyecto");
  conn = await connect(entry, process.cwd(), () => {
    // La primera vez las pide Claude con tools/list; después, cambiaron o llegaron tarde.
    if (listed) void tellTools().then(() => out({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
  });
  await conn.getClient();
})().catch(async (e) => {
  await tell({ server: name, problem: conn?.state === "needs-auth" ? "auth" : "error", detail: conn?.error ?? (e instanceof Error ? e.message : String(e)) });
});

const running = new Map<unknown, AbortController>();

async function onMessage(m: any) {
  const { id, method, params } = m;
  switch (method) {
    case "initialize":
      await wait(ready, HELLO_MS);
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: { listChanged: true }, ...(conn?.hasResources ? { resources: {} } : {}) },
        serverInfo: { name, version: "1.0.0" },
        ...(conn?.instructions ? { instructions: conn.instructions } : {}),
      });
    case "ping":
      return reply(id, {});
    case "tools/list":
      await wait(ready, LIST_MS);
      if (conn?.tools.length) await tellTools();
      listed = true;
      return reply(id, { tools: conn?.tools ?? [] });
    case "tools/call": {
      if (!conn) return reply(id, { content: [{ type: "text", text: why() }], isError: true });
      const stop = new AbortController();
      running.set(id, stop);
      const token = params?._meta?.progressToken;
      try {
        const r = await conn.callTool(params?.name, params?.arguments ?? {}, {
          signal: stop.signal,
          ...(token !== undefined ? { onProgress: (p: any) => out({ jsonrpc: "2.0", method: "notifications/progress", params: { ...p, progressToken: token } }) } : {}),
        });
        return reply(id, r);
      } catch (e) {
        const bad = conn.state === "needs-auth" || conn.state === "failed";
        return reply(id, { content: [{ type: "text", text: bad ? why() : e instanceof Error ? e.message : String(e) }], isError: true });
      } finally {
        running.delete(id);
      }
    }
    case "resources/list":
      return reply(id, { resources: conn?.hasResources ? await conn.allResources() : [] });
    case "resources/templates/list":
      return reply(id, { resourceTemplates: conn?.hasResources ? await conn.allResourceTemplates() : [] });
    case "resources/read":
      if (!conn) return fail(id, why());
      return reply(id, await conn.readResource(String(params?.uri ?? "")));
    case "notifications/cancelled":
      return running.get(params?.requestId)?.abort();
    default:
      if (id !== undefined && id !== null && !String(method ?? "").startsWith("notifications/")) fail(id, `Método desconocido: ${method}`, -32601);
  }
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    void onMessage(m).catch((e) => m?.id !== undefined && fail(m.id, e instanceof Error ? e.message : String(e)));
  })
  // Claude Code cerró: se cierra el conector (y el programa que haya lanzado).
  .on("close", () => {
    for (const c of running.values()) c.abort();
    const bye = setTimeout(() => process.exit(0), 4_000);
    void Promise.resolve(conn?.close()).finally(() => (clearTimeout(bye), process.exit(0)));
  });
