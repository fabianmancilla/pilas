/** Lo que espera por ti, de todas las tareas: permisos, preguntas y fallas (menú, Inicio y ⌘J). */
import { useMemo } from "react";
import { ACTIVE_STATES } from "../pi/runViews";
import type { Run } from "./api";
import { useWork, type RunEntry } from "./store";

export type Need = { taskId: string; title: string; kind: "permission" | "question" | "failure"; projectId: string | null; since?: number };

/** ¿Esta entregó con una pregunta que no has contestado? Es tu turno, no solo una entrega: la pregunta la pone Rust (pool.rs). */
export function useAsks(): (run: Run | null | undefined) => boolean {
  const inbox = useWork((s) => s.inbox);
  return useMemo(() => {
    const open = new Set(inbox.filter((i) => i.kind === "question" && !i.resolvedAt).map((i) => i.runId));
    return (run) => run?.state === "review" && open.has(run.id);
  }, [inbox]);
}

/** Lo que te necesita, sin repetir tarea: lo que espera tu respuesta y lo que falló. */
export function useNeeds(active?: RunEntry[]): Need[] {
  const runs = useWork((s) => s.runs);
  const inbox = useWork((s) => s.inbox);
  const live = active ?? Object.values(runs).filter((e) => ACTIVE_STATES.has(e.run.state));
  return useMemo(() => {
    const out: Need[] = [];
    const seen = new Set<string>();
    for (const i of inbox) {
      if (i.resolvedAt || !i.taskId || seen.has(i.taskId)) continue;
      if (i.kind === "permission" || i.kind === "question" || i.kind === "failure") {
        out.push({ taskId: i.taskId, title: i.title, kind: i.kind, projectId: i.projectId, since: i.createdAt });
        seen.add(i.taskId);
      }
    }
    for (const e of live) {
      if (e.run.state !== "needs_you" || seen.has(e.task.id)) continue;
      out.push({ taskId: e.task.id, title: e.task.title, kind: "question", projectId: e.task.projectId, since: e.run.endedAt ?? undefined });
      seen.add(e.task.id);
    }
    for (const e of Object.values(runs)) {
      if (e.run.state === "failed" && !seen.has(e.task.id)) {
        out.push({ taskId: e.task.id, title: e.task.title, kind: "failure", projectId: e.task.projectId, since: e.run.endedAt ?? undefined });
        seen.add(e.task.id);
      }
    }
    return out;
  }, [inbox, live, runs]);
}
