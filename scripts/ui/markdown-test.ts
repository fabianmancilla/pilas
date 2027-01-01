// Un mensaje leído por bloques da el mismo HTML que leído entero (src/work/markdown.ts).
// node scripts/ui/markdown-test.ts
import { readdirSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { createElement as h, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { splitMarkdown } = await import("../../src/work/markdown.ts");

let bad = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(extra)}`}`);
};
const md = (text: string) => h(ReactMarkdown, { remarkPlugins: [remarkGfm], children: text });
const whole = (t: string) => renderToStaticMarkup(md(t));
const parts = (t: string) => renderToStaticMarkup(h(Fragment, null, splitMarkdown(t).map((b, i) => h(Fragment, { key: i }, i > 0 && "\n", md(b)))));
const same = (t: string) => whole(t) === parts(t);

const F = "```";
const hard: Record<string, string> = {
  "lista suelta": "- uno\n\n- dos\n\n  sigue dos\n\n- tres\n\nfuera",
  "una lista y luego otra": "- a\n- b\n\n1. c\n2. d\n\ntexto",
  "código en una lista": `1. paso\n\n   ${F}ts\n   const a = 1;\n\n   const b = 2;\n   ${F}\n\n2. otro`,
  "código con renglones en blanco": `${F}\na\n\n# no es título\n\nb\n${F}\n\nfin`,
  "cerca de cuatro": `${F}\`\n${F}\ndentro\n${F}\n${F}\`\n\nfuera`,
  "código sin cerrar": `texto\n\n${F}js\nconst a = 1;\n\nconst b`,
  "cita y renglón que la sigue": "> uno\n\n> dos\n\ntres\nperezosa",
  "tablas": "| a | b |\n| - | - |\n| 1 | 2 |\n\ntexto\n\n| c |\n| - |\n| 3 |",
  "referencias": "Ver [esto][x] y [aquello].\n\n[x]: https://a.mx\n[aquello]: https://b.mx",
  "referencia después de una cerca dudosa": `Mira [la guía][g] primero.\n\n<b>uno</b>\n${F}js\nlet a\n${F}\n\n[g]: https://a.mx`,
  "nota al pie": "Dato[^1].\n\nOtro párrafo.\n\n[^1]: La nota.",
  "HTML con renglones en blanco": "<!-- uno\n\ndos -->\n\ntexto\n\n<pre>\n\n**a**\n\n</pre>",
  "títulos y rayas": "Título\n===\n\nSub\n---\n\n---\n\nfin",
  "código con sangría": "texto\n\n    código\n\n    sigue\n\nfin",
  "tareas": "- [ ] una\n- [x] dos\n\n* otra lista\n\ntexto",
  "número al principio": "Son tres:\n\n1) a\n\n2) b\n\n2026 fue bueno",
  "nada": "",
  // Código dentro de código, y cercas que no lo son.
  "comillas de tres en un renglón y luego código": `${F}a${F} es un nombre\n\n${F}\nuno\n\ndos\n${F}\n\nfin`,
  "un ejemplo de Markdown con código sangrado": `${F}md\n1. paso\n    ${F}js\n    x\n    ${F}\n\n2. otro\n${F}\n\nfin`,
  "código con sangría que trae comillas de tres": `texto\n\n    ${F}\n\nfin\n\n${F}\na\n\nb\n${F}\n\nmás`,
  "HTML dentro de un bloque de código": `Mira:\n\n${F}html\n<style>\n\na {}\n</style>\n<script>\n\n</script>\n${F}\n\nfin\n\nmás`,
  "referencia dentro de un bloque de código": `Mira:\n\n${F}md\n[x]: https://a.mx\n${F}\n\nfin\n\nmás`,
  "cerca en lista que se cierra sola": `- ${F}js\n  a\n\nfuera\n\n${F}\nb\n\nc\n${F}\n\nfin`,
  "cerca en cita": `> ${F}\n> a\n\nfuera\n\n${F}\nb\n\nc\n${F}`,
  "dos cercas de distinto largo": `${F}${F}\n${F}\n\na\n${F}\n\nb\n${F}${F}\n\nfin`,
  "tildes dentro de comillas": `${F}\n~~~\n\na\n${F}\n\nfin`,
  "doctype suelto": "texto\n\n<!DOCTYPE\n\nhtml>\n\nfin",
  "lista, código y otro punto": `1. uno\n\n${F}\na\n\nb\n${F}\n\n2. dos\n\nfin`,
  "lista con párrafo y otro punto": "- uno\n\ntexto\n\n- dos\n\n  sigue\n\nfin",
};
for (const [name, t] of Object.entries(hard)) check(name, same(t), [whole(t), parts(t)]);

