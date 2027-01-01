/**
 * Movimiento (docs/DESIGN.md › Movimiento): duraciones y curvas iguales a los tokens de CSS. Las cosas viajan de
 * donde estaban a donde quedan. Con «Reducido» (o «reducir animaciones» del sistema) no hay desplazamientos: solo
 * cambios de estado.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { isStill } from "./look";

export const EASE_OUT = "cubic-bezier(0.2, 0.8, 0.2, 1)";
export const EASE_IN = "cubic-bezier(0.4, 0, 1, 1)";
/** Para lo que crece empujando a lo demás: arranca suave (con EASE_OUT, el primer cuadro ya brinca). */
const EASE_GROW = "cubic-bezier(0.3, 0, 0.2, 1)";

/** «Movimiento: Reducido» en Ajustes o «Reducir animaciones» del sistema (se lee cada vez: puede cambiar con Pilas abierta). */
export const reducedMotion = isStill;

/** Vuelve a correr una animación de CSS quitando y poniendo su clase. */
export function replay(el: Element | null | undefined, cls: string) {
  if (!el) return;
  el.classList.remove(cls);
  void (el as HTMLElement).offsetWidth;
  el.classList.add(cls);
}

/** Cómo se desplaza una vista que Pilas mueve: con «Reducido», de una vez. */
export const glide = (): ScrollBehavior => (reducedMotion() ? "auto" : "smooth");

/** Un contador que cambia da un brinco corto para que se note (no al aparecer). */
export function useBump<T extends HTMLElement>(value: unknown): RefObject<T | null> {
  const ref = useRef<T>(null);
  const prev = useRef(value);
  useEffect(() => {
    if (prev.current === value) return;
    prev.current = value;
    if (!reducedMotion()) replay(ref.current, "bump");
  }, [value]);
  return ref;
}

/**
 * Listas que se reacomodan (FLIP): cada hijo con `data-flip="<clave>"` se desliza de donde estaba a donde
 * quedó; lo nuevo entra desde arriba y se resalta. `deps` = lo que cambia el orden. Las posiciones se miden
 * dentro del contenedor: si te desplazaste entre un cambio y otro, eso no cuenta como movimiento.
 */
export function useFlip(container: RefObject<HTMLElement | null>, deps: unknown[], /** Ya cargó: lo que aparece al llenarse la lista no es nuevo. */ ready = true) {
  const last = useRef<Map<string, number> | null>(null);
  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const els = [...root.querySelectorAll<HTMLElement>("[data-flip]")];
    const zero = root.getBoundingClientRect().top - root.scrollTop;
    const now = new Map(els.map((el) => [el.dataset.flip!, el.getBoundingClientRect().top - zero]));
    const prev = last.current;
    last.current = ready ? now : null;
    if (!prev || reducedMotion()) return;
    for (const el of els) {
      const was = prev.get(el.dataset.flip!);
      if (was == null) {
        el.animate([{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "none" }], { duration: 280, easing: EASE_OUT });
        replay(el, "flash-bg");
        continue;
      }
      const dy = was - now.get(el.dataset.flip!)!;
      if (Math.abs(dy) > 1) el.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 420, easing: EASE_OUT });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/** Abre o cierra una lista animando su alto (plegar Proyectos). */
export async function collapse(el: HTMLElement, open: boolean) {
  if (reducedMotion()) return;
  el.style.overflow = "hidden";
  const h = el.scrollHeight;
  const frames = open ? [{ height: "0px", opacity: 0 }, { height: `${h}px`, opacity: 1 }] : [{ height: `${h}px`, opacity: 1 }, { height: "0px", opacity: 0 }];
  await el.animate(frames, { duration: open ? 260 : 200, easing: open ? EASE_OUT : EASE_IN }).finished.catch(() => undefined);
  el.style.overflow = "";
}

/** Avisa a la conversación que algo suyo crece durante `ms`: si seguía el final, lo sigue mientras crece (chat.tsx). */
export const GROWS = "pilas:crece";
export const growing = (el: Element | null | undefined, ms: number) => void el?.dispatchEvent(new CustomEvent(GROWS, { bubbles: true, detail: ms }));

