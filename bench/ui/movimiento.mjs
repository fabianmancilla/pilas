// Lo que se mueve. En WebKit, que es donde corre Pilas en la Mac y donde los cuadros se comportan distinto que en Chrome: el trabajo
// de cada cuadro de un panel, lo que brinca al abrir y cerrar, el renglón que estabas leyendo (al mover un panel y mientras haces otra
// cosa) y el empujón del texto que llega. En Chrome: qué se anima que no sea transform u opacity, y qué se sigue moviendo con «Reducido».
import { loadavg } from "node:os";
import { pausa, sirve } from "./banco.mjs";
import { MAC, reparte } from "./ventana.mjs";

const T = (id) => ({ kind: "task", id }), P = (tab) => ({ kind: "project", id: "tienda", tab }), casa = { kind: "home" }, memoria = { kind: "memory" }, skills = { kind: "skills" };
const medio = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1] ?? 0, mayor = (xs) => Math.max(0, ...xs);

// ───────────── Paneles ─────────────
/** Abre y recoge un panel junto a una conversación. De cada vez: lo que trabajó un cuadro (de que empieza a que ya se pintó), en cuántos
 *  anchos distintos se acomodó el texto y cuántos cuadros hubo en 320 ms. */
const panel = async (cual, veces) => {
  const col = busca(".conv-col"), donde = () => { const r = busca(".conv-scroll").getBoundingClientRect(); return `${Math.round(r.left)} a ${Math.round(r.right)}`; }, sale = [];
  for (let i = 0; i < veces; i++) {
    const c = new MessageChannel(), obra = [], anchos = new Set(), antes = donde(), t0 = performance.now();
    let empieza;
    c.port1.onmessage = () => obra.push(performance.now() - empieza);
    __banco.panels.togglePanel(cual);
    await new Promise((ok) => requestAnimationFrame(function f(t) {
      empieza = t;
      anchos.add(Math.round(col.getBoundingClientRect().width * 4));
      c.port2.postMessage(0);
      performance.now() - t0 < 320 ? requestAnimationFrame(f) : ok();
    }));
    await pausa(670);
    if (donde() === antes) throw new Error("el panel no se movió");
    sale.push([obra.sort((a, b) => a - b)[obra.length >> 1], anchos.size, obra.length]);
  }
  return sale;
};

// ───────────── Abrir y cerrar ─────────────
/** [a dónde ir, lo que se pica antes…, lo que se mide]: selector, texto, cuál. `muchas`: con listas largas. Con algo debajo: si no hay
 *  qué empujar, siempre da cero. El límite de cada una: limites.mjs. */
