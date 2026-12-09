/**
 * Pilas · plan de la tarea (F2.8). En trabajos de varios pasos el agente publica su plan y su avance
 * con `task_plan` (la lista completa cada vez). Pilas lo lee del flujo de eventos (runs.rs, en
 * `tool_execution_start`) y lo guarda en `runs.plan_json`: panel Plan de la Tarea y «paso actual» en
 * Inicio y en Proyecto, aunque la ventana no tenga abierta la tarea.
 *
 * Costo en el prompt: solo la declaración de la herramienta (sin `promptSnippet` ni guías en el system
 * prompt). Medido con `npm run smoke`: ver docs/PLAN-PROYECTOS.md (F2.8).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Igual que runs.rs (`plan_of`): lo que se muestra. */
export const MAX_STEPS = 12;
const MAX_STEP_CHARS = 120;

export function normalizePlan(steps: unknown, done: unknown): { steps: string[]; done: number } {
  const list = (Array.isArray(steps) ? steps : [])
    .map((s) => String(s ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, MAX_STEPS)
    .map((s) => (s.length > MAX_STEP_CHARS ? `${s.slice(0, MAX_STEP_CHARS - 1)}…` : s));
  const n = Math.trunc(Number(done));
  return { steps: list, done: Number.isFinite(n) ? Math.max(0, Math.min(n, list.length)) : 0 };
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "task_plan",
    label: "Plan",
    description: "Show the user your plan: the full list of steps and how many are done. Send the whole list every time.",
    // Sin esta guía GLM no lo usaba (probado: 5 pasos sin plan); es la única línea en el system prompt.
    promptGuidelines: ["For work with 3 or more steps, call task_plan before starting and again each time a step is done."],
    parameters: Type.Object({
      steps: Type.Array(Type.String(), { minItems: 1, maxItems: MAX_STEPS }),
      done: Type.Integer({ minimum: 0 }),
    }),
    async execute(_id, params) {
      const plan = normalizePlan(params.steps, params.done);
      const text = plan.done >= plan.steps.length ? "ok: plan completo" : `ok: paso ${plan.done + 1} de ${plan.steps.length}`;
      return { content: [{ type: "text", text }], details: plan };
    },
  });
}
