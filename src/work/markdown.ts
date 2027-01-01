/**
 * Un mensaje en bloques que no dependen uno del otro: mientras llega, solo se vuelve a leer el último (components/Markdown.tsx).
 * El HTML es el mismo que leyéndolo entero: scripts/ui/markdown-test.ts.
 */

/** Referencias, notas al pie (`[x]: …`) y HTML que puede llevar renglones en blanco: ahí un bloque depende de otro. */
const WHOLE = /\]:|^ {0,3}<(?:[!?]|pre|script|style|textarea)/i;
const EMPTY = /^[ \t\r]*$/;
const ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?=\s|$)/;
const RULE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const CLOSE = /^ {0,3}(`{3,}|~{3,})\s*$/;

/**
 * Se corta después de un renglón en blanco, cuando lo que sigue empieza en la orilla y no es otro punto de la misma lista. Solo se
 * lleva la cuenta del código que empieza en la orilla: el de una lista o una cita se cierra con ella. Si no es seguro de quién es una
 * cerca, lo que falta va entero (y todo, si más abajo puede haber una referencia): cuesta lo de antes, pero sale igual.
 */
export function splitMarkdown(text: string): string[] {
  const out: string[] = [];
  let from = 0;
  let fence = ""; // la que abrió el código de la orilla
  let inside = 0; // dónde empieza el texto del punto abierto; 0, si no hay lista
  let any = false;
  let blank = false;
  let html = false;
  let deep = false; // lo último fue código con sangría
  let unsure = false;
  for (let i = 0, end = 0; i < text.length; i = end + 1) {
    end = text.indexOf("\n", i);
    if (end < 0) end = text.length;
    const line = text.slice(i, end);
    if (fence) {
      const c = CLOSE.exec(line)?.[1];
      if (c && c[0] === fence[0] && c.length >= fence.length) fence = "";
      continue;
    }
    if (EMPTY.test(line)) {
      blank = any;
      html = false;
      continue;
    }
    if (WHOLE.test(line)) return [text];
    const space = /^[ \t]*/.exec(line)![0];
    const indent = space.includes("\t") ? Math.max(4, space.length) : space.length;
    const item = RULE.test(line) ? undefined : ITEM.exec(line)?.[0];
    if (blank && !indent && !(item && (inside || deep))) {
      out.push(text.slice(from, i).replace(/\r?\n$/, "")); // sin su último salto: así se cierra igual que cuando algo le sigue
      from = i;
      inside = 0;
      unsure = false;
    }
    const opens = FENCE.exec(line)?.[1];
    if (opens && (html || (unsure && inside && indent))) return text.includes("]:", from) ? [text] : [...out, text.slice(from)];
    if (inside && indent >= inside) {
      // Sigue en su punto.
    } else if (opens) {
      fence = opens;
      inside = 0;
    } else if (item) {
      const gap = /^ +(?=\S)/.exec(line.slice(item.length))?.[0].length ?? 0;
      const midway = !inside && !blank && i > from && /\d/.test(item) && !/\b1\D/.test(item);
      unsure ||= html || deep || midway || !gap;
      inside = item.length + (gap > 4 ? 1 : gap || 1);
    } else if (inside) unsure = true;
    deep = !inside && indent > 3;
    html ||= /^ {0,3}<\/?[a-z]/i.test(line);
    blank = false;
    any = true;
  }
  out.push(text.slice(from));
  return out;
}