const PLIEGUES = {
  "conversación: grupo de pasos": [T("t1"), [".steps-head", "", -1]], "conversación: un paso": [T("t1"), [".steps-head", "", -1], [".step.is-click", "", 1]], "conversación: abrir un turno": [T("t1"), [".turn-cap"], [".acta"]],
  "Ficha: un renglón": [T("t1"), [".cab-btn", "Ficha"], [".fold-h[aria-expanded]"]], "Cambios: un archivo": [T("t4"), [".cab-btn", "^ ?Cambios"], [".file-toggle", "", 1]],
  "menú: N más": [casa, "muchas", [".conv-more"]], "proyecto: N más": [P(), "muchas", [".pj-more[aria-expanded]"]], "proyecto: cerrar una": [P(), [".pj-act.is-done"]], "proyecto: nueva tarea": [P(), [".main button", "^ ?Nueva tarea"]], "ruta: un hito": [P("route"), [".rm-toggle"]],
  "tablero: mover": [P(), [".segmented button, .segmented label", "", 1], [".lane-card .iconbtn, .lane-card [aria-haspopup]"], [".pop-menu button, .pop-menu [role=menuitem]", "Mover a"]],
  "memoria: abrir una nota": [memoria, [".mm-row-main", "", 1]], "memoria: confirmar": [memoria, [".mm-review button", "Está bien"]], "memoria: archivar": [memoria, [".mm-review button", "Archivar"]], "memoria: enseñar": [memoria, [".mm-know button", "^ ?Enseñar"]], "memoria: traer": [memoria, [".main button", "^ ?Traer"]],
  "skills: los pasos": [skills, [".linkbtn", "Ver los pasos"]], "skills: descartar": [skills, "muchas", [".sk-card-foot button", "Descartar"]], "conectores: herramientas": [{ kind: "settings", section: "connectors" }, [".con-tools"]],
};
/** Lo pica y sigue, cuadro por cuadro, todo lo que está a la vista: lo más que algo se movió en un solo cuadro. */
const brinca = async (...g) => {
  const e = halla(...g), H = innerHeight, cerca = (y) => y > -20 && y < H - 2, abierto = () => e.getAttribute("aria-expanded");
  e.scrollIntoView({ block: "nearest" });
  await pausa(60);
  const vistos = [...document.querySelectorAll(".app *")].filter((x) => {
    if (x.closest("canvas, .glow, .ind, .sr, .ghost")) return false;
    const r = x.getBoundingClientRect();
    return r.width > 8 && r.height > 4 && r.height < 120 && r.bottom > 0 && r.top < H && (x.tagName === "svg" || [...x.childNodes].some((n) => n.nodeType === 3 && n.data.trim()));
  }).slice(0, 420).map((x) => ({ x, y: x.getBoundingClientRect().top }));
  const antes = abierto();
  let peor = { px: 0 };
  e.click();
  for (const t0 = performance.now(); performance.now() - t0 < 900; ) {
    await new Promise(requestAnimationFrame);
    for (const v of vistos) {
      if (!v.x.isConnected) continue;
      const y = v.x.getBoundingClientRect().top, px = Math.abs(y - v.y);
      // Lo que sale por abajo viaja hasta la orilla y toma su lugar ya fuera de la vista: eso no es un brinco.
      if (px > peor.px && (cerca(y) || cerca(v.y))) peor = { px, quien: v.x.textContent.trim().slice(0, 28) };
      v.y = y;
    }
  }
  // Un cero porque nada pasó no es un cero: el botón se tiene que ir, cambiar o mover algo.
  if (peor.px < 1 && e.isConnected && abierto() === antes) throw new Error(`no pasa nada al picar ${g.join(" · ")}`);
  return peor;
};

// ───────────── El renglón que lees ─────────────
/** A cada altura de la conversación hace el gesto y lo deshace, y sigue la letra que estaba a un tercio de la vista (en el final, la
 *  última): [altura, lo más que se fue, lo que quedó, en cuántos cuadros se movió]. Las alturas sin letra justo ahí no cuentan. */
const renglon = async (gesto, alturas) => {
  const S = busca(".conv-scroll"), sale = [];
  for (const q of alturas) {
    if (q < 1) S.dispatchEvent(new WheelEvent("wheel", { deltaY: -60, bubbles: true, cancelable: true })); // con la mano: así deja de seguir el final
    S.scrollTop = (S.scrollHeight - S.clientHeight) * q;
    await pausa(400);
    const v = S.getBoundingClientRect(), y = letra(S, q === 1 ? Array.from({ length: 40 }, (_, i) => v.bottom - 14 * i) : [v.top + v.height / 3]);
    if (!y) continue;
    const y0 = y();
    for (let vez = 0; vez < (gesto === "segunda" ? 1 : 2); vez++) {
      let peor = 0, pasos = 0, antes = y();
      gesto === "segunda" ? __banco.nav.openBeside("o1") : __banco.panels.togglePanel(gesto);
      for (const t0 = performance.now(); performance.now() - t0 < 440; ) {
        await pintado();
        const va = y();
        if (Math.abs(va - antes) > 0.4) pasos++;
        if (Math.abs(va - y0) > Math.abs(peor)) peor = va - y0;
        antes = va;
      }
      await pausa(140);
      sale.push([`${Math.round(q * 100)} %${vez ? ", de regreso" : ""}`, peor, y() - y0, pasos]);
    }
  }
  if (sale.length < alturas.length / 2) throw new Error("no encontré qué letra seguir");
  return sale;
};

