/**
 * Cliente de proyectos y tareas (src-tauri/src/work.rs). Contratos: docs/PLAN-PROYECTOS.md §5.
 * Los estados y sus reglas viven en Rust (model.rs); la UI solo pide cambios y pinta el resultado.
 */
import { invoke } from "@tauri-apps/api/core";

export type TaskStatus = "backlog" | "next" | "doing" | "review" | "done" | "archived";
export type RunState = "queued" | "starting" | "working" | "waiting" | "needs_you" | "review" | "failed" | "stopped" | "closed";

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  backlog: "Backlog",
  next: "Siguiente",
  doing: "En curso",
  review: "Revisión",
  done: "Hecha",
  archived: "Archivada",
};

export const RUN_STATE_LABEL: Record<RunState, string> = {
  queued: "en cola",
  starting: "arrancando",
  working: "trabajando",
  waiting: "esperando turno",
  needs_you: "te necesita",
  review: "en revisión",
  failed: "falló",
  stopped: "detenida",
  closed: "cerrada",
};

/** Proyecto que existe siempre (tareas sueltas). */
export const GENERAL = "general";

export type Project = {
  id: string;
  name: string;
  goal: string;
  folder: string;
  defaultModel: string | null;
  permissionMode: "seguro" | "estricto" | "auto" | null;
  position: number;
  createdAt: number;
  archivedAt: number | null;
};

export type ProjectPatch = Partial<{
  name: string;
  goal: string;
  /** "" = volver al predeterminado */
  defaultModel: string;
  /** "" = el modo global */
  permissionMode: "" | "seguro" | "estricto" | "auto";
  position: number;
}>;

export type Task = {
  id: string;
  projectId: string;
  title: string;
  notes: string;
  doneWhen: string;
  status: TaskStatus;
  position: number;
  dueDate: string | null;
  today: boolean;
  source: "manual" | "quick" | "routine" | "plan" | "import";
  milestoneId: string | null;
  createdAt: number;
  updatedAt: number;
  doneAt: number | null;
};

export type NewTask = {
  title: string;
  projectId?: string;
  notes?: string;
  doneWhen?: string;
  status?: "backlog" | "next";
  dueDate?: string;
  today?: boolean;
  source?: Task["source"];
};

export type TaskPatch = Partial<{
  title: string;
  notes: string;
  doneWhen: string;
  /** AAAA-MM-DD; "" = sin fecha */
  dueDate: string;
  today: boolean;
  projectId: string;
}>;

export type TaskFilter = {
  projectId?: string;
  statuses?: TaskStatus[];
  /** Fecha local de hoy (AAAA-MM-DD): "para hoy" + vencidas o de hoy. */
  today?: string;
  query?: string;
  includeArchived?: boolean;
  limit?: number;
};

/** Fecha local AAAA-MM-DD (para el filtro "Hoy"). */
export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export const listProjects = (includeArchived = false) => invoke<Project[]>("projects_list", { includeArchived });
export const createProject = (name: string, goal?: string, folder?: string) =>
  invoke<Project>("project_create", { name, goal: goal ?? null, folder: folder ?? null });
export const getProject = (id: string) => invoke<Project | null>("project_get", { id });
export const updateProject = (id: string, patch: ProjectPatch) => invoke<Project>("project_update", { id, patch });
export const archiveProject = (id: string, archived = true) => invoke<Project>("project_archive", { id, archived });

export const listTasks = (filter: TaskFilter = {}) => invoke<Task[]>("tasks_list", { filter });
export const getTask = (id: string) => invoke<Task | null>("task_get", { id });
export const createTask = (task: NewTask) => invoke<Task>("task_create", { task });
export const updateTask = (id: string, patch: TaskPatch) => invoke<Task>("task_update", { id, patch });
/** Mover a otra columna (reglas en Rust) o reordenar dentro de la misma con `position`. */
export const moveTask = (id: string, to: TaskStatus, position?: number) =>
  invoke<Task>("task_move", { id, to, position: position ?? null });