/** Una tarjeta que cambia de alto porque cambió `key` (un agente entregó) crece o se encoge hasta su lugar, y lo de
 *  abajo se desliza con ella; con `enter`, también al aparecer. Lo que cambia sin cambiar `key` se acomoda solo. */
export function useSmoothHeight(ref: RefObject<HTMLElement | null>, key: string, enter = false) {
  const last = useRef<{ key: string | null; h: number; run: Animation | null } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const was = (last.current ??= { key: enter ? null : key, h: 0, run: null });
    if (was.run) {
      if (was.key === key) return;
      // Cambió a medio camino: sigue desde donde va.
      was.h = el.offsetHeight;
      was.run.cancel();
      was.run = null;
      el.style.overflow = "";
    }
    const from = was.h;
    const to = (was.h = el.offsetHeight);
    const same = was.key === key;
    const born = was.key === null;
    was.key = key;
    if (same || Math.abs(from - to) < 4 || reducedMotion()) return;
    el.style.overflow = "hidden";
    growing(el, 320);
    const run = (was.run = el.animate([{ height: `${from}px`, ...(born && { paddingBlock: "0px", opacity: 0 }) }, { height: `${to}px` }], { duration: 280, easing: EASE_GROW }));
    void run.finished
      .catch(() => undefined)
      .then(() => {
        if (was.run !== run) return;
        was.run = null;
        was.h = el.offsetHeight;
        el.style.overflow = "";
      });
  });
}

/**
 * Un solo marcador que viaja a lo elegido (menú, pestañas, selector, índice): el `<i className="ind">` que es
 * hijo directo de `box` toma el lugar y el tamaño de lo que cumple `selector`. `box` va con `position: relative`.
 * La primera vez, o si no había nada elegido, aparece en su lugar sin recorrer la lista.
 */
export function useMarker(box: RefObject<HTMLElement | null>, selector: string) {
  const place = useRef((_: boolean) => undefined as void);
  place.current = (travel) => {
    const root = box.current;
    const ind = root?.querySelector<HTMLElement>(":scope > .ind");
    if (!root || !ind) return;
    const el = root.querySelector<HTMLElement>(selector);
    if (!el?.offsetParent) {
      ind.classList.remove("is-set");
      return;
    }
    // Posición de acomodo, no la de pantalla: una fila que todavía se desliza ya tiene su lugar.
    let x = 0;
    let y = 0;
    for (let n: HTMLElement | null = el; n && n !== root; n = n.offsetParent as HTMLElement | null) {
      x += n.offsetLeft;
      y += n.offsetTop;
    }
    const jump = !travel || !ind.classList.contains("is-set");
    if (jump) ind.style.transition = "none";
    ind.style.width = `${el.offsetWidth}px`;
    ind.style.height = `${el.offsetHeight}px`;
    ind.style.transform = `translate(${x}px, ${y}px)`;
    ind.classList.add("is-set");
    if (jump) {
      void ind.offsetWidth;
      ind.style.transition = "";
    }
  };
  useLayoutEffect(() => place.current(true));
  // Lo de adentro creció o llegó la letra: el marcador se acomoda sin viajar.
  useEffect(() => {
    const root = box.current;
    if (!root) return;
    let first = true;
    const ro = new ResizeObserver(() => {
      if (first) first = false;
      else place.current(false);
    });
    for (const c of [root, ...root.children]) if (!c.classList.contains("ind")) ro.observe(c);
    return () => ro.disconnect();
  }, [box]);
}

// ── Crecer desde donde lo tocaste ─────────────────────────────────────────────

let hit: { rect: DOMRect; at: number } | null = null;
if (typeof document !== "undefined")
  document.addEventListener(
    "click",
    (e) => {
      const el = (e.target as Element | null)?.closest?.("[data-grow]");
      hit = el ? { rect: (el.querySelector("[data-grow-from]") ?? el).getBoundingClientRect(), at: performance.now() } : null;
    },
    true,
  );