// ───────────── El texto que llega ─────────────
/** El modelo contesta: a golpes, como llega de verdad, o seguido, en pedazos chicos. */
const escribe = async (seguido) => {
  const ev = (data) => rust.emit({ kind: "runEvent", runId: "r1", data }), trozo = (i) => (seguido ? 4 + ((i * 7) % 9) : 34 + ((i * 37) % 96)), espera = (i) => (seguido ? 30 + ((i * 13) % 31) : 230 + ((i * 13) % 260));
  const texto = "Las 214 pruebas pasaron y el pago de prueba quedó: **$1.00 con la tarjeta de siempre**, confirmado en 2.3 segundos en Safari y en 2.1 en Chrome.\n\nRevisé tres cosas más antes de darlo por bueno:\n\n- El pedido queda como pagado en el momento, no hasta el corte de la noche.\n- Si el banco tarda, la tienda pregunta cada segundo y medio hasta por veinte segundos, y luego avisa con un mensaje claro.\n- El reembolso usa la misma ventana y sigue funcionando igual.\n\nQueda pendiente una cosa que conviene decidir contigo: hoy, si el banco rechaza la tarjeta, la persona vuelve al carrito y pierde lo que escribió en el envío. Puedo guardar esos datos por una hora para que solo cambie la tarjeta y siga.";
  ev({ type: "tool_execution_end", toolCallId: "v1", toolName: "bash", result: { content: [{ type: "text", text: "ℹ pass 214\nℹ fail 0" }] }, isError: false });
  await pausa(450);
  ev({ type: "message_start", message: { role: "assistant", content: [], model: "claude-opus-5-6", timestamp: Date.now() } });
  for (let i = 0; i < texto.length; await pausa(espera(i))) { ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: texto.slice(i, i + trozo(i)) } }); i += trozo(i); }
  ev({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: texto }], model: "claude-opus-5-6", stopReason: "stop", timestamp: Date.now(), usage: { input: 2, output: 240, cacheRead: 88_000, cacheWrite: 0, contextWindow: 1_000_000 } } });
};
/** Mientras tanto, lo más que se mueve en un cuadro el primer renglón que se ve completo. */
const empuja = async (ms) => {
  const S = busca(".conv-scroll"), v = S.getBoundingClientRect();
  S.scrollTop = S.scrollHeight;
  await pausa(300);
  const r = todos(".conv-scroll :is(p, li, .turn-cap, .steps-head, .step, .me)").find((e) => { const b = e.getBoundingClientRect(); return b.top > v.top && b.bottom < v.bottom - 160; });
  let y = r.getBoundingClientRect().top, peor = 0;
  const alto = S.scrollHeight;
  for (const t0 = performance.now(); performance.now() - t0 < ms && r.isConnected; ) {
    await pintado();
    const va = r.getBoundingClientRect().top;
    peor = Math.max(peor, Math.abs(va - y));
    y = va;
  }
  if (S.scrollHeight < alto + 200) throw new Error("no llegó el texto");
  return peor;
};

// ───────────── Lo que lees, mientras haces otra cosa ─────────────
/** Un párrafo que llega en `n` pedazos, sin acabarse; sin `espera`, de un golpe. */
const llega = async (n, espera = 45) => {
  const ev = (data) => rust.emit({ kind: "runEvent", runId: "r1", data });
  window.empezo ??= (ev({ type: "message_start", message: { role: "assistant", content: [], model: "claude-opus-5-6", timestamp: Date.now() } }), true);
  for (let i = 0; i < n; i++) { ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: ["otro pedazo del texto ", "que va llegando poco a poco ", "mientras lees "][i % 3] } }); if (espera) await pausa(espera); }
};
/** Te deja a `hueco` px del final, bajando (sin él, donde estés), y desde ahí vigila la letra a un tercio de la vista, o lo que le digas.
 *  `seFue()` dice lo más que se movió. */
