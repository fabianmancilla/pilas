/**
 * Cliente de proyectos y tareas (src-tauri/src/work.rs). Contratos: docs/PLAN-PROYECTOS.md §5.
 * Los estados y sus reglas viven en Rust (model.rs); la UI solo pide cambios y pinta el resultado.
 */
import type { Connector, ConnectorCheck, FoundConnector, NewConnector } from "./connectors";
import type { Github, Repo } from "./git";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { AttachmentPayload } from "./attachments";
import type { DesktopPermissions, PermKey } from "./desktop-perms";
import type { BackgroundItem } from "./running";
import { num } from "../ui/work/time";

export type TaskStatus = "backlog" | "next" | "doing" | "review" | "done" | "archived";
export type RunState = "queued" | "starting" | "working" | "waiting" | "needs_you" | "review" | "failed" | "stopped" | "closed";
/** Uso de un recurso del repartidor de turnos (broker.rs): modelo remoto, modelo local o escritorio. */
export type TurnUse = { resource: string; label: string; inUse: number; cap: number; waiting: number; /** El cupo se ajusta solo (z.ai sin uno puesto a mano). */ auto?: boolean };

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  backlog: "Backlog",
  next: "Siguiente",
  doing: "En curso",
  review: "Entregada",
  done: "Cerrada",
  archived: "Archivada",
};

export const RUN_STATE_LABEL: Record<RunState, string> = {
  queued: "en cola",
  starting: "arrancando",
  working: "trabajando",
  waiting: "esperando turno",
  needs_you: "tu turno",
  review: "entregada",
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
  permissionMode: "seguro" | "estricto" | "auto" | "mirar" | null;
  position: number;
  createdAt: number;
  archivedAt: number | null;
  /** Ejecuciones a la vez; null = automático (una por repositorio git hasta las copias aisladas). */
  maxParallel: number | null;
  /** Razonamiento de su modelo (docs/UX-RAZONAMIENTO.md); null = el del modelo. Falta con un Rust de antes. */
  defaultThinking?: string | null;
};

export type ProjectPatch = Partial<{
  name: string;
  goal: string;
  /** "" = volver al predeterminado */
  defaultModel: string;
  /** "" = el modo global */
  permissionMode: "" | "seguro" | "estricto" | "auto";
  position: number;
  /** 1 a 8; 0 = automático */
  maxParallel: number;
  /** Otra carpeta de trabajo (que ya exista). Las tareas que ya corren terminan en la suya. */
  folder: string;
  /** Razonamiento de su modelo; "" = el del modelo. Al cambiar el modelo se borra solo. */
  defaultThinking: string;
}>;

/** El proyecto (activo o archivado) que ya trabaja en una carpeta. */
export type FolderOwner = { id: string; name: string; archived: boolean };

/** Una carpeta para elegir (folders.rs). */
export type FolderEntry = {
  path: string;
  /** Como se ve: «Documentos», «Disco D:». */
  name: string;
  /** Es la raíz de un repositorio git. */
  git: boolean;
  project: FolderOwner | null;
  /** De dónde es («dev», «Documentos») o, en una unidad, su etiqueta. */
  hint: string | null;
  drive: boolean;
};

/** Una carpeta abierta en el explorador de Pilas; `path: null` = «Este equipo». */
export type FolderListing = { path: string | null; crumbs: { name: string; path: string }[]; folders: FolderEntry[]; more: number };

/** Lo que sirve para decidir sobre una carpeta elegida o soltada. */
export type FolderInfo = FolderEntry & {
  /** Dentro de un repositorio (aunque no sea su raíz). */
  repo: boolean;
  branch: string | null;
  /** Pilas la hizo: está en su carpeta de proyectos (~/Pilas). */
  made: boolean;
};

/** La carpeta que Pilas le haría a un proyecto nuevo; `path: null` mientras no hay nombre. */
export type NewFolder = { parent: string; path: string | null; taken: string | null };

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
  /** `planning`: conversación de «Planifica conmigo» (F4.3); `review`: corrida de la revisión semanal (F4.4). */
  kind: "work" | "planning" | "review";
  /** Sin memoria (Memoria M7): no usa ni guarda notas; su conversación no deja nada aprendido. */
  memoryOff?: boolean;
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
  /** Hito del mismo proyecto (F4). */
  milestoneId?: string;
  kind?: Task["kind"];
};

export type TaskPatch = Partial<{
  title: string;
  notes: string;
  doneWhen: string;
  /** AAAA-MM-DD; "" = sin fecha */
  dueDate: string;
  today: boolean;
  /** Mover a otro proyecto (pierde su hito). */
  projectId: string;
  /** Hito del proyecto; "" = sin hito. */
  milestoneId: string;
  /** Sin memoria (M7). */
  memoryOff: boolean;
}>;

export type TaskFilter = {
  projectId?: string;
  statuses?: TaskStatus[];
  /** Fecha local de hoy (AAAA-MM-DD): "para hoy" + vencidas o de hoy. */
  today?: string;
  query?: string;
  includeArchived?: boolean;
  /** Más recientes primero (por última modificación). */
  recent?: boolean;
  limit?: number;
  /** Solo las que tienen hito. */
  inMilestones?: boolean;
};

/** Fecha local AAAA-MM-DD (para el filtro "Hoy"). */
export function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export const listProjects = (includeArchived = false) => invoke<Project[]>("projects_list", { includeArchived });
/** Lo que devuelve «Eliminar» de una tarea: `token` para «Deshacer» (mientras Pilas siga abierta). */
export type Deleted = { token: string; title: string; changedFiles: number };
/** Eliminar una tarea con sus intentos y conversaciones (no mientras trabaja). */
export const deleteTask = (id: string) => invoke<Deleted>("task_delete", { id });
export const restoreTask = (token: string) => invoke<Task>("task_restore", { token });
/** Vista previa: abrir un archivo de la tarea con el programa de Windows (preview.rs). */
export const previewOpen = (runId: string, rel: string) => invoke<void>("preview_open", { runId, rel });
/** Un archivo de Office dibujado en páginas PNG por el Office instalado (preview.rs, con caché). En macOS,
 *  si Office no puede, lo dibuja Quick Look: `html` (todo el documento) o una sola página, con `note`. */
export type OfficePages = { pages: string[]; html?: string | null; note?: string | null };
export const previewOffice = (runId: string, rel: string) => invoke<OfficePages>("preview_office", { runId, rel });
/** «Mostrar en Finder / en el Explorador»: la carpeta del archivo, con él seleccionado (preview.rs). */
export const previewReveal = (runId: string, rel: string) => invoke<void>("preview_reveal", { runId, rel });
/** Una versión de un archivo según el diario de cambios (preview.rs › preview_versions), la más vieja primero. */
export type PreviewVersion = { hash: string; at: number; title: string; runId: string; current: boolean; outside: boolean };
export const previewVersions = (runId: string, rel: string) => invoke<PreviewVersion[]>("preview_versions", { runId, rel });
/** Cuándo cambió y su tamaño (`null`: ya no existe). */
export const previewStat = (runId: string, rel: string) => invoke<{ at: number; size: number } | null>("preview_stat", { runId, rel });
/** «Ventana aparte»: el archivo (o la app) en su propia ventana. */
export const previewWindow = (runId: string, rel: string, kind: string, taskId: string, title: string) => invoke<void>("preview_window", { runId, rel, kind, taskId, title });
/** ¿Responde algo en localhost:<puerto>? */
export const previewProbe = (port: number) => invoke<boolean>("preview_probe", { port });
/** Lo que va escrito de la página que se ve en el marco `key` (SafeFrame.tsx). */
export const previewDraft = (key: string, html: string) => invoke<void>("preview_draft", { key, html });
/** ¿Contesta ese marco, cuya dirección empieza con `prefix`? De paso se anota su proceso. `unknown`: aquí no se sabe. */
export const previewPulse = (key: string, prefix: string) => invoke<"alive" | "silent" | "unknown">("preview_pulse", { key, prefix });
/** Ese marco ya se quitó: fuera su borrador y su proceso. */
export const previewEnd = (key: string, stuck: boolean) => invoke<boolean>("preview_end", { key, stuck });
/** ¿La ventana atiende al ratón? `blocked`: un marco se quedó con él. `unknown`: aquí no se sabe. */
export const previewMouse = () => invoke<"ok" | "blocked" | "unknown">("preview_mouse");
/** Vuelve a cargar esta ventana para devolverle el ratón (work/rescue.ts guarda antes lo tuyo). */
export const previewRescue = () => invoke<boolean>("preview_rescue");
/** Desde una ventana aparte: el texto va a tu mensaje en esa tarea, en la ventana principal. */
export const previewToMain = (taskId: string, text: string) => invoke<void>("preview_to_main", { taskId, text });
/** Un archivo que apareció en la conversación de una ejecución, listo para el visor (visor.rs). `rel` va
 *  a `previewUrl`: dentro de la carpeta de la tarea, la ruta de siempre; fuera, `__ver/<id>/<nombre>`. */
