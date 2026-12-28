/**
 * Operar Pilas desde el chat: rutinas, tareas, proyectos y mandarle algo al usuario por Telegram. Una sola definición para los tres motores: Pi
 * (extensions/operar.ts), Claude Code (workers/claude-rpc.ts) y Codex (workers/codex-rpc.ts); cada uno solo la
 * entrega.
 *
 * Aquí no se decide nada: el alcance (desde un proyecto, solo lo suyo; desde General, lo que se nombre) y qué se
 * confirma siempre lo dice Pilas (src-tauri/src/operate.rs), que conoce el proyecto de la conversación por su base y
 * no por lo que diga el modelo. Dos vueltas por `queryPilas`: la primera revisa y trae lo que se va a hacer; si hay
 * que confirmarlo se pregunta con la tarjeta de permisos, y la segunda (`go`) lo hace.
 */
import { createHash } from "node:crypto";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { GuardRuntime } from "./guard-runtime.ts";
import { changesEnabled, queryPilas } from "./turns.ts";

const optional = (description: string) => Type.Optional(Type.String({ description }));
const PROJECT = "Project name, only when the user names one (default: this conversation's). From a project's conversation, only its own; from General, any";

/** Cómo las ve el modelo, sea cual sea el motor. */
export const OPERATE_SPECS = {
  routine_manage: {
    label: "Rutinas",
    snippet: "Schedule work Pilas does on its own: list, create, change, pause, run or delete routines",
    description:
      "Routines: work Pilas runs on its own at set times, even with its window closed. create (prompt, when) · update (only what changes) · pause · resume · run (once, now) · delete · list (with `routine`: its full prompt). " +
      "Pilas itself shows the user the routine and waits for their yes on create, update and delete, so call it directly instead of asking first. There are no one-time routines: something that happens once is a task with `due`.",
    parameters: Type.Object({
      action: StringEnum(["list", "create", "update", "pause", "resume", "run", "delete"] as const),
      routine: optional("Its id or exact name (all but list and create)"),
      title: optional("Short name"),
      prompt: optional("What to do each time, complete and in the user's language: it runs without seeing this conversation"),
      when: optional("In Spanish («cada lunes a las 9», «de lunes a viernes a las 8:30», «cada 2 horas») or a 5-field cron"),
      project: optional(PROJECT),
      permission: Type.Optional(StringEnum(["mirar", "seguro"] as const, { description: "mirar (default): only reads. seguro: may change the project's files; only if the work needs it" })),
      output: Type.Optional(StringEnum(["inbox", "file"] as const, { description: "inbox (default): a notice in Inicio. file: also a file in the project" })),
      missed: Type.Optional(StringEnum(["once", "skip"] as const, { description: "If the computer was off: run once on opening (default) or skip" })),
      model: optional("Only if the user names one"),
    }),
  },
  task_manage: {
    label: "Tareas",
    snippet: "See, create, change, start or delete the user's tasks in Pilas",
    description:
      "The user's tasks in Pilas (not your own steps for this turn). list (open ones; filter by project, status or query; with `task`: its notes) · create · update · move (status) · start (another agent works on it in its own conversation) · delete (Pilas asks the user first). " +
      "Create or start tasks only when the user asks for it; what they ask you to do here, do it here.",
    parameters: Type.Object({
      action: StringEnum(["list", "create", "update", "move", "start", "delete"] as const),
      task: optional("Its id or exact title (all but list and create)"),
      title: Type.Optional(Type.String()),
      notes: optional("Everything the task needs: whoever does it does not see this conversation"),
      done_when: optional("How to tell it is done"),
      due: optional("YYYY-MM-DD. From that day it shows under «Para hoy» in Inicio, with no other alert"),
      status: Type.Optional(StringEnum(["backlog", "next", "doing", "review", "done", "archived"] as const, { description: "move: where to. create: backlog (default) or next. list: filter" })),
      project: optional(PROJECT),
      query: optional("list: words to search"),
      start: Type.Optional(Type.Boolean({ description: "create: start it right away" })),
    }),
  },
  project_manage: {
    label: "Proyectos",
    snippet: "See, create, rename or archive the user's projects in Pilas",
    description: "The user's projects in Pilas. list · create (only from General; without folder Pilas makes one) · update (name, goal) · archive · unarchive.",
    parameters: Type.Object({
      action: StringEnum(["list", "create", "update", "archive", "unarchive"] as const),
      project: optional(PROJECT),
      name: optional("create, update: its name"),
      goal: optional("What the user wants to achieve"),
      folder: optional("create: an existing folder, only if the user gives one"),
    }),
  },
  telegram_send: {
    label: "Telegram",
    snippet: "Send the user files, images or a short message on their Telegram",
    description:
      "Send something to the user's own Telegram right now, also in the middle of a task: files (images show inline) and/or a short message. " +
      "Use it when they ask for it («mándamelo»), or when what they asked for from Telegram is a file: on the phone they cannot open paths of this computer. " +
      "In a conversation from Telegram your final answer already reaches them: do not send that text here.",
    parameters: Type.Object({
      text: optional("Markdown; with files, their caption"),
      files: Type.Optional(Type.Array(Type.String(), { description: "Paths, up to 10, 50 MB each" })),
    }),
  },
} as const;