const vigila = async (hueco, cual = 0, ...eso) => {
  const S = busca(".conv-scroll", "", cual);
  if (hueco != null) for (const [px, deltaY] of [[hueco + 900, -600], [hueco, 60]]) {
    S.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
    S.scrollTop = S.scrollHeight - S.clientHeight - px;
    await pausa(350);
  }
  const v = S.getBoundingClientRect(), e = eso.length && halla(...eso), y = e ? () => e.getBoundingClientRect().top : letra(S, [0, 24, -24, 48, -48].map((d) => v.top + v.height / 3 + d));
  if (!y) throw new Error("no encontré qué letra seguir");
  const y0 = y();
  let px = 0, sigue = true;
  window.seFue = () => { sigue = false; return px; };
  (async () => { while (sigue) { await pintado(); px = Math.max(px, Math.abs(y() - y0)); } })();
};
/** Cuánto falta para ver lo último. */
const falta = () => { const S = busca(".conv-scroll"); return Math.max(0, S.scrollHeight - S.scrollTop - S.clientHeight); };
const seFue = (v) => v.js(() => seFue()), ficha = (v) => v.js(() => { __banco.panels.togglePanel("now"); return pausa(700); });
const CAJA = ".pane:first-child .compose textarea, .compose textarea", PASO = [".conv-scroll .step.is-click", "", -1];
const abrePaso = (abre) => async (v) => {
  await v.abre(T("t1"));
  await v.clic(".steps-head", "", -1, 500);
  await v.js(vigila, 0, 0, ...PASO);
  await abre(v);
  await v.js(llega, 40);
  await pausa(500);
  return seFue(v);
};
/** De cada cosa, cuántos px se fue lo que leías o, si te tenía que llevar al final, cuántos faltaron. */
const MIENTRAS = {
  "abres un paso con el ratón y llega texto": abrePaso((v) => v.clic(...PASO)),
  "abres un paso con el teclado y llega texto": abrePaso(async (v) => { await v.js((...q) => halla(...q).focus({ preventScroll: true }), ...PASO); await v.tecla("Enter"); }),
  "mueves la Ficha y abres una segunda, cerca del final y con «Reducido»": async (v) => {
    await v.abre(T("t2"), { mov: "reduced", alto: 560 });
    await v.js(vigila, 60);
    await ficha(v);
    await ficha(v);
    await v.js(() => { __banco.nav.openBeside("o1"); return pausa(900); });
    return seFue(v);
  },
  "se escribe ese mismo párrafo y mueves la Ficha": async (v) => {
    await v.abre(T("t1"));
    await v.js(llega, 200, 0);
    await pausa(3000);
    await v.js(vigila, 200);
    await Promise.all([v.js(llega, 60), pausa(900).then(() => ficha(v)).then(() => ficha(v))]);
    return seFue(v);
  },
  "escribes cerca del final": async (v) => {
    await v.abre(T("t2"), { alto: 560 });
    await v.js(vigila, 90);
    await v.clic(CAJA);
    await v.teclea("ya");
    await pausa(300);
    return seFue(v);
  },
  "mandas con un paso abierto": async (v) => {
    await v.abre(T("t2"), { alto: 560 });
    await v.clic(...PASO);
    await v.clic(CAJA);
    await v.teclea("de la tienda");
    await v.tecla("Enter");
    await pausa(1500);
    return v.js(falta);
  },
  "mandas en una y lees la de al lado": async (v) => {
    await v.abre(T("t2"), { ancho: 1600, alto: 560 });
    await v.js(() => { __banco.nav.openBeside("t1"); return pausa(1000); });
    await v.js(vigila, 300, 1);
    await v.clic(CAJA);
    await v.teclea("de la tienda");
    await v.tecla("Enter");
    await pausa(1500);
    return Math.max(await v.js(falta), await seFue(v));
  },
  "algo llega tarde arriba": async (v) => {
    await v.abre(T("t2"), { alto: 560 });
    await v.js(vigila, 300);
    await v.js(async () => { await new Promise(requestAnimationFrame); halla(".conv-col p").style.paddingTop = "189px"; await pausa(400); });
    return seFue(v);
  },
  "achicas la ventana en el final": async (v) => {
    await v.abre(T("t1"));
    await v.tamano(1280, 620);
    await pausa(600);
    return v.js(falta);
  },
  "subes con RePág y llega texto": async (v) => {
    await v.abre(T("t1"), { alto: 560 });
    await Promise.all([v.js(llega, 80), (async () => {
      await v.clic(CAJA);
      for (let i = 0; i < 2; i++) { await v.tecla("RePag"); await pausa(450); }
      if ((await v.js(falta)) < 560) throw new Error("RePág no sube");
      await v.js(vigila);
    })()]);
    return seFue(v);
  },
  "usas la otra y entras al menú": async (v) => {
    const FILA = [".nav-panel .conv-row", "Publicar la versión"], donde = () => v.js((...f) => { if (!halla(".nav-scroll").scrollTop) throw new Error("el menú no quedó recorrido"); return halla(...f).getBoundingClientRect().top; }, ...FILA);
    let px = 0;
    for (const espera of [500, 900, 500]) { // brincaba 6 de cada 10 veces
      await v.abre(T("t3"), { ancho: 1600, alto: 900 });
      await v.js(() => { __banco.nav.openBeside("t2"); return pausa(900); });
      await v.clic(CAJA, "", 0, espera);
      const antes = await donde();
      await v.sobre(...FILA);
      await pausa(300);
      px = Math.max(px, Math.abs((await donde()) - antes));
    }
    return px;
  },
  "vuelves a abrir la que va saliendo": async (v) => {
    await v.abre(T("t1"), { ancho: 1500 });
    await v.js(async () => { __banco.nav.openBeside("o1"); await pausa(900); __banco.nav.closeBeside(); await pausa(60); __banco.nav.navigate({ kind: "task", id: "o1" }); });
    await pausa(500);
    const quedan = await Promise.race([v.js(() => document.querySelectorAll(".pane").length), pausa(4000)]);
    if (quedan !== 1) throw new Error(quedan ? `quedaron ${quedan}` : "la ventana se congeló");
    return 0;
  },
};

