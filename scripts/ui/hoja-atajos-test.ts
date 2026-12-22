// La hoja de atajos dice todos los que hay (src/ui/shortcuts.ts).
// node scripts/ui/hoja-atajos-test.ts
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SHORTCUTS } from "../../src/ui/shortcuts.ts";

const root = join(import.meta.dirname, "../../src");
const norm = (k: string) => k.replace("Mayús", "Shift");
const listed = new Set(SHORTCUTS.flatMap((g) => g.items.flatMap((s) => s.keys)).map(norm));
let bad = 0;
let seen = 0;
for (const f of readdirSync(root, { recursive: true, encoding: "utf8" })) {
  if (!/\.tsx?$/.test(f) || /shortcuts\.ts$/.test(f)) continue;
  const text = readFileSync(join(root, f), "utf8");
  const found = [...text.matchAll(/(?:data-kbd|kbd)=(?:"([^"]+)"|\{"([^"]+)"\})/g), ...text.matchAll(/\bkbd\("([^"]+)"\)/g), ...text.matchAll(/ATAJO = "([^"]+)"/g)];
  for (const m of found) {
    const key = norm(m[1] ?? m[2]);
    if (key === "Ctrl") continue; // el nombre de la tecla en un texto, no un atajo
    // Esc cierra lo que esté abierto en todos lados; Mayús Enter en la búsqueda ya se ve junto a su botón.
    if (key === "Esc" || (key === "Shift Enter" && /ConvFind/.test(f))) continue;
    seen++;
    if (!listed.has(key)) (bad++, console.log(`✘ «${key}» (src/${f}) no está en la hoja de atajos`));
  }
}
const whats = SHORTCUTS.flatMap((g) => g.items.map((s) => `${g.title}: ${s.what}`));
if (new Set(whats).size !== whats.length) (bad++, console.log("✘ hay renglones repetidos"));
if (seen < 10) (bad++, console.log(`✘ solo encontré ${seen} teclas en el código: ¿cambió cómo se escriben?`));
if (!bad) console.log(`✔ las ${seen} teclas que anuncian los botones están en la hoja`);
if (bad) process.exit(1);