export type VisorFile = { rel: string; path: string; name: string; kind: "page" | "image" | "doc" | "office" | "pdf"; bytes: number; inside: boolean };
/** Rust solo lo aprueba si la mención está en la conversación, existe, es de un tipo que se ve y no es enorme. */
export const visorFile = (runId: string, mention: string) => invoke<VisorFile>("visor_file", { runId, mention });
/** Un archivo que se puede ver y que dejó una tarea del proyecto (changes.rs › project_artifacts). */
export type Artifact = { runId: string; taskId: string; title: string; rel: string; kind: "page" | "image" | "doc" | "office" | "pdf" | "video"; versions: number; at: number };
export const projectArtifacts = (projectId: string) => invoke<Artifact[]>("project_artifacts", { projectId });
/** En `folder` (una que ya tienes) o en una carpeta nueva con su nombre, dentro de `parent` o de ~/Pilas. */
export const createProject = (name: string, goal?: string, folder?: string, parent?: string | null) =>
  invoke<Project>("project_create", { name, goal: goal ?? null, folder: folder ?? null, parent: parent ?? null });
/** La carpeta que Pilas le haría a un proyecto con ese nombre (sin crearla). */
export const projectFolderFor = (name: string, parent?: string | null) => invoke<NewFolder>("project_folder_for", { name, parent: parent ?? null });
/** Deshacer «proyecto nuevo» o «abrir carpeta» (solo si aún no tiene nada). `removeFolder`: la carpeta la hizo Pilas; se borra si sigue vacía. Devuelve si la borró. */
export const discardProject = (id: string, removeFolder: boolean) => invoke<boolean>("project_discard", { id, removeFolder });
export const listFolders = (path?: string | null) => invoke<FolderListing>("folders_list", { path: path ?? null });
/** Git de los repos que toca una ejecución (git.rs). */
export const gitState = (runId: string) => invoke<Repo[]>("git_state", { runId });
export const gitGithub = (runId: string, root: string) => invoke<Github>("git_github", { runId, root });
export const gitCommit = (runId: string, root: string, message: string, all: boolean, branch: string | null) => invoke<void>("git_commit", { runId, root, message, all, branch });
export const gitPush = (runId: string, root: string) => invoke<void>("git_push", { runId, root });
export const gitPrCreate = (runId: string, root: string, pr: { title: string; body: string; base: string; draft: boolean }) => invoke<string>("git_pr_create", { runId, root, ...pr });
/** Los archivos de una carpeta, para mencionarlos con @ (files.rs): relativos a ella y con `/`. */
export const projectFiles = (cwd: string) => invoke<string[]>("project_files", { cwd });
export const suggestedFolders = () => invoke<FolderEntry[]>("folders_suggested");
export const folderInfo = (path: string) => invoke<FolderInfo>("folder_info", { path });
/** La ventana se actualizó en caliente, pero la Pilas que corre (Rust) es la de antes y no conoce ese comando. */
export const needsRestart = (e: unknown) => /command \S+ not found/i.test(String(e));
export const getProject = (id: string) => invoke<Project | null>("project_get", { id });
export const updateProject = (id: string, patch: ProjectPatch) => invoke<Project>("project_update", { id, patch });
export const archiveProject = (id: string, archived = true) => invoke<Project>("project_archive", { id, archived });

export const listTasks = (filter: TaskFilter = {}) => invoke<Task[]>("tasks_list", { filter });
export const getTask = (id: string) => invoke<Task | null>("task_get", { id });
/** `attachments`: lo que pegaste o adjuntaste (src-tauri/src/attachments.rs); sus rutas van a las notas. */
export const createTask = (task: NewTask, attachments?: AttachmentPayload[]) =>
  invoke<Task>("task_create", attachments?.length ? { task, attachments } : { task });
export const updateTask = (id: string, patch: TaskPatch) => invoke<Task>("task_update", { id, patch });
/** Mover a otra columna (reglas en Rust) o reordenar dentro de la misma con `position`. */
export const moveTask = (id: string, to: TaskStatus, position?: number) =>
  invoke<Task>("task_move", { id, to, position: position ?? null });

// ─────────────── Ruta (F4): hitos en Ahora · Siguiente · Después ───────────────

export type Horizon = "now" | "next" | "later";
export const HORIZONS: Array<[Horizon, string, string]> = [
  ["now", "Ahora", "este mes"],
  ["next", "Siguiente", "lo que sigue"],
  ["later", "Después", "ideas y más adelante"],
];
export type Confidence = "alta" | "media" | "baja";

export type Milestone = {
  id: string;
  projectId: string;
  title: string;
  horizon: Horizon;
  confidence: Confidence | null;
  /** AAAA-MM-DD, solo si tú la pones. */
  targetDate: string | null;
  notes: string;
  position: number;
  createdAt: number;
  updatedAt: number;
  /** Lo cerraste (pasa a «Hechos»); llegar al 100 % no lo cierra solo. */
  doneAt: number | null;
  /** Tareas del hito sin las archivadas. */
  total: number;
  done: number;
};

export type NewMilestone = { projectId: string; title: string; horizon?: Horizon; confidence?: Confidence; targetDate?: string; notes?: string; position?: number };
export type MilestonePatch = Partial<{
  title: string;
  horizon: Horizon;
  /** "" = sin confianza */
  confidence: Confidence | "";
  /** AAAA-MM-DD; "" = sin fecha */
  targetDate: string;
  notes: string;
  position: number;
  /** Cerrar o reabrir. */
  done: boolean;
}>;

export const milestonesList = (projectId: string) => invoke<Milestone[]>("milestones_list", { projectId });
export const milestoneCreate = (input: NewMilestone) => invoke<Milestone>("milestone_create", { input });
export const milestoneUpdate = (id: string, patch: MilestonePatch) => invoke<Milestone>("milestone_update", { id, patch });
/** Devuelve las tareas que quedaron sin hito. */
export const milestoneDelete = (id: string) => invoke<string[]>("milestone_delete", { id });
export const roadmapExport = (projectId: string, save = false) =>
  invoke<{ markdown: string; path: string | null }>("roadmap_export", { projectId, save });

// ─────────────── Propuestas de ruta (F4.3 «Planifica conmigo», F4.4 revisión semanal) ───────────────

/** Sin `id`: nueva. Con `id`: una que ya existe (se le pone el hito o pasa a Siguiente). */
export type ProposedTask = { id?: string | null; title: string; doneWhen?: string | null; next?: boolean };
export type ProposedMilestone = { id?: string | null; title: string; horizon: Horizon; targetDate?: string | null; tasks: ProposedTask[] };
export type ProposalBody = {
  summary: string;
  milestones: ProposedMilestone[];
  tasks: ProposedTask[];
  archive: Array<{ id: string; why?: string | null }>;
  project?: string | null;
};
export type ApplyReport = { milestonesCreated: number; milestonesUpdated: number; tasksCreated: number; tasksUpdated: number; archived: string[]; skipped: string[]; /** Lo que no aceptaste (roadmap.rs): no se vuelve a proponer. */ declined?: string[] };
export type Proposal = {
  id: string;
  projectId: string;
  /** La conversación que la propuso. */
  taskId: string;
  runId: string;
  body: ProposalBody;
  /** `replaced`: llegó una más nueva. */
  state: "open" | "applied" | "dismissed" | "replaced";
  createdAt: number;
  resolvedAt: number | null;
  result: ApplyReport | null;
  /** Cómo están hoy los hitos y tareas que menciona por id. */
  refs: {
    milestones: Record<string, { title: string; horizon: Horizon; done: boolean }>;
    tasks: Record<string, { title: string; status: TaskStatus; milestoneId: string | null }>;
  };
};

/** «Planifica conmigo»: conversación de planeación nueva (con lo que quieres lograr; puede ir vacío). */
export const planStart = (projectId: string, text: string, model?: string) =>
  invoke<RunAndTask>("plan_start", { projectId, text, model: model ?? null });
export const proposalsList = (q: { projectId?: string; taskId?: string; openOnly?: boolean }) =>
  invoke<Proposal[]>("proposals_list", { projectId: q.projectId ?? null, taskId: q.taskId ?? null, openOnly: q.openOnly ?? false });
/** `keys`: lo marcado (`m0` hito, `m0.t1` su tarea, `t2` sin hito, `a0` archivar); sin `keys`, todo. */
export const proposalApply = (id: string, keys?: string[]) => invoke<{ proposal: Proposal; report: ApplyReport }>("proposal_apply", { id, keys: keys ?? null });
export const proposalDismiss = (id: string) => invoke<Proposal>("proposal_dismiss", { id });

// ─────────────────────── Ejecuciones (pool.rs) ───────────────────────

