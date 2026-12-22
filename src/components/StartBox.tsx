/**
 * La caja para empezar (Inicio y «Nueva tarea» de un proyecto): escribes qué hacer y Enter lo empieza; abajo,
 * dónde, con qué modelo y con qué permisos. Mientras escribes busca entre tus conversaciones, por si ya la
 * tenías. Es la misma entrada que ⌘K (components/CommandPalette.tsx), con lugar para adjuntar y dictar.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { navigate } from "../nav";
import { adoptStarted } from "../pi/runViews";
import { GENERAL, listTasks, permissionsGlobal, quickStart, searchConversations, type Task } from "../work/api";
import { seesImages } from "../work/attachments";
import { useModels } from "../work/catalog";
import { ModelSelect } from "../work/models";
import { createTaskNoted, noteRun, useWork } from "../work/store";
import { Button, Icon, notify, replay, Select } from "../ui";
import { DictadoBoton } from "../ui/Dictado";
import { useAtFiles } from "../ui/work/AtFiles";
import { AttachChips, ComposeTools, useAttachments } from "./Attachments";
import { PermissionsControl, type PermMode } from "./chat";
import { suggestProject } from "./CommandPalette";
import { toastError } from "./ui";
import "./StartBox.css";

type Hit = { id: string; title: string; hint: string };

export function StartBox({ projectId: fixed, autoFocus, onDone }: { /** En la página de un proyecto: siempre ahí. */ projectId?: string; autoFocus?: boolean; /** Guardó en el backlog, o Esc con la caja vacía. */ onDone?: () => void }) {
  const projects = useWork((s) => s.projects);
  const catalog = useModels();
  const [text, setText] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const [model, setModel] = useState("");
  const [perm, setPerm] = useState<PermMode | null>(null);
  const [globalPerm, setGlobalPerm] = useState<PermMode>("seguro");
  const [busy, setBusy] = useState(false);
  const [hits, setHits] = useState<Hit[]>([]);
  const box = useRef<HTMLTextAreaElement>(null);
  const att = useAttachments();
  const q = text.trim();
  const suggested = useMemo(() => (fixed ? null : suggestProject(text, projects)), [fixed, text, projects]);
  const projectId = fixed ?? chosen ?? suggested?.id ?? GENERAL;
  const project = projects.find((p) => p.id === projectId);
  const ready = !!q || att.items.length > 0;
  const at = useAtFiles({ box, value: text, onChange: setText, cwd: project?.folder });

  useEffect(() => {
    void permissionsGlobal()
      .then((m) => setGlobalPerm(m as PermMode))
      .catch(() => undefined);
    if (autoFocus) box.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  // Por si ya la tenías: por título o notas, y por lo que se dijo adentro.
  useEffect(() => {
    if (fixed || q.length < 3 || q.length > 80) return setHits([]);
    let alive = true;
    const t = setTimeout(async () => {
      const [tasks, said] = await Promise.all([listTasks({ query: q, limit: 4, includeArchived: false }).catch(() => [] as Task[]), searchConversations(q, 4).catch(() => [])]);
      if (!alive) return;
      const name = (id: string) => projects.find((p) => p.id === id)?.name ?? "General";
      const found: Hit[] = tasks.map((x) => ({ id: x.id, title: x.title, hint: name(x.projectId) }));
      for (const h of said) if (!found.some((f) => f.id === h.taskId)) found.push({ id: h.taskId, title: h.title, hint: `«${h.snippet}»` });
      setHits(found.slice(0, 4));
    }, 160);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q, fixed, projects]);

  async function go(run: (files: Awaited<ReturnType<typeof att.payload>>) => Promise<void>) {
    if (busy) return;
    if (!ready) {
      replay(box.current, "shake");
      box.current?.focus();
      return;
    }
    setBusy(true);
    try {
      await run(await att.payload());
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }
  const start = () =>
    go(async (files) => {
      const r = await quickStart({ message: q, projectId, model: model || undefined, permissionMode: perm ?? undefined, ...(files.length ? { attachments: files } : {}) });
      adoptStarted(r.run);
      noteRun(r.run, r.task);
      att.clear();
      navigate({ kind: "task", id: r.task.id });
    });
  const keep = () =>
    go(async (files) => {
      await createTaskNoted({ projectId, title: q || att.items.map((d) => d.name).join(", "), status: "backlog", source: "quick" }, files.length ? files : undefined);
      setText("");
      att.clear();
      notify(`Guardada en el backlog de ${project?.name ?? "General"}.`);
      onDone?.();
    });

  return (
    <div className="start">
      <div className={`start-box${att.dragging ? " is-drop" : ""}`} {...att.dropProps}>
        <AttachChips attachments={att} blind={!seesImages(model || project?.defaultModel, catalog)} />
        <textarea
          ref={box}
          rows={1}
          aria-label="Qué hacer"
          placeholder={fixed ? "Escribe qué hacer" : "Escribe qué hacer, o busca una conversación"}
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
          onPaste={att.onPaste}
          {...at.boxProps}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || at.onKey(e)) return;
            if (e.key === "Escape" && !ready && onDone) {
              e.stopPropagation();
              onDone();
            }
            if (e.key !== "Enter" || e.shiftKey) return;
            e.preventDefault();
            void (e.ctrlKey || e.metaKey ? keep() : start());
          }}
        />
        {at.menu}
        <div className="start-foot">
          {!fixed && (
            <Select variant="quiet" ariaLabel="Proyecto" title={!chosen && suggested ? "El proyecto que nombraste" : "Dónde se crea"} value={projectId} onChange={setChosen} options={projects.map((p) => ({ value: p.id, label: p.id === GENERAL ? "General" : p.name }))} />
          )}
          <ModelSelect quiet value={model} onChange={setModel} fallback={project?.defaultModel} disabled={busy} projectId={projectId} />
          <PermissionsControl mode={perm ?? (project?.permissionMode as PermMode | null) ?? globalPerm} perm={null} disabled={busy} onChange={setPerm} />
          <span className="start-tools">
            <ComposeTools attachments={att} disabled={busy} />
            <DictadoBoton target={box} value={text} onChange={setText} disabled={busy} />
          </span>
          {ready && (
            <Button variant="ghost" data-kbd="Ctrl Enter" title="Guardarla para después" disabled={busy} onClick={() => void keep()}>
              Al backlog
            </Button>
          )}
          <Button variant={q ? "primary" : "secondary"} data-kbd="Enter" title="Empezar ya" sending={busy} onClick={() => void start()}>
            Empezar
          </Button>
        </div>
      </div>
      {hits.length > 0 && (
        <div className="start-hits" role="group" aria-label="Conversaciones que coinciden">
          {hits.map((h) => (
            <button key={h.id} type="button" className="start-hit" onClick={() => navigate({ kind: "task", id: h.id })}>
              <Icon name="search" small />
              <b>{h.title}</b>
              <span>{h.hint}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
