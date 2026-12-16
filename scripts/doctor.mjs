#!/usr/bin/env node
// Revisa lo que Pilas necesita para compilar en esta máquina y dice cómo arreglar lo que falte.
//   npm run doctor            solo revisa (no instala nada)
// Lo usa también `npm run setup` antes de instalar. Sin dependencias: corre con el Node recién instalado.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(import.meta.url), "..", "..");
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";

/** Mínimos: Node 22.18 corre los `.ts` sin opciones y trae `node:sqlite`; Rust 1.92 lo piden tauri y wry. */
export const MIN = { node: [22, 18], rust: [1, 92] };

const run = (cmd, args = []) => {
  try {
    const opts = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true };
    // En Windows varios son .cmd y necesitan el shell: una sola cadena (los argumentos de aquí son fijos), igual
    // que la armaría Node, pero sin su aviso DEP0190 por pasar argumentos con `shell`.
    const out = WIN ? execFileSync([cmd, ...args].join(" "), { ...opts, shell: true }) : execFileSync(cmd, args, opts);
    return out.trim();
  } catch {
    return null;
  }
};
const version = (text) => (text?.match(/(\d+)\.(\d+)(?:\.(\d+))?/) ?? []).slice(1, 3).map(Number);
const atLeast = ([a, b], [x, y]) => a > x || (a === x && b >= y);

/** Cada revisión: `ok`, lo que se vio y, si falla, el comando que lo arregla. `need: false` = opcional. */
export function checks() {
  const list = [];
  const add = (name, ok, seen, fix, need = true) => list.push({ name, ok, seen, fix, need });

  const node = version(process.versions.node);
  add("Node.js", atLeast(node, MIN.node), `v${process.versions.node}`,
    `Instala Node ${MIN.node.join(".")} o más nuevo: https://nodejs.org (o \`nvm install\` en esta carpeta, que lee .nvmrc).`);

  const npm = run("npm", ["-v"]);
  add("npm", !!npm, npm ?? "no está", "Viene con Node.js: reinstala Node.");

  const git = run("git", ["--version"]);
  add("git", !!git, git ?? "no está",
    WIN ? "Instala Git for Windows (trae el bash que usan las tareas): winget install Git.Git" : "xcode-select --install (trae git)");

  const rustc = run("rustc", ["--version"]);
  const rv = version(rustc);
  add("Rust", !!rustc && atLeast(rv, MIN.rust), rustc ?? "no está",
    rustc
      ? "Actualiza Rust: rustup update stable"
      : WIN
        ? "Instala Rust: winget install Rustlang.Rustup  (luego abre una terminal nueva)"
        : "Instala Rust: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh");

  const cargo = run("cargo", ["--version"]);
  add("cargo", !!cargo, cargo ?? "no está", "Viene con Rust (rustup): abre una terminal nueva o reinstala Rust.");

  if (MAC) {
    const clt = run("xcode-select", ["-p"]);
    add("Herramientas de Xcode", !!clt, clt ?? "no están", "xcode-select --install");
  }
  if (WIN) {
    const vswhere = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
    const vs = existsSync(vswhere)
      ? run(`"${vswhere}"`, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "displayName"])
      : null;
    add("Compilador de C++ (Visual Studio Build Tools)", !!vs, vs || "no está",
      'winget install Microsoft.VisualStudio.2022.BuildTools --override "--quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"');
    const key = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    const webview = ["HKLM\\SOFTWARE\\WOW6432Node", "HKLM\\SOFTWARE", "HKCU\\Software"].some((root) =>
      run("reg", ["query", `${root}\\Microsoft\\EdgeUpdate\\Clients\\${key}`, "/v", "pv"]));
    add("WebView2", webview, webview ? "instalado" : "no lo encontré",
      "Viene con Windows 11 (hace falta para abrir Pilas, no para compilarla): https://developer.microsoft.com/microsoft-edge/webview2/", false);
  }

  // Opcionales: Pilas funciona sin ellos, pero habilitan proveedores.
  const claude = run("claude", ["--version"]);
  add("Claude Code (opcional)", !!claude, claude ?? "no está", "Para usar tu suscripción de Claude: https://docs.anthropic.com/claude-code", false);
  const codex = run("codex", ["--version"]);
  add("Codex CLI (opcional)", !!codex, codex ?? "no está", "Para usar tu plan de ChatGPT con Codex: npm install -g @openai/codex", false);
  return list;
}

export function report(list) {
  const bad = list.filter((c) => !c.ok && c.need);
  for (const c of list) {
    const mark = c.ok ? "✔" : c.need ? "✘" : "·";
    console.log(`${mark} ${c.name.padEnd(46)} ${c.seen}`);
    if (!c.ok) console.log(`    → ${c.fix}`);
  }
  console.log(
    bad.length
      ? `\nFalta${bad.length > 1 ? "n" : ""} ${bad.length} requisito${bad.length > 1 ? "s" : ""}. Instálalo${bad.length > 1 ? "s" : ""} y vuelve a correr \`npm run doctor\`.`
      : `\nTodo listo para compilar Pilas en ${WIN ? "Windows" : MAC ? "macOS" : process.platform}.`,
  );
  return bad.length === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === join(process.argv[1])) {
  console.log(`Pilas · revisión de requisitos (${process.platform} ${process.arch})  ${ROOT}\n`);
  process.exit(report(checks()) ? 0 : 1);
}