export type Run = {
  id: string;
  taskId: string;
  attempt: number;
  state: RunState;
  model: string | null;
  permissionMode: "seguro" | "estricto" | "auto" | "mirar" | null;
  sessionFile: string | null;
  cwd: string;
  worktree: string | null;
  baseBranch: string | null;
  /** "editando policy.ts", "corriendo npm test"… */
  activity: string | null;
  planJson: string | null;
  tokensIn: number;
  tokensOut: number;
  cost: number;
  summary: string | null;
  error: string | null;
  origin: string;
  routineId: string | null;
  unattended: boolean;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  /** Quién hizo el trabajo: null = el modelo; "claude_code" = el modelo se lo pasó a Claude Code. */
  via: string | null;
  /** Empezó sin cambios de intentos anteriores en la carpeta. */
  fromScratch: boolean;
  /** Lo que ya llevaba la conversación al empezar (si continúa otra): `cost` y los tokens son de toda la conversación. */
  costBase: number;
  /** Claude Code y subagentes (no salen en las cuentas de Pi). */
  extraCost: number;
  tokensInBase: number;
  tokensOutBase: number;
  /** Rutinas sin supervisión: lo que necesitaba permiso y se negó («Permitir y repetir»). */
  denied: Denied[];
  /** Razonamiento elegido para este intento; null = el de su modelo. Falta con un Rust de antes. */
  thinking?: string | null;
};

/** Un permiso que una rutina sin supervisión no tuvo (`key` como en engine/lib/policy.ts). */
export type Denied = { key: string; reason: string; detail: string };

/** Lo que costó esta ejecución: su parte de la conversación + Claude Code y subagentes (F2.9). */
export const ownCost = (r: Run) => Math.max(0, r.cost - (r.costBase ?? 0)) + (r.extraCost ?? 0);
export const ownTokens = (r: Run) => ({ in: Math.max(0, r.tokensIn - (r.tokensInBase ?? 0)), out: Math.max(0, r.tokensOut - (r.tokensOutBase ?? 0)) });
/** $0.42 · $0.021 · $12.30: tres decimales solo para montos chicos. */
export const fmtUsd = (usd: number) => (usd <= 0 ? "$0" : usd < 0.001 ? "<$0.001" : `$${num(usd, usd >= 0.1 ? 2 : 3)}`);
/** Inicio del mes local en ms. */
export const monthStart = (d = new Date()) => new Date(d.getFullYear(), d.getMonth(), 1).getTime();

export type ProjectCost = { projectId: string; name: string; total: number; since: number; runs: number };
/** Inicio › «Mientras no estabas» (Rust: `away_summary`). */
export type AwaySummary = {
  done: number;
  failed: number;
  waiting: number;
  /** Corridas de rutinas que terminaron (su resultado está en su aviso). */
  routines: number;
  cost: number;
  tasks: Array<{ taskId: string; title: string; failed: boolean }>;
};
export const awaySummary = (since: number) => invoke<AwaySummary>("away_summary", { since });
export const costsByProject = (since: number) => invoke<ProjectCost[]>("costs_by_project", { since });

export type InboxItem = {
  id: string;
  kind: "permission" | "question" | "review" | "failure" | "info" | string;
  projectId: string | null;
  taskId: string | null;
  runId: string | null;
  title: string;
  body: string;
  payload: string | null;
  createdAt: number;
  resolvedAt: number | null;
  resolution: string | null;
};

/** Evento crudo de Pi (docs/json.md de Pi). */
export type PiRecord = { type: string; [key: string]: any };

/** Un solo canal para todo (pool.rs → AppEvent). Los crudos solo llegan de ejecuciones adjuntas. */
export type AppEvent =
  | { kind: "runEvent"; runId: string; data: PiRecord }
  /** Latido de una ejecución viva (pool.rs): cuánto lleva su proceso sin mandar nada. */
  | { kind: "runPulse"; runId: string; idleMs: number }
  /** Lo que corre de fondo en una ejecución, de cualquiera (runs.rs): vacío = ya no hay nada. */
  | { kind: "backgroundChanged"; runId: string; items: BackgroundItem[] }
  | { kind: "runStderr"; runId: string; line: string }
  | { kind: "runProcess"; runId: string; pid: number; alive: boolean; code: number | null }
  | { kind: "runChanged"; run: Run }
  | { kind: "taskChanged"; task: Task }
  | { kind: "taskDeleted"; taskId: string; projectId: string }
  /** Una conversación eliminó una tarea o cambió los proyectos (src-tauri/src/operate.rs). */
  | { kind: "taskTrashed"; deleted: Deleted }
  | { kind: "projectsChanged" }
  | { kind: "inboxChanged"; item: InboxItem | null }
  | { kind: "changesChanged"; runId: string }
  | { kind: "poolChanged"; active: number; queued: number; live: number; maxActive: number; turns: TurnUse[] }
  /** Lo que escribiste y ya nadie va a leer: la detuviste desde otro lado, falló o se cayó. Regresa a su caja. `resend`: ni empezó con ello. */
  | { kind: "unread"; runId: string; taskId: string; texts: string[]; resend: boolean }
  /** *Salir* (bandeja, `pilas --salir`) con tareas trabajando: la ventana pregunta antes. */
  | { kind: "quitRequested"; active: number }
  /** Clic en un aviso de Windows (o abrir Pilas después de uno): Inicio, con ese aviso marcado. */
  | { kind: "attentionRequested"; itemId: string | null }
  /** Volviste a Pilas después de un buen rato (presence.rs): «Mientras no estabas» desde `since`. */
  | { kind: "returned"; since: number }
  /** Pregunta, permiso o falla con la ventana al frente: lo avisa la ventana (no Windows). */
  | { kind: "notice"; items: InboxItem[] }
  /** Cambió una rutina o la pausa de todas (bandeja): la vista Rutinas recarga. */
  | { kind: "routinesChanged"; paused: boolean }
  /** Cambiaron los modelos de Claude Code que se ofrecen (claude_models.rs). */
  | { kind: "modelsChanged" }
  /** El atajo global (system.rs) trajo la ventana al frente: abrir la captura rápida. */
  | { kind: "quickCapture" }
  /** Soltaste algo del Explorador sobre la ventana (folders.rs): las carpetas y cuántos archivos. */
  | { kind: "folderDropped"; folders: string[]; files: number }
  /** Una conversación propuso una ruta (F4.3) o la revisión semanal (F4.4). */
  | { kind: "proposalChanged"; projectId: string; taskId: string }
  /** Retrospectiva de una conversación (retro.rs): en cola, corriendo, hecha (con su resultado) o con error. */
  | {
      kind: "retroChanged";
      runId: string;
      taskId: string | null;
      projectId: string | null;
      sessionFile: string;
      state: "queued" | "running" | "done" | "error";
      result: RetroJobResult | null;
      error: string | null;
    };

/** Lo que devuelve el ayudante de la retrospectiva (engine/helpers/retro.ts). */
export type RetroJobResult = {
  /** hecha · sigue (le quedan partes) · omitida (subagente o pocos turnos) · al día (sin cambios desde la última) · ocupada */
  status: "hecha" | "sigue" | "omitida" | "al día" | "ocupada";
  reason?: string;
  episode?: string | null;
  lessons?: Array<{ status: string; text: string }>;
  feedback?: number;
  skills?: Array<{ action?: string; name: string }>;
  userTurns?: number;
  model?: string;
  ms?: number;
};

export type RetroJobView = { runId: string; sessionFile: string; state: "queued" | "running" };

/** Proyecto › Historial: un episodio por conversación terminada. */
export type HistoryEntry = {
  noteId: string;
  text: string;
  at: number;
  sessionFile: string | null;
  taskId: string | null;
  taskTitle: string | null;
  retro: RetroResult | null;
};
export type History = { entries: HistoryEntry[]; memoryError: string | null };

export type PromptMode = "prompt" | "steer" | "follow_up";

/** Plan que publica el agente con `task_plan` (F2.8): pasos y cuántos van hechos. */
export type Plan = { steps: string[]; done: number };
export function planOf(run: Pick<Run, "planJson"> | null | undefined): Plan | null {
  if (!run?.planJson) return null;
  try {
    const p = JSON.parse(run.planJson) as Plan;
    return Array.isArray(p.steps) && p.steps.length ? { steps: p.steps.map(String), done: Math.max(0, Math.min(Number(p.done) || 0, p.steps.length)) } : null;
  } catch {
    return null;
  }
}

/** Retrospectiva de una ejecución ahora (la hace Pilas, una a la vez). */
export const retroNow = (runId: string) => invoke<void>("retro_now", { runId });
export const retroJobs = () => invoke<RetroJobView[]>("retro_jobs");
export const projectHistory = (projectId: string) => invoke<History>("project_history", { projectId });
/** La última retrospectiva guardada de la conversación de una ejecución (`result.skipped` si se omitió). */
export const retroOfRun = (runId: string) => invoke<RetroView | null>("retro_of_run", { runId });
export type RunAndTask = { run: Run; task: Task; reverted?: RevertReport };
export type QuickStart = {
  message: string;
  projectId?: string;
  cwd?: string;
  title?: string;
  model?: string;
  permissionMode?: string;
  /** Razonamiento (docs/UX-RAZONAMIENTO.md); sin él, el del modelo. */
  thinking?: string;
  attach?: boolean;
  /** Lo que pegaste o adjuntaste (src-tauri/src/attachments.rs). */
  attachments?: AttachmentPayload[];
};

