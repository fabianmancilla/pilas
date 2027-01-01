/**
 * Adjuntar en la caja donde le escribes al agente: pegar capturas (Cmd/Ctrl+V), soltar archivos o
 * elegirlos con el clip. Los chips muestran lo que va antes de mandar (× para quitar) y, ya mandado, el
 * mensaje los muestra con miniatura o nombre (clic para abrir). Lógica: src/work/attachments.ts.
 *
 * `ComposeTools` es la barra de acciones de cada caja (hoy, el clip): lo que se agregue a las cajas (p. ej.
 * dictar) va ahí, una sola vez para todas.
 */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import { attachmentOpen, attachmentPreview } from "../work/api";
import { addDrafts, draggingFiles, pastedFiles, sizeLabel, toPayload, type Draft, type SentFile } from "../work/attachments";
import { onFolderDrop } from "../work/drop";
import { Icon, IconButton } from "../ui";
import { useVisor } from "../ui/work/Visor";
import { visibleKind } from "../ui/work/mentions";
import { toast, toastError } from "./ui";

/** Una captura pegada muy grande se reduce (lado mayor 2000 px): los modelos la reducen igual y así cabe
 *  dentro del mensaje. Solo capturas del portapapeles; un archivo que eliges va tal cual. */
async function shrinkPasted(file: File): Promise<File> {
  if (!/^image\/(png|jpeg|webp|tiff|bmp)$/.test(file.type)) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    // PNG/JPEG chicos que no hay que tocar: tal cual.
    if (scale === 1 && /png|jpeg/.test(file.type) && file.size < 3_500_000) return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d")?.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    let blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
    if (blob && blob.size > 3_500_000) blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.9));
    if (!blob) return file;
    return new File([blob], blob.type === "image/jpeg" ? "image.jpg" : "image.png", { type: blob.type });
  } catch {
    return file;
  }
}

/** Lo que se soltó, sin carpetas (WebKit y Chromium las dan como `File` vacío). */
function droppedFiles(dt: DataTransfer): { files: File[]; folders: number } {
  const items = [...(dt.items ?? [])].filter((i) => i.kind === "file");
  if (!items.length) return { files: [...dt.files], folders: 0 };
  const files: File[] = [];
  let folders = 0;
  for (const it of items) {
    if (it.webkitGetAsEntry?.()?.isDirectory) {
      folders++;
      continue;
    }
    const f = it.getAsFile();
    if (f) files.push(f);
  }
  return { files, folders };
}

/** Lo que adjuntaste en cada caja y todavía no mandas: sobrevive al cambiar de pantalla, como su texto (work/drafts.ts). Vive
 *  solo aquí: lo que ya salió se quita aunque su caja no esté en pantalla. */
const kept = new Map<string, Draft[]>();
const NONE: Draft[] = [];
const boxes = new Set<() => void>();
const watch = (f: () => void) => (boxes.add(f), () => void boxes.delete(f));
function change(box: string, to: (now: Draft[]) => Draft[]) {
  const next = to(kept.get(box) ?? NONE);
  if (next.length) kept.set(box, next);
  else kept.delete(box);
  boxes.forEach((f) => f());
}
const free = (d: Draft) => d.url && URL.revokeObjectURL(d.url);

/** Estado de los adjuntos de una caja. `slot`: de cuál, para conservarlos si te vas. */
export function useAttachments(slot?: string) {
  const own = useId(), key = slot ?? own;
  const items = useSyncExternalStore(watch, () => kept.get(key) ?? NONE);
  const [dragging, setDragging] = useState(false);
  /** Último `dragover` sobre la caja: en macOS Rust también avisa lo que se suelta (folderDropped), y
   *  aquí se toma para que no diga «suelta una carpeta para abrirla como proyecto». */
  const overAt = useRef(0);

  const add = useCallback(
    (files: File[]) => {
      if (!files.length) return;
      change(key, (now) => {
        const { list, error } = addDrafts(now, files, (f) => URL.createObjectURL(f));
        if (error) toast(error, "error");
        return list;
      });
    },
    [key],
  );
  const drop = useCallback((gone: (d: Draft) => boolean) => change(key, (now) => (now.filter(gone).forEach(free), now.filter((d) => !gone(d)))), [key]);
  const remove = useCallback((id: string) => drop((d) => d.id === id), [drop]);
  useEffect(() => () => void (slot || drop(() => true)), [slot, drop]);
  useEffect(
    () =>
      onFolderDrop(() => {
        if (Date.now() - overAt.current > 1500) return false;
        overAt.current = 0;
        return true;
      }),
    [],
  );

  const onPaste = useCallback(
    (e: ClipboardEvent<HTMLElement>) => {
      const files = pastedFiles(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      void Promise.all(files.map((f) => (/^image\.\w+$/i.test(f.name) || !f.name ? shrinkPasted(f) : f))).then(add);
    },
    [add],
  );

  const dropProps = {
    onDragEnter: (e: DragEvent<HTMLElement>) => {
      if (draggingFiles(e.dataTransfer)) setDragging(true);
    },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!draggingFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      overAt.current = Date.now();
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setDragging(false);
      overAt.current = 0;
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      if (!draggingFiles(e.dataTransfer)) return; // tarjetas de Pilas: no son adjuntos
      e.preventDefault();
      e.stopPropagation(); // en Windows, que no lo tome «soltar una carpeta» (work/drop.ts)
      overAt.current = Date.now();
      setDragging(false);
      const { files, folders } = droppedFiles(e.dataTransfer);
      if (folders) toast(folders === 1 ? "Las carpetas no se adjuntan: suelta archivos." : `${folders} carpetas no se adjuntan: suelta archivos.`, "error");
      add(files);
    },
  };

  return {
    items,
    add,
    remove,
    dragging,
    onPaste,
    dropProps,
    /** Para mandarlos: lo que llevan (base64; vacío si no hay) y cómo quitarlos cuando ya salieron. Solo esos: mientras salen
     *  puedes pegar otro. Con `next`, lo que quedó pasa a la caja de la conversación que acaba de nacer. */
    take: async () => {
      const out = kept.get(key) ?? NONE;
      const files = await toPayload(out);
      const sent = (next?: string) => {
        drop((d) => out.includes(d));
        const rest = next && kept.get(key);
        if (!rest) return;
        change(key, () => NONE);
        change(next, (now) => [...now, ...rest]);
      };
      return { files, sent };
    },
  };
}

