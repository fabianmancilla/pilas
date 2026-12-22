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
  const say = (st: ConvState, word: string | null): Conv => ({ task, run, st, what: [word, extra].filter(Boolean).join(" · ") || null, extra: extra || null, quiet: n.quiet > 0, k: st === "work" ? progressOf(run) : null, at });
  if (need === "failure" || run?.state === "failed") return say("fail", "falló");
  if (asking || need) return say("turn", "tu turno");
  if (run?.state === "queued") return say("queue", "en cola");
  if (run && ACTIVE.has(run.state)) return say("work", steps(run));
  if (n.alive) return say("work", null);
  if (run?.state === "review" && (run.endedAt ?? 0) > ctx.seenAt(task.id)) return say("new", "entregó");
  return say("idle", null);
}

const RANK: Record<ConvState, number> = { turn: 0, fail: 0, work: 1, queue: 2, new: 3, idle: 4 };

/** Lo que tiene algo pendiente, arriba; en cada grupo, lo último que se movió primero. */
export function sortConvs(convs: Conv[]): Conv[] {
  return [...convs].sort((a, b) => RANK[a.st] - RANK[b.st] || b.at - a.at || a.task.title.localeCompare(b.task.title));
}

export type MenuGroup = { project: Project; convs: Conv[] };

/** Los proyectos en su orden, con sus conversaciones; General (lo suelto) va al final. */
export function menuGroups(projects: Project[], convs: Conv[], general: string): MenuGroup[] {
  const by = new Map<string, Conv[]>();
  for (const c of convs) by.set(c.task.projectId, [...(by.get(c.task.projectId) ?? []), c]);
  return [...projects].sort((a, b) => Number(a.id === general) - Number(b.id === general)).map((project) => ({ project, convs: sortConvs(by.get(project.id) ?? []) }));
}

/** Las que se ven sin pedir más: todas las que tienen algo pendiente, hasta `PER_PROJECT`, y la abierta. */
export function visibleConvs(convs: Conv[], all: boolean, openId: string | null): { shown: Conv[]; more: number } {
  if (all) return { shown: convs, more: 0 };
  const n = Math.max(PER_PROJECT, convs.filter((c) => c.st !== "idle").length);
  const shown = convs.filter((c, i) => i < n || c.task.id === openId);
  return { shown, more: convs.length - shown.length };
}

/** Con el cursor encima, el orden que ya se veía: ninguna fila cambia de lugar bajo el clic. */
export function steadyConvs(shown: string[], next: Conv[], hold: boolean): Conv[] {
  if (!hold || !shown.length) return next;
  const by = new Map(next.map((c) => [c.task.id, c]));
  const kept = shown.map((id) => by.get(id)).filter((c): c is Conv => !!c);
  const known = new Set(shown);
  return [...kept, ...next.filter((c) => !known.has(c.task.id))];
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
