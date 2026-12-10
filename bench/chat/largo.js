// Banco del chat largo (F2.9). Se evalúa en la ventana de la instancia de prueba por CDP:
//   node scripts/ui/cdp.mjs 9223 eval "$(cat bench/chat/largo.js)"
// Abre la tarea TAREA, hidrata su vista con N copias de su propia conversación y mide:
//  1) cuánto tarda en pintarse (hidratar → 2 cuadros),
//  2) cuánto cuesta cada fragmento de texto mientras el asistente escribe (200 fragmentos),
//  3) cuántos nodos tiene el DOM.
// Modo en vivo (`window.__benchLive = N`): en vez de copias, la conversación crece mientras la sigues
// (N respuestas con una herramienta cada una, por eventos como los de Pi) y luego se mide igual.
(async () => {
  const TAREA = window.__benchTask || "Ficha de Mitla";
  const VIVO = window.__benchLive || 0;
  // `__benchSameIds`: las copias repiten los ids de herramienta (como un proveedor que los reusa).
  const MISMOS_IDS = !!window.__benchSameIds;
  const COPIAS = VIVO ? 1 : window.__benchCopies || 40;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const inv = window.__TAURI_INTERNALS__.invoke;
  // La misma instancia del módulo que usa la app: tras una recarga en caliente, Vite lo pide con `?t=…`.
  const urlOf = (name) => {
    const xs = performance.getEntriesByType("resource").map((e) => e.name).filter((n) => n.includes(name));
    const hot = xs.filter((n) => n.includes("?t="));
    return hot[hot.length - 1] || xs[0] || name; // la última recarga en caliente; si no hubo, la primera carga
  };
  const rv = await import(urlOf("/src/pi/runViews.ts"));
  const api = await import(urlOf("/src/work/api.ts"));
  // Una tarea nueva sin el mínimo de 4 ms de setTimeout anidado: React ya pintó lo síncrono.
  const tick = () => new Promise((r) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = r;
    ch.port2.postMessage(0);
  });
  const open = (await inv("runs_open")).find((e) => e.task.title === TAREA);
  if (!open) return "no encuentro la tarea " + TAREA;
  const el = [...document.querySelectorAll("*")].filter((e) => e.children.length === 0 && e.textContent.trim() === TAREA)[0];
  if (!document.querySelector(".stream")) {
    if (!el) return "la tarea no está en pantalla";
    (el.closest("a, button, [role=button], li, .task-row, .list-row, .card") || el).click();
    await sleep(1500);
  }
  const chatTab = [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.startsWith("Conversación"));
  if (chatTab && chatTab.getAttribute("aria-selected") !== "true") {
    chatTab.click();
    await sleep(800);
  }
  if (document.querySelector(".results-stream")) return "sigue en Resultados";
  const s = await api.readSession(open.run.sessionFile);
  // Copias con ids de herramienta únicos, salvo con MISMOS_IDS (antes, ids repetidos = claves de React repetidas).
  const big = [];
  for (let i = 0; i < COPIAS; i++) {
    for (const m of s.messages) {
      const c = structuredClone(m);
      if (!MISMOS_IDS) {
        if (Array.isArray(c.content)) for (const b of c.content) if (b && b.type === "toolCall" && b.id) b.id = `${b.id}-${i}`;
        if (c.toolCallId) c.toolCallId = `${c.toolCallId}-${i}`;
      }
      big.push(c);
    }
  }
  // Advertencias de React por claves repetidas durante la medición.
  let clavesRepetidas = 0;
  const origError = console.error;
  console.error = (...a) => {
    if (String(a[0]).includes("same key")) clavesRepetidas++;
    return origError.apply(console, a);
  };
  const longTasks = [];
  const po = new PerformanceObserver((l) => l.getEntries().forEach((e) => longTasks.push(e.duration)));
  po.observe({ type: "longtask", buffered: false });
  let t0 = performance.now();
  rv.dispatchTo(open.run.id, { type: "hydrate", messages: big });
  await tick();
  const hydrateMs = performance.now() - t0;
  await frame();
  const stream = document.querySelector(".stream");
  stream.scrollTop = stream.scrollHeight;
  await frame();
  const ev = (data) => rv.dispatchTo(open.run.id, { type: "bridge", ev: { kind: "event", data } });
  let creceMs = 0;
  if (VIVO) {
    t0 = performance.now();
    for (let i = 0; i < VIVO; i++) {
      ev({ type: "message_start", message: { role: "assistant", model: "banco" } });
      for (let k = 0; k < 3; k++) ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `paso ${i}.${k} ` } });
      ev({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `paso ${i}` }], usage: {} } });
      ev({ type: "tool_execution_start", toolCallId: `vivo-${i}`, toolName: "bash", args: { command: `echo ${i}` } });
      ev({ type: "tool_execution_end", toolCallId: `vivo-${i}`, result: { content: [{ type: "text", text: `ok ${i}` }] }, isError: false });
      if (i % 10 === 9) await frame(); // como un turno real: React pinta entre eventos
    }
    await frame();
    creceMs = performance.now() - t0;
  }
  const msgs = document.querySelectorAll(".stream .me, .stream .say, .stream .step, .stream .steps-head, .stream .wcard").length;
  const nodes = document.querySelectorAll("*").length;
  // Streaming: un mensaje del asistente que crece de a una palabra.
  ev({ type: "message_start", message: { role: "assistant", model: "banco" } });
  await frame();
  const per = [];
  t0 = performance.now();
  for (let i = 0; i < 200; i++) {
    const a = performance.now();
    ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: (i % 12 === 11 ? "\n\n" : "") + "palabra" + i + " " } });
    await tick();
    per.push(performance.now() - a);
  }
  await frame();
  const total = performance.now() - t0;
  ev({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "fin" }], usage: {} } });
  await frame();
  po.disconnect();
  console.error = origError;
  per.sort((a, b) => a - b);
  const p = (q) => per[Math.min(per.length - 1, Math.floor(q * per.length))].toFixed(1);
  const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 160;
  return JSON.stringify({
    mensajes: VIVO ? `${big.length} + ${VIVO * 2} en vivo (${Math.round(creceMs)} ms)` : big.length,
    pintados: msgs,
    nodosDom: nodes,
    hidratarMs: Math.round(hydrateMs),
    fragmento: { p50: p(0.5), p90: p(0.9), max: per[per.length - 1].toFixed(1) },
    streaming200Ms: Math.round(total),
    tareasLargas: { n: longTasks.length, maxMs: Math.round(Math.max(0, ...longTasks)) },
    sigueAbajo: atBottom,
    clavesRepetidas,
  });
})()
