/**
 * JSON compartido entre procesos (F2.10): varios Pi (una por tarea) y los ayudantes de Pilas leen y
 * escriben los mismos archivos (p. ej. `skills/.usage.json`).
 *
 * - `updateJsonFile`: leer → cambiar → escribir de a uno, con un candado `<archivo>.lock` creado con
 *   O_EXCL. Se tiene unos milisegundos: uno de más de 3 s es de un proceso que murió y se quita (antes
 *   de que se agote la espera de 5 s).
 * - La escritura es atómica (archivo temporal + rename): quien lee nunca ve el archivo vacío o a medias.
 *   Antes, un lector que lo veía a medias lo tomaba por `{}` y su siguiente escritura borraba todo.
 */
import { closeSync, copyFileSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const STALE_LOCK_MS = 3_000;
/** Windows no deja reemplazar ni abrir un archivo que otro proceso está renombrando o leyendo justo ahora. */
const BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);

/** Espera síncrona (sin ocupar la CPU): las escrituras de estos archivos son cortas y síncronas. */
function sleep(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function writeFileAtomic(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, text, "utf8");
  for (let i = 0; ; i++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (e: any) {
      if (i >= 50 || !BUSY.has(e?.code)) {
        rmSync(tmp, { force: true });
        throw e;
      }
      sleep(5 + i * 4);
    }
  }
}

/**
 * Lee un JSON; `fallback` si no existe. Si está dañado (de antes de la escritura atómica o editado a
 * mano) se guarda una copia `.danado-<fecha>` antes de seguir con `fallback`: nada se pierde en silencio.
 */
export function readJsonFile<T>(path: string, fallback: T): T {
  for (let i = 0; ; i++) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (e: any) {
      if (e?.code === "ENOENT") return fallback;
      if (i < 50 && BUSY.has(e?.code)) {
        sleep(5 + i * 4);
        continue;
      }
      throw e;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      try {
        copyFileSync(path, `${path}.danado-${Date.now()}`);
      } catch {
        // sin copia: igual se sigue
      }
      return fallback;
    }
  }
}

/** Corre `fn` con el candado del archivo (entre procesos). */
export function withFileLock<T>(path: string, fn: () => T, timeoutMs = 5000): T {
  const lock = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  const t0 = Date.now();
  for (let i = 0; ; i++) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (e: any) {
      if (e?.code !== "EEXIST" && !BUSY.has(e?.code)) throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) {
          rmSync(lock, { force: true }); // de un proceso que murió con el candado
          continue;
        }
      } catch {
        continue; // se soltó mientras mirábamos
      }
      if (Date.now() - t0 > timeoutMs) throw new Error(`${lock}: otro proceso lo tiene desde hace más de ${timeoutMs} ms`);
      sleep(Math.min(2 + i * 3, 40));
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Leer → cambiar → escribir de a uno entre procesos; devuelve el valor escrito. */
export function updateJsonFile<T>(path: string, fallback: T, change: (value: T) => T | void): T {
  return withFileLock(path, () => {
    const value = readJsonFile(path, fallback);
    const next = (change(value) ?? value) as T;
    writeFileAtomic(path, JSON.stringify(next, null, 1));
    return next;
  });
}
