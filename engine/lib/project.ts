import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Clave de proyecto: raíz git de `cwd` (o `cwd` normalizado). Igual en todas las extensiones. */
export function projectRoot(cwd: string): string {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) return resolve(cwd);
    dir = up;
  }
}
