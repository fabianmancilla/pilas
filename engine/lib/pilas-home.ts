/**
 * Carpeta de estado de Pilas: `~/.pilas`, o `PILAS_HOME` si viene puesta (una Pilas aparte para probar la
 * primera vez; src-tauri/src/home.rs). Rust ya pasa las rutas concretas (PI_CODING_AGENT_DIR…); esto es para
 * lo que el engine resuelve solo.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function pilasDir(env: Record<string, string | undefined> = process.env): string {
  const home = env.PILAS_HOME?.trim();
  return home ? resolve(home) : join(homedir(), ".pilas");
}
