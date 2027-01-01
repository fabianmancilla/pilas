/**
 * Adjuntos de la caja donde le escribes al agente: lo que pegas (capturas), sueltas o eliges con el botón.
 * Lógica sin React (probada con `node scripts/ui/adjuntos-test.ts`); los componentes están en
 * src/components/Attachments.tsx y el guardado en src-tauri/src/attachments.rs.
 */
import type { ModelCatalog } from "./api";

/** Primera línea del bloque que Rust pone al final del mensaje (src-tauri/src/attachments.rs › HEAD). */
export const HEAD = "[Adjuntos: Pilas los guardó en estas rutas; ábrelos desde ahí]";
/** Notas que Rust agrega según el modelo vea imágenes o no (NOTE_SEEN / NOTE_BLIND). */
const NOTES = ["(Las imágenes también van en este mensaje.)", "(Este modelo no ve imágenes: van solo como archivo.)"];

/** Los mismos topes que Rust (MAX_FILE, MAX_COUNT): se avisa antes de mandar. */
export const MAX_FILE = 25 * 1024 * 1024;
export const MAX_COUNT = 10;

const IMAGE_RE = /\.(png|jpe?g|gif|webp)$/i;

/** Un archivo que ya se mandó (sale del bloque del mensaje). */
export type SentFile = { path: string; name: string; image: boolean };

export const fileName = (path: string) => path.split(/[\\/]/).pop() || path;

/** Separa el texto que escribiste del bloque de adjuntos (puede venir en medio: las notas de una tarea
 *  van dentro de su primer mensaje). */
export function splitAttachments(text: string): { text: string; files: SentFile[] } {
  if (!text.includes(HEAD)) return { text, files: [] };
  const lines = text.split(/\r?\n/);
  const keep: string[] = [];
  const files: SentFile[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== HEAD) {
      keep.push(lines[i]);
      continue;
    }
    let j = i + 1;
    for (; j < lines.length && lines[j].startsWith("- "); j++) {
      const path = lines[j].slice(2).trim();
      files.push({ path, name: fileName(path), image: IMAGE_RE.test(path) });
    }
    if (j < lines.length && NOTES.includes(lines[j].trim())) j++;
    i = j - 1;
  }
  return { text: keep.join("\n").replace(/\n{3,}/g, "\n\n").trim(), files };
}

/** Texto corto de un mensaje con adjuntos (mensajes en cola, resúmenes): «hola (+2 adjuntos)». */
export function shortWithAttachments(text: string): string {
  const s = splitAttachments(text);
  return s.files.length ? withCount(s.text, s.files) : text;
}
export function withCount(text: string, files: SentFile[]): string {
  if (!files.length) return text;
  const n = files.length === 1 ? `1 adjunto: ${files[0].name}` : `${files.length} adjuntos`;
  return text ? `${text} (+${n})` : `(${n})`;
}

/** Archivos del portapapeles. Si trae texto (copiar de Word o de una celda de Excel también trae una
 *  imagen), se pega el texto como siempre y no se adjunta nada. */
export function pastedFiles(dt: Pick<DataTransfer, "getData" | "files" | "items"> | null): File[] {
  if (!dt) return [];
  if ((dt.getData("text/plain") ?? "").trim()) return [];
  const files = [...(dt.files ?? [])];
  if (files.length) return files;
  const out: File[] = [];
  for (const it of [...(dt.items ?? [])]) {
    if (it.kind !== "file") continue;
    const f = it.getAsFile();
    if (f) out.push(f);
  }
  return out;
}

/** ¿Lo que se arrastra son archivos (del Explorador o Finder)? Las tarjetas de Pilas no. */
export const draggingFiles = (dt: Pick<DataTransfer, "types"> | null) => !!dt && [...(dt.types ?? [])].includes("Files");

const two = (n: number) => String(n).padStart(2, "0");

/** Una captura pegada llega como «image.png»: le ponemos fecha para que no se confundan. */
export function draftName(file: Pick<File, "name" | "type">, now = new Date()): string {
  const ext = (file.type.split("/")[1] ?? "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "") || "png";
  if (file.name && !/^image\.\w+$/i.test(file.name)) return file.name;
  return `captura-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}.${ext}`;
}

/** Un adjunto antes de mandarlo. `url`: miniatura (solo imágenes). */
export type Draft = { id: string; file: File; name: string; size: number; image: boolean; url?: string };

let seq = 0;
/** Agrega archivos a los que ya hay, con los topes de Rust; `error` dice qué no entró. */
export function addDrafts(prev: Draft[], files: File[], makeUrl?: (f: File) => string | undefined): { list: Draft[]; error?: string } {
  const list = prev.slice();
  const big: string[] = [];
  let over = 0;
  for (const file of files) {
    const name = draftName(file);
    if (file.size > MAX_FILE) {
      big.push(name);
      continue;
    }
    if (list.length >= MAX_COUNT) {
      over++;
      continue;
    }
    const image = /^image\/(png|jpeg|gif|webp)$/.test(file.type) || IMAGE_RE.test(name);
    list.push({ id: `adj-${++seq}`, file, name, size: file.size, image, url: image ? makeUrl?.(file) : undefined });
  }
  const errors = [
    big.length ? `${big.join(", ")}: pesa${big.length > 1 ? "n" : ""} más de ${MAX_FILE / (1024 * 1024)} MB` : "",
    over ? `hasta ${MAX_COUNT} adjuntos por mensaje (${over} no entr${over > 1 ? "aron" : "ó"})` : "",
  ].filter(Boolean);
  return { list, error: errors.length ? errors.join(" · ") : undefined };
}

/** Lo que recibe Rust (attachments.rs › Attachment): nombre y contenido en base64. */
export type AttachmentPayload = { name: string; data: string };

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export async function toPayload(drafts: Draft[]): Promise<AttachmentPayload[]> {
  return Promise.all(drafts.map(async (d) => ({ name: d.name, data: bytesToBase64(new Uint8Array(await d.file.arrayBuffer())) })));
}

export function sizeLabel(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** ¿El modelo de la tarea ve imágenes? Claude Code y Codex sí; un modelo de Pi según su catálogo
 *  (`images`). Si no se sabe (agente, catálogo cargando), se supone que sí: Rust lo vuelve a preguntar. */
export function seesImages(model: string | null | undefined, catalog: Pick<ModelCatalog, "models" | "defaultModel"> | null): boolean {
  const key = model || catalog?.defaultModel || "";
  // Agentes de Equipo (`agente/…`): su modelo no se sabe aquí. Claude Code y Codex: sí ven.
  if (!key || !catalog || /^(agente|claude-code|codex-cli)\//.test(key)) return true;
  const m = catalog.models.find((x) => `${x.provider}/${x.id}` === key);
  return m ? m.images : true;
}
