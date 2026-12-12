/**
 * Retrospectiva de una conversación terminada (F2.4), fuera del agente: no toca el prompt de ninguna
 * conversación. La lanza Pilas (src-tauri/src/retro.rs), una a la vez, al terminar cada ejecución.
 *
 *   echo '{"sessionFile":"…","model":"zai/glm-5-turbo","fallbackModel":"zai/glm-5.4","force":false,"cwd":"…"}' | node engine/helpers/retro.ts
 *   → {"status":"hecha","episode":"…","lessons":[…],"feedback":1,"skills":[…],"model":"zai/glm-5-turbo","ms":1234}
 *     status: hecha · omitida (subagente o pocos turnos) · al día (sin cambios desde la última) ·
 *             ocupada (otro proceso la está haciendo)
 *   ó {"error":"…"}
 *
 * Con PI_CODING_AGENT_DIR = ~/.pilas/agent (memoria, skills, cuentas y modelos de Pilas) y, si Pilas
 * lo tiene, el servicio de embeddings compartido (PILAS_EMBED_URL / PILAS_EMBED_TOKEN).
 */
import { join } from "node:path";
import { getAgentDir, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { pickModel } from "../lib/fallback-model.ts";
import { memoryRuntime } from "../lib/memory-runtime.ts";
import { needsRetro, retroSessionFile, textOf, type Complete } from "../lib/retro-core.ts";
import { SkillStore } from "../lib/skills-store.ts";

type Input = { sessionFile?: string; model?: string; fallbackModel?: string | null; force?: boolean; cwd?: string | null };

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function reply(v: unknown) {
  process.stdout.write(`${JSON.stringify(v)}\n`);
}

async function main() {
  const started = Date.now();
  const input = JSON.parse((await readStdin()) || "{}") as Input;
  const sessionFile = input.sessionFile?.trim();
  if (!sessionFile) throw new Error("falta sessionFile");
  const { store } = memoryRuntime();
  // Lo más común al abrir Pilas (puesta al día): ya está al día y no hace falta ni el modelo.
  if (!input.force && !needsRetro(store, sessionFile)) return reply({ status: "al día", ms: Date.now() - started });

  const dir = getAgentDir();
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });
  const registry = new ModelRegistry(runtime);
  // Sin esto `hasConfiguredAuth` aún no sabe de las cuentas (auth.json) ni de los modelos de models.json.
  await registry.refresh();
  // Solo un modelo con cuenta (el barato puede no tenerla: entonces el de la ejecución).
  const pick = (spec?: string | null) => {
    if (!spec) return undefined;
    const [provider, ...rest] = spec.split("/");
    const m = registry.find(provider, rest.join("/"));
    return m && registry.hasConfiguredAuth(m) ? m : undefined;
  };
  const wanted = input.model || process.env.PILAS_RETRO_MODEL || "";
  // El barato; si no tiene cuenta, el de la ejecución; si no, el predeterminado o el primero con cuenta.
  const model = pick(wanted) ?? pick(input.fallbackModel) ?? pickModel(registry, dir);
  if (!model) throw new Error("no hay ningún modelo con cuenta para la retrospectiva");
  const name = `${model.provider}/${model.id}`;
  const complete: Complete = async (systemPrompt, prompt) => {
    const r = await registry.complete(model, { systemPrompt, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] });
    if (r.stopReason === "error") throw new Error(r.errorMessage ?? "error del modelo");
    return { text: textOf(r.content), model: name };
  };
  // Sin esperar aquí a los embeddings: buscar y guardar los esperan cuando de verdad hacen falta
  // (servicio compartido o modelo local); una conversación omitida (corta o de subagente) no los usa.
  const skills = new SkillStore(join(dir, "skills"));
  const r = await retroSessionFile({ store, skills, complete, model: name }, sessionFile, `pilas-${process.pid}`, {
    force: !!input.force,
    fallbackCwd: input.cwd ?? undefined,
  });
  if (r.status === "error") throw new Error(r.reason ?? "la retrospectiva falló");
  const o = r.outcome;
  reply({
    status: r.status,
    reason: r.reason,
    episode: o?.episode?.text ?? null,
    lessons: (o?.lessons ?? []).map((l) => ({ status: l.status, text: l.text })),
    feedback: o?.feedback.length ?? 0,
    skills: (o?.skills ?? []).map((s) => ({ action: s.action, name: s.name })),
    userTurns: o?.userTurns,
    model: o?.model ?? name,
    ms: Date.now() - started,
  });
}

main().then(
  () => process.exit(0),
  (err) => {
    reply({ error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  },
);
