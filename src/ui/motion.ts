/**
 * Movimiento (docs/DESIGN.md › Movimiento). Tres reglas:
 *  1. Solo se animan `transform` y `opacity`: el acomodo queda listo desde el primer cuadro y lo que se ve viaja hasta él.
 *  2. Los tiempos y las curvas viven en tokens.css (`--t-*`, `--ease-*`); aquí se leen, no se copian.
 *  3. Con «Reducido» (o «reducir animaciones» del sistema) no hay desplazamientos: solo cambios de estado.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { flushSync } from "react-dom";
import { isStill } from "./look";

export type Time = "press" | "quick" | "out" | "move" | "panel" | "travel" | "emph" | "slow";
export type Curve = "out" | "in" | "spring" | "travel" | "panel";
const read = new Map<string, string>();
function token(name: string): string {
  let v = read.get(name);
  if (v === undefined) read.set(name, (v = getComputedStyle(document.documentElement).getPropertyValue(name).trim()));
  return v;
}
/** Un tiempo de tokens.css, en ms. */
export const ms = (t: Time) => {
  const v = token(`--t-${t}`);
  return parseFloat(v) * (v.endsWith("ms") ? 1 : 1000) || 0;
};
/** Una curva de tokens.css, para `el.animate`. */
export const ease = (c: Curve) => token(`--ease-${c}`) || "ease";
/** Los tiempos de una animación: `play("travel", "travel")`. */
const play = (t: Time, c: Curve): KeyframeAnimationOptions => ({ duration: ms(t), easing: ease(c) });
/** Qué parte del camino lleva una animación (de 0 a 1) a los tantos ms; ya terminada, 1. */
function course(t: Time, c: Curve) {
  const o = play(t, c);
  const a = new Animation(new KeyframeEffect(null, null, o));
  return { end: o.duration as number, at: (now: number) => ((a.currentTime = now), a.effect!.getComputedTiming().progress ?? 1) };
}

/** Algo se mueve durante `ms` sin que cambie el documento: el vidrio lo sigue cuadro por cuadro (glass.ts). */
export const MOVES = "pilas:mueve";
const moving = (t: number) => void document.dispatchEvent(new CustomEvent(MOVES, { detail: t }));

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

/** Falta algo aquí: tiembla; con «Reducido», se marca su orilla un momento. */
export function refuse(el: HTMLElement | null | undefined) {
  if (!el) return;
  if (!reducedMotion()) return replay(el, "shake");
  el.classList.add("is-no");
  setTimeout(() => el.classList.remove("is-no"), ms("slow"));
}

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

// ── Viajar ────────────────────────────────────────────────────────────────────

/** A cuántos pixeles de su lugar empieza cada cosa: a lo ancho y a lo alto. El tercero, si su lugar queda fuera de la ventana: hasta
 *  dónde se ve viajar. */
type Moves = Map<HTMLElement, readonly [number, number, number?]>;
/** Lo que va en camino: de ahí sale dónde se ve ahora, para retomarlo sin brincos si algo cambia a medio viaje. */
type Trip = { at: () => readonly [number, number] | null; stop: () => void };
const trips = new WeakMap<Element, Trip>();
const going = (el: Element) => trips.get(el)?.at() ?? null;
const shift = (el: Element) => going(el)?.[1] ?? 0;

/**
 * Un viaje con vidrio. Lo que mueve `el.animate` lo lleva el sistema por su lado, cuadro y medio antes de que el lienzo dibuje: el
 * texto se salía de su placa. Aquí una sola cuenta (`left`: lo que falta, de 1 a 0) mueve el texto y su vidrio, y se escribe en el
 * mismo cuadro en que glass.ts lo dibuja (`tick`).
 */
type Ride = { moves: Moves; left: number; /** Placas que se estiran: de qué caja a cuál. */ boxes: Map<Element, readonly [DOMRect, DOMRect]>; /** Qué recorta lo de adentro mientras crece, y de qué lado. */ clips: Map<HTMLElement, "left" | "right">; step: (dt: number) => void; stop: () => void };
const rides = new Set<Ride>();
let ticked = 0;
/** Un cuadro de lo que viaja. Lo llama glass.ts antes de medir; sin lienzo, `loop`. */
export function tick(now: number) {
  if (now === ticked) return;
  // Un cuadro que tardó de más no hace brincar a nadie: el viaje sigue desde donde iba.
  const dt = Math.min(34, Math.max(0, now - ticked));
  ticked = now;
  for (const r of rides) r.step(dt);
}
let looping = false;
const loop = (now: number) => {
  tick(now);
  looping = rides.size > 0;
  if (looping) requestAnimationFrame(loop);
};
if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => document.hidden && rides.forEach((r) => r.stop()));

function ride(moves: Moves, { boxes = new Map(), clips = new Map(), undo = [], time = "travel" }: { boxes?: Ride["boxes"]; clips?: Ride["clips"]; /** Lo que se puso solo para el viaje. */ undo?: Array<() => void>; time?: Time } = {}): Ride {
  const { end, at } = course(time, "travel");
  let t = 0;
  const put = () => {
    // `translate` y no `transform`: se suma al que ya tenga por su cuenta.
    for (const [el, [dx, dy, rest = 0]] of moves) el.style.translate = `${dx * r.left}px ${rest + (dy - rest) * r.left}px`;
  };
  const free = (el: HTMLElement) => {
    moves.delete(el);
    el.style.removeProperty("translate");
    el.style.removeProperty("will-change");
  };
  const r: Ride = {
    moves,
    boxes,
    clips,
    left: 1,
    step(dt) {
      t += dt;
      if (t >= end) return r.stop();
      r.left = 1 - at(t);
      put();
    },
    stop() {
      clearTimeout(late);
      rides.delete(r);
      r.left = 0;
      for (const el of [...moves.keys()]) free(el);
      for (const el of clips.keys()) el.style.removeProperty("overflow");
      undo.forEach((f) => f());
    },
  };
  for (const [el, [dx, dy, rest = 0]] of moves) {
    trips.get(el)?.stop();
    el.style.willChange = "translate";
    trips.set(el, { at: () => (moves.has(el) ? [dx * r.left, rest + (dy - rest) * r.left] : null), stop: () => free(el) });
  }
  for (const el of clips.keys()) el.style.overflow = "clip";
  put();
  // Con la ventana tapada no hay cuadros: nadie se queda a medio camino.
  const late = window.setTimeout(r.stop, end + 600);
  rides.add(r);
  if (!looping) {
    looping = true;
    ticked = performance.now();
    requestAnimationFrame(loop);
  }
  return r;
}
/** Dónde va ahora una placa que se estira. `live`: su caja; de ahí sale su altura si no cambia con el viaje. */
export function stretched(el: Element, live?: DOMRect): DOMRect | null {
  for (const r of rides) {
    const b = r.boxes.get(el);
    if (!b) continue;
    const at = (from: number, to: number) => to + (from - to) * r.left, x = at(b[0].left, b[1].left), w = at(b[0].right, b[1].right) - x;
    if (b[0].top === b[1].top && b[0].height === b[1].height && live) return new DOMRect(x, live.top, w, live.height);
    const y = at(b[0].top, b[1].top);
    return new DOMRect(x, y, w, at(b[0].bottom, b[1].bottom) - y);
  }
  return null;
}
/** Dónde se ve `el`: si se está estirando, su placa. A lo alto, donde va ahora: la conversación pudo haberse corrido. */
const drawn = (el: Element) => {
  const live = el.getBoundingClientRect();
  return stretched(el, live) ?? live;
};
/** Lo que recorta a `el` mientras algo crece: hasta dónde se ve de cada lado. */
export function clipped(el: Element): Array<[HTMLElement, "left" | "right"]> {
  return [...rides].flatMap((r) => [...r.clips].filter(([c]) => c !== el && c.contains(el)));
}
/** El viaje que va corriendo, para lo que crece junto con él (glass.ts); al llegar, `left` queda en 0. */
export const current = (): Readonly<{ left: number }> | null => [...rides].pop() ?? null;

