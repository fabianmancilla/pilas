/**
 * El vidrio (docs/DESIGN.md › Vidrio). Un lienzo WebGL2 detrás de la interfaz dibuja la luz del fondo y cada pieza de
 * vidrio en su lugar: refracta lo que tiene atrás, refleja el haz y proyecta su sombra. El texto y los controles siguen
 * siendo HTML normal, encima.
 *
 * Qué es de vidrio lo dice UNA lista, `PIECES`: aquí se agrega una pieza nueva, sin tocar su hoja de estilo. A cada
 * elemento se le pone `data-gl` y tokens.css le quita su fondo. Sin WebGL, o con «Vidrio: Sólido», nadie lo lleva y
 * valen los fondos de los tokens.
 *
 * Lo que flota (menús, diálogos, avisos, paneles encima en una ventana angosta) es sólido y nada de adentro es de
 * vidrio: el lienzo va detrás de todo, así que quedaría tapado.
 *
 * Batería: a cuadro completo solo mientras se mueve una pieza o el vidrio mismo (la luz tras el cursor, una onda). Si
 * cambia la página pero ninguna pieza se movió, como cuando llega texto, no se dibuja de más: la gráfica es la misma que
 * usan los modelos de este equipo. En reposo la luz avanza a pocos cuadros, y con la ventana oculta o sin foco y sin nada
 * corriendo, se detiene.
 */
import { FINAL, GLASS, SCENE, VS } from "./glass-shaders";
import { isNight, isStill, onLook } from "./look";
import { clipped, current, dueIn, MOVES, ms as time, stretched, tick } from "./motion";

export type Material = "slab" | "clear" | "matte" | "campo" | "gota" | "violet" | "teal" | "solid" | "aqua" | "aura";

/** Gana la primera que coincide: de lo particular a lo general. */
export const PIECES: Array<[Material, string]> = [
  // Paneles y hojas.
  ["slab", ".app > .nav-panel, .app > .now-panel, .main .lienzo, .main .panel, .main .np"],
  // Estado: lo que corre es una gota con líquido (Badge.tsx › Filo).
  ["gota", ".filo.is-work, .filo.is-queue"],
  // Lo apagado no lleva color.
  ["clear", ".btn:disabled:not(.is-sending), .cbtn--send:disabled"],
  // Contestar desde Inicio.
  ["teal", ".att-box .reply-box .btn--primary:not(:disabled)"],
  // Con varias tarjetas, solo se enciende la acción de la tarjeta donde estás.
  ["matte", ".is-calm:not(:hover, :focus-within) :is(.btn--primary:not(.split-btn *), .split-btn)"],
  // Acciones y lo encendido.
  ["solid", ".cbtn--send, .ini-side .st-icon.done"],
  ["violet", ".newtask, .btn--primary:not(.split-btn *), .split-btn:has(.btn--primary), button.primary, .bank-slot.is-on:not(.is-ask), .sw[aria-checked=\"true\"]"],
  // Campos.
  ["campo", ".well, .compose, .reply-box textarea, .start-box > textarea, .sa-steer textarea, .wcard .dlg-text, .line-form textarea"],
  // Con color: la caja para empezar, y lo que te espera para seguir.
  ["aqua", ".start-box"],
  ["aura", ".dec, .att-box.is-need, .wcard.is-need"],
  // Botones, tu mensaje y la opción elegida.
  ["matte", ".btn:not(.btn--ghost, .split-btn *), .split-btn, .segmented > .ind, .me > div:not(.att-sent)"],
  // Tarjetas y lo demás.
  [
    "clear",
    ".att-box, .wcard, .sa-group, .dopt, .lane-card, .vf-card, .say .blk, .handoff, .mr-tray, .fork-note, .ini-side > .now-row:is(.is-work, .is-queue, .is-new, .is-turn, .is-fail), .segmented, .nav-scroll > .ind.is-set, .nav-tool[aria-current=\"page\"], .bank-slot, .sw, .team-card, .ag-cap, .sk-card, .mm-card, .mm-rcard, .mm-fresh, .mm-tl-card, .con-card, .con-form, .git-card, .pf, .np-card, .rm-plan, .rt-editor, .proposal, .history-entry, .file-list, .mm-map-note, .tg-pair",
  ],
];
const ALL = PIECES.map(([, s]) => s).join(", ");
/** Lo sólido: adentro no hay vidrio. */
const FLOAT = ".pop-menu, .cal, .palette-overlay, .dialog, .mr-panel, .viewer, .find, .toasts, .tip, .outview, .jump, .se-va";
const BUTTON = "button, .split-btn, .segmented, .segmented > .ind, .bank-slot, .sw";
/** Cuánto volumen lleva cada clase de pieza: 1 = una placa con todo su relieve. */
const RELIEF = { campo: 0.1, boton: 0.3, gota: 0.55, tarjeta: 0.5, placa: 0.75 };