export type OperateTool = keyof typeof OPERATE_SPECS;
/** Hay un Telegram emparejado (lo pone pool.rs al arrancar el proceso). */
export const telegramOn = (env: NodeJS.ProcessEnv = process.env): boolean => env.PILAS_TELEGRAM === "1";
/** Las que recibe el modelo: la de Telegram, solo si hay a quién mandarle. */
export const OPERATE_TOOLS = (Object.keys(OPERATE_SPECS) as OperateTool[]).filter((n) => n !== "telegram_send" || telegramOn());
export const isOperate = (name: string): name is OperateTool => Object.hasOwn(OPERATE_SPECS, name);

/** Solo en conversaciones de Pilas (`PILAS_RUN_ID`) y con una Pilas que contesta consultas. `PILAS_OPERATE=0` las
 *  apaga (para medir). */
export const operateEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => !!env.PILAS_RUN_ID && env.PILAS_OPERATE !== "0" && changesEnabled(env);

type Answer = { text?: string; error?: string; ask?: { key: string; reason: string; detail: string }; always?: boolean };
export type OperateResult = { text: string; isError?: boolean };

/** Hace lo que pidió el modelo. `who`: quién lo pide, para la tarjeta. Los errores vuelven como texto: el modelo los
 *  lee y corrige. */
export async function runOperate(tool: OperateTool, args: unknown, rt: GuardRuntime, who: string, signal?: AbortSignal): Promise<OperateResult> {
  const query = (go: boolean) => queryPilas({ kind: "operar", tool, args: args ?? {}, mode: rt.mode, ...(go ? { go } : {}) }, signal) as Promise<Answer | undefined>;
  const said = (r: Answer | undefined): OperateResult => {
    if (r?.text !== undefined) return { text: r.text };
    if (signal?.aborted) return { text: "La tarea se detuvo.", isError: true };
    return { text: r?.error ?? "Pilas no contestó: no se hizo.", isError: true };
  };
  const plan = await query(false);
  if (!plan?.ask) return said(plan);
  const { key, reason, detail } = plan.ask;
  // Mandarle algo a su propio Telegram no cambia nada: una rutina de «solo mirar» puede entregar así su reporte.
  const looks = rt.mode === "mirar" && tool !== "telegram_send";
  if (plan.always || rt.mode === "estricto" || looks) {
    // Cada confirmación es de ESTO: «permitir en esta sesión» no vale para la siguiente. Sin supervisión la clave
    // va sola: es la que se guarda con «Permitir y repetir».
    const own = rt.unattended ? key : `${key}#${createHash("sha256").update(`${reason}\n${detail}`).digest("hex").slice(0, 16)}`;
    const d = await rt.ask({ who, reason, detail, key: own, tool, confirm: true }, undefined, signal);
    if (d === "deny") {
      const why = signal?.aborted
        ? "La tarea se detuvo."
        : rt.unattended
          ? `Esta tarea corre sin supervisión y no tiene permiso para ${reason}. Quedó pendiente para el usuario. No lo intentes de otra forma: termina con lo que sí puedas y di qué faltó.`
          : `El usuario dijo que no a ${reason}: no se hizo. No lo repitas ni lo hagas de otra forma; pregúntale qué quiere cambiar.`;
      return { text: why, isError: true };
    }
  }
  return said(await query(true));
}