// ───────────── Las animaciones ─────────────
/** [dónde, cuánto se mira, lo que pasa]. */
const PASA = {
  "de una pantalla a otra": [casa, 5500, async (v) => { for (const r of [P(), P("route"), T("t1")]) await v.ve(r, 1000); await v.js(() => __banco.panels.setPanel("now", true)); await pausa(1100); await v.ve(casa); }],
  "el menú": [T("t1"), 2400, async (v) => { await v.tecla("mod+b"); await pausa(1000); await v.tecla("mod+b"); }],
  "la Ficha": [T("t1"), 2400, async (v) => { await v.tecla("mod+opt+b"); await pausa(1000); await v.tecla("mod+opt+b"); }],
  "atiendes un aviso": [casa, 1600, (v) => v.clic(".att-card [aria-label^='Quitar'], .att-card [aria-label^='Ya la vi'], .att-card .att-x, .att-card .iconbtn")],
  "llega una pregunta": [casa, 1300, (v) => v.js(() => { const item = { id: "nuevo", kind: "question", projectId: "oaxaca", taskId: "o1", runId: "ro", title: "Comparar hoteles en el centro para cuatro", body: "¿Prefieres dos cuartos dobles o uno familiar?", payload: null, createdAt: Date.now(), resolvedAt: null, resolution: null }; rust.inbox.push(item); rust.emit({ kind: "inboxChanged", item }); })],
  "termina una tarea": [T("t1"), 1200, (v) => v.js(() => { const run = Object.assign(rust.run("r1"), { state: "review", endedAt: Date.now(), planJson: null, activity: null, summary: "El pago termina en 2.4 segundos en Safari." }), task = Object.assign(rust.task("t1"), { status: "review", updatedAt: Date.now() }); rust.emit({ kind: "runChanged", run: { ...run } }); rust.emit({ kind: "taskChanged", task: { ...task } }); })],
  "el tema": [T("t1"), 2600, async (v) => { await v.clic(".theme-btn"); await pausa(1200); await v.clic(".theme-btn"); }],
  "la paleta": [T("t1"), 1400, async (v) => { await v.tecla("mod+k"); await pausa(500); await v.tecla("Esc"); }],
  "unos pasos": [T("t1"), 3600, async (v) => { await v.clic(".steps-head", "", -1, 500); await v.clic(...PASO, 500); for (let i = 0; i < 2; i++) { await v.tecla("Enter"); await pausa(400); } }],
  "el plan": [T("t1"), 900, (v) => v.clic(".plan-peek")],
  "un menú": [T("t1"), 1400, async (v) => { await v.clic(".cab [aria-haspopup=menu]"); await pausa(400); await v.tecla("Esc"); }],
  "un aviso abajo": [casa, 1200, (v) => v.js(() => __banco.toast.notify("«Reporte de ventas de diciembre» está en Cerradas.", { undo: () => {} }))],
  "algo en la fila": [T("t1"), 1500, async (v) => { await v.clic(".compose textarea"); await v.teclea("usa la de prueba"); await v.tecla("Enter"); }],
  "Cambios": [T("t4"), 1300, (v) => v.clic(".cab-btn", "^ ?Cambios")],
  "arrastrar en el tablero": [P(), 2600, async (v) => { await v.clic(".segmented button, .segmented label", "Tablero", 0, 700); await v.js(async () => { const de = (n) => todos(".pj-board > .lane")[n].querySelectorAll(".lane-card"), a = de(0)[0], b = de(1)[1] ?? de(1)[0], dataTransfer = new DataTransfer(), ev = (t, x) => x.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer })); ev("dragstart", a); for (let i = 0; i < 10; i++) { ev("dragover", b); await pausa(100); } ev("dragend", a); }); }],
  "el texto que llega": [T("t1"), 4500, (v) => v.js(escribe, false)],
};
/** Lo que se anima mientras: con todo el movimiento, lo que no es transform ni opacity; con «Reducido», lo que se mueve, crece o gira
 *  (menos `toast-timer`, la rayita que dice cuánto le queda a un aviso). */
