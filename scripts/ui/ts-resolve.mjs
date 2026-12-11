// Para pruebas con node: los módulos de src/ importan sin extensión («./bridge», como los resuelve
// Vite). Esto prueba con «.ts» cuando el archivo sin extensión no existe. Uso, antes de un
// `await import(...)` del módulo: `registerHooks({ resolve: resolveTs })` (node:module).
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function resolveTs(specifier, context, next) {
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL?.startsWith("file:")) {
    const url = new URL(specifier + ".ts", context.parentURL);
    if (existsSync(fileURLToPath(url))) return next(url.href, context);
  }
  return next(specifier, context);
}
