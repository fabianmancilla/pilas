/**
 * El foco no se pierde. Cuando lo que lo tenía se quita (cerraste una fila, contestaste, cambiaste de vista), el navegador
 * lo deja en `<body>` y con teclado hay que empezar de nuevo desde arriba. Aquí pasa a lo que quedó en su lugar.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { glide } from "./motion";

/** Copias que se desvanecen y capas que no se usan. */
const SKIP = '.se-va, [inert], [aria-hidden="true"]';
const TAKES = 'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex="0"]';

/** Donde se escribe: ahí las teclas son tuyas. */
export const isField = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || el.matches("textarea, select, input:not([type=checkbox], [type=radio], [type=button], [type=range])"));
/** Lo que hace algo al apretarlo: ahí las teclas son suyas. */
export const isControl = (el: Element) => !!el.closest(TAKES);
/** Hay algo encima que se cierra con Esc (una copia que se está yendo no cuenta). */
const LAYERS = [".pop-menu", ".cal", ".palette-overlay", ".mr-panel", ".outview", ".dictado-pop", "[aria-modal='true']"].map((s) => `${s}:not(.se-va)`).join(", ");
export const busyLayer = () => !!document.querySelector(LAYERS);
/** Le da el foco a algo que no se toca (la vista entera), solo mientras lo tiene: con un `tabindex` fijo, un clic en cualquier
 *  texto se lo daría y el teclado ya no desplazaría lo que lees. */
export function park(el: HTMLElement | null | undefined) {
  if (!el) return;
  el.tabIndex = -1;
  el.addEventListener("blur", () => el.removeAttribute("tabindex"), { once: true });
  el.focus({ preventScroll: true });
}
/** Mientras algo tapa media ventana, lo que quedó atrás (dentro de `until`) no recibe foco ni clics. Devuelve cómo soltarlo. */
export function coverUp(el: HTMLElement | null, until: string): () => void {
  const off: HTMLElement[] = [];
  for (let n = el; n && !n.matches(until); n = n.parentElement)
    for (const s of n.parentElement?.children ?? []) if (s !== n && s instanceof HTMLElement && !s.inert) (s.inert = true), off.push(s);
  return () => off.forEach((s) => (s.inert = false));
}

/** El foco, y el cursor al final de lo que ya estaba escrito: en un campo recién puesto empieza al principio. */
export function give(el: HTMLElement | null | undefined) {
  if (el instanceof HTMLTextAreaElement && !el.selectionEnd) el.setSelectionRange(el.value.length, el.value.length);
  el?.focus({ preventScroll: true });
}

/** Lo primero que toma el foco dentro de algo: lo marcado con `data-first` va antes. Nunca lo que borra: tras «Eliminar», cae en «No». */
function takes(el: Element | null | undefined): HTMLElement | null {
  if (!(el instanceof HTMLElement) || el.closest(SKIP)) return null;
  const all = el.matches(TAKES) ? [el] : [...el.querySelectorAll<HTMLElement>("[data-first]"), ...el.querySelectorAll<HTMLElement>(TAKES)];
  return all.find((x) => !x.matches(".btn--danger, .danger") && !x.closest(SKIP) && x.checkVisibility({ visibilityProperty: true })) ?? null;
}

/** Lo que sigue, lo de antes o lo que lo rodea. */
function near(next: Node | null, prev: Node | null, up: Element | null): HTMLElement | null {
  for (let n = next; n; n = n.nextSibling) {
    const t = n.isConnected && takes(n as Element);
    if (t) return t;
  }
  for (let n = prev; n; n = n.previousSibling) {
    const t = n.isConnected && takes(n as Element);
    if (t) return t;
  }
  for (let i = 0; up && i < 4 && !up.matches(".main, #root, body"); i++, up = up.parentElement) {
    const t = takes(up);
    if (t) return t;
  }
  return null;
}

