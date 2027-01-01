// El contraste de cada texto a la vista con el fondo que de verdad tiene detrás, vidrio incluido, y otra vez como si el ratón estuviera
// encima: el color sale del estilo (con sus opacidades) y el fondo, de una foto con el texto transparente. En Chrome, porque las fotos de
// WebKit salen sin el esmerilado.
import { inflateSync } from "node:zlib";
import { pausa, sirve } from "./banco.mjs";
import { reparte } from "./ventana.mjs";

const P = (tab) => ({ kind: "project", id: "tienda", tab }), M = (o) => ({ kind: "memory", ...o }), E = (o) => ({ kind: "team", tab: "agents", ...o });
const T = (id) => ({ kind: "task", id }), casa = { kind: "home" };
/** [a dónde ir, lo que se pica ([selector, texto]), se teclea o se corre para llegar…]. */
const PANTALLAS = {
  "Inicio": [casa], "Conversación nueva": [{ kind: "new-task", id: "tienda" }],
  "Proyecto › Lista": [P()], "Proyecto › Tablero": [P(), [".main button", "tablero"]], "Proyecto › Ruta": [P("route")], "Proyecto › Artifacts": [P("artifacts")], "Proyecto › Rutinas": [P("routines")], "Proyecto › Skills": [P("notes")], "Proyecto › Historial": [P("history")],
  "Conversación trabajando": [T("t1")], "Conversación con pregunta": [T("t2")], "Conversación entregada": [T("t3")], "Conversación con permiso": [T("t10")], "Conversación con opciones": [T("g2")], "Cambios": [T("t4"), [".cab-btn", "cambios"]],
  "Memoria": [M()], "Memoria › Mapa": [M({ tab: "map" })], "Memoria › Cómo lo aprendió": [M({ tab: "learned" })], "Memoria › Traer": [M({ bring: true })], "Memoria › Enseñar": [M({ teach: true })],
  "Skills › Por revisar": [{ kind: "skills", tab: "review" }], "Skills › Los que hay": [{ kind: "skills", tab: "have" }], "Skills › Lo decidido": [{ kind: "skills", tab: "decided" }],
  "Equipo › Agentes": [E()], "Equipo › un agente": [E(), [".ag-row"]], "Equipo › agente nuevo": [E(), [".ag-alt button", "Empezar en blanco"]], "Equipo › Modelos": [E({ tab: "models" })],
  "Rutinas": [{ kind: "routines" }], "Rutina nueva": [{ kind: "routines", id: "new" }], "Bienvenida": [{ kind: "welcome" }], "Nuevo proyecto": [{ kind: "new-project" }],
  ...Object.fromEntries(["general", "permissions", "models", "connectors", "telegram", "blocks", "desktop", "pi"].map((s) => [`Ajustes › ${s}`, [{ kind: "settings", section: s }]])),
};
/** Lo que se abre encima: [lo único que se mira, a dónde ir, igual que arriba]. Los avisos, al final: tardan en irse. */
const ENCIMA = {
  "Menú de una conversación": [".pop-menu", T("t1"), [".cab [aria-haspopup=menu]"]], "Menú del permiso": [".pop-menu", T("t10"), [".split-caret"]], "Elegir modelo": ["[role=listbox]", casa, [".start-box [aria-haspopup=listbox]"]], "Ficha": [".now-panel", T("t1"), [".cab-btn", "Ficha"]], "En marcha": [".mr-tray", T("o1"), [".mr-head"]], "Buscar": [".palette", T("t1"), "mod+k"], "Atajos": ["[role=dialog]", casa, "mod+/"],
  "Avisos": [".toasts", casa, () => { __banco.toast.notify("«Reporte de ventas» está en Cerradas.", { undo: () => {} }); __banco.toast.notify("No se pudo guardar el título.", { tone: "error" }); }],
};
const ASPECTOS = [["night", "frost"], ["night", "solid"], ["day", "frost"], ["day", "solid"]];

