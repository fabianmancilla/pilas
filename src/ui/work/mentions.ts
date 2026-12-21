/**
 * Visor (docs/UX-VISTA-PREVIA.md §12): qué archivos que se pueden VER aparecen en la conversación,
 * para mostrarlos como miniatura y abrirlos de un clic en el panel de vista previa. Puro: se prueba con
 * `node scripts/ui/visor-test.ts`.
 *
 * Se buscan en el texto del agente (rutas absolutas de Mac y Windows, `~/…`, relativas a la carpeta
 * de la tarea; enlaces e imágenes de Markdown; código en línea) y en los comandos que corre (lo que
 * crea con `cp`, python, `say -o`, scripts). No en los bloques de código (suelen ser ejemplos) ni en
 * direcciones web. Que una ruta salga aquí no da permiso de nada: Rust comprueba que apareció en la
 * conversación, que existe y que es de un tipo que se ve (src-tauri/src/visor.rs).
 */

export type VisibleKind = "page" | "image" | "doc" | "office" | "pdf" | "video";

const KIND: Record<string, VisibleKind> = {
  html: "page", htm: "page",
  svg: "image", png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image",
  md: "doc", markdown: "doc",
  pptx: "office", docx: "office", xlsx: "office",
  pdf: "pdf",
  mp4: "video", webm: "video",
};
const EXT = "html?|svg|png|jpe?g|gif|webp|md|markdown|pptx|docx|xlsx|pdf|mp4|webm";

/** Qué es, por la extensión (la misma lista que visor.rs › kind_of). */
export const visibleKind = (path: string): VisibleKind | null => KIND[(/\.([a-z0-9]+)$/i.exec(path.trim())?.[1] ?? "").toLowerCase()] ?? null;

/** Una ruta sola, que puede llevar espacios si empieza como ruta (`/`, `~/`, `C:\`). */
const WHOLE = new RegExp(`^(?:(?:~|[A-Za-z]:)?[\\\\/][^\\n<>|*?"]*|[^\\s\\n<>|*?"]+)\\.(?:${EXT})$`, "i");
/**
 * Rutas sueltas en el texto (sin espacios). Sin lookbehind (WebKit viejo no lo tiene): el carácter de
 * antes va en el grupo 1 y la ruta en el 2.
 */
const SEG = "[^\\s`'\"«»“”()<>\\[\\]{}|*?,;:=]";
/** El último pedazo (el nombre): además sin separadores. */
const LEAF = "[^\\s`'\"«»“”()<>\\[\\]{}|*?,;:=\\\\/]";
const BARE = new RegExp(
  `(^|[^\\w/\\\\.~-])((?:~[\\\\/]|[A-Za-z]:[\\\\/]|\\.{1,2}[\\\\/]|[\\\\/])?(?:${SEG}+[\\\\/])*${LEAF}+\\.(?:${EXT}))(?![\\w-]|\\.\\w)`,
  "gi",
);
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const HAS_URL = /\b[a-z][a-z0-9+.-]*:\/\//i;
const FENCE = /(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*(?=\n|$)|$)/g;
const MD_LINK = /!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
const INLINE = /`([^`\n]+)`/g;

const blank = (s: string) => " ".repeat(s.length);

type Found = { at: number; path: string };

function bare(text: string, out: Found[], base = 0) {
  for (const m of text.matchAll(BARE)) out.push({ at: base + (m.index ?? 0) + m[1].length, path: m[2] });
}

/** Un destino de enlace como ruta local (`file://`, `%20`), o `null` si es web, ancla, etc. */
export function linkPath(target: string): string | null {
  let t = target.trim().replace(/^<|>$/g, "");
  if (/^file:\/\//i.test(t)) t = t.replace(/^file:\/\/(localhost)?/i, "").replace(/^\/([A-Za-z]:)/, "$1");
  else if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[A-Za-z]:[\\/]/.test(t)) return null; // http:, mailto:, data:…
  if (t.startsWith("#")) return null;
  t = t.replace(/[?#].*$/, "");
  try {
    t = decodeURIComponent(t);
  } catch {
    /* tal cual */
  }
  return visibleKind(t) ? t : null;
}

/** En el orden en que aparecen y sin repetir. */
function ordered(found: Found[]): string[] {
  const seen = new Set<string>();
  return found
    .sort((a, b) => a.at - b.at)
    .map((f) => f.path.trim())
    .filter((x) => x && !seen.has(x) && (seen.add(x), true));
}

/** Las rutas de archivos que se pueden ver que aparecen en un texto del agente, en orden y sin repetir. */
export function mentionsInText(text: string): string[] {
  if (!text) return [];
  const out: Found[] = [];
  let t = text.replace(FENCE, (m) => m.replace(/[^\n]/g, " "));
  t = t.replace(MD_LINK, (m, target: string, at: number) => {
    const p = linkPath(target);
    if (p) out.push({ at, path: p });
    return blank(m);
  });
  t = t.replace(INLINE, (m, code: string, at: number) => {
    const c = code.trim();
    if (WHOLE.test(c) && !HAS_URL.test(c)) out.push({ at, path: c });
    else bare(code.replace(URL_RE, blank), out, at + 1);
    return blank(m);
  });
  bare(t.replace(URL_RE, blank), out);
  return ordered(out);
}

/** Las rutas de archivos que se pueden ver en un comando (entre comillas pueden llevar espacios). Lo
 *  que depende de variables o comodines (`$HOME/…`, `*.png`) no se adivina. */
export function mentionsInCommand(command: string): string[] {
  if (!command) return [];
  const out: Found[] = [];
  const rest = command.replace(URL_RE, blank).replace(/(["'])((?:(?!\1)[^\n])+?)\1/g, (m, _q: string, inner: string, at: number) => {
    if (/[$*`]/.test(inner)) return blank(m);
    if (WHOLE.test(inner.trim())) out.push({ at, path: inner.trim() });
    else bare(inner, out, at + 1);
    return blank(m);
  });
  bare(rest, out);
  return ordered(out.filter((f) => !/[*$`]/.test(f.path)));
}

/** El nombre del archivo de una ruta (con `/` o `\`). */
export const leafOf = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

/** El archivo de imagen que leyó un paso (`read` de Pi: `path`; `Read` de Claude Code: `file_path`): su
 *  miniatura abre ese archivo en el visor. `null` si no salió de un archivo (una captura de pantalla). */
export function shotFile(args: Record<string, unknown> | undefined): string | null {
  const p = args?.path ?? args?.file_path;
  return typeof p === "string" && visibleKind(p) === "image" ? p : null;
}
