// Una ventana de Pilas en Chrome (o Edge) y en WebKit, que se manejan igual: la misma página, con teclas y ratón de verdad.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pausa, SALE } from "./banco.mjs";

export const MAC = process.platform === "darwin";

/** Se atoró el navegador o WebKit, no la interfaz: con la computadora muy cargada pasa, y se vuelve a intentar (`reparte`). */
export class Atorado extends Error {}
/** Manda órdenes numeradas y reparte las respuestas. Si una no llega en 30 s, `mata` a quien la debía; a uno muerto ya no se le manda. */
function correo(escribe, mata) {
  const espera = new Map();
  let n = 0, muerto;
  return {
    manda: (orden) => new Promise((ok, no) => {
      if (muerto) return no(new Atorado(muerto));
      const id = ++n, t = setTimeout(() => (acaba(new Atorado(`no contestó en 30 s: ${JSON.stringify(orden).slice(0, 160)}`)), mata()), 30_000);
      const acaba = (e, v) => (clearTimeout(t), espera.delete(id), e ? no(e) : ok(v));
      espera.set(id, acaba);
      escribe({ id, ...orden });
    }),
    llega: (id, error, v) => espera.get(id)?.(error && new Error(error), v),
    corta: (porque) => { muerto = porque; for (const acaba of [...espera.values()]) acaba(new Atorado(porque)); },
  };
}

// ───────────── Teclas ─────────────
// nombre: [código de Mac, letra de Mac, `key`, código de Windows]. Las que se escriben, su código de Mac es su lugar en LETRAS.
const NOMBRADAS = { Tab: [48, "\t", "Tab", 9], Enter: [36, "\r", "Enter", 13], Esc: [53, "\x1b", "Escape", 27], Borrar: [51, "\x7f", "Backspace", 8], Izq: [123, "\uF702", "ArrowLeft", 37], Der: [124, "\uF703", "ArrowRight", 39], Abajo: [125, "\uF701", "ArrowDown", 40], Arriba: [126, "\uF700", "ArrowUp", 38], Supr: [117, "\uF728", "Delete", 46], RePag: [116, "\uF72C", "PageUp", 33], AvPag: [121, "\uF72D", "PageDown", 34] };
const LETRAS = "asdfhgzxcv\0bqweryt123465=97-80]ou[ip\0lj'k;\\,/nm.\0 ";
const SIGNOS = { " ": ["Space", 32], "/": ["Slash", 191], ",": ["Comma", 188], ".": ["Period", 190], "-": ["Minus", 189], "=": ["Equal", 187], "[": ["BracketLeft", 219], "]": ["BracketRight", 221] };
const MODS = { may: [1 << 17, 8], ctrl: [1 << 18, 2], opt: [1 << 19, 1], cmd: [1 << 20, 4] }; // [WebKit, Chrome]
/** Lo que va apretado, «mod+may» → [WebKit, Chrome]. `mod`: ⌘ en Mac y Ctrl en Windows. */
const apretados = (partes, mod) => partes.map((p) => MODS[p === "mod" ? mod : p]).reduce(([a, b], [m, c]) => [a | m, b | c], [0, 0]);
/** «mod+k» → qué tecla es y con qué va. */
function tecla(combo, mod) {
  const partes = combo === " " ? [" "] : combo.split("+"), k = partes.pop(), n = NOMBRADAS[k], [mac, cdp] = apretados(partes, mod);
  const [code, vk] = n ? [n[2], n[3]] : SIGNOS[k] ?? [/\d/.test(k) ? `Digit${k}` : `Key${k.toUpperCase()}`, k.toUpperCase().charCodeAt(0)];
  return { codigo: n ? n[0] : Math.max(0, LETRAS.indexOf(k.toLowerCase())), letra: n ? (k === "Tab" && partes.includes("may") ? "\x19" : n[1]) : k, key: n ? n[2] : k, code, vk, texto: n ? (k === "Enter" ? "\r" : "") : k, mac: mac | (n?.[0] > 100 ? (1 << 21) | (1 << 23) : 0), cdp };
}

// ───────────── Chrome ─────────────
/** El que haya instalado. Otro: `PILAS_NAVEGADOR=<ruta>`, como en el skill ver-pantalla. */
function navegador() {
  const [raices, apps] = {
    darwin: [["/Applications", join(homedir(), "Applications")], ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"].map((a) => `${a}.app/Contents/MacOS/${a}`)],
    win32: [[process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA], ["Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe", "BraveSoftware/Brave-Browser/Application/brave.exe"]],
  }[process.platform] ?? [["/usr/bin"], ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]];
  const exe = process.env.PILAS_NAVEGADOR ?? raices.filter(Boolean).flatMap((r) => apps.map((a) => join(r, a))).find((f) => existsSync(f));
  if (!exe) throw new Error("No encontré Chrome, Edge, Brave ni Chromium. Dime cuál con PILAS_NAVEGADOR=<ruta>.");
  return exe;
}