/** ¿Lleva vidrio? Lo que no, lo mueve el sistema: no se atora aunque la página esté ocupada. */
const glassy = (els: Iterable<Element>) => document.documentElement.classList.contains("gpu") && [...els].some((e) => e.matches("[data-gl]") || e.querySelector("[data-gl]"));
/** Cada cosa llega a su lugar desde donde se veía. `around`: lo que cambia de alto alrededor, si lleva vidrio. */
function travel(moves: Moves, around: Element[] = []) {
  for (const [el, [dx, dy]] of moves)
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) {
      trips.get(el)?.stop();
      moves.delete(el);
    }
  if (glassy(moves.keys()) || (document.documentElement.classList.contains("gpu") && around.some((e) => e.matches("[data-gl]:not([data-gl=slab])")))) return void ride(moves);
  for (const [el, [dx, dy, rest]] of moves) {
    trips.get(el)?.stop();
    const a = el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: rest ? `translate(0px, ${rest}px)` : "none" }], play("travel", "travel"));
    trips.set(el, {
      at: () => {
        if (a.playState !== "running") return null;
        const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
        return [m.m41, m.m42];
      },
      stop: () => a.cancel(),
    });
  }
}
/** Lo que espera su turno para aparecer, y cuándo le toca. */
const due = new WeakMap<Element, number>();
/** Cuánto le falta para empezar a verse, en ms: su vidrio también espera (glass.ts). */
export function dueIn(el: Element | null): number {
  for (; el; el = el.parentElement) {
    const t = due.get(el);
    if (t) return Math.max(0, t - performance.now());
  }
  return 0;
}
/** Algo aparece en su lugar; con `delay`, cuando lo que estaba ahí ya pasó. */
function arrive(el: HTMLElement, delay = 0) {
  if (delay) due.set(el, performance.now() + delay);
  el.animate([{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "none" }], { ...play(delay ? "quick" : "move", "out"), delay, fill: "backwards" });
}
/** En qué momento lo que viaja lleva recorrida cada parte de su camino (de 0 a 1), en ms. */
function passing(): (part: number) => number {
  const { end, at } = course("travel", "travel");
  const steps = Array.from({ length: Math.ceil(end / 8) }, (_, i) => at(i * 8));
  return (part) => {
    const i = steps.findIndex((p) => p >= part);
    return i < 0 ? end : i * 8;
  };
}
/** Los renglones de lo que se abre: lo de adentro, si va uno debajo de otro. Un renglón suelto no tiene. */
function linesOf(el: HTMLElement): HTMLElement[] {
  for (let box = el; ; box = box.firstElementChild as HTMLElement) {
    const kids = kidsOf(box);
    if (!kids.length || kids.length !== box.children.length || [...box.childNodes].some((n) => n instanceof Text && n.data.trim())) return [];
    if (kids.length === 1) continue;
    const at = kids.map((k) => k.getBoundingClientRect());
    return at.every((r, i) => !i || r.top >= at[i - 1].bottom - 2) ? kids : [];
  }
}
/** ¿Se ve, antes o después de moverse `dy`? Lo que no se ve no se anima. */
const seen = (top: number, height: number, dy = 0) => Math.min(top, top + dy) < innerHeight && Math.max(top, top + dy) + height > 0;

const scrolled = (el: Element) => [el, ...el.getElementsByTagName("*")].flatMap((x, i) => (x.scrollTop || x.scrollLeft ? [[i, x.scrollTop, x.scrollLeft] as const] : []));
/**
 * Lo que ya se quitó deja una copia que se apaga donde estaba (`--t-out`) y no recibe clics. Va en `host`, donde vivía, para
 * verse igual y recortarse igual; los menús, avisos y diálogos, en la página. `cover`: cuándo tapa lo de abajo a cada renglón;
 * `at`: qué tan desplazado iba lo de adentro (una copia empieza arriba).
 */
