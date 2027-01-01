// Lo que tiene que pasar con el teclado y el ratón, con teclas de verdad en WebKit y en Chrome. Cada guion abre la interfaz desde cero.
import { pausa, sirve } from "./banco.mjs";
import { Atorado, MAC, reparte } from "./ventana.mjs";

const T = (id) => ({ kind: "task", id }), casa = { kind: "home" }, tienda = { kind: "project", id: "tienda" }, nueva = { kind: "new-task", id: "tienda" };
const CAJA = ".pane.is-on .compose textarea, .compose textarea, .start-box textarea";
const RECHAZO = "run_dialog_reply · Rechazar";

/** Lo que los guiones preguntan y hacen a cada rato. */
const manos = (v) => {
  const hay = (sel) => v.js((s) => !!busca(s), sel), textos = (sel, re) => v.js((s, re) => todos(s, re).map((e) => e.innerText.replace(/\s+/g, " ").trim()), sel, re);
  return {
    ...v, hay, textos,
    permiso: () => hay(".permit, .dec--perm"),
    caja: () => v.js((s) => document.querySelector(s)?.value, CAJA),
    mandado: () => v.js(() => rust.mandado),
    ruta: () => v.js(() => __banco.nav.currentRoute()),
    cola: () => textos(".waits li .t"),
    enCaja: async () => /^textarea/.test(await v.foco()),
    /** Los adjuntos de la caja; «(rota)» si su miniatura no se ve. */
    adjuntos: () => v.js(() => todos(".att-chips .att-chip, .compose-wrap .att-chip").map((e) => { const i = e.querySelector("img"); return e.querySelector(".att-name").textContent + (i && !(i.complete && i.naturalWidth) ? " (rota)" : ""); })),
    pega: (nombre) => v.js((nombre, s) => {
      const k = document.createElement("canvas"), d = new DataTransfer();
      k.width = k.height = 24;
      d.items.add(new File([Uint8Array.from(atob(k.toDataURL("image/png").split(",")[1]), (c) => c.charCodeAt(0))], nombre, { type: "image/png" }));
      const e = new ClipboardEvent("paste", { clipboardData: d, bubbles: true, cancelable: true });
      if (!e.clipboardData?.files?.length) Object.defineProperty(e, "clipboardData", { value: d }); // WebKit no lo deja poner al crearlo
      document.querySelector(s).dispatchEvent(e);
      return pausa(250);
    }, nombre, CAJA),
    manda: async (texto) => { await v.clic(CAJA); await v.teclea(texto); await v.tecla("Enter"); },
    /** Lo que mandas no acaba de llegar hasta que `suelta`. */
    detiene: () => v.js(() => void (rust.espera = new Promise((ok) => (rust.suelta = ok)))),
    suelta: async () => { await v.js(() => { rust.suelta(); rust.espera = null; }); await pausa(900); },
    /** Llega un permiso en esa conversación. */
    pide: (runId, mas) => v.js((runId, mas) => {
      const { taskId } = rust.run(runId), title = "Codex quiere correr:", request = { type: "extension_ui_request", id: `pide-${runId}`, method: "select", title: `🔐 ${title}\nnpm publish`, options: ["Permitir una vez", "Permitir en esta sesión", "Rechazar"], ...mas };
      rust.inbox.unshift({ id: `i-${runId}`, kind: "permission", runId, taskId, projectId: rust.task(taskId).projectId, title, body: "npm publish", createdAt: Date.now(), resolvedAt: null, resolution: null, payload: JSON.stringify({ dialogId: request.id, method: "select", request }) });
      rust.emit({ kind: "runEvent", runId, data: request });
      rust.emit({ kind: "inboxChanged", item: { ...rust.inbox[0] } });
      return pausa(500);
    }, runId, mas),
    /** Nada tiene el foco, como al picar en lo vacío. */
    suelto: () => v.js(() => void document.activeElement?.blur()),
    menu: async (sel, ...opciones) => { await v.clic(sel, "Más|acciones|Mover a"); for (const o of opciones) await v.clic(".pop-menu button", o, 0, 400); },
  };
};