/** En la página: cada texto que se ve completo (`dentro` de algo), con su color, su opacidad acumulada, su letra y su lugar. */
const textos = (dentro) => {
  const sale = [], W = innerWidth, H = innerHeight, raiz = halla(dentro), hojas = document.createTreeWalker(raiz, NodeFilter.SHOW_TEXT);
  const nombre = (e) => (e ? `${e.tagName.toLowerCase()}.${[...e.classList].slice(0, 2).join(".")}` : "");
  const opacidad = (e) => { let o = 1; for (let x = e; x; x = x.parentElement) o *= +getComputedStyle(x).opacity; return o; };
  const pon = (e, color, r, texto, campo) => { const c = getComputedStyle(e), o = opacidad(e); if (o > 0.02) sale.push({ texto: texto.trim().slice(0, 50), quien: `${nombre(e)} < ${nombre(e.parentElement)}${campo ?? ""}`, color, opacidad: o, letra: parseFloat(c.fontSize), peso: +c.fontWeight, x: r.left, y: r.top, w: r.width, h: r.height, apagado: !!e.closest(":disabled,[aria-disabled=true]") }); };
  // Lo que va saliendo por la orilla de una lista se desvanece con ella (tokens.css): no es cosa de su color.
  const orillas = [...document.querySelectorAll("*")].flatMap((e) => { const c = getComputedStyle(e), b = e.getBoundingClientRect(), mas = (k) => parseFloat(c.getPropertyValue(k)) || 0; return c.maskImage !== "none" && /auto|scroll/.test(c.overflowY) ? [[e, b.top + mas("--fade-top") + 14, b.bottom - mas("--fade-bottom") - 26]] : []; });
  const seVa = (e, r) => orillas.some(([lista, arriba, abajo]) => lista.contains(e) && (r.top < arriba || r.bottom > abajo));
  const tapado = (e, r) => { const q = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return q && q !== e && !q.contains(e); };
  while (hojas.nextNode()) {
    const n = hojas.currentNode, e = n.parentElement, c = e && getComputedStyle(e);
    if (!e || !n.data.trim() || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA)$/.test(e.tagName) || e.closest(".sr,[inert]") || c.visibility === "hidden" || c.clipPath !== "none") continue;
    const g = document.createRange();
    g.selectNodeContents(n);
    const r = [...g.getClientRects()].find((r) => r.width > 3 && r.height > 5 && r.left >= 0 && r.top >= 0 && r.right <= W && r.bottom <= H && !seVa(e, r) && !tapado(e, r));
    if (r) pon(e, c.color, r, n.data);
  }
  for (const e of raiz.querySelectorAll("input,textarea")) {
    const r = e.getBoundingClientRect(), c = getComputedStyle(e), x = parseFloat(c.paddingLeft) || 0, y = parseFloat(c.paddingTop) || 0;
    if (/checkbox|radio|range/.test(e.type) || !r.width || r.top < 0 || r.bottom > H || seVa(e, r) || e.closest("[inert]") || !(e.value || e.placeholder)) continue;
    pon(e, getComputedStyle(e, e.value ? undefined : "::placeholder").color, { left: r.left + x, top: r.top + y, width: Math.min(160, r.width - 2 * x), height: Math.min(20, r.height - y) }, e.value || e.placeholder, e.value ? " (valor)" : " (ejemplo)");
  }
  return sale;
};
/** Como si el ratón estuviera sobre todo a la vez: `:hover` vale siempre, con su mismo peso, y ninguna tarjeta está en calma (el
 *  vidrio lo pregunta por su cuenta: glass.ts). */
