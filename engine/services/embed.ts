/**
 * Servicio de embeddings compartido (F2.3): un solo EmbeddingGemma para todos los procesos de Pilas,
 * en vez de uno por tarea (~340 MB cada uno). Lo arranca y lo apaga Rust (src-tauri/src/embed.rs).
 *
 *   PILAS_EMBED_TOKEN=<token> PILAS_EMBED_PORT=<puerto|0> node engine/services/embed.ts
 *   → escribe {"port": N} en stdout cuando escucha (solo en 127.0.0.1)
 *
 *   GET  /health                → {status, loadMs, error, served, model}
 *   POST /embed {texts: [...]}  → {vectors: [...]}   (Float32 normalizados, en base64)
 *
 * Solo atiende con `Authorization: Bearer <token>`. Los textos llegan con su prefijo (consulta o
 * documento, embedder.ts) y se calculan de uno en uno. Termina cuando se cierra su stdin (Pilas
 * murió) — además, el Job Object de Pilas lo mata con ella.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { EMBED_MODEL, Embedder, vectorToBase64 } from "../lib/embedder.ts";

const token = process.env.PILAS_EMBED_TOKEN ?? "";
if (token.length < 16) {
  console.error("embed: falta PILAS_EMBED_TOKEN");
  process.exit(2);
}
const port = Number(process.env.PILAS_EMBED_PORT ?? 0) || 0;
const MAX_BODY = 4 * 1024 * 1024;
const MAX_TEXTS = 64;

// Siempre en este proceso (null): es el servicio, no un cliente.
const embedder = new Embedder(undefined, null);
let served = 0;

function reply(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error("petición demasiado grande");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const server = createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${token}`) return reply(res, 401, { error: "sin autorización" });
  try {
    if (req.method === "GET" && req.url === "/health") {
      return reply(res, 200, { status: embedder.status, loadMs: embedder.loadMs, error: embedder.error, served, model: EMBED_MODEL, pid: process.pid });
    }
    if (req.method === "POST" && req.url === "/embed") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const texts: unknown = body?.texts;
      if (!Array.isArray(texts) || texts.length === 0 || texts.length > MAX_TEXTS || !texts.every((t) => typeof t === "string")) {
        return reply(res, 400, { error: `texts: de 1 a ${MAX_TEXTS} textos` });
      }
      const vectors: string[] = [];
      for (const t of texts as string[]) vectors.push(vectorToBase64(await embedder.embedText(t)));
      served += vectors.length;
      return reply(res, 200, { vectors });
    }
    return reply(res, 404, { error: "no existe" });
  } catch (err) {
    return reply(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.on("error", (err) => {
  console.error(`embed: ${err.message}`);
  process.exit(1);
});
server.listen(port, "127.0.0.1", () => {
  const { port: actual } = server.address() as AddressInfo;
  process.stdout.write(`${JSON.stringify({ port: actual })}\n`);
  // El modelo empieza a cargar en cuanto escucha (los procesos preguntan /health mientras).
  embedder.warmup().catch((err) => console.error(`embed: no pude cargar el modelo: ${err instanceof Error ? err.message : err}`));
});

// Pilas cerró nuestro stdin (o murió): terminar.
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
process.stdin.resume();