// ───────────── Materiales ─────────────
const hx = (s: string) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16) / 255);
/**
 * c: color en las cuatro esquinas · A: cuánto tapa · ab: cuánto tiñe lo de atrás · ro: esmerilado · be: canto ·
 * rf: refracción · th: altura (sombra) · sa: fuerza de la sombra · ca: luz que deja pasar · rk: reflejo ·
 * sc: color de la sombra · cc: color de esa luz
 */
const mat = (c: string, A: number, ab: number, ro: number, be: number, rf: number, th: number, sa: number, ca: number, rk: number, sc: string, cc: string) => [...c.split(" ").flatMap(hx), ...hx(sc), ...hx(cc), A, ab, ro, be, rf, th, sa, ca, rk];
type Look = { scene: number[]; veil: number; k: Record<Material, number[]> };
/** La luz del fondo: claro, medio, bajo, sombra, veta fría, veta cálida, mancha, mota · fuerza del color. */
const light = (s: string, k: number) => [...s.split(" ").flatMap(hx), k];
const NIGHT: Look = {
  scene: light("#6a5c70 #3b3a54 #23253a #12141f #2fa9b4 #a14d9c #5f4bd0 #b9aee8", 0.62),
  veil: 0.3,
  k: {
    slab: mat("#2b293c #1f2130 #232338 #292440", 1.02, 0, 4, 13, 34, 36, 0.62, 0.42, 0.42, "#0b0b18", "#b9a4ff"),
    clear: mat("#8f95c4 #8f95c4 #8f95c4 #8f95c4", 0.12, 0, 1.6, 12, 28, 15, 0.44, 0.34, 0.5, "#0c0c1a", "#a8b4ff"),
    matte: mat("#6f6990 #575272 #645e80 #4f4a6a", 0.58, 0, 5, 9, 14, 19, 0.5, 0.2, 0.5, "#0b0b18", "#cbbcff"),
    campo: mat("#7d7799 #706a8d #777193 #6b6588", 0.6, 0, 3.2, 9, 20, 19, 0.5, 0.2, 0.42, "#0b0b18", "#cbbcff"),
    gota: mat("#cdc7f6 #857ed8 #5650a6 #5f929e", 0.1, 0, 0.9, 5, 12, 12, 0.6, 0.6, 0.6, "#0b0b18", "#cbbcff"),
    violet: mat("#7d69c2 #5048aa #926fc5 #5b51b8", 0.7, 0.9, 3, 13, 26, 19, 0.72, 1, 0.8, "#333068", "#d1aeec"),
    teal: mat("#407480 #2c5a67 #518e8e #34676f", 0.76, 0.9, 3, 13, 26, 19, 0.66, 1, 0.8, "#2b4e57", "#b8f9ed"),
    solid: mat("#807bd8 #5a55c2 #6f68d3 #5551bd", 0.92, 0.6, 2, 10, 14, 13, 0.55, 0.4, 0.6, "#1d1c42", "#c9bcee"),
    aqua: mat("#5f97a8 #46538a #3f8794 #4d508f", 0.5, 0.3, 2.6, 15, 36, 19, 0.52, 0.8, 0.7, "#0c1624", "#86f2ff"),
    aura: mat("#5e3435 #352b5e #4e2849 #1d434b", 0.96, 0.3, 2.6, 17, 42, 24, 0.55, 1, 0.7, "#140f2a", "#ff9fe0"),
  },
};
const DAY: Look = {
  scene: light("#ecebf5 #dcdcec #cbd0e6 #b0b5d3 #8fd3da #e3b4dc #b3a6f0 #ffffff", 0.5),
  veil: 0.12,
  k: {
    slab: mat("#ffffff #f3f4fb #f6f5fc #fbf6fc", 0.8, 0, 4, 13, 30, 34, 0.3, 0.35, 0.26, "#6a6c98", "#ffffff"),
    clear: mat("#ffffff #ffffff #ffffff #ffffff", 0.62, 0, 1.6, 12, 26, 14, 0.26, 0.34, 0.24, "#6a6c98", "#ffffff"),
    matte: mat("#ffffff #efeef9 #f7f6fd #e8e7f5", 0.86, 0, 5, 9, 14, 17, 0.34, 0.2, 0.24, "#63659a", "#ffffff"),
    campo: mat("#ffffff #ffffff #ffffff #fdfcff", 0.94, 0, 3.2, 9, 18, 17, 0.3, 0.2, 0.2, "#63659a", "#ffffff"),
    gota: mat("#b3a9f5 #7467d6 #5247b4 #6db0bd", 0.16, 0, 0.9, 5, 12, 11, 0.42, 0.6, 0.34, "#5d5f95", "#ffffff"),
    violet: mat("#6a5bc4 #4b40a5 #7359b8 #5247b0", 0.94, 0.7, 3, 13, 24, 18, 0.5, 0.9, 0.34, "#6d65b8", "#e6d6ff"),
    teal: mat("#32707d #235866 #38787b #28616b", 0.95, 0.7, 3, 13, 24, 18, 0.46, 0.9, 0.34, "#5c93a0", "#c9fbf2"),
    solid: mat("#7a72d8 #584fc0 #6b63d0 #524ab8", 0.96, 0.6, 2, 10, 14, 13, 0.42, 0.4, 0.26, "#6a63b4", "#e2dcff"),
    aqua: mat("#c4ebef #d3d6f6 #c3e8ea #d8d5f5", 0.62, 0.2, 2.6, 15, 34, 18, 0.3, 0.7, 0.32, "#6b84a8", "#e8ffff"),
    aura: mat("#ffd9cc #ddd3fa #f6cfe8 #cfeaf0", 0.7, 0.2, 2.6, 17, 38, 22, 0.32, 0.9, 0.32, "#8a6ea0", "#fff0fb"),
  },
};