/** Lo que quedó en lugar de lo que se quitó: lo que entró ahí mismo («Eliminar» → «¿Seguro? No») o, si no entró nada, lo de junto. */
function instead(gone: HTMLElement, records: MutationRecord[]): HTMLElement | null {
  const at = [...records].reverse().find((r) => r.target.isConnected && [...r.removedNodes].some((n) => n === gone || n.contains(gone)));
  if (!at) return null;
  for (const r of records) {
    if (r.target !== at.target) continue;
    for (const n of r.addedNodes) {
      const t = n.isConnected && takes(n as Element);
      if (t) return t;
    }
  }
  return near(at.nextSibling, at.previousSibling, at.target as Element);
}

let held: HTMLElement | null = null;
let mouse = false, clicked: EventTarget | null = null;
/** Tiene el foco por un clic, no porque llegaste a él con el teclado (`:focus-visible` ya no lo dice en cuanto aprietas una tecla). */
export const byMouse = (el: EventTarget | null) => !!el && el === clicked;
/** Lo que tiene el foco; o lo que lo tenía, si solo se apagó un momento (el botón que está haciendo algo). */
export const focused = () => (document.activeElement !== document.body ? (document.activeElement as HTMLElement | null) : held?.isConnected ? held : null);

/** Deshiciste algo con el teclado: el foco vuelve a donde estabas y, si un renglón regresa a la pantalla, pasa a él. */
export function followBack(from: Element | null) {
  if (from instanceof HTMLElement && from.isConnected) give(from);
  const at = document.activeElement;
  const seen = new MutationObserver((records) => {
    const row = records.flatMap((r) => [...r.addedNodes]).flatMap((n) => (n instanceof HTMLElement && n.isConnected ? [n.matches("[data-row]") ? n : n.querySelector("[data-row]")] : [])).find((r) => r && !r.closest(SKIP));
    if (!row) return;
    stop();
    if (document.activeElement === at || document.activeElement === document.body) takes(row)?.focus();
  });
  const stop = () => (seen.disconnect(), clearTimeout(late));
  const late = window.setTimeout(stop, 1500);
  const main = document.querySelector(".main");
  if (main) seen.observe(main, { childList: true, subtree: true });
}

/** Una vez, al arrancar la app. */
export function keepFocus() {
  const on = (e: FocusEvent) => void ((held = e.target as HTMLElement), (clicked = mouse ? held : null));
  const hand = (e: Event) => void (mouse = e.type === "pointerdown");
  const off = (e: FocusEvent) => {
    if (e.relatedTarget) return;
    const el = e.target as HTMLElement;
    // Un clic en un lugar sin foco lo suelta a propósito; que se quite o se apague, no.
    queueMicrotask(() => held === el && el.isConnected && !(el as HTMLButtonElement).disabled && document.hasFocus() && (held = null));
  };
  /** Se apagó con el foco puesto: casi siempre está guardando. Al prenderse lo recupera; si sigue apagado, pasa a lo de al lado. */
  let wait = 0;
  const dimmed = (el: HTMLElement) => {
    clearTimeout(wait);
    const free = () => held === el && [document.body, el].includes(document.activeElement as HTMLElement);
    if (!el.matches(":disabled")) return void (free() && el.focus({ preventScroll: true }));
    wait = window.setTimeout(() => free() && near(el.nextSibling, el.previousSibling, el.parentElement)?.focus({ preventScroll: true }), 900);
  };
  const seen = new MutationObserver((records) => {
    if (held && records.some((r) => r.type === "attributes" && r.target === held)) dimmed(held);
    if (!held || held.isConnected) return;
    const gone = held;
    held = null;
    if (document.activeElement !== document.body || document.querySelector("[aria-modal='true']:not(.se-va)")) return;
    const next = instead(gone, records);
    if (next) give(next);
    else park(document.querySelector<HTMLElement>(".main"));
  });
  document.addEventListener("focusin", on);
  document.addEventListener("focusout", off);
  document.addEventListener("pointerdown", hand, true);
  document.addEventListener("keydown", hand, true);
  seen.observe(document.body, { childList: true, subtree: true, attributeFilter: ["disabled"] });
  return () => {
    clearTimeout(wait);
    document.removeEventListener("focusin", on);
    document.removeEventListener("focusout", off);
    document.removeEventListener("pointerdown", hand, true);
    document.removeEventListener("keydown", hand, true);
    seen.disconnect();
  };
}