export type Attachments = ReturnType<typeof useAttachments>;

/** El clip: elige archivos (cualquier tipo). */
export function AttachButton({ onFiles, disabled, className }: { onFiles: (files: File[]) => void; disabled?: boolean; className?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <IconButton icon="clip" className={className} label="Adjuntar imágenes o archivos (también puedes pegar una captura o soltarlos aquí)" onClick={() => input.current?.click()} disabled={disabled} />
      <input
        ref={input}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          onFiles([...(e.target.files ?? [])]);
          e.target.value = "";
        }}
      />
    </>
  );
}

/** Barra de acciones de la caja (antes de enviar). Hoy: adjuntar. */
export function ComposeTools({ attachments, disabled, className, children }: { attachments: Attachments; disabled?: boolean; className?: string; children?: ReactNode }) {
  return (
    <div className="compose-tools">
      <AttachButton onFiles={attachments.add} disabled={disabled} className={className} />
      {children}
    </div>
  );
}

/** Los adjuntos de la caja, antes de mandar: miniatura o ícono, nombre, tamaño y × para quitar. */
export function AttachChips({ attachments, blind }: { attachments: Attachments; blind?: boolean }) {
  const { items, remove } = attachments;
  if (!items.length) return null;
  const images = items.some((d) => d.image);
  return (
    <div className="att-chips" aria-label="Adjuntos">
      {items.map((d) => (
        <span key={d.id} className={`att-chip${d.image ? " is-image" : ""}`} title={`${d.name} · ${sizeLabel(d.size)}`}>
          {d.url ? <img src={d.url} alt={d.name} /> : <Icon name="file" small />}
          <span className="att-name">{d.name}</span>
          <span className="att-size">{sizeLabel(d.size)}</span>
          <button type="button" className="att-x" aria-label={`Quitar ${d.name}`} title="Quitar" onClick={() => remove(d.id)}>
            <Icon name="x" small />
          </button>
        </span>
      ))}
      {images && blind && <span className="att-warn">Este modelo no ve imágenes: van como archivo para que las lea.</span>}
    </div>
  );
}

/** Miniatura de un adjunto ya mandado (la pide a Rust al aparecer). */
function SentThumb({ f }: { f: SentFile }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    attachmentPreview(f.path)
      .then((s) => live && setSrc(s))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [f.path]);
  return src ? <img src={src} alt={f.name} /> : <Icon name="file" small />;
}

/** Lo que adjuntaste en un mensaje ya mandado: clic para verlo en el visor (en una tarea, si es de un
 *  tipo que se ve) o abrirlo con su programa. */
export function SentAttachments({ files }: { files: SentFile[] }) {
  const visor = useVisor();
  if (!files.length) return null;
  const open = (f: SentFile) => (visor && visibleKind(f.path) ? visor.openMention(f.path) : void attachmentOpen(f.path).catch(toastError));
  return (
    <div className="att-sent">
      {files.map((f) => (
        <button key={f.path} type="button" className={`att-chip${f.image ? " is-image" : ""}`} title={visor && visibleKind(f.path) ? `Abrir en el visor · ${f.path}` : `Abrir ${f.path}`} onClick={() => open(f)}>
          {f.image ? <SentThumb f={f} /> : <Icon name="file" small />}
          <span className="att-name">{f.name}</span>
        </button>
      ))}
    </div>
  );
}