const conRaton = async (si) => {
  const reglas = (rs) => [...rs].flatMap((r) => [...(r.selectorText?.includes(":hover") ? [r] : []), ...(r.cssRules ? reglas(r.cssRules) : [])]);
  if (si) window.eran = [...document.styleSheets].flatMap((h) => reglas(h.cssRules)).map((r) => [r, r.selectorText]);
  for (const [r, era] of eran) r.selectorText = si ? era.replaceAll(":hover", ":not(.sin-raton)") : era;
  for (const e of document.querySelectorAll(si ? ".is-calm" : ".calma")) e.classList.replace(...(si ? ["is-calm", "calma"] : ["calma", "is-calm"]));
  await pausa(250);
};
const sinTexto = async (si) => {
  document.querySelector("#sin-texto")?.remove();
  // Lo que da vueltas sin parar, siempre en el mismo punto: con un barrido detrás de un texto, la cifra cambia sola.
  for (const a of document.getAnimations()) if (a.effect.getTiming().iterations === Infinity) si ? (a.pause(), (a.currentTime = 0)) : a.play();
  if (si) document.head.append(Object.assign(document.createElement("style"), { id: "sin-texto", textContent: "*, *::before, *::after { -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; } ::placeholder { -webkit-text-fill-color: transparent !important; color: transparent !important; }" }));
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
};

/** Un PNG de 8 bits sin entrelazar, como los de Chrome: sus puntos, uno tras otro. */
function puntos(png) {
  const ancho = png.readUInt32BE(16), alto = png.readUInt32BE(20), n = png[25] === 6 ? 4 : 3, idat = [];
  for (let p = 8; p < png.length; p += 12 + png.readUInt32BE(p)) if (png.toString("latin1", p + 4, p + 8) === "IDAT") idat.push(png.subarray(p + 8, p + 8 + png.readUInt32BE(p)));
  const z = inflateSync(Buffer.concat(idat)), fila = ancho * n, d = new Uint8Array(alto * fila);
  for (let y = 0; y < alto; y++) {
    const filtro = z[y * (fila + 1)], de = y * (fila + 1) + 1, a = y * fila;
    for (let i = 0; i < fila; i++) {
      const izq = i < n ? 0 : d[a + i - n], arriba = y ? d[a + i - fila] : 0, esquina = y && i >= n ? d[a + i - fila - n] : 0;
      let mas = 0;
      if (filtro === 1) mas = izq;
      else if (filtro === 2) mas = arriba;
      else if (filtro === 3) mas = (izq + arriba) >> 1;
      else if (filtro === 4) { const p = izq + arriba - esquina, pi = Math.abs(p - izq), pa = Math.abs(p - arriba), pe = Math.abs(p - esquina); mas = pi <= pa && pi <= pe ? izq : pa <= pe ? arriba : esquina; }
      d[a + i] = z[de + i] + mas;
    }
  }
  return { ancho, alto, n, d };
}

const lineal = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const luz = (r, g, b) => 0.2126 * lineal(r) + 0.7152 * lineal(g) + 0.0722 * lineal(b);
/** El contraste de un texto (WCAG 2) punto por punto de su fondo: el de en medio y el de la peor décima parte. */
function contra({ ancho, alto, n, d }, t) {
  const v = t.color.match(/[\d.]+(?:e-?\d+)?/g).map(Number), [r, g, b] = /^color\(/.test(t.color) ? v.map((c) => c * 255) : v, a = (v[3] ?? 1) * t.opacidad;
  const x0 = Math.trunc(t.x), y0 = Math.trunc(t.y), x1 = Math.min(ancho, x0 + Math.max(3, Math.trunc(t.w))), y1 = Math.min(alto, y0 + Math.max(4, Math.trunc(t.h))), todos = [], ya = new Map();
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const p = (y * ancho + x) * n, k = (d[p] << 16) | (d[p + 1] << 8) | d[p + 2];
    if (!ya.has(k)) {
      const fondo = luz(d[p], d[p + 1], d[p + 2]), texto = luz(d[p] * (1 - a) + r * a, d[p + 1] * (1 - a) + g * a, d[p + 2] * (1 - a) + b * a);
      ya.set(k, (Math.max(fondo, texto) + 0.05) / (Math.min(fondo, texto) + 0.05));
    }
    todos.push(ya.get(k));
  }
  const s = Float64Array.from(todos).sort(), en = (q) => { const k = (s.length - 1) * q, i = Math.floor(k); return s[i] + (s[Math.min(i + 1, s.length - 1)] - s[i]) * (k - i); };
  return s.length ? { medio: en(0.5), decima: en(0.1), pide: t.letra >= 24 || (t.letra >= 18.66 && t.peso >= 700) ? 3 : 4.5 } : null;
}