/** La ventana se suscribe una vez; la suscripción más reciente reemplaza a la anterior. */
export function subscribe(onEvent: (e: AppEvent) => void): Promise<void> {
  const channel = new Channel<AppEvent>();
  channel.onmessage = onEvent;
  return invoke("app_subscribe", { onEvent: channel });
}

export const quickStart = (input: QuickStart) => invoke<RunAndTask>("task_quick_start", { input });
/** Una tarea cuyo chat dice lo buscado (Ctrl+K › En conversaciones): el pedazo y quién lo dijo. */
export type ConversationHit = { taskId: string; title: string; projectId: string; role: "user" | "assistant"; at: number | null; snippet: string };
export const searchConversations = (query: string, limit = 6) => invoke<ConversationHit[]>("conversations_search", { query, limit });
export const runPrompt = (runId: string, message: string, mode: PromptMode = "prompt", attachments?: AttachmentPayload[]) =>
  invoke<Run>("run_prompt", attachments?.length ? { runId, message, mode, attachments } : { runId, message, mode });
/** Miniatura (`data:` URL) de un adjunto de imagen que ya se mandó; solo de la carpeta de adjuntos. */
export const attachmentPreview = (path: string) => invoke<string | null>("attachment_preview", { path });
/** Abre un adjunto que ya se mandó con su programa (Vista previa, Excel…). */
export const attachmentOpen = (path: string) => invoke<void>("attachment_open", { path });
/** `resume`: corta y sigue con lo que no había leído (así se corrige el rumbo); si no, eso regresa a la caja (evento `unread`). */
export const runStop = (runId: string, resume = false) => invoke<Run>("run_stop", { runId, resume });
/** «Forzar»: cierra solo el proceso de esa tarea (con lo que lanzó). La conversación se conserva. */
export const runForce = (runId: string) => invoke<Run>("run_force", { runId });
/** Subagentes y comandos vivos por ejecución («En marcha»). */
export const backgroundList = () => invoke<Record<string, BackgroundItem[]>>("background_list");
/** Detiene uno, de cualquier tarea. `false`: no contestó y sigue corriendo. */
export const backgroundStop = (runId: string, id: string) => invoke<boolean>("background_stop", { runId, id });

/** Un archivo que cambió una ejecución (cola de cambios por archivo, src-tauri/src/changes.rs). */
/** Dónde quedaron los cambios de un intento en un archivo (comparando con el archivo de hoy). */
export type FileState = "applied" | "undone" | "partial" | "conflict" | "missing";
export const FILE_STATE_LABEL: Record<FileState, string> = {
  applied: "aplicado",
  undone: "deshecho",
  partial: "en parte",
  conflict: "cambió después",
  missing: "sin copia",
};
export type FileChange = {
  path: string;
  /** Para pedir su revisión o deshacerlo. */
  key: string;
  edits: number;
  added: number;
  removed: number;
  /** No existía antes de su primer cambio. */
  created: boolean;
  lastAt: number;
  /** Otras tareas que también lo cambiaron mientras esta trabajaba (o con cambios sin aceptar en él). */
  also: { runId: string; taskId: string; title: string; state: RunState }[];
  state: FileState | null;
  /** Por qué no se puede deshacer ni volver a aplicar. */
  why: string | null;
};
export const runChanges = (runId: string) => invoke<FileChange[]>("run_changes", { runId });
export type DiffLine = { t: " " | "-" | "+"; s: string };
export type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: DiffLine[] };
/** Cambios seguidos de un intento en un archivo; si alguien más lo cambió en medio, son varios tramos. */
export type Segment = { edits: number; at: number; between: string[]; hunks: Hunk[]; missing: boolean };
export type FileReview = {
  path: string;
  key: string;
  created: boolean;
  segments: Segment[];
  /** Contenido final de un archivo que creó (documentos), hasta 256 KB. */
  text: string | null;
  /** Líneas del diff que no se mandaron (muy grande). */
  omitted: number;
  state: FileState;
  why: string | null;
};
export const runFileReview = (runId: string, key: string) => invoke<FileReview>("run_file_review", { runId, key });
export type RevertReport = { done: string[]; skipped: { path: string; why: string }[] };
/** Deshace (o vuelve a aplicar) los cambios de un intento en sus archivos (o solo en `keys`). */
export const runRevert = (runId: string, opts: { keys?: string[]; redo?: boolean } = {}) =>
  invoke<RevertReport>("run_revert", { runId, keys: opts.keys ?? null, redo: opts.redo ?? false });
/** Quedarme con este intento: la carpeta queda con sus cambios (deshace los de los demás). */
export const runKeepAttempt = (runId: string) => invoke<RevertReport>("run_keep_attempt", { runId });
export const runRpc = <T = any>(runId: string, command: Record<string, unknown>, timeoutMs?: number) =>
  invoke<{ success: boolean; data?: T; error?: string; command: string }>("run_rpc", { runId, command, timeoutMs: timeoutMs ?? null });
export const runDialogReply = (runId: string, dialogId: string, reply: Record<string, unknown>) =>
  invoke<void>("run_dialog_reply", { runId, dialogId, reply });
export const runAttach = (runId: string) => invoke<void>("run_attach", { runId });
export const runDetach = (runId: string) => invoke<void>("run_detach", { runId });
/** `thinking`: el razonamiento ("" = volver al del modelo); con otro `model` y sin él, vuelve al del modelo nuevo. */
export const runSetOptions = (runId: string, opts: { model?: string; permissionMode?: string; thinking?: string }) =>
  invoke<Run>("run_set_options", { runId, model: opts.model ?? null, permissionMode: opts.permissionMode ?? null, thinking: opts.thinking ?? null });
export const runAccept = (runId: string) => invoke<RunAndTask>("run_accept", { runId });
/** Deshacer «Cerrar»: la conversación vuelve a como estaba, con sus avisos. `position`: el lugar que tenía su tarea en su columna. */
export const runReopen = (runId: string, position?: number) => invoke<RunAndTask>("run_reopen", { runId, position: position ?? null });
/** Descartar; con `undo`, antes deshace los cambios en archivos de todos los intentos de la tarea. */
export const runDiscard = (runId: string, undo = false) => invoke<RunAndTask>("run_discard", { runId, undo });
/** Otro intento: conversación nueva con el contexto de la tarea (+ instrucciones opcionales). Con
 *  `undoPrevious` empieza desde cero (deshace antes los cambios de los intentos anteriores); `via:
 *  "claude_code"` = el modelo le pasa el trabajo a Claude Code. */
export const runNewAttempt = (
  taskId: string,
  opts: { message?: string; model?: string; permissionMode?: string; via?: string | null; undoPrevious?: boolean; thinking?: string } = {},
) =>
  invoke<{ run: Run; reverted?: RevertReport } | Run>("run_new_attempt", {
    run: { taskId, model: opts.model ?? null, permissionMode: opts.permissionMode ?? null, via: opts.via ?? null, thinking: opts.thinking || null },
    message: opts.message ?? null,
    undoPrevious: opts.undoPrevious ?? false,
  }).then((r) => ("run" in r ? r : { run: r })); // una Pilas de antes devuelve la ejecución sola

/** «Deshice 3 archivos» / «…; no pude con notas.md: alguien cambió esa misma parte». */
export function revertSummary(r: RevertReport, verb = "Deshice"): string {
  const name = (p: string) => p.split(/[\\/]/).pop() ?? p;
  const done = r.done.length === 0 ? "" : r.done.length === 1 ? `${verb} ${name(r.done[0])}` : `${verb} ${r.done.length} archivos`;
  const skipped = r.skipped.map((s) => `${name(s.path)}: ${s.why}`).join("; ");
  if (!skipped) return done ? `${done}.` : "No había nada que cambiar.";
  return `${done ? `${done}; no` : "No"} pude con ${skipped}.`;
}
/** Ejecuciones abiertas (no cerradas) con su tarea. */
export const runsOpen = () => invoke<RunAndTask[]>("runs_open");
export type TaskRunInput = {
  taskId: string;
  message?: string;
  model?: string;
  permissionMode?: string;
  /** Razonamiento (docs/UX-RAZONAMIENTO.md); sin él, el del modelo (al continuar, el de la conversación). */
  thinking?: string;
  /** Seguir la conversación del último intento (tarea hecha o importada). */
  continueLast?: boolean;
  attach?: boolean;
  /** Lo que pegaste o adjuntaste (src-tauri/src/attachments.rs). */
  attachments?: AttachmentPayload[];
};
/** «Otro camino» desde un mensaje tuyo: un intento nuevo que sigue una copia de la conversación hasta justo antes
 *  de él (`nth`: cuál, 0 = el primero; `said`: su texto) con `message` en su lugar. */
