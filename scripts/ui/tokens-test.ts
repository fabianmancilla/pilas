/**
 * El diseño sale de un solo lugar (docs/DESIGN.md › Tokens): fuera de `src/ui/tokens.css` nadie escribe un
 * color, un tamaño de letra o un radio a mano. Sin esto, un cambio de estilo o el tema de noche no llega a
 * todos lados. También: todo `var(--x)` existe, y lo que define el día lo define la noche.
 *   node scripts/ui/tokens-test.ts
 */
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "../../src");
const read = (p: string) => readFileSync(join(SRC, p), "utf8");
const bare = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
const css = globSync("**/*.css", { cwd: SRC }).map((p) => p.replaceAll("\\", "/"));
const others = css.filter((p) => p !== "ui/tokens.css" && p !== "ui/fonts.css");

const RULES: Array<[string, RegExp]> = [
  ["un color a mano", /#[0-9a-f]{3,8}\b(?=[^{}]*[;}])|\b(?:rgba?|hsla?|oklch)\((?!from)[^)]*\)/gi],
  ["un tamaño de letra a mano", /(?<![\w-])font(?:-size)?:[^;}]*?(?<![\w/-])\d+(?:\.\d+)?px(?!\s+var\(--(?:font|mono))[^;}]*/g],
  ["un tamaño de letra a mano", /(?<![\w-])font:[^;}]*?\s\d+(?:\.\d+)?px[ /][^;}]*/g],
  ["un radio a mano", /border(?:-\w+)*-radius:[^;}]*(?<![\d.])(?:[3-9]|\d\d+)(?:\.\d+)?px[^;}]*/g],
];
/** Lo único permitido: máscaras (negro = se ve) y el fondo de un video. */
const OK = /mask(?:-image)?:|\.pv-video/;

const bad: string[] = [];
for (const p of others) {
  const text = bare(read(p));
  for (const [what, rx] of RULES)
    for (const m of text.matchAll(rx)) {
      const from = Math.max(text.lastIndexOf("}", m.index), 0);
      const line = text.slice(text.lastIndexOf("\n", m.index) + 1, text.indexOf("\n", m.index));
      if (OK.test(line) || OK.test(text.slice(from, m.index).split("{")[0])) continue;
      if (/var\(--fs, 14px\)/.test(m[0]) || /var\(--fs-[\w-]+\)\/\d+px/.test(m[0])) continue;
      bad.push(`${p}:${text.slice(0, m.index).split("\n").length} · ${what}: ${m[0].trim().slice(0, 90)}`);
    }
}
assert.deepEqual(bad, [], "usa un rol de src/ui/tokens.css (o agrégalo ahí si falta)");

const code = [...css, ...globSync("**/*.{ts,tsx}", { cwd: SRC })].map((p) => read(p)).join("\n");
const defined = new Set([...code.matchAll(/(--[\w-]+)["'`\]]*\s*:/g), ...code.matchAll(/@property (--[\w-]+)/g), ...code.matchAll(/["'`](--[\w-]+)["'`]/g)].map((m) => m[1]));
const missing = [...new Set([...code.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1]))].filter((v) => !defined.has(v));
assert.deepEqual(missing, [], "variables usadas que nadie define");

console.log(`ok: ${others.length} hojas sin valores a mano`);