/** Lo que se abre nace en lo que tocaste (`data-grow`: una miniatura, el panel de al lado) y crece hasta su lugar. */
export function useGrow(ref: RefObject<HTMLElement | null>, when = true) {
  useLayoutEffect(() => {
    const el = ref.current;
    const from = hit;
    hit = null;
    if (!when || !el || !from || performance.now() - from.at > 600 || reducedMotion()) return;
    const b = el.getBoundingClientRect();
    if (!b.width || !b.height || !from.rect.width) return;
    el.animate(
      [
        { transformOrigin: "0 0", transform: `translate(${from.rect.left - b.left}px, ${from.rect.top - b.top}px) scale(${from.rect.width / b.width}, ${from.rect.height / b.height})`, opacity: 0.35 },
        { transformOrigin: "0 0", transform: "none", opacity: 1 },
      ],
      { duration: 430, easing: EASE_OUT },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** Pilas te lleva a algo de la conversación (la pregunta, el permiso, lo que entregó): ahí se queda hasta que tú la muevas (chat.tsx). */
export const BRINGS = "pilas:lleva";
export function bring(el: Element, block: ScrollLogicalPosition = "center") {
  el.dispatchEvent(new CustomEvent(BRINGS, { bubbles: true }));
  // Lo que no cabe entero arriba de la caja se enseña desde su inicio.
  const view = el.closest(".conv-scroll"), s = view && getComputedStyle(view);
  const room = view && s ? view.clientHeight - parseFloat(s.scrollPaddingTop) - parseFloat(s.scrollPaddingBottom) : Infinity;
  el.scrollIntoView({ block: el.getBoundingClientRect().height > room ? "start" : block, behavior: glide() });
}
// ── Irse empañándose, como el vidrio ──────────────────────────────────────────

/** Al desmontarse deja una copia que se empaña y se apaga (130 ms). La copia no recibe clics. */
export function useFogOut(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    return () => {
      if (reducedMotion() || !el.isConnected) return;
      const r = el.getBoundingClientRect();
      const ghost = el.cloneNode(true) as HTMLElement;
      ghost.querySelectorAll("iframe, video").forEach((x) => x.remove());
      for (const x of [ghost, ...ghost.querySelectorAll("[id]")]) x.removeAttribute("id");
      ghost.inert = true;
      ghost.setAttribute("aria-hidden", "true");
      ghost.classList.add("se-va");
      Object.assign(ghost.style, { position: "fixed", inset: "auto", left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, margin: "0", animation: "none", pointerEvents: "none" });
      // En modo estricto React monta, desmonta y vuelve a montar: si sigue ahí, no se fue.
      queueMicrotask(() => {
        if (el.isConnected) return;
        document.body.append(ghost);
        ghost.animate([{ opacity: 1, filter: "blur(0px)" }, { opacity: 0, filter: "blur(7px)" }], { duration: 130, easing: EASE_IN, fill: "forwards" });
        setTimeout(() => ghost.remove(), 130);
      });
    };
  }, [ref]);
}

// ── Tu mensaje sale de la caja y llega a su lugar ─────────────────────────────

/** `from`: la conversación de donde sale (puede haber dos al lado). */
let launch: { rect: DOMRect; at: number; last: Element | null; from: ParentNode } | null = null;
const lastMine = (from: ParentNode) => [...from.querySelectorAll(".conv-col .me")].pop() ?? null;
/** Al mandar: de dónde sale. */
export function launchFrom(box: Element | null | undefined) {
  if (!box) return;
  const from = box.closest(".pane") ?? document;
  launch = { rect: box.getBoundingClientRect(), at: performance.now(), last: lastMine(from), from };
}
/** Tras acomodar la conversación: si ya está tu mensaje, llega desde la caja. */
export function landMessage() {
  if (!launch) return;
  if (performance.now() - launch.at > 4000) return void (launch = null);
  const me = lastMine(launch.from);
  if (!me || me === launch.last) return;
  const { rect } = launch;
  launch = null;
  if (reducedMotion()) return;
  const b = me.getBoundingClientRect();
  (me as HTMLElement).style.animation = "none";
  me.animate([{ transform: `translate(${Math.min(0, rect.left - b.left) / 3}px, ${rect.top - b.top}px)`, opacity: 0.4 }, { transform: "none", opacity: 1 }], { duration: 430, easing: EASE_OUT });
}
