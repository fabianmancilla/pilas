// Lo que se sale de su caja, se corta sin avisar, se aprieta hasta no leerse o hace que la hoja se recorra de lado, con todo lo que se pliega ya abierto.
import { sirve } from "./banco.mjs";
import { MAC, reparte } from "./ventana.mjs";

const P = (tab) => ({ kind: "project", id: "tienda", tab }), T = (id) => ({ kind: "task", id }), casa = { kind: "home" }, tienda = "/Users/usuario/Dev/tienda-en-linea";
/** [a dónde ir, lo que se pica ([selector, texto, cuál]) o se teclea para llegar…]. */
const ESTADOS = {
  "inicio": [casa], "atajos": [casa, "mod+/"], "ruta abierta": [P("route"), [".rm-toggle"]], "ruta, exportar": [P("route"), ["button", "^ ?Exportar"]], "ruta, eliminar": [P("route"), [".rm-toggle"], [".rm-delete"]],
  "ficha del proyecto": [P(), ["button", "Ficha del proyecto"]], "tablero": [P(), [".segmented button, .segmented label", "", 1]], "elegir varias": [P(), [".pj-row input[type=checkbox]", "", 1], [".pj-row input[type=checkbox]", "", 2]], "artifacts": [P("artifacts")], "historial": [P("history")], "skills del proyecto": [P("notes")],
  "agentes": [{ kind: "team" }], "un agente": [{ kind: "team", agent: "/Users/usuario/.pilas/agent/agents/revisor.md" }], "agente de serie": [{ kind: "team", agent: "serie:Explore" }], "agente que ya no está": [{ kind: "team", agent: "x" }], "modelos": [{ kind: "team", tab: "models" }],
  "una rutina": [{ kind: "routines", id: "ro1" }], "rutina nueva": [{ kind: "routines", id: "new" }],
  "los skills que hay": [{ kind: "skills", tab: "have" }], "los pasos de un skill": [{ kind: "skills" }, [".linkbtn", "Ver los pasos"]],
  "una nota": [{ kind: "memory", note: "n1" }], "enseñar": [{ kind: "memory", teach: true }], "traer": [{ kind: "memory", bring: true }], "cómo lo aprendió": [{ kind: "memory", tab: "learned" }], "mapa": [{ kind: "memory", tab: "map" }], "memoria de un proyecto": [{ kind: "memory", scope: tienda }],
  "abrir carpeta": [{ kind: "new-project", focus: "open" }], "proyecto nuevo": [{ kind: "new-project", focus: "new" }], "bienvenida": [{ kind: "welcome" }],
  "Ficha": [T("t1"), [".cab-btn", "Ficha"]], "Ficha sin empezar": [T("t6"), [".cab-btn", "Ficha"]], "sin empezar": [T("t6")], "en marcha": [T("o1"), [".mr-head"]], "pasos": [T("o1"), [".main button", "^ ?4 pasos"]], "buscar": [T("t1"), "mod+f"], "paleta": [T("t1"), "mod+k"], "cambios": [T("t4"), [".cab-btn", "^ ?Cambios"]], "permiso": [T("t10")], "menú del permiso": [T("t10"), [".split-caret"]], "opciones": [T("g2")],
  ...Object.fromEntries(["general", "permissions", "models", "connectors", "telegram", "blocks", "desktop", "pi"].map((s) => [`ajustes, ${s}`, [{ kind: "settings", section: s }]])),
};

const mira = () => {
  const di = (e) => `${e.tagName.toLowerCase()}.${String(e.className?.baseVal ?? e.className).trim().split(/\s+/).slice(0, 2).join(".")}`.slice(0, 46), sale = [];
  for (const e of document.querySelectorAll(".app *, [data-over] *, .palette-overlay *")) {
    const p = e.parentElement, c = getComputedStyle(e), r = e.getBoundingClientRect(), q = p.getBoundingClientRect(), t = (e.textContent || e.placeholder || "").trim().slice(0, 30);
    if (e.closest("svg,canvas,.sr,[hidden],[inert]") || c.visibility === "hidden" || /absolute|fixed/.test(c.position) || c.opacity === "0" || !r.height) continue;
    // Sin ancho, el texto se parte letra por letra: no se sale de nada, pero nadie lo lee.
    if (t.length > 9 && r.width < 34 && r.height > 90 && [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) sale.push(`se aprieta en ${Math.round(r.width)} px: ${di(e)} «${t}»`);
    if (!r.width) continue;
    // Lo que se asoma a propósito trae su margen negativo; los 2 px son de los íconos, que van centrados en su caja.
    const cp = getComputedStyle(p), sobra = r.right + Math.min(0, parseFloat(c.marginRight) || 0) - q.right;
    if (cp.overflowX === "visible" && cp.display !== "contents" && sobra > 2.5 && q.width > 8) sale.push(`se sale ${Math.round(sobra)} px: ${di(p)} > ${di(e)} «${t}»`);
    if (c.overflowX === "hidden" && c.textOverflow !== "ellipsis" && e.scrollWidth > e.clientWidth + 2 && [...e.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) sale.push(`se corta ${e.scrollWidth - e.clientWidth} px: ${di(e)} «${t}»`);
  }
  for (const e of document.querySelectorAll(".main .scroll, .main .conv-scroll")) if (e.scrollWidth > e.clientWidth + 2) sale.push(`se recorre de lado ${e.scrollWidth - e.clientWidth} px: ${di(e)}`);
  return [...new Set(sale)];
};

export async function desbordes({ raiz, limite, solo }) {
  const url = await sirve(raiz), motores = MAC ? ["webkit", "chrome"] : ["chrome"], medidas = [[900, 640], [1280, 820]];
  const casos = medidas.flatMap(([ancho, alto]) => Object.keys(ESTADOS).filter((n) => n.includes(solo)).map((estado) => ({ estado, ancho, alto })));
  const R = (await Promise.all(motores.map(async (motor) => (await reparte(url, motor, 6, casos, async (v, { estado, ancho, alto }) => {
    const [ruta, ...pasos] = ESTADOS[estado];
    await v.abre(ruta, { ancho, alto, mov: "reduced" }); // lo que cabe no depende de lo que se mueve
    for (const p of pasos) if (typeof p === "string") await v.tecla(p); else await v.js((...q) => { halla(...q).click(); return pausa(550); }, ...p);
    if (typeof pasos.at(-1) === "string") await v.js(() => pausa(400));
    return { hay: await v.js(mira) };
  })).map((r, i) => ({ motor, ...casos[i], ...r }))))).flat();
  const con = R.filter((r) => r.hay?.length), sin = R.filter((r) => r.falla), cuantos = (rs) => new Set(rs.map((r) => r.estado)).size;
  return {
    cifras: [
      ...medidas.map(([a], i) => [`estados con algo fuera de lugar a ${a} px`, cuantos(con.filter((r) => r.ancho === a)), limite.con[i]]),
      ["estados a los que no se pudo llegar", cuantos(sin), limite.sin],
      [`estados vistos, cada uno en ${motores.join(" y en ")}`, cuantos(R)],
    ],
    detalle: [
      ...con.flatMap((r) => [`${r.estado}, ${r.ancho} px, ${r.motor}`, ...r.hay.slice(0, 8).map((h) => `    ${h}`)]),
      ...sin.map((r) => `NO SE MIDIÓ ${r.estado}, ${r.ancho} px, ${r.motor}: ${r.falla}`),
    ],
  };
}
