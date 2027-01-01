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
import { drafts, useDraft } from "../work/drafts";
import { useWho } from "../work/models";
import { sayFirst } from "../work/sent";
import { createTaskNoted, noteRun, useWork } from "../work/store";
import { Button, Icon, notify, Select, refuse, useTall } from "../ui";
import { DictadoBoton } from "../ui/Dictado";
import { focusHere } from "../ui/focus";
import { launchFrom } from "../ui/motion";
import { useAtFiles } from "../ui/work/AtFiles";
import { AttachChips, ComposeTools, useAttachments } from "./Attachments";
import { PermissionsControl, type PermMode } from "./permissions";
import { suggestProject } from "../work/suggest";
import { toastError } from "./ui";
import "./StartBox.css";

type Hit = { id: string; title: string; hint: string };

/** El último ejemplo puesto en la caja: el siguiente toma su lugar; lo que escribiste tú se queda abajo. */
let example = "";

export function StartBox({
  projectId: fixed,
  autoFocus,
  seed,
  onDone,
}: {
  /** En la página de un proyecto: siempre ahí. */
  projectId?: string;
  autoFocus?: boolean;
  /** Un ejemplo de «Para empezar» (Inicio): queda escrito, con lo que hay que cambiar ([así]) ya marcado. */
  seed?: { text: string } | null;
  /** Guardó en el backlog, o Esc con la caja vacía. */
  onDone?: () => void;
}) {
  const projects = useWork((s) => s.projects);
  const catalog = useModels();
  /** Lo escrito y lo adjunto sobreviven al cambiar de vista; en un proyecto, los mismos de su «Nueva tarea». */
  const slot = fixed ? `nueva:${fixed}` : "inicio";
  const [text, setText] = useDraft(slot);
  const [chosen, setChosen] = useState<string | null>(null);
  const [perm, setPerm] = useState<PermMode | null>(null);
  const [globalPerm, setGlobalPerm] = useState<PermMode>("seguro");
  /** Lo que va saliendo: la caja ya está libre para seguir escribiendo. */
  const [going, setGoing] = useState<string | null>(null);
  const busy = going !== null;
  const [hits, setHits] = useState<Hit[]>([]);
  const box = useRef<HTMLTextAreaElement>(null);
  const att = useAttachments(slot);
  const shown = going ?? text, q = shown.trim();
  const suggested = useMemo(() => (fixed ? null : suggestProject(shown, projects)), [fixed, shown, projects]);
  const projectId = fixed ?? chosen ?? suggested?.id ?? GENERAL;
  const project = projects.find((p) => p.id === projectId);
  const who = useWho(project, projectId);
  const ready = !!q || att.items.length > 0;
  const at = useAtFiles({ box, value: text, onChange: setText, cwd: project?.folder });
  useTall(box, text);

  useEffect(() => {
    void permissionsGlobal()
      .then(setGlobalPerm)
      .catch(() => undefined);
    if (autoFocus) focusHere(box.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!seed) return;
    setText([seed.text, text === example ? "" : text.trim()].filter(Boolean).join("\n\n"));
    example = seed.text;
    const f = requestAnimationFrame(() => {
      const gap = /\[[^\]]*\]/.exec(seed.text);
      const from = gap?.index ?? seed.text.length;
      box.current?.focus();
      box.current?.setSelectionRange(from, from + (gap?.[0].length ?? 0));
    });
    return () => cancelAnimationFrame(f);
  }, [seed]);

  // Por si ya la tenías: por título o notas, y por lo que se dijo adentro.
  useEffect(() => {
    if (fixed || q.length < 3 || q.length > 80) return setHits([]);
    let alive = true;
    const t = setTimeout(async () => {
      const [tasks, said] = await Promise.all([listTasks({ query: q, limit: 4, includeArchived: true }).catch(() => [] as Task[]), searchConversations(q, 4).catch(() => [])]);
      if (!alive) return;
      const name = (id: string) => projects.find((p) => p.id === id)?.name ?? "General";
      const found: Hit[] = tasks.map((x) => ({ id: x.id, title: x.title, hint: x.status === "archived" ? `${name(x.projectId)} · archivada` : name(x.projectId) }));
      for (const h of said) if (!found.some((f) => f.id === h.taskId)) found.push({ id: h.taskId, title: h.title, hint: `«${h.snippet}»` });
      setHits(found.slice(0, 4));
    }, 160);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [q, fixed, projects]);

  async function go(run: (out: Awaited<ReturnType<typeof att.take>>) => Promise<void>) {
    if (busy) return;
    if (!ready) {
      refuse(box.current);
      box.current?.focus();
      return;
    }
    setGoing(text);
    setText("");
    try {
      await run(await att.take());
    } catch (e) {
      const more = drafts.get(slot)?.trim();
      setText(more ? `${text}\n\n${more}` : text);
      toastError(e);
    } finally {
      setGoing(null);
    }
  }
  const start = () =>
    go(async ({ files, sent }) => {
      const r = await quickStart({ message: q, projectId, ...who.sent, permissionMode: perm ?? undefined, ...(files.length ? { attachments: files } : {}) });
      adoptStarted(r.run);
      noteRun(r.run, r.task);
      sayFirst(r.task.id, q);
      if (!box.current) return void sent(); // te fuiste a otra pantalla: no te saca de ahí
      launchFrom(box.current.closest(".start-box"));
      drafts.set(r.task.id, drafts.get(slot) ?? "");
      setText("");
      sent(r.task.id);
      navigate({ kind: "task", id: r.task.id });
    });
  const keep = () =>
    go(async ({ files, sent }) => {
      await createTaskNoted({ projectId, title: q || att.items.map((d) => d.name).join(", "), status: "backlog", source: "quick" }, files.length ? files : undefined);
      sent();
      notify(`Guardada en el backlog de ${project?.name ?? "General"}.`);
      onDone?.();
    });

  return (
    <div className="start">
      <div className={`start-box${att.dragging ? " is-drop" : ""}`} {...att.dropProps}>
        <AttachChips attachments={att} blind={!seesImages(who.effective, catalog)} />
        <textarea
          ref={box}
          rows={1}
          aria-label="Qué hacer"
          placeholder={busy ? "Empezando…" : fixed ? "Escribe qué hacer" : "Escribe qué hacer, o busca una conversación"}
          value={text}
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
          {who.controls(busy)}
          <PermissionsControl mode={perm ?? (project?.permissionMode as PermMode | null) ?? globalPerm} perm={null} disabled={busy} onChange={setPerm} />
          <span className="start-tools">
            <ComposeTools attachments={att} disabled={busy} />
            <DictadoBoton target={box} value={text} onChange={setText} disabled={busy} />
            {ready && (
              <Button variant="ghost" data-kbd="Ctrl Enter" title="Guardarla para después" disabled={busy} onClick={() => void keep()}>
                Al backlog
              </Button>
            )}
            <Button variant={q ? "primary" : "secondary"} data-kbd="Enter" title="Empezar ya" sending={busy} onClick={() => void start()}>
              Empezar
            </Button>
          </span>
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
