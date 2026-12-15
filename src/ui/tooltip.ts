/**
 * Ayudas emergentes propias (docs/UX-INICIO-Y-NAVEGACION.md §4.7 › Ayudas): aparecen a los 450 ms, con su
 * atajo (`data-kbd`), en lugar del `title` del sistema. Se instalan una vez para toda la ventana y usan
 * el `title` de siempre: al pasar encima se guarda aparte y al salir se devuelve (React sigue siendo el
 * dueño del atributo). Lo que ya se lee completo (una fila con su nombre entero) no muestra ayuda.
 * Un texto cortado con «…» que no trae `title` (un nombre largo de proyecto, una ruta, un comando) dice
 * su texto completo igual: así ninguna elipsis esconde nada, sin poner un `title` en cada lugar.
 */
import { kbd as keyLabel } from "./keys";

const DELAY = 450;

export function installTooltips(): () => void {
  const tip = document.createElement("div");
  tip.className = "tip";
  tip.setAttribute("role", "tooltip");
  document.body.appendChild(tip);
  // La revisión de responsividad (scripts/ui/responsivo) sabe así que las elipsis ya dicen su texto.
  document.documentElement.dataset.tipAuto = "1";
  let timer = 0;
  let current: Element | null = null;
  let held: { el: Element; title: string } | null = null;

  /** El `title` se guarda mientras dura la ayuda (si no, Windows pinta la suya encima). */
  const hold = (el: Element) => {
    const title = el.getAttribute("title");
    if (title === null) return (el as HTMLElement).dataset?.tip ?? el.textContent?.replace(/\s+/g, " ").trim() ?? "";
    el.removeAttribute("title");
    held = { el, title };
    if (title && !el.hasAttribute("aria-label") && !el.textContent?.trim()) el.setAttribute("aria-label", title);
    return title;
  };
  const giveBack = () => {
    if (held && !held.el.hasAttribute("title")) held.el.setAttribute("title", held.title);
    held = null;
  };
  const overflows = (el: Element) => el.scrollWidth > el.clientWidth + 1;
  /** El texto cortado con «…» bajo el puntero (o un poco más arriba). */
  const cut = (start: Element | null): Element | null => {
    for (let el = start, i = 0; el && i < 4; el = el.parentElement, i++) {
      if (getComputedStyle(el).textOverflow === "ellipsis" && overflows(el) && el.textContent?.trim()) return el;
    }
    return null;
  };
  /** ¿Hace falta? En la barra de íconos siempre; donde el texto ya se ve completo, no. */
  const wanted = (el: Element, text: string) => {
    if ((el as HTMLElement).dataset?.kbd) return true;
    if (el.matches(".nav-link")) return !!el.closest(".app.rail") || overflows(el.querySelector(".label") ?? el);
    const inner = el.querySelector(":scope > .label, :scope > .now-t, :scope > .tag-text");
    if (inner && inner.textContent?.trim() === text) return overflows(inner);
    if (el.textContent?.replace(/\s+/g, " ").trim() === text) return overflows(el);
    return true;
  };
  const hide = () => {
    clearTimeout(timer);
    tip.classList.remove("show");
    if (current) giveBack();
    current = null;
  };
  const show = (el: Element, text: string) => {
    if (!el.isConnected || !text || !wanted(el, text)) return;
    tip.textContent = text;
    const kbd = (el as HTMLElement).dataset?.kbd;
    if (kbd) {
      const k = document.createElement("kbd");
      k.textContent = keyLabel(kbd);
      tip.appendChild(k);
    }
    const side = el.matches(".edge-handle.r") ? "left" : el.closest(".nav-panel") || el.matches(".edge-handle.l") ? "right" : "top";
    tip.className = `tip ${side}`;
    const r = el.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    let x: number;
    let y: number;
    if (side === "right") {
      x = r.right + 8;
      y = r.top + r.height / 2 - t.height / 2;
    } else if (side === "left") {
      x = r.left - t.width - 8;
      y = r.top + r.height / 2 - t.height / 2;
    } else {
      x = Math.max(6, Math.min(innerWidth - t.width - 6, r.left + r.width / 2 - t.width / 2));
      y = r.top - t.height - 8;
      if (y < 6) {
        y = r.bottom + 8;
        tip.classList.replace("top", "below");
      }
    }
    tip.style.left = `${x}px`;
    tip.style.top = `${Math.max(6, y)}px`;
    void tip.offsetWidth;
    tip.classList.add("show");
  };
  const begin = (el: Element, now: boolean) => {
    hide();
    current = el;
    const text = hold(el);
    if (now) show(el, text);
    else timer = window.setTimeout(() => current === el && show(el, text), DELAY);
  };

  const onOver = (e: PointerEvent) => {
    const target = e.target as Element | null;
    // Lo que ya trae su ayuda manda; si nada la trae, la de un texto cortado.
    const el = target?.closest?.("[title], [data-tip]") ?? cut(target);
    if (el === current) return;
    if (!el) return hide();
    begin(el, false);
  };
  const onFocus = (e: FocusEvent) => {
    const el = (e.target as Element | null)?.closest?.("[title], [data-tip]");
    if (el && el.matches(":focus-visible")) begin(el, true);
  };
  const onLeaveWindow = (e: PointerEvent) => {
    if (!e.relatedTarget) hide();
  };
  /** Solo si se movió lo que la ayuda señala (una lista que corre sola en otro lado no la apaga). */
  const onScroll = (e: Event) => {
    const t = e.target;
    if (current && (t === document || (t instanceof Node && t.contains(current)))) hide();
  };
  document.addEventListener("pointerover", onOver);
  document.addEventListener("pointerout", onLeaveWindow);
  document.addEventListener("pointerdown", hide, true);
  document.addEventListener("keydown", hide, true);
  document.addEventListener("focusin", onFocus);
  document.addEventListener("focusout", hide);
  window.addEventListener("scroll", onScroll, true);
  window.addEventListener("blur", hide);
  return () => {
    hide();
    document.removeEventListener("pointerover", onOver);
    document.removeEventListener("pointerout", onLeaveWindow);
    document.removeEventListener("pointerdown", hide, true);
    document.removeEventListener("keydown", hide, true);
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("focusout", hide);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("blur", hide);
    tip.remove();
    delete document.documentElement.dataset.tipAuto;
  };
}
