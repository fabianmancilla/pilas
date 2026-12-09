/**
 * Pilas · «Planifica conmigo» (F4.3) y revisión semanal (F4.4). `plan_propose` deja una propuesta de
 * ruta —hitos en Ahora / Siguiente / Después con sus tareas, tareas sin hito y qué archivar— que Pilas
 * guarda (runs.rs la lee de `details.proposal` en `tool_execution_end`) y el usuario aplica con un
 * clic, toda o una parte. El modelo nunca cambia la ruta por su cuenta.
 *
 * Solo existe en esas conversaciones (lo pone el pool): `PILAS_PROPOSE=1` en las de planeación y
 * `review` en la revisión semanal, que propone por proyecto (`project` obligatorio). En las demás no
 * cuesta ni un token. Lo que ya existe va con su id: el mensaje trae la ruta con los ids de Pilas.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Igual que roadmap.rs (`normalize_proposal`), que vuelve a acotar lo que llega. */
const MAX_MILESTONES = 15;
const MAX_TASKS = 30;
const MAX_ARCHIVE = 50;

const line = (s: unknown, max: number) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const id = (s: unknown) => (typeof s === "string" && s.trim() ? s.trim() : undefined);

type PTask = { id?: string; title: string; doneWhen?: string; next?: boolean };

function task(t: any): PTask | null {
  const title = line(t?.title, 200);
  if (!title) return null;
  const doneWhen = line(t?.doneWhen, 300);
  return { id: id(t?.id), title, ...(doneWhen ? { doneWhen } : {}), ...(t?.next ? { next: true } : {}) };
}

export function normalizeProposal(p: any) {
  const milestones = (Array.isArray(p?.milestones) ? p.milestones : [])
    .map((m: any) => ({
      id: id(m?.id),
      title: line(m?.title, 120),
      horizon: ["now", "next", "later"].includes(m?.horizon) ? m.horizon : "next",
      ...(/^\d{4}-\d{2}-\d{2}$/.test(String(m?.targetDate ?? "")) ? { targetDate: m.targetDate } : {}),
      tasks: (Array.isArray(m?.tasks) ? m.tasks : []).map(task).filter(Boolean).slice(0, MAX_TASKS),
    }))
    .filter((m: any) => m.title)
    .slice(0, MAX_MILESTONES);
  const tasks = (Array.isArray(p?.tasks) ? p.tasks : []).map(task).filter(Boolean).slice(0, MAX_TASKS);
  const archive = (Array.isArray(p?.archive) ? p.archive : [])
    .map((a: any) => ({ id: id(a?.id), why: line(a?.why, 200) || undefined }))
    .filter((a: any) => a.id)
    .slice(0, MAX_ARCHIVE);
  return { summary: line(p?.summary, 600), milestones, tasks, archive, ...(id(p?.project) ? { project: id(p.project) } : {}) };
}

const Task = Type.Object({
  id: Type.Optional(Type.String({ description: "Id of an existing task (t-…); omit for a new one" })),
  title: Type.String(),
  doneWhen: Type.Optional(Type.String()),
  next: Type.Optional(Type.Boolean({ description: "Do it soon" })),
});

export default function (pi: ExtensionAPI) {
  const mode = process.env.PILAS_PROPOSE;
  if (mode !== "1" && mode !== "review") return;
  const review = mode === "review";
  pi.registerTool({
    name: "plan_propose",
    label: "Propuesta de ruta",
    description: review
      ? "Propose changes to one project's route (one call per project, with its id in project): milestones or tasks to move between now (this month), next and later, new tasks, and tasks to archive. The user applies all or part with one click."
      : "Propose the project route: milestones in now (this month), next or later, with their tasks. The user applies all or part with one click. Send the whole proposal each time (it replaces the previous one); existing items go with their id.",
    // Con «cuando la ruta esté clara», GLM-5.4 escribía el borrador en el chat y esperaba confirmación.
    promptGuidelines: review
      ? ["Call plan_propose once for each project that needs changes, with only the changes."]
      : ["Whenever you suggest milestones or tasks (even a draft), send them with plan_propose instead of writing them in the chat."],
    parameters: Type.Object({
      summary: Type.String({ description: "1-3 sentences, in the user's language: what you propose and why" }),
      milestones: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.Optional(Type.String({ description: "Id of an existing milestone (m-…); omit for a new one" })),
            title: Type.String(),
            horizon: Type.Union([Type.Literal("now"), Type.Literal("next"), Type.Literal("later")]),
            targetDate: Type.Optional(Type.String({ description: "YYYY-MM-DD, only if the user gave a date" })),
            tasks: Type.Optional(Type.Array(Task)),
          }),
        ),
      ),
      tasks: Type.Optional(Type.Array(Task, { description: "Tasks without a milestone" })),
      archive: Type.Optional(Type.Array(Type.Object({ id: Type.String(), why: Type.Optional(Type.String()) }), { description: "Existing tasks to archive" })),
      // Solo en la revisión semanal (en la planeación, el proyecto es el de la conversación).
      ...(review ? { project: Type.String({ description: "Project id (p-…)" }) } : {}),
    }),
    async execute(_id, params) {
      const proposal = normalizeProposal(params);
      if (review && !proposal.project) throw new Error("Falta `project`: el id del proyecto (p-…), entre corchetes en el mensaje.");
      const nTasks = proposal.tasks.length + proposal.milestones.reduce((a: number, m: any) => a + m.tasks.length, 0);
      if (!proposal.milestones.length && !nTasks && !proposal.archive.length) {
        throw new Error("La propuesta está vacía: incluye al menos un hito, una tarea o algo que archivar.");
      }
      const parts = [`${proposal.milestones.length} hitos`, `${nTasks} tareas`];
      if (proposal.archive.length) parts.push(`${proposal.archive.length} para archivar`);
      const text = `Propuesta lista (${parts.join(", ")}). El usuario la ve en Pilas y la aplica con un clic, toda o una parte. No la repitas completa en el chat.`;
      return { content: [{ type: "text", text }], details: { proposal } };
    },
  });
}
