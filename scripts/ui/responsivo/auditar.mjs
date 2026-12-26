#!/usr/bin/env node
/**
 * Revisión de responsividad SIN la ventana de Tauri: abre la página (Vite del worktree) en un Chrome sin
 * ventana con Rust simulado (mock.js), recorre cada sección en varios tamaños de ventana y corre la
 * auditoría (auditoria.js) en cada una. Guarda el JSON de hallazgos y, si se pide, capturas.
 *
 *   npx vite --port 1430 --strictPort          (en otra terminal)
 *   node scripts/ui/responsivo/auditar.mjs --out <carpeta> [--capturas] [--solo <regex de nombre>]
 *
 * No corre en scripts/test.mjs: necesita el navegador y Vite. Chrome: el headless de Playwright si está
 * en la caché, si no Google Chrome (`PILAS_CHROME=<ruta>` para elegir otro).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};
const OUT = opt("--out", join(tmpdir(), "pilas-responsivo"));
const SHOTS = args.includes("--capturas");
const ONLY = opt("--solo", null);
const URL0 = opt("--url", "http://localhost:1430/");
const PORT = Number(opt("--cdp", "9333"));
mkdirSync(OUT, { recursive: true });

function chromePath() {
  if (process.env.PILAS_CHROME) return process.env.PILAS_CHROME;
  const cache = join(homedir(), "Library/Caches/ms-playwright");
  if (existsSync(cache)) {
    const dirs = readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse();
    for (const d of dirs) {
      for (const sub of ["chrome-headless-shell-mac-arm64", "chrome-headless-shell-mac-x64", "chrome-headless-shell-linux64", "chrome-headless-shell-win64"]) {
        const p = join(cache, d, sub, process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell");
        if (existsSync(p)) return p;
      }
    }
  }
  return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
}

// ───────────── CDP mínimo ─────────────
const profile = join(tmpdir(), `pilas-responsivo-chrome-${process.pid}`);
const chrome = spawn(chromePath(), ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--hide-scrollbars=false", "about:blank"], { stdio: "ignore" });
const cleanup = () => {
  try {
    chrome.kill("SIGKILL");
  } catch {}
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {}
};
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));

async function targets() {
  for (let i = 0; i < 100; i++) {
    try {
      return await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    } catch {
      await sleep(100);
    }
  }
  throw new Error("Chrome no respondió");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const page = (await targets()).find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
let seq = 0;
const pending = new Map();
const handlers = new Map();
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) {
    const { res, rej } = pending.get(d.id);
    pending.delete(d.id);
    d.error ? rej(new Error(`${d.error.message} ${d.error.data ?? ""}`)) : res(d.result);
  } else if (d.method && handlers.has(d.method)) handlers.get(d.method)(d.params);
};
const send = (method, params = {}) => new Promise((res, rej) => (pending.set(++seq, { res, rej }), ws.send(JSON.stringify({ id: seq, method, params }))));
async function js(expression, tries = 3) {
  let r;
  try {
    r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  } catch (e) {
    // «Promise was collected»: la página se recargó o recolectó la promesa; se vuelve a pedir.
    if (tries > 1) return sleep(300).then(() => js(expression, tries - 1));
    throw e;
  }
  if (r.exceptionDetails) throw new Error(`${r.exceptionDetails.text} ${r.exceptionDetails.exception?.description ?? ""}`);
  return r.result.value;
}

// Contenido del protocolo de la vista previa (preview.rs): con la forma de Windows (http://pilas-vista.localhost/)
// lo sirve aquí el propio Chrome. El userAgent lleva «Windows» para que la página arme esa forma (y «Macintosh»
// para que los atajos sigan siendo los de Mac).
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><rect width="1200" height="800" fill="#e6ecfb"/><text x="40" y="90" font-size="56" font-family="sans-serif" fill="#1f3a8a">Cartera vencida por aseguradora</text><rect x="40" y="160" width="900" height="80" fill="#3152b3"/><rect x="40" y="280" width="640" height="80" fill="#3152b3"/><rect x="40" y="400" width="300" height="80" fill="#3152b3"/></svg>`;
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>body{font:16px system-ui;margin:24px;color:#18203a}table{border-collapse:collapse}td,th{border:1px solid #ccd;padding:6px 10px}</style></head><body><h1>Conciliación de noviembre 2026</h1><p>48,213 movimientos; 312 pendientes.</p><table><tr><th>Aseguradora</th><th>Conciliados</th><th>Pendientes</th><th>Monto</th></tr><tr><td>Seguros Atlántico del Norte</td><td>18,301</td><td>141</td><td>$1,284,551,203.17</td></tr><tr><td>Grupo Asegurador Bajío</td><td>14,902</td><td>81</td><td>$903,114,876.40</td></tr></table></body></html>`;
const MD = `# Resumen para la junta del lunes\n\n- **48,213** movimientos conciliados al centavo.\n- 312 pendientes de aclaración: ver /Users/usuario/Dev/clientes/aseguradora-del-norte/plataforma-cobranza-conciliacion-bancaria-monorepo/docs/reportes/2026-11/pendientes-de-aclaracion-por-banco-y-por-aseguradora.csv\n- Tablero: https://lookerstudio.google.com/reporting/9f8e7d6c-5b4a-3210-fedc-ba9876543210/page/p_conciliacion_noviembre_2026\n\n| Banco | Movimientos | Pendientes | Monto pendiente (MXN) | Archivo |\n|---|---:|---:|---:|---|\n| BBVA | 18,442 | 141 | $4,882,019.55 | EDO_CTA_BBVA_H2H_NOV2026.csv |\n| Banorte | 14,983 | 81 | $2,004,113.08 | EDO_CTA_0001234567_NOV2026.csv |\n\n\`\`\`sql\nSELECT aseguradora, COUNT(*) AS pendientes, SUM(monto) AS monto_pendiente FROM movimientos_bancarios WHERE estado = 'pendiente' AND fecha_operacion BETWEEN '2026-11-01' AND '2026-11-30' GROUP BY aseguradora ORDER BY monto_pendiente DESC;\n\`\`\`\n`;
const SLIDE = (n) => `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="#fff" stroke="#99a" /><text x="60" y="120" font-size="54" font-family="sans-serif">Diapositiva ${n}: cobranza de noviembre</text></svg>`;
const PULSE = `<!doctype html><script>addEventListener("message",e=>{if(e.data&&e.data.pilasPulso)parent.postMessage({pilasVista:1,pulso:1},"*")})</script>`;
function fixture(url) {
  const p = decodeURIComponent(new URL(url).pathname);
  // Cada marco arranca en una página vacía de su propia dirección y contesta los latidos (SafeFrame.tsx).
  if (p === "/__inicio") return ["text/html", PULSE];
  if (/\.html?$/.test(p)) return ["text/html", PULSE + PAGE];
  if (/\.md$/.test(p)) return ["text/markdown; charset=utf-8", MD];
  if (/\.svg$/.test(p)) return ["image/svg+xml", SVG];
  if (/pagina-(\d)\.png$/.test(p)) return ["image/svg+xml", SLIDE(p.match(/pagina-(\d)/)[1])];
  if (/\.png$/.test(p)) return ["image/svg+xml", SVG];
  return ["text/plain", "?"];
}
handlers.set("Fetch.requestPaused", async (p) => {
  const [type, body] = fixture(p.request.url);
  await send("Fetch.fulfillRequest", { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: type }, { name: "Access-Control-Allow-Origin", value: "*" }], body: Buffer.from(body).toString("base64") }).catch(() => undefined);
});

await send("Page.enable");
await send("Runtime.enable");
await send("Network.enable");
const ua = (await js("navigator.userAgent")).replace("HeadlessChrome", "Chrome");
await send("Network.setUserAgentOverride", { userAgent: `${ua.includes("Macintosh") ? ua : `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${ua}`} PilasPrueba/Windows`, platform: "MacIntel" });
await send("Fetch.enable", { patterns: [{ urlPattern: "http://pilas-vista.*" }] });
const MOCK = readFileSync(join(HERE, "mock.js"), "utf8");
const AUDIT = readFileSync(join(HERE, "auditoria.js"), "utf8");
let mockOpts = {};
let initScript = null;
async function setInit(opts, panels) {
  if (initScript) await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: initScript });
  const pre = `window.__PILAS_MOCK = ${JSON.stringify(opts)}; try { localStorage.setItem("pilas-paneles", ${JSON.stringify(JSON.stringify(panels))}); localStorage.setItem("pilas.onboarding.dismissed", "1"); } catch {}`;
  initScript = (await send("Page.addScriptToEvaluateOnNewDocument", { source: `${pre}\n${MOCK}\n${AUDIT}` })).identifier;
}

async function load(w, h, panels = { side: true, now: true }, opts = {}) {
  await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await setInit(opts, panels);
  await send("Page.navigate", { url: URL0 });
  for (let i = 0; i < 150; i++) {
    await sleep(100);
    const ok = await js("!!document.querySelector('.app .main') && !!window.__calls && window.__calls.includes('projects_list')").catch(() => false);
    if (ok) break;
  }
  await sleep(500);
}
const nav = (route) => js(`import('/src/nav.ts').then(m => { m.navigate(${JSON.stringify(route)}); return true; })`);
const panelsSet = (p, open) => js(`import('/src/ui/panels.ts').then(m => m.setPanel(${JSON.stringify(p)}, ${open}))`);
const click = (selector, textRe) =>
  js(`(() => { const els = [...document.querySelectorAll(${JSON.stringify(selector)})]; const el = ${textRe ? `els.find(e => new RegExp(${JSON.stringify(textRe)}, "i").test(e.textContent || e.getAttribute("aria-label") || e.title || ""))` : "els[0]"}; if (!el) return false; el.click(); return true; })()`);
async function key(k, mods = 0, code) {
  const base = { key: k, code: code ?? `Key${k.toUpperCase()}`, windowsVirtualKeyCode: k.toUpperCase().charCodeAt(0), modifiers: mods };
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

// ───────────── Escenarios ─────────────
const task = (extra = []) => [{ nav: { kind: "task", id: "t1" } }, { wait: 1500 }, ...extra];
const openCard = (re) => [{ click: [".conv-scroll button, .conv-scroll a, .conv-scroll [role=button]", re] }, { wait: 900 }];
const ROUTES = [
  ["inicio", [{ nav: { kind: "home" } }, { wait: 600 }]],
  ["ajustes", [{ nav: { kind: "settings" } }, { wait: 600 }]],
  ["ajustes-pi", [{ nav: { kind: "settings", section: "pi" } }, { wait: 600 }]],
  ["equipo-agentes", [{ nav: { kind: "team", tab: "agents" } }, { wait: 600 }]],
  ["equipo-agente", [{ nav: { kind: "team", tab: "agents", agent: "/Users/usuario/.pilas/agent/agents/revisor-de-conciliaciones-bancarias.md" } }, { wait: 700 }]],
  ["equipo-modelos", [{ nav: { kind: "team", tab: "models" } }, { wait: 700 }]],
  ["equipo-modelo", [{ nav: { kind: "team", tab: "models", model: "qwen" } }, { wait: 700 }]],
  ["memoria", [{ nav: { kind: "memory" } }, { wait: 900 }]],
  ["memoria-claude", [{ nav: { kind: "memory", scope: "project:cobranza" } }, { wait: 700 }, { click: [".mm-know .segmented button", "De Claude Code"] }, { wait: 400 }, { click: [".mm-know .mm-row-main"] }, { wait: 700 }]],
  ["memoria-mapa", [{ nav: { kind: "memory", tab: "map" } }, { wait: 1200 }]],
  ["memoria-aprendio", [{ nav: { kind: "memory", tab: "learned" } }, { wait: 700 }]],
  ["rutinas", [{ nav: { kind: "routines" } }, { wait: 600 }]],
  ["rutina", [{ nav: { kind: "routines", id: "ro1" } }, { wait: 700 }]],
  ["proyecto-tareas", [{ nav: { kind: "project", id: "cobranza", tab: "tasks" } }, { wait: 700 }]],
  ["proyecto-ruta", [{ nav: { kind: "project", id: "cobranza", tab: "route" } }, { wait: 700 }]],
  ["proyecto-rutinas", [{ nav: { kind: "project", id: "cobranza", tab: "routines" } }, { wait: 700 }]],
  ["proyecto-notas", [{ nav: { kind: "project", id: "cobranza", tab: "notes" } }, { wait: 700 }]],
  ["proyecto-historial", [{ nav: { kind: "project", id: "cobranza", tab: "history" } }, { wait: 700 }]],
  ["tarea", task()],
  ["tarea-resultados", task([{ click: [".run-tabs [role=tab]", "Resultados"] }, { wait: 700 }])],
  ["nuevo-proyecto", [{ nav: { kind: "new-project", focus: "open" } }, { wait: 700 }]],
  ["paleta", [{ nav: { kind: "home" } }, { wait: 400 }, { key: ["k", 4] }, { wait: 500 }]],
  ["dialogo-salir", [{ nav: { kind: "home" } }, { wait: 400 }, { eval: "window.__emit({ kind: 'quitRequested', active: 3 })" }, { wait: 400 }]],
];
// Variantes con paneles (900 y 1280): menú en íconos, orilla derecha cerrada, vista previa abierta.
const VARIANTS = [
  ["inicio·riel", { side: false, now: true }, ROUTES[0][1]],
  ["inicio·sin-ahora", { side: true, now: false }, ROUTES[0][1]],
  ["proyecto-tareas·riel", { side: false, now: true }, ROUTES.find(([n]) => n === "proyecto-tareas")[1]],
  ["tarea·riel", { side: false, now: true }, task()],
  ["tarea·sin-contexto", { side: true, now: false }, task()],
  ["tarea·vista-imagen", { side: true, now: true }, task(openCard("boceto-panel|\\.png"))],
  ["tarea·vista-md", { side: true, now: true }, task(openCard("resumen-para-la-junta"))],
  ["tarea·vista-html", { side: true, now: true }, task(openCard("informe-conciliacion"))],
  ["tarea·vista-office", { side: true, now: true }, task(openCard("presentacion-junta"))],
  ["tarea·vista-html·riel", { side: false, now: true }, task(openCard("informe-conciliacion"))],
];
const SIZES = [[900, 560], [1024, 640], [1280, 820], [1440, 900], [1920, 1080]];

async function run(steps) {
  for (const s of steps) {
    try {
      await step(s);
    } catch (e) {
      console.log(`   (paso ${JSON.stringify(s).slice(0, 80)} falló: ${String(e).slice(0, 120)})`);
    }
  }
}
async function step(s) {
  {
    if (s.nav) await nav(s.nav);
    if (s.wait) await sleep(s.wait);
    if (s.click) {
      const ok = await click(...s.click);
      if (!ok) console.log(`   (no encontré ${s.click.join(" / ")})`);
    }
    if (s.key) await key(...s.key);
    if (s.eval) await js(s.eval);
  }
}

const results = [];
async function audit(name, w, h) {
  const r = await js("window.auditarResponsivo()");
  const errs = await js("(window.__errs || []).splice(0)");
  const route = await js("import('/src/nav.ts').then(m => JSON.stringify(m.currentRoute()))");
  results.push({ escenario: name, tam: `${w}x${h}`, ruta: route, errores: errs, ...r });
  const n = r.hallazgos.length;
  console.log(`${name.padEnd(26)} ${`${w}x${h}`.padEnd(10)} ${String(n).padStart(3)} hallazgos${errs.length ? `  · errores: ${errs.slice(0, 2).join(" | ").slice(0, 160)}` : ""}`);
  if (SHOTS) {
    const shot = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(OUT, `${name}__${w}x${h}.png`), Buffer.from(shot.data, "base64"));
  }
}

// Sondear un escenario: `--sondear <escenario> --tam 900x560 --js "<expresión>"` (para buscar la causa de un hallazgo).
const PROBE = opt("--sondear", null);
if (PROBE) {
  const [w, h] = opt("--tam", "1280x820").split("x").map(Number);
  const v = VARIANTS.find(([n]) => n === PROBE);
  const r = ROUTES.find(([n]) => n === PROBE);
  await load(w, h, v ? v[1] : { side: true, now: true });
  await run(v ? v[2] : r[1]);
  console.log(JSON.stringify(await js(opt("--js", "window.auditarResponsivo()")), null, 1));
  if (SHOTS) writeFileSync(join(OUT, `${PROBE}__${w}x${h}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  process.exit(0);
}

const want = (name) => !ONLY || new RegExp(ONLY).test(name);
for (const [w, h] of SIZES) {
  await load(w, h);
  for (const [name, steps] of ROUTES) {
    if (!want(name)) continue;
    // La paleta y el diálogo quedan encima: se cierran recargando.
    await run(steps);
    await audit(name, w, h);
    if (name === "paleta" || name === "dialogo-salir") await load(w, h);
  }
  if (!ONLY || ROUTES.some(([n]) => want(n))) {
    // Primera vez: sin modelos, en su propia carga.
    if (want("bienvenida")) {
      await load(w, h, { side: true, now: true }, { welcome: true });
      await nav({ kind: "welcome" });
      await sleep(900);
      await audit("bienvenida", w, h);
    }
  }
  if (w === 900 || w === 1280) {
    for (const [name, panels, steps] of VARIANTS) {
      if (!want(name)) continue;
      await load(w, h, panels);
      await run(steps);
      await audit(name, w, h);
    }
  }
}
writeFileSync(join(OUT, "hallazgos.json"), JSON.stringify(results, null, 1));
console.log(`\n${results.length} vistas · ${results.reduce((n, r) => n + r.hallazgos.length, 0)} hallazgos → ${join(OUT, "hallazgos.json")}`);
ws.close();
process.exit(0);
