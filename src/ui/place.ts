/**
 * Dónde cabe lo que se abre junto a un control (menús y listas): dentro de la ventana y de lo que recorta a
 * sus padres (la hoja, un panel). Si no cabe hacia su lado, crece hacia el otro; nunca queda cortado. Puro:
 * `node scripts/ui/lugar-test.ts`.
 */
export type Box = { left: number; top: number; right: number; bottom: number };

/** Aire con la orilla, y entre el control y lo que abre (components.css › .pop-menu). */
const EDGE = 8;
const GAP = 6;

/** `x`, `y`: esquina de la lista. `maxH`: alto que cabe, si no cabe entera. */
export function placeBy(host: Box, w: number, h: number, clip: Box, want: { left: number; below: boolean }): { left: number; below: boolean; maxW: number; maxH: number | null } {
  const maxW = Math.max(0, clip.right - clip.left - 2 * EDGE);
  const width = Math.min(w, maxW);
  const lo = clip.left + EDGE;
  const hi = clip.right - EDGE - width;
  let left = want.left;
  // Hacia el otro lado: alineada a la otra orilla del control; si tampoco, corrida hasta caber.
  if (left > hi) left = host.right - width;
  else if (left < lo) left = host.left;
  left = Math.max(lo, Math.min(left, hi));
  const down = clip.bottom - EDGE - host.bottom - GAP;
  const up = host.top - GAP - clip.top - EDGE;
  const fits = want.below ? h <= down : h <= up;
  const below = fits ? want.below : down >= up;
  const room = below ? down : up;
  return { left, below, maxW, maxH: h > room ? Math.max(96, room) : null };
}

/** Lo que recorta a `el`: la ventana y cada padre que esconde o desplaza lo que se sale. */
export function clipOf(el: Element): Box {
  const box: Box = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const s = getComputedStyle(p);
    const r = p.getBoundingClientRect();
    if (s.overflowX !== "visible") {
      box.left = Math.max(box.left, r.left);
      box.right = Math.min(box.right, r.right);
    }
    if (s.overflowY !== "visible") {
      box.top = Math.max(box.top, r.top);
      box.bottom = Math.min(box.bottom, r.bottom);
    }
    if (s.position === "fixed") break;
  }
  return box;
}

/** Acomoda `el` (absoluto dentro de su control). Mide sin contar la animación de entrada. */
export function place(el: HTMLElement, below: boolean) {
  const parent = el.offsetParent;
  if (!(parent instanceof HTMLElement)) return;
  const host = parent.getBoundingClientRect();
  const x0 = host.left + parent.clientLeft;
  const left = x0 + el.offsetLeft;
  const at = placeBy(host, el.offsetWidth, el.offsetHeight, clipOf(el), { left, below });
  if (el.offsetWidth > at.maxW) el.style.maxWidth = `${at.maxW}px`;
  if (at.left !== left) {
    el.style.left = `${at.left - x0}px`;
    el.style.right = "auto";
  }
  if (at.below !== below) {
    el.style.top = at.below ? `calc(100% + ${GAP}px)` : "auto";
    el.style.bottom = at.below ? "auto" : `calc(100% + ${GAP}px)`;
  }
  if (at.maxH !== null) {
    el.style.maxHeight = `${at.maxH}px`;
    el.style.overflowY = "auto";
  }
  // Crece desde el control, quede donde quede.
  el.style.transformOrigin = `${Math.round(host.left + host.width / 2 - at.left)}px ${at.below ? "0" : "100%"}`;
}
