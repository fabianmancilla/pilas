// Mencionar archivos con @ y comentar una línea (src/work/at.ts).
// node scripts/ui/arroba-test.ts
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { atQuery, insertAt, lineComment, rankFiles, takeOut } = await import("../../src/work/at.ts");
const { appendTo } = await import("../../src/work/vistaAsk.ts");

let bad = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(got)}`}`);
};
const q = (t: string, caret = t.length) => atQuery(t, caret)?.q ?? null;

check("al escribir @", q("mira @"), "");
check("y lo que sigue", q("mira @src/vi"), "src/vi");
check("al empezar el mensaje, en otro renglón y entre paréntesis", [q("@a"), q("x\n@b"), q("(@c")], ["a", "b", "c"]);
check("un correo no", q("ana@empresa.ai"), null);
check("con espacio ya terminó", q("@a.ts y"), null);
check("cuenta dónde está el cursor, no el final", q("@ab luego", 2), "a");

const put = (t: string, path: string, caret = t.length) => {
  const r = insertAt(t, atQuery(t, caret)!, path);
  return `${r.text.slice(0, r.caret)}|${r.text.slice(r.caret)}`;
};
check("cambia lo escrito por la ruta", put("mira @con", "src/conciliar.ts"), "mira @src/conciliar.ts |");
check("a media frase no duplica el espacio", put("mira @con y dime", "a.ts", 9), "mira @a.ts |y dime");
check("con espacios va entre comillas", put("@not", "notas del cliente.md"), '@"notas del cliente.md" |');

const files = ["README.md", "docs/lotes.md", "src/lotes/conciliar-lote.ts", "src/lotes/index.ts", "src/bancos/Análisis.ts", "src/lote.ts"];
check("por el nombre antes que por la carpeta", rankFiles(files, "lote").slice(0, 4), ["src/lote.ts", "docs/lotes.md", "src/lotes/", "src/lotes/conciliar-lote.ts"]);
check("sin acentos ni mayúsculas", rankFiles(files, "analisis"), ["src/bancos/Análisis.ts"]);
check("letras salteadas", rankFiles(files, "conlote"), ["src/lotes/conciliar-lote.ts"]);
check("con la ruta, también en Windows", rankFiles(files, "lotes\\ind"), ["src/lotes/index.ts"]);
check("sin escribir: lo que cambió la tarea y luego lo de arriba", rankFiles(files, "", ["src/lotes/index.ts", "borrado.ts"], 3), ["src/lotes/index.ts", "README.md", "docs/lotes.md"]);
check("lo que no existe no sale", rankFiles(files, "zzz"), []);

const a = lineComment("src/a.ts", 12, false, "  const  x = 1;", " usa el de opciones ");
check("comentario de una línea", a, "En @src/a.ts, línea 12 («const x = 1;»): usa el de opciones");
check("de una que quitó", lineComment("mis notas/a.md", 3, true, "", "regrésala"), 'En @"mis notas/a.md", la línea 3 de antes, que quitaste: regrésala');
const both = appendTo(appendTo("Además:", a), "otra cosa");
check("se suma a lo que escribías y se puede quitar", takeOut(both, a), "Además:\notra cosa");
check("si iba solo, la caja queda vacía", takeOut(appendTo("", a), a), "");

if (bad) process.exit(1);
