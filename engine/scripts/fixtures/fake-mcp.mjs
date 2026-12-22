// Un servidor MCP de mentira por stdio para las pruebas: notas. `ver_nota` solo lee; `crear-nota` escribe en
// NOTAS_FILE; `lento` espera a que lo cancelen. Con FAKE_MCP_DIE falla al arrancar.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.FAKE_MCP_DIE) {
  process.stderr.write("falta la llave NOTAS_KEY\n");
  process.exit(1);
}
const file = process.env.NOTAS_FILE;
export const TOOLS = [
  { name: "ver_nota", title: "Ver notas", description: "Lee las notas guardadas.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "crear-nota", title: "Crear nota", description: "Guarda una nota nueva.", inputSchema: { type: "object", properties: { texto: { type: "string" } }, required: ["texto"] } },
  { name: "lento", description: "Tarda.", inputSchema: { type: "object", properties: {} } },
];
const text = (t) => ({ content: [{ type: "text", text: t }] });
export function answer(method, params, reply) {
  if (method === "initialize") return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "notas", version: "1" }, instructions: "Notas del usuario." });
  if (method === "tools/list") return reply({ tools: TOOLS });
  if (method !== "tools/call") return reply({});
  if (params.name === "ver_nota") return reply(text(file && existsSync(file) ? readFileSync(file, "utf8") : "sin notas"));
  if (params.name === "crear-nota") {
    if (file) appendFileSync(file, `${params.arguments.texto}\n`);
    return reply(text(`guardada con ${process.env.NOTAS_KEY ?? "nada"}`));
  }
}
if (process.argv[1]?.endsWith("fake-mcp.mjs"))
  createInterface({ input: process.stdin })
    .on("line", (l) => {
      const m = JSON.parse(l);
      if (m.method === "notifications/cancelled" && file) appendFileSync(file, "cancelada\n");
      if (m.id !== undefined) answer(m.method, m.params ?? {}, (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n`));
    })
    .on("close", () => process.exit(0));
