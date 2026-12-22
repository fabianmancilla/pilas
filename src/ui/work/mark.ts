/**
 * Marcar en la conversación lo que buscas, sin tocar lo que React pintó: la CSS Custom Highlight API marca
 * rangos de texto (`::highlight(find)` y `::highlight(find-at)`, work.css). Donde no exista, no se marca nada
 * y el salto sigue funcionando.
 */
import { createContext } from "react";
import { fold } from "./find";

/** El mensaje o paso al que se está saltando: el grupo de pasos que lo tiene se abre (Work.tsx). */
export const SeekContext = createContext<{ itemId: string } | null>(null);

/** Los lugares de `root` donde aparece `query`, aunque lo crucen negritas o código. */
export function rangesOf(root: Element, query: string): Range[] {
  const q = fold(query.trim());
  if (!q) return [];
  // Las etiquetas «Tú» y «Pilas» y las horas no son parte de lo que se dijo.
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) =>
    n instanceof Element ? (n.matches(".who, .tp-t, .turn-cap, .deliver") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP) : NodeFilter.FILTER_ACCEPT,
  );
  const nodes: { node: Text; from: number }[] = [];
  let all = "";
  while (walk.nextNode()) {
    const node = walk.currentNode as Text;
    nodes.push({ node, from: all.length });
    all += node.data;
  }
  const low = fold(all);
  const out: Range[] = [];
  let k = 0;
  /** El nodo que contiene la posición `pos` (`end`: la que cierra un rango puede caer justo al final del suyo). */
  const seat = (pos: number, end: boolean) => {
    while (k + 1 < nodes.length && (end ? nodes[k + 1].from < pos : nodes[k + 1].from <= pos)) k++;
    return nodes[k];
  };
  for (let at = low.indexOf(q); at >= 0; at = low.indexOf(q, at + q.length)) {
    const r = document.createRange();
    const a = seat(at, false);
    r.setStart(a.node, at - a.from);
    const b = seat(at + q.length, true);
    r.setEnd(b.node, at + q.length - b.from);
    out.push(r);
  }
  return out;
}

export function paintFound(all: Range[], current: Range | null) {
  if (typeof Highlight === "undefined" || !CSS.highlights) return;
  if (all.length) CSS.highlights.set("find", new Highlight(...all));
  else CSS.highlights.delete("find");
  if (current) {
    const h = new Highlight(current);
    h.priority = 1;
    CSS.highlights.set("find-at", h);
  } else CSS.highlights.delete("find-at");
}
