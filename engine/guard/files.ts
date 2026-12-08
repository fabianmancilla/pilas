/**
 * Pilas · cola de cambios por archivo (F2.6). Varias tareas trabajan en el mismo repositorio sin
 * copias aisladas; esto cuida que sus cambios no se empalmen ni se descarten.
 *
 * Reemplaza `edit` y `write` de Pi por las MISMAS herramientas (mismo esquema y texto: 0 tokens de
 * más), creadas con `operations` propias:
 *
 * - **No se empalman.** Antes de leer para modificar, la llamada toma el turno del archivo
 *   (`file:<ruta>`, src-tauri/src/broker.rs) y lo suelta al terminar: dos tareas nunca escriben el
 *   mismo archivo a la vez. Cada llamada toma un solo archivo y no espera nada más mientras lo tiene,
 *   así que no hay bloqueos cruzados. Dentro de un proceso, Pi ya ordena las escrituras
 *   (`withFileMutationQueue`).
 * - **No se descartan.** No deja pisar una versión que esta conversación no ha visto:
 *   · si el último cambio es de OTRA tarea (Pilas lo dice al conceder el turno, changes.rs) y esta
 *     no ha leído esa versión → error: «vuelve a leerlo y conserva sus cambios» (edit y write);
 *   · si cambió fuera (editor, formateador, un comando) desde que se leyó → `write` (sobrescribir)
 *     se frena; `edit` sigue, porque su `oldText` exacto ya protege el resto del archivo.
 * - **Nada se pierde.** Cada cambio viaja a Pilas al soltar el turno (hash de antes y después,
 *   líneas) y el contenido de antes y de después queda en PILAS_CHANGES_DIR (`<xx>/<sha256>.gz`).
 *
 * «Visto» = lo que esta sesión leyó con `read` o escribió ella misma (hash del archivo entero).
 * Sin Pilas (smoke, Pi a mano) no hay turnos ni diario; la regla de sobrescribir sí aplica.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, realpath, rename, unlink, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { createEditToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import { acquireTurn, changesEnabled, releaseTurn } from "../lib/turns.ts";

/** Copias de archivos más grandes no se guardan (el hash y el registro sí). */
const MAX_COPY = 2 * 1024 * 1024;

type Other = { title: string; after: string; at: number; state?: string };

type Call = {
  tool: "edit" | "write";
  who: string;
  cwd: string;
  signal?: AbortSignal;
  lease?: string;
  other?: Other;
  key?: string;
  /** Contenido antes del cambio; `null` = el archivo no existía. */
  before?: Buffer | null;
  change?: Record<string, unknown>;
};