const GUIONES = {
  async "Esc cierra el aviso del dictado, no contesta el permiso"(v, es) {
    await v.abre(T("t10"));
    await v.js(() => void (rust.cambia = (c, r) => (c === "dictado_estado" ? { disponible: true, listo: false, motorListo: false, modeloListo: false, faltaMb: 640, motor: "whisper.cpp", modelo: "large-v3-turbo-q5_0", descarga: null } : r)));
    await v.clic(".compose .dictado-btn");
    es("se abre", await v.hay(".dictado-pop"), true);
    await v.tecla("Esc");
    es("se cierra", await v.hay(".dictado-pop"), false);
    es("el permiso sigue", [await v.permiso(), await v.mandado()], [true, []]);
    es("el foco vuelve a la caja", await v.enCaja(), true);
    await pausa(900);
    await v.tecla("Esc");
    es("ya solo, Esc sí lo niega", await v.mandado(), [RECHAZO]);
  },
  async "Esc cierra el aviso de que no hay micrófono, no contesta el permiso"(v, es) {
    await v.abre(T("t10"));
    await v.clic(".compose .dictado-btn", "", 0, 700);
    await v.tecla("Esc");
    es("el permiso sigue", [await v.hay(".dictado-pop"), await v.permiso(), await v.mandado()], [false, true, []]);
  },
  async "dos Esc seguidos en la búsqueda no niegan el permiso"(v, es) {
    await v.abre(T("t10"));
    await v.clic(CAJA);
    await v.tecla("mod+f");
    es("se abre", await v.hay(".find"), true);
    await v.tecla("Esc", 2);
    es("se cierra y el permiso sigue", [await v.hay(".find"), await v.permiso(), await v.mandado()], [false, true, []]);
    await pausa(900);
    await v.tecla("Esc");
    es("ya sola, Esc sí lo niega", await v.mandado(), [RECHAZO]);
  },
  async "⌘Enter permite, pero no con la paleta abierta"(v, es) {
    await v.abre(T("t10"));
    await v.clic(CAJA);
    await v.tecla("mod+k");
    await pausa(400);
    await v.tecla("mod+Enter");
    es("no mandó nada", await v.mandado(), []);
    await v.tecla("Esc");
    await pausa(900);
    await v.tecla("mod+Enter");
    es("ya sola, ⌘Enter sí lo permite", await v.mandado(), ["run_dialog_reply · Permitir una vez"]);
  },
  async "la imagen que pegas mientras se manda otra se queda en la caja"(v, es) {
    await v.abre(T("t3"));
    await v.clic(CAJA);
    await v.pega("una.png");
    await v.teclea("mira esto");
    await v.detiene();
    await v.tecla("Enter");
    await v.pega("dos.png");
    await v.teclea("y esta");
    es("mientras se manda", [await v.adjuntos(), await v.caja()], [["una.png", "dos.png"], "y esta"]);
    await v.suelta();
    es("ya mandado", [await v.adjuntos(), await v.caja(), await v.mandado()], [["dos.png"], "y esta", ["run_prompt · mira esto · prompt · +1"]]);
  },
  async "un adjunto se queda en su conversación"(v, es) {
    await v.abre(T("t3"));
    await v.pega("mía.png");
    await v.ve(T("t1"));
    es("en otra", await v.adjuntos(), []);
    await v.ve(T("t3"));
    es("de regreso", await v.adjuntos(), ["mía.png"]);
  },
  async "lo que escribes en Inicio mientras empieza la tarea pasa a su conversación"(v, es) {
    await v.abre(casa);
    await v.detiene();
    await v.manda("Arma la lista del súper");
    await v.teclea("sin mariscos");
    es("Inicio lo recibe", await v.caja(), "sin mariscos");
    await v.suelta();
    es("sigue en la nueva", [(await v.ruta()).kind, await v.caja(), await v.enCaja()], ["task", "sin mariscos", true]);
  },
  async "si la nueva no logra arrancar, lo que escribiste regresa a su caja"(v, es) {
    await v.abre(casa);
    await v.js(() => void (rust.sordo = true));
    await v.manda("Arma la lista del súper");
    await pausa(1500);
    es("en la caja, y ya no como dicho", [await v.caja(), await v.textos(".conv-scroll .me")], ["Arma la lista del súper", []]);
    es("dice por qué", (await v.textos(".conv-scroll", "falló: Hoy no arranca")).length, 1);
    await v.js(() => void (rust.sordo = false));
    await v.clic(".sline button", "Reintentar", 0, 700);
    es("«Reintentar» lo manda otra vez", [(await v.mandado()).at(-1), await v.caja(), (await v.textos(".conv-scroll .me")).length], ["run_prompt · Arma la lista del súper · prompt", "", 1]);
  },
  async "«Reintentar» en Inicio manda lo que no le llegó; si le llegó todo, que siga"(v, es) {
    await v.abre(casa);
    await v.clic(".card-acts button", "Reintentar", 0, 700);
    es("que siga", await v.mandado(), ["run_prompt · El intento anterior falló. Inténtalo de nuevo desde donde te quedaste. · prompt"]);
    await v.abre(T("t4"));
    await v.js(() => void (rust.sordo = true));
    await v.manda("Usa la librería de antes");
    await pausa(900);
    await v.ve(casa);
    await v.js(() => void (rust.sordo = false));
    await v.clic(".card-acts button", "Reintentar", 0, 700);
    es("lo tuyo", (await v.mandado()).at(-1), "run_prompt · Usa la librería de antes · prompt");
    await v.ve(T("t4"));
    es("y su caja queda libre", await v.caja(), "");
  },
  ...Object.fromEntries([["Inicio", casa], ["«Nueva tarea»", nueva]].map(([n, ruta]) => [`la imagen que pegas en ${n} mientras empieza pasa a la nueva`, async (v, es) => {
    await v.abre(ruta);
    await v.pega("una.png");
    await v.detiene();
    await v.manda("Arma la lista");
    await v.pega("dos.png");
    es("mientras empieza", await v.adjuntos(), ["una.png", "dos.png"]);
    await v.suelta();
    const suya = await v.ruta();
    es("en la nueva", [suya.kind, await v.adjuntos(), await v.mandado()], ["task", ["dos.png"], ["task_quick_start · Arma la lista · +1"]]);
    await v.ve(ruta);
    es("atrás no queda nada", [await v.adjuntos(), await v.caja()], [[], ""]);
    await v.ve(suya);
    es("al regresar sigue y se ve", await v.adjuntos(), ["dos.png"]);
  }])),
  async "irte a medio envío no deja nada atrás"(v, es) {
    await v.abre(T("t3"));
    await v.pega("mía.png");
    await v.detiene();
    await v.manda("mira");
    await v.ve(T("t1"));
    await v.suelta();
    es("llegó y no se coló en la otra", [await v.adjuntos(), await v.mandado()], [[], ["run_prompt · mira · prompt · +1"]]);
    await v.ve(T("t3"));
    es("de regreso", [await v.adjuntos(), await v.caja()], [[], ""]);
  },
  async "si regresas antes de que acabe de mandarse, el adjunto sigue a la vista"(v, es) {
    await v.abre(T("t3"));
    await v.pega("mía.png");
    await v.detiene();
    await v.manda("mira");
    await v.ve(T("t1"));
    await v.ve(T("t3"));
    es("todavía saliendo", [await v.adjuntos(), await v.caja()], [["mía.png"], ""]);
    await v.suelta();
    es("ya salió", [await v.adjuntos(), await v.mandado()], [[], ["run_prompt · mira · prompt · +1"]]);
  },
  async "con opciones que son números, 4 es «4» y no la cuarta"(v, es) {
    await v.abre();
    await v.js(() => void (rust.cambia = (c, r) => (c === "session_read" ? JSON.parse(JSON.stringify(r).replace(/:::opciones[^:]*?:::/g, ":::opciones ¿Para cuántas personas?\\n- 2 | Mesa junto a la ventana\\n- 4 | Mesa del centro\\n- 6 | Salón aparte\\n:::")) : r)));
    await v.ve(T("g2"));
    await v.manda("4");
    es("mandó", await v.mandado(), ["run_prompt · 4 · prompt"]);
  },
  async "con opciones de texto, 2 es la segunda"(v, es) {
    await v.abre(T("g2"));
    await v.clic(CAJA);
    await v.teclea("2");
    es("se marca", (await v.textos(".dopt.is-on, .dopt[aria-checked=true], .dopt.is-picked"))[0]?.slice(0, 8), "Cuchillo");
    await v.tecla("Enter");
    es("mandó", await v.mandado(), ["run_prompt · Cuchillo con su nombre grabado · prompt"]);
  },
  async "corregir el de en medio de la fila deja a los otros esperando"(v, es) {
    await v.abre(T("t1"));
    for (const t of ["uno", "dos", "tres"]) await v.manda(t);
    es("la fila", await v.cola(), ["uno", "dos", "tres"]);
    await v.js(() => { document.querySelectorAll(".waits li")[1].querySelector("[aria-label^=Corregirlo]").click(); return pausa(500); });
    es("al corregir", [await v.cola(), await v.caja(), await v.enCaja()], [["uno", "tres"], "dos", true]);
  },
  async "si no se pudo volver a formar, el texto regresa a la caja"(v, es) {
    await v.abre(T("t1"));
    for (const t of ["uno", "dos", "tres"]) await v.manda(t);
    await v.js(() => { rust.rompe = (c, a) => c === "run_prompt" && a.message === "tres"; document.querySelectorAll(".waits li")[0].querySelector("[aria-label^=Quitarlo]").click(); return pausa(600); });
    es("al quitar el primero", [await v.cola(), await v.caja()], [["dos"], "tres"]);
  },
  async "quitar de la fila uno que ya leyó no borra otro"(v, es) {
    await v.abre(T("t1"));
    for (const t of ["uno", "dos", "tres"]) await v.manda(t);
    await v.js(() => { rust.cambia = (c, r) => (c === "run_rpc" && r?.data?.followUp ? { data: { steering: [], followUp: r.data.followUp.filter((x) => x !== "uno") } } : r); document.querySelectorAll(".waits li")[0].querySelector("[aria-label^=Quitarlo]").click(); return pausa(600); });
    es("quedan los otros y lo dice", [await v.cola(), (await v.textos(".toast"))[0]], [["dos", "tres"], "Ese ya lo leyó."]);
  },
  async "detener sigue de una vez con lo que no alcanzó a leer"(v, es) {
    await v.abre(T("t1"));
    for (const t of ["uno", "dos"]) await v.manda(t);
    await v.clic(".compose button", "Detener y seguir", 0, 900);
    es("con una sola orden", (await v.mandado()).slice(2), ["run_stop · y sigue"]);
    es("lo recibe junto", (await v.textos(".conv-scroll .me")).at(-1)?.slice(-7), "uno dos");
    es("no queda nada esperando ni en la caja", [await v.cola(), await v.caja()], [[], ""]);
    es("lo que cortaste no dice que entregó", await v.textos(".deliver .lbl"), ["Hizo"]);
  },
  async "al volver a abrirla, el turno que detuviste tampoco dice que entregó"(v, es) {
    await v.abre();
    await v.js(() => void (rust.cambia = (c, r) => (c === "session_read" && r.messages.length ? { ...r, messages: [...r.messages, { role: "stopped", timestamp: Date.now() }, ...r.messages, ...r.messages] } : r)));
    await v.ve(T("t2"));
    await v.clic(".acta");
    es("el detenido, el que acabó y el que pregunta", await v.textos(".deliver .lbl"), ["Hizo", "Entregó", "Hizo"]);
  },
  async "recién instalada, los permisos dicen con qué va a trabajar"(v, es) {
    for (const [donde, ruta] of [["Inicio", casa], ["«Nueva tarea»", nueva]]) {
      await v.abre(ruta);
      es(donde, await v.textos(".perm-mode"), ["seguro"]);
    }
  },
  async "si la detienes desde «En marcha», lo que no leyó regresa a su caja"(v, es) {
    await v.abre(T("t1"));
    for (const t of ["uno", "dos"]) await v.manda(t);
    await v.clic(".nav-panel .pool-meter", "", 0, 700);
    await v.js(() => { todos(".mr-task").find((e) => /tarjeta/.test(e.textContent)).querySelector(".mr-thead .danger").click(); return pausa(900); });
    es("se detuvo y nada más", (await v.mandado()).slice(2), ["run_stop"]);
    es("está en la caja, y lo dice", [await v.caja(), await v.cola(), (await v.textos(".toast"))[0]], ["uno\n\ndos", [], "Lo que no alcanzó a leer regresó a la caja."]);
  },
  async "abrir «En marcha» no tapa lo último ni deja un hueco"(v, es) {
    const aire = () => v.js(() => halla(".conv-dock-in").getBoundingClientRect().top - todos(".conv-scroll :is(p, li, .step, .steps-head)").at(-1).getBoundingClientRect().bottom);
    await v.abre(T("t1"));
    const antes = await aire();
    await v.clic(".mr-tray .mr-head", "", 0, 900);
    es("lo último queda igual de cerca de la caja", Math.abs((await aire()) - antes) <= 2, true);
  },
  async "⌘Z con la caja vacía deshace lo del aviso"(v, es) {
    await v.abre(T("t4"));
    await v.clic(".cab-btn", "cerrar", 0, 700);
    await v.clic(CAJA);
    es("hay aviso", (await v.textos(".toast")).length, 1);
    await v.tecla("mod+z");
    await pausa(600);
    es("se deshizo", [(await v.textos(".toast")).length, await v.mandado()], [0, ["task_move · done", "run_reopen"]]);
  },
  async "⌘Z con texto escrito es del texto"(v, es) {
    await v.abre(T("t3"));
    await v.js(() => __banco.toast.notify("Prueba", { undo: () => (window.deshizo = true) }));
    await v.clic(CAJA);
    await v.teclea("hola");
    await v.tecla("mod+z");
    es("el aviso no se deshizo", await v.js(() => !!window.deshizo), false);
  },
  async "Esc en una nota con cambios no los tira"(v, es) {
    await v.abre({ kind: "memory" });
    await v.clic(".mm-row-main", "", 0, 600);
    await v.clic(".mm-card textarea");
    await v.teclea(" y algo más");
    await v.tecla("Tab", 2);
    await v.tecla("Esc");
    await pausa(400);
    es("sigue abierta con lo escrito", (await v.js(() => busca(".mm-card textarea")?.value))?.slice(-11), " y algo más");
    es("el foco vuelve al texto", await v.enCaja(), true);
  },
  async "V no marca nada si no tocaste un archivo"(v, es) {
    await v.abre(T("t4"));
    await v.clic(".cab-btn", "^ ?Cambios", 0, 900);
    const vistos = () => v.js(() => document.querySelectorAll("[aria-label^=Visto][aria-pressed=true]").length);
    await v.tecla("v");
    es("sin tocar ninguno", await vistos(), 0);
    await v.clic("[data-file] .file-toggle");
    await v.tecla("v");
    es("ya en uno", await vistos(), 1);
  },
  async "con un permiso, el último archivo de Cambios se alcanza a ver"(v, es) {
    await v.abre(null, { ancho: 1100, alto: 720 });
    await v.js(() => void (rust.cambia = (c, r, a) => (c === "run_changes" && a.runId === "r10" ? __TAURI_INTERNALS__.invoke(c, { runId: "r4" }) : r)));
    await v.ve(T("t10"));
    await v.clic(".cab-btn", "^ ?Cambios", 0, 900);
    const [ultimo, abajo] = await v.js(async () => { busca(".results-stream").scrollTop = 1e6; await pausa(400); return [todos(".results-stream .file-card, .results-stream .rs-foot, .results-stream .file-row").at(-1).getBoundingClientRect().bottom, Math.min(...todos(".conv-dock-in, .permit, .dec--perm").map((e) => e.getBoundingClientRect().top))]; });
    es("acaba arriba de lo de abajo", ultimo <= abajo, true);
  },
  async "marcar como no vista te saca y la deja como nueva"(v, es) {
    const fila = () => v.js(() => document.querySelector('[data-conv="t3"]')?.className ?? "");
    await v.abre(T("t3"));
    await v.menu(".cab [aria-haspopup=menu]", "no vista");
    es("en el menú, nueva, y tú en Inicio", [/is-new/.test(await fila()), (await v.ruta()).kind], [true, "home"]);
    es("queda guardado", await v.js(() => Number(localStorage.getItem("pilas.vista.t3")) < 0), true);
    await v.ve(T("t3"));
    await v.ve(casa);
    es("al abrirla deja de serlo", /is-new/.test(await fila()), false);
  },
  async "con dos al lado, marcar una como no vista deja la otra"(v, es) {
    await v.abre(T("t3"), { ancho: 1600, alto: 900 });
    await v.js(() => { __banco.nav.openBeside("t1"); return pausa(1200); });
    es("hay dos", (await v.textos(".pane h1")).length, 2);
    await v.menu(".pane:first-child .cab [aria-haspopup=menu]", "no vista");
    await pausa(500);
    es("queda la otra", [await v.ruta(), (await v.textos(".pane h1")).length], [T("t1"), 1]);
  },
  async "pasar varias a otro proyecto se deshace con todo y su hito"(v, es) {
    await v.abre(tienda);
    await v.js(() => { for (const e of todos(".pj-row", "cupones|Fotos de producto|catálogo").slice(-2)) e.querySelector("input[type=checkbox]").click(); return pausa(300); });
    await v.menu(".pj-selbar button", "otro proyecto", "Oaxaca");
    es("se pasan y lo dice", [await v.mandado(), (await v.textos(".toast"))[0]], [Array(2).fill('task_update · {"projectId":"oaxaca"}'), "2 tareas ahora son de Viaje a Oaxaca. Deshacer"]);
    await v.clic(".toast button", "Deshacer", 0, 700);
    es("regresan", (await v.mandado()).slice(2), ['task_update · {"projectId":"tienda","milestoneId":"m2"}', 'task_update · {"projectId":"tienda","milestoneId":"m3"}']);
  },
  async "el tablero enseña quince cerradas y lleva a las demás"(v, es) {
    await v.abre();
    await v.js(() => void (rust.cambia = (c, r) => (c === "tasks_list" && r[0]?.status === "done" ? Array.from({ length: 22 }, (_, i) => ({ ...r[i % r.length], id: `h${i}`, title: `${r[i % r.length].title} ${i + 1}` })) : r)));
    await v.ve(tienda);
    await v.clic(".segmented button", "Tablero", 0, 600);
    es("dice que hay más", (await v.textos(".lane-more"))[0], "Ver todas en la lista");
    await v.clic(".lane-more", "", 0, 700);
    es("en la lista están todas", await v.js(() => todos(".pj-list .vsec").find((e) => /^Cerradas/.test(e.querySelector("h2").textContent))?.querySelectorAll("li").length), 22);
  },
  async "el marcador del menú llega de una vez con el teclado y viaja con el ratón"(v, es) {
    const lugares = () => v.js(() => { const i = document.querySelector(".nav-scroll > .ind"), xs = (window.lugares = new Set()); let n = 0; (function f() { xs.add(Math.round(new DOMMatrix(getComputedStyle(i).transform).m42)); if (n++ < 40) requestAnimationFrame(f); })(); });
    await v.abre(T("t1"));
    await lugares();
    await v.tecla("mod+j");
    await pausa(600);
    es("con ⌘J no pasa por en medio", (await v.js(() => window.lugares.size)) <= 3, true);
    await v.sobre(".conv-row", "", 4);
    await lugares();
    await v.clic(".conv-row", "", 4, 700);
    es("con el ratón sí", (await v.js(() => window.lugares.size)) > 3, true);
  },
  async "los botones de Skills dicen de cuál son"(v, es) {
    const mudos = () => v.js(() => (halla(".sk-card, .sk-row"), todos(".sk-card, .sk-row")).flatMap((c) => { const suyo = c.querySelector("h3, .sk-row-name span").textContent; return [...c.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent).filter((t) => !t.includes(suyo)); }));
    await v.abre({ kind: "skills" });
    es("los de por revisar", await mudos(), []);
    await v.ve({ kind: "skills", tab: "have" });
    es("los de los que hay", await mudos(), []);
  },
  async "el aviso de una importación que falló no vuelve después de «Entendido»"(v, es) {
    const llega = (...errors) => v.js((e) => { rust.importo = JSON.stringify({ scanned: 9, imported: 0, already: 8, skippedSubagents: 0, skippedEmpty: 0, projectsCreated: [], errors: e }); rust.guardado ??= {}; rust.cambia = (c, r, a) => (!/^import:/.test(a.key) ? r : c === "settings_set" ? void (rust.guardado[a.key] = a.value) : a.key === "import:last" ? rust.importo : rust.guardado[a.key] ?? null); }, errors);
    const avisos = async () => { await v.ve({ kind: "settings" }); await v.ve(casa); return (await v.textos(".att-notice")).length; };
    await v.abre();
    await llega("a.jsonl: no se pudo abrir");
    es("la primera vez", await avisos(), 1);
    await v.clic(".att-notice .btn", "Entendido");
    es("la misma, otra vez", await avisos(), 0);
    await llega("a.jsonl: no se pudo abrir", "b.jsonl: no se pudo abrir");
    es("si falla otra, sí", await avisos(), 1);
  },
  async "un subagente de un modelo por plan no enseña precio"(v, es) {
    await v.abre(T("t1"));
    await v.js(async () => {
      const ev = (data) => rust.emit({ kind: "runEvent", runId: "r1", data }), ahora = Date.now();
      await pausa(700);
      ev({ type: "tool_execution_start", toolCallId: "sx", toolName: "Agent", args: { description: "Revisar el reembolso", subagent_type: "Explore", prompt: "…" } });
      ev({ type: "extension_ui_request", method: "setWidget", widgetKey: "pilas:subagents", widgetLines: [JSON.stringify({ v: 1, at: ahora, totalCostUsd: 0.12, workflows: [], agents: [{ id: "ag1", type: "Explore", description: "Revisar el reembolso", status: "running", model: "openai-codex/gpt-5.6-codex-mini", startedAt: ahora - 40_000, tokens: { total: 48_000 }, costUsd: 0.12, sessionFile: "/x/ag1.jsonl", lastAt: ahora }] })] });
      await pausa(900);
      todos(".sa .sa-toggle:not(:disabled)").at(-1)?.click();
      await pausa(600);
    });
    const dice = (await v.textos(".sa-meta")).at(-1) ?? "";
    es("dice cuánto lleva, sin precio", [/48 mil tokens/.test(dice), /\$/.test(dice)], [true, false]);
  },
  async "una ruta larga en Cambios cabe en su renglón"(v, es) {
    for (const [ancho, alLado] of [[1280], [900], [1440, "t3"], [1600, "t3"]]) {
      await v.abre(null, { ancho, alto: 820 });
      await v.js(() => void (rust.cambia = async (c, r, a) => (c === "run_changes" ? (a.runId === "r10" ? await __TAURI_INTERNALS__.invoke(c, { runId: "r4" }) : JSON.parse(JSON.stringify(r).replaceAll("src/carrito/Carrito.tsx", "src/componentes/carrito/resumen/CalculadoraDeImpuestosYEnvio.tsx"))) : r)));
      await v.ve(T("t10"));
      if (alLado) await v.js((id) => { __banco.nav.openBeside(id); return pausa(1100); }, alLado);
      await v.clic(".pane:first-child .cab-btn, .cab-btn", "^ ?Cambios", 0, 900);
      es(`a ${ancho}${alLado ? " con otra al lado" : ""}: cabe todo, y el nombre entero`, await v.js(() => {
        const f = busca(".file-head", "Calculadora"), t = f.querySelector(".file-toggle"), nombre = document.createRange();
        nombre.selectNodeContents(t.querySelector(".mono"));
        return [[...f.children].every((e) => e.getBoundingClientRect().right <= f.getBoundingClientRect().right + 0.5), nombre.getBoundingClientRect().right <= t.getBoundingClientRect().right + 0.5];
      }), [true, true]);
    }
  },
  async "un permiso que vence a la vista no tumba la conversación"(v, es) {
    await v.abre(T("t1"));
    await v.clic(CAJA);
    await v.pide("r1", { timeout: 1200 });
    es("se ve", await v.permiso(), true);
    await pausa(1500);
    // Rust lo cierra un momento después del tope.
    await v.js(() => { rust.inbox[0].resolvedAt = Date.now(); rust.emit({ kind: "inboxChanged", item: null }); return pausa(400); });
    es("se quita solo, sin contestar", [await v.permiso(), await v.mandado()], [false, []]);
    await v.clic(CAJA);
    await v.teclea("sigue");
    es("la caja sigue ahí", await v.caja(), "sigue");
  },
  async "si la abres cuando ya está respondiendo, la respuesta se ve"(v, es) {
    const dice = "El reporte ya está: diciembre cerró en 184,220.";
    await v.abre(casa);
    await v.js(() => {
      Object.assign(rust.run("r3"), { state: "working", endedAt: null });
      rust.emit({ kind: "runChanged", run: { ...rust.run("r3") } });
      // El archivo crece cuando un mensaje termina; la lectura trae lo que había cuando empezó.
      window.escrito = [];
      rust.cambia = async (c, r) => { if (c !== "session_read") return r; const ya = [...escrito]; await pausa(600); return { ...r, messages: [...r.messages, ...ya] }; };
      __banco.nav.navigate({ kind: "task", id: "t3" });
      return pausa(250);
    });
    await v.js((dice) => {
      const message = { role: "assistant", content: [{ type: "text", text: dice }], stopReason: "stop", usage: { input: 10, output: 10 } };
      escrito.push({ ...message, timestamp: Date.now() });
      for (const data of [{ type: "message_start", message: { ...message, content: [] } }, { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "El reporte " } }, { type: "message_end", message }]) rust.emit({ kind: "runEvent", runId: "r3", data });
      return pausa(2000);
    }, dice);
    es("una vez", await v.js((d) => document.querySelector(".conv-scroll").innerText.split(d).length - 1, dice), 1);
  },
  async "al unir otro par de notas, el texto es el de ese par"(v, es) {
    const marca = (...cuales) => v.js((cuales) => { for (const n of cuales) halla(".mm-list .mm-check", "", n).click(); return pausa(250); }, cuales);
    const une = async () => { await v.clic(".mm-selbar button", "Unir", 0, 500); return v.js(() => halla(".mm-merge textarea").value); };
    await v.abre({ kind: "memory" }, { alto: 1000 });
    await marca(0, 1);
    const uno = await une();
    await marca(0, 1, 2, 3);
    es("cambia con el par", (await une()) === uno, false);
  },
  async "una rutina que cambió por fuera se ve como quedó"(v, es) {
    await v.abre({ kind: "routines", id: "ro1" });
    await v.js(() => { rust.cambia = (c, r) => (c === "routines_list" && Object.assign(r.routines.find((x) => x.id === "ro1"), { prompt: "Lo que le puso una conversación", updatedAt: Date.now() + 5 }), r); rust.emit({ kind: "routinesChanged", paused: false }); return pausa(500); });
    await v.clic(".rt-row", "Gastos", 0, 400);
    await v.clic(".rt-row", "Resumen", 0, 400);
    es("no la tocaste: es la nueva", await v.js(() => halla(".rt-area").value), "Lo que le puso una conversación");
  },
  async "un título que cambió por fuera no se pisa, y el que no se guardó no se pierde"(v, es) {
    const titulo = () => v.js(() => halla(".cab-name .editable").innerText);
    await v.abre(T("t3"));
    await v.clic(".cab-name .editable");
    await v.js(() => { rust.emit({ kind: "taskChanged", task: { ...Object.assign(rust.task("t3"), { title: "El que puso Pilas", updatedAt: Date.now() }) } }); return pausa(200); });
    await v.clic(CAJA, "", 0, 400);
    es("sales sin tocarlo", [await titulo(), await v.mandado()], ["El que puso Pilas", []]);
    await v.js(() => void (rust.rompe = (c) => c === "task_update"));
    await v.clic(".cab-name .editable");
    await v.js(() => halla(".editable-input").select());
    await v.teclea("mi título");
    await v.tecla("Enter");
    await pausa(300);
    await v.js(() => void (rust.rompe = null));
    await v.clic(".toast button", "Reintentar", 0, 500);
    es("con «Reintentar» se guarda", await titulo(), "mi título");
  },
  async "lo que escribes en Inicio, en un proyecto nuevo y al enseñar te espera"(v, es) {
    const dice = (sel) => v.js((s) => halla(s).value, sel);
    await v.abre(casa);
    await v.clic(CAJA);
    await v.teclea("comprar boletos");
    await v.ve({ kind: "new-project", focus: "new" });
    await v.clic("#np-name");
    await v.teclea("Taller");
    await v.ve({ kind: "memory", teach: true });
    await v.clic(".mm-teach textarea, .mm-textarea");
    await v.teclea("precios en pesos");
    await v.tecla("Esc");
    await v.ve(casa);
    es("Inicio", await v.caja(), "comprar boletos");
    await v.ve({ kind: "new-project", focus: "new" });
    es("proyecto nuevo", await dice("#np-name"), "Taller");
    await v.ve({ kind: "memory", teach: true });
    es("enseñar", await dice(".mm-teach textarea, .mm-textarea"), "precios en pesos");
  },
  async "con un diálogo abierto, los atajos no te sacan de ahí"(v, es) {
    await v.abre(T("t3"));
    await v.menu(".sline [aria-haspopup=menu]", "Otro intento");
    await v.clic("[role=dialog] textarea");
    await v.teclea("con barras apiladas");
    await v.tecla("mod+j");
    await v.tecla("mod+[");
    es("sigues ahí", [(await v.ruta()).id, await v.js(() => halla("[role=dialog] textarea").value)], ["t3", "con barras apiladas"]);
    await v.tecla("mod+k");
    await pausa(300);
    await v.tecla("Esc");
    es("⌘K sí, encima", await v.js(() => halla("[role=dialog] textarea").value), "con barras apiladas");
  },
  async "con dos al lado, si una se elimina la otra sigue"(v, es) {
    const abiertas = () => v.textos(".pane h1, .pane .void b");
    await v.abre(T("t3"), { ancho: 1600, alto: 900 });
    await v.js(() => { rust.cambia = (c, r, a) => (c === "task_delete" ? { id: a.id, title: "x", projectId: "tienda", changedFiles: 0 } : r); __banco.nav.openBeside("t2"); return pausa(1000); });
    await v.js(() => { rust.emit({ kind: "taskDeleted", taskId: "t2", projectId: "tienda" }); return pausa(400); });
    es("la eliminó un agente: se dice", await abiertas(), ["Reporte de ventas de diciembre", "Esta conversación ya no está"]);
    await v.clic(".pane .void button", "Quitarla", 0, 500);
    es("y se quita", await abiertas(), ["Reporte de ventas de diciembre"]);
    await v.js(() => { __banco.nav.openBeside("t1"); return pausa(900); });
    await v.menu(".pane:first-child .cab [aria-haspopup=menu]", "Eliminar");
    await pausa(700);
    es("la eliminas tú: queda la otra", [await abiertas(), (await v.ruta()).id], [["Que el pago con tarjeta no se quede cargando en Safari"], "t1"]);
  },
  async "si «Deshacer» no pudo regresarlo a la fila, regresa a la caja"(v, es) {
    await v.abre(T("t1"));
    await v.manda("y en Chrome");
    await v.clic(".waits [aria-label^=Quitarlo]", "", 0, 500);
    await v.js(() => void (rust.rompe = (c) => c === "run_prompt"));
    await v.clic(".toast button", "Deshacer", 0, 600);
    es("en la caja", [await v.cola(), await v.caja()], [[], "y en Chrome"]);
  },
  async "dos clics seguidos mandan una sola vez"(v, es) {
    const cuenta = (cual) => v.js((cual) => { window.van = 0; rust.cambia = async (c, r, a) => { if (`${c} ${a?.op ?? ""}`.trim() !== cual) return r; van++; await pausa(500); return r; }; }, cual);
    const dos = async (sel, re) => { await v.js(async (s, re) => { const b = halla(s, re); b.focus(); b.click(); await pausa(120); (b.isConnected ? b : busca(s, re))?.click(); await pausa(800); }, sel, re); return v.js(() => van); };
    await v.abre({ kind: "skills", tab: "review" });
    await cuenta("skills apply");
    es("crear un skill", await dos(".sk-card .btn--primary", "Crear"), 1);
    await v.ve(casa);
    await v.js(() => { const i = rust.inbox.find((x) => x.id === "i7"); i.payload = JSON.stringify({ options: [{ label: "Clase de pan", hint: "$1,380" }, { label: "Caja de moles", hint: "$890" }] }); rust.emit({ kind: "inboxChanged", item: { ...i } }); return pausa(400); });
    await cuenta("run_prompt");
    es("contestar desde Inicio", await dos(".card-choice"), 1);
  },
  async "al reabrirla, el renglón dice dónde quedó"(v, es) {
    await v.abre(T("t3"));
    await v.clic(".sline .iconbtn, .sline button", "Cerrar", 0, 600);
    es("cerrada", (await v.textos(".sline .lbl"))[0], "Cerrada");
    await v.clic(".sline .iconbtn, .sline button", "Reabrir", 0, 600);
    es("reabierta", (await v.textos(".sline .lbl"))[0], "Siguiente");
  },
  async "etiquetar varias notas se puede deshacer"(v, es) {
    await v.abre({ kind: "memory" }, { alto: 1000 });
    await v.js(() => { window.pide = []; rust.cambia = (c, r, a) => (c === "memory" && a.op === "update" && pide.push(a.args.patch?.tags ?? a.args.tags), r); for (const n of [0, 1]) halla(".mm-list .mm-check", "", n).click(); return pausa(250); });
    await v.clic(".mm-selbar button", "Etiquetar", 0, 300);
    await v.teclea("Fin de año");
    await v.tecla("Enter");
    await pausa(300);
    const ida = await v.js(() => pide.splice(0));
    await v.clic(".toast button", "Deshacer", 0, 400);
    const vuelta = await v.js(() => pide.splice(0));
    es("se la pone y se la quita", [ida.map((t) => t.at(-1)), vuelta], [["Fin de año", "Fin de año"], ida.map((t) => t.slice(0, -1))]);
  },
};

