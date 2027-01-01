/**
 * Ctrl+K (F1.10): captura rápida desde cualquier lugar (y con el atajo global aunque Pilas esté
 * oculta, F3.6). Escribes → *Hazlo ahora* (tarea nueva que corre ya), *Al backlog* o *Programar…*
 * (una rutina nueva con ese texto, F3), en el proyecto sugerido por el texto o por donde estás; o
 * *Ir a…* un proyecto o una tarea.
 */
import { Icon } from "../ui/icons";
import { useFogOut } from "../ui/motion";
import { useEffect, useMemo, useRef, useState } from "react";
import { Command } from "cmdk";
import { currentRoute, navigate } from "../nav";
import { listTasks, quickStart, searchConversations, GENERAL, TASK_STATUS_LABEL, type ConversationHit, type Project, type Task } from "../work/api";
import { adoptStarted } from "../pi/runViews";
import { createTaskNoted, getWork, noteRun, useWork } from "../work/store";
import { toast, toastError } from "./ui";
import { DictadoBoton } from "../ui/Dictado";
import { Select } from "../ui/Select";
import { memorySearch, type MemHit } from "../work/memory";
import { Over } from "../ui/Over";
import { useModal } from "../ui/Dialog";
import { sayFirst } from "../work/sent";

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Si la tarea salió por sus notas o su «hecho cuando» y no por el título (la búsqueda mira los tres,
 *  F4.5): el pedazo donde aparece, para que se vea por qué salió. */
function whereFound(t: Task, q: string): string | null {
  const words = norm(q).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const title = norm(t.title);
  if (!words.length || words.some((w) => title.includes(w))) return null;
  for (const text of [t.notes, t.doneWhen]) {
    // `norm` no cambia el largo de un texto normal (NFC): sus posiciones sirven en el original.
    const hits = words.map((w) => norm(text).indexOf(w)).filter((i) => i >= 0);
    if (!hits.length) continue;
    const at = Math.min(...hits);
    const start = Math.max(0, at - 24);
    const end = Math.min(text.length, at + 56);
    return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
  }
  return null;
}