export const runFork = (runId: string, nth: number, said: string, message: string, attachments?: AttachmentPayload[]) =>
  invoke<RunAndTask>("run_fork", { runId, nth, said, message, attachments: attachments ?? null });
/** ▶ Ejecutar una tarea existente (su contexto va en el primer mensaje) o continuar su conversación. */
export const taskRun = (input: TaskRunInput) => invoke<RunAndTask>("task_run", { input });
export const openProjectFolder = (id: string) => invoke<void>("project_open_folder", { id });
/** Modo de permisos global. Mientras nadie lo cambie no hay archivo y el guardián usa «seguro» (guard-runtime.ts). */
export const permissionsGlobal = async () => (await invoke<"seguro" | "estricto" | "auto" | "mirar" | null>("permissions_global")) ?? "seguro";
export const runsOfTask = (taskId: string) => invoke<Run[]>("runs_list", { taskId });
export const getRun = (runId: string) => invoke<Run | null>("run_get", { runId });

export const listInbox = (openOnly = true, limit?: number) => invoke<InboxItem[]>("inbox_list", { openOnly, limit: limit ?? null });
export const resolveInbox = (id: string, resolution?: string) => invoke<boolean>("inbox_resolve", { id, resolution: resolution ?? null });
/** Deshacer la «×» de Inicio: el aviso vuelve (sin volver a avisar en Windows). */
export const reopenInbox = (id: string) => invoke<boolean>("inbox_reopen", { id });
/** Avisos de Windows para Pregunta, Permiso y Falla (Ajustes): "0" los apaga. */
export const NOTIFY_KEY = "notify.windows";
/** Un aviso de Windows de muestra. */
export const notifyTest = () => invoke<void>("notify_test");

export type SessionView = {
  path: string;
  id: string | null;
  cwd: string | null;
  name: string | null;
  parentSession: string | null;
  model: string | null;
  messages: any[];
  /** Subagentes terminados de esa conversación (entradas `subagents:record`); falta en Pilas de antes. */
  subagents?: Array<{ id: string; type?: string; description?: string; status?: string; startedAt?: number; completedAt?: number; sessionFile?: string; result?: string }>;
};
/** Conversación guardada, sin arrancar Pi. */
export const readSession = (path: string) => invoke<SessionView>("session_read", { path });

export const getSetting = (key: string) => invoke<string | null>("settings_get", { key });
/** Instancia de prueba (scripts/ui/lanzar-prueba.mjs): la barra superior lo dice. */
export const appInfo = () => invoke<{ test: boolean }>("app_info");
/** Salir de Pilas: sin `force`, si algo trabaja Rust pregunta primero (evento quitRequested). */
export const quitApp = (force = false) => invoke<void>("app_quit", { force });
export const setSetting = (key: string, value: string) => invoke<void>("settings_set", { key, value });

