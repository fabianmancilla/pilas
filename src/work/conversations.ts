/**
 * Las conversaciones abiertas de todos los proyectos, con su estado (work/menu.ts): el menú, el banco, ⌘J e
 * Inicio leen de aquí, así dan la misma cuenta.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useBeside, useRoute } from "../nav";
import { ACTIVE_STATES } from "../pi/runViews";
import { useTick } from "../components/ui";
import { cantRead } from "../ui";
import { GENERAL, listTasks, type Task } from "./api";
import { convOf, freshest, isOpen, menuGroups, type Conv, type ConvState, type MenuGroup } from "./menu";
import { useNeeds } from "./needs";
import { leftUnseen, seenAt, useSeenVersion } from "./seen";
import { useWork, type RunEntry } from "./store";

export type Conversations = { groups: MenuGroup[]; all: Conv[]; ready: boolean; failed: string | null };

export function useConversations(): Conversations {
  const route = useRoute();
  const projects = useWork((s) => s.projects);
  const runs = useWork((s) => s.runs);
  const background = useWork((s) => s.background);
  const version = useWork((s) => s.tasksVersion);
  const known = useWork((s) => s.tasks);
  const seen = useSeenVersion();
  const needs = useNeeds();
  const [open, setOpen] = useState<Task[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void listTasks({ statuses: ["doing", "review"] })
      .then((l) => alive && (setOpen(l), setFailed(null)))
      .catch((e) => alive && (setOpen((o) => o ?? []), setFailed(cantRead("tus conversaciones", e))));
    return () => {
      alive = false;
    };
  }, [version]);
  // «Sin novedad» aparece solo con que pase el tiempo.
  useTick(15_000, Object.keys(background).length > 0);
  // La que estás viendo ya la viste, aunque su hora se guarde hasta que la dejas.
  const visited = useRef(new Map<string, number>());
  const openId = route.kind === "task" ? route.id : null;
  const beside = useBeside();
  const besideId = beside.shown ? beside.id : null;
  if (openId) visited.current.set(openId, Date.now());
  if (besideId) visited.current.set(besideId, Date.now());

  const last = useMemo(() => {
    const m = new Map<string, RunEntry>();
    for (const e of Object.values(runs)) {
      const prev = m.get(e.task.id);
      if (!prev || e.run.attempt > prev.run.attempt) m.set(e.task.id, e);
    }
    return m;
  }, [runs]);

  const minute = Math.floor(Date.now() / 15_000);
  return useMemo(() => {
    const tasks = new Map<string, Task>(freshest(open ?? [], known).map((t) => [t.id, t]));
    // Lo que trabaja (o quedó en cola) aunque su tarea esté en Siguiente; y lo recién cambiado, sin esperar la lista.
    for (const e of last.values()) if (ACTIVE_STATES.has(e.run.state) && !tasks.has(e.task.id)) tasks.set(e.task.id, e.task);
    const ctx = {
      needs: new Map(needs.map((n) => [n.taskId, n.kind])),
      seenAt: (id: string) => (leftUnseen(id) ? seenAt(id) : id === openId || id === besideId ? Infinity : Math.max(seenAt(id), visited.current.get(id) ?? 0)),
      background,
      now: Date.now(),
    };
    const all = [...tasks.values()].filter(isOpen).map((t) => convOf(t, last.get(t.id)?.run ?? null, ctx));
    const groups = menuGroups(projects, all, GENERAL);
    return { groups, all: groups.flatMap((g) => g.convs), ready: open !== null, failed };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, failed, known, last, needs, background, projects, openId, seen, minute]);
}

/** Lo que un lector de pantalla oye de tus conversaciones: que una terminó, falló o te necesita. Lo demás es ruido. */
export function useNews({ all, ready }: Conversations): string {
  const before = useRef<Map<string, ConvState> | null>(null);
  const [news, setNews] = useState("");
  useEffect(() => {
    if (!ready) return;
    const had = before.current;
    before.current = new Map(all.map((c) => [c.task.id, c.st]));
    const said = all.flatMap((c) => {
      const was = had?.get(c.task.id);
      if (!was || was === c.st) return [];
      return c.st === "turn" ? [`Tu turno: ${c.task.title}`] : c.st === "fail" ? [`Falló: ${c.task.title}`] : was === "work" && c.st !== "queue" ? [`${c.run?.state === "stopped" ? "Detenida" : "Terminó"}: ${c.task.title}`] : [];
    });
    // La misma noticia dos veces seguidas se vuelve a oír solo si el texto cambia.
    const text = said.join(". ");
    if (text) setNews((was) => (was === text ? `${text}\u00A0` : text));
  }, [all, ready]);
  return news;
}
