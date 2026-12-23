/**
 * Título automático de una tarea rápida (F1.12) con el modelo barato, fuera del agente: no toca el
 * prompt de ninguna conversación (0 tokens en el prompt) y no carga extensiones ni embeddings.
 *
 *   echo '{"text":"…","model":"zai/glm-5-turbo"}' | node engine/helpers/title.ts
 *   → {"title":"…","model":"zai/glm-5-turbo","ms":1234}   ó   {"error":"…"}
 *
 * Lo lanza Rust (src-tauri/src/titles.rs) con PI_CODING_AGENT_DIR = ~/.pilas/agent (auth y modelos de Pilas).
 */
import { join } from "node:path";
import { getAgentDir, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { pickModel } from "../lib/fallback-model.ts";
import { completeQuick } from "../lib/thinking.ts";
import { leave } from "../lib/helper-exit.ts";

const SYSTEM = [
  "Pones títulos a tareas de una lista de pendientes.",
  "Escribe un título breve (de 2 a 7 palabras) que diga qué hay que lograr, en el mismo idioma del texto (si está en inglés, en inglés).",
  "Sin comillas, sin punto final, sin emojis y sin prefijos como «Título:». Responde solo con el título.",
].join(" ");

/** Una línea limpia: sin markdown, comillas, prefijos ni punto final; máximo 80 caracteres. */
export function cleanTitle(raw: string): string {
  const line = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l) ?? "";
  let t = line
    .replace(/^#+\s*/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^(t[íi]tulo|title)\s*:\s*/i, "")
    .trim();
  t = t.replace(/^["'«“‘]+|["'»”’]+$/g, "").trim();
  t = t.replace(/[.。]+$/, "").trim();
  if (t.length > 80) t = `${t.slice(0, 79).trimEnd()}…`;
  return t;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b?.type === "text")
    .map((b) => b.text)
    .join(" ");
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const started = Date.now();
  const input = JSON.parse((await readStdin()) || "{}") as { text?: string; model?: string };
  const text = (input.text ?? "").trim();
  if (!text) throw new Error("sin texto");
  const wanted = input.model || process.env.PILAS_TITLE_MODEL || "";

  const dir = getAgentDir();
  const runtime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: join(dir, "models.json"),
    refreshOnCreate: false,
  });
  const registry = new ModelRegistry(runtime);
  await registry.refresh(); // sin esto no se sabe qué modelos tienen cuenta
  const model = pickModel(registry, dir, wanted);
  if (!model) throw new Error(wanted ? `no encontré el modelo ${wanted} ni otro con cuenta` : "no hay ningún modelo con cuenta");

  const reply = await completeQuick(registry, model, {
    systemPrompt: SYSTEM,
    messages: [{ role: "user", content: text.slice(0, 4000), timestamp: Date.now() }],
  });
  if (reply.stopReason === "error") throw new Error(reply.errorMessage ?? "error del modelo");
  const title = cleanTitle(textOf(reply.content));
  if (!title) throw new Error("el modelo no devolvió un título");
  process.stdout.write(`${JSON.stringify({ title, model: `${model.provider}/${model.id}`, ms: Date.now() - started })}\n`);
}

main().then(
  () => leave(0),
  (err) => {
    process.stdout.write(`${JSON.stringify({ error: err instanceof Error ? err.message : String(err) })}\n`);
    leave(1);
  },
);
