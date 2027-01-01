/**
 * Proyecto › Artifacts: todo lo que dejaron sus conversaciones y se puede ver, junto. Sale del diario de
 * cambios (changes.rs › project_artifacts): uno por archivo, con la última conversación que lo tocó. Los
 * prototipos e imágenes se ven; los documentos van en renglones. Un clic lo abre en el visor.
 */
import { useEffect, useState } from "react";
import { SafeFrame } from "../components/SafeFrame";
import { Viewer } from "../components/Viewer";
import { fmtAgo } from "../components/ui";
import { navigate } from "../nav";
import { cantRead, Empty, Icon, useRetry, ViewSection } from "../ui";
import { previewUrl } from "../ui/work/creations";
import { projectArtifacts, type Artifact } from "../work/api";
import { queueAsk } from "../work/vistaAsk";
import "./ProjectArtifacts.css";

/** Lo de este proyecto (`list: null` = cargando). `fresh`: cambia cuando conviene volver a preguntar. */
export function useProjectArtifacts(projectId: string, fresh: unknown): { list: Artifact[] | null; error: string | null; retry: () => void } {
  const [st, setSt] = useState<{ id: string; list: Artifact[] } | null>(null);
  const { error, setError, n, retry } = useRetry();
  useEffect(() => {
    let alive = true;
    projectArtifacts(projectId)
      .then((list) => alive && (setError(null), setSt({ id: projectId, list })))
      .catch((e) => alive && setError(cantRead("lo que hay para ver", e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, fresh, n]);
  return { list: st?.id === projectId ? st.list : null, error, retry };
}

const GROUPS: Array<[string, Artifact["kind"][]]> = [
  ["Prototipos", ["page"]],
  ["Imágenes y video", ["image", "video"]],
  ["Documentos", ["doc", "pdf", "office"]],
];
/** Las páginas que se ven corriendo en su miniatura; las demás, con su ícono (cada una es una página viva). */
const LIVE_THUMBS = 8;
const FIRST = 12;

/** Un prototipo corriendo en miniatura; si se traba, se quita y queda su ícono. */
function LiveThumb({ a }: { a: Artifact }) {
  const [off, setOff] = useState(false);
  if (off) return <Icon name="browser" />;
  return <SafeFrame hidden lazy title="" sandbox="allow-scripts" url={previewUrl(a.runId, a.rel, a.at)} onState={(s) => s === "stopped" && setOff(true)} />;
}

const nameOf = (a: Artifact) => a.rel.slice(a.rel.lastIndexOf("/") + 1);
const dirOf = (a: Artifact) => (a.rel.includes("/") ? a.rel.slice(0, a.rel.lastIndexOf("/")) : "");
const keyOf = (a: Artifact) => `${a.runId}|${a.rel}`;

function From({ a }: { a: Artifact }) {
  return (
    <button type="button" className="linkbtn pa-from" title={`Ir a la conversación «${a.title}»`} onClick={() => navigate({ kind: "task", id: a.taskId })}>
      {a.title}
    </button>
  );
}

const Meta = ({ a }: { a: Artifact }) => (
  <span className="pa-when">
    {a.versions > 1 && `v${a.versions} · `}
    {fmtAgo(a.at)}
  </span>
);

function Group({ title, items, onOpen }: { title: string; items: Artifact[]; onOpen: (a: Artifact) => void }) {
  const [all, setAll] = useState(false);
  if (!items.length) return null;
  const shown = all ? items : items.slice(0, FIRST);
  const rows = items[0].kind === "doc" || items[0].kind === "pdf" || items[0].kind === "office";
  return (
    <ViewSection title={title} count={items.length}>
      <div className={rows ? "pa-rows" : "pa-grid"}>
        {shown.map((a, i) =>
          rows ? (
            <div key={keyOf(a)} className="pa-row">
              <button type="button" className="pa-open" title={a.rel} onClick={() => onOpen(a)}>
                <Icon name="doc" small />
                <span className="pa-name">{nameOf(a)}</span>
                {dirOf(a) && <span className="pa-dir">{dirOf(a)}</span>}
              </button>
              <From a={a} />
              <Meta a={a} />
            </div>
          ) : (
            <div key={keyOf(a)} className="pa-card">
              <button type="button" className="pa-thumb" title={a.rel} aria-label={`Ver ${nameOf(a)}`} onClick={() => onOpen(a)}>
                {a.kind === "image" ? (
                  <img alt="" src={previewUrl(a.runId, a.rel, a.at)} loading="lazy" />
                ) : a.kind === "page" && i < LIVE_THUMBS ? (
                  <LiveThumb key={a.at} a={a} />
                ) : (
                  <Icon name={a.kind === "video" ? "play" : "browser"} />
                )}
              </button>
              <div className="pa-cap">
                <button type="button" className="pa-name" onClick={() => onOpen(a)}>
                  {nameOf(a)}
                </button>
                <Meta a={a} />
              </div>
              <From a={a} />
            </div>
          ),
        )}
      </div>
      {items.length > FIRST && (
        <button type="button" className="linkbtn pj-more" aria-expanded={all} onClick={() => setAll((v) => !v)}>
          {all ? "Ver menos" : `${items.length - FIRST} más`}
        </button>
      )}
    </ViewSection>
  );
}

export function ProjectArtifacts({ list, error, retry }: ReturnType<typeof useProjectArtifacts>) {
  const [open, setOpen] = useState<Artifact | null>(null);
  if (!list) return <Empty loading error={error} onRetry={retry} />;
  if (!list.length)
    return (
      <Empty icon="preview" title="Todavía no hay nada que ver">
        Aquí se juntan las páginas, imágenes y documentos que dejen sus conversaciones en la carpeta del proyecto.
      </Empty>
    );
  // Lo que pidas desde el visor va a tu mensaje en la conversación que lo hizo.
  const ask = (text: string) => {
    if (!open) return;
    queueAsk(open.taskId, text);
    navigate({ kind: "task", id: open.taskId });
  };
  return (
    <>
      {GROUPS.map(([title, kinds]) => (
        <Group key={title} title={title} items={list.filter((a) => kinds.includes(a.kind))} onOpen={setOpen} />
      ))}
      {open && <Viewer runId={open.runId} taskId={open.taskId} creations={[{ rel: open.rel, kind: open.kind, at: open.at, toolId: keyOf(open) }]} selected={null} onSelect={() => undefined} onAsk={ask} onClose={() => setOpen(null)} />}
    </>
  );
}
