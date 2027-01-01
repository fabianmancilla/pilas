/**
 * Cuándo se dibuja el vidrio (src/ui/glass.ts). Los modelos de este equipo usan la misma gráfica: si el lienzo se
 * redibuja sin parar mientras llega texto, escriben hasta un 20 % más lento. Aquí corre el de verdad, con un reloj
 * simulado y una pantalla de 165 Hz, sin navegador ni gráfica.
 *   node scripts/ui/vidrio-test.ts
 */
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({
  resolve: resolveTs,
  // `import.meta.env` lo pone Vite.
  load(url, context, next) {
    const r = next(url, context);
    return url.endsWith("/src/ui/glass.ts") ? { ...r, source: `import.meta.env = { DEV: false }; ${Buffer.from(r.source as Buffer)}` } : r;
  },
});

/** Los tiempos con que entra y se va una pieza, como están en tokens.css. */
const TIMES = Object.fromEntries([...readFileSync(new URL("../../src/ui/tokens.css", import.meta.url), "utf8").matchAll(/(--t-[a-z]+):\s*([\d.]+m?s);/g)].map(([, k, v]) => [k, v]));

let bad = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(extra)}`}`);
};

// ───────────── Una página de mentira ─────────────
type Rect = [left: number, top: number, width: number, height: number];
class El extends EventTarget {
  sel: string;
  rect: Rect;
  parentElement: El | null;
  scrolls = false;
  dataset: Record<string, string> = {};
  vars: Record<string, string> = {};
  style = { getPropertyValue: (k: string) => this.vars[k] ?? "" };
  classList = { contains: (c: string) => this.sel.split(".").includes(c), add() {}, remove() {} };
  constructor(sel: string, rect: Rect, parent: El | null = null) {
    super();
    [this.sel, this.rect, this.parentElement] = [sel, rect, parent];
  }
  matches(s: string) {
    return s.split(", ").includes(this.sel);
  }
  closest() {
    return null;
  }
  getAttribute() {
    return "ahora";
  }
  getBoundingClientRect() {
    const [left, top, width, height] = this.rect;
    return { left, top, width, height, right: left + width, bottom: top + height };
  }
}
const app = new El(".app", [0, 0, 1280, 800]);
const sheet = new El(".main .lienzo", [260, 12, 1000, 776], app);
const chat = new El(".conv-scroll", [270, 60, 980, 600], sheet);
chat.scrolls = true;
const card = new El(".say .blk", [400, 300, 600, 120], chat);
const compose = new El(".compose", [400, 700, 600, 48], sheet);
const drop = new El(".filo.is-work", [300, 740, 12, 12], sheet);
let pieces = [sheet, card, compose];
/** Cuántas veces buscó piezas en toda la página. */
let looks = 0;
Object.assign(app, { querySelectorAll: () => (looks++, pieces) });

