/**
 * Una conversación nueva en un proyecto (el «+» de su fila en el menú): la misma hoja y la misma caja que cualquier
 * conversación, vacía y con el cursor puesto. Enter la crea y la empieza ahí mismo. Hasta entonces no existe en la base:
 * si te vas sin escribir, no queda una tarea vacía. Lo que escribiste se conserva mientras Pilas siga abierta, y lo que sigas
 * escribiendo mientras empieza te espera en su caja.
 */
import { useEffect, useRef, useState } from "react";
import { AttachChips, ComposeTools, useAttachments } from "../components/Attachments";
import { PermissionsControl, type PermMode } from "../components/permissions";
import { toastError } from "../components/ui";
import { navigate } from "../nav";
import { adoptStarted } from "../pi/runViews";
import { IconButton, refuse, useTall } from "../ui";
import { DictadoBoton } from "../ui/Dictado";
import { launchFrom } from "../ui/motion";
import { sayFirst } from "../work/sent";
import { useAtFiles } from "../ui/work/AtFiles";
import { GENERAL, permissionsGlobal, quickStart } from "../work/api";
import { seesImages } from "../work/attachments";
import { useModels } from "../work/catalog";
import { useWho } from "../work/models";
import { noteRun, useWork } from "../work/store";
import { drafts, useDraft } from "../work/drafts";
import "./Task.css";

export function NewTaskView({ projectId }: { projectId: string }) {
  const project = useWork((s) => s.projects.find((p) => p.id === projectId));
  const catalog = useModels();
  const slot = `nueva:${projectId}`;
  const [text, setText] = useDraft(slot);
  const who = useWho(project, projectId);
  const [perm, setPerm] = useState<PermMode | null>(null);
  const [globalPerm, setGlobalPerm] = useState<PermMode>("seguro");
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const att = useAttachments(slot);
  const at = useAtFiles({ box, value: text, onChange: setText, cwd: project?.folder });
  useTall(box, text);
  const name = !project || project.id === GENERAL ? "General" : project.name;

  useEffect(() => {
    void permissionsGlobal()
      .then(setGlobalPerm)
      .catch(() => undefined);
    box.current?.focus({ preventScroll: true });
  }, []);

  async function start() {
    if (busy) return;
    const message = text.trim();
    if (!message && !att.items.length) {
      refuse(box.current);
      box.current?.focus();
      return;
    }
    setBusy(true);
    setText("");
    try {
      const { files, sent } = await att.take();
      const r = await quickStart({ message, projectId, ...who.sent, permissionMode: perm ?? undefined, ...(files.length ? { attachments: files } : {}) });
      adoptStarted(r.run);
      noteRun(r.run, r.task);
      sayFirst(r.task.id, message);
      if (!box.current) return void sent(); // te fuiste a otra pantalla: no te saca de ahí
      launchFrom(box.current.closest(".compose"));
      drafts.set(r.task.id, drafts.get(slot) ?? "");
      setText("");
      sent(r.task.id);
      navigate({ kind: "task", id: r.task.id }, true);
    } catch (e) {
      const more = drafts.get(slot)?.trim();
      setText(more ? `${message}\n\n${more}` : message);
      toastError(e);
      setBusy(false);
    }
  }

  return (
    <div className="panes">
      <section className="pane is-on">
        <header className="cab-bar" data-tauri-drag-region="deep">
          <div className="cab">
            <div className="cab-name">
              <button type="button" className="cab-project" title={`Ver las conversaciones de ${name}`} onClick={() => navigate({ kind: "project", id: projectId })}>
                {name}
              </button>
              <span className="cab-sep" aria-hidden="true">
                /
              </span>
              <h1>Nueva tarea</h1>
            </div>
          </div>
        </header>
        <div className="task lienzo">
          <div className="task-body is-conv">
            <section className="chat conv">
              <p className="new-ask">¿Qué hacemos en {name}?</p>
              <div className="conv-dock">
                <div className="conv-dock-in">
                  <AttachChips attachments={att} blind={!seesImages(who.effective, catalog)} />
                  <div className={`compose${att.dragging ? " is-drop" : ""}`} {...att.dropProps}>
                    <textarea
                      ref={box}
                      rows={1}
                      aria-label={`Qué hacer en ${name}`}
                      placeholder={busy ? "Empezando…" : "Escribe qué hacer…"}
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                      onPaste={att.onPaste}
                      {...at.boxProps}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || at.onKey(e) || e.key !== "Enter" || e.shiftKey) return;
                        e.preventDefault();
                        void start();
                      }}
                    />
                    {at.menu}
                    <div className="btns">
                      <ComposeTools attachments={att} disabled={busy} className="cbtn cbtn--tool" />
                      <DictadoBoton target={box} value={text} onChange={setText} disabled={busy} />
                      <IconButton icon="send" className="cbtn cbtn--send" label="Empezar" kbd="Enter" disabled={busy} onClick={() => void start()} />
                    </div>
                  </div>
                  <div className="compose-foot">
                    {who.controls(busy)}
                    <PermissionsControl mode={perm ?? (project?.permissionMode as PermMode | null) ?? globalPerm} perm={null} disabled={busy} onChange={setPerm} />
                  </div>
                </div>
              </div>
            </section>
          </div>
        </div>
      </section>
    </div>
  );
}
