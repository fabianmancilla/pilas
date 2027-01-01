/**
 * Proyecto › «Trabaja en» (F5; maqueta `pilas-diseno/Proyecto nuevo v1.html`): la carpeta del proyecto,
 * qué es (un repositorio, la hizo Pilas o es tuya), abrirla en el Explorador y cambiarla sin salir de la
 * vista. Las tareas que ya corren terminan en la carpeta donde empezaron; las nuevas trabajan en la
 * elegida. Cambiarla se puede deshacer.
 */
import { useEffect, useRef, useState } from "react";
import { folderInfo, GENERAL, openProjectFolder, updateProject, type FolderInfo, type Project } from "../work/api";
import { refreshProjects, useWork } from "../work/store";
import { ACTIVE_STATES } from "../pi/runViews";
import { onFolderDrop } from "../work/drop";
import { MAC, TRAY } from "../ui/keys";
import { FolderChooser, folderLeaf, sameFolder } from "../components/FolderChooser";
import { toastError } from "../components/ui";
import { Button, getPanels, Icon, notify, replay } from "../ui";
import "./ProjectFolder.css";

export function ProjectFolder({ project }: { project: Project }) {
  const general = project.id === GENERAL;
  const [info, setInfo] = useState<FolderInfo | null>(null);
  const [missing, setMissing] = useState(false);
  const [changing, setChanging] = useState(false);
  const box = useRef<HTMLElement>(null);
  const working = useWork((s) => Object.values(s.runs).filter((e) => e.task.projectId === project.id && ACTIVE_STATES.has(e.run.state)).length);

  useEffect(() => {
    let off = false;
    setMissing(false);
    folderInfo(project.folder)
      .then((i) => !off && setInfo(i))
      .catch((e) => {
        if (off) return;
        setInfo(null);
        setMissing(/no es una carpeta/.test(String(e)));
      });
    return () => {
      off = true;
    };
  }, [project.folder]);

  async function change(path: string) {
    const before = project.folder;
    if (sameFolder(path, before)) {
      setChanging(false);
      notify("Ya trabaja en esa carpeta.");
      return;
    }
    try {
      const p = await updateProject(project.id, { folder: path });
      // Una Pilas de antes (sin reiniciar) no conoce el cambio de carpeta y lo ignora.
      if (!sameFolder(p.folder, path)) {
        notify(`Para cambiar la carpeta, reinicia Pilas: en ${TRAY}, Salir, y ábrela otra vez.`, { tone: "error" });
        return;
      }
      await refreshProjects();
      setChanging(false);
      if (box.current) replay(box.current, "is-flash");
      const still = working ? ` Lo que ya trabaja termina en «${folderLeaf(before)}».` : "";
      notify(`Ahora trabaja en «${folderLeaf(p.folder)}».${still}`, { undo: () => void restore(before) });
    } catch (e) {
      toastError(e);
    }
  }

  async function restore(folder: string) {
    try {
      await updateProject(project.id, { folder });
      await refreshProjects();
      if (box.current) replay(box.current, "is-flash");
      notify(`Volvió a «${folderLeaf(folder)}».`);
    } catch (e) {
      toastError(e);
    }
  }

  // Mientras eliges, soltar una carpeta del Explorador también sirve, y Esc (fuera de un campo) cierra
  // la elección. Va antes que el Esc de la ventana, que primero recoge un panel que salió encima.
  useEffect(() => {
    if (!changing) return;
    const offDrop = onFolderDrop(({ folders }) => {
      if (!folders.length) return false;
      void change(folders[0]);
    });
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || (e.target as Element | null)?.closest?.("input, textarea, select, .palette-overlay")) return;
      const panels = getPanels();
      if (panels.overlay && panels.open) return;
      e.preventDefault();
      setChanging(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      offDrop();
      window.removeEventListener("keydown", onKey, true);
    };
  }, [changing, project.id, project.folder, working]);

  const meta = general
    ? "Tareas sueltas y conversaciones rápidas"
    : missing
      ? "Ya no la encuentro: si la moviste o le cambiaste el nombre, elige dónde está ahora."
      : info
        ? [info.repo && `Repositorio git${info.branch ? ` · rama ${info.branch}` : ""}`, info.made && "Pilas la hizo para este proyecto"].filter(Boolean).join(" · ") ||
          "Una carpeta tuya: Pilas trabaja ahí sin moverla"
        : "";
  const here = folderLeaf(project.folder);

  return (
    <section ref={box} className="surface pf" aria-label="Carpeta del proyecto">
      <div className="pf-main">
        <Icon name="folderOpen" />
        <div className="pf-text">
          <span className="pf-k">Trabaja en</span>
          <span className="pf-path">{project.folder}</span>
          {meta && <span className={`pf-m${missing ? " is-warn" : ""}`}>{meta}</span>}
        </div>
        <div className="pf-acts">
          <Button variant="ghost" size="sm" icon="open" onClick={() => void openProjectFolder(project.id).catch(toastError)}>
            {MAC ? "Mostrar en Finder" : "Abrir en el Explorador"}
          </Button>
          {!general && (
            <Button size="sm" className={changing ? "is-pressed" : undefined} aria-expanded={changing} onClick={() => setChanging((v) => !v)}>
              Cambiar carpeta…
            </Button>
          )}
        </div>
      </div>
      {changing && (
        <div className="pf-change">
          <FolderChooser here={project.id} onPick={(path) => void change(path)} />
          <p className="pf-note">
            Las tareas nuevas trabajarán en la carpeta que elijas
            {working ? `; ${working === 1 ? "la que trabaja ahora termina" : `las ${working} que trabajan ahora terminan`} en «${here}»` : ""}. Lo que ya
            está en «{here}» se queda ahí. También puedes soltar aquí una carpeta {MAC ? "del Finder" : "del Explorador"}.
          </p>
        </div>
      )}
    </section>
  );
}
