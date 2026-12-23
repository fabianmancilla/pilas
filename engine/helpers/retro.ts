/**
 * Retrospectiva de una conversación terminada (F2.4), fuera del agente: no toca el prompt de ninguna
 * conversación. La lanza Pilas (src-tauri/src/retro.rs), una a la vez, al terminar cada ejecución.
 *
 *   echo '{"sessionFile":"…","model":"zai/glm-5-turbo","fallbackModel":"zai/glm-5.4","force":false,"cwd":"…"}' | node engine/helpers/retro.ts
 *   → {"status":"hecha","episode":"…","lessons":[…],"feedback":1,"skills":[…],"model":"zai/glm-5-turbo","ms":1234}
 *     status: hecha · sigue (es larga y le quedan partes: Pilas la vuelve a encolar) · omitida (subagente
 *             o pocos turnos) · al día (sin cambios desde la última) · ocupada (otro proceso la está haciendo)
 *   ó {"error":"…"}
 *
 * Con PI_CODING_AGENT_DIR = ~/.pilas/agent (memoria, skills, cuentas y modelos de Pilas) y, si Pilas
 * lo tiene, el servicio de embeddings compartido (PILAS_EMBED_URL / PILAS_EMBED_TOKEN).
 */
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { helperModel } from "../lib/helper-model.ts";
import { memoryRuntime } from "../lib/memory-runtime.ts";
import { needsRetro, retroSessionFile } from "../lib/retro-core.ts";
import { SkillStore } from "../lib/skills-store.ts";
import { leave } from "../lib/helper-exit.ts";

/** Cada parte tarda ~10–40 s: pasado esto no empieza otra. Deja sitio a la última antes del tope de retro.rs. */
const BUDGET_MS = 120_000;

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
  // El barato; si no tiene cuenta, el de la ejecución; si no, el predeterminado o el primero con cuenta.
  const picked = await helperModel({ model: input.model, fallbackModel: input.fallbackModel, envVar: "PILAS_RETRO_MODEL" });
  if (!picked) throw new Error("no hay ningún modelo con cuenta para la retrospectiva");
  const { complete, name } = picked;
  // Si una lección se parece a otra, lo decide el modelo principal (UX-MEMORIA §25); casi nunca hace falta.
  let main: ReturnType<typeof helperModel> | undefined;
  const judge: typeof complete = async (system, prompt) => ((await (main ??= helperModel({ remoteOnly: true }))) ?? picked).complete(system, prompt);
  // Sin esperar aquí a los embeddings: buscar y guardar los esperan cuando de verdad hacen falta
  // (servicio compartido o modelo local); una conversación omitida (corta o de subagente) no los usa.
  const skills = new SkillStore(join(dir, "skills"));
  const r = await retroSessionFile({ store, skills, complete, judge, model: name }, sessionFile, `pilas-${process.pid}`, {
    force: !!input.force,
    fallbackCwd: input.cwd ?? undefined,
    budgetMs: BUDGET_MS,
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
  () => leave(0),
  (err) => {
    reply({ error: err instanceof Error ? err.message : String(err) });
    leave(1);
  },
);
