// El código sale con los mismos colores que con los 37 lenguajes cargados desde el principio (src/components/highlight.ts).
// node scripts/ui/resaltado-test.ts
import { registerHooks } from "node:module";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import hljs from "highlight.js/lib/core";
import { common, createLowlight } from "lowlight";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { colored, languageOf, LANGUAGES, loadLanguage } = await import("../../src/components/highlight.ts");

let bad = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(extra)}`}`);
};
const all = createLowlight(Object.fromEntries(await Promise.all(Object.entries(LANGUAGES).map(async ([l, load]) => [l, (await load()).default]))));
const code: Record<string, string> = {
  bash: 'for f in *.ts; do echo "$f"; done # fin\nexport A=1',
  css: ".a:hover { color: #fff; margin: 0 auto }\n@media (min-width: 10px) { b { top: 1px } }",
  diff: "@@ -1 +1 @@\n-uno\n+dos",
  html: '<style>.a { color: red }</style>\n<script>const a = `x${1}`; // hola</script>\n<p class="b">Hola</p>',
  javascript: "const x = css`a { color: red }`;\nconst q = gql`{ a { b } }`;\nexport default () => <b className='c'>{x}</b>;",
  json: '{ "a": [1, true, null, "b"] }',
  markdown: "# Hola\n\n<b>uno</b> y **dos** `tres`\n\n- [x](https://a.mx)",
  "php-template": "<p><?php echo $a; ?></p>",
  "python-repl": ">>> print(1 + 2)\n3",
  python: "def f(a: int) -> str:\n    return f'{a}' # listo",
  shell: "$ npm test\nok",
  sql: "SELECT a, count(*) FROM b WHERE c = 'd' GROUP BY 1;",
  typescript: "type A = { b: string };\nasync function f<T>(x: T): Promise<A> { return { b: `${x}` }; }",
  yaml: "a:\n  - b: 1 # uno\n  - '<%= x %>'",
};
const text = (l: string) => code[l] ?? "if (a == 1) { return \"b\"; } // c\nfn main() 0x1F 'd' true nil";
const known = Object.keys(common);
check(`los ${known.length} lenguajes de siempre`, known.every((l) => LANGUAGES[l]) && Object.keys(LANGUAGES).length === known.length, known.filter((l) => !LANGUAGES[l]));
const alias = known.flatMap((l) => (common[l](hljs).aliases ?? []).map((a) => [a, l] as const));
check(`sus ${alias.length} alias`, alias.every(([a, l]) => languageOf(a) === l && languageOf(a.toUpperCase()) === l), alias.filter(([a, l]) => languageOf(a) !== l));
check("uno que no existe se queda sin color", languageOf("klingon") === undefined && languageOf("") === undefined);
// En el orden en que llegarían, cada uno con lo que lleva adentro.
const html = (n: unknown) => renderToStaticMarkup(h("code", null, n as never));
type Node = { type: string; value?: string; properties?: { className?: string[] }; children?: Node[] };
const want = (n: Node, i: number): unknown => (n.type === "text" ? n.value : h("span", { key: i, className: n.properties?.className?.join(" ") }, n.children?.map(want) as never));
const off: string[] = [];
for (const l of [...Object.keys(code), ...known]) {
  const name = languageOf(l)!;
  await loadLanguage(name);
  if (html(colored(text(l), name)) !== html((all.highlight(l, text(l)).children as Node[]).map(want))) off.push(l);
}
check("los mismos colores en todos", off.length === 0, off);
check("con color de verdad", /hljs-keyword/.test(html(colored(code.typescript, "typescript"))) && /hljs-attribute/.test(html(colored(code.html, "xml"))), html(colored(code.html, "xml")));

process.exit(bad ? 1 : 0);
