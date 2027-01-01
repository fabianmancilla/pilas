/**
 * «Nuevo proyecto» (F5; variante B de la maqueta `pilas-diseno/Proyecto nuevo v1.html`, aprobada): las dos
 * maneras de empezar, lado a lado y explicadas. A la izquierda, abrir una carpeta que ya tienes
 * (sugeridas, explorar el equipo o soltarla del Explorador); a la derecha, empezar desde cero, con la
 * carpeta que Pilas le hará a la vista mientras escribes el nombre. Nada se crea hasta el botón, y
 * crear se puede deshacer. No es un diálogo: es una vista más, y Esc o la × regresan a donde estabas.
 */
import { MAC, TRAY } from "../ui/keys";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { closeNewProject, currentRoute, navigate } from "../nav";
import {
  archiveProject,
  createProject,
  discardProject,
  folderInfo,
  needsRestart,
  projectFolderFor,
  type FolderInfo,
  type NewFolder,
  type Project,
} from "../work/api";
import { drafts, useDraft } from "../work/drafts";
import { refreshProjects } from "../work/store";
import { onFolderDrop } from "../work/drop";
import { FolderChooser, FolderDropZone, FolderFacts, folderLeaf as leaf } from "../components/FolderChooser";
import { toastError } from "../components/ui";
import { Button, Icon, IconButton, notify, replay, refuse } from "../ui";
import "./NewProject.css";

/** Deshacer: se quita el proyecto (si aún no tiene nada) y, si Pilas le hizo la carpeta, también ella si sigue vacía. */
async function undoCreate(p: Project, made: boolean) {
  try {
    const removed = await discardProject(p.id, made);
    await refreshProjects();
    const r = currentRoute();
    if (r.kind === "project" && r.id === p.id) navigate({ kind: "home" });
    notify(
      !made
        ? "Se quitó el proyecto. Tu carpeta sigue igual."
        : removed
          ? "Se quitó el proyecto, y su carpeta, que seguía vacía."
          : "Se quitó el proyecto. Su carpeta ya tenía algo y se quedó.",
    );
  } catch (e) {
    toastError(e);
  }
}

