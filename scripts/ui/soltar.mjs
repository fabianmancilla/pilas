// Suelta archivos o carpetas REALES sobre la ventana de prueba, como el Explorador (CDP
// Input.dispatchDragEvent con `files`): WebView2 los entrega a la página igual que un arrastre de verdad,
// así que prueba todo el camino (drop.ts → postMessageWithAdditionalObjects → folders.rs → folderDropped).
// Uso: node scripts/ui/soltar.mjs <puerto> <x> <y> <ruta> [<ruta>…] [--solo-arrastrar] [--shot <png>] [--vista 1040x760]
//   --solo-arrastrar  arrastra encima y cancela (para ver cómo se ve mientras arrastras; con --shot)
//   --shot            captura mientras se arrastra       --vista  fuerza el tamaño de la ventana
// Imprime los console.error de la página, las clases de .app mientras arrastra y lo que quedó después.
const [port, x, y, ...rest] = process.argv.slice(2);
const onlyDrag = rest.includes("--solo-arrastrar");
const shotAt = rest.indexOf("--shot");
const shotFile = shotAt >= 0 ? rest[shotAt + 1] : null;
const vw = rest.indexOf("--vista");
const view = vw >= 0 ? rest[vw + 1].split("x").map(Number) : null;
const files = rest.filter((a, i) => !a.startsWith("--") && !(shotAt >= 0 && i === shotAt + 1) && !(vw >= 0 && i === vw + 1));
const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = list.find((t) => t.type === "page" && /localhost:1420/.test(t.url)) ?? list.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => {
  ws.onopen = r;
  ws.onerror = j;
});
let seq = 0;
const pending = new Map();
const consoleErrors = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") consoleErrors.push(d.params.args.map((a) => a.value ?? a.description).join(" "));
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
await send("Runtime.enable");
if (view) await send("Emulation.setDeviceMetricsOverride", { width: view[0], height: view[1], deviceScaleFactor: 1, mobile: false });
const data = { items: [], files, dragOperationsMask: 1 | 4 };
const at = { x: +x, y: +y, data };
const out = [];
out.push(await send("Input.dispatchDragEvent", { type: "dragEnter", ...at }));
for (let i = 0; i < 4; i++) {
  out.push(await send("Input.dispatchDragEvent", { type: "dragOver", ...at, x: +x + i, y: +y }));
  await new Promise((r) => setTimeout(r, 60));
}
const during = await send("Runtime.evaluate", { expression: "document.querySelector('.app').className", returnByValue: true });
if (shotFile) {
  const r = await send("Page.captureScreenshot", { format: "png" });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(shotFile, Buffer.from(r.result.data, "base64"));
}
if (!onlyDrag) out.push(await send("Input.dispatchDragEvent", { type: "drop", ...at }));
else out.push(await send("Input.dispatchDragEvent", { type: "dragCancel", ...at }));
await new Promise((r) => setTimeout(r, 900));
const after = await send("Runtime.evaluate", {
  expression:
    "JSON.stringify({ app: document.querySelector('.app').className, h1: document.querySelector('.np h1, .view-title h1')?.textContent, chosen: document.querySelector('.np-chosen')?.textContent ?? null, toast: [...document.querySelectorAll('.toast')].map(t => t.textContent), errs: window.__errs ?? null })",
  returnByValue: true,
});
console.log(JSON.stringify({ consoleErrors, errors: out.filter((r) => r.error).map((r) => r.error), during: during.result?.result?.value, after: JSON.parse(after.result?.result?.value ?? "{}") }, null, 1));
ws.close();