const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (f === "node_modules" || f.startsWith(".") ? [] : statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : f.endsWith(".md") ? [join(d, f)] : []));
const docs = walk("docs");
check(`los ${docs.length} documentos de docs/`, docs.every((f) => same(readFileSync(f, "utf8"))), docs.filter((f) => !same(readFileSync(f, "utf8"))));

// Como llega una respuesta: cada pedazo se compara con leerlo entero.
const reply = `Listo. Cambié **tres archivos** y corrí las pruebas:\n\n1. \`confirmar.ts\` pregunta al banco desde el servidor.\n2. La prueba nueva cubre Safari:\n\n   ${F}ts\n   test("termina", async () => {\n\n     await pagar();\n   });\n   ${F}\n\n3. Quité la espera.\n\n| Navegador | Antes | Ahora |\n| - | - | - |\n| Safari | sin fin | 2 s |\n| Chrome | 3 s | 2 s |\n\n> Falta probar con una tarjeta de verdad.\n\n- [x] pruebas\n- [ ] pago real\n\n${F}\nnpm test\n\nTests 212 passed\n${F}\n\nSi quieres, la publico.`;
const cuts = Array.from({ length: reply.length }, (_, i) => reply.slice(0, i + 1)).filter((t) => !same(t));
check(`una respuesta en ${reply.length} pedazos`, cuts.length === 0, cuts.slice(0, 2));
// Lo que ya estaba no cambia al llegar más. La excepción: con «3» todavía no se sabe si sigue la lista de arriba.
const moved = Array.from({ length: reply.length - 1 }, (_, i) => [splitMarkdown(reply.slice(0, i + 1)), splitMarkdown(reply.slice(0, i + 2))]).filter(([a, b]) => a.slice(0, -1).some((x, i) => x !== b[i])).length;
check("al crecer, los bloques de antes quedan iguales", moved <= 2, moved);

// Mensajes armados al azar con pedazos que se estorban (con semilla: siempre los mismos). Un código que nadie cerró dentro de una lista
// puede traer un renglón vacío de más o de menos: eso no cuenta.
let seed = 1;
const any = (list: string[]) => list[Math.floor(((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32) * list.length)];
const PIECES = ["texto", "**negrita** y `código`", "# Título", "- punto", "1. paso", "2. otro", "- [ ] tarea", "> cita", "| a | b |\n| - | - |\n| 1 | 2 |", F, `${F}js`, `${F}${F}`, "~~~", `${F}a${F} suelto`, `- ${F}`, `> ${F}`, "---", "===", "<div>", "</div>", "<details>", "- ", "- \ttab", "* * *", "[x] suelta", "- a\n- b\n  - c", `1. a\n   ${F}sh\n   ls\n   ${F}`, `${F}js\na\n\nb\n${F}`];
const INDENT = ["", "", "", "", "  ", "   ", "    ", "      ", "\t"], GAPS = ["\n", "\n", "\n\n", "\n\n", "\n\n\n", "\n \n"];
const loose = (html: string) => html.replace(/[\r\n]*<\/code><\/pre>/g, "</code></pre>");
const odd = Array.from({ length: 4000 }, () => Array.from({ length: 2 + (seed % 12) }, () => any(INDENT) + any(PIECES) + any(GAPS)).join("")).filter((t) => loose(whole(t)) !== loose(parts(t)));
check("4,000 mensajes al azar", odd.length === 0, odd.slice(0, 2));

process.exit(bad ? 1 : 0);