const anima = async (ms, reducido) => {
  const vistas = new Set(), mueve = /^(transform|translate|scale|rotate|offsetDistance|clipPath|height|width|top|left)$/;
  for (const t0 = performance.now(); performance.now() - t0 < ms; await new Promise(requestAnimationFrame)) for (const a of document.getAnimations()) {
    const e = a.effect, cuadros = e?.getKeyframes?.() ?? [], dura = e?.getTiming().duration;
    if (a.playState !== "running" || (reducido && (dura <= 1 || a.animationName === "toast-timer"))) continue;
    const cambia = [...new Set(cuadros.flatMap(Object.keys))].filter((p) => (reducido ? mueve.test(p) : !/^(offset|computedOffset|easing|composite|transform|opacity)$/.test(p)) && (cuadros.length === 1 || new Set(cuadros.map((c) => c[p]).filter((x) => x !== undefined)).size > 1));
    if (cambia.length) vistas.add(`${a.animationName ?? a.transitionProperty ?? (a.id || "sin nombre")}: ${cambia.join(", ")}, ${reducido ? `${dura} ms, ` : ""}${e.target?.tagName.toLowerCase()}.${[...(e.target?.classList ?? [])].slice(0, 2).join(".")}${e.pseudoElement ?? ""}`);
  }
  return [...vistas];
};

