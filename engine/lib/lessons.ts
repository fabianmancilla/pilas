/**
 * Pilas · lecciones de la memoria para quien no ve la conversación: Claude Code (`claude_code`, en su
 * tarea) y los subagentes (memory.ts, al final de lo que les pide `Agent`). Busca por la tarea, solo
 * lecciones y hechos, con un corte un poco más estricto que la memoria del orquestador (0.32) y como
 * mucho 3. La memoria es opcional: si falla, no se agrega nada.
 */
import { memoryRuntime } from "./memory-runtime.ts";
import { projectRoot } from "./project.ts";

const LESSON_MIN_SCORE = 0.35;
const LESSON_MAX = 3;

export async function lessonsFor(task: string, cwd: string): Promise<{ block: string; ids: string[] }> {
  try {
    const { store } = memoryRuntime();
    const project = projectRoot(cwd);
    const hits = await store.search(task, { project, kinds: ["lesson", "fact"], limit: 8, waitMs: 3000 });
    const top = hits[0]?.score ?? 0;
    const chosen = hits
      .filter((h) => h.via !== "embeddings" || (h.score >= LESSON_MIN_SCORE && h.score >= top - 0.12))
      .slice(0, LESSON_MAX);
    if (!chosen.length) return { block: "", ids: [] };
    store.markUsed(chosen.map((h) => h.id));
    return {
      block: `\n\nLecciones de experiencias anteriores en esta máquina (tenlas en cuenta):\n${chosen.map((h) => `- ${h.text}`).join("\n")}`,
      ids: chosen.map((h) => h.id),
    };
  } catch (err) {
    if (process.env.PILAS_DEBUG) console.error("lessonsFor:", err);
    return { block: "", ids: [] };
  }
}