// ── Versiones de Pi (Ajustes › Pi; src-tauri/src/pi_update.rs) ──
export type PiCheck = { key: string; name: string; ok: boolean; detail: string };
/** `prueba.json` de una versión instalada aparte. */
export type PiTest = { ok: boolean; version: string; model: string; at: string; checks: PiCheck[]; prompt: { before: number | null; after: number | null } | null };
export type PiNote = { version: string; date: string | null; text: string };
export type PiStatus = {
  /** La que trae Pilas (engine/). */
  bundled: string | null;
  /** Con la que arrancan las tareas nuevas. */
  current: string | null;
  previous: string | null;
  installed: { version: string; test: PiTest | null }[];
  latest: { latest: string; date: string | null; notes: PiNote[] } | null;
  checkedAt: number | null;
  /** Versión que se está instalando y probando. */
  busy: string | null;
  /** Pasos de esa prueba: `{step, state: "run"|"ok"|"fail", detail}` y al final el resultado (`done`). */
  progress: ({ step: string; state: "run" | "ok" | "fail"; detail: string } | (PiTest & { done: true }))[];
};
export const piStatus = () => invoke<PiStatus>("pi_status");
export const piCheck = () => invoke<PiStatus>("pi_check");
export const piTry = (version: string) => invoke<PiStatus>("pi_try", { version });
export const piUse = (version: string) => invoke<PiStatus>("pi_use", { version });
/** 1.10.0 > 1.9.0 */
export function piNewer(a: string, b: string): boolean {
  const p = (s: string) => s.split(/[.-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}
/** Cupos del repartidor de turnos: `{"zai/*": 5}` (peticiones a la vez por modelo). Valen ya. */
export const TURN_CAPS_KEY = "turns.caps";
export const setTurnCaps = (caps: Record<string, number>) => invoke<void>("turns_set_caps", { caps: JSON.stringify(caps) });
/** Tareas trabajando a la vez (1 a 8; 4 por defecto). Vale ya. */
export const MAX_ACTIVE_KEY = "pool.max_active";
export const setMaxActive = (n: number) => invoke<void>("pool_set_max_active", { n });

// ─────────────────────── Modelos y chat ───────────────────────

export type ImportReportView = {
  scanned: number;
  imported: number;
  already: number;
  skippedSubagents: number;
  skippedEmpty: number;
  projectsCreated: string[];
  errors: string[];
};

export type ModelInfo = { provider: string; id: string; context: string; reasoning: boolean; images: boolean; thinking?: ThinkingInfo };
/** Qué razonamiento se puede elegir en un modelo (src-tauri/src/pi.rs › Thinking; docs/UX-RAZONAMIENTO.md). */
export type ThinkingInfo = {
  /** Los que cambian de verdad la petición, de menos a más (`off` … `max`; Codex puede traer otros). */
  levels: string[];
  /** Solo «no» y «sí». */
  switch: boolean;
  /** Nivel de Pi → el que lo representa (en GLM-5-Turbo «medium» = «high»). */
  alias: Record<string, string>;
  /** Con el que arranca hoy; null = lo decide el CLI (Claude Code, Codex). */
  start: string | null;
  /** Claude Code o Codex: sin elegir, decide el CLI. */
  cli: boolean;
  cliDefault: string | null;
};
export type ModelCatalog = {
  models: ModelInfo[];
  defaultModel: string | null;
  enabledPatterns: string[];
  /** Proveedores que se pagan por uso (billing.rs): solo de ellos se muestran precios. Falta con un Rust de antes. */
  payPerUse?: string[];
  /** Nombre con versión de cada modelo de Claude Code (`opus` → «Opus 5.6»; claude_models.rs). Falta con un Rust de antes. */
  claudeNames?: Record<string, string>;
};
/** Catálogo sin abrir sesión (la primera vez tarda ~3 s; luego, en memoria). */
export const listModels = (refresh = false) => invoke<ModelCatalog>("models_list", { refresh });
/** Modelo de Pi para tareas sin modelo propio ni del proyecto (settings.json). */
export const setDefaultModel = (model: string) => invoke<void>("models_set_default", { model });
/** Qué modelos aparecen en los selectores (`enabledModels`, lista explícita; nunca vacía). */
export const setEnabledModels = (models: string[]) => invoke<void>("models_set_enabled", { models });
/** Razonamiento predeterminado de un modelo (`modelThinkingLevels`); null = el de siempre. */
export const setModelThinking = (model: string, level: string | null) => invoke<void>("models_set_thinking", { model, level });
/** Uso de cada modelo desde `since` (ms): tareas distintas; `model` vacío = sin modelo propio. */
export type ModelUsage = { model: string; tasks: number; last: number };
export const modelsUsage = (since: number) => invoke<ModelUsage[]>("models_usage", { since });
// ── Modelos locales (Equipo › Modelos › «En este equipo»; src-tauri/src/local.rs) ──
export type LocalEngineStatus = { estado: "listo"; exe: string } | { estado: "falta"; carpeta: string } | { estado: "distinto"; exe: string; sha256: string };
/** Un motor con versión nueva, por grupo (`llama`, `splash`, `strata`): sus piezas cambian juntas. */
export type LocalNuevo = { grupo: string; nombre: string; actual: string; masNueva: boolean; bytes: number; ids: string[] };
export type LocalOverview = {
  engine: string;
  /** La versión de Splash, si este equipo lo usa además de llama.cpp. */
  splash?: string | null;
  /** La de Strata, si alguno de los modelos corre en él. */
  strata?: string | null;
  /** Los modelos que esperan a Strata, si es lo único que falta: los demás siguen corriendo. */
  waiting?: string[];
  /** Los motores con una versión más nueva que la que se usa: se ofrece «Actualizar» (motores.rs). */
  nuevos?: LocalNuevo[];
  /** Los grupos con una versión anterior instalada: se ofrece volver a ella. */
  anteriores?: string[];
  engineUrl: string;
  engineSha256: string;
  status: LocalEngineStatus;
  models: string[];
  /** Modelos del registro que no se pueden usar y por qué. */
  skipped: [string, string][];
  port: number;
  running: boolean;
};
export type LocalFile = { rol: "modelo" | "parte" | "imagenes" | "adaptador" | "borrador"; ruta: string; bytes: number; publicador: string | null; repo: string | null };
/** `texto`: lo que escribe comparado con correrlo sin acelerar. */
export type LocalTrial = { nombre: string; escribe: number | null; memoriaMb: number | null; texto: "referencia" | "sin_comparar" | "identico" | "empate" | "cambia" | "no_cabe" | "no_hay"; nota: string | null; elegida: boolean };
export type LocalMeasure = { fecha: string; motor: string; escribe: number | null; lee: number | null; memoriaMb: number | null; pruebas: LocalTrial[]; resumen: string | null };
export type LocalModelView = {
  id: string;
  nombre: string;
  motor?: "splash" | "strata" | "llama.cpp";
  problema: string | null;
  archivos: LocalFile[];
  publicador: string | null;
  repo: string | null;
  cuantizacion: string | null;
  bytes: number;
  contexto: number;
  imagenes: boolean;
  aceleracion: string | null;
  adaptador: boolean;
  razona: boolean;
  /** Su plantilla no deja apagar el razonamiento: solo elegir cuánto. */
  siempreRazona?: boolean;
  muestreo: [string, string][];
  medido: string | null;
  medicion: LocalMeasure | null;
  memoriaMb: number | null;
  alta: string | null;
  editor: LocalEditor;
};
/** Lo que necesita «Ajustar a mano» (local_adjust.rs): cada opción con lo medido al lado. */
export type LocalEditor = {
  contextoMax: number | null;
  contextos: { tokens: number; memoriaMb: number | null; estado: "medido" | "no_cabe" | "sin_medir" }[];
  aceleraciones: { clave: string; nombre: string; escribe: number | null; texto: string | null }[];
  aceleracion: string;
  muestreo: { clave: string; etiqueta: string; valor: number | null; recomendado: number | null }[];
  pensamiento: string;
  plantilla: string;
  otros: string;
  medidoCon: string | null;
  ajustado: string | null;
};
export type LocalChange = { contexto: number; aceleracion: string; muestreo: Record<string, number | null>; pensamiento: string; otros: string };
export type LocalAdjusted = { aplica: "ahora" | "al_terminar"; tarea: string | null };
export const localAdjust = (id: string, cambio: LocalChange) => invoke<LocalAdjusted>("local_adjust", { id, cambio });
export const localAdjustReset = (id: string) => invoke<LocalAdjusted>("local_adjust_reset", { id });
export type LocalModels = { overview: LocalOverview; models: LocalModelView[]; lmstudioDuplicates: string[]; publishers?: Record<string, { tipo: "organizacion" | "cuenta"; modelos: number | null; desde: string | null }> };
export type LocalUser = { runId: string; taskId: string; title: string; model: string };
export type LocalLive = {
  running: boolean;
  models: { id: string; status: "unloaded" | "loading" | "loaded" | "sleeping"; failed: boolean }[];
  usedMb: number | null;
  totalMb: number | null;
  users: LocalUser[];
  agentTest: boolean;
  /** Nombre del modelo que se está midiendo para darlo de alta. */
  measuring?: string | null;
};
export const localModels = () => invoke<LocalModels>("local_models");
export const localLive = () => invoke<LocalLive>("local_live");
/** «Liberar memoria»; con `stopRuns` detiene antes las tareas que lo usan. */
export const localUnload = (stopRuns: boolean) => invoke<string[]>("local_unload", { stopRuns });
/** Lo quita del registro (los archivos se quedan); devuelve lo quitado para «Deshacer». */
export const localRemove = (id: string) => invoke<unknown>("local_remove", { id });
export const localAdd = (model: unknown) => invoke<void>("local_add", { model });
export const localReveal = (path: string) => invoke<void>("local_reveal", { path });
/** Quien publica un archivo en Hugging Face. */
export type LocalPublisher = { tipo: "organizacion" | "cuenta"; modelos: number | null; desde: string | null };
export type LocalFound = {
  ruta: string;
  nombre: string;
  publicador: string | null;
  repo: string | null;
  cuantizacion: string | null;
  bytes: number;
  arquitectura: string | null;
  contexto: number | null;
  proyector: string | null;
  mtp: boolean;
  problema: string | null;
};
export type LocalFoundList = { folders: { ruta: string; existe: boolean }[]; models: LocalFound[]; publishers: Record<string, LocalPublisher> };
export const localFound = () => invoke<LocalFoundList>("local_found");
export type EngineDownload = { estado: "bajando" | "verificando" | "listo" | "error"; detalle: string; hechoMb: number; totalMb: number | null };
/** Descarga el motor fijo de esta plataforma (lemonade-sdk en Windows, ggml-org en Mac) y comprueba sus huellas. */
export const localEngineDownload = () => invoke<void>("local_engine_download");
export const localEngineStatus = () => invoke<EngineDownload | null>("local_engine_status");
/** Pregunta si salió una versión nueva de los motores (Rust pregunta a lo más una vez al día); el estado si cambió algo. */
export const localEnginesCheck = () => invoke<LocalOverview | null>("local_engines_check");
/** «Actualizar motor»: baja, prueba y deja en uso esas piezas; la versión de antes queda para volver. El avance, en `localEngineStatus`. */
export const localEngineUpdate = (ids: string[]) => invoke<void>("local_engine_update", { ids });
/** «Volver a la versión anterior» de un grupo de piezas. */
export const localEngineRollback = (grupo: string) => invoke<LocalOverview>("local_engine_rollback", { grupo });
/** El modelo recomendado para la memoria de este equipo (local_get.rs); nada si ya está dado de alta. */
export type LocalRecommended = {
  nombre: string;
  publicador: string;
  cuantizacion: string;
  bytes: number;
  /** Lo que ya está en el disco, aunque sea a medias. */
  hecho: number;
  memoriaGb: number;
  /** Para qué conviene, en una frase. */
  paraQue: string;
  ruta: string;
  descargado: boolean;
  descarga: { estado: "bajando" | "verificando" | "listo" | "detenida" | "error"; detalle: string | null; porSegundo: number | null } | null;
};
/** Los recomendados para este equipo que no están dados de alta. */
export const localRecommended = () => invoke<LocalRecommended[]>("local_recommended");
/** «Descargar» o «Continuar» (`ruta`, la de su vista): sigue desde lo que ya haya. */
export const localRecommendedDownload = (ruta: string) => invoke<void>("local_recommended_download", { ruta });
export const localRecommendedStop = () => invoke<void>("local_recommended_stop");
export type EnrollStep = { titulo: string; estado: "espera" | "corriendo" | "ok" | "aviso" | "error" | "pregunta"; detalle: string | null };
export type EnrollJob = {
  ruta: string;
  nombre: string;
  /** Id del registro si es «Medir otra vez». */
  remide: string | null;
  estado: "corriendo" | "pregunta" | "error" | "listo" | "detenido";
  pasos: EnrollStep[];
  pruebas: LocalTrial[];
  propuesta: (Record<string, unknown> & { id: string; contexto: number; medicion: LocalMeasure | null }) | null;
  inicio: number;
};
/** Dar de alta un GGUF (`ruta`) o medir otra vez uno dado de alta (`remeasure` = id). */
export const localEnroll = (ruta: string | null, remeasure: string | null = null) => invoke<EnrollJob>("local_enroll", { ruta, remeasure });
export const localEnrollStatus = () => invoke<EnrollJob | null>("local_enroll_status");
export const localEnrollAnswer = (goOn: boolean) => invoke<void>("local_enroll_answer", { goOn });
export const localEnrollStop = () => invoke<void>("local_enroll_stop");
/** Guarda lo medido en el registro; devuelve el id. */
export const localEnrollAccept = () => invoke<string>("local_enroll_accept");

/** Abre una consola donde el usuario pega la llave del proveedor (Pilas no la ve). */
/** Conectar un proveedor con su llave (la guarda Pi; se prueba con una respuesta de una palabra y, si
 *  falla, se quita). Sin modelo predeterminado que sirva, el probado queda para tareas nuevas. */
export const providerKey = (provider: string, key: string) =>
  invoke<{ model: string; models: number; becameDefault: boolean; warning?: string | null }>("provider_key", { provider, key });
export const providerForget = (provider: string) => invoke<void>("provider_forget", { provider });
/** Proveedores con llave de API guardada (solo nombres). */
export const providersWithKey = () => invoke<string[]>("providers_with_key");

/** Lo que muestra la fila mientras se inicia sesión (engine/helpers/provider-oauth.ts). */
export type OAuthEvent =
  | { event: "auth_url"; url: string }
  | { event: "device_code"; userCode: string; url: string; expiresInSeconds?: number }
  | { event: "manual"; placeholder?: string }
  | { event: "progress"; message: string };
/** «Iniciar sesión» con la cuenta del proveedor (OAuth de Pi). Termina cuando el proveedor responde o se cancela. */
export function providerOAuth(provider: string, onEvent: (e: OAuthEvent) => void, opts: { method?: "device"; domain?: string } = {}) {
  const channel = new Channel<OAuthEvent>();
  channel.onmessage = onEvent;
  return invoke<{ account: string | null; model: string; models: number; becameDefault: boolean }>("provider_oauth", {
    provider,
    method: opts.method ?? null,
    domain: opts.domain ?? null,
    onEvent: channel,
  });
}
/** Pegar la dirección final cuando el navegador no regresó a Pilas. */
export const providerOAuthAnswer = (provider: string, text: string) => invoke<void>("provider_oauth_answer", { provider, text });
export const providerOAuthCancel = (provider: string) => invoke<void>("provider_oauth_cancel", { provider });
/** Proveedores con sesión iniciada y con qué cuenta (cerrar sesión = providerForget). */
export const providersSignedIn = () => invoke<{ provider: string; account: string | null }[]>("providers_signed_in");

/** Codex CLI (src-tauri/src/codex.rs): instalado, versión y sesión (`codex login status`). */
export type CodexStatus = { installed: boolean; path: string | null; version: string | null; loggedIn: boolean; login: "chatgpt" | "api-key" | null; error: string | null };
export const codexStatus = () => invoke<CodexStatus>("codex_status");
/** Claude Code (src-tauri/src/claude.rs): instalado, versión y sesión (`claude auth status`, sin gastar). `loggedIn: null` = no se sabe. */
export type ClaudeStatus = { installed: boolean; path: string | null; version: string | null; loggedIn: boolean | null; method: string | null; account: string | null; plan: string | null; error: string | null };
export const claudeStatus = () => invoke<ClaudeStatus>("claude_status");
/** Claude Code al día (src-tauri/src/claude_update.rs): versión instalada, la última publicada (una consulta al
 *  día; `null` sin red) y si hay una más nueva. */
export type ClaudeUpdateInfo = { installed: boolean; version: string | null; latest: string | null; available: boolean };
export const claudeUpdateCheck = () => invoke<ClaudeUpdateInfo>("claude_update_check");
/** Pone al día los modelos de Claude si lo último es de hace más de 10 minutos (claude_models.rs); si algo
 *  cambió llega `modelsChanged`. Pilas lo hace sola al arrancar y mientras esté abierta. */
export const claudeModelsRefresh = () => invoke<void>("claude_models_refresh");
/** «Actualizar Claude Code»: corre `claude update` (solo al pulsarlo). Falla con un texto legible. */
export type ClaudeUpdateResult = { before: string | null; after: string | null; output: string; info: ClaudeUpdateInfo };
export const claudeUpdate = () => invoke<ClaudeUpdateResult>("claude_update");

// ── Agentes (Equipo › Agentes; src-tauri/src/agents.rs) ──
export type AgentCaps = "mirar" | "editar" | "todo";
export type AgentDef = {
  /** El tipo (`subagent_type`): Rust lo saca del nombre al guardar. */
  name: string;
  label: string;
  /** Cuándo usarlo: lo lee el modelo principal. */
  description: string;
  instructions: string;
  model: string | null;
  /** no | bajo | medio | alto */
  thinking: string | null;
  caps: AgentCaps;
  /** Herramientas una por una (vacío = las de `caps`). */
  tools: string[];
  maxTurns: number;
  /** Proyecto donde vale; null = todos. */
  projectId: string | null;
  /** general-purpose | Explore | Plan si personaliza uno de serie. */
  builtin: string | null;
  promptMode: string | null;
  /** `enabled: false` en el archivo: no se ofrece como «quién lo hace». */
  disabled?: boolean;
  /** Su silueta y color (`pila-0`, work/figures.ts); vacío = sale del nombre. */
  figure?: string | null;
  path: string | null;
};
export type AgentItem = AgentDef & { lastTest: { ok: number; of: number; at: number } | null };
export type AgentDraft = { label: string; description: string; instructions: string; caps: AgentCaps; thinking: string; maxTurns: number; testTask: string; model: string };
export type TestTool = { id: string; name: string; args: Record<string, unknown>; status: "running" | "done" | "error"; output: string; blocked?: boolean };
export type TestResult = {
  done: true;
  ok: boolean;
  model: string;
  text: string;
  tools?: TestTool[];
  toolCount?: number;
  denied: string[];
  changes: { status: string; path: string }[];
  tokens: { input: number; output: number; cacheRead: number; total: number } | null;
  ms: number;
  turns: number;
  error: string | null;
  where: string;
};
export type ModelTestRun = { model: string; tools: TestTool[]; denied: string[]; turns: number; phase: string; result: TestResult | null; waiting: boolean };
export type TestRun = { id: string; agent: string; task: string; whereLabel: string; startedAt: number; runs: ModelTestRun[]; done: boolean; instructions: string };
export type PastTest = { id: string; at: number; task: string; instructions: string; runs: TestResult[] };
/** `usedBy`: proyectos y rutinas que lo tenían como «quién lo hace». */
export type RemovedAgent = { path: string; content: string; usedBy?: string[] };
export const agentsList = () => invoke<AgentItem[]>("agents_list");
export const agentSave = (def: AgentDef, previous: string | null) => invoke<AgentDef>("agent_save", { def, previous });
export const agentDelete = (path: string) => invoke<RemovedAgent>("agent_delete", { path });
export const agentRestore = (removed: RemovedAgent) => invoke<void>("agent_restore", { removed });
export const agentDraft = (text: string) => invoke<AgentDraft>("agent_draft", { text });
export const agentTest = (def: AgentDef, task: string, models: string[], projectId: string | null) => invoke<TestRun>("agent_test", { def, task, models, projectId });
export const agentTestStatus = (id: string) => invoke<TestRun>("agent_test_status", { id });
/** La prueba en curso de un agente (al volver a su ficha). */
export const agentTestActive = (agent: string) => invoke<TestRun | null>("agent_test_active", { agent });
export const agentTests = (name: string) => invoke<PastTest[]>("agent_tests", { name });
/** Modo de permisos global (permissions.json): vale para las conversaciones que arranquen. */
export const setGlobalPermissions = (mode: "seguro" | "estricto" | "auto" | "mirar") => invoke<void>("permissions_set_global", { mode });
/** Ajuste con el modelo barato (títulos y retrospectivas). */
export const CHEAP_MODEL_KEY = "model:cheap";

// ─────────────────────── Lo que dejó el repaso (F1.13) ───────────────────────

export type SkillCandidate = { action?: "create" | "patch"; name: string; why: string; description?: string; body?: string; scope?: "global" | "project" };
/** Lo que guarda la retrospectiva por sesión (engine/lib/retro-core.ts). */
export type RetroResult = {
  /** Omitida (subagente o pocos turnos): no trae lo demás. */
  skipped?: string;
  episode?: { id: string; text: string };
  lessons?: Array<{ status: string; id?: string; text: string }>;
  feedback?: Array<{ id: string; verdict: string; result: string }>;
  skills?: SkillCandidate[];
  frictions?: number;
  userTurns?: number;
  /** Es larga y le quedan partes por leer. */
  more?: boolean;
  error?: string;
};
export type RetroView = { sessionFile: string; at: number; model: string | null; result: RetroResult; /** Por qué no salió la última vez, si después no ha salido. */ failed?: string | null; taskId: string | null; taskTitle: string | null };
// ─────────────────────── Rutinas (F3) ───────────────────────

export type Routine = {
  id: string;
  projectId: string;
  title: string;
  prompt: string;
  /** Cron de 5 campos, hora local. */
  schedule: string;
  /** Lo que escribiste («cada lunes a las 9»). */
  scheduleText: string;
  enabled: boolean;
  /** Sin supervisión: solo mirar o modo seguro. */
  permission: "mirar" | "seguro";
  /** Aviso en Inicio, o aviso + archivo en `Rutinas/` del proyecto. */
  output: "inbox" | "file";
  /** Si la PC estaba apagada a la hora: una vez al abrir, o saltar. */
  missed: "once" | "skip";
  model: string | null;
  /** Permisos que diste con «Permitir y repetir». */
  allowed: string[];
  lastRunAt: number | null;
  nextRunAt: number | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  /** `review`: la revisión semanal (F4.4), global: Pilas le agrega la semana de cada proyecto y su ruta. */
  kind: "prompt" | "review";
  /** Razonamiento de su modelo; null = el del modelo. */
  thinking?: string | null;
};
/** Con lo que la lista necesita: última corrida, si corre ahora y las próximas 3 horas. */
export type RoutineView = Routine & { last: Run | null; running: boolean; next: number[] };
export type RoutinesList = { routines: RoutineView[]; paused: boolean };
/** Cómo entiende Pilas una frase de horario. */
export type SchedulePreview = { cron: string | null; text: string | null; hint: string | null; error: string | null; next: number[] };
export type RoutineSave = {
  id?: string | null;
  projectId?: string | null;
  title: string;
  prompt: string;
  /** La frase («cada lunes a las 9») o un cron. */
  when: string;
  enabled?: boolean;
  permission?: Routine["permission"];
  output?: Routine["output"];
  missed?: Routine["missed"];
  model?: string | null;
  /** Razonamiento de su modelo; "" = el del modelo. */
  thinking?: string | null;
};
/** Aviso de una corrida (`payload`): cómo terminó, lo negado, el archivo con el resultado y (revisión
 *  semanal) las propuestas que dejó, una por proyecto. */
export type RoutineOutcome = {
  routineId?: string;
  outcome?: "ok" | "denied" | "failed";
  denied?: Denied[];
  file?: string | null;
  proposals?: { id: string; projectId: string }[];
};
/** Revisión semanal (F4.4): su rutina (si existe) y si dijiste «Ahora no» a la sugerencia. */
export type ReviewState = { routine: RoutineView | null; dismissed: boolean };
export const reviewGet = () => invoke<ReviewState>("review_get");
/** La crea (viernes 17:00, solo mirar) o reanuda la que estaba en pausa. */
export const reviewEnable = () => invoke<RoutineView>("review_enable");
export const reviewDismiss = () => invoke<void>("review_dismiss");

export const listRoutines = (projectId?: string | null) => invoke<RoutinesList>("routines_list", { projectId: projectId ?? null });
export const getRoutine = (id: string) => invoke<RoutineView>("routine_get", { id });
export const routinePreview = (text: string) => invoke<SchedulePreview>("routine_preview", { text });
export const saveRoutine = (input: RoutineSave) => invoke<RoutineView>("routine_save", { input });
export const setRoutineEnabled = (id: string, enabled: boolean) => invoke<RoutineView>("routine_set_enabled", { id, enabled });
export const deleteRoutine = (id: string) => invoke<void>("routine_delete", { id });
export const runRoutineNow = (id: string) => invoke<Run>("routine_run_now", { id });
/** Lo que se le dice al modelo al reintentar un intento que falló (Inicio y la Tarea). */
export const RETRY_MESSAGE = "El intento anterior falló. Inténtalo de nuevo desde donde te quedaste.";
export const allowAndRetry = (runId: string, keys?: string[]) => invoke<Run>("routine_allow_retry", { runId, keys: keys ?? null });
export const disallowRoutine = (id: string, keys: string[]) => invoke<RoutineView>("routine_disallow", { id, keys });
export const routineRuns = (id: string, limit = 20) => invoke<Run[]>("routine_runs", { id, limit });
export const promoteRoutineRun = (runId: string) => invoke<Task>("routine_promote", { runId });
export const setRoutinesPaused = (paused: boolean) => invoke<void>("routines_set_paused", { paused });
export const openRoutineOutput = (path: string) => invoke<void>("routine_open_output", { path });

// ─── Pilas en Windows (F3.5, F3.6; system.rs) ───

export type SystemSettings = {
  /** Arranca con Windows, oculta en la bandeja. */
  autostart: boolean;
  /** Pilas de desarrollo: su ventana necesita Vite (las rutinas corren igual). */
  devBuild: boolean;
  /** Atajo global de la captura rápida («Ctrl+Alt+Space»; "" = sin atajo). */
  shortcut: string;
  shortcutDefault: string;
  /** Por qué no está activo (otra app lo usa…). */
  shortcutError: string | null;
};
export const systemSettings = () => invoke<SystemSettings>("system_settings");
/** Para qué sistema se compiló esta app (`src-tauri/src/platform/`). */
export type PlatformInfo = { name: string; arch: string };
export const platformInfo = () => invoke<PlatformInfo>("platform_info");
/** Permisos de macOS del control del escritorio, leídos sin diálogos (en Windows: `applies: false`). */
export const desktopPermissions = () => invoke<DesktopPermissions>("desktop_permissions");
/** Abre el panel exacto de Ajustes del Sistema (solo macOS). */
export const desktopOpenSettings = (which: PermKey) => invoke<void>("desktop_open_settings", { which });
export const setAutostart = (enabled: boolean) => invoke<SystemSettings>("autostart_set", { enabled });
export const setShortcut = (text: string) => invoke<SystemSettings>("shortcut_set", { text });

export function routineOutcome(item: InboxItem): RoutineOutcome {
  if (item.kind !== "routine" || !item.payload) return {};
  try {
    return JSON.parse(item.payload) as RoutineOutcome;
  } catch {
    return {};
  }
}

/** Un permiso dado o negado, en palabras («Ejecutar «npm audit»»). */
export function permissionLabel(key: string): string {
  const [kind, ...rest] = key.split(":");
  const arg = rest.join(":");
  switch (kind) {
    case "escritura":
      return "Cambiar archivos del proyecto";
    case "comando":
      return arg ? `Ejecutar «${arg}»` : "Ejecutar comandos";
    case "fuera":
      return "Escribir fuera del proyecto";
    case "archivo":
      return `Cambiar ${arg}`;
    case "claude":
      return "Que Claude Code edite archivos";
    case "mcp":
      return `Usar «${arg}»`;
    case "skill":
      return "Crear o cambiar skills";
    case "memoria":
      return "Olvidar recuerdos";
    case "shell":
      return `Comando delicado (${arg})`;
    default:
      return key;
  }
}

/** Conectores, Ajustes › Conectores (connectors.rs; engine/helpers/conectores.ts). */
const connectors = <T>(input: Record<string, unknown>) => invoke<T>("connectors", { input });
export const listConnectors = () => connectors<{ servers: Connector[]; errors: string[] }>({ op: "list" });
export const checkConnectors = (name?: string) => connectors<{ checks: ConnectorCheck[] }>({ op: "check", name }).then((r) => r.checks);
export const addConnector = (c: NewConnector) => connectors<{ name: string }>({ op: "add", ...c }).then((r) => r.name);
export const enableConnector = (name: string, on: boolean) => connectors<unknown>({ op: "enable", name, on });
/** Dónde vale: esos proyectos o, sin lista, todos. */
export const scopeConnector = (name: string, projects?: string[]) => connectors<unknown>({ op: "scope", name, projects });
export const removeConnector = (name: string) => connectors<unknown>({ op: "remove", name });
export const logoutConnector = (name: string) => connectors<unknown>({ op: "logout", name });
export const foundConnectors = () => connectors<{ found: FoundConnector[] }>({ op: "found" }).then((r) => r.found);
export const bringConnectors = (names: string[], projects: Record<string, string[]> = {}) => connectors<{ brought: string[] }>({ op: "bring", names, projects }).then((r) => r.brought);
export function loginConnector(name: string, onUrl: (url: string) => void) {
  const onEvent = new Channel<{ event: string; url?: string }>();
  onEvent.onmessage = (e) => e.event === "auth_url" && e.url && onUrl(e.url);
  return invoke<{ tools: number }>("connector_login", { name, onEvent });
}
export const cancelConnectorLogin = () => invoke<void>("connector_login_cancel");

// ── Telegram (Ajustes › Telegram; src-tauri/src/telegram.rs) ──
export type TelegramChat = { chatId: number; userId: number; firstName: string; projectId: string; projectName: string; runId: string | null; createdAt: number };
export type TelegramPairing = { code: string; expiresAt: number; bot: string };
export type TelegramStatus = {
  /** Hay token guardado. */
  configured: boolean;
  /** «@nombre» del bot, o null. */
  bot: string | null;
  /** off = sin token (o token rechazado: mira `error`); polling = leyendo mensajes; error = sin conexión u otro problema. */
  state: "off" | "polling" | "error";
  error: string | null;
  /** Ajuste `telegram.alerts`. */
  alerts: boolean;
  /** Ajuste `telegram.away_only`: los avisos de otras tareas esperan mientras uses la computadora. */
  awayOnly: boolean;
  chats: TelegramChat[];
  /** Código de emparejamiento vigente, si lo hay. */
  pairing: TelegramPairing | null;
};
export const telegramStatus = () => invoke<TelegramStatus>("telegram_status");
/** Valida el token con Telegram (getMe) antes de guardarlo; si lo rechaza, Err con el motivo. Nunca devuelve el token. */
export const telegramSetToken = (token: string) => invoke<TelegramStatus>("telegram_set_token", { token });
export const telegramClearToken = () => invoke<TelegramStatus>("telegram_clear_token");
export const telegramPair = () => invoke<TelegramPairing>("telegram_pair");
export const telegramForget = (chatId: number) => invoke<TelegramStatus>("telegram_forget", { chatId });
export const telegramTest = (chatId: number | null) => invoke<void>("telegram_test", { chatId });
/** Ajuste: "0" apaga que también lleguen a Telegram los avisos de otras tareas (sin valor = encendido). */
export const TELEGRAM_ALERTS_KEY = "telegram.alerts";
/** Ajuste: "0" los manda aunque estés usando la computadora (sin valor = solo si no estás). */
export const TELEGRAM_AWAY_KEY = "telegram.away_only";