/** Atrás con la primera de cada par y adelante con la otra. */
const irYVenir = (...pares) => async (v, es) => {
  await v.ve(tienda);
  await v.ve(T("t3"));
  for (const [atras, adelante] of pares) {
    await v.tecla(atras);
    const alla = (await v.ruta()).kind;
    await v.tecla(adelante);
    es([atras, alla, (await v.ruta()).kind], [atras, "project", "task"]);
  }
};
/** Cada renglón de la hoja de ⌘/ (src/ui/shortcuts.ts) y qué tiene que pasar. El que se agregue allá sin su prueba aquí, falla. */
const ATAJOS = {
  "En todas partes": {
    async "Nueva tarea o buscar"(v, es) {
      await v.tecla("mod+k");
      await pausa(300);
      es(await v.hay(".palette-overlay"), true);
      await v.tecla("Esc");
      await pausa(300);
    },
    async "Ir a la siguiente que te espera"(v, es) {
      await v.ve(casa);
      await v.tecla("mod+j");
      await pausa(500);
      es((await v.ruta()).kind, "task");
    },
    async "Menú completo o solo íconos"(v, es) {
      const ancho = async () => (await pausa(700), v.js(() => Math.round(halla(".nav-panel").getBoundingClientRect().width))), antes = await ancho();
      await v.tecla("mod+b");
      es((await ancho()) < antes / 2, true);
      await v.tecla("mod+b");
      es(await ancho(), antes);
    },
    "Atrás y adelante (también ⌘[ y ⌘])": irYVenir(["mod+opt+Izq", "mod+opt+Der"], ["mod+[", "mod+]"]),
    "Atrás y adelante (también Ctrl+[ y Ctrl+])": irYVenir(["opt+Izq", "opt+Der"], ["mod+[", "mod+]"]),
    async "Lo mismo, si no estás escribiendo"(v, es) {
      await v.ve(tienda);
      await v.ve(T("t3"));
      await v.clic(CAJA);
      await v.tecla("opt+Izq");
      es((await v.ruta()).kind, "task");
      await v.suelto();
      await v.tecla("opt+Izq");
      es((await v.ruta()).kind, "project");
      await v.suelto();
      await v.tecla("opt+Der");
      es((await v.ruta()).kind, "task");
    },
    async "De campo en campo, sin pasar por los botones"(v, es) {
      await v.ve({ kind: "new-project", focus: "new" });
      await v.clic("#np-name");
      await v.tecla("opt+Tab");
      es(await v.js(() => [document.activeElement.matches("input, textarea"), document.activeElement.id !== "np-name"]), [true, true]);
    },
    async "Ir a la caja de escribir"(v, es) {
      await v.ve(T("t3"));
      await v.suelto();
      await v.tecla("mod+1");
      es(await v.enCaja(), true);
    },
    async "Deshacer lo del último aviso"(v, es) {
      await v.js(() => __banco.toast.notify("Prueba", { undo: () => (window.deshizo = true) }));
      await v.tecla("mod+z");
      es(await v.js(() => !!window.deshizo), true);
    },
    async "Esta hoja"(v, es) {
      await v.tecla("mod+/");
      const abierta = await v.hay(".keys-sheet");
      await v.tecla("mod+/");
      await pausa(300);
      es([abierta, await v.hay(".keys-sheet")], [true, false]);
    },
  },
  "En una conversación": {
    async "Buscar en ella y ver sus turnos"(v, es) {
      await v.ve(T("t1"));
      await v.tecla("mod+f");
      es(await v.hay(".find"), true);
      await v.tecla("Esc");
    },
    async "Subir y bajar, con la caja vacía"(v, es) {
      const y = async () => (await pausa(600), v.js(() => Math.round(halla(".conv-scroll").scrollTop)));
      await v.ve(T("t2"));
      await v.clic(CAJA);
      const abajo = await y();
      await v.tecla("RePag");
      const arriba = await y();
      await v.tecla("AvPag");
      es([arriba < abajo, await y()], [true, abajo]);
    },
    async "Abrir o guardar la Ficha"(v, es) {
      const abierta = async () => (await pausa(500), v.hay("#now-panel:not([inert])")), antes = await abierta();
      await v.tecla("mod+opt+b");
      const luego = await abierta();
      await v.tecla("mod+opt+b");
      es([luego, await abierta()], [!antes, antes]);
    },
    async "Cerrarla (queda en Cerradas)"(v, es) {
      await v.ve(T("f1"));
      await v.tecla("mod+may+Enter");
      await pausa(500);
      es(await v.js(() => rust.task("f1").status), "done");
    },
    async "En la caja, elegir una respuesta (Enter la manda)"(v, es) {
      await v.ve(T("g2"));
      await v.clic(CAJA);
      await v.teclea("2");
      await v.tecla("Enter");
      es((await v.mandado()).at(-1), "run_prompt · Cuchillo con su nombre grabado · prompt");
    },
    async "Permitir una vez o no permitir, con la caja vacía"(v, es) {
      await v.ve(T("t10"));
      await v.clic(CAJA);
      await v.tecla("mod+Enter");
      es((await v.mandado()).at(-1), "run_dialog_reply · Permitir una vez");
      await v.pide("r10");
      await pausa(500);
      await v.tecla("Esc");
      es((await v.mandado()).at(-1), RECHAZO);
    },
    async "En Cambios, en el archivo que tocaste: visto, y al que sigue"(v, es) {
      await v.ve(T("t4"));
      await v.clic(".cab-btn", "^ ?Cambios", 0, 900);
      await v.clic("[data-file] .file-toggle");
      await v.tecla("v");
      await pausa(400);
      await v.tecla("v");
      es(await v.js(() => document.querySelectorAll("[aria-label^=Visto][aria-pressed=true]").length), 2);
    },
    async "En el menú: abrirla al lado"(v, es) {
      await v.ve(T("t3"));
      // En Mac, Chrome toma Ctrl+clic como el derecho y no llega ningún clic: ahí no hay qué probar.
      if (MAC && v.motor === "chrome") return v.js(() => (__banco.nav.openBeside("t1"), pausa(1100)));
      await v.clic('.nav-panel [data-conv="t1"]', "", 0, 1100, "mod");
      es(await v.textos(".pane h1"), ["Reporte de ventas de diciembre", "Que el pago con tarjeta no se quede cargando en Safari"]);
    },
    async "Con dos al lado: ir a la de la derecha"(v, es) {
      const cual = () => v.js(() => todos(".pane").indexOf(document.activeElement.closest(".pane")));
      await v.tecla("mod+2");
      const derecha = await cual();
      await v.tecla("mod+1");
      es([derecha, await cual()], [1, 0]);
    },
  },
  "Al escribir": {
    async "Mandar"(v, es) {
      await v.ve(T("t3"));
      await v.manda("gracias");
      es(await v.mandado(), ["run_prompt · gracias · prompt"]);
    },
    async "Otro renglón"(v, es) {
      await v.ve(T("g1"));
      await v.clic(CAJA);
      await v.teclea("uno");
      await v.tecla("may+Enter");
      await v.teclea("dos");
      es(await v.caja(), "uno\ndos");
    },
    async "Mencionar un archivo"(v, es) {
      await v.ve(T("t4"));
      await v.clic(CAJA);
      await v.teclea("@pago");
      await pausa(300);
      es(await v.hay(".at-menu [role=option]"), true);
      await v.tecla("Esc");
    },
    async "Dictar"(v, es) {
      await v.tecla("mod+may+m");
      es(await v.js(() => halla(".compose .dictado").dataset.fase === "inactivo"), false); // sin micrófono: se queda pidiéndolo o dice que no hay
      await v.tecla("Esc");
    },
    async "En Inicio, guardarla para después; en un formulario, guardar"(v, es) {
      await v.ve(casa);
      await v.clic(CAJA);
      await v.teclea("comprar boletos");
      await v.tecla("mod+Enter");
      await pausa(400);
      es([await v.caja(), (await v.textos(".toast"))[0]], ["", "Guardada en el backlog de General."]);
      await v.ve({ kind: "memory" });
      await v.clic("button", "Editar lo que siempre va");
      await v.clic(".mm-core-edit textarea");
      await v.teclea("algo ");
      await v.tecla("mod+Enter");
      await pausa(400);
      es(await v.hay(".mm-core-edit"), false);
    },
  },
  "Avisos de Inicio": {
    async "Moverte entre avisos"(v, es) {
      const cual = () => v.js(() => todos(".att-box").indexOf(document.activeElement.closest(".att-box")));
      await v.ve(casa);
      await v.clic(CAJA);
      await v.tecla("Abajo", 2);
      const segundo = await cual();
      await v.tecla("Arriba");
      es([segundo, await cual()], [1, 0]);
    },
    async "Abrir"(v, es) {
      await v.tecla("Enter");
      await pausa(400);
      es((await v.ruta()).kind, "task");
    },
    async "Quitar de Inicio"(v, es) {
      await v.ve(casa);
      await v.clic(CAJA);
      await v.tecla("Abajo", 3);
      const cual = await v.js(() => document.activeElement.closest(".att-box").dataset.card);
      await v.tecla("Supr");
      await pausa(1200); // antes de irse dice qué le pasó
      es(await v.hay(`.att-box[data-card="${cual}"]`), false);
    },
  },
  "Tareas de un proyecto": {
    async "Moverte entre tareas"(v, es) {
      const cual = () => v.js(() => todos(".pj-open").indexOf(document.activeElement));
      await v.ve(tienda);
      await v.js(() => halla(".pj-open").focus());
      await v.tecla("Abajo", 2);
      const tercera = await cual();
      await v.tecla("Arriba");
      es([tercera, await cual()], [2, 1]);
    },
    async "Abrir"(v, es) {
      const cual = await v.js(() => document.activeElement.textContent.trim());
      await v.tecla("Enter");
      await pausa(500);
      es(await v.textos(".pane h1"), [cual]);
    },
    async "Cerrarla"(v, es) {
      await v.ve(tienda);
      await v.js(() => halla(".pj-open", "Reporte de ventas").focus());
      await v.tecla("e");
      await pausa(500);
      es(await v.js(() => rust.task("t3").status), "done");
    },
    async "Elegir varias"(v, es) {
      await v.js(() => halla(".pj-open").focus());
      await v.tecla("x");
      await v.tecla("Abajo");
      await v.tecla("x");
      es(await v.js(() => todos(".pj-row.is-selected").length), 2);
    },
  },
  "Rutinas": {
    async "Mover la hora 15 min (con Mayús, 5)"(v, es) {
      const hora = () => v.js(() => halla(".wk-run[tabindex='0']").getAttribute("aria-valuetext"));
      await v.ve({ kind: "routines", id: "ro1" });
      await v.js(() => halla(".wk-run[tabindex='0']").focus());
      await v.tecla("Der");
      const luego = await hora();
      await v.tecla("may+Izq");
      es([luego, await hora()], ["8:15", "8:10"]);
    },
    async "Quitar la hora"(v, es) {
      const horas = () => v.js(() => todos(".wk-run[tabindex='0']").length);
      await v.clic(".wk-row.is-on .wk-track");
      const antes = await horas();
      await v.js(() => halla(".wk-run[tabindex='0']").focus());
      await v.tecla("Supr");
      es([antes, await horas()], [2, 1]);
    },
  },
};
const HOJA = Object.fromEntries(Object.entries(ATAJOS).map(([grupo, suyos]) => [
  `la hoja de atajos: «${grupo}» hace lo que dice`,
  async (v, es) => {
    await v.abre(casa, { ancho: 1600, alto: 900 });
    await v.tecla("mod+/");
    const hoja = await v.js(() => todos(".keys-sheet section").map((s) => [s.querySelector("h3").textContent, [...s.querySelectorAll("dt")].map((d) => d.textContent)]));
    await v.tecla("Esc");
    await pausa(300);
    es("los grupos", hoja.map(([g]) => g), Object.keys(ATAJOS));
    for (const cual of hoja.find(([g]) => g === grupo)?.[1] ?? []) {
      const dice = (vale, espera) => es(cual, vale, espera);
      if (!suyos[cual]) dice("no tiene su prueba en ATAJOS", "");
      else await suyos[cual](v, dice).catch((e) => { if (e instanceof Atorado) throw e; dice(e.message, ""); });
    }
  },
]));
/** Los más largos primero: al final alargaban la espera. */
const TODOS = { ...HOJA, ...GUIONES };