/** Lo que pide el foco al abrir una vista, salvo que estés escribiendo en otro lado o haya algo encima. */
export function offerFocus(el: HTMLElement | null | undefined) {
  if (el && !isField(document.activeElement) && !busyLayer()) give(el);
}

/**
 * Un campo que se abre en su lugar (`ref={focusHere}`): toma el foco y la vista se desliza hasta que se ve completo con lo que
 * lo rodea. Con `autoFocus`, WebKit la mueve de golpe un cuadro después.
 */
export function focusHere(el: HTMLElement | null) {
  if (!el) return;
  el.focus({ preventScroll: true });
  (el.parentElement ?? el).scrollIntoView({ block: "nearest", behavior: glide() });
}

/**
 * Un recuadro que se abre en la página (Traer, Enseñar, un conector nuevo, un commit): toma el foco, Esc lo cierra y el foco
 * regresa a lo que lo abrió. Si eso ya no está («Commit» tras el último commit), a lo primero que quedó en su grupo.
 */
export function usePanel(box: RefObject<HTMLElement | null>, onClose: () => void) {
  const [from] = useState(focused);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const now = document.activeElement as HTMLElement | null, back = el.contains(now) ? from : now, group = back?.parentElement;
    if (!el.contains(now)) (el.querySelector<HTMLElement>("[data-first]") ?? el).focus({ preventScroll: true });
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      close.current();
    };
    el.addEventListener("keydown", key);
    return () => {
      el.removeEventListener("keydown", key);
      if (!el.contains(document.activeElement)) return;
      const restore = () => give(back?.isConnected ? back : takes(group));
      restore();
      // Mientras guarda está apagado y no lo acepta: otra vez cuando acabe este cambio.
      queueMicrotask(() => !el.isConnected && restore());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/**
 * Una lista de renglones con una sola parada de Tab: ↑/↓ (o J/K), Inicio y Fin van de uno a otro. `sel` es lo que abre cada
 * renglón; los demás controles de un renglón entran a la vuelta de Tab solo en el que tiene el foco.
 */
export function useRows(box: RefObject<HTMLElement | null>, sel: string) {
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let now: HTMLElement | null = null;
    const settle = () => {
      const all = [...el.querySelectorAll<HTMLElement>(sel)];
      if (!now || !all.includes(now)) now = all.find((x) => x.contains(document.activeElement)) ?? all[0] ?? null;
      for (const x of all) {
        const row = x.closest("[data-row]");
        for (const c of [x, ...(row?.querySelectorAll<HTMLElement>("button, input, [tabindex]") ?? [])]) if (c.tabIndex !== (x === now ? 0 : -1)) c.tabIndex = x === now ? 0 : -1;
      }
    };
    settle();
    const seen = new MutationObserver(settle);
    seen.observe(el, { childList: true, subtree: true });
    const on = (e: FocusEvent) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>("[data-row]")?.querySelector<HTMLElement>(sel);
      if (row && row !== now) (now = row), settle();
    };
    el.addEventListener("focusin", on);
    return () => {
      seen.disconnect();
      el.removeEventListener("focusin", on);
    };
  }, [box, sel]);
  return (e: KeyboardEvent<HTMLElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || !(e.target as HTMLElement).matches(sel)) return;
    const step = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[e.key];
    if (!step && e.key !== "Home" && e.key !== "End") return;
    const all = [...(box.current?.querySelectorAll<HTMLElement>(sel) ?? [])];
    const to = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : all.indexOf(e.target as HTMLElement) + step!;
    if (!all[to]) return;
    e.preventDefault();
    all[to].focus();
  };
}