function ghost(el: HTMLElement, box: DOMRect, host: Element = document.body, { cover, at = [] }: { cover?: (line: DOMRect) => number; at?: ReturnType<typeof scrolled> } = {}) {
  if (box.width < 2 || !seen(box.top, box.height) || el.getElementsByTagName("*").length > 800) return;
  const g = el.cloneNode(true) as HTMLElement;
  const free = host === document.body;
  const inside = at.length ? [g, ...g.getElementsByTagName("*")] : [];
  const rolls = at.map(([i, top, left]) => [inside[i], top, left] as const);
  g.querySelectorAll("iframe, video").forEach((x) => x.remove());
  for (const x of [g, ...g.querySelectorAll("[id]")]) x.removeAttribute("id");
  g.inert = true;
  g.setAttribute("aria-hidden", "true");
  g.classList.add(free ? "se-va" : "ghost");
  Object.assign(g.style, { position: free ? "fixed" : "absolute", inset: "auto", left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`, margin: "0", animation: "none", pointerEvents: "none" });
  host.append(g);
  for (const [x, top, left] of rolls) x.scrollTo({ top, left, behavior: "instant" });
  if (!free) {
    // Su lugar se cuenta desde el ancestro que le toque: se corrige con lo que salió.
    const r = g.getBoundingClientRect();
    g.style.left = `${2 * box.left - r.left}px`;
    g.style.top = `${2 * box.top - r.top}px`;
    // Una fila que toma las columnas de su lista (subgrid) las pierde al salirse: se le copian, sin lo que ya ocupa su orilla.
    let of: Element = g;
    let cols = "";
    while ((cols = getComputedStyle(of).gridTemplateColumns).startsWith("subgrid")) of = of === g ? host : of.parentElement!;
    if (of !== g) {
      const c = cols.split(" ").map(parseFloat), l = of.getBoundingClientRect(), s = getComputedStyle(g);
      c[0] -= box.left + parseFloat(s.paddingLeft) - l.left;
      c[c.length - 1] -= l.right - box.right + parseFloat(s.paddingRight);
      g.style.gridTemplateColumns = c.map((n) => `${n}px`).join(" ");
    }
  }
  const off = () => g.remove();
  if (cover) for (const [l, r] of linesOf(g).map((l) => [l, l.getBoundingClientRect()] as const)) l.animate([{ opacity: 1 }, { opacity: 0 }], { duration: Math.min(ms("out"), cover(r)), fill: "forwards" });
  // Lo que se quita de una lista se apaga primero rápido: lo de al lado ya viene a su lugar.
  g.animate([{ opacity: 1 }, { opacity: 0, transform: free ? "translateY(4px) scale(0.985)" : "none" }], { ...play("out", free ? "in" : "out"), fill: "forwards" }).finished.then(off, off);
}

// ── Listas que cambian de orden ───────────────────────────────────────────────

type Seat = { el: HTMLElement; key: string; box: DOMRect; /** El `data-flip` que lo lleva: la tarjeta de un renglón. */ on: string; host: Element | null };
/** Dónde se ve cada `data-flip` de una lista, contando lo que ya viene en camino. Van de afuera hacia adentro. */
const seats = (root: HTMLElement): Seat[] =>
  [...root.querySelectorAll<HTMLElement>("[data-flip]:not(.ghost, .ghost *)")].map((el) => {
    const on = el.parentElement!.closest<HTMLElement>("[data-flip]");
    return { el, key: el.dataset.flip!, box: el.getBoundingClientRect(), on: on && root.contains(on) ? on.dataset.flip! : "", host: el.parentElement };
  });
/** Cuántas veces se ha acomodado una lista: si ya lo hizo ella, `hold` no repite. */
let flips = 0;
/** Los que brincan por encima de otros: todos menos la serie más larga que conserva su orden. `was`: el lugar que tenía cada uno. */
function jumpers(was: number[]): Set<number> {
  const len = was.map(() => 1), back = was.map(() => -1);
  let end = 0;
  was.forEach((w, i) => {
    for (let j = 0; j < i; j++) if (was[j] < w && len[j] >= len[i]) (len[i] = len[j] + 1), (back[i] = j);
    if (len[i] >= len[end]) end = i;
  });
  const jump = new Set(was.keys());
  for (let i = end; i >= 0; i = back[i] ?? -1) jump.delete(i);
  return jump;
}
/** Lo que se soltó con el ratón llega desde donde lo soltaste, no desde donde lo agarraste. */
let dropped: { key: string; x: number; y: number } | null = null;
export const landFrom = (key: string, e: { clientX: number; clientY: number }) => void (dropped = { key, x: e.clientX - 24, y: e.clientY - 18 });

/**
 * Listas que se reacomodan (FLIP): cada `data-flip="<clave>"` se desliza de donde se veía a donde quedó, lo nuevo entra y se
 * resalta, y lo que se va se apaga donde estaba. Lo que cambia de grupo o brinca por encima de otros (una tarea que cerraste,
 * una que sube al principio) hace las dos cosas: cruzar los demás renglones revuelve los textos. Los títulos de grupo también
 * llevan `data-flip`, para que cruzarlos cuente. `deps`: lo que cambia el orden, con lo recogido incluido (lo que abres con
 * «N más» no es nuevo: eso lo mueve `installFolds`).
 */
export function useFlip(container: RefObject<HTMLElement | null>, deps: unknown[], { ready = true, scope = "", own = false }: { /** Ya cargó: lo que aparece al llenarse la lista no es nuevo. */ ready?: boolean; /** Qué se está viendo: otro filtro u otra búsqueda no mueve nada. */ scope?: string; /** Lo nuevo trae su propia entrada (los avisos). */ own?: boolean } = {}) {
  const was = useRef<{ deps: unknown[]; scope: string; ready: boolean; at: Seat[] | null }>({ deps, scope, ready: false, at: null }).current;
  // Se mide al dibujar, con el documento todavía como estaba: lo que se acomodó solo desde el último cambio (llegó la letra,
  // cambió el ancho) ya cuenta, y nada arranca desde un lugar viejo.
  if (was.scope !== scope) was.at = null;
  else if (deps.some((d, i) => d !== was.deps[i])) was.at = was.ready && container.current ? seats(container.current) : null;
  useLayoutEffect(() => {
    const root = container.current;
    const prev = was.at && new Map(was.at.map((s) => [s.key, s]));
    const drop = dropped;
    dropped = null;
    Object.assign(was, { deps, scope, ready: ready && !!root, at: null });
    if (!root || !prev) return;
    flips++;
    // Primero se mide todo y luego se mueve: un solo acomodo.
    const now = seats(root).map((s) => ({ ...s, trip: going(s.el) }));
    const still = reducedMotion();
    const order = [...prev.keys()], lanes = new Map<Element | null, Seat[]>();
    for (const s of now) if (prev.get(s.key)?.host === s.host) lanes.set(s.host, [...(lanes.get(s.host) ?? []), s]);
    const jumped = new Set([...lanes.values()].flatMap((l) => [...jumpers(l.map((s) => order.indexOf(s.key)))].map((i) => l[i].key)));
    /** Lo que ya traía y lo que ahora recorre cada uno, con lo de aquello que lo lleva: un renglón no suma dos veces el viaje de su tarjeta. */
    const had = new Map<string, number[]>([["", [0, 0]]]);
    const goes = new Map<string, number[]>([["", [0, 0]]]);
    const carries = new Set(now.map((s) => s.on));
    const moves: Moves = new Map();
    const fresh: Array<[HTMLElement, DOMRect]> = [];
    /** Lo que viaja: dónde queda y desde qué tan abajo viene. */
    const paths: Array<[DOMRect, number]> = [];
    /** Los que cambiaron de grupo, con lo que llevan adentro. */
    const rehoused = new Set<string>();
    for (const { el, key, box, on, trip, host } of now) {
      let from = prev.get(key);
      const [hx, hy] = had.get(on)!, [gx, gy] = goes.get(on)!;
      const x = box.left - hx - (trip?.[0] ?? 0), y = box.top - hy - (trip?.[1] ?? 0);
      had.set(key, [box.left - x, box.top - y]);
      let dx = 0, dy = 0;
      goes.set(key, [gx, gy]);
      if (rehoused.has(on)) {
        rehoused.add(key);
        continue;
      }
      if (from && drop?.key !== key && (jumped.has(key) || (from.host !== host && from.el !== el))) {
        rehoused.add(key);
        if (!still) ghost(from.el, from.box, from.host?.isConnected ? from.host : root);
        from = undefined;
      }
      if (!from) {
        if (own) continue;
        if (!still && (!on || prev.has(on))) fresh.push([el, new DOMRect(x, y, box.width, box.height)]);
        if (!carries.has(key) && !/^(H\d|P)$/.test(el.tagName)) replay(el, "flash-bg");
      } else if (!still) {
        const [fx, fy] = drop?.key === key ? [drop.x, drop.y] : [from.box.left, from.box.top];
        if (seen(y, box.height, fy - y)) moves.set(el, [(dx = fx - x - gx), (dy = fy - y - gy)]), paths.push([new DOMRect(x, y, box.width, box.height), fy - y]);
      }
      goes.set(key, [gx + dx, gy + dy]);
    }
    if (still) return;
    // Lo que llega espera a que termine de pasar por ahí lo que va a otro lado.
    const pass = fresh.length && paths.length ? passing() : null;
    for (const [el, r] of fresh) {
      // Solo cuenta lo que lo cruza: sube y queda arriba, o baja y queda abajo.
      const over = paths.filter(([to, dy]) => Math.abs(dy) >= 1 && to.right > r.left && to.left < r.right && dy > 0 === to.top < r.top);
      const part = Math.max(0, ...over.map(([to, dy]) => 1 - Math.max(0, dy > 0 ? r.top - to.bottom : to.top - r.bottom) / Math.abs(dy)));
      arrive(el, pass && part > 0 ? pass(part) : 0);
    }
    const out = [...prev.values()].filter((s) => !had.has(s.key) && !s.el.matches(".gone") && (!s.on || had.has(s.on)));
    if (out.length < 7) for (const s of out) ghost(s.el, s.box, s.host?.isConnected ? s.host : root);
    travel(moves);
    moving(ms("travel"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, scope]);
}

// ── Lo que se abre y se cierra en su lugar ────────────────────────────────────

const kidsOf = (box: Element) => [...box.children].filter((k): k is HTMLElement => k instanceof HTMLElement && !k.matches(".ghost, .ind"));
/** Los pasos que hay en `n`, él incluido: el que corre y los que fallaron se ven también con su grupo plegado. */
const itemsOf = (n: HTMLElement) => [...(n.matches("[data-item]") ? [n] : []), ...n.querySelectorAll<HTMLElement>("[data-item]")];
const places = (n: HTMLElement) => new Map(itemsOf(n).map((el) => [el.dataset.item!, { el, top: el.getBoundingClientRect().top }]));
/**
 * Lo que rodea a `el`, nivel por nivel hasta su desplazable. Lo que devuelve, llamado tras un cambio y antes de pintar, lleva
 * cada cosa de donde se veía a su lugar, mete lo que apareció y apaga lo que se fue. Lo que está antes y después (`data-item`)
 * es lo mismo y también viaja. Si algo vuelve a cambiar (llegó lo que se estaba cargando), se llama otra vez y todo sigue
 * desde donde va.
 */
function hold(el: HTMLElement) {
  type Kid = { y: number; box: DOMRect };
  const look = (k: HTMLElement, top: number): Kid => {
    const box = k.getBoundingClientRect();
    return { y: box.top - top - shift(k), box };
  };
  const levels: Array<{ box: HTMLElement; kids: Map<HTMLElement, Kid> }> = [];
  const watch = (box: HTMLElement) => {
    const { top } = box.getBoundingClientRect();
    levels.push({ box, kids: new Map(kidsOf(box).map((k) => [k, look(k, top)])) });
  };
  for (let box: HTMLElement | null = el; box && box !== document.body; box = box.parentElement) {
    watch(box);
    // `overflow-x: auto` también se lee «auto» a lo alto: solo cuenta si de verdad se desplaza.
    if (box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY)) break;
  }
  const around = el.parentElement ?? el;
  const view = levels[levels.length - 1].box;
  let near = levels[Math.min(3, levels.length - 1)].box;
  // Un botón del encabezado (Nueva tarea, Traer…) abre lo suyo en el cuerpo de la vista: se sigue lo más grande, nivel por nivel.
  const panel = el.closest(".vp-head") && el.closest<HTMLElement>(".view-panel");
  if (panel) {
    near = panel;
    for (let box: HTMLElement | undefined = panel; box && box.offsetHeight > 240; box = kidsOf(box).sort((a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight)[0]) levels.some((l) => l.box === box) || watch(box);
  }
  let at = view.scrollTop;
  let same = places(around);
  let mark = flips;
  const settle = () => {
    const done = mark !== flips;
    mark = flips;
    // Lo viejo se quita antes de poner lo nuevo: un instante la vista queda corta y sube sola. Lo que tocaste no se mueve.
    if (view.scrollTop < at) view.scrollTop = at;
    at = view.scrollTop;
    const go: Array<[k: HTMLElement, dy: number, rest?: number]> = [];
    const born: HTMLElement[] = [];
    const out: Array<[HTMLElement, DOMRect, HTMLElement]> = [];
    for (const l of levels) {
      if (!l.box.isConnected) continue;
      const { top } = l.box.getBoundingClientRect();
      const now = new Map(kidsOf(l.box).map((k) => [k, look(k, top)]));
      for (const [k, { y, box }] of now) {
        const from = l.kids.get(k);
        if (!from) seen(box.top, box.height) && born.push(k);
        else if (Math.abs(from.y - y) >= 1) {
          const on = shift(k), to = box.top - on, by = from.y - y + on;
          const dy = Math.max(-innerHeight, Math.min(innerHeight, by));
          // Lo que se veía y acaba fuera (abriste algo más alto que la ventana) sale por la orilla: no se borra de golpe.
          if (seen(to + by, box.height) && !seen(to, box.height)) go.push([k, by, to > 0 ? innerHeight - to : -to - box.height]);
          else if (seen(to, box.height, dy)) go.push([k, dy]);
        }
      }
      for (const [k, { box }] of l.kids) if (!k.isConnected) out.push([k, box, l.box]);
      l.kids = now;
    }
    const now = places(around);
    const moved = new Map<Element, number>();
    for (const [id, { el: k, top }] of now) {
      const was = same.get(id);
      if (was && was.el !== k) moved.set(k, was.top - top);
    }
    const before = same;
    same = now;
    if (done || (!go.length && !born.length && !out.length)) return;
    /** Lo que entra y, si es una caja que entra junto con sus renglones, `true`. */
    const enter: Array<[HTMLElement, boolean]> = [];
    for (const k of born) {
      const its = itemsOf(k);
      if (its.length === 1 && moved.has(its[0])) {
        go.push([k, moved.get(its[0])!]);
        // Al montarse otra vez trae su entrada, y no acaba de llegar: ya se veía.
        for (const a of k.getAnimations({ subtree: true })) if (a.effect!.getComputedTiming().endTime !== Infinity) a.finish();
        continue;
      }
      const lines = linesOf(k);
      for (const c of lines.length ? lines : [k]) moved.has(c) ? go.push([c, moved.get(c)!]) : enter.push([c, false]);
      // Más alta que dos ventanas no entra como una sola caja: pintarla completa trababa el cuadro. Entran sus renglones.
      if (lines.length && k.offsetHeight <= innerHeight * 2 && !lines.some((c) => moved.has(c))) enter.push([k, true]);
    }
    // El hueco se abre y se cierra al paso de lo que viaja: cada renglón aparece cuando ya lo destapó y se apaga antes de que lo tape.
    const pass = go.length && (enter.length || out.length) ? passing() : null;
    const paths = go.map(([k, dy, rest = 0]) => {
      const top = k.getBoundingClientRect().top - shift(k);
      return { from: top + dy, to: top + rest };
    });
    /** Cuándo termina de destapar un renglón lo que baja, o empieza a taparlo lo que sube; `other`, si nada le pasa encima. */
    const cross = (line: DOMRect, opens: boolean, other: number) => {
      const bottom = line.bottom - Math.min(14, line.height * 0.3); // su aire no cuenta: sin esto espera al último pixel
      const at = paths.filter((p) => (opens ? p.from < p.to && p.to >= bottom - 2 : p.from > p.to && p.to < bottom && p.from >= bottom - 2)).map((p) => (bottom - p.from) / (p.to - p.from));
      return at.length ? pass!(opens ? Math.max(...at) : Math.min(...at)) : other;
    };
    const waits = enter.map(([c, box]) => {
      const r = c.getBoundingClientRect();
      // Igual un solo renglón muy alto (un archivo nuevo completo): sale ya puesto.
      return !seen(r.top, r.height) || r.height > innerHeight * 2 ? -1 : box ? 0 : cross(r, true, 0);
    });
    travel(new Map(go.map(([k, dy, rest]) => [k, [0, dy, rest] as const])), levels.map((l) => l.box));
    enter.forEach(([c], i) => waits[i] < 0 || arrive(c, waits[i]));
    for (const [k, box, host] of out) {
      const its = itemsOf(k);
      for (const x of its) if (now.has(x.dataset.item!) && its.length > 1) x.style.visibility = "hidden"; // sigue en pantalla, y ya va en camino
      if (its.length !== 1 || before.get(its[0].dataset.item!)?.el !== its[0] || !now.has(its[0].dataset.item!)) ghost(k, box, host, { cover: (l) => cross(l, false, ms("out")) });
    }
    moving(ms("travel"));
  };
  return { settle, near };
}

/** Cambia algo que no lleva `aria-expanded` (`change`) con el mismo movimiento. */
export function reflow(el: HTMLElement | null | undefined, change: () => void) {
  if (!el || reducedMotion()) return change();
  const { settle } = hold(el);
  flushSync(change);
  settle();
}

/** Lo que abre algo en su lugar. Un menú (`aria-haspopup`) y los paneles de la orilla se mueven por su cuenta. */
const FOLDS = "[aria-expanded]:not([aria-haspopup], .edge-handle, [data-edge])";
/**
 * Todo lo que lleva `aria-expanded` se abre y se cierra igual sin que su pantalla haga nada: el estado cambia en el momento, lo
 * de alrededor se desliza, y si te arrepientes a medio camino regresa desde donde iba.
 */
export function installFolds(): () => void {
  let stop = () => undefined as void;
  const on = (e: Event) => {
    const el = (e.target as Element | null)?.closest?.<HTMLElement>(FOLDS);
    if (!el || reducedMotion()) return;
    if (e instanceof KeyboardEvent && (e.target !== el || el.tagName === "BUTTON" || (e.key !== "Enter" && e.key !== " "))) return;
    stop();
    const { settle, near } = hold(el);
    const raf = requestAnimationFrame(settle);
    // Lo que tarda en llegar (los cambios de un archivo, los pasos de un agente) empuja con el mismo movimiento.
    const late = new MutationObserver((ms) => ms.some((m) => [...m.addedNodes, ...m.removedNodes].some((n) => !(n as Element).classList?.contains("ghost"))) && settle());
    late.observe(near, { childList: true, subtree: true });
    const timer = window.setTimeout(() => stop(), 600);
    stop = () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
      late.disconnect();
      stop = () => undefined;
    };
  };
  const quit = () => stop();
  document.addEventListener("click", on, true);
  document.addEventListener("keydown", on, true);
  document.addEventListener("wheel", quit, { capture: true, passive: true });
  return () => {
    stop();
    document.removeEventListener("click", on, true);
    document.removeEventListener("keydown", on, true);
    document.removeEventListener("wheel", quit, true);
  };
}

// ── Los paneles de la orilla ──────────────────────────────────────────────────

/*
 * Al abrir o recoger un panel, el acomodo final queda desde el primer cuadro y lo que se ve viaja hasta ahí. Nadie declara nada:
 * se compara dónde se veía cada elemento con dónde quedó. Lo que conserva su ancho (un botón, tu mensaje) viaja entero; lo que
 * cambió de ancho se estira (su vidrio, en el lienzo) y lo de adentro va por su cuenta. Así lo que está a la derecha sigue a la
 * derecha todo el camino. Una hoja que crece destapa lo suyo conforme avanza su orilla.
 */
const SHEETS = ".main :is(.lienzo, .panel, .np)";
/** Los íconos del menú, que cambian de lugar entre abierto y recogido. */
const MENU_ICONS = ":is(.theme-btn, .edge-handle, .newtask > .ic, .nav > .nav-link > .ic)";
/** Lo del menú que se lee distinto abierto y recogido: aparece ya en su lugar. */
const FADES = ".nav-brand, .newtask > :is(span, kbd), .nav > .nav-link > :not(.ic), .pj-groups, .bank, .nav-tools";
/** Lo que se mueve en una pieza aunque adentro traiga más. */
const WHOLE = "textarea, input, select, img, svg, canvas, video, iframe, table, pre, hr";
let docked: { at: Map<Element, DOMRect>; menu: DOMRect; portrait: () => HTMLElement } | null = null;
/** Con «Reducido» nada viaja, pero el renglón se cuida igual. */
let jumps = false;
let trip: Ride | null = null;
const navPanel = () => document.querySelector<HTMLElement>(".app > .nav-panel");
const nowPanel = () => document.querySelector<HTMLElement>(".app > .now-panel");
/** Cambió el ancho de las hojas y todavía no se pinta: quien cuida el renglón que lees lo acomoda ahora (chat.tsx). */
export const REFLOWS = "pilas:ancho";

/** El menú como se ve ahora, para despedirlo cuando ya tenga otra forma: fuera de `.app` no hereda si está abierto. */
function portrait(nav: HTMLElement): () => HTMLElement {
  const g = nav.cloneNode(true) as HTMLElement, s = getComputedStyle(nav), at = scrolled(nav);
  for (const v of ["--rail", "--side-w", "--side-k", "--side-cur", "--full", "--mini", "--lights-inset", "--head-drop"]) g.style.setProperty(v, s.getPropertyValue(v));
  Object.assign(g.style, { background: s.background, boxShadow: s.boxShadow, width: s.width, height: s.height });
  for (const x of [g, ...g.querySelectorAll("[id]")]) x.removeAttribute("id");
  g.inert = true;
  g.setAttribute("aria-hidden", "true");
  g.classList.add("se-va");
  return () => {
    const inside = [g, ...g.getElementsByTagName("*")];
    queueMicrotask(() => at.forEach(([i, top, left]) => inside[i].scrollTo({ top, left, behavior: "instant" })));
    return g;
  };
}

/** Justo antes de abrir o recoger un panel (panels.ts): dónde se ve cada cosa. */
export function markPanels() {
  const nav = navPanel();
  if (reducedMotion()) return void (jumps = true);
  if (docked || !nav) return;
  const at = new Map<Element, DOMRect>();
  const note = (el: Element) => {
    const box = drawn(el);
    at.set(el, box);
    if (!(el instanceof SVGElement) && (!box.width || seen(box.top, box.height))) for (const c of el.children) note(c);
  };
  for (const el of [...document.querySelectorAll(SHEETS)].map((s) => s.parentElement!)) at.has(el) || note(el);
  for (const el of [...nav.querySelectorAll(`${MENU_ICONS}, .newtask, .nav-top, .nav-scroll`), nowPanel()]) if (el) at.set(el, drawn(el));
  docked = { at, menu: drawn(nav), portrait: portrait(nav) };
}

/** Lo que aparece en su lugar al mover un panel lo hace al último, cuando lo de al lado ya le hizo lugar; termina con el viaje. */
const last = (): KeyframeAnimationOptions => ({ ...play("quick", "in"), delay: ms("travel") - ms("quick") });
/** Un texto que ahora cabe más ancho se releva con el de antes, que empieza igual: solo cambia su final. Devuelve el de antes. */
function relay(el: HTMLElement, width: number): HTMLElement | null {
  const line = document.createRange();
  line.selectNodeContents(el);
  if (line.getBoundingClientRect().width <= width) return null;
  const old = el.cloneNode(true) as HTMLElement;
  old.setAttribute("aria-hidden", "true");
  old.classList.add("ghost");
  Object.assign(old.style, { position: "absolute", left: "0", top: "0", width: `${width}px`, margin: "0" });
  el.after(old);
  const gone = () => old.remove();
  el.animate([{ opacity: 0 }, {}], { ...last(), fill: "backwards" });
  old.animate([{}, { opacity: 0 }], { ...last(), fill: "forwards" }).finished.then(gone, gone);
  return old;
}

/** De lo que va en fila, lo que ahora quedó en otro renglón. */
function rewrapped(kids: HTMLElement[], at: Map<Element, DOMRect>): Set<HTMLElement> {
  const all = kids.flatMap((k) => {
    const was = at.get(k), now = k.getBoundingClientRect();
    return was?.width && now.width ? [{ k, was, now }] : [];
  });
  const lines = (of: "was" | "now") => {
    let n = -1, end = -Infinity;
    return new Map([...all].sort((a, b) => a[of].top - b[of].top).map((x) => {
      if (x[of].top >= end - 1) n++;
      end = Math.max(end, x[of].bottom);
      return [x.k, n];
    }));
  };
  if (all.length < 2) return new Set();
  const was = lines("was"), now = lines("now");
  return new Set(all.flatMap(({ k }) => (was.get(k) === now.get(k) ? [] : [k])));
}

/** Ya acomodados y antes de pintar (App.tsx): cada cosa viaja de donde se veía a su lugar. */
export function glidePanels() {
  const was = docked;
  docked = null;
  const nav = navPanel();
  if (jumps) document.dispatchEvent(new CustomEvent(REFLOWS));
  jumps = false;
  if (!was || !nav) return;
  // Lo que venía en camino ya se midió donde se veía: aquí todo está en su lugar. Quien llevaba algo en camino se revisa por
  // dentro: ya tiene su ancho final, pero lo suyo se veía en otra parte.
  const midway = new Set<Element>();
  for (const el of trip ? [...trip.moves.keys(), ...trip.boxes.keys()] : []) for (let p: Element | null = el; p && !midway.has(p); p = p.parentElement) midway.add(p);
  trip?.stop();
  trip = null;
  const over = getComputedStyle(nav).position === "absolute";
  const grew = nav.offsetWidth - was.menu.width;
  /** A cuánto de su lugar se ve cada cosa. */
  const net = new Map<HTMLElement, readonly [number, number]>();
  const boxes: Ride["boxes"] = new Map();
  const clips: Ride["clips"] = new Map();
  const undo: Array<() => void> = [];
  const relays: Array<[HTMLElement, HTMLElement]> = [];
  const styled = (el: HTMLElement, css: Record<string, string>) => {
    for (const p in css) el.style.setProperty(p, css[p]);
    undo.push(() => Object.keys(css).forEach((p) => el.style.removeProperty(p)));
  };
  /** Lo que lleva adentro, con sus íconos. Lo que no tiene caja (`display: contents`) no se puede mover: cuenta lo suyo. */
  const inner = (el: Element): HTMLElement[] =>
    ([...el.children] as HTMLElement[]).filter((k) => !k.matches(".ghost")).flatMap((k) => (!k.getBoundingClientRect().width && getComputedStyle(k).display === "contents" ? inner(k) : [k]));
  /** Lo de adentro que no va por su cuenta. */
  const carry = (el: HTMLElement, by: number) => inner(el).forEach((c) => net.has(c) || net.set(c, [by, 0]));
  /** ¿Se veía? Un nombre que se guarda por falta de espacio queda de 1 px, solo para el lector de pantalla. */
  const shown = (b: DOMRect | undefined, other: DOMRect) => !!b?.width && (b.width > 1.5 || other.width < 8);
  /** Trae texto suelto: no se puede mover aparte de su caja. */
  const says = (el: HTMLElement) => [...el.childNodes].some((n) => n instanceof Text && n.data.trim());
  /** Se le ve la orilla: un fondo o un borde. Lo muy tenue no cuenta. */
  const boxed = (s: CSSStyleDeclaration) => parseFloat(s.borderRightWidth) > 0 || !/^transparent$|^rgba\(.*, 0?(\.0\d*)?\)$|\/ 0?(\.0\d*)?\)$/.test(s.backgroundColor);
  /** Lleva algo propio que empieza a su izquierda: un punto, una raya, la línea que lo separa del siguiente. */
  const marked = (el: HTMLElement, s: CSSStyleDeclaration) => parseFloat(s.borderTopWidth) > 0 || parseFloat(s.borderBottomWidth) > 0 || ["::before", "::after"].some((p) => !/^(none|normal)$/.test(getComputedStyle(el, p).content));
  /** `el` se mueve con una de sus orillas y tapa lo que sobra de ese lado; lo de adentro se queda donde se ve. */
  const cover = (el: HTMLElement, side: "left" | "right", by: number, inside = 0) => {
    carry(el, inside);
    net.set(el, [by, 0]);
    clips.set(el, side);
  };

  document.dispatchEvent(new CustomEvent(REFLOWS));
  if (!over) {
    const r = nav.getBoundingClientRect();
    if (Math.abs(grew) > 1) {
      boxes.set(nav, [was.menu, r]);
      const add = nav.querySelector<HTMLElement>(".newtask");
      if (add && was.at.has(add)) boxes.set(add, [was.at.get(add)!, add.getBoundingClientRect()]);
      const from = (el: HTMLElement) => {
        const b = was.at.get(el), to = el.getBoundingClientRect();
        return b?.width && to.width ? ([b.left - to.left, b.top - to.top] as const) : null;
      };
      for (const el of nav.querySelectorAll<HTMLElement>(MENU_ICONS)) {
        const n = from(el);
        if (n) net.set(el, n);
      }
      // La cabecera cambia de alto (en Mac libra los semáforos): lo de abajo sube y baja junto, con su nombre. Al abrirse se mueve
      // lo de adentro de la lista, para que no se encime con el pie; al recogerse, la lista entera.
      for (const el of nav.querySelectorAll<HTMLElement>(".nav-top, .nav-scroll")) {
        const y = from(el)?.[1] ?? 0;
        for (const x of grew > 0 && el.matches(".nav-scroll") ? ([...el.children] as HTMLElement[]) : [el]) net.set(x, [0, y]);
      }
      if (grew > 0) {
        if (add && boxes.has(add)) {
          const [b, to] = boxes.get(add)!, y = b.top - to.top;
          for (const c of kidsOf(add)) net.set(c, [0, y]);
          net.set(add, [b.right - to.right, y]);
          clips.set(add, "right");
        }
        cover(nav, "right", was.menu.right - r.right);
      } else {
        styled(nav, { overflow: "visible" });
        // Los nombres se despiden donde estaban; la orilla que avanza los va tapando.
        const old = was.portrait(), wrap = document.createElement("div");
        wrap.className = "nav-bye";
        Object.assign(wrap.style, { left: `${r.right - was.menu.width}px`, top: `${was.menu.top}px`, width: `${was.menu.width}px`, height: `${was.menu.height}px` });
        Object.assign(old.style, { position: "absolute", left: `${was.menu.width - r.width}px`, top: "0" });
        for (const el of nav.querySelectorAll<HTMLElement>(".nav-top, .nav-scroll")) {
          const y = from(el)?.[1] ?? 0, x = old.querySelector<HTMLElement>(`.${el.classList[el.classList.length - 1]}`);
          if (!x) continue;
          x.style.transform = `translateY(${-y}px)`;
          net.set(x, [0, y]);
        }
        wrap.append(old);
        document.body.append(wrap);
        net.set(wrap, [was.menu.right - r.right, 0]);
        net.set(old, [0, 0]);
        const gone = () => wrap.remove();
        old.animate([{ opacity: 1 }, { opacity: 0 }], { ...play("out", "out"), fill: "forwards" }).finished.then(gone, gone);
      }
    }
    const now = nowPanel(), b = now && was.at.get(now);
    if (now && b) net.set(now, [b.left - now.getBoundingClientRect().left, 0]);
  }

  // La segunda conversación entra y sale por su orilla, entera: la que estaba se angosta o se ensancha a su paso.
  const panes = document.querySelector<HTMLElement>(".panes"), pair = panes ? kidsOf(panes) : [];
  if (pair.length > 1 && pair.some((p) => was.at.has(p)))
    for (const p of pair) {
      const b = was.at.get(p);
      if (b && !p.matches(".is-leaving")) continue;
      if (b) p.style.width = `${b.width}px`;
      const r = p.getBoundingClientRect(), first = p === pair[0];
      net.set(p, [b ? b.left - r.left : r.right - pair[0].getBoundingClientRect().right, 0]);
      clips.set(panes!, first ? "left" : "right");
    }

  for (const sheet of document.querySelectorAll<HTMLElement>(SHEETS)) {
    const box = was.at.get(sheet), to = sheet.getBoundingClientRect(), outer = sheet.parentElement!;
    if (outer.matches(".is-leaving") || !box || (Math.abs(box.left - to.left) < 1 && Math.abs(box.right - to.right) < 1)) continue;
    const nl = box.left - to.left, nr = box.right - to.right;
    const wider = to.width > box.width;
    const hides: HTMLElement[] = [];
    const rolls: HTMLElement[] = [];
    /** Nada de adentro se corre más que las orillas: si sí, es que cambió de renglón, y ahí aparece. */
    const stays = (x: number) => x >= Math.min(0, nl, nr) - 2 && x <= Math.max(0, nl, nr) + 2;
    /** Cuánto se corre `el` para verse donde estaba; de adentro, solo queda anotado lo que va distinto. */
    const plan = (el: HTMLElement, top = false): number | null => {
      const b = was.at.get(el), r = el.getBoundingClientRect();
      if (!b || !shown(b, r) || !shown(r, b) || !(seen(r.top, r.height) || seen(b.top, b.height))) return null;
      const dl = b.left - r.left, dr = b.right - r.right, more = r.width - b.width;
      if (!top) {
        const goes = midway.has(el) && !!el.childElementCount;
        if (!goes && !stays(dl) && !stays(dr)) return 0;
        if (!goes && Math.abs(more) < 1) return dl;
      }
      const s = getComputedStyle(el);
      const glass = el.dataset.gl !== undefined;
      if (glass && el !== sheet) boxes.set(el, [new DOMRect(b.left, r.top, b.width, r.height), r]);
      const said = says(el);
      const text = el.matches(WHOLE) || !el.childElementCount || (said && !/flex|grid/.test(s.display));
      if (!top && text) return s.textAlign === "center" ? (dl + dr) / 2 : /right|end/.test(s.textAlign) ? dr : dl;
      if (/auto|scroll/.test(s.overflowX + s.overflowY)) rolls.push(el);
      else if (s.overflowX !== "visible" && s.textOverflow !== "ellipsis") hides.push(el); // lo que acaba en «…» sigue cortado ahí
      const own = inner(el).filter((k) => !k.matches(".ind"));
      const turned = rewrapped(own, was.at);
      const kids = own.flatMap((k) => {
        const n = turned.has(k) ? null : plan(k), r = k.getBoundingClientRect();
        if (n !== null) return [{ k, n, r }];
        // No estaba y ahora cabe, o cambió de renglón: aparece en su lugar.
        if ((turned.has(k) || !shown(was.at.get(k), r)) && r.width && seen(r.top, r.height)) {
          net.set(k, [0, 0]);
          k.animate([{ opacity: 0 }, {}], { ...last(), fill: "backwards" });
        }
        return [];
      });
      if (!kids.length) return dl;
      // La mayoría va con quien la lleva: así se mueven pocas cosas.
      const votes = new Map<number, number>();
      for (const { n } of kids) votes.set(Math.round(n), (votes.get(Math.round(n)) ?? 0) + 1);
      const most = [...votes].reduce((a, v) => (v[1] > a[1] ? v : a))[0];
      const main = said || marked(el, s) || (!glass && boxed(s)) ? dl : kids.find(({ n }) => Math.round(n) === most)!.n;
      for (const { k, n, r: at } of kids) {
        const from = was.at.get(k)!;
        // Crece hacia algo que va por otro lado (el título junto a los botones): lo suyo se destapa, no se le encima.
        if (!clips.has(k) && from.width && at.width - from.width > 1 && kids.some((o) => Math.abs(o.n - n) > 0.5 && o.r.left >= at.right - 2 && o.r.top < at.bottom && o.r.bottom > at.top)) {
          if (k.childElementCount && !says(k) && !k.matches(WHOLE) && k.dataset.gl === undefined) {
            boxes.set(k, [new DOMRect(from.left, at.top, from.width, at.height), at]);
            cover(k, "right", from.right - at.right, n);
          }
          else if (Math.abs(at.height - from.height) < 2) {
            const old = relay(k, from.width);
            if (old) relays.push([k, old]);
          }
        }
        if (Math.abs(n - main) > 0.5 && !net.has(k)) net.set(k, [n, 0]);
      }
      if (glass && el !== sheet && more > 1) cover(el, "right", dr, main);
      return main;
    };
    boxes.set(sheet, [box, to]);
    for (const k of inner(outer)) {
      const n = plan(k, true);
      if (n !== null) carry(k, n);
    }
    if (wider) {
      if (nl > 1) cover(sheet, "left", nl);
      cover(outer, "right", nr);
    } else {
      // Se encoge: ni la hoja ni su desplazable, que ya son angostos, cortan antes lo que viaja. Su placa la estira el lienzo;
      // sin él, la completa una igual por la orilla que se mueve.
      for (const by of document.documentElement.classList.contains("gpu") ? [] : [Math.min(0, nl), Math.max(0, nr)]) {
        if (Math.abs(by) < 1) continue;
        const back = document.createElement("i");
        back.className = "sheet-back ghost";
        Object.assign(back.style, { left: `${sheet.offsetLeft}px`, top: `${sheet.offsetTop}px`, width: `${to.width}px`, height: `${to.height}px` });
        outer.prepend(back);
        net.set(back, [by, 0]);
        undo.push(() => back.remove());
        styled(sheet, { position: "relative" });
      }
      const on = (e: HTMLElement | null): number => (e ? (net.get(e)?.[0] ?? on(e.parentElement)) : 0);
      // Se miden todos antes de cambiar ninguno: cada cambio obliga a calcular otra vez los estilos.
      const roll = rolls.map((el): [HTMLElement, Record<string, string>] => {
        const own = on(el);
        let l = 0, r = 0;
        for (const [k, [x]] of net) if (k !== el && el.contains(k)) [l, r] = [Math.max(l, own - x), Math.max(r, x - own)];
        const s = getComputedStyle(el);
        // La barra de una tabla ancha se queda: sin ella todo lo de abajo subiría un momento.
        const bar = el.offsetHeight - el.clientHeight - parseFloat(s.borderTopWidth) - parseFloat(s.borderBottomWidth) > 1;
        return [el, { "scrollbar-color": "transparent transparent", ...(bar && { "overflow-x": "scroll" }), ...(l + r > 1 && { "margin-inline": `${-l}px ${-r}px`, "padding-inline": `${parseFloat(s.paddingLeft) + l}px ${parseFloat(s.paddingRight) + r}px` }) }];
      });
      for (const el of hides) styled(el, { overflow: "visible" });
      for (const [el, css] of roll) styled(el, css);
    }
  }

  // Cada quien descuenta lo que ya lo mueve quien lo lleva.
  const moves: Moves = new Map();
  for (const [el, [x, y]] of net) {
    let p = el.parentElement;
    while (p && !net.has(p)) p = p.parentElement;
    const [px, py] = p ? net.get(p)! : [0, 0];
    if (Math.abs(x - px) > 0.5 || Math.abs(y - py) > 0.5) moves.set(el, [x - px, y - py]);
  }
  for (const [el, old] of relays) moves.has(el) && moves.set(old, moves.get(el)!);
  if (moves.size || boxes.size) trip = ride(moves, { boxes, clips, undo });
  else undo.forEach((f) => f());
  // Su lugar se cuenta desde el ancestro que le toque: se corrige con lo que salió.
  for (const [el, old] of relays) {
    const a = el.getBoundingClientRect(), b = old.getBoundingClientRect();
    Object.assign(old.style, { left: `${a.left - b.left}px`, top: `${a.top - b.top}px` });
  }
  // Al guardarse, la Ficha ya está apagada en su lugar, fuera de la ventana: se ve mientras sale.
  const now = nowPanel();
  if (now && (net.get(now)?.[0] ?? 0) < -1) now.animate([{ opacity: 1 }, { opacity: 1 }], play("travel", "travel"));
  if (over && grew > 1) nav.animate([{ transform: `translateX(${-grew}px)` }, { transform: "none" }], play("panel", "panel"));
  else if (over && grew < -1) {
    // En ventana angosta el menú va encima de todo: al recogerse, lo que sale es su copia.
    const g = was.portrait();
    Object.assign(g.style, { position: "fixed", left: `${was.menu.left}px`, top: `${was.menu.top}px`, zIndex: "31" });
    document.body.append(g);
    const gone = () => g.remove();
    g.animate([{ transform: "none" }, { transform: `translateX(${-was.menu.width - 24}px)` }], play("panel", "panel")).finished.then(gone, gone);
  } else if (Math.abs(grew) > 1) {
    for (const el of nav.querySelectorAll<HTMLElement>(FADES)) el.animate([{ opacity: 0 }, {}], play("move", "out"));
    // La luz de abajo toma el ancho final: al recogerse espera a que la placa llegue, para que no se le vea la orilla.
    nav.querySelector(".glow")?.animate([{ opacity: 0 }, {}], { ...play("move", "out"), delay: grew < 0 ? ms("move") : 0, fill: "backwards" });
  }
  moving(ms("travel"));
}

/** Avisa a la conversación que algo suyo crece durante `ms`: si seguía el final, lo sigue mientras crece (chat.tsx). */
export const GROWS = "pilas:crece";
export const growing = (el: Element | null | undefined, ms: number) => void el?.dispatchEvent(new CustomEvent(GROWS, { bubbles: true, detail: ms }));

/** Una tarjeta que cambia de alto porque cambió `key` (un agente entregó): lo de abajo se desliza a su lugar y el vidrio
 *  crece con ella (glass.ts); con `enter`, también al aparecer. Lo que cambia sin cambiar `key` se acomoda solo. */
export function useSmoothHeight(ref: RefObject<HTMLElement | null>, key: string, enter = false) {
  const last = useRef<{ key: string | null; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const was = (last.current ??= { key: enter ? null : key, h: 0 });
    const from = was.h;
    const to = (was.h = el.offsetHeight);
    const same = was.key === key;
    const born = was.key === null;
    was.key = key;
    if (same || Math.abs(from - to) < 4 || reducedMotion()) return;
    growing(el, ms("travel"));
    if (born) el.animate([{ opacity: 0, transform: "translateY(6px)" }, { opacity: 1, transform: "none" }], play("move", "out"));
    const moves: Moves = new Map();
    for (let n = el.nextElementSibling; n; n = n.nextElementSibling) if (n instanceof HTMLElement) moves.set(n, [0, from - to + shift(n)]);
    travel(moves, [el, ...el.querySelectorAll("[data-gl]")]);
    moving(ms("travel"));
  });
}

/**
 * Un solo marcador que viaja a lo elegido (menú, pestañas, selector, índice): el `<i className="ind">` que es
 * hijo directo de `box` toma el lugar y el tamaño de lo que cumple `selector`. `box` va con `position: relative`.
 * La primera vez, o si no había nada elegido, aparece en su lugar sin recorrer la lista. Si eliges con el teclado cambia en el
 * momento (una tecla se repite); si lo elegido cambió de lugar, lo acompaña.
 */
export function useMarker(box: RefObject<HTMLElement | null>, selector: string) {
  const run = useRef<Animation | null>(null);
  const on = useRef<HTMLElement | null>(null);
  const place = useRef((_: boolean) => undefined as void);
  place.current = (go) => {
    const root = box.current;
    const ind = root?.querySelector<HTMLElement>(":scope > .ind");
    if (!root || !ind) return;
    // La copia de una fila que se va también dice que es la elegida: esa no cuenta.
    const el = [...root.querySelectorAll<HTMLElement>(selector)].find((x) => !x.closest(".ghost"));
    const same = on.current === el;
    on.current = el ?? null;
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
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const to = `translate(${x}px, ${y}px)`;
    const set = ind.classList.contains("is-set");
    if (set && ind.style.transform === to && ind.offsetWidth === w && ind.offsetHeight === h) return;
    const was = go && set && (same || !keyed) && !reducedMotion() ? { b: ind.getBoundingClientRect(), r: root.getBoundingClientRect() } : null;
    run.current?.cancel();
    ind.style.width = `${w}px`;
    ind.style.height = `${h}px`;
    ind.style.transform = to;
    ind.classList.add("is-set");
    if (!was || !was.b.width || !was.b.height) return;
    // Toma su tamaño final de una vez y viaja estirado desde donde se veía.
    const fx = was.b.left - was.r.left + root.scrollLeft - root.clientLeft;
    const fy = was.b.top - was.r.top + root.scrollTop - root.clientTop;
    run.current = ind.animate([{ transform: `translate(${fx}px, ${fy}px) scale(${was.b.width / w}, ${was.b.height / h})` }, { transform: `${to} scale(1, 1)` }], play("travel", "spring"));
    moving(ms("travel"));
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
/** Lo último que tocaste fue una tecla. */
let keyed = false;
if (typeof document !== "undefined") {
  document.addEventListener("keydown", () => void (keyed = true), true);
  document.addEventListener("pointerdown", () => void (keyed = false), true);
  document.addEventListener(
    "click",
    (e) => {
      const el = (e.target as Element | null)?.closest?.("[data-grow]");
      hit = el ? { rect: (el.querySelector("[data-grow-from]") ?? el).getBoundingClientRect(), at: performance.now() } : null;
    },
    true,
  );
}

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
      play("emph", "travel"),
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

// ── Irse ──────────────────────────────────────────────────────────────────────

/** Se midió la página a medio cambio, con unas piezas ya quitadas y otras por llegar: WebKit recorta ahí la vista que iba en su final,
 *  y no la regresa. Quien la sigue la repara antes de pintar (chat.tsx). */
export const MEASURED = "pilas:mide";

/** `ref={leaves}`: al quitarse deja su copia, que se apaga y se aparta un poco (menús, avisos, lo que flota). */
export function leaves(el: HTMLElement | null) {
  if (!el) return;
  return () => {
    if (reducedMotion() || !el.isConnected) return;
    const box = el.getBoundingClientRect();
    const at = scrolled(el);
    document.dispatchEvent(new CustomEvent(MEASURED));
    // En modo estricto React monta, desmonta y vuelve a montar: si sigue ahí, no se fue.
    queueMicrotask(() => el.isConnected || ghost(el, box, undefined, { at }));
  };
}
/** Lo mismo, para lo que ya tiene su `ref`: paleta, diálogos, visor. */
export function useLeave(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => leaves(ref.current), [ref]);
}

// ── Tu mensaje sale de la caja y llega a su lugar ─────────────────────────────

/** `from`: la conversación de donde sale (puede haber dos al lado). */
let launch: { rect: DOMRect; at: number; last: Element | null; from: ParentNode } | null = null;
/** Tu mensaje va en camino: mientras, la conversación no se desliza (cambiaría el lugar al que llega). */
export const launching = () => !!launch && performance.now() - launch.at < 1200;
const lastMine = (from: ParentNode) => [...from.querySelectorAll(".conv-col .me")].pop() ?? null;
/** Mandaste: la conversación te lleva a tu mensaje aunque leyeras arriba o hubieras abierto algo (chat.tsx). */
export const SENDS = "pilas:manda";
/** Al mandar: de dónde sale. */
export function launchFrom(box: Element | null | undefined) {
  if (!box) return;
  const from = box.closest(".pane") ?? document;
  launch = { rect: box.getBoundingClientRect(), at: performance.now(), last: lastMine(from), from };
  from.querySelector(".conv-scroll")?.dispatchEvent(new CustomEvent(SENDS));
}
/** Tras acomodar la conversación: si ya está tu mensaje, llega desde la caja. */
export function landMessage() {
  if (!launch) return;
  if (performance.now() - launch.at > 4000) return void (launch = null);
  // La caja de una conversación nueva se quita al abrirla: se busca en la que quedó.
  const me = lastMine(launch.from.isConnected ? launch.from : document);
  if (!me || me === launch.last) return;
  const { rect } = launch;
  launch = null;
  if (reducedMotion()) return;
  const b = me.getBoundingClientRect();
  (me as HTMLElement).style.animation = "none";
  ride(new Map([[me as HTMLElement, [Math.min(0, rect.left - b.left) / 3, rect.top - b.top] as const]]), { time: "emph" });
  me.animate([{ opacity: 0.4 }, { opacity: 1 }], play("emph", "travel"));
  moving(ms("emph"));
}
