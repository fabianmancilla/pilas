/**
 * Borrador de un agente (Equipo › Agentes › «Agente nuevo») a partir de una frase, con el modelo
 * predeterminado (GLM-5.4), fuera de cualquier conversación.
 *
 *   echo '{"text":"que revise mis pantallas…","model":"zai/glm-5.4"}' | node engine/helpers/agent-draft.ts
 *   → {"label","description","instructions","caps","thinking","maxTurns","testTask","model","ms"}  ó  {"error"}
 *
 * Lo lanza Rust (src-tauri/src/agents.rs) con PI_CODING_AGENT_DIR = ~/.pilas/agent.
 */
import { join } from "node:path";
import { getAgentDir, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { pickModel } from "../lib/fallback-model.ts";
import { completeQuick } from "../lib/thinking.ts";
import { leave } from "../lib/helper-exit.ts";

const SYSTEM = `Diseñas agentes (subagentes) para Pilas, un asistente que trabaja en las carpetas del usuario.
Un agente es un modelo con instrucciones propias y herramientas limitadas; el modelo principal le pasa una tarea y recibe su informe.
Con lo que pide el usuario, devuelve SOLO un objeto JSON (sin texto alrededor ni bloques de código) con:
- "label": nombre corto en español, 2 a 4 palabras, con mayúscula inicial (p. ej. "Revisor de cambios").
- "description": cuándo usarlo, 1 o 2 frases en español, dirigido al modelo principal que decide si lo llama ("Revisa… Úsalo después de…").
- "instructions": sus instrucciones de sistema en español, en segunda persona: qué es, pasos numerados concretos (cada paso en su propia línea) (qué leer, qué comandos correr, qué revisar), qué NO debe hacer y cómo entregar el informe (breve, con archivos y líneas). Máximo 1500 caracteres. Solo sabe lo que dicen aquí y la tarea que le pasen.
- "caps": "mirar" si solo necesita leer, buscar y correr comandos que no cambian nada; "editar" si debe cambiar archivos o correr comandos que escriben; "todo" solo si necesita lanzar sus propios subagentes.
- "thinking": "bajo", "medio" o "alto" según lo difícil del razonamiento.
- "maxTurns": pasos máximos razonables (entre 10 y 60).
- "testTask": una tarea de prueba concreta y corta para ver si el agente hace bien su trabajo, en español.`;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b?.type === "text")
    .map((b) => b.text)
    .join("");
}

/** El primer objeto JSON del texto (tolera ```json … ``` y texto alrededor). */
export function parseDraft(raw: string) {
  const s = raw.replace(/```(?:json)?/gi, "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("el modelo no devolvió un borrador");
  const o = JSON.parse(s.slice(a, b + 1));
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const caps = ["mirar", "editar", "todo"].includes(o.caps) ? o.caps : "mirar";
  const thinking = ["no", "bajo", "medio", "alto"].includes(o.thinking) ? o.thinking : "medio";
  const turns = Number.isFinite(+o.maxTurns) ? Math.min(100, Math.max(0, Math.round(+o.maxTurns))) : 30;
  const out = {
    label: str(o.label, 60),
    description: str(o.description, 600),
    instructions: str(o.instructions, 4000),
    caps,
    thinking,
    maxTurns: turns,
    testTask: str(o.testTask, 600),
  };
  if (!out.label || !out.instructions) throw new Error("el borrador vino incompleto");
  return out;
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
  const wanted = input.model || "";
  const dir = getAgentDir();
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });
  const registry = new ModelRegistry(runtime);
  await registry.refresh();
  const model = pickModel(registry, dir, wanted);
  if (!model) throw new Error("no hay ningún modelo con cuenta: conecta un proveedor en Equipo › Modelos");
  const reply = await completeQuick(registry, model, {
    systemPrompt: SYSTEM,
    messages: [{ role: "user", content: text.slice(0, 2000), timestamp: Date.now() }],
  });
  if (reply.stopReason === "error") throw new Error(reply.errorMessage ?? "error del modelo");
  const draft = parseDraft(textOf(reply.content));
  process.stdout.write(`${JSON.stringify({ ...draft, model: `${model.provider}/${model.id}`, ms: Date.now() - started })}\n`);
}

main().then(
  () => leave(0),
  (err) => {
    process.stdout.write(`${JSON.stringify({ error: err instanceof Error ? err.message : String(err) })}\n`);
    leave(1);
  },
);
