/**
 * Mencionar archivos con `@` y comentar una línea de un cambio: qué se escribe en tu mensaje. Las dos usan la
 * misma forma, `@ruta` (con comillas si lleva espacios), y el agente lee el archivo con sus herramientas: igual
 * con Claude Code, con Pi y con Codex. Puro: se prueba con `node scripts/ui/arroba-test.ts`.
 */
import { fold } from "../ui/work/find";

/** Lo que llevas escrito después de un `@`: dónde está y qué buscas. */
export type AtQuery = { from: number; q: string };

/** ¿El cursor está en una mención? Solo si el `@` empieza palabra: un correo no lo es. */
export function atQuery(text: string, caret: number): AtQuery | null {
  const m = /(^|[\s(«"'])@([^\s@"]*)$/.exec(text.slice(0, caret));
  return m ? { from: caret - m[2].length - 1, q: m[2] } : null;
}

export const atPath = (path: string) => (/\s/.test(path) ? `@"${path}"` : `@${path}`);

/** Cambia lo que buscabas por el archivo. `caret`: dónde queda el cursor. */
export function insertAt(text: string, at: AtQuery, path: string): { text: string; caret: number } {
  const rest = text.slice(at.from + 1 + at.q.length);
  const put = atPath(path) + (/^\s/.test(rest) ? "" : " ");
  return { text: text.slice(0, at.from) + put + rest, caret: at.from + put.length + (/^\s/.test(rest) ? 1 : 0) };
}

/** Las carpetas que hay en esa lista, con `/` al final. */
function foldersOf(files: string[]): string[] {
  const out = new Set<string>();
  for (const f of files) for (let i = f.indexOf("/"); i >= 0; i = f.indexOf("/", i + 1)) out.add(f.slice(0, i + 1));
  return [...out];
}

export const leafAt = (path: string) => path.replace(/\/$/, "").split("/").pop() ?? path;

/** Lo que se busca de una lista, listo una sola vez: con 20 mil archivos, hacerlo en cada letra se siente. */
type Row = { path: string; p: string; leaf: string };
const ready = new WeakMap<string[], Row[]>();
function rowsOf(files: string[]): Row[] {
  let rows = ready.get(files);
  if (!rows) {
    rows = [...files, ...foldersOf(files)].map((path) => {
      const p = fold(path);
      return { path, p, leaf: leafAt(p) };
    });
    ready.set(files, rows);
  }
  return rows;
}

/** Menor es mejor; `null`: no coincide. */
function score({ p, leaf }: Row, q: string): number | null {
  if (leaf === q || p === q) return 0;
  if (leaf.startsWith(q)) return 1;
  if (leaf.includes(q)) return 2;
  if (p.includes(q)) return 3;
  // Las letras en orden, aunque salteadas: «conlote» encuentra conciliar-lote.ts.
  let i = 0;
  for (const c of leaf) if (c === q[i]) i++;
  return i === q.length ? 4 : null;
}

/** Los que se ofrecen: por el nombre, luego por la ruta; a igualdad, lo que cambió esta tarea y lo más corto. */
export function rankFiles(files: string[], query: string, recent: string[] = [], limit = 7): string[] {
  const q = fold(query.replace(/\\/g, "/").replace(/^\.\//, ""));
  const known = recent.length ? new Set(files) : null;
  const near = recent.filter((r) => known?.has(r));
  if (!q) return [...new Set([...near, ...[...files].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))])].slice(0, limit);
  const fresh = new Set(near);
  return rowsOf(files)
    .map((r) => ({ path: r.path, s: score(r, q) }))
    .filter((x): x is { path: string; s: number } => x.s !== null)
    .sort((a, b) => a.s - b.s || Number(a.path.endsWith("/")) - Number(b.path.endsWith("/")) || Number(fresh.has(b.path)) - Number(fresh.has(a.path)) || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map((x) => x.path);
}

/** Un comentario tuyo sobre una línea de un cambio, como va en el mensaje. `gone`: la línea que quitó. */
export function lineComment(path: string, line: number, gone: boolean, code: string, said: string): string {
  const c = code.trim().replace(/\s+/g, " ");
  const quote = c ? ` («${c.length > 80 ? `${c.slice(0, 79)}…` : c}»)` : "";
  return `En ${atPath(path)}, ${gone ? `la línea ${line} de antes, que quitaste` : `línea ${line}`}${quote}: ${said.trim()}`;
}

/** Quita de lo que escribes un texto que se había sumado (vistaAsk.ts › appendTo). */
export const takeOut = (draft: string, text: string) => draft.replace(`\n${text}`, "").replace(text, "").replace(/^\n+/, "");
