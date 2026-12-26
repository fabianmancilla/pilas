/**
 * Las creaciones de una tarea (docs/UX-VISTA-PREVIA.md): archivos que se pueden VER (páginas, SVG,
 * imágenes, Markdown) que la tarea escribió o cambió. Salen de las herramientas de la conversación:
 * el modelo no hace nada distinto (0 tokens). Puro: se prueba con `node scripts/ui/conversacion-test.ts`.
 */
import type { Item } from "../../pi/store";
import { draftText, partialArgs } from "./describe";

type ToolItem = Extract<Item, { kind: "tool" }>;

export type CreationKind = "page" | "image" | "doc" | "office" | "pdf" | "video" | "app";
export type Creation = {
  /** Ruta dentro de la carpeta de la tarea, con `/` («docs/informe.html»); o, para un archivo de fuera
   *  que abriste desde la conversación (visor.rs), `__ver/<id>/<nombre>`. */
  rel: string;
  /** La ruta completa, para mostrarla (archivos abiertos desde la conversación). */
  path?: string;
  /** Una app con servidor (`kind: "app"`): su dirección en `localhost` («localhost:5173» va en `rel`). */
  url?: string;
  kind: CreationKind;
  /** Cuándo cambió por última vez (ms): versión para volver a cargarla. */
  at: number;
  /** El modelo la está escribiendo ahora: su texto hasta el momento. */
  live?: string;
  /** La herramienta que la creó o cambió por última vez. */
  toolId: string;
};

const KIND: Record<string, CreationKind> = {
  html: "page", htm: "page",
  svg: "image", png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image",
  md: "doc", markdown: "doc",
  pptx: "office", docx: "office", xlsx: "office",
  mp4: "video", webm: "video",
};

/** Lo que imprime un helper del skill office al crear/cambiar un archivo: `"output": "<ruta>"`. */
const OFFICE_OUT = /"output":\s*"((?:[^"\\]|\\.)+?\.(?:pptx|docx|xlsx))"/gi;

/** Archivos de Office que dejó un comando (los helpers del skill office imprimen JSON). */
export function officeOutputs(command: string, output: string): string[] {
  if (!/run\.mjs/.test(command) || !output) return [];
  const out: string[] = [];
  for (const m of output.matchAll(OFFICE_OUT)) {
    try {
      out.push(JSON.parse(`"${m[1]}"`) as string);
    } catch {
      /* comillas raras: se ignora */
    }
  }
  return out;
}

export const creationKind = (path: string): CreationKind | null => KIND[(/\.([a-z0-9]+)$/i.exec(path)?.[1] ?? "").toLowerCase()] ?? null;

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");

