/**
 * Código con color. Cada lenguaje llega del disco con su primer bloque: abrir una conversación no carga los 37. Los nombres,
 * los alias y los colores son los mismos que trayéndolos todos (scripts/ui/resaltado-test.ts).
 */
import { createElement, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { createLowlight, type LanguageFn } from "lowlight";

export const LANGUAGES: Record<string, () => Promise<{ default: LanguageFn }>> = {
  arduino: () => import("highlight.js/lib/languages/arduino"),
  bash: () => import("highlight.js/lib/languages/bash"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  css: () => import("highlight.js/lib/languages/css"),
  diff: () => import("highlight.js/lib/languages/diff"),
  go: () => import("highlight.js/lib/languages/go"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  less: () => import("highlight.js/lib/languages/less"),
  lua: () => import("highlight.js/lib/languages/lua"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"),
  perl: () => import("highlight.js/lib/languages/perl"),
  php: () => import("highlight.js/lib/languages/php"),
  "php-template": () => import("highlight.js/lib/languages/php-template"),
  plaintext: () => import("highlight.js/lib/languages/plaintext"),
  python: () => import("highlight.js/lib/languages/python"),
  "python-repl": () => import("highlight.js/lib/languages/python-repl"),
  r: () => import("highlight.js/lib/languages/r"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  rust: () => import("highlight.js/lib/languages/rust"),
  scss: () => import("highlight.js/lib/languages/scss"),
  shell: () => import("highlight.js/lib/languages/shell"),
  sql: () => import("highlight.js/lib/languages/sql"),
  swift: () => import("highlight.js/lib/languages/swift"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  vbnet: () => import("highlight.js/lib/languages/vbnet"),
  wasm: () => import("highlight.js/lib/languages/wasm"),
  xml: () => import("highlight.js/lib/languages/xml"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
};
/** Los otros nombres de cada uno. */
const ALSO: Record<string, string> = {
  arduino: "ino",
  bash: "sh zsh",
  c: "h",
  cpp: "cc c++ h++ hpp hh hxx cxx",
  csharp: "cs c#",
  diff: "patch",
  go: "golang",
  graphql: "gql",
  ini: "toml",
  java: "jsp",
  javascript: "js jsx mjs cjs",
  json: "jsonc json5",
  kotlin: "kt kts ktm ktx",
  lua: "pluto",
  makefile: "mk mak make",
  markdown: "md mkdown mkd",
  objectivec: "mm objc obj-c obj-c++ objective-c++",
  perl: "pl pm",
  plaintext: "text txt",
  python: "py gyp ipython",
  "python-repl": "pycon",
  ruby: "rb gemspec podspec thor irb",
  rust: "rs",
  shell: "console shellsession",
  typescript: "ts tsx mts cts",
  vbnet: "vb",
  xml: "html xhtml rss atom xjb xsd xsl plist wsf svg",
  yaml: "yml",
};
/** Los que llevan otro adentro: `<style>` en HTML, una plantilla de CSS en JavaScript. */
const INSIDE: Record<string, string> = { javascript: "xml css graphql", typescript: "xml css graphql", xml: "css javascript", markdown: "xml", "php-template": "xml php", "python-repl": "python", shell: "bash", yaml: "ruby" };

const names = new Map(Object.keys(LANGUAGES).flatMap((l) => [l, ...(ALSO[l]?.split(" ") ?? [])].map((n) => [n, l])));
/** El lenguaje de «ts», «html», «sh»…; `undefined` si no se conoce. */
export const languageOf = (name?: string) => names.get((name ?? "").toLowerCase());

const low = createLowlight();
const asked = new Set<string>();
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

/** Un lenguaje con los que lleva adentro. */
function family(l: string): string[] {
  const all = new Set([l]);
  for (const x of all) INSIDE[x]?.split(" ").forEach((y) => all.add(y));
  return [...all];
}
const ready = (l: string) => family(l).every((x) => low.registered(x));
export async function loadLanguage(l: string) {
  if (asked.has(l)) return;
  asked.add(l);
  await Promise.all(family(l).map((x) => low.registered(x) || LANGUAGES[x]().then((m) => low.register(x, m.default))));
  listeners.forEach((f) => f());
}

type Node = { type: string; value?: string; properties?: { className?: string[] }; children?: Node[] };
const paint = (n: Node, i: number): ReactNode => (n.type === "text" ? n.value : createElement("span", { key: i, className: n.properties?.className?.join(" ") }, n.children?.map(paint)));
export const colored = (code: string, l: string): ReactNode => (low.highlight(l, code).children as Node[]).map(paint);

/** El código ya con color; mientras llega su lenguaje, tal cual. */
export function useColored(code: string, l?: string): ReactNode {
  const on = useSyncExternalStore(subscribe, () => !!l && ready(l));
  if (l && !on) void loadLanguage(l).catch(() => undefined);
  return useMemo(() => (l && on ? colored(code, l) : code), [code, l, on]);
}