let abierto;
/** Un solo navegador para todas las ventanas, con su perfil temporal. Habla por un tubo: si este proceso muere, el tubo se cierra y él también. */
function chrome() {
  const exe = navegador(), perfil = mkdtempSync(join(tmpdir(), "pilas-banco-"));
  const p = spawn(exe, ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${perfil}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--hide-scrollbars", "--mute-audio", "--use-mock-keychain", "--enable-gpu", "--ignore-gpu-blocklist", ...(MAC ? ["--use-angle=metal"] : []), "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows"], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true });
  const mata = () => { if (abierto === habla) abierto = null; p.kill("SIGKILL"); }; // el que sigue abre otro
  const c = correo((o) => p.stdio[3].write(`${JSON.stringify(o)}\0`), mata);
  const habla = (method, params = {}, sessionId) => c.manda({ method, params, sessionId });
  let resto = "";
  p.stdio[4].setEncoding("utf8").on("data", (d) => {
    const partes = (resto + d).split("\0");
    resto = partes.pop();
    for (const m of partes.map((x) => JSON.parse(x))) if (m.id) c.llega(m.id, m.error?.message, m.result);
  });
  p.stdio[3].on("error", () => {});
  p.on("error", (e) => c.corta(`no pude abrir el navegador: ${e.message}`)).on("exit", () => { mata(); c.corta("el navegador se cerró"); });
  process.on("exit", () => {
    p.kill("SIGKILL");
    // Mientras acaba de morir sigue soltando archivos: se insiste. Si de plano no se puede, es la carpeta temporal.
    for (let i = 0; i < 30; i++) try { return rmSync(perfil, { recursive: true, force: true }); } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); }
  });
  return habla;
}