export async function contraste({ raiz, limite, solo }) {
  const pantallas = [...Object.entries(PANTALLAS).map(([n, x]) => [n, ["body", ...x]]), ...Object.entries(ENCIMA)].filter(([n]) => n.includes(solo));
  const url = await sirve(raiz);
  const tandas = ASPECTOS.flatMap(([tema, vidrio]) => [0, 1, 2].map((k) => ({ tema, vidrio, pantallas: pantallas.filter((_, i) => i % 3 === k) }))).filter((t) => t.pantallas.length);
  const R = await reparte(url, "chrome", tandas.length, tandas, async (v, { tema, vidrio, pantallas }) => {
    const suyos = [];
    await v.abre(null, { tema, vidrio, mov: "reduced", ancho: 1440, alto: 1300 });
    if (vidrio === "frost" && !(await v.js(() => !!busca("canvas.glass")))) throw new Error("no se dibujó el vidrio (¿este navegador no tiene WebGL?): el fondo no sería el de verdad");
    for (const [pantalla, [dentro, ruta, ...pasos]] of pantallas) {
      await v.ve(ruta);
      for (const p of pasos) if (typeof p === "string") await v.tecla(p); else await v.js(...(typeof p === "function" ? [p] : [(...q) => halla(...q).click(), ...p]));
      if (pasos.length) await pausa(1000);
      await v.js(() => document.activeElement?.blur());
      for (const raton of [false, true]) {
        if (raton) await v.js(conRaton, true);
        const ts = await v.js(textos, dentro);
        await v.js(sinTexto, true);
        const foto = puntos(await v.foto());
        await v.js(sinTexto, false);
        for (const t of ts) { const c = contra(foto, t); if (c) suyos.push({ ...t, ...c, raton, aspecto: `${tema} ${vidrio}`, donde: `${pantalla}, ${tema} ${vidrio}${raton ? ", con el ratón encima" : ""}` }); }
      }
      await v.js(conRaton, false);
      if (pasos.length) await v.tecla("Esc");
    }
    return { suyos };
  });
  const vistos = R.flatMap((r) => r.suyos ?? []), fallas = R.filter((r) => r.falla);
  // Lo apagado no cuenta: WCAG no le pide contraste.
  const vivos = vistos.filter((t) => !t.apagado), bajos = vivos.filter((t) => t.medio < t.pide), justos = vivos.filter((t) => t.decima < t.pide);
  const cuantos = (ts) => [false, true].map((raton) => ts.filter((t) => t.raton === raton).length);
  const porPieza = (que, ts, cual) => ["", que, ...[...Map.groupBy(ts, (t) => t.quien)].sort((a, b) => b[1].length - a[1].length).map(([q, ts]) => { const p = ts.reduce((a, b) => (b[cual] < a[cual] ? b : a)); return `  ${String(ts.length).padStart(4)}  de ${p[cual].toFixed(2)} (pide ${p.pide})  ${q}  «${p.texto}»  ${p.letra} px  ${p.donde}`; })];
  return {
    cifras: [
      ["textos bajo el mínimo de WCAG, tal cual y con el ratón encima", cuantos(bajos), limite.bajos],
      ["los que en su peor décima quedan abajo", cuantos(justos), limite.decima],
      ["ventanas que no se pudieron medir", fallas.length, 0],
      ["textos medidos", vistos.length],
    ],
    detalle: [
      ...fallas.map((f) => `NO SE MIDIÓ: ${f.falla}`),
      ...ASPECTOS.map(([t, g]) => { const s = vistos.filter((x) => x.aspecto === `${t} ${g}`).map((x) => x.medio).sort((a, b) => a - b); return `${t} ${g}: ${s.length} textos, el de en medio ${s[s.length >> 1]?.toFixed(2)}, el peor 5 % ${s[Math.floor(s.length * 0.05)]?.toFixed(2)}`; }),
      ...porPieza("Bajo el mínimo, por pieza", bajos, "medio"), ...porPieza("Bajo el mínimo en su peor décima, por pieza", justos, "decima"),
    ],
  };
}