export async function movimiento({ raiz, limite, solo }) {
  const url = await sirve(raiz), cifras = [], detalle = [`Carga de la computadora al empezar: ${loadavg()[0].toFixed(1)}`], pide = (n) => n.includes(solo);
  let fallas = 0;
  /** Un grupo a la vez, cada uno con sus ventanas: juntos se estorban y las cifras salen infladas. */
  const mide = async (motor, n, casos, uno) => {
    const R = await reparte(url, motor, n, casos, uno), mal = R.flatMap((r, i) => (r.falla ? [`NO SE MIDIÓ: ${r.falla} · ${JSON.stringify(casos[i]).slice(0, 60)}`] : []));
    fallas += mal.length;
    detalle.push(...mal);
    return R.filter((r) => !r.falla);
  };

  if (MAC && pide("paneles")) {
    const R = await mide("webkit", 1, [["side", "menú"], ["now", "Ficha"]], async (v, [cual, nombre]) => { await v.abre(T("t1")); await pausa(1200); return { nombre, x: await v.js(panel, cual, 6) }; });
    // De ida y de regreso cuesta distinto: cuenta la que cuesta más.
    cifras.push(["trabajo por cuadro al mover el menú y la Ficha", R.map((r) => mayor([0, 1].map((k) => medio(r.x.filter((_, i) => i % 2 === k).map((x) => x[0]))))), limite.cuadro, "ms"], ["anchos en que se acomoda el texto mientras", R.map((r) => mayor(r.x.map((x) => x[1]))), limite.anchos]);
    detalle.push(...R.map((r) => `panel, ${r.nombre}: ${r.x.map(([ms, a, n]) => `${ms.toFixed(0)} ms, ${a} anchos, ${n} cuadros en 320 ms`).join(" | ")}`));
  }
  if (MAC && pide("brincos")) {
    const R = await mide("webkit", 4, Object.entries(PLIEGUES), async (v, [nombre, [ruta, ...pasos]]) => {
      const datos = pasos[0] === "muchas" ? pasos.shift() : "", que = pasos.pop();
      await v.abre(ruta, { datos });
      for (const p of pasos) await v.js((...p) => { halla(...p).click(); return pausa(700); }, ...p);
      return { nombre, ...(await v.js(brinca, ...que)) };
    });
    const px = R.map((r) => r.px), pasa = (r) => r.px > (limite.brincos[r.nombre] ?? 0);
    cifras.push(["lo que brinca al abrir o cerrar algo", [medio(px), mayor(px)], null, "px"], ["y cuántas brincan más que su límite", R.filter(pasa).length, limite.pasados]);
    detalle.push(...R.map((r) => `brinca ${String(Math.round(r.px)).padStart(4)} px: ${r.nombre}${r.quien ? ` «${r.quien}»` : ""} · límite ${limite.brincos[r.nombre] ?? "sin poner en limites.mjs"}${pasa(r) ? "  ← SE PASÓ" : ""}`));
  }
  // Ni esto ni el renglón dependen de cuánto tarda un cuadro: van a la vez.
  const animaciones = pide("animaciones") && mide("chrome", 8, ["full", "reduced"].flatMap((mov) => Object.keys(PASA).map((n) => [mov, n])), async (v, [mov, nombre]) => {
    const [ruta, ms, pasa] = PASA[nombre];
    await v.abre(ruta, { mov });
    const [x] = await Promise.all([v.js(anima, ms, mov === "reduced"), pasa(v)]);
    return { mov, nombre, x };
  });
  if (MAC && pide("renglón")) {
    const largo = Array.from({ length: 36 }, (_, i) => 0.03 + (0.93 * i) / 35), siete = [0.1, 0.2, 0.3, 0.45, 0.6, 0.7, 0.8], ficha = "la Ficha", quieto = "la Ficha con «Reducido»", otros = "el menú o una segunda";
    const casos = [...[0, 1, 2, 3].map((k) => [ficha, "now", largo.filter((_, i) => i % 4 === k), { datos: "simulador" }]), [quieto, "now", siete, { mov: "reduced" }], [quieto, "now", siete, { mov: "reduced", ancho: 900, alto: 640 }], [otros, "side", [0.45, 1]], [otros, "segunda", [0.45]], [otros, "segunda", [1]]];
    const R = await mide("webkit", casos.length, casos, async (v, [nombre, gesto, alturas, op]) => { await v.abre(T("t1"), op); await pausa(900); return { nombre, gesto, ancho: op?.ancho ?? 1280, x: await v.js(renglon, gesto, alturas) }; });
    for (const [nombre, tope] of [[ficha, limite.renglon], [quieto, limite.renglonReducido], [otros, limite.renglonOtros]]) {
      const px = R.filter((r) => r.nombre === nombre).flatMap((r) => r.x.map((x) => Math.abs(x[1])));
      cifras.push([`lo que se va el renglón al abrir ${nombre}`, [medio(px), mayor(px)], tope, "px"]);
    }
    detalle.push(...R.map((r) => `renglón, ${r.nombre} (${r.gesto}, a ${r.ancho} px)\n${r.x.map(([q, peor, queda, pasos]) => `    ${q}: se va ${peor.toFixed(0)} px y queda a ${queda.toFixed(0)}, en ${pasos} cuadros`).join("\n")}`));
  }
  if (MAC && pide("mientras")) {
    const R = await mide("webkit", 5, Object.keys(MIENTRAS), async (v, nombre) => ({ nombre, px: await MIENTRAS[nombre](v) }));
    cifras.push(["lo que se va lo que lees mientras haces otra cosa", mayor(R.map((r) => r.px)), limite.mientras, "px"]);
    detalle.push(...R.map((r) => `mientras ${r.nombre}: ${r.px.toFixed(1)} px`));
  }
  await animaciones;
  if (MAC && pide("empujón")) {
    const R = await mide("webkit", 4, [false, true, false, true], async (v, seguido) => { await v.abre(T("t1")); await pausa(800); const [px] = await Promise.all([v.js(empuja, 7000), pausa(550).then(() => v.js(escribe, seguido))]); return { seguido, px }; });
    cifras.push(["lo que empuja el texto que llega, en un cuadro", mayor(R.map((r) => r.px)), limite.empuje, "px"]);
    detalle.push(...R.map((r) => `empuja ${r.px.toFixed(1)} px, ${r.seguido ? "seguido" : "a golpes"}`));
  }
  if (animaciones) for (const [mov, que, tope] of [["full", "animaciones que no son de transform ni opacity", limite.pesadas], ["reduced", "las que siguen moviendo algo con «Reducido»", limite.quietas]]) {
    const suyas = (await animaciones).filter((r) => r.mov === mov);
    cifras.push([que, new Set(suyas.flatMap((r) => r.x)).size, tope]);
    detalle.push(...suyas.filter((r) => r.x.length).map((r) => `${que}, ${r.nombre}\n    ${r.x.join("\n    ")}`));
  }
  cifras.push(["casos que no se pudieron medir", fallas, limite.fallas]);
  return { cifras, detalle };
}
