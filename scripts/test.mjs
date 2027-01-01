#!/usr/bin/env node
// Pruebas que no gastan tokens ni necesitan modelos, red o la GPU; las mismas en Windows, macOS y la CI.
//   npm test               las de JS/TS y las de Rust
//   npm test -- --sin-rust solo las de JS/TS
// Las que usan Pi real o modelos siguen aparte (docs/DESARROLLO.md: `cargo test --lib -- --ignored …`, memory-test, embed-test).
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const WIN = process.platform === "win32";

/** Sin red ni modelo (memory-test y embed-test bajan el modelo de embeddings: fuera). */
const JS = [
  "engine/scripts/policy-test.ts",
  "engine/scripts/propio-test.ts",
  "engine/scripts/rules-test.ts",
  "engine/scripts/operar-test.ts",
  "engine/scripts/guard-test.ts",
  "engine/scripts/retro-test.ts",
  "engine/scripts/memory-v2-test.ts",
  "engine/scripts/memory-io-test.ts",
  "engine/scripts/memory-recall-test.ts",
  "engine/scripts/memory-m6-test.ts",
  "engine/scripts/memory-m7-test.ts",
  "engine/scripts/memory-paridad-test.ts",
  "engine/scripts/claude-memory-test.ts",
  "engine/scripts/ayudantes-test.ts",
  "engine/scripts/thinking-test.ts",
  "engine/scripts/skills-test.ts",
  "engine/scripts/skills-borradores-test.ts",
  "engine/scripts/skills-paquete-test.ts",
  "engine/scripts/skills-basicos-test.ts",
  "engine/scripts/skills-paridad-test.ts",
  "engine/scripts/images-test.ts",
  "engine/scripts/contexto-test.ts",
  "engine/scripts/relay-test.ts",
  "engine/scripts/provider-key-test.ts",
  "engine/scripts/provider-oauth-test.ts",
  "engine/scripts/subagent-prompt-test.ts",
  "engine/scripts/usage-concurrency-test.ts",
  "engine/scripts/process-tree-test.ts",
  "engine/scripts/motor-test.ts",
  "engine/scripts/escritorio-test.ts",
  "engine/scripts/check-test.ts",
  "engine/scripts/claude-config-test.ts",
  "engine/scripts/pi-subagent-test.ts",
  "engine/scripts/conectores-test.ts",
  "engine/scripts/claude-worker-test.mjs",
  "engine/scripts/codex-worker-test.mjs",
  "scripts/ui/conversacion-test.ts",
  "scripts/ui/vista-test.ts",
  "scripts/ui/primera-vez-test.ts",
  "scripts/ui/atajos-test.ts",
  "scripts/ui/conectores-ui-test.ts",
  "scripts/ui/orden-tareas-test.ts",
  "scripts/ui/lugar-test.ts",
  "scripts/ui/calendario-test.ts",
  "scripts/ui/horario-test.ts",
  "scripts/ui/corriendo-ahora-test.ts",
  "scripts/ui/figuras-test.ts",
  "scripts/ui/en-marcha-test.ts",
  "scripts/ui/menu-test.ts",
  "scripts/ui/turnos-test.ts",
  "scripts/ui/buscar-test.ts",
  "scripts/ui/carga-test.ts",
  "scripts/ui/al-lado-test.ts",
  "scripts/ui/arroba-test.ts",
  "scripts/ui/git-test.ts",
  "scripts/ui/autoclose-test.ts",
  "scripts/ui/hoja-atajos-test.ts",
  "scripts/ui/escritorio-mac-test.ts",
  "scripts/ui/claude-actualizar-test.ts",
  "scripts/ui/adjuntos-test.ts",
  "scripts/ui/dictado-test.ts",
  "scripts/ui/visor-test.ts",
  "scripts/ui/tokens-test.ts",
  "scripts/ui/vidrio-test.ts",
  "scripts/ui/markdown-test.ts",
  "scripts/ui/resaltado-test.ts",
];

const failed = [];
for (const file of JS) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [file], { cwd: ROOT, encoding: "utf8", windowsHide: true });
  const ok = r.status === 0;
  console.log(`${ok ? "✔" : "✘"} ${file}  (${((Date.now() - t) / 1000).toFixed(1)} s)`);
  if (!ok) {
    failed.push(file);
    console.log(`${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-25).map((l) => `    ${l}`).join("\n"));
  }
}

if (!process.argv.includes("--sin-rust")) {
  console.log("\n▸ cargo test --lib (src-tauri)");
  const cwd = join(ROOT, "src-tauri");
  // En Windows, una sola cadena con el shell (sin el aviso DEP0190 de Node por pasar argumentos con `shell`).
  const r = WIN
    ? spawnSync("cargo test --lib", { cwd, stdio: "inherit", shell: true })
    : spawnSync("cargo", ["test", "--lib"], { cwd, stdio: "inherit" });
  if (r.status !== 0) failed.push("cargo test --lib");
}

console.log(failed.length ? `\n✘ Fallaron: ${failed.join(", ")}` : "\n✔ Todas las pruebas pasaron.");
process.exit(failed.length ? 1 : 0);