/** Proyecto que el texto menciona (nombre completo o una palabra de 5+ letras del nombre). */
export function suggestProject(text: string, projects: Project[]): Project | null {
  const t = norm(text);
  let best: { p: Project; score: number } | null = null;
  for (const p of projects) {
    if (p.id === GENERAL) continue;
    const name = norm(p.name).trim();
    const words = [name, ...name.split(/\s+/).filter((w) => w.length >= 5)];
    for (const w of words) {
      if (w.length >= 3 && new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(w)}($|[^\\p{L}\\p{N}])`, "u").test(t)) {
        const score = w === name ? 100 + w.length : w.length;
        if (!best || score > best.score) best = { p, score };
      }
    }
  }
  return best?.p ?? null;
}

/** Proyecto de la pantalla actual (proyecto abierto o el de la tarea abierta). */
function contextProject(): string | null {
  const r = currentRoute();
  if (r.kind === "project" || r.kind === "new-task") return r.id;
  if (r.kind === "task") return getWork().tasks[r.id]?.projectId ?? null;
  return null;
}

export function CommandPalette({ initialMode, onClose }: { initialMode: "now" | "backlog"; onClose: () => void }) {
  const projects = useWork((s) => s.projects);
  const veil = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useFogOut(veil);
  // Esc cierra desde cualquier parte de adentro, Tab no se sale y el foco vuelve a donde estaba.
  useModal(box, onClose);
  const [text, setText] = useState("");
  const [chosen, setChosen] = useState<string | null>(null); // proyecto elegido a mano
  const [found, setFound] = useState<Task[]>([]);
  const [convs, setConvs] = useState<ConversationHit[]>([]);
  const [mem, setMem] = useState<MemHit[]>([]);
  const [busy, setBusy] = useState(false);
  const ctx = useRef(contextProject());
  const input = useRef<HTMLInputElement>(null);

  const suggested = useMemo(() => suggestProject(text, projects), [text, projects]);
  const projectId = chosen ?? suggested?.id ?? ctx.current ?? GENERAL;
  const project = projects.find((p) => p.id === projectId);
  const q = text.trim();

  // "Ir a…": tareas que coinciden (o las recientes si no hay texto).
  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      void listTasks(q ? { query: q, limit: 8, includeArchived: false } : { recent: true, limit: 6 })
        .then((list) => alive && setFound(list))
        .catch(() => undefined);
      // También dentro de las conversaciones (lo que dijeron tú y Pilas). Una Pilas abierta desde antes
      // no tiene el comando: sin resultados hasta reiniciarla.
      if (q.length >= 2)
        void searchConversations(q, 6)
          .then((list) => alive && setConvs(list))
          .catch(() => alive && setConvs([]));
      else setConvs([]);
      // Y en la memoria (solo por palabras: Ctrl+K no espera al modelo).
      if (q.length >= 3)
        void memorySearch(q, false, true, 4)
          .then((r) => alive && setMem(r.hits))
          .catch(() => alive && setMem([]));
      else setMem([]);
    }, 120);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q]);
  // Las que ya salieron en «Ir a…» (por título o notas) no se repiten.
  const convHits = convs.filter((h) => !found.some((t) => t.id === h.taskId));

  const matchingProjects = useMemo(() => {
    const t = norm(q);
    return projects.filter((p) => !t || norm(p.name).includes(t) || norm(p.goal).includes(t)).slice(0, 6);
  }, [projects, q]);

  async function doNow() {
    if (!q || busy) return;
    setBusy(true);
    try {
      const r = await quickStart({ message: q, projectId });
      adoptStarted(r.run);
      noteRun(r.run, r.task);
      sayFirst(r.task.id, q);
      onClose();
      navigate({ kind: "task", id: r.task.id });
    } catch (e) {
      toastError(e);
      setBusy(false);
    }
  }

  async function toBacklog() {
    if (!q || busy) return;
    setBusy(true);
    try {
      // source "quick": si el texto es largo, va a las notas y el título lo pone el modelo barato.
      await createTaskNoted({ projectId, title: q, status: "backlog", source: "quick" });
      toast(`Al backlog de ${project?.name ?? "General"}`);
      onClose();
    } catch (e) {
      toastError(e);
      setBusy(false);
    }
  }

  const create = q
    ? [
        <Command.Item key="now" value="crear-ahora" onSelect={() => void doNow()} disabled={busy}>
          <span className="cmd-icon"><Icon name="play" small /></span>
          <span className="cmd-main">Hazlo ahora</span>
          <span className="cmd-hint">tarea nueva en {project?.name ?? "General"} y empieza</span>
        </Command.Item>,
        <Command.Item key="backlog" value="crear-backlog" onSelect={() => void toBacklog()} disabled={busy}>
          <span className="cmd-icon"><Icon name="tray" small /></span>
          <span className="cmd-main">Al backlog</span>
          <span className="cmd-hint">guardar en {project?.name ?? "General"} para después</span>
        </Command.Item>,
      ]
    : [];
  if (initialMode === "backlog") create.reverse();
  // Siempre al final: Enter sigue siendo «Hazlo ahora» / «Al backlog».
  if (q)
    create.push(
      <Command.Item
        key="routine"
        value="crear-rutina"
        onSelect={() => {
          onClose();
          navigate({ kind: "routines", id: "new", prompt: q, projectId });
        }}
        disabled={busy}
      >
        <span className="cmd-icon"><Icon name="loop" small /></span>
        <span className="cmd-main">Programar…</span>
        <span className="cmd-hint">una rutina en {project?.name ?? "General"}: tú eliges cuándo</span>
      </Command.Item>,
    );

  return (
    <Over>
    <div ref={veil} className="palette-overlay" onMouseDown={onClose}>
      <div ref={box} className="palette" role="dialog" aria-modal="true" aria-label="Captura rápida" tabIndex={-1} onMouseDown={(e) => e.stopPropagation()}>
        <Command
          shouldFilter={false}
          loop
          label="Captura rápida"
        >
          <Command.Input
            ref={input}
            autoFocus
            value={text}
            onValueChange={setText}
            placeholder={initialMode === "backlog" ? "¿Qué tarea agregamos?" : "Escribe qué hacer, o busca un proyecto o tarea…"}
          />
          <div className="palette-project">
            <span className="muted">Proyecto</span>
            <span className="palette-proj" onKeyDown={(e) => e.key !== "Escape" && e.stopPropagation()}>
              <Select variant="quiet" ariaLabel="Dónde se crea la tarea" title="Dónde se crea la tarea" value={projectId} onChange={(v) => setChosen(v)} options={projects.map((p) => ({ value: p.id, label: p.name }))} />
            </span>
            {!chosen && suggested && suggested.id === projectId && <span className="muted small">sugerido por el texto</span>}
            {!chosen && !suggested && ctx.current && ctx.current === projectId && projectId !== GENERAL && <span className="muted small">donde estás</span>}
            <DictadoBoton target={input} value={text} onChange={setText} disabled={busy} className="dictado--abajo" />
          </div>
          <Command.List>
            {create.length > 0 && <Command.Group heading="Crear">{create}</Command.Group>}
            {(matchingProjects.length > 0 || found.length > 0) && (
              <Command.Group heading="Ir a…">
                {matchingProjects.map((p) => (
                  <Command.Item
                    key={p.id}
                    value={`p-${p.id}`}
                    onSelect={() => {
                      onClose();
                      navigate({ kind: "project", id: p.id });
                    }}
                  >
                    <span className="cmd-icon"><Icon name="folder" small /></span>
                    <span className="cmd-main">{p.name}</span>
                    <span className="cmd-hint">{p.goal || "proyecto"}</span>
                  </Command.Item>
                ))}
                {found.map((t) => {
                  const where = q ? whereFound(t, q) : null;
                  const projectName = projects.find((p) => p.id === t.projectId)?.name ?? "";
                  return (
                    <Command.Item
                      key={t.id}
                      value={`t-${t.id}`}
                      onSelect={() => {
                        onClose();
                        navigate({ kind: "task", id: t.id });
                      }}
                    >
                      <span className="cmd-icon"><Icon name="chevr" small /></span>
                      <span className="cmd-main">{t.title}</span>
                      <span className="cmd-hint" title={where ?? undefined}>
                        {where ? `«${where}» · ${projectName}` : `${projectName} · ${TASK_STATUS_LABEL[t.status].toLowerCase()}`}
                      </span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
            )}
            {convHits.length > 0 && (
              <Command.Group heading="En conversaciones">
                {convHits.map((h) => (
                  <Command.Item
                    key={`c-${h.taskId}`}
                    value={`c-${h.taskId}`}
                    onSelect={() => {
                      onClose();
                      navigate({ kind: "task", id: h.taskId });
                    }}
                  >
                    <span className="cmd-icon"><Icon name="search" small /></span>
                    <span className="cmd-main">{h.title}</span>
                    <span className="cmd-hint" title={h.snippet}>
                      «{h.snippet}» · {h.role === "user" ? "tú" : "Pilas"}
                    </span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
            {mem.length > 0 && (
              <Command.Group heading="En la memoria">
                {mem.map((h) => (
                  <Command.Item
                    key={`m-${h.id}`}
                    value={`m-${h.id}`}
                    onSelect={() => {
                      onClose();
                      navigate({ kind: "memory", tab: "know", scope: "all", note: h.id });
                    }}
                  >
                    <span className="cmd-icon"><Icon name="mem" small /></span>
                    <span className="cmd-main">{h.text.length > 90 ? `${h.text.slice(0, 90)}…` : h.text}</span>
                    <span className="cmd-hint">{h.kind === "lesson" ? "lección" : "dato"}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
            {!q && matchingProjects.length === 0 && found.length === 0 && <Command.Empty>Escribe para crear una tarea.</Command.Empty>}
          </Command.List>
          <div className="palette-foot muted small">
            Enter: {q ? (initialMode === "backlog" ? "al backlog" : "hazlo ahora") : "abrir"} · ↑↓ elegir · Esc cerrar
          </div>
        </Command>
      </div>
    </div>
    </Over>
  );
}
