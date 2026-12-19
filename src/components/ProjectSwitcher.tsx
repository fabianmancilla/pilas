/**
 * Conmutador de proyecto (fase 4, docs/DESIGN.md › Lugares): en la barra de títulos, el proyecto donde estás
 * — su nombre y su pulso — y, al abrirlo, todos los proyectos con lo que corre en cada uno y sus
 * conversaciones activas. Escribes un nombre que no existe y aparece «Proyecto nuevo»; Enter te lleva a
 * elegir su carpeta con el nombre puesto. Los proyectos cerrados vuelven desde aquí.
 *
 * Teclado: ↑/↓ elegir · Enter abrir · Esc cerrar. El arrastre de la ventana empieza fuera del botón.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { currentRoute, navigate, type Route } from "../nav";
import { archiveProject, GENERAL, listProjects, type Project, type Task } from "../work/api";
import { refreshProjects, useWork, type RunEntry } from "../work/store";
import { ACTIVE_STATES } from "../pi/runViews";
import { runLine, toastError } from "./ui";
import { Icon } from "../ui/icons";
import { kbd } from "../ui/keys";

type Row =
  | { kind: "project"; p: Project; what: string | null; need: boolean; live: RunEntry[] }
  | { kind: "closed"; p: Project }
  | { kind: "new"; name: string };

function projectOf(route: Route, tasks: Record<string, Task>): string | null {
  if (route.kind === "project") return route.id;
  if (route.kind === "task") return tasks[route.id]?.projectId ?? null;
  if (route.kind === "routines") return route.projectId ?? null;
  return null;
}

export function ProjectSwitcher() {
  const route = currentRoute();
  const projects = useWork((s) => s.projects);
  const runs = useWork((s) => s.runs);
  const tasks = useWork((s) => s.tasks);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [cursor, setCursor] = useState(0);
  const [closed, setClosed] = useState<Project[]>([]);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const here = projectOf(route, tasks);
  const current = projects.find((p) => p.id === here) ?? null;

  useEffect(() => {
    if (!open) return;
    setQ("");
    setCursor(0);
    input.current?.focus();
    void listProjects(true)
      .then((all) => setClosed(all.filter((p) => p.archivedAt).sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)).slice(0, 6)))
      .catch(() => undefined);
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);

  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    const live: Record<string, RunEntry[]> = {};
    for (const e of Object.values(runs)) {
      if (!ACTIVE_STATES.has(e.run.state)) continue;
      (live[e.task.projectId] ??= []).push(e);
    }
    const out: Row[] = [];
    for (const p of projects) {
      const l = live[p.id] ?? [];
      const need = l.some((e) => e.run.state === "needs_you");
      const working = l.filter((e) => e.run.state !== "queued" && e.run.state !== "waiting" && e.run.state !== "needs_you");
      const what = need ? "te necesita" : working.length > 1 ? `${working.length} trabajando` : working.length === 1 ? working[0].run.activity ?? "trabajando" : null;
      const text = `${p.name} ${p.goal ?? ""}`.toLowerCase();
      if (t && !text.includes(t)) continue;
      out.push({ kind: "project", p, what, need, live: l.filter((e) => e.run.state !== "queued").slice(0, 3) });
    }
    if (t && !projects.some((p) => p.name.toLowerCase() === q.trim().toLowerCase())) out.push({ kind: "new", name: q.trim() });
    if (!t && closed.length) for (const p of closed) out.push({ kind: "closed", p });
    return out;
  }, [projects, runs, q, closed]);

  const go = (r: Row) => {
    setOpen(false);
    if (r.kind === "project") navigate({ kind: "project", id: r.p.id });
    else if (r.kind === "new") navigate({ kind: "new-project", focus: "new", name: r.name });
    else {
      void archiveProject(r.p.id, false).then(refreshProjects).then(() => navigate({ kind: "project", id: r.p.id })).catch(toastError);
    }
  };

  return (
    <div className="pswitch" ref={root}>
      <button
        type="button"
        className="pswitch-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={current ? `${current.name} — cambiar de proyecto` : "Cambiar de proyecto"}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="folder" small />
        <span className="pswitch-name">{current ? current.name : "Proyectos"}</span>
        {current && Object.values(runs).some((e) => e.task.projectId === current.id && ACTIVE_STATES.has(e.run.state)) && <span className="live" aria-label="Algo corre aquí" />}
        <Icon name="chev" small className="pswitch-caret" />
      </button>
      {open && (
        <div className="pswitch-pop" role="dialog" aria-label="Cambiar de proyecto" data-tauri-drag-region="false" onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            setOpen(false);
          } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setCursor((c) => (c + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % Math.max(1, rows.length));
          } else if (e.key === "Enter") {
            e.preventDefault();
            const r = rows[cursor];
            if (r) go(r);
          }
        }}>
          <input ref={input} className="pswitch-input" value={q} onChange={(e) => { setQ(e.target.value); setCursor(0); }} placeholder="Escribe para cambiar de proyecto, o el nombre de uno nuevo…" aria-label="Proyecto" />
          <div className="pswitch-list" role="listbox">
            {rows.length === 0 && <div className="pswitch-empty">Sin proyectos con ese nombre. Pulsa Enter para crearlo.</div>}
            {rows.map((r, i) =>
              r.kind === "project" ? (
                <div key={r.p.id} className={`pswitch-item${i === cursor ? " is-cursor" : ""}${r.p.id === here ? " is-here" : ""}`} role="option" aria-selected={r.p.id === here}>
                  <button type="button" className="pswitch-row" onClick={() => go(r)} onMouseEnter={() => setCursor(i)}>
                    <Icon name={r.p.id === GENERAL ? "tray" : "folder"} small />
                    <span className="pswitch-main">
                      <span className="pswitch-title">{r.p.name}</span>
                      {r.what && <span className={`pswitch-what${r.need ? " is-need" : ""}`}>{r.what}</span>}
                    </span>
                    {r.p.id === here && <Icon name="check" small className="here" />}
                  </button>
                  {r.live.length > 0 && (
                    <div className="pswitch-live">
                      {r.live.map((e) => (
                        <button key={e.run.id} type="button" className="pswitch-conv" onClick={() => { setOpen(false); navigate({ kind: "task", id: e.task.id, focus: e.run.state === "needs_you" ? "need" : undefined }); }} title={e.task.title}>
                          <span className={`live pswitch-dot${e.run.state === "needs_you" ? " need" : ""}`} aria-hidden="true" />
                          <span className="pswitch-conv-t">{e.task.title}</span>
                          <span className="pswitch-conv-s">{e.run.state === "needs_you" ? "te necesita" : runLine(e.run)}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : r.kind === "new" ? (
                <div key="new" className={`pswitch-item is-new${cursor === i ? " is-cursor" : ""}`} role="option" aria-selected={false}>
                  <button type="button" className="pswitch-row" onClick={() => go(r)} onMouseEnter={() => setCursor(i)}>
                    <Icon name="plus" small />
                    <span className="pswitch-main">
                      <span className="pswitch-title">Proyecto nuevo «{r.name}»</span>
                      <span className="pswitch-what">elige su carpeta en el paso siguiente</span>
                    </span>
                    <kbd>{kbd("Enter")}</kbd>
                  </button>
                </div>
              ) : (
                <div key={`closed-${r.p.id}`} className={`pswitch-item is-closed${cursor === i ? " is-cursor" : ""}`} role="option" aria-selected={false}>
                  <button type="button" className="pswitch-row" onClick={() => go(r)} onMouseEnter={() => setCursor(i)} title="Está cerrado: al abrirlo vuelve a la lista">
                    <Icon name="folder" small />
                    <span className="pswitch-main">
                      <span className="pswitch-title">{r.p.name}</span>
                      <span className="pswitch-what">cerrado · ábrelo y vuelve</span>
                    </span>
                  </button>
                </div>
              ),
            )}
          </div>
          <div className="pswitch-foot">
            <span><kbd>↑</kbd><kbd>↓</kbd> elegir</span><span><kbd>Enter</kbd> abrir</span><span><kbd>Esc</kbd> cerrar</span><span><kbd>{kbd("Ctrl K")}</kbd> buscar</span>
          </div>
        </div>
      )}
    </div>
  );
}