export function NewProjectView({ focus, chosen: dropped, name: initialName }: { focus?: "open" | "new"; chosen?: string; name?: string }) {
  // Izquierda: la carpeta elegida (o soltada) y cómo se llamará el proyecto.
  const [chosen, setChosen] = useState<FolderInfo | null>(null);
  const at = chosen?.path ?? "";
  const [openName, setOpenName] = useDraft(`carpeta:${at}`, chosen?.name);
  const [openGoal, setOpenGoal] = useDraft(`carpeta-meta:${at}`);
  // Derecha: el proyecto desde cero y dónde se hace su carpeta (`null` = en ~/Pilas).
  const [name, setName] = useDraft("proyecto");
  const [goal, setGoal] = useDraft("proyecto-meta");
  const [parent, setParent] = useState<string | null>(null);
  const [pickParent, setPickParent] = useState(false);
  const [preview, setPreview] = useState<NewFolder | null>(null);
  const [restart, setRestart] = useState(false);
  const [busy, setBusy] = useState<"open" | "new" | null>(null);
  const openCard = useRef<HTMLElement>(null);
  const newCard = useRef<HTMLElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const openNameField = useRef<HTMLInputElement>(null);

  async function choose(path: string) {
    try {
      const info = await folderInfo(path);
      setChosen(info);
      requestAnimationFrame(() => openNameField.current?.select());
    } catch (e) {
      if (needsRestart(e)) setRestart(true);
      else toastError(e);
    }
  }

  // Con nombre desde ⌘K: ese, aunque hubiera otro a medias.
  useLayoutEffect(() => {
    if (initialName) setName(initialName);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialName]);

  // Una carpeta soltada sobre la ventana: si la vista no estaba abierta llega por la ruta (App); si ya lo
  // estaba, directo aquí. Solo archivos: que App diga que hace falta una carpeta.
  useEffect(() => {
    if (dropped) void choose(dropped);
  }, [dropped]);
  useEffect(
    () =>
      onFolderDrop(({ folders }) => {
        if (!folders.length) return false;
        void choose(folders[0]);
        if (folders.length > 1) notify(`Elegí «${leaf(folders[0])}»: suelta una carpeta a la vez.`);
        openCard.current?.scrollIntoView({ block: "nearest" });
      }),
    [],
  );

  // «Abrir carpeta…» o «Proyecto nuevo» en el menú: esa tarjeta se resalta (y el nombre recibe el foco).
  useLayoutEffect(() => {
    const card = focus === "new" ? newCard.current : openCard.current;
    if (!card || dropped) return;
    replay(card, "is-flash");
    if (focus === "new") nameField.current?.focus({ preventScroll: true });
    card.scrollIntoView({ block: "nearest" });
  }, [focus, dropped]);

  // La carpeta que se hará, mientras escribes (la decide Rust: nombre válido y « 2» si ya hay una).
  useEffect(() => {
    let off = false;
    const t = window.setTimeout(() => {
      projectFolderFor(name, parent)
        .then((f) => !off && setPreview(f))
        .catch((e) => {
          if (off) return;
          if (needsRestart(e)) setRestart(true);
          else setPreview(null);
        });
    }, 120);
    return () => {
      off = true;
      window.clearTimeout(t);
    };
  }, [name, parent]);

  async function createNew() {
    const n = name.trim();
    if (!n) {
      if (nameField.current) refuse(nameField.current);
      nameField.current?.focus();
      return;
    }
    setBusy("new");
    try {
      const p = await createProject(n, goal.trim() || undefined, undefined, parent);
      ["proyecto", "proyecto-meta"].forEach((k) => drafts.delete(k));
      await refreshProjects();
      navigate({ kind: "project", id: p.id });
      notify(`Proyecto «${p.name}» creado, con su carpeta.`, { undo: () => void undoCreate(p, true) });
    } catch (e) {
      toastError(e);
      setBusy(null);
    }
  }

  async function openChosen() {
    if (!chosen) return;
    setBusy("open");
    try {
      const p = await createProject(openName.trim() || chosen.name, openGoal.trim() || undefined, chosen.path);
      [`carpeta:${at}`, `carpeta-meta:${at}`].forEach((k) => drafts.delete(k));
      await refreshProjects();
      navigate({ kind: "project", id: p.id });
      notify(`«${p.name}» ya es un proyecto.`, { undo: () => void undoCreate(p, false) });
    } catch (e) {
      toastError(e);
      setBusy(null);
    }
  }

  async function restore(id: string, projectName: string) {
    try {
      await archiveProject(id, false);
      await refreshProjects();
      navigate({ kind: "project", id });
      notify(`Reabriste «${projectName}».`);
    } catch (e) {
      toastError(e);
    }
  }

  const enter = (run: () => void) => (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      run();
    }
  };
  const owner = chosen?.project ?? null;

  return (
    <section className="np" aria-labelledby="np-title">
      <div className="col-head np-head">
        <div className="np-head-in">
          <h1 id="np-title">Nuevo proyecto</h1>
          <IconButton icon="x" label="Cerrar" kbd="Esc" onClick={closeNewProject} />
        </div>
      </div>
      <div className="scroll np-scroll">
        <div className="np-inner">
          <p className="np-lead">
            Cada proyecto trabaja en una carpeta: ahí Pilas lee, crea y cambia archivos. Puede ser una que ya tienes o una nueva que Pilas le hace.
          </p>
          {restart && <p className="np-restart">Reinicia Pilas para terminar de actualizarla: en {TRAY}, Salir, y ábrela otra vez.</p>}
          <div className="np-cards">
            <section ref={openCard} className="surface np-card" aria-labelledby="np-open-title">
              <h2 id="np-open-title">
                <Icon name="folderOpen" />
                Abrir una carpeta que ya tienes
              </h2>
              <p className="np-sub">Un repositorio, tus documentos o cualquier carpeta. Pilas trabaja ahí mismo y no mueve nada.</p>
              {chosen ? (
                <>
                  <div className="np-chosen">
                    <Icon name="folder" />
                    <div className="np-chosen-text">
                      <b>{chosen.name}</b>
                      <span className="path">{chosen.path}</span>
                    </div>
                    <div className="facts">
                      {/* De qué proyecto es lo dice la nota de abajo: aquí solo si es un repositorio. */}
                      <FolderFacts f={{ git: chosen.git, project: null }} />
                    </div>
                  </div>
                  {owner ? (
                    <>
                      <p className="np-note">
                        {owner.archived
                          ? `Esa carpeta es del proyecto «${owner.name}», que está cerrado: reábrelo para seguir ahí.`
                          : `Esa carpeta ya es el proyecto «${owner.name}»: ábrelo ahí.`}
                      </p>
                      <div className="np-acts">
                        <Button variant="ghost" onClick={() => setChosen(null)}>
                          Elegir otra
                        </Button>
                        {owner.archived ? (
                          <Button variant="primary" onClick={() => void restore(owner.id, owner.name)}>
                            Reabrir «{owner.name}»
                          </Button>
                        ) : (
                          <Button variant="primary" onClick={() => navigate({ kind: "project", id: owner.id })}>
                            Abrir «{owner.name}»
                          </Button>
                        )}
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="form-field">
                        <label htmlFor="np-oname">Nombre del proyecto</label>
                        <input
                          ref={openNameField}
                          id="np-oname"
                          className="well"
                          autoComplete="off"
                          value={openName}
                          disabled={busy === "open"}
                          onChange={(e) => setOpenName(e.target.value)}
                          onKeyDown={enter(() => void openChosen())}
                        />
                      </div>
                      <div className="form-field">
                        <label htmlFor="np-ogoal">
                          Objetivo <span className="optional">(opcional)</span>
                        </label>
                        <input
                          id="np-ogoal"
                          className="well"
                          autoComplete="off"
                          placeholder="¿Qué quieres lograr aquí?"
                          value={openGoal}
                          disabled={busy === "open"}
                          onChange={(e) => setOpenGoal(e.target.value)}
                          onKeyDown={enter(() => void openChosen())}
                        />
                      </div>
                      <div className="np-acts">
                        <Button variant="ghost" onClick={() => setChosen(null)}>
                          Elegir otra
                        </Button>
                        <Button variant="primary" sending={busy === "open"} onClick={() => void openChosen()}>
                          Abrir como proyecto
                        </Button>
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  <FolderDropZone>
                    <b>Arrastra aquí una carpeta</b> desde {MAC ? "el Finder" : "el Explorador"}
                  </FolderDropZone>
                  <FolderChooser onPick={(path) => void choose(path)} />
                </>
              )}
            </section>

            <section ref={newCard} className="surface np-card" aria-labelledby="np-new-title">
              <h2 id="np-new-title">
                <Icon name="folderPlus" />
                Empezar desde cero
              </h2>
              <p className="np-sub">Para algo nuevo: un viaje, una mudanza, una idea. Pilas le hace su carpeta.</p>
              <div className="form-field">
                <label htmlFor="np-name">Nombre</label>
                <input
                  ref={nameField}
                  id="np-name"
                  className="well"
                  autoComplete="off"
                  placeholder="Por ejemplo: Viaje a Chiapas"
                  value={name}
                  disabled={busy === "new"}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={enter(() => void createNew())}
                />
              </div>
              <p className={`np-newline${preview || restart ? "" : " is-pending"}`} aria-live="polite">
                Carpeta nueva:{" "}
                {preview ? (
                  <span className="path">
                    {preview.path ? (
                      <>
                        {preview.path.slice(0, preview.path.length - leaf(preview.path).length)}
                        <b>{leaf(preview.path)}</b>
                      </>
                    ) : (
                      <>
                        {preview.parent.replace(/[\\/]$/, "")}
                        {preview.parent.includes("\\") ? "\\" : "/"}
                        <i>nombre</i>
                      </>
                    )}
                  </span>
                ) : (
                  <span className="path">en tu carpeta Pilas</span>
                )}
                {preview?.taken && <span className="dup"> (ya hay una «{preview.taken}»)</span>}
                {" · "}
                <button type="button" className="linkbtn" aria-expanded={pickParent} onClick={() => setPickParent((v) => !v)}>
                  otra ubicación
                </button>
              </p>
              {pickParent && (
                <div
                  onKeyDown={(e) => {
                    if (e.key !== "Escape") return;
                    e.preventDefault();
                    setPickParent(false);
                  }}
                >
                <FolderChooser
                  exploreOnly
                  from={parent ?? "~"}
                  useLabel={(n) => `Hacerla en «${n}»`}
                  onPick={(path) => {
                    setParent(path);
                    setPickParent(false);
                    nameField.current?.focus();
                  }}
                  onCancel={() => setPickParent(false)}
                />
                </div>
              )}
              <div className="form-field">
                <label htmlFor="np-goal">
                  Objetivo <span className="optional">(opcional)</span>
                </label>
                <input
                  id="np-goal"
                  className="well"
                  autoComplete="off"
                  placeholder="¿Qué quieres lograr?"
                  value={goal}
                  disabled={busy === "new"}
                  onChange={(e) => setGoal(e.target.value)}
                  onKeyDown={enter(() => void createNew())}
                />
              </div>
              <div className="np-acts">
                <Button variant="primary" sending={busy === "new"} onClick={() => void createNew()}>
                  Crear proyecto
                </Button>
              </div>
            </section>
          </div>
        </div>
      </div>
    </section>
  );
}