/** La ruta relativa a la carpeta de trabajo; `null` si queda fuera (no se puede servir). */
export function relTo(path: string, cwd: string): string | null {
  const p = norm(path.trim());
  if (!p) return null;
  const abs = /^[a-z]:\//i.test(p) || p.startsWith("/");
  if (!abs) return p.replace(/^\.\//, "").split("/").includes("..") ? null : p.replace(/^\.\//, "");
  const root = norm(cwd);
  if (!root || !p.toLowerCase().startsWith(root.toLowerCase() + "/")) return null;
  return p.slice(root.length + 1);
}

function pathOf(t: ToolItem): string {
  const a = t.pending && t.draft !== undefined ? { ...t.args, ...partialArgs(t.draft) } : t.args;
  return String(a.path ?? a.file_path ?? "");
}

/** Lo que se está escribiendo sin ruta todavía: ¿se ve como página o como SVG? */
function guess(text: string): CreationKind | null {
  const t = text.trimStart().slice(0, 200).toLowerCase();
  if (t.startsWith("<!doctype html") || t.startsWith("<html")) return "page";
  if (t.startsWith("<svg") || (t.startsWith("<?xml") && t.includes("<svg"))) return "image";
  return null;
}

// Apps con servidor (fase 3): una dirección de `localhost` en lo que dijo el agente o en la salida de un
// comando («Local: http://localhost:5173/»). Las de API (`/api`, `/v1`…) no son algo que se vea.
const LOCAL_URL = /\bhttps?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(\/[^\s'"`<>)\]]*)?/gi;
const API_PATH = /^\/(api|v\d+|health|metrics|graphql)\b/i;

/** Las apps en `localhost` que aparecen en un texto, sin repetir puerto. `self`: el origen de la propia
 *  ventana (en desarrollo, Pilas corre en localhost:1420): ese nunca, porque dentro del panel tendría el
 *  mismo origen que Pilas. */
export function localApps(text: string, self = ""): { rel: string; url: string }[] {
  const out = new Map<string, { rel: string; url: string }>();
  for (const m of text.matchAll(LOCAL_URL)) {
    const port = Number(m[2]);
    if (!port || port > 65535) continue;
    const path = (m[3] ?? "/").replace(/[.,;:!?»]+$/, "") || "/";
    if (API_PATH.test(path)) continue;
    const url = `http://localhost:${port}${path}`;
    if (self && new URL(url).origin === self.replace("127.0.0.1", "localhost")) continue;
    if (!out.has(String(port))) out.set(String(port), { rel: `localhost:${port}${path === "/" ? "" : path}`, url });
  }
  return [...out.values()];
}

/** Las creaciones de la conversación, la más reciente primero (una por archivo); al final, las apps en
 *  `localhost` (la más reciente primero). */
export function creationsOf(items: Item[], cwd: string, self = globalThis.location?.origin ?? ""): Creation[] {
  const apps = new Map<string, Creation>();
  const addApps = (text: string, at: number, toolId: string) => {
    for (const a of localApps(text, self)) {
      const key = a.rel.split("/")[0];
      apps.delete(key);
      apps.set(key, { rel: a.rel, url: a.url, kind: "app", at, toolId });
    }
  };
  const by = new Map<string, Creation>();
  for (const it of items) {
    if (it.kind === "assistant" && !it.streaming) addApps(it.text, it.at, it.id);
    if (it.kind !== "tool" || it.status === "error") continue;
    if (it.name === "bash" && it.output) addApps(it.output, it.startedAt, it.id);
    if (it.name === "bash" && it.status === "done") {
      // PowerPoint, Excel y Word salen de comandos (skill office), no de write/edit.
      for (const p of officeOutputs(String(it.args.command ?? ""), it.output)) {
        const rel = relTo(p, cwd);
        if (!rel || creationKind(rel) !== "office") continue;
        by.delete(rel.toLowerCase());
        by.set(rel.toLowerCase(), { rel, kind: "office", at: it.startedAt + (it.durationMs ?? 0), toolId: it.id });
      }
      continue;
    }
    if (it.name !== "write" && it.name !== "edit") continue;
    const path = pathOf(it);
    const live = it.pending && it.name === "write" ? draftText(it) : undefined;
    // Algunos modelos (Inkling) mandan el contenido antes que la ruta: mientras tanto se reconoce por
    // cómo empieza y se ve igual, como «archivo nuevo».
    const rel = path ? relTo(path, cwd) : live && guess(live) ? "" : null;
    const kind = rel ? creationKind(rel) : rel === "" ? guess(live!) : null;
    if (rel === null || !kind) continue;
    const key = rel ? rel.toLowerCase() : `nuevo:${it.id}`;
    const at = it.pending ? (it.draftAt ?? it.startedAt) : it.startedAt + (it.durationMs ?? 0);
    by.delete(key); // al final: la más reciente queda primera al invertir
    by.set(key, { rel, kind, at, toolId: it.id, ...(live !== undefined ? { live } : {}) });
  }
  return [...by.values()].reverse().concat([...apps.values()].reverse());
}

/** Raíz del protocolo de la vista previa (preview.rs) según el webview: Windows (WebView2) pide los
 *  protocolos propios como `http://<protocolo>.localhost/`; macOS (WKWebView) y Linux como
 *  `<protocolo>://localhost/`. Con la forma de Windows en Mac, el panel quedaba en blanco. */
export const vistaOrigin = (userAgent: string): string =>
  /Windows/.test(userAgent) ? "http://pilas-vista.localhost/" : "pilas-vista://localhost/";

const VISTA = vistaOrigin(globalThis.navigator?.userAgent ?? "");

/** Dirección del archivo en el protocolo de la vista previa (preview.rs). `version`: para volver a cargarlo
 *  (cambió); `ver`: una versión anterior del diario de cambios (su hash). */
export function previewUrl(runId: string, rel: string, version?: number, ver?: string): string {
  const path = rel.split("/").map(encodeURIComponent).join("/");
  const q = ver ? `?ver=${ver}` : version ? `?v=${Math.round(version)}` : "";
  return `${VISTA}${encodeURIComponent(runId)}/${path}${q}`;
}

/** La carpeta de un archivo en el protocolo: contra ella se resuelven sus rutas relativas. */
export function previewBase(runId: string, rel: string): string {
  const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/") + 1) : "";
  return `${VISTA}${encodeURIComponent(runId)}/${dir.split("/").map(encodeURIComponent).join("/")}`;
}

/** La misma dirección, en la del marco `key`: cada prototipo es un sitio aparte y corre en su propio proceso
 *  (SafeFrame.tsx). Windows: `http://pilas-vista.<key>.localhost/`; macOS: `pilas-vista://<key>.localhost/`. */
export const frameUrl = (url: string, key: string): string => url.replace(/^(http:\/\/pilas-vista\.|pilas-vista:\/\/)localhost\//, `$1${key}.localhost/`);

/** La página vacía con la que arranca un marco (preview.rs › START). */
export const startUrl = (key: string): string => frameUrl(`${VISTA}__inicio`, key);
