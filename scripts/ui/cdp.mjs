// Driver mínimo de CDP para probar la ventana de Pilas (WebView2 con --remote-debugging-port).
// Uso: node cdp.mjs <puerto> <comando> [args]
//   eval "<expresión JS>"            → imprime el valor (JSON)
//   shot <archivo.png> [ancho alto]  → captura (con viewport forzado si se da tamaño; ojo: fuerza escala 1 y
//                                      un iframe de otro origen se sigue acomodando a la escala real: sin tamaño, tal cual)
//   key "<combo>"                    → p. ej. "Enter", "Control+k", "Escape", "Control+Enter"
//   type "<texto>"                   → inserta texto en el elemento con foco
//   move <x> <y>                     → mueve el ratón (para probar estados :hover)
//   click <x> <y>                    → un clic de verdad del ratón (también dentro de un iframe de otro origen)
//   file "<selector>" <ruta>…        → pone archivos de verdad en un <input type=file> (como elegirlos)
//   drop <x> <y> <ruta>…             → suelta archivos de verdad en ese punto (como arrastrarlos del Explorador)
//   reset                            → quita el viewport forzado
const [port, cmd, ...args] = process.argv.slice(2);
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
// La ventana principal; con CDP_VENTANA=<texto>, la que tenga eso en su dirección (p. ej. «#vista?» para
// una ventana aparte de la vista previa).
const want = process.env.CDP_VENTANA;
const page =
  list.find((t) => t.type === "page" && /localhost:1420/.test(t.url) && (want ? t.url.includes(want) : !t.url.includes("#vista?"))) ??
  list.find((t) => t.type === "page" && (!want || t.url.includes(want)));
if (!page) throw new Error("no hay página");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => {
  ws.onopen = r;
  ws.onerror = j;
});
let seq = 0;
const pending = new Map();
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) {
    pending.get(d.id)(d);
    pending.delete(d.id);
  }
};
const send = (method, params = {}) =>
  new Promise((r) => {
    const id = ++seq;
    pending.set(id, r);
    ws.send(JSON.stringify({ id, method, params }));
  });

const KEYS = {
  Enter: [13, "Enter", "\r"],
  Escape: [27, "Escape"],
  ArrowDown: [40, "ArrowDown"],
  ArrowUp: [38, "ArrowUp"],
  Tab: [9, "Tab"],
  Backspace: [8, "Backspace"],
};
async function key(combo) {
  const parts = combo.split("+");
  const main = parts.pop();
  const mods = parts.reduce((m, p) => m | ({ Alt: 1, Control: 2, Meta: 4, Shift: 8 }[p] ?? 0), 0);
  const [code, keyName, text] = KEYS[main] ?? [main.toUpperCase().charCodeAt(0), main, mods ? undefined : main];
  const base = { modifiers: mods, windowsVirtualKeyCode: code, key: keyName, code: main.length === 1 ? `Key${main.toUpperCase()}` : keyName };
  await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, text });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

// Colector de errores (idempotente): window.__errs junta errores y promesas rechazadas desde la
// primera llamada tras cargar la página. Revísalo después de cada paso.
await send("Runtime.evaluate", {
  expression:
    "if (!window.__errs) { window.__errs = []; addEventListener('error', (e) => __errs.push(String(e.message))); addEventListener('unhandledrejection', (e) => __errs.push(String(e.reason))); }",
});

let out;
if (cmd === "eval") {
  const r = await send("Runtime.evaluate", { expression: args[0], awaitPromise: true, returnByValue: true });
  out = r.result?.exceptionDetails ? { error: r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text } : r.result?.result?.value;
} else if (cmd === "shot") {
  const [file, w, h] = args;
  if (w) await send("Emulation.setDeviceMetricsOverride", { width: +w, height: +h, deviceScaleFactor: 1, mobile: false });
  await new Promise((r) => setTimeout(r, 350));
  const r = await send("Page.captureScreenshot", { format: "png" });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(file, Buffer.from(r.result.data, "base64"));
  out = file;
} else if (cmd === "reset") {
  await send("Emulation.clearDeviceMetricsOverride");
  out = "ok";
} else if (cmd === "key") {
  await key(args[0]);
  out = "ok";
} else if (cmd === "type") {
  await send("Input.insertText", { text: args[0] });
  out = "ok";
} else if (cmd === "move") {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: +args[0], y: +args[1] });
  out = "ok";
} else if (cmd === "click") {
  const [x, y] = [+args[0], +args[1]];
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  out = "ok";
} else if (cmd === "file") {
  const [selector, ...files] = args;
  const doc = await send("DOM.getDocument", { depth: 0 });
  const q = await send("DOM.querySelector", { nodeId: doc.result.root.nodeId, selector });
  if (!q.result?.nodeId) throw new Error(`no hay ${selector}`);
  const r = await send("DOM.setFileInputFiles", { nodeId: q.result.nodeId, files });
  out = r.error ? { error: r.error.message } : "ok";
} else if (cmd === "drop") {
  const [x, y, ...files] = args;
  const data = { items: [], files, dragOperationsMask: 1 };
  let err;
  for (const type of ["dragEnter", "dragOver", "drop"]) {
    const r = await send("Input.dispatchDragEvent", { type, x: +x, y: +y, data });
    if (r.error) err = r.error.message;
  }
  out = err ? { error: err } : "ok";
}
console.log(typeof out === "string" ? out : JSON.stringify(out, null, 1));
ws.close();
