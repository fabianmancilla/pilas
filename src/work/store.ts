/**
 * Estado del trabajo para toda la ventana: proyectos, ejecuciones abiertas, avisos y el pool.
 * Rust es el dueño (pilas.db); esto es una copia que se actualiza con los eventos de
 * `app_subscribe` y con las respuestas de los comandos que pide la propia UI.
 */
import { useSyncExternalStore } from "react";
import {
  archiveProject,
  backgroundList,
  backgroundStop,
  createTask,
  deleteTask,
  getSetting,
  getTask,
  listInbox,
  listProjects,
  moveTask,
  needsRestart,
  quitApp,
  restoreTask,
  retroJobs,
  runAccept,
  runReopen,
  runsOpen,
  subscribe,
  updateTask,
  type AppEvent,
  type Deleted,
  type InboxItem,
  type NewTask,
  type Project,
  type RetroJobResult,
  type Run,
  type Task,
  type TaskPatch,
  type TaskStatus,
  type TurnUse,
} from "./api";
import { ACTIVE_STATES, routeRunEvent } from "../pi/runViews";
import { currentRoute, navigate, onScreen } from "../nav";
import { runningName, type BackgroundItem } from "./running";
import { reloadModels } from "./catalog";
import { giveBack } from "./drafts";
import { folderDropped } from "./drop";
import { noteSince } from "./since";
// El aviso viene directo de su módulo (no de ../components/ui ni de ../ui): así editar un botón o una
// ayuda no vuelve a ejecutar esta tienda en caliente.
import { notify } from "../ui/toast";
import type { MenuOption } from "../ui/Button";
import type { AttachmentPayload } from "./attachments";

/** Peticiones esperando turno (de modelo, modelo local o escritorio) en todo Pilas. */
export const waitingTurns = (turns: TurnUse[]) => turns.reduce((n, t) => n + t.waiting, 0);

/** «glm-5.4: 5 de 5 en uso, 2 esperando · el escritorio: en uso» (para un title). */
export function turnsTitle(turns: TurnUse[]): string {
  return turns
    .map((t) => `${t.label}: ${t.cap > 1 ? `${t.inUse} de ${t.cap} en uso` : t.inUse > 0 ? "en uso" : "libre"}${t.waiting > 0 ? `, ${t.waiting} esperando` : ""}`)
    .join(" · ");
}

export type RunEntry = { run: Run; task: Task };

/** Retrospectiva en cola o corriendo (retro.rs), por ejecución. */
export type RetroJob = { state: "queued" | "running"; taskId: string | null; projectId: string | null; sessionFile: string };
/** Cómo terminó la última retrospectiva de una ejecución (desde que se abrió la ventana). */
export type RetroLast = { result: RetroJobResult | null; error: string | null; at: number };

export type WorkState = {
  ready: boolean;
  /** Sin archivar; General primero. */
  projects: Project[];
  /** Ejecuciones no cerradas, por id. */
  runs: Record<string, RunEntry>;
  /** Cuándo mandó algo por última vez cada ejecución viva (ms): su proceso habló, cambió de estado o de actividad. */
  touch: Record<string, number>;
  /** Subagentes y comandos vivos de cada ejecución («En marcha»); sin entrada = nada. */
  background: Record<string, BackgroundItem[]>;
  /** «Detener» en curso (`<ejecución>/<id>`): esperando que deje de correr, o no contestó («Forzar»). */
  stopping: Record<string, "asking" | "stuck">;
  /** Avisos abiertos ("Necesita tu atención"). */
  inbox: InboxItem[];
  /** `turns`: modelos, modelo local y escritorio en uso o con fila (repartidor de turnos). */
  pool: { active: number; queued: number; live: number; maxActive: number; turns: TurnUse[] };
  /** Sube cada vez que una ejecución cambia un archivo (Tarea › archivos cambiados se vuelve a pedir). */
  changesRev: Record<string, number>;
  /** Tareas vistas o cambiadas (las vistas las leen de aquí). */
  tasks: Record<string, Task>;
  /** Sube con cada cambio de tarea: las listas se vuelven a pedir. */
  tasksVersion: number;
  /** Pidieron salir con tareas trabajando: la ventana confirma. */
  quitAsk: { active: number } | null;
  /** Retrospectivas: en curso por ejecución, la última terminada y un contador que sube con cada una
   *  (Historial y Notas se vuelven a pedir). */
  retro: { jobs: Record<string, RetroJob>; last: Record<string, RetroLast>; rev: number };
  /** Un clic en un aviso de Windows llevó a Inicio: el aviso que hay que marcar (`seq` lo repite). */
  attention: { itemId: string | null; seq: number } | null;
  /** Volviste después de un buen rato (presence.rs): «Mientras no estabas» desde `since`. */
  returned: { since: number; seq: number } | null;
  /** Rutinas (F3): `rev` sube cuando cambia una o el estado de una corrida (la vista recarga);
   *  `paused` = pausa global desde la bandeja (null = sin saber aún). */
  routines: { rev: number; paused: boolean | null };
  /** Sube con cada atajo global (system.rs): App abre la captura rápida. */
  capture: number;
  /** Ruta (F4): sube cuando cambian los hitos (la Ruta y el encabezado del proyecto recargan). */
  roadmapRev: number;
  error: string | null;
};

