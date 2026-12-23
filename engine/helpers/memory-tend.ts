/**
 * Cuidado de la memoria en ratos libres (M6, docs/UX-MEMORIA.md §20): evidencia, vigencia, lo que
 * lleva mucho en duda y propuestas (unir, dónde va cada «para todo», Siempre presente, lecciones).
 * La lanza Pilas (src-tauri/src/tend.rs) cuando no hay tareas trabajando, o tú desde Memoria.
 *
 *   echo '{"model":"zai/glm-5-turbo","fallbackModel":null,"noModel":false}' | node engine/helpers/memory-tend.ts
 *   → {"at":…,"evidenced":0,"missing":0,"stale":0,"archived":0,"proposed":{…},"calls":2,"model":"zai/glm-5-turbo","ms":…}
 *   ó {"error":"…"}
 *
 * Con PI_CODING_AGENT_DIR = la carpeta del agente y, si Pilas lo tiene, el servicio de embeddings.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { helperModel } from "../lib/helper-model.ts";
import { memoryRuntime } from "../lib/memory-runtime.ts";
import { tend, type CoreIO } from "../lib/memory-tend.ts";
import { leave } from "../lib/helper-exit.ts";

type Input = { model?: string | null; fallbackModel?: string | null; noModel?: boolean; maxCalls?: number };

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** Siempre presente: aquí solo se lee (para no proponer lo que ya está). */
function coreIO(dir: string): CoreIO {
  const path = join(dir, "core.md");
  return {
    cap: Number(process.env.PILAS_MEMORY_CORE_CAP) || 150,
    read: () => (existsSync(path) ? readFileSync(path, "utf8") : ""),
    write: (text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${text.replace(/\r\n/g, "\n").trim()}\n`, "utf8");
      renameSync(tmp, path);
    },
  };
}

async function main() {
  const input = JSON.parse((await readStdin()) || "{}") as Input;
  const { store, dir } = memoryRuntime();
  // Solo un modelo remoto: esto corre sin nadie mirando y no debe cargar uno local pesado.
  const model = input.noModel ? undefined : await helperModel({ model: input.model, fallbackModel: input.fallbackModel, envVar: "PILAS_RETRO_MODEL", remoteOnly: true });
  // Decidir qué sobra y dónde va cada nota lo hace el modelo principal: el barato unía notas distintas (§25).
  const main = model ? await helperModel({ remoteOnly: true }) : undefined;
  // Las conversaciones viven junto a la memoria (pool.rs › sessions_root = <agente>/sessions).
  const report = await tend(store, { complete: model?.complete, judge: main?.complete, model: model?.name ?? null, core: coreIO(dir), maxCalls: input.maxCalls, sessionsDir: join(dirname(dir), "sessions") });
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

main().then(
  () => leave(0),
  (err) => {
    process.stdout.write(`${JSON.stringify({ error: err instanceof Error ? err.message : String(err) })}\n`);
    leave(1);
  },
);
