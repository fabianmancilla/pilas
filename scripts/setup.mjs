#!/usr/bin/env node
// Deja el repositorio listo para compilar Pilas, en Windows o en macOS:
//   npm run setup
// 1) revisa los requisitos (scripts/doctor.mjs) y para si falta alguno, diciendo cómo instalarlo;
// 2) instala las dependencias de la interfaz y las del motor (engine/), con las versiones exactas de sus lockfiles.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checks, report } from "./doctor.mjs";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const WIN = process.platform === "win32";

const step = (title, args, cwd = ROOT) => {
  console.log(`\n▸ ${title}`);
  // En Windows npm es npm.cmd y necesita el shell: va como una sola cadena (los argumentos son fijos), igual
  // que la armaría Node, pero sin su aviso DEP0190 por pasar argumentos con `shell`.
  const r = WIN
    ? spawnSync(["npm", ...args].join(" "), { cwd, stdio: "inherit", shell: true })
    : spawnSync("npm", args, { cwd, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`\n✘ Falló «${title}» (npm ${args.join(" ")}). Revisa el mensaje de arriba y vuelve a correr \`npm run setup\`.`);
    process.exit(r.status ?? 1);
  }
};

console.log("Pilas · preparar el repositorio\n");
if (!report(checks())) process.exit(1);

step("Dependencias de la interfaz", ["ci", "--no-audit", "--no-fund"]);
step("Motor (Pi fijado en engine/)", ["ci", "--no-audit", "--no-fund"], join(ROOT, "engine"));

console.log(`
✔ Listo. Para abrir Pilas en modo desarrollo:

    npm run tauri dev

La primera vez compila la parte de Rust (unos minutos); después, segundos.`);