// ───────────── Reloj, pantalla y gráfica ─────────────
const FRAME = 1000 / 165;
let clock = 1000, uid = 1, focus = true;
let mutate = (_: unknown[]) => {}, frames = 0, shown: number[][] = [], boxes: number[][] = [];
const timers = new Map<number, { at: number; f: () => void }>(), rafs = new Map<number, (ms: number) => void>();
/** «Reducir movimiento» del sistema: cambia y avisa (look.ts guarda lo que dice el aviso). */
const hears: Array<(e: { matches: boolean }) => void> = [];
const still = { matches: false, addEventListener: (_: string, f: (e: { matches: boolean }) => void) => void hears.push(f) };
const setStill = (matches: boolean) => ((still.matches = matches), hears.forEach((f) => f({ matches })));
const win = Object.assign(new EventTarget(), {
  setTimeout: (f: () => void, ms = 0) => (timers.set(++uid, { at: clock + ms, f }), uid),
});
const doc = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => focus, documentElement: new El("html", app.rect), querySelector: () => app });
const calls: Record<string, (...a: never[]) => unknown> = {
  getShaderParameter: () => true,
  getProgramParameter: () => 1,
  getActiveUniform: () => ({ name: "B" }),
  getUniformLocation: () => "B",
  // `B`: el centro y la mitad del tamaño de cada pieza. El último paso va directo a la pantalla.
  uniform4fv: (l: string, v: number[]) => l === "B" && boxes.push(v),
  bindFramebuffer: (_: unknown, f: unknown) => f === null && (frames++, (shown = boxes), (boxes = [])),
};
const gl = new Proxy({}, { get: (_, k: string) => (/^[A-Z]/.test(k) ? k : (calls[k] ?? (() => ({})))) });
const globals = {
  window: win, document: doc, innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1.5,
  localStorage: { getItem: () => null },
  matchMedia: (q: string) => (q.includes("reduced-motion") ? still : { matches: false, addEventListener() {} }),
  getComputedStyle: (e: El) => ({ overflowY: e.scrolls ? "auto" : "visible", overflowX: "visible", borderTopLeftRadius: "14px", getPropertyValue: (k: string) => TIMES[k] ?? "" }),
  requestAnimationFrame: (f: (ms: number) => void) => (rafs.set(++uid, f), uid),
  cancelAnimationFrame: (n: number) => rafs.delete(n),
  clearTimeout: (n: number) => timers.delete(n),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  MutationObserver: class {
    constructor(f: typeof mutate) {
      mutate = f;
    }
    observe() {}
    disconnect() {}
  },
};
for (const [k, value] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
performance.now = () => clock;

/** Pasan `ms`; `each` ocurre cada `every` ms, antes de pintar. Contesta los cuadros por segundo y lo más que se despegó una pieza. */
function run(ms: number, every = 0, each: (n: number) => void = () => {}) {
  const end = clock + ms;
  let n = 0, next = clock, loose = 0;
  frames = 0;
  while (clock < end) {
    clock += FRAME;
    for (; every && next <= clock; next += every) each(n++);
    for (const [k, x] of [...timers]) if (x.at <= clock) (timers.delete(k), x.f());
    const now = [...rafs.values()];
    rafs.clear();
    for (const f of now) f(clock);
    for (const p of pieces) {
      const [l, t, w, h] = p.rect;
      loose = Math.max(loose, Math.min(...shown.map(([x, y, a, b]) => Math.abs(x - l - w / 2) + Math.abs(y - t - h / 2) + Math.abs(a - w / 2) + Math.abs(b - h / 2))));
    }
  }
  return { fps: Math.round((frames / ms) * 10000) / 10, frames, loose: Math.round(loose * 10) / 10 };
}
const text = () => mutate([{ type: "childList", attributeName: null, target: card, addedNodes: [{ nodeType: 3 }], removedNodes: [] }]);
const attr = (target: El, attributeName: string, oldValue = "antes") => mutate([{ type: "attributes", attributeName, target, oldValue }]);
const pointer = (type: string, clientX = 0, clientY = 0) => win.dispatchEvent(Object.assign(new Event(type), { clientX, clientY }));

const { startGlass } = await import("../../src/ui/glass.ts");
const stop = startGlass(Object.assign(new EventTarget(), { getContext: () => gl, width: 0, height: 0 }) as unknown as HTMLCanvasElement)!;
run(3000); // que termine de entrar

// ───────────── Lo que gasta ─────────────
const rest = run(4000);
check("en reposo, la luz avanza a 12 cuadros por segundo", rest.fps >= 11 && rest.fps <= 13.5, rest);
looks = 0;
let r = run(4000, 60, text);
check("con puro texto no vuelve a buscar piezas en toda la página", looks === 0, looks);
attr(card, "class", "ahora");
check("ni con la misma clase puesta otra vez", looks === 0, looks);
check("llega texto y ninguna pieza se mueve: los mismos que en reposo", r.fps <= rest.fps + 1, r);
r = run(4000, 60, () => (text(), win.dispatchEvent(new Event("scroll")), doc.dispatchEvent(new Event("animationstart"))));
check("aunque además se desplace o entre animado", r.fps <= rest.fps + 1, r);
r = run(4000, 60, (n) => (text(), n % 16 === 0 && (compose.rect[1] = compose.rect[1] === 700 ? 679 : 700)));
check("cada renglón que empuja una pieza cuesta un cuadro, y sale en su lugar", r.fps <= rest.fps + 2 && r.loose < 0.2, r);
pieces = [...pieces, drop];
attr(drop, "class");
run(1000);
r = run(4000, 60, text);
check("con algo corriendo, su líquido va a 25, también si llega texto", r.fps >= 20 && r.fps <= 26, r);
pieces = pieces.filter((p) => p !== drop);
attr(sheet, "class");
run(1000);
focus = false;
r = run(4000, 60, text);
check("sin foco y sin nada corriendo, no se dibuja aunque llegue texto", r.frames <= 1, r);
r = run(1000, 100, (n) => (text(), n === 3 && (card.rect[1] = 260)));
check("pero si el texto mueve una pieza, sí", r.frames === 1 && r.loose < 0.2, r);
focus = true;
win.dispatchEvent(new Event("focus"));
run(1000);

// ───────────── Lo que se tiene que ver ─────────────
doc.dispatchEvent(new Event("transitionrun"));
r = run(400, FRAME, () => (card.rect[1] += 0.7));
check("una pieza que viaja se dibuja en todos los cuadros, pegada a su lugar", r.fps > 160 && r.loose < 0.2, r);
r = run(400, FRAME, () => ((card.rect[1] -= 0.7), win.dispatchEvent(new Event("scroll"))));
check("al desplazarse, igual", r.fps > 160 && r.loose < 0.2, r);
run(1000);
const fresh = new El(".say .blk", [400, 460, 600, 80], chat);
pieces = [...pieces, fresh];
mutate([{ type: "childList", attributeName: null, target: chat, addedNodes: [{ nodeType: 1 }], removedNodes: [] }]);
r = run(FRAME);
check("una pieza nueva sale en el cuadro siguiente", r.frames === 1 && r.loose < 0.2, r);
r = run(300);
check("y entra a 60 cuadros por segundo", r.fps >= 45 && r.fps <= 90, r);
run(1000);
pointer("pointermove", 500, 300);
r = run(300, 30, (n) => pointer("pointermove", 500 + n * 9, 300));
check("la luz sigue al cursor a unos 80 cuadros por segundo: más no se nota y cuesta el doble", r.fps >= 55 && r.fps <= 95, r);
run(700);
r = run(2000);
check("y vuelve al reposo cuando para", r.fps <= rest.fps + 1, r);

// Movimiento reducido: la luz no avanza, así que nada se dibuja solo.
setStill(true);
pieces = [...pieces, drop];
attr(drop, "class");
run(1000);
r = run(2000, 60, text);
check("con el movimiento reducido, solo si algo cambia", r.frames === 0, r);
drop.vars["--k"] = "0.6";
attr(drop, "style");
r = run(1000);
check("y el nivel de una gota es un cambio", r.frames === 1, r);
setStill(false);

stop();
r = run(1000, 60, () => pointer("pointermove", 10, 10));
check("al apagarlo no queda nada pendiente", r.frames === 0 && !timers.size && !rafs.size, { ...r, timers: timers.size, rafs: rafs.size });

if (bad) process.exit(1);
