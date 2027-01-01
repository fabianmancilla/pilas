/*
 * Datos de ejemplo, inventados y de largo normal. Van después del Rust simulado (scripts/ui/responsivo/mock.js, que trae textos
 * larguísimos a propósito) y cambian lo que se ve; lo que aquí no está lo sigue contestando él. En la dirección: `?muchas`, listas
 * largas; `?simulador`, sin esto (su conversación larga sirve para medir el renglón de lectura).
 */
(() => {
  const q = new URLSearchParams(location.search), muchas = q.has("muchas");
  if (q.has("simulador")) return;
  const now = Date.now();
  const MIN = 60_000, H = 60 * MIN, DAY = 24 * H;
  const HOME = "/Users/usuario";
  const OPUS = "anthropic/claude-opus-5-6", SONNET = "anthropic/claude-sonnet-5-6", HAIKU = "anthropic/claude-haiku-5-5", GLM = "zai/glm-5.4", LOCAL = "local/qwen4-35b-a3b";
  const iso = (d) => { const x = new Date(now + d * DAY); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`; };

  const project = (id, name, folder, goal, i, more = {}) => ({ id, name, goal, folder, defaultModel: null, permissionMode: null, position: i, createdAt: now - 90 * DAY, archivedAt: null, maxParallel: null, ...more });
  const PROJECTS = [
    project("general", "General", `${HOME}/Pilas/General`, "", 0),
    project("tienda", "Tienda en línea", `${HOME}/Dev/tienda-en-linea`, "Abrir la tienda antes del 15 de enero, con pagos, envíos y correos listos.", 1, { defaultModel: OPUS, maxParallel: 3 }),
    project("oaxaca", "Viaje a Oaxaca", `${HOME}/Documents/Viaje a Oaxaca`, "Cinco días en febrero para cuatro personas, sin pasarnos de 40 mil.", 2),
    project("finanzas", "Finanzas de la casa", `${HOME}/Documents/Finanzas`, "", 3, { defaultModel: GLM }),
    project("recetario", "Recetario", `${HOME}/Documents/Recetario`, "", 4),
  ];
  const TIENDA = PROJECTS[1].folder;

  const task = (id, projectId, title, status, ago, more = {}) => ({ id, projectId, title, notes: "", doneWhen: "", status, position: 0, dueDate: null, today: false, source: "manual", milestoneId: null, createdAt: now - 6 * DAY, updatedAt: now - ago, doneAt: status === "done" ? now - ago : null, kind: "work", ...more });
  const TASKS = [
    task("t1", "tienda", "Que el pago con tarjeta no se quede cargando en Safari", "doing", 3 * MIN, { milestoneId: "m1", today: true, doneWhen: "Un pago de prueba termina en menos de 5 segundos en Safari y en Chrome" }),
    task("t2", "tienda", "Correos de confirmación con el diseño nuevo", "review", 9 * MIN, { milestoneId: "m1" }),
    task("t3", "tienda", "Reporte de ventas de diciembre", "review", 34 * MIN, { doneWhen: "Los totales cuadran con el banco" }),
    task("t4", "tienda", "Actualizar las dependencias del carrito", "doing", 52 * MIN),
    task("t5", "tienda", "Fotos de producto a 1200 px sin perder color", "next", 6 * MIN, { milestoneId: "m2" }),
    task("t10", "tienda", "Publicar la versión de prueba", "doing", 4 * MIN, { milestoneId: "m1", dueDate: iso(1) }),
    task("t6", "tienda", "Migrar los cupones del sistema anterior", "next", 5 * H, { milestoneId: "m2", dueDate: iso(3), doneWhen: "Los 214 cupones vigentes funcionan en la tienda nueva" }),
    task("t7", "tienda", "Página de preguntas frecuentes", "next", 1 * DAY, { doneWhen: "Contesta las 12 dudas que más llegan por correo" }),
    task("t8", "tienda", "Medir cuánto tarda en abrir el catálogo", "backlog", 2 * DAY, { milestoneId: "m3" }),
    task("t9", "tienda", "Guardar el carrito entre visitas", "backlog", 3 * DAY),
    task("t20", "tienda", "Avisar cuando un producto vuelve a haber", "backlog", 4 * DAY),
    task("t11", "tienda", "Textos del aviso de privacidad", "done", 1 * DAY),
    task("t12", "tienda", "Envío gratis desde $899", "done", 2 * DAY, { milestoneId: "m1" }),
    task("t13", "tienda", "Botón de WhatsApp en la página de contacto", "done", 3 * DAY),
    task("t14", "tienda", "Dominio y certificado", "done", 5 * DAY, { milestoneId: "m1" }),
    task("t30", "tienda", "Elegir el nombre de la tienda", "archived", 19 * DAY),
    task("t31", "tienda", "Logotipo: primeras ideas", "archived", 24 * DAY),
    task("o1", "oaxaca", "Comparar hoteles en el centro para cuatro", "doing", 2 * MIN),
    task("o2", "oaxaca", "Itinerario de cinco días con tiempos de traslado", "review", 1.4 * H),
    task("o3", "oaxaca", "Qué comer y dónde, sin reservar", "next", 1 * DAY),
    task("f1", "finanzas", "Ordenar los gastos de noviembre por categoría", "review", 1 * DAY),
    task("f2", "finanzas", "Comparar seguros del coche", "backlog", 2 * DAY, { dueDate: iso(12) }),
    task("g1", "general", "Resumen del contrato de renta", "review", 3 * H),
    task("g2", "general", "Ideas de regalo para un cumpleaños de 40", "review", 2 * DAY),
    task("r1", "recetario", "Pasar las recetas de la libreta a un PDF", "done", 4 * DAY),
  ];
  const byId = (id) => TASKS.find((t) => t.id === id) ?? null;

  const STEPS = ["Reproducir la falla en Safari", "Encontrar qué se queda esperando", "Corregir y agregar una prueba", "Correr toda la suite", "Probar un pago de verdad"];
  const run = (id, taskId, state, ago, more = {}) => {
    const p = PROJECTS.find((x) => x.id === byId(taskId).projectId);
    return { id, taskId, attempt: 1, state, model: OPUS, permissionMode: "seguro", sessionFile: `${HOME}/.pilas/agent/sessions/${id}.jsonl`, cwd: p.folder, worktree: null, baseBranch: "main", activity: null, planJson: null, tokensIn: 412_300, tokensOut: 21_480, cost: 1.84, summary: null, error: null, origin: "manual", routineId: null, unattended: false, createdAt: now - ago, startedAt: now - ago + 2000, endedAt: ["review", "failed", "closed", "stopped"].includes(state) ? now - (more.fin ?? ago / 2) : null, via: null, fromScratch: false, costBase: 0, extraCost: 0, tokensInBase: 0, tokensOutBase: 0, denied: [], ...more };
  };
  const RUNS = {
    t1: [run("r1", "t1", "working", 14 * MIN, { model: "claude-code/opus", activity: "corriendo npm test", planJson: JSON.stringify({ steps: STEPS, done: 3 }) })],
    t2: [run("r2", "t2", "review", 22 * MIN, { fin: 9 * MIN, model: SONNET })],
    t3: [run("r3", "t3", "review", 58 * MIN, { fin: 34 * MIN, summary: "Diciembre cerró en $184,220 con 312 pedidos, 18 % más que noviembre. Los totales cuadran con el banco; hay dos devoluciones por confirmar." })],
    t4: [run("r4", "t4", "failed", 70 * MIN, { fin: 52 * MIN, model: GLM, error: "La prueba «carrito con cupón» falla con la versión nueva de la librería de precios: redondea hacia abajo." })],
    t5: [run("r5", "t5", "waiting", 6 * MIN, { activity: "esperando turno de Opus 5.6 (lugar 1 en la fila)" })],
    t10: [run("r10", "t10", "needs_you", 12 * MIN)],
    o1: [run("ro", "o1", "working", 8 * MIN, { model: SONNET, activity: "leyendo reseñas de tres hoteles" })],
    o2: [run("ro2", "o2", "review", 2 * H, { fin: 1.4 * H, model: SONNET, summary: "Itinerario de cinco días con traslados: Monte Albán el martes temprano, Hierve el Agua el jueves." })],
    f1: [run("rf", "f1", "review", 26 * H, { fin: 25 * H, model: GLM, summary: "Noviembre: $31,480. Lo que más creció fue comida fuera de casa." })],
    g1: [run("rg", "g1", "review", 4 * H, { fin: 3 * H, model: LOCAL, summary: "Contrato por 12 meses, depósito de dos meses y aumento anual ligado a la inflación." })],
    g2: [run("rg2", "g2", "review", 50 * H, { fin: 49 * H, model: HAIKU })],
  };
  const LARGAS = muchas ? Array.from({ length: 9 }, (_, i) => `mx${i}`) : [];
  if (muchas) {
    LARGAS.forEach((id, i) => (TASKS.push(task(id, "tienda", `Revisar la ficha del producto ${i + 1}`, "review", (10 + i) * H)), (RUNS[id] = [run(`r${id}`, id, "review", (11 + i) * H, { fin: (10 + i) * H, summary: "Quedó lista." })])));
    for (let i = 0; i < 8; i++) TASKS.push(task(`md${i}`, "tienda", `Subir las fotos de la colección ${i + 1}`, "done", (6 + i) * DAY));
  }
  // Lo que ya viste: solo el reporte y el itinerario están sin ver.
  try { localStorage.setItem("pilas.vista.desde", "1"); for (const id of ["g1", "g2", "f1", ...LARGAS]) localStorage.setItem(`pilas.vista.${id}`, String(now)); } catch { /* sin almacenamiento */ }
  const allRuns = () => Object.values(RUNS).flat();
  const openRuns = () => allRuns().filter((r) => r.state !== "closed").map((r) => ({ run: r, task: byId(r.taskId) }));

  const inbox = (id, kind, taskId, title, body, ago, payload = null) => ({ id, kind, projectId: byId(taskId)?.projectId ?? "general", taskId, runId: RUNS[taskId]?.[0]?.id ?? null, title, body, payload: payload && JSON.stringify(payload), createdAt: now - ago, resolvedAt: null, resolution: null });
  const CORREOS = "Los tres correos ya usan el diseño nuevo y se ven bien en Gmail, Outlook y Mail.\n\nMe falta un dato para dejarlos listos. Con nombre de persona suelen abrirlo más; con el de la tienda se reconoce mejor. ¿El correo sale a nombre de la tienda o de una persona del equipo?";
  const INBOX = [
    inbox("i1", "permission", "t10", "Pilas quiere publicar cambios en un remoto (git push):", "git push origin HEAD:version-de-prueba", 4 * MIN, { dialogId: "d1", method: "select", request: { title: "🔐 Pilas quiere publicar cambios en un remoto (git push):\ngit push origin HEAD:version-de-prueba", options: ["Permitir una vez", "Permitir en esta sesión", "Rechazar"] } }),
    inbox("i2", "question", "t2", byId("t2").title, CORREOS, 9 * MIN), // tal cual lo guarda Rust: lo que dijo, si acaba en «?» (pool.rs:2228-2236)
    inbox("i4", "failure", "t4", byId("t4").title, RUNS.t4[0].error, 52 * MIN),
    inbox("i7", "question", "g2", byId("g2").title, "¿Cuál regalo preparo?", 49 * H),
    inbox("i3", "review", "t3", byId("t3").title, RUNS.t3[0].summary, 34 * MIN),
    inbox("i6", "review", "o2", byId("o2").title, RUNS.o2[0].summary, 84 * MIN),
    { ...inbox("i5", "routine", "t3", "Resumen de la mañana", "3 pedidos nuevos, 1 devolución y 2 correos por contestar.", 5 * H, { outcome: "ok", file: `${TIENDA}/Rutinas/2026-12-30-resumen.md` }), taskId: null, runId: null, projectId: "tienda" },
  ];

  // ───────────── La conversación (t1) ─────────────
  let seq = 0;
  const T = (m) => now - 14 * MIN + m * MIN;
  const user = (text, m) => ({ role: "user", content: [{ type: "text", text }], timestamp: T(m) });
  // Lo primero que le llega al motor es lo que escribiste con algo antes: el objetivo del proyecto (work.rs › quick_start) o los
  // datos de la tarea (compose_first_message). Así queda guardado y así vuelve.
  const PLANEADAS = new Set(["t1", "t2", "t3", "t10", "f1"]);
  const primero = (taskId, dicho) => {
    const t = byId(taskId), p = PROJECTS.find((x) => x.id === t.projectId);
    const linea = p.id === "general" ? null : p.goal ? `Proyecto: ${p.name} — ${p.goal}` : `Proyecto: ${p.name}`;
    if (!PLANEADAS.has(taskId)) return linea && p.goal ? `${linea}\n\n${dicho}` : dicho;
    const datos = [linea, `Tarea: ${t.title}`, t.doneWhen && `Hecho cuando: ${t.doneWhen}`, t.notes && `Notas:\n${t.notes}`].filter(Boolean).join("\n");
    return `${datos}\n\n${dicho || (t.doneWhen ? "Trabaja en esta tarea hasta que se cumpla «Hecho cuando»." : "Trabaja en esta tarea.")}`;
  };
  const said = (text, m, more = {}) => ({ role: "assistant", content: [...(more.thinking ? [{ type: "thinking", thinking: more.thinking }] : []), ...(text ? [{ type: "text", text }] : []), ...(more.tools ?? [])], model: "claude-opus-5-6", stopReason: more.tools ? "toolUse" : "stop", timestamp: T(m), usage: { input: 2, output: 300, cacheRead: 86_000, cacheWrite: 0, contextWindow: 1_000_000 } });
  const step = (msgs, m, name, args, out, more = {}) => {
    const c = { type: "toolCall", id: `d${++seq}`, name, arguments: args };
    msgs.push(said(more.say ?? "", m, { tools: [c], thinking: more.thinking }));
    msgs.push({ role: "toolResult", toolCallId: c.id, content: [{ type: "text", text: out }], isError: !!more.error, timestamp: T(m) + (more.ms ?? 1800), durationMs: more.ms ?? 1800 });
  };
  const msgs = [];
  msgs.push(user(primero("t1", "En Safari el pago con tarjeta se queda cargando y nunca termina; en Chrome sí pasa. Encuentra por qué, corrígelo y deja una prueba para que no regrese."), 0));
  msgs.push(said("Va. Primero lo reproduzco en Safari para ver en qué punto se queda esperando.", 0.3, { thinking: "Puede ser una promesa que nunca se resuelve o una cookie bloqueada." }));
  step(msgs, 0.6, "read", { path: `${TIENDA}/src/pago/confirmar.ts` }, "export async function confirmar(pedido) {\n  const ventana = await abrirBanco(pedido);\n  return esperarMensaje(ventana);\n}", { ms: 400 });
  step(msgs, 0.9, "bash", { command: "npm run prueba:safari -- pago" }, "✗ pago con tarjeta (30.0 s)\n  Tiempo agotado: se esperaba «confirmado» y no llegó ningún mensaje", { ms: 34_000, error: true });
  step(msgs, 1.8, "read", { path: `${TIENDA}/src/pago/ventana.ts` }, "window.addEventListener('message', …)", { ms: 300 });
  step(msgs, 2.1, "bash", { command: "rg \"postMessage|addEventListener\\('message'\" src" }, "src/pago/ventana.ts:18\nsrc/pago/ventana.ts:42", { ms: 200 });
  msgs.push(said("Ya sé qué pasa. **Safari bloquea la cookie del banco** cuando la ventana se abre dentro de la página, así que el banco nunca avisa que terminó y la tienda se queda esperando.\n\n| Navegador | Qué hace | Resultado |\n|---|---|---|\n| Chrome | Deja pasar la cookie | Confirma en 2.1 s |\n| Safari | La bloquea | Espera sin fin |\n\nLo cambio para preguntarle al banco desde el servidor, que funciona igual en los dos:\n\n```ts\nexport async function confirmar(pedido: Pedido) {\n  const pago = await banco.consultar(pedido.referencia);\n  if (pago.estado === \"aprobado\") return marcarPagado(pedido);\n  return reintentar(pedido, { cada: 1500, hasta: 20_000 });\n}\n```", 3));
  step(msgs, 3.6, "edit", { path: `${TIENDA}/src/pago/confirmar.ts`, oldText: "return esperarMensaje(ventana);", newText: "const pago = await banco.consultar(pedido.referencia);\n  if (pago.estado === \"aprobado\") return marcarPagado(pedido);" }, "Edité src/pago/confirmar.ts", { ms: 300 });
  step(msgs, 4.1, "write", { path: `${TIENDA}/pruebas/pago-safari.test.ts`, content: "test('el pago termina en Safari', …)" }, "Escribí pruebas/pago-safari.test.ts", { ms: 200 });
  step(msgs, 4.6, "Agent", { description: "Revisar si otro flujo espera a esa misma ventana", subagent_type: "Explore", prompt: "…" }, "Solo el reembolso usa la misma ventana; no depende de la cookie.", { ms: 48_000 });
  step(msgs, 5.8, "bash", { command: "npm run prueba:safari -- pago" }, "✓ pago con tarjeta (2.4 s)\n✓ pago rechazado (1.9 s)", { ms: 9_000 });
  msgs.push(said("Con el cambio, el pago termina en **2.4 segundos** en Safari. También revisé el reembolso, que usa la misma ventana: no le afecta.\n\nDejé el antes y el después en `docs/pago-safari.md`. Me falta correr toda la suite y hacer un pago de verdad.", 6.4));
  msgs.push(user("Perfecto. Corre todo y, si pasa, haz el pago de prueba con la tarjeta de siempre.", 9));
  msgs.push(said("Corro la suite completa y, si sale limpia, hago el pago.", 9.2));
  step(msgs, 9.6, "memory_save", { text: "Safari bloquea la cookie del banco dentro de la página: el pago se confirma desde el servidor.", kind: "lesson", scope: "project" }, "Guardada [n0] (lesson, project).", { ms: 300 });
  // Comparar hoteles: busca en la web y lee páginas.
  const hotel = [user(primero("o1", "Compara hoteles en el centro para cuatro personas, cuatro noches en febrero, con desayuno si se puede."), 6)];
  step(hotel, 6.2, "WebSearch", { query: "hoteles centro de Oaxaca febrero desayuno incluido cuatro personas" }, "11 resultados", { ms: 1400 });
  step(hotel, 6.4, "WebFetch", { url: "https://www.hotelcasantigua.example/habitaciones/familiar", prompt: "precio y desayuno" }, "Familiar para 4: $2,850 por noche con desayuno", { ms: 2300 });
  step(hotel, 6.6, "WebFetch", { url: "https://posada-del-centro.example/tarifas", prompt: "precio y desayuno" }, "Doble: $1,480 por noche, desayuno aparte", { ms: 1900 });
  step(hotel, 6.8, "WebFetch", { url: "https://www.mapas.example/oaxaca/santo-domingo", prompt: "distancia caminando" }, "A 6 minutos caminando", { ms: 1200 });
  hotel.push(said("Encontré 11 con lugar en esas fechas. Descarté 8 por ruido o por precio y estoy leyendo reseñas de los tres que quedan.", 7.4));
  // El contrato: empezó con el modelo de esta computadora y siguió con otro.
  const renta = [user("Resume este contrato de renta y dime qué debo cuidar.", 0), { ...said("Es por 12 meses, con depósito de dos meses y aumento anual ligado a la inflación.", 1), model: "qwen4-35b-a3b" }, user("¿Y si me voy antes?", 2), said("Cuida la cláusula 9: si te vas antes, pierdes el depósito completo. Conviene pedir que baje a un mes si avisas con 60 días.", 3)];
  // Los correos: cambia tres plantillas, las prueba y acaba preguntando.
  const correos = [user(primero("t2", "Aplica el diseño nuevo a los correos de confirmación de pedido, envío y devolución."), -8)];
  step(correos, -7.6, "read", { path: `${TIENDA}/correos/plantilla.html` }, "<table role=\"presentation\" width=\"100%\">", { ms: 300 });
  ["confirmacion", "envio", "devolucion"].forEach((f, i) => step(correos, -6 + i * 2, "edit", { path: `${TIENDA}/correos/${f}.html`, oldText: "<style>body { font: 14px Arial; color: #333 }</style>\n<body bgcolor=\"#eeeeee\">", newText: "<style>body { font: 16px/1.5 system-ui; color: #1c1b22 }</style>\n<meta name=\"color-scheme\" content=\"light dark\">\n<body class=\"correo\">" }, `Edité correos/${f}.html`, { ms: 300 }));
  step(correos, 1, "bash", { command: "npm run prueba:correos" }, "✓ Gmail\n✓ Outlook\n✓ Mail", { ms: 21_000 });
  correos.push(said(CORREOS, 5));
  const LONG = { ro: hotel, rg: renta, r2: correos };
  const SESSION = { path: RUNS.t1?.[0].sessionFile ?? "x", id: "s1", cwd: TIENDA, name: null, parentSession: null, model: "claude-opus-5-6", messages: msgs, subagents: [] };
  const START = {
    r3: ["Haz el reporte de ventas de diciembre y revisa que cuadre con el banco.", "Diciembre cerró en **$184,220** con **312 pedidos**, 18 % más que noviembre.\n\n| Semana | Pedidos | Ventas |\n|---|---:|---:|\n| 1 al 7 | 58 | $33,910 |\n| 8 al 14 | 71 | $41,205 |\n| 15 al 21 | 104 | $63,480 |\n| 22 al 30 | 79 | $45,625 |\n\nLos totales cuadran con el banco. Hay dos devoluciones por confirmar: los pedidos 1187 y 1203."],
    r4: ["Actualiza las dependencias del carrito:\n- deja las pruebas en verde\n- si una truena, dime cuál y por qué\n- no toques el diseño", "Actualicé 14 de 15. La de precios no: con la versión nueva, la prueba «carrito con cupón» falla porque redondea hacia abajo."],
    r10: ["Publica la versión de prueba y pásame la liga.", "La compilación salió limpia. Para publicarla necesito tu permiso."],
    r5: ["Baja las fotos a 1200 px de ancho sin que pierdan color.", null],
    ro2: ["Arma un itinerario de cinco días con tiempos de traslado.", "Listo. Dejé el itinerario en `Itinerario.md`, con los traslados medidos desde el centro."],
    rg: ["Resume este contrato de renta y dime qué debo cuidar.", "Es por 12 meses, con depósito de dos meses y aumento anual ligado a la inflación. Cuida la cláusula 9: si te vas antes, pierdes el depósito completo."],
  };
  // Terminó con opciones: la tarea te espera con esa pregunta (runs.rs › trailing_question).
  START.rg2 = ["Dame ideas de regalo para un cumpleaños de 40. Le gusta cocinar, ya tiene de todo y quiero gastar hasta $1,500.", "Junté doce y me quedé con las tres que no se compran por salir del paso. Las tres llegan antes del sábado 9.\n\n:::opciones ¿Cuál regalo preparo?\n- Clase de pan para dos | $1,380. Lo disfruta ese mismo mes y no ocupa lugar (recomendada)\n- Cuchillo con su nombre grabado | $1,450. Tarda seis días en llegar\n- Caja de moles y chiles de Oaxaca | $890. Se arma esta semana y sobra para las flores\n:::"];
  if (RUNS.g2) RUNS.g2[0].summary = START.rg2[1];
  /** Los mensajes de cada conversación: se leen al abrirla y crecen con lo que pasa aquí. */
  const mensajes = (r) => (LONG[r.id] ??= (([a, b]) => [{ ...user(primero(r.taskId, a), 0), timestamp: r.createdAt }, ...(b ? [{ ...said(b, 1), timestamp: r.endedAt ?? now - 5 * MIN }] : [])])(START[r.id] ?? ["", "Listo."]));
  const short = (r) => ({ path: r.sessionFile, id: r.id, cwd: r.cwd, name: null, parentSession: null, model: r.model.split("/")[1], messages: [...mensajes(r)], subagents: [] });

  const CHANGES = [
    { path: `${TIENDA}/src/pago/confirmar.ts`, edits: 2, added: 14, removed: 6, created: false },
    { path: `${TIENDA}/src/pago/banco.ts`, edits: 1, added: 9, removed: 1, created: false },
    { path: `${TIENDA}/pruebas/pago-safari.test.ts`, edits: 1, added: 38, removed: 0, created: true },
    { path: `${TIENDA}/docs/pago-safari.md`, edits: 1, added: 22, removed: 0, created: true },
  ].map((c, i) => ({ key: `k${i}`, lastAt: now - (i + 2) * MIN, also: [], state: "applied", why: null, ...c }));
  // Muchos archivos, en el orden en que los manda Rust: el último que se tocó, primero (changes.rs, `ORDER BY MAX(at) DESC`).
  const CARRITO = [["package-lock.json", 1204, 988, false], ["publico/dist/carrito.min.js", 1, 1, false], ["pruebas/carrito-con-cupon.test.ts", 12, 4, false], ["src/carrito/moneda.ts", 3, 2, false], ["package.json", 4, 4, false], ["src/carrito/precio.ts", 3, 2, false], ["pruebas/precio.test.ts", 58, 0, true], ["src/carrito/Carrito.tsx", 3, 2, false], ["src/correo/total.ts", 3, 2, false]].map(([rel, added, removed, created], i) => ({ key: `c${i}`, path: `${TIENDA}/${rel}`, edits: 1, added, removed, created, lastAt: now - (52 + i) * MIN, also: [], state: "applied", why: null }));

  const PLANTILLAS = ["confirmacion", "envio", "devolucion"].map((f, i) => ({ key: `m${i}`, path: `${TIENDA}/correos/${f}.html`, edits: 1, added: 3, removed: 2, created: false, lastAt: now - (14 + i * 2) * MIN, also: [], state: "applied", why: null }));

  const bg = (id, description, more = {}) => ({ id, kind: "agent", type: "Explore", description, model: "claude-haiku-5-5", status: "running", startedAt: now - 3 * MIN, lastAt: now - 4000, now: { tool: "read", args: { path: "Reseñas" }, running: true, at: now }, tail: null, sessionFile: null, ...more });
  const BACKGROUND = {
    r1: [bg("c1", "Servidor de la tienda", { kind: "command", type: "Comando en segundo plano", model: null, startedAt: now - 13 * MIN, now: null, tail: "  ➜  Local: http://localhost:5173/" })],
    ro: [bg("a1", "Leer reseñas del hotel de la calle Reforma"), bg("a2", "Leer reseñas del hotel junto a Santo Domingo", { startedAt: now - 2.6 * MIN }), bg("a3", "Revisar distancias caminando", { startedAt: now - 2 * MIN })],
  };

  // ───────────── Rutinas ─────────────
  const routine = (id, projectId, title, prompt, schedule, scheduleText, next, more = {}) => ({ id, projectId, title, prompt, schedule, scheduleText, enabled: true, permission: "mirar", output: "inbox", missed: "once", model: null, allowed: [], lastRunAt: now - DAY, nextRunAt: next[0], createdAt: now - 40 * DAY, updatedAt: now - 3 * DAY, deletedAt: null, kind: "prompt", last: { ...run(`l-${id}`, "t3", "closed", DAY, { fin: DAY - 2 * MIN }), routineId: id, origin: "routine", unattended: true }, running: false, next, ...more });
  const at = (d, h, m = 0) => { const x = new Date(now + d * DAY); x.setHours(h, m, 0, 0); return +x; };
  const ROUTINES = [
    routine("ro1", "tienda", "Resumen de la mañana", "Revisa los pedidos de ayer, las devoluciones y los correos sin contestar. Dímelo en cinco renglones, con lo urgente primero.", "0 8 * * 1-5", "de lunes a viernes a las 8:00", [at(1, 8), at(2, 8), at(5, 8)]),
    routine("ro2", "finanzas", "Gastos de la semana", "Lee los movimientos de la semana, clasifícalos y avísame si algo se salió de lo normal.", "0 18 * * 0", "cada domingo a las 18:00", [at(4, 18), at(11, 18), at(18, 18)], { output: "file" }),
    routine("ro3", "general", "Lo que viene", "Junta los vencimientos y las citas de la próxima semana.", "0 17 * * 5", "cada viernes a las 17:00", [at(2, 17), at(9, 17), at(16, 17)]),
    routine("ro4", "tienda", "Respaldo de la base", "Haz el respaldo de la base y comprueba que se pueda abrir.", "0 2 * * *", "cada día a las 2:00", [at(1, 2), at(2, 2), at(3, 2)], { enabled: false }),
  ];

  // ───────────── Modelos y agentes ─────────────
  const MODELS = [["anthropic", "claude-opus-5-6", "1M"], ["anthropic", "claude-sonnet-5-6", "1M"], ["anthropic", "claude-haiku-5-5", "200K"], ["claude-code", "opus", "1M"], ["claude-code", "sonnet", "1M"], ["codex-cli", "gpt-5.3-codex", "400K"], ["zai", "glm-5.4", "200K"], ["local", "qwen4-35b-a3b", "128K"]].map(([provider, id, context]) => ({ provider, id, context, reasoning: true, images: provider !== "zai" }));
  const AGENTS = [
    { name: "revisor", label: "Revisor", description: "Lee un cambio antes de que lo des por bueno y dice qué se puede romper.", instructions: "Lee el cambio completo…", model: OPUS, thinking: "alto", caps: "mirar", tools: [], maxTurns: 30, projectId: null, builtin: null, promptMode: null, path: `${HOME}/.pilas/agent/agents/revisor.md`, lastTest: { ok: 4, of: 4, at: now - DAY } },
    { name: "Explore", label: "Explorar", description: "Busca en el código y en los documentos sin cambiar nada.", instructions: "", model: null, thinking: null, caps: "mirar", tools: [], maxTurns: 20, projectId: null, builtin: "Explore", promptMode: null, path: null, lastTest: null },
    { name: "redactor", label: "Redactor", description: "Escribe correos, avisos y textos de la tienda con el tono de siempre.", instructions: "", model: SONNET, thinking: "medio", caps: "editar", tools: ["read", "write", "edit"], maxTurns: 25, projectId: "tienda", builtin: null, promptMode: null, path: `${HOME}/.pilas/agent/agents/redactor.md`, lastTest: { ok: 3, of: 4, at: now - 3 * DAY } },
    { name: "viajes", label: "Viajes", description: "Compara opciones con fechas, precios y distancias reales.", instructions: "", model: SONNET, thinking: "medio", caps: "mirar", tools: ["read", "web_search", "web_fetch"], maxTurns: 40, projectId: "oaxaca", builtin: null, promptMode: null, path: `${HOME}/.pilas/agent/agents/viajes.md`, lastTest: null },
  ];

  // ───────────── Memoria ─────────────
  const NOTE_TEXTS = [
    ["lesson", "tienda", "Safari bloquea la cookie del banco dentro de la página: el pago se confirma desde el servidor."],
    ["fact", "tienda", "La tienda se publica con `npm run publicar`; la de prueba, con `vercel deploy --prebuilt`."],
    ["fact", null, "Prefiere respuestas cortas, con lo urgente primero."],
    ["lesson", "tienda", "La librería de precios 3.0 redondea hacia abajo: los cupones salen un centavo mal."],
    ["fact", "finanzas", "El banco manda los movimientos con un día de atraso; el corte real es el día 28."],
    ["fact", "oaxaca", "Viajan cuatro personas; una no come mariscos."],
    ["lesson", null, "Antes de borrar archivos, listar cuáles y esperar el sí."],
    ["fact", "tienda", "Las fotos originales están en la carpeta Fotos/2026, en 4000 px."],
    ["fact", "finanzas", "La categoría «Casa» incluye renta, luz, agua y gas."],
    ["lesson", "tienda", "Los correos se prueban en Gmail, Outlook y Mail; Outlook ignora los márgenes."],
    ["fact", "recetario", "Las medidas van en gramos y en tazas."],
    ["fact", null, "Zona horaria: Ciudad de México."],
  ];
  const folderOf = (id) => PROJECTS.find((p) => p.id === id)?.folder ?? null;
  const NOTES = NOTE_TEXTS.map(([kind, p, text], i) => ({ id: `n${i}`, kind, scope: p ? "project" : "global", project: folderOf(p), text, source: null, createdAt: now - i * 2 * DAY, updatedAt: now - i * 14 * H, uses: 14 - i, lastUsed: now - i * 3 * H, helpful: 0, state: i < 2 ? "new" : "active", origin: i % 3 ? "retro" : "user", useful: 9 - (i % 5), notUseful: i % 4 === 3 ? 1 : 0, pinned: i === 2, tags: [], expiresAt: null, archivedAt: null, vector: true, inNotebook: i === 2 || i === 6, notebookOff: false, reinforcedAt: now - i * DAY, stale: false, evidenceShown: [], missing: [], doubtWhy: null, pendingWhy: null }));
  const MEMORY = {
    notes: NOTES, episodes: 9, core: { path: `${HOME}/.pilas/agent/memory/core.md`, text: "- Escribe en español de México; directo.\n- En los proyectos se usa npm.", tokens: 24, cap: 150 },
    retros: (["t11", "t12", "f1"]).map((id, i) => ({ sessionFile: `s${i}`, at: now - (i + 1) * DAY, model: "glm", task: { id, title: byId(id).title }, result: { userTurns: 6 + i, episode: { text: "Quedó publicado y se comprobó en el teléfono y en la computadora." }, lessons: [{ status: "saved", id: `n${i * 3}`, text: NOTES[i * 3].text }], feedback: [], skills: [] } })),
    skippedRetros: 0, retroFailures: [], imports: [], events: [], notebooks: {}, trusted: [], tend: null,
    places: PROJECTS.slice(1).map((p) => ({ key: p.folder, id: p.id, name: p.name, archived: false })),
    projects: PROJECTS.map((p) => ({ id: p.id, name: p.name, key: p.folder, archived: false })),
    suggestions: [
      { id: "g0", at: now, kind: "merge", notes: ["n0", "n3"], text: "Safari bloquea la cookie del banco: el pago se confirma desde el servidor, no desde la página.", detail: { score: 0.86, relation: "same", lost: [] }, status: "open" },
      { id: "g1", at: now, kind: "old", notes: ["n5"], text: null, detail: { why: "el viaje termina el 14 de febrero" }, status: "open" },
    ],
  };
  const SKILLS = {
    skills: ([
      ["publicar-la-tienda", "Úsalo cuando haya que publicar la tienda o una versión de prueba. Corre las pruebas, compila, publica y comprueba la liga.", "project", "tienda", 14, 13],
      ["reporte-mensual", "Úsalo cuando pidan el reporte de ventas de un mes. Junta los pedidos, los cuadra con el banco y arma la tabla.", "project", "tienda", 6, 6],
      ["comparar-opciones", "Úsalo cuando haya que elegir entre varias opciones con precio y fecha. Arma una tabla y recomienda una.", "global", null, 9, 8],
      ["limpiar-fotos", "Úsalo cuando haya que preparar fotos de producto. Recorta, ajusta el tamaño y conserva el color.", "global", null, 3, 2],
    ]).map(([name, description, scope, p, uses, helped], i) => ({ name, description, scope, place: "pilas", ...(p ? { project: { id: p, name: PROJECTS.find((x) => x.id === p).name } } : {}), file: `${HOME}/.pilas/agent/skills/${name}/SKILL.md`, author: i % 2 ? "usuario" : "pilas", updated: now - i * 4 * DAY, uses, lastUsed: now - (i + 1) * 20 * H, judged: uses, helped })),
    shipped: [{ name: "office", description: "Crea, edita y revisa documentos de Word, hojas de Excel y presentaciones.", file: "x" }],
    drafts: [{ id: "sk1", at: now - H, state: "open", action: "create", name: "probar-pagos-en-safari", scope: "project", place: { id: "tienda", name: "Tienda en línea" }, why: "Lo hiciste dos veces esta semana con los mismos pasos.", from: { kind: "chat", title: "Que el pago con tarjeta no se quede cargando en Safari" }, description: "Úsalo cuando haya que comprobar un pago en Safari.", body: "# Probar pagos en Safari\n\n1. Corre `npm run prueba:safari -- pago`.\n2. Haz un pago con la tarjeta de prueba.\n3. Revisa que el pedido quede como pagado." }],
    decided: [], waiting: 1, gone: [], tokens: { general: 210, projects: { tienda: 320 } }, care: null,
  };
  if (muchas) SKILLS.drafts.push({ ...SKILLS.drafts[0], id: "sk2", name: "revisar-los-cupones" });

  const MILESTONES = [
    { id: "m1", projectId: "tienda", title: "Abrir la tienda", horizon: "now", confidence: "alta", targetDate: iso(16), notes: "", position: 0, createdAt: now, updatedAt: now, doneAt: null, total: 9, done: 6 },
    { id: "m2", projectId: "tienda", title: "Catálogo completo", horizon: "next", confidence: "media", targetDate: iso(45), notes: "", position: 1, createdAt: now, updatedAt: now, doneAt: null, total: 6, done: 1 },
    { id: "m3", projectId: "tienda", title: "Clientes que regresan", horizon: "later", confidence: null, targetDate: null, notes: "", position: 2, createdAt: now, updatedAt: now, doneAt: null, total: 3, done: 0 },
  ];
  const live = () => {
    const n = allRuns().filter((r) => ["starting", "working", "waiting", "needs_you"].includes(r.state)).length;
    return { kind: "poolChanged", active: n, queued: 0, live: n, maxActive: 5, turns: [] };
  };

  const base = window.__TAURI_INTERNALS__.invoke, SETTINGS = {};
  const emit = window.__emit;
  let liveSent = false;
  const goLive = () => {
    if (liveSent) return;
    liveSent = true;
    const ev = (data) => emit({ kind: "runEvent", runId: "r1", data });
    ev({ type: "agent_start" });
    ev({ type: "extension_ui_request", method: "setWidget", widgetKey: "pilas:permissions", widgetLines: [JSON.stringify({ v: 1, mode: "seguro", allows: ["npm run", "git add"], asking: 0, local: { model: null, waiting: 0 } })] });
    ev({ type: "tool_execution_start", toolCallId: "v1", toolName: "bash", args: { command: "npm test" } });
    emit(live());
  };
  const COLA = {};
  const cola = (id) => (emit({ kind: "runEvent", runId: id, data: { type: "queue_update", steering: [], followUp: [...COLA[id]] } }), null);
  const ponRun = (r, m) => (Object.assign(r, m), emit({ kind: "runChanged", run: { ...r } }), emit(live()));
  const ponTarea = (t, m) => (Object.assign(t, m, { updatedAt: Date.now() }), emit({ kind: "taskChanged", task: { ...t } }));
  /** Como Rust: además de guardarlo, avisa; si no, el menú seguía contando el que ya quitaste. */
  const avisa = (id, m) => { const it = INBOX.find((i) => i.id === id); return it ? (Object.assign(it, m), emit({ kind: "inboxChanged", item: { ...it } }), { ...it }) : null; };
  /** El motor recibe tu mensaje, lo repite y se pone a trabajar. Con `rust.sordo` no lo acepta: falla y vuelve a su caja. */
  const recibe = (r, text) => {
    if (rust.sordo) return ponRun(r, { state: "failed", error: "Hoy no arranca.", endedAt: Date.now() }), emit({ kind: "unread", runId: r.id, taskId: r.taskId, texts: [text], resend: true }), null;
    const message = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() }, ev = (data) => emit({ kind: "runEvent", runId: r.id, data });
    for (const it of INBOX) if (it.runId === r.id && !it.resolvedAt && /question|failure/.test(it.kind)) avisa(it.id, { resolvedAt: Date.now() });
    (r.id === "r1" ? msgs : mensajes(r)).push(message);
    ponRun(r, { state: "working", endedAt: null });
    ponTarea(byId(r.taskId), { status: "doing" });
    ev({ type: "agent_start" });
    ev({ type: "message_start", message });
    return null;
  };
  // Las reglas de `model.rs` con las que la interfaz puede chocar: a revisión no se mueve a mano, solo se acepta
  // lo que está en revisión y solo se reabre lo que está hecho.
  const ESTADO = { backlog: "backlog", next: "siguiente", doing: "en curso", review: "revisión", done: "hecha", archived: "archivada" };
  const noSePuede = (que, t) => { throw `no se puede ${que} cuando está en «${ESTADO[t.status]}»`; };
  const D = {
    projects_list: (a) => PROJECTS.filter((p) => a?.includeArchived || !p.archivedAt),
    runs_open: openRuns,
    background_list: () => (emit(live()), BACKGROUND),
    inbox_list: (a) => (a?.openOnly === false ? INBOX : INBOX.filter((i) => !i.resolvedAt)),
    tasks_list: (a) => {
      const f = a?.filter ?? {};
      let xs = TASKS.filter((t) => (!f.projectId || t.projectId === f.projectId) && (!f.statuses || f.statuses.includes(t.status)) && (f.includeArchived || f.statuses?.includes("archived") || t.status !== "archived"));
      if (f.today) xs = xs.filter((t) => t.today || (t.dueDate && t.dueDate <= f.today));
      if (f.query) xs = xs.filter((t) => t.title.toLowerCase().includes(String(f.query).toLowerCase()));
      if (f.inMilestones) xs = xs.filter((t) => t.milestoneId);
      if (f.recent) xs = [...xs].sort((p, q) => q.updatedAt - p.updatedAt);
      return f.limit ? xs.slice(0, f.limit) : xs;
    },
    task_get: (a) => byId(a.id),
    task_update: (a) => Object.assign(byId(a.id), a.patch ?? {}, { updatedAt: Date.now() }),
    task_move: (a) => {
      const t = byId(a.id);
      if (t.status !== a.to) {
        if (a.to === "review") noSePuede("mover a «revisión»", t);
        for (const r of RUNS[a.id] ?? []) if (["review", "failed", "stopped"].includes(r.state)) ponRun(r, { antes: { run: r.state, task: t.status }, state: "closed" });
      }
      return Object.assign(t, { status: a.to, updatedAt: Date.now(), doneAt: a.to === "done" ? (t.doneAt ?? Date.now()) : null });
    },
    runs_list: (a) => RUNS[a.taskId] ?? [],
    task_quick_start: ({ input }) => {
      const id = `nueva${TASKS.length}`;
      TASKS.push(task(id, input.projectId ?? "general", input.message.split("\n")[0].slice(0, 80), "doing", 0, { source: "quick" }));
      RUNS[id] = [run(`r-${id}`, id, "working", 0, { model: input.model ?? OPUS })];
      LONG[`r-${id}`] = [];
      setTimeout(recibe, 1100, RUNS[id][0], primero(id, input.message));
      return { run: { ...RUNS[id][0] }, task: { ...byId(id) } };
    },
    task_create: ({ task: { projectId, title, status = "backlog", ...mas } }) => {
      const id = `nueva${TASKS.length}`;
      TASKS.push(task(id, projectId ?? "general", title, status, 0, mas));
      return { ...byId(id) };
    },
    session_read: (a) => {
      if (a.path === SESSION.path) return setTimeout(goLive, 400), SESSION;
      const r = allRuns().find((x) => x.sessionFile === a.path);
      return r ? short(r) : { path: a.path, id: null, cwd: TIENDA, name: null, parentSession: null, model: null, messages: [], subagents: [] };
    },
    run_changes: (a) => (a.runId === "r1" ? CHANGES : a.runId === "r4" ? CARRITO : a.runId === "r2" ? PLANTILLAS : []),
    run_file_review: (a) => {
      const path = [...CHANGES, ...CARRITO, ...PLANTILLAS].find((c) => c.key === a.key)?.path ?? CHANGES[0].path;
      const lines = path.endsWith(".html")
        ? [" <head>", "-  <style>body { font: 14px Arial; color: #333 }</style>", "+  <style>body { font: 16px/1.5 system-ui; color: #1c1b22 }</style>", "+  <meta name=\"color-scheme\" content=\"light dark\">", " </head>", "-<body bgcolor=\"#eeeeee\">", "+<body class=\"correo\">"]
        : [" export async function confirmar(pedido: Pedido) {", "-  const ventana = await abrirBanco(pedido);", "-  return esperarMensaje(ventana);", "+  const pago = await banco.consultar(pedido.referencia);", "+  if (pago.estado === \"aprobado\") return marcarPagado(pedido);", "+  return reintentar(pedido, { cada: 1500, hasta: 20_000 });", " }"];
      return { path, key: a.key, created: false, segments: [{ edits: 2, at: now - 5 * MIN, between: [], missing: false, hunks: [{ oldStart: 10, oldLines: 4, newStart: 10, newLines: 5, lines: lines.map((l) => ({ t: l[0], s: l.slice(1) })) }] }], text: null, omitted: 0, state: "applied", why: null };
    },
    project_artifacts: (a) => (a.projectId !== "tienda" ? [] : [["reportes/ventas-diciembre.html", "page", 3, "t3"], ["correos/confirmacion.html", "page", 2, "t2"], ["docs/pago-safari.md", "doc", 1, "t1"], ["reportes/ventas-diciembre.xlsx", "office", 1, "t3"], ["correos/envio.html", "page", 2, "t2"]].map(([rel, kind, versions, id], i) => ({ runId: RUNS[id]?.[0].id, taskId: id, title: byId(id).title, rel, kind, versions, at: now - (i + 1) * 40 * MIN }))),
    git_state: (a) => {
      const left = (a.runId === "r4" ? CARRITO : CHANGES).map((c) => ({ path: c.path.replace(`${TIENDA}/`, ""), kind: c.created ? "new" : "changed", mine: true }));
      return [{ root: TIENDA, name: "tienda-en-linea", branch: "pago-safari", head: "a1b2c3", main: "main", bases: ["main"], upstream: "origin/pago-safari", ahead: 1, behind: 0, remote: "origin", github: true, dirty: left, dirtyTotal: left.length, mine: left.length, commits: ["El pago se confirma desde el servidor"] }];
    },
    git_github: () => ({ pr: null, checks: [] }),
    folder_info: (a) => ({ path: a.path, name: a.path.split("/").pop(), git: /tienda/.test(a.path), project: null, hint: null, drive: false, repo: /tienda/.test(a.path), branch: /tienda/.test(a.path) ? "pago-safari" : null, made: false }),
    folders_suggested: () => [{ path: `${HOME}/Dev`, name: "Dev", git: false, project: null, hint: "dev", drive: false }, { path: `${HOME}/Documents`, name: "Documentos", git: false, project: null, hint: null, drive: false }, { path: `${HOME}/Desktop`, name: "Escritorio", git: false, project: null, hint: null, drive: false }],
    models_list: () => ({ models: MODELS, defaultModel: OPUS, enabledPatterns: MODELS.map((m) => `${m.provider}/${m.id}`), payPerUse: ["zai"], claudeNames: { opus: "Opus 5.6", sonnet: "Sonnet 5.6", haiku: "Haiku 5.5" } }),
    models_usage: () => MODELS.map((m, i) => ({ model: `${m.provider}/${m.id}`, tasks: [128, 64, 41, 52, 18, 9, 37, 12][i], last: now - i * 5 * H })),
    providers_signed_in: () => [{ provider: "anthropic", account: "usuario@ejemplo.com" }],
    claude_status: () => ({ installed: true, path: `${HOME}/.local/bin/claude`, version: "2.1.319", loggedIn: true, method: "claude.ai", account: "usuario@ejemplo.com", plan: "max", error: null }),
    codex_status: () => ({ installed: true, path: "/opt/homebrew/bin/codex", version: "0.98.0", loggedIn: false, login: null, error: null }),
    agents_list: () => AGENTS,
    system_settings: () => ({ autostart: true, devBuild: false, shortcut: "Ctrl+Alt+Space", shortcutDefault: "Ctrl+Alt+Space", shortcutError: null }),
    desktop_permissions: () => ({ applies: true, accessibility: true, screen: true, automation: null }),
    costs_by_project: () => [["tienda", 214.6, 38.2, 61], ["oaxaca", 12.4, 6.1, 9], ["finanzas", 8.8, 1.9, 14], ["general", 21.3, 4.4, 33], ["recetario", 3.1, 0, 4]].map(([projectId, total, since, runs]) => ({ projectId, name: PROJECTS.find((p) => p.id === projectId).name, total, since, runs })),
    milestones_list: (a) => (a.projectId && a.projectId !== "tienda" ? [] : MILESTONES.map((m) => { const suyas = TASKS.filter((t) => t.milestoneId === m.id); return { ...m, total: suyas.length, done: suyas.filter((t) => t.status === "done").length }; })),
    settings_get: (a) => SETTINGS[a.key] ?? base("settings_get", a),
    settings_set: (a) => void (SETTINGS[a.key] = a.value),
    telegram_status: () => ({ configured: true, bot: "@pilas_ejemplo_bot", state: "polling", error: null, alerts: true, awayOnly: true, chats: [{ chatId: 1, userId: 1, firstName: "Tu teléfono", projectId: "general", projectName: "General", runId: null, createdAt: now - 21 * DAY }], pairing: null }),
    project_history: (a) => ({ memoryError: null, entries: a.projectId !== "tienda" ? [] : [["t11", "Quedó el aviso de privacidad en tres versiones: completa, corta y para el formulario."], ["t12", "El envío gratis entra desde $899 y se ve en el carrito antes de pagar."], ["t13", "El botón de WhatsApp abre la conversación con el número de pedido ya escrito."], ["t14", "El dominio apunta a la tienda y el certificado se renueva solo."]].map(([id, text], i) => ({ noteId: `h${i}`, text, at: now - (i + 1) * DAY, sessionFile: "x", taskId: id, taskTitle: byId(id).title, retro: null })) }),
    conversations_search: (a) => (/safari|pago/i.test(a.query ?? "") ? [{ taskId: "t1", title: byId("t1").title, projectId: "tienda", role: "assistant", at: now - 10 * MIN, snippet: "Safari bloquea la cookie del banco cuando la ventana se abre dentro de la página" }] : []),
    skills: ({ op, args }) => {
      if (op === "discard") SKILLS.drafts = SKILLS.drafts.filter((d) => d.id !== args.id);
      return op === "overview" ? SKILLS : base("skills", { op, args });
    },
    skills_review_count: () => SKILLS.drafts.length,
    memory_review_count: () => 2,
    memory: (a) => {
      if (a.op === "state") for (const n of NOTES) if (a.args.ids.includes(n.id)) n.state = a.args.state;
      if (a.op === "suggestion-apply") MEMORY.suggestions = MEMORY.suggestions.filter((s) => s.id !== a.args.id);
      return a.op === "overview" ? MEMORY : a.op === "claude" ? { folders: [], projects: [] } : a.op === "graph" ? { topics: [{ id: 0, label: "tienda", words: [], size: 6 }, { id: 1, label: "casa", words: [], size: 6 }], assign: Object.fromEntries(NOTES.map((n, i) => [n.id, n.project === TIENDA ? 0 : 1])), similar: [], merged: [], noVector: [], threshold: 0.6 } : a.op === "used" ? { notes: [NOTES[1], NOTES[2]].map((n) => ({ id: n.id, kind: n.kind, scope: n.scope, text: n.text })) } : base("memory", a);
    },
    routines_list: (a) => ({ routines: ROUTINES.filter((r) => !a?.projectId || r.projectId === a.projectId), paused: false }),
    routine_runs: (a) => Array.from({ length: 5 }, (_, i) => ({ ...run(`x${i}`, "t3", "closed", (i + 1) * DAY, { fin: (i + 1) * DAY - 3 * MIN }), routineId: a.id, origin: "routine", unattended: true })),
    connectors: async (a) => {
      const all = [["correo", "web", "https://mcp.correo.ejemplo.com/mcp", "ok"], ["calendario", "web", "https://mcp.calendario.ejemplo.com/mcp", "ok"], ["pagos", "web", "https://mcp.pagos.ejemplo.com/mcp", "auth"]].map(([name, kind, where, st]) => ({ name, kind, where, st, enabled: true, secrets: [], projects: name === "pagos" ? ["tienda"] : undefined }));
      if (a.input.op === "list") return { servers: all, errors: [] };
      if (a.input.op === "found") return { found: [] };
      if (a.input.op === "check") return { checks: all.map((x) => ({ name: x.name, state: x.st, signedIn: x.st === "ok", tools: x.st === "ok" ? [{ name: "buscar", title: "Buscar", about: "", readOnly: true }] : [], error: undefined })) };
      return { ok: true };
    },
    visor_file: (a) => { const p = String(a.mention), name = p.split("/").pop(); if (!/\.(md|html|png|xlsx)$/i.test(p)) throw new Error("No es un archivo que se pueda ver"); return { rel: p.replace(`${TIENDA}/`, ""), path: p, name, kind: /\.md$/i.test(p) ? "doc" : /\.png$/i.test(p) ? "image" : /\.xlsx$/i.test(p) ? "office" : "page", bytes: 4200, inside: true }; },
    run_prompt: (a) => (a.mode === "follow_up" ? ((COLA[a.runId] ??= []).push(a.message), cola(a.runId)) : recibe(allRuns().find((x) => x.id === a.runId), a.message)),
    /** Lo que no alcanzó a leer: con `resume` sigue de una vez con eso; sin él, regresa a su caja. */
    permissions_global: () => null, // nadie lo ha cambiado
    run_stop: (a) => {
      const r = allRuns().find((x) => x.id === a.runId), texts = (COLA[r.id] ?? []).splice(0);
      emit({ kind: "runEvent", runId: r.id, data: { type: "tool_execution_end", toolCallId: "v1", toolName: "bash", result: { content: [{ type: "text", text: "(interrumpido)" }] }, isError: true } });
      emit({ kind: "runEvent", runId: r.id, data: { type: "agent_settled", aborted: true } });
      ponRun(r, { state: "stopped", activity: null, endedAt: Date.now() });
      if (texts.length) {
        cola(r.id);
        if (a.resume) recibe(r, texts.join("\n\n"));
        else emit({ kind: "unread", runId: r.id, taskId: r.taskId, texts, resend: false });
      }
      return { ...r };
    },
    run_rpc: (a) => {
      if (a.command?.type !== "clear_queue") return base("run_rpc", a);
      const followUp = (COLA[a.runId] ?? []).splice(0);
      cola(a.runId);
      return { data: { steering: [], followUp } };
    },
    run_dialog_reply: (a) => {
      const it = INBOX.find((x) => x.runId === a.runId && !x.resolvedAt && x.kind === "permission");
      if (it) avisa(it.id, { resolvedAt: Date.now() });
      ponRun(allRuns().find((x) => x.id === a.runId), { state: "working" });
      return null;
    },
    inbox_resolve: (a) => avisa(a.id, { resolvedAt: Date.now(), resolution: a.resolution ?? "dismissed" }),
    run_accept: (a) => { const r = allRuns().find((x) => x.id === a.runId); if (byId(r.taskId).status !== "review") noSePuede("aceptar", byId(r.taskId)); r.state = "closed"; Object.assign(byId(r.taskId), { status: "done", updatedAt: Date.now(), doneAt: Date.now() }); return { run: { ...r }, task: { ...byId(r.taskId) } }; },
    // Recuerda cómo estaba: una que falló regresa con su «Reintentar».
    run_reopen: (a) => { const r = allRuns().find((x) => x.id === a.runId); if (byId(r.taskId).status !== "done") noSePuede("reabrir", byId(r.taskId)); const { antes } = r; r.state = antes?.run ?? "review"; Object.assign(byId(r.taskId), { status: antes?.task ?? "review", updatedAt: Date.now(), doneAt: null }); return { run: { ...r }, task: { ...byId(r.taskId) } }; },
  };
  /** Para las medidas: lo que la interfaz mandó y cómo hacer que Rust falle, conteste otra cosa o no acabe de recibir un mensaje. */
  const MANDA = /^(run_prompt|run_stop|run_dialog_reply|run_rpc|task_quick_start|task_run|inbox_resolve|run_accept|task_move|task_update|run_reopen|memory_update)$/;
  const rust = (window.rust = { emit, run: (id) => allRuns().find((r) => r.id === id), task: byId, inbox: INBOX, mandado: [], espera: null, sordo: false, rompe: null, cambia: null });
  window.__TAURI_INTERNALS__.invoke = async (cmd, a = {}) => {
    const adjuntos = (a.attachments ?? a.input?.attachments)?.length;
    if (MANDA.test(cmd)) rust.mandado.push([cmd, (a.resume && "y sigue") ?? a.command?.type ?? a.message ?? a.input?.message ?? a.reply?.value ?? (a.patch ? JSON.stringify(a.patch) : a.to), a.mode, adjuntos && `+${adjuntos}`].filter(Boolean).join(" · "));
    if (rust.rompe?.(cmd, a)) throw "el motor no contestó";
    if (/^(run_prompt|task_quick_start)$/.test(cmd)) await rust.espera;
    const r = await (D[cmd] ? D[cmd](a) : base(cmd, a));
    const copia = r && typeof r === "object" ? JSON.parse(JSON.stringify(r)) : r; // como llega de Rust: cada quien con la suya
    return rust.cambia ? rust.cambia(cmd, copia, a) : copia;
  };
  // Las páginas que dejaron las tareas (banco.mjs las pone en su marco: el protocolo con que las sirve Rust aquí no existe).
  const sheet = (css, body) => `<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box;margin:0}body{font:15px/1.5 -apple-system,"Segoe UI",sans-serif;color:#23202b;${css}}</style>${body}`;
  const bars = [61, 74, 58, 82, 96, 100, 71].map((h, i) => `<i style="flex:1;height:${h}%;border-radius:6px 6px 0 0;background:${i === 5 ? "#6d5bd0" : "#d9d4f2"}"></i>`).join("");
  const mail = (h, p, b) => sheet("background:#f4f2f7;padding:36px", `<div style="max-width:520px;margin:auto;background:#fff;border-radius:14px;padding:36px"><b style="font-size:18px">Tienda en línea</b><h1 style="font-size:28px;line-height:1.2;margin:26px 0 10px">${h}</h1><p style="color:#5d5868">${p}</p><p style="margin:26px 0;padding:14px 22px;display:inline-block;background:#23202b;color:#fff;border-radius:10px">${b}</p><p style="color:#8a8496;font-size:13px">¿Dudas? Contesta este correo.</p></div>`);
  window.__pages = {
    "ventas-diciembre.html": sheet("padding:40px;background:#fff", `<p style="color:#8a8496">Diciembre 2026</p><h1 style="font-size:40px;letter-spacing:-.02em">$184,220</h1><p style="color:#3b7d5a">312 pedidos, 18 % más que noviembre</p><div style="display:flex;align-items:flex-end;gap:12px;height:220px;margin:34px 0 10px">${bars}</div><p style="color:#8a8496;font-size:13px">Ventas por semana</p>`),
    "confirmacion.html": mail("Tu pedido quedó confirmado", "Lo estamos preparando. Te avisamos en cuanto salga, con su número de rastreo.", "Ver mi pedido"),
    "envio.html": mail("Tu pedido va en camino", "Llega entre el jueves 2 y el sábado 4 de enero, de 9:00 a 18:00.", "Rastrear el envío"),
  };
})();
