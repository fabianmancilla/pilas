/**
 * El menú de conversaciones por proyecto (docs/DESIGN.md › Menú): en qué va cada una y en qué orden. Puro:
 * se prueba con `node scripts/ui/menu-test.ts`.
 *
 * Contesta «¿de quién es el turno?» con las mismas palabras para Claude Code y para GLM.
 */
import type { Project, Run, Task } from "./api";
import { countRunning, type BackgroundItem } from "./running";

/** `turn`: te toca a ti. `new`: entregó y todavía no la ves. `idle`: ya la viste, nada pendiente. */
export type ConvState = "turn" | "fail" | "work" | "queue" | "new" | "idle";

export type Conv = {
  task: Task;
  run: Run | null;
  st: ConvState;
  /** La palabra bajo el título («tu turno», «paso 3 de 5 · 1 sin novedad»); `null` si no hay nada que decir. */
  what: string | null;
  /** Lo que la marca de color no dice ya («paso 3 de 5 · 1 en marcha»): el segundo renglón del menú; `null` y no hay renglón. */
  note: string | null;
  /** Solo lo de fondo («3 en marcha», «1 sin novedad»), para quien ya dice en qué va. */
  extra: string | null;
  /** Algo de fondo lleva rato sin señales: la palabra va en ámbar. */
  quiet: boolean;
  /** Avance del plan, de 0 a 1; `null` si trabaja sin plan o no trabaja. */
  k: number | null;
  /** Última vez que pasó algo (ms). */
  at: number;
};

/** Cuántas se ven por proyecto antes de «N más» (las que tienen algo pendiente se ven siempre). */
export const PER_PROJECT = 3;

const ACTIVE = new Set(["queued", "starting", "working", "waiting", "needs_you"]);

export type ConvContext = {
  /** Tareas con un permiso, una pregunta o una falla sin atender. */
  needs: ReadonlyMap<string, "permission" | "question" | "failure">;
  /** Cuándo la viste por última vez (work/seen.ts). */
  seenAt: (taskId: string) => number;
  background: Record<string, BackgroundItem[]>;
  now: number;
};

function plan(run: Run | null): { done: number; n: number } | null {
  try {
    const p = JSON.parse(run?.planJson ?? "null") as { steps?: string[]; done?: number } | null;
    const n = p?.steps?.length ?? 0;
    const done = p?.done ?? 0;
    return n > 1 && done < n ? { done, n } : null;
  } catch {
    return null; // plan ilegible: se dice «trabajando»
  }
}
/** Cuánto lleva del plan, de 0 a 1; `null` sin plan. */
export const progressOf = (run: Run | null): number | null => {
  const p = plan(run);
  return p && p.done / p.n;
};
const steps = (run: Run) => {
  const p = plan(run);
  return p ? `paso ${p.done + 1} de ${p.n}` : "trabajando";
};

export function convOf(task: Task, run: Run | null, ctx: ConvContext): Conv {
  const at = Math.max(task.updatedAt ?? 0, run?.endedAt ?? 0, run?.startedAt ?? 0);
  const need = ctx.needs.get(task.id);
  const asking = run?.state === "needs_you";
  const n = countRunning(run ? (ctx.background[run.id] ?? []) : [], ctx.now, asking);
  // Lo de fondo se dice después del estado: «tu turno · 3 en marcha», «paso 2 de 5 · 1 sin novedad».
  const extra = n.quiet ? `${n.quiet} sin novedad` : n.alive ? `${n.alive} en marcha` : "";
  const say = (st: ConvState, word: string | null, adds = false): Conv => ({ task, run, st, what: [word, extra].filter(Boolean).join(" · ") || null, note: [adds && word, extra].filter(Boolean).join(" · ") || null, extra: extra || null, quiet: n.quiet > 0, k: st === "work" ? progressOf(run) : null, at });
  if (need === "failure" || run?.state === "failed") return say("fail", "falló");
  if (asking || need) return say("turn", "tu turno");
  if (run?.state === "queued" || run?.state === "waiting") return say("queue", "en cola");
  if (run && ACTIVE.has(run.state)) return say("work", steps(run), !!plan(run));
  if (n.alive) return say("work", null);
  if (run?.state === "review" && (run.endedAt ?? 0) > ctx.seenAt(task.id)) return say("new", "entregó");
  return say("idle", null);
}

/** Lo último que usaste, arriba: le escribiste, la cambiaste, o el agente entregó. */
export function sortConvs(convs: Conv[]): Conv[] {
  return [...convs].sort((a, b) => b.at - a.at || a.task.title.localeCompare(b.task.title));
}

export type MenuGroup = { project: Project; convs: Conv[] };

/**
 * General (lo suelto) va primero; luego los proyectos con tareas abiertas, el último que usaste arriba; al
 * final los que no tienen ninguna abierta, en su orden de siempre. Las hechas no salen en el menú.
 */
export function menuGroups(projects: Project[], convs: Conv[], general: string): MenuGroup[] {
  const by = new Map<string, Conv[]>();
  for (const c of convs) if (isOpen(c.task)) by.set(c.task.projectId, [...(by.get(c.task.projectId) ?? []), c]);
  const at = (g: MenuGroup) => (g.project.id === general ? Infinity : (g.convs[0]?.at ?? -1));
  return projects.map((project) => ({ project, convs: sortConvs(by.get(project.id) ?? []) })).sort((a, b) => (at(a) === at(b) ? 0 : at(b) - at(a)));
}

/** Hecha o archivada ya no está abierta. */
export const isOpen = (t: Task) => t.status !== "done" && t.status !== "archived";

/** La lista leída, con lo que cambió después de leerla: una que acabas de marcar hecha se va en el momento. */
export function freshest(listed: Task[], known: Record<string, Task>): Task[] {
  return listed.map((t) => ((known[t.id]?.updatedAt ?? 0) > (t.updatedAt ?? 0) ? known[t.id] : t));
}

/** Las que se ven sin pedir más: las `PER_PROJECT` últimas, todas las que tienen algo pendiente y la abierta. */
export function visibleConvs(convs: Conv[], all: boolean, openId: string | null): { shown: Conv[]; more: number } {
  if (all) return { shown: convs, more: 0 };
  const shown = convs.filter((c, i) => i < PER_PROJECT || c.st !== "idle" || c.task.id === openId);
  return { shown, more: convs.length - shown.length };
}

/** Con el cursor encima, el orden que ya se veía: ninguna fila cambia de lugar bajo el clic. */
export function steady<T>(shown: string[], next: T[], hold: boolean, id: (x: T) => string): T[] {
  if (!hold || !shown.length) return next;
  const by = new Map(next.map((x) => [id(x), x]));
  const kept = shown.map((k) => by.get(k)).filter((x): x is T => !!x);
  const known = new Set(shown);
  return [...kept, ...next.filter((x) => !known.has(id(x)))];
}

/** La siguiente que te espera, después de la abierta (⌘J da la vuelta). */
export function nextWaiting(groups: MenuGroup[], openId: string | null): Conv | null {
  const all = groups.flatMap((g) => g.convs);
  const waiting = all.filter((c) => c.st === "turn" || c.st === "fail");
  if (!waiting.length) return null;
  const at = waiting.findIndex((c) => c.task.id === openId);
  const next = waiting[(at + 1) % waiting.length];
  return next.task.id === openId ? null : next;
}
