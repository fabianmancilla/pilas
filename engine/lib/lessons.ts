/**
 * Pilas · lecciones de la memoria para quien no ve la conversación: Claude Code (`claude_code`, en su
 * tarea) y los subagentes (memory.ts, al final de lo que les pide `Agent`). Busca por la tarea, solo
 * lecciones y hechos, con el corte más estricto de memory-recall.ts (`HANDOFF`: como mucho 3). La
 * memoria es opcional: si falla, no se agrega nada.
 */
import { HANDOFF, pickRecall } from "./memory-recall.ts";
import { memoryOff } from "./memory-taint.ts";
import type { Engine } from "./memory-rules.ts";
import { memoryRuntime } from "./memory-runtime.ts";
import { projectRoot } from "./project.ts";

/** `engine`: el motor que hará la tarea, si no es el de este proceso (Claude Code pedido desde Pi). */
export async function lessonsFor(task: string, cwd: string, engine?: Engine): Promise<{ block: string; ids: string[] }> {
  if (memoryOff()) return { block: "", ids: [] }; // tarea sin memoria
  try {
    const { store } = memoryRuntime();
    const project = projectRoot(cwd);
    // El cuaderno del proyecto (lo comprobado) va completo: quien recibe la tarea no ve el prompt principal.
    const book = store.notebook(project, { engine }).notes;
    const inBook = new Set(book.map((n) => n.id));
    const hits = await store.search(task, { project, kinds: ["lesson", "fact"], limit: 8, waitMs: 3000, engine });
    const chosen = pickRecall(store.usable(hits.filter((h) => !inBook.has(h.id))), HANDOFF);
    if (!chosen.length && !book.length) return { block: "", ids: [] };
    if (chosen.length) store.markUsed(chosen.map((h) => h.id));
    const parts = [
      book.length ? `Lo comprobado en este proyecto:\n${book.map((n) => `- ${n.text}`).join("\n")}` : "",
      chosen.length ? `Lecciones de experiencias anteriores en esta máquina (tenlas en cuenta):\n${chosen.map((h) => `- ${h.text}`).join("\n")}` : "",
    ].filter(Boolean);
    return { block: `\n\n${parts.join("\n\n")}`, ids: [...book.map((n) => n.id), ...chosen.map((h) => h.id)] };
  } catch (err) {
    if (process.env.PILAS_DEBUG) console.error("lessonsFor:", err);
    return { block: "", ids: [] };
  }
}
