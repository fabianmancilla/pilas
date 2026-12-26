// Prueba de qué configuración de Claude Code carga Pilas: node engine/scripts/claude-config-test.ts
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeIsolation, claudeMdDirs, projectContextFiles } from "../lib/claude-config.ts";

let fails = 0;
function check(name: string, ok: boolean, got: unknown) {
  console.log(`${ok ? "ok  " : "FALLA"} ${name}${ok ? "" : ` → ${JSON.stringify(got)}`}`);
  if (!ok) fails++;
}

const base = realpathSync(mkdtempSync(join(tmpdir(), "pilas-ccfg-")));
try {
  const home = join(base, "casa");
  const repo = join(home, "Dev", "repo");
  const sub = join(repo, "apps", "web");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(sub, { recursive: true });
  const suelta = join(base, "suelta", "uno");
  mkdirSync(suelta, { recursive: true });

  check("raíz del repo: solo la raíz", JSON.stringify(claudeMdDirs(repo, home)) === JSON.stringify([repo]), claudeMdDirs(repo, home));
  const chain = claudeMdDirs(sub, home);
  check("subcarpeta: de la raíz a la subcarpeta, sin carpetas de arriba", JSON.stringify(chain) === JSON.stringify([repo, join(repo, "apps"), sub]), chain);
  check("carpeta sin git: solo ella", JSON.stringify(claudeMdDirs(suelta, home)) === JSON.stringify([suelta]), claudeMdDirs(suelta, home));

  // Un repo en la carpeta personal: su CLAUDE.md es el personal, no entra.
  mkdirSync(join(home, ".git"), { recursive: true });
  check("proyecto = carpeta personal: no carga su CLAUDE.md", claudeMdDirs(home, home).length === 0, claudeMdDirs(home, home));
  const fromHome = claudeMdDirs(join(home, "Dev"), home);
  check("bajo un repo en la carpeta personal: sin la carpeta personal", !fromHome.includes(home) && fromHome.includes(join(home, "Dev")), fromHome);
  rmSync(join(home, ".git"), { recursive: true });

  // Pi (GLM y los locales): de lo que cargó subiendo por las carpetas, se quedan las mismas.
  const agente = join(home, ".pilas", "agent");
  const f = (...p: string[]) => ({ path: join(...p), content: "x" });
  const loaded = [f(agente, "AGENTS.md"), f(base, "CLAUDE.md"), f(home, "CLAUDE.md"), f(home, "Dev", "AGENTS.md"), f(repo, "CLAUDE.md"), f(sub, "AGENTS.md")];
  const kept = projectContextFiles(loaded, sub, agente, home).map((x) => x.path);
  check("Pi: las del proyecto y las de Pilas; ni la carpeta personal ni las de arriba", JSON.stringify(kept) === JSON.stringify([loaded[0], loaded[4], loaded[5]].map((x) => x.path)), kept);
  check("Pi: una carpeta suelta no hereda la personal", projectContextFiles([f(home, "CLAUDE.md")], join(home, "Pilas", "General"), agente, home).length === 0, null);

  const iso = claudeIsolation(sub, home);
  const at = iso.args.indexOf("--setting-sources");
  check("ninguna fuente de ajustes", at >= 0 && iso.args[at + 1] === "", iso.args);
  check("solo los conectores de Pilas: ni los de ~/.claude ni los de tu cuenta de claude.ai", iso.args.includes("--strict-mcp-config"), iso.args);
  check("un --add-dir por carpeta", iso.args.filter((a) => a === "--add-dir").length === 3, iso.args);
  check("variable que carga el CLAUDE.md de esas carpetas", iso.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD === "1", iso.env);
} finally {
  rmSync(base, { recursive: true, force: true });
}

if (fails) {
  console.error(`\n${fails} fallas`);
  process.exit(1);
}
console.log("\nconfiguración de Claude Code OK");