let state: WorkState = {
  ready: false,
  projects: [],
  runs: {},
  background: {},
  stopping: {},
  inbox: [],
  pool: { active: 0, queued: 0, live: 0, maxActive: 4, turns: [] },
  changesRev: {},
  touch: {},
  tasks: {},
  tasksVersion: 0,
  quitAsk: null,
  retro: { jobs: {}, last: {}, rev: 0 },
  attention: null,
  returned: null,
  routines: { rev: 0, paused: null },
  capture: 0,
  roadmapRev: 0,
  error: null,
};
const listeners = new Set<() => void>();

function set(patch: Partial<WorkState> | ((s: WorkState) => Partial<WorkState>)) {
  state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  listeners.forEach((l) => l());
}

function subscribeStore(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/** Lee una parte del estado. El selector debe devolver referencias estables (no arreglos nuevos). */
export function useWork<T>(select: (s: WorkState) => T): T {
  return useSyncExternalStore(subscribeStore, () => select(state));
}

export const getWork = () => state;

let started = false;
let subscribed = false;

/** Una vez por ventana: suscribirse a los eventos y cargar lo inicial. `again`: volver a intentarlo, si falló. */
export async function startWork(again = false) {
  if (started && !again) return;
  started = true;
  if (again) set({ error: null, ready: false });
  try {
    if (!subscribed) await subscribe(onEvent);
    subscribed = true;
    await Promise.all([refreshProjects(), refreshRuns(), loadInbox(), loadRetroJobs(), loadBackground()]);
    set({ ready: true });
    // Rutinas en pausa (bandeja): la barra lateral lo muestra.
    void getSetting("routines.paused")
      .then((v) => set((s) => ({ routines: { ...s.routines, paused: v === "1" } })))
      .catch(() => undefined);
  } catch (e) {
    set({ error: String(e), ready: true });
  }
}

async function loadRetroJobs() {
  const list = await retroJobs().catch(() => []);
  const jobs: Record<string, RetroJob> = {};
  for (const j of list) jobs[j.runId] = { state: j.state, taskId: null, projectId: null, sessionFile: j.sessionFile };
  set((s) => ({ retro: { ...s.retro, jobs } }));
}

const short = (t: string) => (t.length > 50 ? `${t.slice(0, 49)}…` : t);
const NOTICE: Record<string, string> = { permission: "pide permiso", question: "te pregunta algo", failure: "falló" };

/**
 * Con la ventana al frente, Windows no avisa: Rust manda `notice` (inbox.rs) y lo dice la app, salvo
 * lo que ya estás viendo: Inicio (ahí aparece el aviso) o la tarea misma (aparece en su conversación).
 */
function noticeInApp(items: InboxItem[]) {
  const route = currentRoute();
  if (route.kind === "home") return;
  const fresh = items.filter((i) => NOTICE[i.kind] && !i.resolvedAt && !(i.taskId && onScreen(i.taskId)));
  if (!fresh.length) return;
  const name = (i: InboxItem) => `«${short((i.taskId && state.tasks[i.taskId]?.title) || i.title)}»`;
  const first = fresh[0];
  const text =
    fresh.length === 1
      ? `${name(first)} ${NOTICE[first.kind]}`
      : `${fresh.length} avisos te esperan: ${fresh
          .slice(0, 2)
          .map(name)
          .join(", ")}${fresh.length > 2 ? "…" : ""}`;
  notify(text, {
    tone: fresh.some((i) => i.kind === "failure") ? "error" : "info",
    action: {
      label: "Ver en Inicio",
      run: () => {
        navigate({ kind: "home" });
        set({ attention: { itemId: first.id, seq: (state.attention?.seq ?? 0) + 1 } });
      },
    },
  });
}

export async function refreshProjects() {
  const projects = await listProjects();
  set({ projects });
}

export async function refreshRuns() {
  const list = await runsOpen();
  const runs: Record<string, RunEntry> = {};
  const tasks = { ...state.tasks };
  for (const e of list) {
    runs[e.run.id] = e;
    tasks[e.task.id] = e.task;
  }
  set({ runs, tasks });
}

/** Al abrir la ventana; después llegan los cambios (`backgroundChanged`). Una Pilas abierta desde antes no
 *  lo tiene: «En marcha» queda vacía en vez de tumbar la carga. */
async function loadBackground() {
  const background = await backgroundList().catch(() => null);
  if (background) set({ background });
}

function setBackground(runId: string, items: BackgroundItem[]) {
  const background = { ...state.background };
  if (items.length) background[runId] = items;
  else delete background[runId];
  // Lo que ya no corre no sigue «deteniéndose».
  const alive = new Set(items.map((i) => `${runId}/${i.id}`));
  const stopping = Object.fromEntries(Object.entries(state.stopping).filter(([k]) => !k.startsWith(`${runId}/`) || alive.has(k)));
  set({ background, stopping });
}

/** Detiene un subagente o comando de cualquier tarea y dice la verdad: si no contestó, ofrece «Forzar». */
export async function stopBackground(runId: string, it: BackgroundItem): Promise<void> {
  const key = `${runId}/${it.id}`;
  if (state.stopping[key] === "asking") return;
  const mark = (v: "stuck" | null) => {
    const stopping = { ...state.stopping };
    if (v) stopping[key] = v;
    else delete stopping[key];
    set({ stopping });
  };
  set({ stopping: { ...state.stopping, [key]: "asking" } });
  try {
    const ok = await backgroundStop(runId, it.id);
    const alive = state.background[runId]?.some((x) => x.id === it.id);
    mark(!ok && alive ? "stuck" : null);
    if (ok) notify(`Se detuvo «${runningName(it)}». Queda lo que alcanzó a hacer.`);
  } catch (e) {
    mark("stuck");
    notify(`No pude detener «${runningName(it)}»: ${e}`, { tone: "error" });
  }
}

/** «Esperar»: quita el ofrecimiento de forzar. */
export function waitBackground(runId: string, id: string) {
  const stopping = { ...state.stopping };
  delete stopping[`${runId}/${id}`];
  set({ stopping });
}

async function loadInbox() {
  const inbox = await listInbox(true, 200);
  set({ inbox });
  void ensureTasks(inbox.map((i) => i.taskId));
}

let inboxTimer: ReturnType<typeof setTimeout> | undefined;
/** Varios cambios seguidos (p. ej. al cerrar un turno) se juntan en una sola consulta. */
export function refreshInbox() {
  clearTimeout(inboxTimer);
  inboxTimer = setTimeout(() => void loadInbox().catch(() => undefined), 120);
}

/** Trae al caché las tareas que falten (títulos para avisos y ejecuciones). */
export async function ensureTasks(ids: Array<string | null | undefined>) {
  const missing = [...new Set(ids.filter((id): id is string => !!id && !state.tasks[id]))];
  if (!missing.length) return;
  const found = await Promise.all(missing.map((id) => getTask(id).catch(() => null)));
  const tasks = { ...state.tasks };
  for (const t of found) if (t) tasks[t.id] = t;
  set({ tasks });
}

/** Guarda una tarea leída en el caché sin avisar a las listas (no cambió nada). */
export function cacheTask(t: Task) {
  if (state.tasks[t.id] === t) return;
  set({ tasks: { ...state.tasks, [t.id]: t } });
}

/** La UI cambió una tarea con un comando: actualizar el caché y avisar a las listas. */
export function noteTask(t: Task) {
  const runs = { ...state.runs };
  for (const id in runs) if (runs[id].task.id === t.id) runs[id] = { ...runs[id], task: t };
  set({ tasks: { ...state.tasks, [t.id]: t }, runs, tasksVersion: state.tasksVersion + 1 });
}

/** La UI creó o cambió una ejecución (▶ Ejecutar, otro intento): no esperar al evento. */
export function noteRun(run: Run, task: Task) {
  noteSince(state.runs[run.id]?.run, run);
  if (run.state === "closed") {
    const runs = { ...state.runs };
    delete runs[run.id];
    set({ runs });
  } else {
    set({ runs: { ...state.runs, [run.id]: { run, task } } });
  }
  noteTask(task);
}

export async function createTaskNoted(t: NewTask, attachments?: AttachmentPayload[]) {
  const task = await createTask(t, attachments);
  noteTask(task);
  return task;
}

export async function updateTaskNoted(id: string, patch: TaskPatch) {
  const task = await updateTask(id, patch);
  noteTask(task);
  return task;
}

export async function moveTaskNoted(id: string, to: TaskStatus, position?: number) {
  const task = await moveTask(id, to, position);
  noteTask(task);
  return task;
}

/** Una tras otra; lo que no se pudo se dice junto, al final. */
function oneByOne() {
  const failed: string[] = [];
  return {
    async each<T extends { task: Task }>(all: T[], f: (x: T) => Promise<unknown>) {
      for (const x of all) await f(x).catch((e) => failed.push(`«${x.task.title}»: ${String(e).replace(/^Error: /, "")}`));
    },
    tell() {
      if (failed.length) notify(`No se pudo con ${failed.length === 1 ? failed[0] : `${failed.length}: ${failed.join(" · ")}`}`, { tone: "error" });
      failed.length = 0;
    },
  };
}
const nameThem = (list: { task: Task }[]) => (list.length === 1 ? `«${list[0].task.title}»` : `${list.length} tareas`);

/**
 * Cerrar o archivar (una o varias): sin confirmar, lo dice y se puede deshacer (también Ctrl+Z). Al deshacer,
 * la que tenía su conversación abierta la recupera: Rust solo reabre desde Hecha (`run_reopen`) y nunca deja
 * «mover a revisión», así que la archivada pasa antes por Hecha.
 */
export async function putAway(list: Task[], to: "done" | "archived", after?: () => unknown): Promise<number> {
  const moved: { task: Task; run: Run | null }[] = [];
  const batch = oneByOne(), { tell } = batch;
  const each: typeof batch.each = async (all, f) => {
    await batch.each(all, f);
    await after?.();
  };
  await each(
    list.map((task) => ({ task, run: openRunOfTask(state.runs, task.id) })),
    async (x) => {
      if (to === "done" && x.run?.state === "review") await runAccept(x.run.id).then((r) => noteRun(r.run, r.task));
      else await moveTaskNoted(x.task.id, to);
      moved.push(x);
    },
  );
  const one = moved.length === 1, what = nameThem(moved);
  const undo = () =>
    void each(moved, async ({ task, run }) => {
      if (!run) return moveTaskNoted(task.id, task.status, task.position);
      if (to === "archived") await moveTask(task.id, "done");
      await runReopen(run.id, task.position).then((r) => noteRun(r.run, r.task));
    }).then(tell);
  if (moved.length) notify(to === "done" ? `Cerraste ${what}.` : `Archivaste ${what}. ${one ? "Sale de las listas; su conversación se conserva." : "Salen de las listas; sus conversaciones se conservan."}`, { undo });
  tell();
  return moved.length;
}

/** Pasar una o varias conversaciones a otro proyecto, con su «Deshacer». `after`: ya se movieron. */
export function moveToProject(list: Task[], projects: Project[], after?: () => void): MenuOption | null {
  const others = projects.filter((p) => list.some((t) => t.projectId !== p.id));
  if (!others.length) return null;
  const go = async (p: Project) => {
    const { each, tell } = oneByOne();
    const moved: { task: Task }[] = [];
    await each(list.filter((t) => t.projectId !== p.id).map((task) => ({ task })), async (x) => {
      await updateTaskNoted(x.task.id, { projectId: p.id });
      moved.push(x);
    });
    after?.();
    const undo = () => void each(moved, ({ task }) => updateTaskNoted(task.id, { projectId: task.projectId, ...(task.milestoneId ? { milestoneId: task.milestoneId } : {}) })).then(tell);
    if (moved.length) notify(`${nameThem(moved)} ahora ${moved.length === 1 ? "es" : "son"} de ${p.name}.`, { undo });
    tell();
  };
  return { key: "project", label: "Mover a otro proyecto", onSelect: () => undefined, sub: others.map((p) => ({ key: p.id, label: p.name, onSelect: () => void go(p) })) };
}

/** La tarea ya no existe (la eliminaste aquí o llegó `taskDeleted`): fuera de las listas y de lo abierto. */
function forgetTask(id: string) {
  const tasks = { ...state.tasks };
  delete tasks[id];
  const runs = { ...state.runs };
  for (const k in runs) if (runs[k].task.id === id) delete runs[k];
  set({ tasks, runs, tasksVersion: state.tasksVersion + 1 });
}

/** «Eliminaste…», con «Deshacer». Desde el chat (`taskTrashed`) se dice igual y dura más: puede que mires otra cosa. */
function tellDeleted(done: Deleted[], ms = 8000) {
  const changed = done.reduce((n, d) => n + d.changedFiles, 0);
  const what = done.length === 1 ? `Eliminaste «${done[0].title}»` : `Eliminaste ${done.length} tareas`;
  const kept = changed ? `. Lo que cambió en ${changed === 1 ? "1 archivo" : `${changed} archivos`} se queda en la carpeta.` : ".";
  notify(what + kept, {
    ms,
    undo: () =>
      void Promise.all(done.map((d) => restoreTask(d.token).then(noteTask)))
        .then(() => notify(done.length === 1 ? "La tarea volvió." : "Las tareas volvieron."))
        .catch((e) => notify(String(e), { tone: "error" })),
  });
}

/**
 * Eliminar tareas (docs/UX-INICIO-Y-NAVEGACION.md: nada de confirmaciones que bloquean; «Deshacer»
 * 8 s o Ctrl+Z). Las que trabajan no se tocan (Rust lo dice). Devuelve cuántas eliminó.
 */
export async function deleteTasksNoted(list: { id: string; title: string }[]): Promise<number> {
  const done: Deleted[] = [];
  const failed: string[] = [];
  for (const t of list) {
    try {
      done.push(await deleteTask(t.id));
      forgetTask(t.id);
    } catch (e) {
      failed.push(needsRestart(e) ? "reinicia Pilas para poder eliminar tareas" : `«${t.title}»: ${String(e).replace(/^Error: /, "")}`);
      if (needsRestart(e)) break;
    }
  }
  if (done.length) tellDeleted(done);
  if (failed.length) notify(`No se pudo eliminar: ${failed.join(" · ")}`, { tone: "error" });
  return done.length;
}

/**
 * Archivar un proyecto (desde su Ficha): sin confirmar, con «Deshacer». Sale del menú y queda en
 * «Cerrados»; si lo estabas viendo, vas a Inicio. No se puede con tareas trabajando (Rust lo dice).
 */
export async function archiveProjectNoted(p: { id: string; name: string }): Promise<boolean> {
  try {
    await archiveProject(p.id);
  } catch (e) {
    notify(String(e).replace(/^Error: /, ""), { tone: "error" });
    return false;
  }
  await refreshProjects();
  const r = currentRoute();
  if (((r.kind === "project" || r.kind === "new-task") && r.id === p.id) || (r.kind === "task" && state.tasks[r.id]?.projectId === p.id)) navigate({ kind: "home" });
  notify(`Cerraste «${p.name}». Sus tareas y conversaciones se conservan.`, {
    ms: 8000,
    undo: () => void unarchiveProjectNoted(p.id).catch((e) => notify(String(e), { tone: "error" })),
  });
  return true;
}

/** Sacar un proyecto de «Cerrados»: vuelve al menú y se abre. */
export async function unarchiveProjectNoted(id: string) {
  await archiveProject(id, false);
  await refreshProjects();
  navigate({ kind: "project", id });
}

/** Cambiaron los hitos o las propuestas de algún proyecto: la Ruta y el avance del encabezado recargan. */
export function bumpRoadmap() {
  set((s) => ({ roadmapRev: s.roadmapRev + 1 }));
}

/** Cambiaron varias tareas a la vez (p. ej. al aplicar una propuesta): las listas se vuelven a pedir. */
export function bumpTasks() {
  set((s) => ({ tasksVersion: s.tasksVersion + 1 }));
}

/** Algo cambió en las rutinas (guardar, borrar, una corrida que empieza o termina): la vista recarga. */
export function bumpRoutines(paused?: boolean) {
  set((s) => ({ routines: { rev: s.routines.rev + 1, paused: paused ?? s.routines.paused } }));
}

/** La ejecución acaba de mandar algo (o hace tanto que no: `at` lo dice). Como mucho una actualización por medio segundo. */
function touchRun(runId: string, at: number = Date.now(), force = false) {
  const prev = state.touch[runId];
  if (!force && prev !== undefined && Math.abs(at - prev) < 500) return;
  set({ touch: { ...state.touch, [runId]: at } });
}

function onEvent(ev: AppEvent) {
  switch (ev.kind) {
    case "runPulse":
      touchRun(ev.runId, Date.now() - ev.idleMs, true);
      return;
    case "backgroundChanged":
      setBackground(ev.runId, ev.items);
      return;
    case "runEvent":
    case "runStderr":
    case "runProcess":
      routeRunEvent(ev);
      touchRun(ev.runId);
      return;
    case "runChanged": {
      routeRunEvent(ev);
      const run = ev.run;
      const prev = state.runs[run.id];
      noteSince(prev?.run, run);
      if (!prev || prev.run.state !== run.state || prev.run.activity !== run.activity) touchRun(run.id);
      if (run.routineId && prev?.run.state !== run.state) bumpRoutines();
      if (run.state === "closed") {
        if (prev) {
          const runs = { ...state.runs };
          delete runs[run.id];
          set({ runs });
        }
        return;
      }
      const task = prev?.task ?? state.tasks[run.taskId];
      if (task) {
        set({ runs: { ...state.runs, [run.id]: { run, task } } });
      } else {
        void getTask(run.taskId).then((t) => {
          if (t) set((s) => ({ runs: { ...s.runs, [run.id]: { run, task: t } }, tasks: { ...s.tasks, [t.id]: t } }));
        });
      }
      return;
    }
    case "taskChanged":
      noteTask(ev.task);
      return;
    case "taskDeleted":
      forgetTask(ev.taskId);
      return;
    case "taskTrashed":
      tellDeleted([ev.deleted], 20_000);
      return;
    case "projectsChanged":
      void refreshProjects().catch(() => undefined);
      return;
    case "inboxChanged":
      refreshInbox();
      return;
    case "notice":
      noticeInApp(ev.items);
      return;
    case "unread":
      giveBack(ev.taskId, ev.texts, ev.resend);
      if (onScreen(ev.taskId)) notify("Lo que no alcanzó a leer regresó a la caja.");
      else notify(`«${short(state.tasks[ev.taskId]?.title ?? "Una conversación")}» no alcanzó a leer lo último que le escribiste: está en su caja.`, { action: { label: "Abrir", run: () => navigate({ kind: "task", id: ev.taskId }) } });
      return;
    case "routinesChanged":
      set({ routines: { rev: state.routines.rev + 1, paused: ev.paused } });
      return;
    case "modelsChanged":
      void reloadModels();
      return;
    case "quickCapture":
      set({ capture: state.capture + 1 });
      return;
    case "folderDropped":
      folderDropped({ folders: ev.folders, files: ev.files });
      return;
    case "proposalChanged":
      bumpRoadmap();
      return;
    case "attentionRequested":
      // Al punto justo: un aviso con tarea abre esa tarea en lo que espera (la decisión, la entrega);
      // sin aviso (abriste Pilas desde la bandeja), Inicio como siempre.
      void (async () => {
        let item = ev.itemId ? state.inbox.find((i) => i.id === ev.itemId) : undefined;
        if (ev.itemId && !item) {
          await loadInbox().catch(() => undefined);
          item = state.inbox.find((i) => i.id === ev.itemId);
        }
        const taskId = item?.taskId ?? (item?.runId ? state.runs[item.runId]?.task.id : undefined);
        if (item && taskId) {
          navigate({ kind: "task", id: taskId, focus: item.kind === "failure" || item.kind === "review" ? "delivery" : "need" });
          if (item.kind === "failure" || item.kind === "review") void getTask(taskId).then((t) => t && cacheTask(t)).catch(() => undefined);
        } else navigate({ kind: "home" });
        set({ attention: { itemId: ev.itemId, seq: (state.attention?.seq ?? 0) + 1 } });
      })();
      return;
    case "returned":
      set({ returned: { since: ev.since, seq: (state.returned?.seq ?? 0) + 1 } });
      return;
    case "changesChanged":
      set({ changesRev: { ...state.changesRev, [ev.runId]: (state.changesRev[ev.runId] ?? 0) + 1 } });
      return;
    case "poolChanged":
      set({ pool: { active: ev.active, queued: ev.queued, live: ev.live, maxActive: ev.maxActive ?? 4, turns: ev.turns ?? [] } });
      return;
    case "quitRequested":
      set({ quitAsk: { active: ev.active } });
      return;
    case "retroChanged": {
      const jobs = { ...state.retro.jobs };
      if (ev.state === "queued" || ev.state === "running") {
        jobs[ev.runId] = { state: ev.state, taskId: ev.taskId, projectId: ev.projectId, sessionFile: ev.sessionFile };
        set({ retro: { ...state.retro, jobs } });
      } else {
        delete jobs[ev.runId];
        const last = { ...state.retro.last, [ev.runId]: { result: ev.result, error: ev.error, at: Date.now() } };
        set({ retro: { jobs, last, rev: state.retro.rev + 1 } });
      }
      return;
    }
  }
}

/** Respuesta al «¿Salir de Pilas?»: salir de todos modos o seguir. */
export function answerQuit(quit: boolean) {
  set({ quitAsk: null });
  if (quit) void quitApp(true);
}

/** ¿La ejecución está trabajando (o por hacerlo)? */
export const isActive = (run: Run | null | undefined) => !!run && ACTIVE_STATES.has(run.state);

/** Ejecución abierta más reciente de una tarea (si tiene). */
export function openRunOfTask(runs: Record<string, RunEntry>, taskId: string): Run | null {
  let best: Run | null = null;
  for (const e of Object.values(runs)) {
    if (e.task.id === taskId && (!best || e.run.attempt > best.attempt)) best = e.run;
  }
  return best;
}

// Recarga en caliente (Vite; la Pilas de uso diario corre así): este módulo guarda estado de toda la
// ventana. Si un cambio lo alcanza, volver a ejecutarlo dejaría una copia nueva y vacía mientras la
// ventana sigue suscrita a la vieja, así que mejor se recarga la ventana entera.
if (import.meta.hot) {
  import.meta.hot.accept(() => location.reload());
}
