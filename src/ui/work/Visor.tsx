/**
 * Visor en la conversación (docs/UX-VISTA-PREVIA.md §12): los archivos que el agente entrega o menciona
 * (imágenes, páginas, Markdown, PDF, Office) se ven como miniatura o tarjeta, y un clic los abre en el
 * panel de vista previa, aunque estén fuera de la carpeta de la tarea. Rust decide qué se puede ver
 * (visor.rs: solo lo que apareció en ESTA conversación); aquí solo se pinta.
 *
 * La Tarea pone el contexto (`VisorProvider`): sin él (otras conversaciones), nada cambia.
 */
import { createContext, memo, useContext, useEffect, useState } from "react";
import { visorFile, type VisorFile } from "../../work/api";
import { previewUrl } from "./creations";
import { visibleKind, type VisibleKind } from "./mentions";
import { Icon, type IconName } from "../icons";

export type Visor = {
  runId: string;
  /** Abre en el panel un archivo ya aprobado. */
  open: (f: VisorFile) => void;
  /** Pide el permiso y lo abre (o avisa por qué no). */
  openMention: (mention: string) => void;
};

export const VisorContext = createContext<Visor | null>(null);
export const useVisor = () => useContext(VisorContext);

export const KIND_LABEL: Record<VisibleKind, string> = { page: "Página", image: "Imagen", doc: "Documento", office: "Office", pdf: "PDF", video: "Video" };
const KIND_ICON: Record<VisibleKind, IconName> = { page: "browser", image: "file", doc: "doc", office: "doc", pdf: "doc", video: "play" };

/** Lo ya preguntado a Rust, por ejecución y mención. Un «no» se vuelve a preguntar después (la sesión
 *  se escribe al terminar cada mensaje: lo recién dicho puede no estar todavía). */
const asked = new Map<string, Promise<VisorFile | null>>();
function ask(runId: string, mention: string): Promise<VisorFile | null> {
  const key = `${runId}|${mention}`;
  let p = asked.get(key);
  if (!p) {
    p = visorFile(runId, mention).catch(() => {
      setTimeout(() => asked.delete(key), 3000);
      return null;
    });
    asked.set(key, p);
  }
  return p;
}

function useVisorFile(runId: string, mention: string, ready: boolean): VisorFile | null {
  const [st, setSt] = useState<{ key: string; f: VisorFile | null }>({ key: "", f: null });
  const key = `${runId}|${mention}`;
  useEffect(() => {
    if (!ready) return;
    let live = true;
    let tries = 0;
    const go = () =>
      void ask(runId, mention).then((f) => {
        if (!live) return;
        setSt({ key, f });
        // Recién dicho: la sesión puede tardar un instante en tenerlo.
        if (!f && ++tries < 3) setTimeout(go, 3200);
      });
    go();
    return () => {
      live = false;
    };
  }, [key, ready]);
  return st.key === key ? st.f : null;
}

const kb = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** Una tarjeta: la miniatura si es imagen; si no, su tipo. Solo aparece si Rust la aprobó. */
const FileCard = memo(function FileCard({ mention, ready }: { mention: string; ready: boolean }) {
  const v = useVisor();
  const f = useVisorFile(v?.runId ?? "", mention, ready && !!v);
  if (!v || !f) return null;
  const kind = f.kind as VisibleKind;
  return (
    <button type="button" className={`surface vf-card${kind === "image" ? " is-image" : ""}`} title={`Abrir en el visor · ${f.path}`} onClick={() => v.open(f)}>
      <span className="vf-thumb" aria-hidden="true">
        {kind === "image" ? <img alt="" src={previewUrl(v.runId, f.rel)} loading="lazy" /> : <Icon name={KIND_ICON[kind]} />}
      </span>
      <span className="vf-meta">
        <b className="vf-name">{f.name}</b>
        <span className="vf-kind">
          {KIND_LABEL[kind]} · {kb(f.bytes)}
        </span>
      </span>
    </button>
  );
});

/** Las tarjetas de los archivos de un mensaje o de unos comandos. `ready`: ya terminó (no a medias). */
export function FileCards({ mentions, ready }: { mentions: string[]; ready: boolean }) {
  const v = useVisor();
  if (!v || !mentions.length) return null;
  return (
    // `span`: también va dentro de un párrafo (una imagen de Markdown).
    <span className="vf-cards" aria-label="Archivos">
      {mentions.map((m) => (
        <FileCard key={m} mention={m} ready={ready} />
      ))}
    </span>
  );
}

/** Para enlaces y código en línea del Markdown: ¿se abre en el visor? */
export function isViewablePath(text: string): boolean {
  const t = text.trim();
  return !!t && !/\n/.test(t) && t.length < 400 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(t) && !!visibleKind(t) && /^(~[\\/]|[A-Za-z]:[\\/]|[\\/]|\.{0,2}[\\/]?[^\s\\/])/.test(t);
}