// ───────────── Arranque ─────────────
type Prog = { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> };
type Clip = { el: Element; top: number; bottom: number; x: boolean };
type Item = { el: HTMLElement; kind: Material; work: boolean; relief: number; z: number; r: number; id: number; clips: Clip[]; w: number; born: number; hover: number; level: number; /** Desde cuándo se está yendo (0 = se queda). */ out: number; /** Su acomodo en el cuadro anterior y, si cambió de alto, desde cuál crece. */ was: DOMRect | null; grow: { from: DOMRect; ride: Readonly<{ left: number }>; up: boolean } | null };
/** Una pieza a la vista: dónde está (`b`) y qué parte deja ver su desplazable (`k`). */
type Spot = { i: Item; b: DOMRect; k: number[] };

/** Enciende el vidrio en `cv`. Devuelve cómo apagarlo, o `null` si aquí no hay WebGL2. */
export function startGlass(cv: HTMLCanvasElement): (() => void) | null {
  const gl = cv.getContext("webgl2", { alpha: false, antialias: false, powerPreference: "low-power" });
  const app = document.querySelector<HTMLElement>(".app");
  if (!gl || !app) return null;
  const root = document.documentElement;
  const build = (fs: string): Prog => {
    const p = gl.createProgram()!;
    for (const [type, code] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, fs]] as const) {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, code);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "sombreador");
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    const u: Prog["u"] = {};
    for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number; i < n; i++) {
      const name = gl.getActiveUniform(p, i)!.name;
      u[name.replace("[0]", "")] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  };
  let scene: Prog, glass: Prog, final: Prog;
  try {
    scene = build(SCENE);
    glass = build(GLASS);
    final = build(FINAL);
  } catch (e) {
    console.error("Vidrio: no compiló; se queda el sólido.", e);
    return null;
  }
  gl.bindVertexArray(gl.createVertexArray());

  // ───────────── Lienzo: dos capas que se turnan; cada nivel de vidrio ve la anterior ─────────────
  let W = 0, H = 0, D = 0, cap = 2;
  let tex: WebGLTexture[] = [], /** Un marco por nivel: en el 0 se dibuja; los demás, cada uno la mitad del anterior, son lo borroso. */ fbo: WebGLFramebuffer[][] = [];
  function size() {
    const w = innerWidth, h = innerHeight, d = Math.min(devicePixelRatio || 1, cap);
    if (w === W && h === H && d === D) return;
    [W, H, D] = [w, h, d];
    cv.width = Math.round(W * D);
    cv.height = Math.round(H * D);
    tex.forEach((x) => gl!.deleteTexture(x));
    fbo.flat().forEach((x) => gl!.deleteFramebuffer(x));
    tex = [];
    fbo = [];
    for (let i = 0; i < 2; i++) {
      const x = gl!.createTexture()!;
      gl!.bindTexture(gl!.TEXTURE_2D, x);
      gl!.texStorage2D(gl!.TEXTURE_2D, 5, gl!.RGBA8, cv.width, cv.height);
      gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_MIN_FILTER, gl!.LINEAR_MIPMAP_LINEAR);
      gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_S, gl!.CLAMP_TO_EDGE);
      gl!.texParameteri(gl!.TEXTURE_2D, gl!.TEXTURE_WRAP_T, gl!.CLAMP_TO_EDGE);
      tex.push(x);
      fbo.push(
        [0, 1, 2, 3, 4].map((l) => {
          const f = gl!.createFramebuffer()!;
          gl!.bindFramebuffer(gl!.FRAMEBUFFER, f);
          gl!.framebufferTexture2D(gl!.FRAMEBUFFER, gl!.COLOR_ATTACHMENT0, gl!.TEXTURE_2D, x, l);
          return f;
        }),
      );
    }
  }

  // ───────────── Qué piezas hay ─────────────
  const known = new WeakMap<Element, Item>();
  const ro = new ResizeObserver(() => follow(300));
  let items: Item[] = [], tagged = new Set<HTMLElement>(), dirty = true, uid = 1;
  const narrow = matchMedia("(max-width: 899px)");
  /** Las piezas de ahora. Contesta si alguna llegó, se fue o se ve distinta. */
  function collect(): boolean {
    dirty = false;
    let changed = false;
    // Ventana angosta con un panel encima: ese panel es sólido.
    const over = narrow.matches && app!.matches(".side-open, .now-open, .scrim-out, .dragging");
    const solid = over ? `${FLOAT}, .app > .nav-panel, .app > .now-panel` : FLOAT;
    const next = new Set<HTMLElement>();
    const scrolls = new Map<Element, Clip | null>();
    const clipOf = (el: Element) => {
      let c = scrolls.get(el);
      if (c !== undefined) return c;
      const s = getComputedStyle(el);
      const y = /auto|scroll/.test(s.overflowY), x = /auto|scroll/.test(s.overflowX);
      c = y || x ? { el, x: !y, top: parseFloat(s.getPropertyValue("--fade-top")) || 0, bottom: parseFloat(s.getPropertyValue("--fade-bottom")) || 0 } : null;
      scrolls.set(el, c);
      return c;
    };
    const found: Item[] = [];
    for (const el of app!.querySelectorAll<HTMLElement>(ALL)) {
      if (el.closest(solid)) continue;
      const kind = PIECES.find(([, s]) => el.matches(s))![0];
      const clips: Clip[] = [];
      let z = 0;
      for (let a = el.parentElement; a && a !== app; a = a.parentElement) {
        if (a.dataset.gl && next.has(a)) z++;
        const c = clipOf(a);
        if (c) clips.push(c);
      }
      let it = known.get(el);
      if (!it) known.set(el, (it = { el, kind, work: false, relief: 0, z, r: 0, id: (uid++ % 97) + 1, clips, w: 0, born: 0, hover: 0, level: 0, out: 0, was: null, grow: null }));
      const work = el.classList.contains("is-work");
      const relief = kind === "campo" ? RELIEF.campo : kind === "gota" ? RELIEF.gota : kind === "slab" ? RELIEF.placa : el.matches(BUTTON) || el.closest("button") ? RELIEF.boton : RELIEF.tarjeta;
      const r = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
      it.out = el.closest(".gone, .ghost") ? it.out || t : 0;
      if (!tagged.has(el) || it.kind !== kind || it.work !== work || it.relief !== relief || it.z !== z || it.r !== r) changed = true;
      Object.assign(it, { kind, work, relief, z, r, clips });
      if (el.dataset.gl !== kind) el.dataset.gl = kind;
      next.add(el);
      found.push(it);
    }
    for (const el of tagged)
      if (!next.has(el)) {
        delete el.dataset.gl;
        ro.unobserve(el);
        changed = true;
      }
    for (const el of next) if (!tagged.has(el)) ro.observe(el);
    tagged = next;
    items = found.sort((a, b) => a.z - b.z);
    return changed;
  }

  // ───────────── Dónde está cada una ─────────────
  /**
   * Lo que cambia de tamaño: el acomodo ya está listo y el vidrio llega hasta ahí en su lienzo (dibujarlo así no cuesta
   * acomodo), al paso de lo que viaja a su alrededor (motion.ts). Una hoja y la caja, de lado, al abrir o recoger un panel; una
   * tarjeta, de alto. Si nada viaja, se ve como quedó: lo de al lado ya está en su lugar.
   */
  const settle = (i: Item, b: DOMRect): DOMRect => {
    const was = i.was, side = stretched(i.el, b);
    i.was = b;
    if (side) return side;
    const ride = current();
    if (was && ride && (i.relief === RELIEF.tarjeta || i.relief === RELIEF.campo) && Math.abs(b.height - was.height) > 3 && Math.abs(b.width - was.width) < 1)
      i.grow = { from: i.grow ? tall(i.grow, was) : was, ride, up: Math.abs(b.bottom - was.bottom) < Math.abs(b.top - was.top) };
    if (i.grow && !i.grow.ride.left) i.grow = null;
    return i.grow ? tall(i.grow, b) : b;
  };
  const tall = (g: NonNullable<Item["grow"]>, b: DOMRect) => {
    const h = b.height + (g.from.height - b.height) * g.ride.left;
    return new DOMRect(b.left, g.up ? b.bottom - h : b.top, b.width, h);
  };
  let spots: Spot[] = []; // lo que se dibujó la última vez
  function place(): Spot[] {
    const w = innerWidth, h = innerHeight, rects = new Map<Element, DOMRect>(), out: Spot[] = [], rides = !!current();
    const rect = (e: Element) => {
      let r = rects.get(e);
      if (!r) rects.set(e, (r = e.getBoundingClientRect()));
      return r;
    };
    for (const i of items) {
      const b = settle(i, rect(i.el));
      if (b.width < 2 || b.height < 2) {
        i.w = 0;
        continue;
      }
      const k = [-1e4, -1e4, 1e4, 1e4];
      for (const c of i.clips) {
        const q = rect(c.el);
        k[0] = Math.max(k[0], q.left);
        k[2] = Math.min(k[2], q.right);
        if (c.x) continue;
        k[1] = Math.max(k[1], q.top + c.top);
        k[3] = Math.min(k[3], q.bottom - c.bottom);
      }
      if (rides) for (const [c, side] of clipped(i.el)) side === "left" ? (k[0] = Math.max(k[0], rect(c).left)) : (k[2] = Math.min(k[2], rect(c).right));
      if (b.bottom < Math.max(-60, k[1] - 60) || b.top > Math.min(h + 60, k[3]) || b.right < Math.max(-60, k[0] - 60) || b.left > Math.min(w, k[2])) continue;
      out.push({ i, b, k });
    }
    return out;
  }
  const far = (a: number, b: number) => Math.abs(a - b) > 0.1;
  const moved = (now: Spot[]) =>
    now.length !== spots.length ||
    now.some(({ i, b, k }, n) => {
      const o = spots[n];
      return o.i !== i || far(b.left, o.b.left) || far(b.top, o.b.top) || far(b.width, o.b.width) || far(b.height, o.b.height) || k.some((v, j) => far(v, o.k[j]));
    });

  // ───────────── La luz sigue al cursor, despacio ─────────────
  const ptr = { x: 0, y: 0, on: false }, lt = { x: 0.3, y: 0.25 }, rip = { x: 0, y: 0, t: -9 };
  let over: Element | null = null, calm: Element | null = null;

  // ───────────── Un cuadro ─────────────
  const set = (P: Prog, o: Record<string, number | number[]>) => {
    for (const k in o) {
      const l = P.u[k], v = o[k];
      if (!l) continue;
      if (typeof v === "number") gl.uniform1f(l, v);
      else if (v.length === 2) gl.uniform2fv(l, v);
      else if (v.length === 4) gl.uniform4fv(l, v);
      else gl.uniform3fv(l, v);
    }
  };
  const quad = (P: Prog, x: number, y: number, w: number, h: number) => {
    gl.uniform4f(P.u.Q, x, y, w, h);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };
  let t = 0, last = 0, frames = 0, total = 0, slow = 0, live = false, fade = false, stale = false;
  /** `row`: el cuadro anterior también se dibujó. */
  function draw(ms: number, row = false, now?: Spot[]) {
    const still = isStill(), look = isNight() ? NIGHT : DAY;
    const gap = (ms - last) / 1000, dt = Math.min(0.1, Math.max(0, gap));
    last = ms;
    if (!still) t += dt;
    frames++;
    total++;
    // Si la máquina no alcanza, baja la resolución antes que los cuadros (solo cuenta cuadros seguidos).
    if (frames > 40 && gap < 0.09 && row) {
      slow = slow * 0.96 + dt * 0.04;
      if (slow > 0.038 && cap > 1.25) {
        cap -= 0.25;
        slow = 0.016;
        frames = 0;
      }
    }
    size();
    if (dirty) {
      collect();
      now = undefined;
    }
    const seen = (spots = now ?? place());
    const ix = 0.34 + 0.24 * Math.sin(t * 0.31), iy = 0.28 + 0.2 * Math.cos(t * 0.23);
    const tx = ptr.on && !still ? (ptr.x / W) * 0.8 + ix * 0.2 : ix, ty = ptr.on && !still ? (ptr.y / H) * 0.8 + iy * 0.2 : iy;
    const f = 1 - Math.exp(-dt * 4.5);
    lt.x += (tx - lt.x) * f;
    lt.y += (ty - lt.y) * f;
    const U = { R: [W, H], L: [W * (-0.15 + 0.75 * lt.x), H * (-0.45 + 0.6 * lt.y)], Z: [W * (0.26 + 0.44 * lt.x), H * 0.45], t: t + 20, D, N: look.veil };
    gl!.viewport(0, 0, cv.width, cv.height);
    gl!.disable(gl!.BLEND);
    gl!.bindFramebuffer(gl!.FRAMEBUFFER, fbo[0][0]);
    gl!.useProgram(scene.p);
    set(scene, { ...U, ck: look.scene[24], sy: 0 });
    gl!.uniform3fv(scene.u.k, look.scene.slice(0, 24));
    quad(scene, 0, 0, W, H);
    let a = 0;
    // No con `generateMipmap`: en WebKit le cuesta unos 84 MB al proceso de gráficos.
    const mip = (i: number) => {
      for (let l = 1; l < 5; l++) {
        gl!.bindFramebuffer(gl!.READ_FRAMEBUFFER, fbo[i][l - 1]);
        gl!.bindFramebuffer(gl!.DRAW_FRAMEBUFFER, fbo[i][l]);
        gl!.blitFramebuffer(0, 0, cv.width >> (l - 1), cv.height >> (l - 1), 0, 0, cv.width >> l, cv.height >> l, gl!.COLOR_BUFFER_BIT, gl!.LINEAR);
      }
      gl!.bindTexture(gl!.TEXTURE_2D, tex[i]);
    };
    mip(0);
    gl!.useProgram(glass.p);
    set(glass, { ...U, X: 0.7, rp: [rip.x, rip.y, Math.min(9, t - rip.t)] });

    live = fade = stale = false;
    const born = (time("panel") || 1) / 1000, out = (time("out") || 1) / 1000;
    for (const { i, b } of seen) {
      // La hoja que releva a otra al cambiar de sección nace entera: aparecer poco a poco se veía como recarga. La copia de
      // lo que se va también, para apagarse desde donde estaba.
      // Lo que trae un panel que entra ya viene con él.
      if (!i.w) i.born = (i.kind === "slab" && total > 60) || i.out || (current() && i.el.closest(".now-panel")) ? t - 1 : t + Math.max(frames < 5 ? 0 : Math.min(0.16, b.top / 4800), dueIn(i.el) / 1000);
      i.w = b.width;
    }
    for (const z of [...new Set(seen.map((s) => s.i.z))].sort((x, y) => x - y)) {
      const s = 1 - a;
      gl!.bindFramebuffer(gl!.READ_FRAMEBUFFER, fbo[a][0]);
      gl!.bindFramebuffer(gl!.DRAW_FRAMEBUFFER, fbo[s][0]);
      gl!.blitFramebuffer(0, 0, cv.width, cv.height, 0, 0, cv.width, cv.height, gl!.COLOR_BUFFER_BIT, gl!.NEAREST);
      gl!.bindFramebuffer(gl!.FRAMEBUFFER, fbo[s][0]);
      gl!.bindTexture(gl!.TEXTURE_2D, tex[a]);
      gl!.enable(gl!.BLEND);
      gl!.blendFunc(gl!.ONE, gl!.ONE_MINUS_SRC_ALPHA);
      for (const { i, b, k } of seen) {
        if (i.z !== z) continue;
        const c = look.k[i.kind], hw = b.width / 2, hh = b.height / 2, mn = Math.min(hw, hh);
        const q = Math.min(1, mn / 19), th = c[23] * q * i.relief;
        let ap = still ? 1 : Math.min(1, Math.max(0, (t - i.born) / born));
        if (i.out) ap *= Math.max(0, 1 - (t - i.out) / out);
        if (ap < 1 || i.grow) fade = true;
        i.hover += ((i.el === over ? 1 : 0) - i.hover) * (1 - Math.exp(-dt * 12));
        let lv = -1, ag = 0;
        if (i.kind === "gota") {
          // Nivel conocido (--k) o ninguno: sin él va y viene, no se inventa. Si dice cuándo dio su última señal
          // (`data-at`, un subagente), se agita al llegar y se va calmando: quieta es que no hay novedades.
          const known = i.el.style.getPropertyValue("--k"), work = i.work, at = +(i.el.dataset.at ?? 0);
          const sway = at ? (0.03 + 0.25 * Math.exp(-Math.max(0, Date.now() - at) / 2600)) * Math.sin(t * 2.4 + i.id) : 0.2 * Math.sin(t * 1.1 + i.id);
          ag = work ? 1 : 0;
          if (work) live = true;
          const to = !work ? 0 : known ? +known : 0.5 + sway;
          i.level = still ? to : i.level + (to - i.level) * (1 - Math.exp(-dt * 3.2));
          lv = i.level;
        }
        const pd = th * 1.7 + 22;
        gl!.uniform3fv(glass.u.c, c.slice(0, 12));
        set(glass, {
          sc: c.slice(12, 15), cc: c.slice(15, 18), A: c[18], ab: c[19], ro: c[20] * q, rl: i.relief,
          be: Math.max(2, Math.min(c[21], mn * 0.8) * Math.sqrt(i.relief)), rf: c[22] * q, th, sa: c[24] * (0.45 + 0.55 * i.relief),
          ca: c[25] * q * q * i.relief, ts: i.kind === "slab" ? 0.16 : 0.62, rk: c[26], B: [b.left + hw, b.top + hh, hw, hh], r: Math.min(i.r, mn),
          ap: ap * ap * (3 - 2 * ap), hv: i.hover, id: i.id, lv, ag, K: k,
        });
        quad(glass, b.left - pd, b.top - pd, b.width + pd * 2, b.height + pd * 2);
      }
      gl!.disable(gl!.BLEND);
      a = s;
      mip(a);
    }
    gl!.bindFramebuffer(gl!.FRAMEBUFFER, null);
    gl!.useProgram(final.p);
    set(final, U);
    gl!.bindTexture(gl!.TEXTURE_2D, tex[a]);
    quad(final, 0, 0, W, H);
  }

  // ───────────── Cuándo se dibuja ─────────────
  let raf = 0, timer = 0, until = 0, watch = 0, drew = false, dead = false;
  /**
   * Cada cuánto se dibuja aunque nada se mueva de lugar: una pieza que aparece, a 60 cuadros. En reposo, el líquido de lo
   * que corre, a 25; la luz sola, a 12; sin foco, solo si algo corre.
   */
  const pace = () => (fade ? 16 : isStill() ? 0 : document.hasFocus() ? (live ? 40 : 80) : live ? 100 : 0);
  const plan = () => {
    if (dead || raf || document.hidden) return;
    if (fade || current() || performance.now() < Math.max(until, watch)) return void (raf = requestAnimationFrame(frame));
    drew = false;
    clearTimeout(timer);
    const ms = pace();
    if (ms) timer = window.setTimeout(() => (raf ||= requestAnimationFrame(frame)), last + ms - performance.now());
  };
  function frame(ms: number) {
    raf = 0;
    if (dead) return;
    tick(ms);
    if (dirty && collect()) stale = true;
    const row = drew, every = pace(), now = place();
    // La luz tras el cursor es suave: con 60–80 cuadros basta, aunque el monitor dé más. Lo que se mueve de lugar va a todos.
    drew = stale || (ms < until && ms - last > 12.5) || (!!every && ms - last > every - 2) || moved(now);
    if (drew) draw(ms, row, now);
    plan();
  }
  const go = () => {
    if (raf || dead || document.hidden) return;
    clearTimeout(timer);
    raf = requestAnimationFrame(frame);
  };
  /** Se mueve el vidrio mismo (la luz tras el cursor, una onda, otro tema): a cuadro completo. */
  function wake(ms: number) {
    until = Math.max(until, performance.now() + ms);
    go();
  }
  /** Cambió la página: en cada cuadro se mira dónde está cada pieza, y solo se dibuja si alguna se movió. */
  function follow(ms: number) {
    watch = Math.max(watch, performance.now() + ms);
    go();
  }

  const off = new AbortController();
  const on = (el: EventTarget, types: string, fn: (e: never) => void, capture = false) => types.split(" ").forEach((k) => el.addEventListener(k, fn as EventListener, { signal: off.signal, passive: true, capture }));
  const recollect = (ms: number) => ((dirty = true), wake(ms));
  on(window, "resize", () => recollect(500));
  on(window, "scroll", () => follow(260), true);
  on(window, "focus blur", () => wake(200));
  on(document, "visibilitychange", () => wake(200));
  on(document, "transitionrun animationstart", () => follow(520), true);
  // Lo que mueve `el.animate` no avisa solo (motion.ts).
  on(document, MOVES, (e: CustomEvent<number>) => follow(e.detail + 60));
  on(window, "pointermove", (e: PointerEvent) => {
    [ptr.x, ptr.y, ptr.on] = [e.clientX, e.clientY, true];
    const el = e.target as Element | null;
    over = el?.closest?.("button[data-gl], .split-btn[data-gl]") ?? null;
    const c = el?.closest?.(".is-calm") ?? null;
    if (c !== calm) {
      calm = c;
      dirty = true;
    }
    wake(500);
  });
  on(window, "focusin focusout", () => recollect(300));
  on(root, "pointerleave", () => {
    ptr.on = false;
    over = null;
    wake(900);
  });
  on(window, "pointerdown", (e: PointerEvent) => {
    [rip.x, rip.y, rip.t] = [e.clientX, e.clientY, t];
    wake(1200);
  });
  // Lo que mueve piezas sin desplazar ni cambiar clases: una imagen o la letra que llega, un campo que crece.
  on(document, "load input toggle", () => follow(300), true);
  void document.fonts?.ready.then(() => follow(300));
  /** ¿Pudo llegar, irse o cambiar una pieza? No con puro texto (cada letra que escribes), ni con la misma clase puesta otra vez, ni dentro de un mensaje. */
  const matters = (m: MutationRecord) => {
    const el = m.target as Element;
    if (m.attributeName === "style") return el.classList.contains("task") && !current();
    if (m.type === "attributes" ? m.oldValue === el.getAttribute(m.attributeName!) : [...m.addedNodes, ...m.removedNodes].every((n) => n.nodeType !== 1)) return false;
    return !el.closest(".md");
  };
  const mo = new MutationObserver((ms) => {
    // Antes de pintar: una pieza nueva nunca se ve con el fondo que le quitamos.
    if (ms.some(matters) && collect()) stale = true;
    // El nivel de una gota va en su estilo: cambia sin que nada se mueva.
    if (ms.some((m) => m.attributeName === "style" && (m.target as HTMLElement).dataset.gl === "gota")) stale = true;
    follow(420);
  });
  mo.observe(app, { childList: true, subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ["class", "style", "disabled", "aria-current", "aria-checked", "aria-selected"] });
  // El tema cambia con el lienzo ya pintado: la transición toma los dos juntos.
  const offLook = onLook(() => {
    dirty = true;
    draw(performance.now());
    wake(700);
  });
  const stop = () => {
    if (dead) return;
    dead = true;
    off.abort();
    mo.disconnect();
    ro.disconnect();
    offLook();
    cancelAnimationFrame(raf);
    clearTimeout(timer);
    root.classList.remove("gpu");
    for (const el of tagged) delete el.dataset.gl;
  };
  on(cv, "webglcontextlost", stop as () => void);

  root.classList.add("gpu");
  collect();
  draw(performance.now());
  wake(1200);
  if (import.meta.env.DEV || "__PILAS_MOCK" in window)
    (window as unknown as Record<string, unknown>).__glass = {
      draw: (ms: number) => (draw(ms), gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4))),
      state: () => ({ pieces: items.length, D, live, total }),
    };
  return stop;
}