export const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** Clave del archivo, la misma que `changes.rs::path_key`: ruta real; en Windows, en minúsculas. */
export async function fileKey(abs: string): Promise<string> {
  let p = abs;
  try {
    p = await realpath(abs);
  } catch {
    // aún no existe (write lo creará): la ruta tal cual
  }
  return process.platform === "win32" ? p.replace(/\//g, "\\").toLowerCase() : p;
}

/** Como `resolveToCwd` de Pi (sin @ inicial, ~ y rutas tipo /c/… en Windows). */
export function resolveLikePi(p: string, cwd: string): string {
  let s = p.startsWith("@") ? p.slice(1) : p;
  if (s === "~" || s.startsWith("~/") || s.startsWith("~\\")) s = homedir() + s.slice(1);
  if (process.platform === "win32") {
    const m = /^\/([a-zA-Z])(\/|$)/.exec(s);
    if (m) s = `${m[1].toUpperCase()}:\\${s.slice(3)}`;
  }
  return resolve(cwd, s);
}

/** Líneas agregadas y quitadas (por conteo de líneas: exacto para cambios locales, aproximado si se
 *  mueven bloques). Solo para mostrar «+12 −3». */
export function lineDelta(before: string, after: string): { added: number; removed: number } {
  // El salto de línea final no es una línea más.
  const lines = (s: string) => (s ? s.replace(/\n$/, "").split("\n") : []);
  const left = new Map<string, number>();
  for (const l of lines(before)) left.set(l, (left.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of lines(after)) {
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of left.values()) removed += n;
  return { added, removed };
}

const ago = (at: number) => {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 10 ? "hace un momento" : s < 60 ? `hace ${s} s` : s < 3600 ? `hace ${Math.round(s / 60)} min` : `hace ${Math.round(s / 3600)} h`;
};

const shown = (abs: string, cwd: string) => {
  const rel = relative(cwd, abs);
  return `«${rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : abs}»`;
};

/** Copia comprimida por hash; si ya estaba, solo se marca como usada (la limpieza borra lo de 30 días). */
export async function saveCopy(dir: string | undefined, hash: string, data: Buffer) {
  if (!dir || data.length > MAX_COPY) return;
  const file = join(dir, hash.slice(0, 2), `${hash}.gz`);
  try {
    const now = new Date();
    await utimes(file, now, now);
    return;
  } catch {
    // no existe: se escribe
  }
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, gzipSync(data));
  // Otro proceso pudo escribir la misma copia a la vez: es el mismo contenido.
  await rename(tmp, file).catch(() => unlink(tmp).catch(() => undefined));
}

export function registerFileTools(pi: any, who: (ctx: any) => string) {
  /** clave → hash de la versión que esta sesión conoce (leída o escrita por ella). */
  const seen = new Map<string, string>();
  const als = new AsyncLocalStorage<Call>();
  const copies = () => process.env.PILAS_CHANGES_DIR || undefined;

  /** Toma el turno del archivo y revisa que esta llamada no vaya a pisar algo que no vio. */
  async function enter(c: Call, abs: string): Promise<Buffer | null> {
    c.key = await fileKey(abs);
    const turn = changesEnabled() ? await acquireTurn(`file:${c.key}`, c.who, c.signal) : ({ skip: true } as const);
    if ("aborted" in turn) throw new Error("Se canceló mientras esperaba el archivo.");
    if ("lease" in turn) {
      c.lease = turn.lease;
      c.other = turn.info?.other;
    }
    const current = await readFile(abs).catch((e) => (e?.code === "ENOENT" ? null : Promise.reject(e)));
    c.before = current;
    if (current) {
      const now = sha(current);
      const known = seen.get(c.key);
      if (c.other && c.other.after === now && known !== now) {
        throw new Error(
          `${shown(abs, c.cwd)} lo cambió otra tarea de Pilas («${c.other.title}», ${ago(c.other.at)}) y no has visto esa versión. ` +
            "Vuelve a leerlo con read y aplica solo tus cambios sobre la versión actual; conserva los cambios de la otra tarea.",
        );
      }
      if (c.tool === "write" && known !== undefined && known !== now) {
        throw new Error(`${shown(abs, c.cwd)} cambió desde que lo leíste (alguien más lo editó). Vuelve a leerlo antes de sobrescribirlo, para no perder esos cambios.`);
      }
    }
    return current;
  }

  /** Después de escribir: lo que esta sesión ya vio, el registro para Pilas y las copias. */
  async function wrote(c: Call, abs: string, content: string) {
    const after = Buffer.from(content, "utf-8");
    const h = sha(after);
    if (c.key) seen.set(c.key, h);
    const before = c.before ?? null;
    const { added, removed } = lineDelta(before?.toString("utf-8") ?? "", content);
    c.change = { path: abs, key: c.key, tool: c.tool, before: before ? sha(before) : null, after: h, added, removed };
    try {
      if (before) await saveCopy(copies(), sha(before), before);
      await saveCopy(copies(), h, after);
    } catch {
      // sin copia no se frena el trabajo: el registro (hashes) igual llega a Pilas
    }
  }

  const editOps = {
    access: (p: string) => access(p, constants.R_OK | constants.W_OK),
    readFile: async (p: string) => {
      const c = als.getStore();
      if (!c) return readFile(p);
      const buf = await enter(c, p);
      if (!buf) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${p}'`), { code: "ENOENT" });
      return buf;
    },
    writeFile: async (p: string, content: string) => {
      await writeFile(p, content, "utf-8");
      const c = als.getStore();
      if (c) await wrote(c, p, content);
    },
  };

  const writeOps = {
    mkdir: (dir: string) => mkdir(dir, { recursive: true }).then(() => undefined),
    writeFile: async (p: string, content: string) => {
      const c = als.getStore();
      if (c) await enter(c, p);
      await writeFile(p, content, "utf-8");
      if (c) await wrote(c, p, content);
    },
  };

  const wrap = (def: any, tool: "edit" | "write") => ({
    ...def,
    async execute(id: string, params: any, signal: AbortSignal | undefined, onUpdate: any, ctx: any) {
      const call: Call = { tool, who: who(ctx), cwd: ctx?.cwd ?? process.cwd(), signal };
      try {
        return await als.run(call, () => def.execute(id, params, signal, onUpdate, ctx));
      } finally {
        if (call.lease) releaseTurn(call.lease, call.change ? "escrito" : "sin cambios", undefined, call.change ? { change: call.change } : undefined);
      }
    },
  });

  pi.registerTool?.(wrap(createEditToolDefinition(process.cwd(), { operations: editOps } as any), "edit"));
  pi.registerTool?.(wrap(createWriteToolDefinition(process.cwd(), { operations: writeOps } as any), "write"));

  // Lo que esta sesión ve con `read` (por hash del archivo entero).
  pi.on("tool_result", async (e: any, ctx: any) => {
    if (e?.toolName !== "read" || e.isError) return;
    const p = String(e.input?.path ?? "");
    if (!p) return;
    try {
      const abs = resolveLikePi(p, ctx?.cwd ?? process.cwd());
      seen.set(await fileKey(abs), sha(await readFile(abs)));
    } catch {
      // no se pudo leer: queda como «no visto»
    }
  });

  return { seen };
}
