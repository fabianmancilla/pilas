#!/usr/bin/env node
// Pilas · lo que Pilas le da a Claude Code: un servidor MCP (stdio, JSON-RPC por renglón) que Claude Code
// lanza por `--mcp-config` cuando hace la tarea (engine/workers/claude-rpc.ts; la configuración la escribe
// engine/lib/claude-changes.ts). Ofrece:
// - `subagente` (Claude la ve como `mcp__pilas__subagente`): un subagente que corre con otro modelo de
//   Pilas (GLM, uno local…);
// - las de PILAS_TOOLS (la memoria: `mcp__pilas__memory_search`…), con la descripción y los parámetros que
//   ve Pi. Con `_meta["anthropic/alwaysLoad"]` Claude las tiene a la mano, sin pasar por ToolSearch.
//
// No corre nada por su cuenta: le pasa el pedido al trabajador por su servidor local (PILAS_CC_URL, el
// mismo canal con token que usan los hooks) y espera. El trabajador lanza Pi con el modelo pedido, le
// lleva a Pilas sus permisos y turnos, lo muestra en la tarjeta de subagentes y devuelve el texto final.
// Si Claude Code cancela la llamada (lo interrumpiste) se corta la petición y el trabajador detiene a Pi.
//
// Variables (las pone el trabajador en la configuración): PILAS_CC_URL, PILAS_SUBAGENT_MODELS (JSON:
// [{id: "zai/glm-5.3", local?: true}], los modelos del catálogo de Pilas; sin ella no hay `subagente`) y
// PILAS_TOOLS (JSON: [{name, description, inputSchema}]).
import { request } from "node:http";
import { createInterface } from "node:readline";

const url = process.env.PILAS_CC_URL;
const list = (name) => {
  try {
    const parsed = JSON.parse(process.env[name] || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};
/** Sin lista, el trabajador valida el modelo al lanzarlo. */
const models = list("PILAS_SUBAGENT_MODELS").filter((m) => typeof m?.id === "string" && m.id.includes("/"));
const hasSubagent = process.env.PILAS_SUBAGENT_MODELS !== undefined;
const tools = list("PILAS_TOOLS").filter((t) => typeof t?.name === "string" && t.inputSchema);

const TOOL = "subagente";

/** La herramienta tal como la ve Claude (la descripción lleva los modelos que hay en Pilas). */
function toolSpec() {
  const ids = models.map((m) => m.id);
  const shown = models.map((m) => `${m.id}${m.local ? " (local, en esta máquina)" : ""}`).join(", ");
  return {
    name: TOOL,
    description: [
      "Launch a Pilas subagent: an independent agent that runs on ANOTHER model available in Pilas (for example GLM or a local model), with Pilas' tools (read, edit, write, bash…) and the user's permissions, in the same working folder.",
      "Use it for self-contained work a cheaper model can do well (searching the code, mechanical or repetitive edits, drafts, summaries), or whenever the user asks for one of these models. Keep design decisions and the final review for yourself.",
      "It blocks until the subagent finishes and returns its final report. The subagent does NOT see this conversation: put everything it needs in `task` (goal, files, constraints, what to report back).",
      ids.length ? `Available models: ${shown}.` : "Pass the model as provider/id, as listed in Pilas.",
      models.some((m) => m.local) ? "Local models run one at a time on this machine." : "",
    ]
      .filter(Boolean)
      .join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        description: { type: "string", description: "Short title for the user (3-6 words), in the user's language." },
        task: { type: "string", description: "Complete, self-contained instructions for the subagent." },
        model: ids.length ? { type: "string", enum: ids, description: "Model that runs the subagent." } : { type: "string", description: "Model that runs the subagent (provider/id)." },
      },
      required: ["description", "task", "model"],
      additionalProperties: false,
    },
    annotations: { title: "Subagente de Pilas", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  };
}

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const reply = (id, result) => out({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => out({ jsonrpc: "2.0", id, error: { code, message } });
const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

/** Llamadas en curso: id de JSON-RPC → cortar la petición al trabajador. */
const running = new Map();

/** Se lo pide al trabajador (`subagente` o `herramienta`) y espera su resultado (sin límite de tiempo: un
 *  subagente puede durar mucho). */
function ask(route, body, id) {
  return new Promise((resolve) => {
    if (!url) return resolve(text("Pilas no está escuchando: no se pudo hacer.", true));
    let settled = false;
    const done = (r) => {
      if (settled) return;
      settled = true;
      running.delete(id);
      resolve(r);
    };
    const req = request(`${url}/${route}`, { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (d) => (data += d));
      res.on("end", () => {
        try {
          const r = JSON.parse(data);
          done(text(String(r.text ?? ""), r.isError === true));
        } catch {
          done(text("Pilas no devolvió el resultado.", true));
        }
      });
      res.on("error", () => done(text("Se cortó la comunicación con Pilas.", true)));
    });
    req.on("error", (e) => done(text(`Pilas no respondió (${e.message}).`, true)));
    running.set(id, () => {
      req.destroy();
      done(text("Se canceló.", true));
    });
    req.end(JSON.stringify(body));
  });
}

async function onMessage(m) {
  const { id, method, params } = m;
  switch (method) {
    case "initialize":
      return reply(id, { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "pilas", version: "1.0.0" } });
    case "ping":
      return reply(id, {});
    case "tools/list":
      return reply(id, { tools: [...(hasSubagent ? [toolSpec()] : []), ...tools.map((t) => ({ ...t, _meta: { "anthropic/alwaysLoad": true } }))] });
    case "tools/call": {
      const a = params?.arguments ?? {};
      if (tools.some((t) => t.name === params?.name)) return reply(id, await ask("herramienta", { name: params.name, args: a }, id));
      if (!hasSubagent || params?.name !== TOOL) return reply(id, text(`No existe la herramienta «${params?.name}».`, true));
      const toolUseId = params?._meta?.["claudecode/toolUseId"];
      const r = await ask("subagente", { description: a.description, task: a.task, model: a.model, ...(typeof toolUseId === "string" ? { toolUseId } : {}) }, id);
      return reply(id, r);
    }
    case "notifications/cancelled":
      running.get(params?.requestId)?.();
      return;
    default:
      if (id !== undefined && id !== null && !String(method ?? "").startsWith("notifications/")) fail(id, -32601, `Método desconocido: ${method}`);
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  void onMessage(m).catch((e) => m?.id !== undefined && fail(m.id, -32603, e instanceof Error ? e.message : String(e)));
});
// Claude Code cerró: nada que esperar (el trabajador detiene a Pi al cortarse la petición).
process.stdin.on("end", () => {
  for (const cancel of running.values()) cancel();
  setTimeout(() => process.exit(0), 200);
});