export async function teclas({ raiz, limite, solo }) {
  const url = await sirve(raiz), casos = Object.keys(TODOS).filter((n) => n.includes(solo)), motores = MAC ? ["webkit", "chrome"] : ["chrome"];
  const R = (await Promise.all(motores.map(async (motor) => (await reparte(url, motor, 6, casos, async (v, n) => {
    const mal = [], es = (que, vale, espera) => { if (JSON.stringify(vale) !== JSON.stringify(espera)) mal.push(`${que}: ${JSON.stringify(vale)} y debía ser ${JSON.stringify(espera)}`); };
    // Lo que ya no se pudo picar también es una respuesta.
    try { await TODOS[n](manos(v), es); } catch (e) { if (e instanceof Atorado) throw e; mal.push(e.message); }
    return { mal };
  })).map((r, i) => ({ n: casos[i], motor, mal: r.mal ?? [r.falla] }))))).flat();
  const fallan = R.filter((r) => r.mal.length);
  return {
    cifras: [
      ["guiones que fallan", new Set(fallan.map((r) => r.n)).size, limite.fallan],
      [`guiones corridos, cada uno en ${motores.join(" y en ")}`, casos.length],
    ],
    detalle: fallan.flatMap((r) => [`FALLA: ${r.n} (${r.motor})`, ...r.mal.map((m) => `    ${m}`)]),
  };
}