/** Se cree en Windows, como WebView2: ahí los atajos van con Ctrl. */
const EDGE = { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36 Edg/148.0.0.0", platform: "Win32" };
async function motorChrome() {
  const cdp = (abierto ??= chrome());
  const { browserContextId } = await cdp("Target.createBrowserContext");
  const { targetId } = await cdp("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await cdp("Target.attachToTarget", { targetId, flatten: true });
  const manda = (m, p) => cdp(m, p, sessionId);
  await Promise.all([manda("Page.enable"), manda("Runtime.enable"), manda("Emulation.setFocusEmulationEnabled", { enabled: true }), manda("Emulation.setUserAgentOverride", EDGE)]);
  return {
    mod: "ctrl",
    va: (url) => manda("Page.navigate", { url }),
    tamano: (width, height) => manda("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }),
    async js(cuerpo) {
      const r = await manda("Runtime.evaluate", { expression: `(async () => { ${cuerpo} })()`, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split("\n")[0] ?? r.exceptionDetails.text);
      return r.result.value;
    },
    async tecla(t, baja) {
      const o = { key: t.cdp & 8 ? t.key.replace(/^[a-z]$/, (c) => c.toUpperCase()) : t.key, code: t.code, windowsVirtualKeyCode: t.vk, nativeVirtualKeyCode: t.vk, modifiers: t.cdp };
      const text = t.cdp & ~8 ? "" : t.texto; // con Ctrl o Alt no se escribe nada
      await manda("Input.dispatchKeyEvent", baja ? { type: text ? "keyDown" : "rawKeyDown", ...o, ...(text && { text, unmodifiedText: text }) } : { type: "keyUp", ...o });
    },
    raton: (tipo, x, y, [, modifiers] = [0, 0]) => manda("Input.dispatchMouseEvent", { type: { llega: "mouseMoved", baja: "mousePressed", sube: "mouseReleased" }[tipo], x, y, modifiers, ...(tipo !== "llega" && { button: "left", clickCount: 1 }) }),
    foto: async () => Buffer.from((await manda("Page.captureScreenshot", { format: "png", optimizeForSpeed: true })).data, "base64"),
    cierra: () => void cdp("Target.disposeBrowserContext", { browserContextId }).catch(() => {}),
  };
}

// ───────────── WebKit ─────────────
/** El programa de Swift, compilado una vez por versión de su código. */
function programa() {
  const fuente = join(import.meta.dirname, "webkit.swift"), exe = join(SALE, `webkit-${createHash("sha256").update(readFileSync(fuente)).digest("hex").slice(0, 12)}`);
  if (!existsSync(exe)) {
    const r = spawnSync("swiftc", ["-O", fuente, "-o", `${exe}.${process.pid}`], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`No pude compilar webkit.swift. Hace falta swiftc (xcode-select --install).\n${r.stderr ?? r.error?.message}`);
    renameSync(`${exe}.${process.pid}`, exe);
  }
  return exe;
}
async function motorWebkit() {
  // Las barras de desplazamiento, siempre fijas: con ratón o con trackpad se mide lo mismo.
  const p = spawn(programa(), ["-AppleShowScrollBars", "Always"], { stdio: ["pipe", "pipe", "ignore"] });
  const c = correo((o) => p.stdin.write(`${JSON.stringify(o)}\n`), () => p.kill("SIGKILL"));
  createInterface({ input: p.stdout }).on("line", (l) => { const m = JSON.parse(l); c.llega(m.id, m.error, m.v); });
  p.stdin.on("error", () => {});
  p.on("exit", () => c.corta("WebKit se cerró"));
  const manda = (que, o) => c.manda({ que, ...o });
  return {
    mod: "cmd",
    va: (url) => manda("va", { url }),
    tamano: (ancho, alto) => manda("tamano", { ancho, alto }),
    js: (js) => manda("js", { js }),
    tecla: (t, baja) => manda("tecla", { codigo: t.codigo, letra: t.letra, mods: t.mac, baja }),
    raton: (tipo, x, y, [mods] = [0]) => manda("raton", { tipo, x, y, mods }),
    foto: async () => Buffer.from(await manda("foto"), "base64"),
    cierra: () => p.stdin.end(),
  };
}

// ───────────── Lo mismo en los dos ─────────────
/** Una ventana de `url` (banco.mjs › sirve) en «chrome» o en «webkit». */
export async function ventana(url, motor = "chrome") {
  const m = await (motor === "webkit" ? motorWebkit : motorChrome)();
  let visita = 0;
  /** Corre una función en la página, con estos argumentos. */
  const js = async (f, ...con) => {
    const r = await m.js(`const r = await (${f})(${con.map((x) => JSON.stringify(x) ?? "undefined").join(", ")}); return r === undefined ? null : JSON.stringify(r);`);
    return r == null ? null : JSON.parse(r);
  };
  const pulsa = async (combo) => { const t = tecla(combo, m.mod); await m.tecla(t, true); await m.tecla(t, false); };
  const donde = (sel, re, n) => js((sel, re, n) => { const e = halla(sel, re, n); e.scrollIntoView({ block: "nearest" }); const b = e.getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; }, sel, re, n);
  const v = {
    motor, js, foto: m.foto, tamano: m.tamano, cierra: m.cierra,
    /** Abre la interfaz desde cero en una pantalla (`nav.ts › Route`). `datos`: «muchas» o «simulador» (datos.js). */
    async abre(ruta, { ancho = 1280, alto = 820, datos = "", ...aspecto } = {}) {
      const q = `?${new URLSearchParams({ n: ++visita, ...aspecto, ...(datos && { [datos]: "" }) })}`;
      await m.tamano(ancho, alto);
      await m.va(url + q);
      for (let i = 0; ; i++) {
        if (await js((q) => location.search === q && !!document.querySelector(".app .main") && !!document.querySelector(".nav-panel") && !!window.__banco, q).catch((e) => { if (e instanceof Atorado) throw e; })) break;
        if (i > 200) throw new Error("la interfaz no abrió");
        await pausa(50);
      }
      await pausa(900);
      if (ruta) await v.ve(ruta);
    },
    async ve(ruta, luego = 700) { await js((r) => __banco.nav.navigate(r), ruta); await pausa(luego); },
    async tecla(combo, veces = 1) { for (let i = 0; i < veces; i++) { await pulsa(combo); await pausa(45); } await pausa(120); },
    /** Letra por letra, cada una con su tecla. */
    async teclea(texto) { for (const c of texto) { await pulsa(c); await pausa(20); } await pausa(120); },
    /** El puntero llega antes de apretar, como con la mano: sin eso no hay `:hover`. */
    async sobre(sel, re, n) { const p = await donde(sel, re, n); await m.raton("llega", ...p); await pausa(150); return p; },
    /** `con`: lo que va apretado mientras, «mod». */
    async clic(sel, re, n, luego = 300, con) { const p = await v.sobre(sel, re, n), mods = apretados(con?.split("+") ?? [], m.mod); await m.raton("baja", ...p, mods); await m.raton("sube", ...p, mods); await pausa(luego); },
    /** Quién tiene el foco. */
    foco: () => js(() => { const e = document.activeElement; return !e || e === document.body ? "nada" : `${e.tagName.toLowerCase()}.${[...e.classList].slice(0, 2).join(".")} «${(e.getAttribute("aria-label") || e.textContent || e.placeholder || "").trim().replace(/\s+/g, " ").slice(0, 60)}»${e.matches(":focus-visible") ? "" : " sin anillo"}`; }),
  };
  return v;
}

/** Cuántos casos se han repartido: con un `--solo` mal escrito, ninguno. */
export let casosVistos = 0;
/** Reparte los casos entre `n` ventanas a la vez. Lo que truene sale como `{ falla }`: quien mide lo cuenta como falla, no como un cero. */
export async function reparte(url, motor, n, casos, uno) {
  const cola = casos.map((caso, i) => ({ caso, i })), sale = [];
  casosVistos += casos.length;
  await Promise.all(Array.from({ length: Math.min(n, cola.length) }, async () => {
    let v;
    for (let x; (x = cola.shift()); ) {
      try {
        sale[x.i] = await uno((v ??= await ventana(url, motor)), x.caso);
        const [trueno] = await v.js(() => truenos.splice(0));
        if (trueno) sale[x.i] = { falla: `algo tronó: ${trueno.slice(0, 160)}` };
      } catch (e) {
        if (e instanceof Atorado && !x.otraVez) cola.push({ ...x, otraVez: true }); else sale[x.i] = { falla: e.message };
        v?.cierra();
        v = null;
      }
    }
    v?.cierra();
  }));
  return sale;
}
