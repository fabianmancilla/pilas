#!/usr/bin/env node
/**
 * Abre una página en un navegador sin ventana y saca capturas (skill «ver-pantalla»). Sin dependencias: habla con
 * Chrome, Edge, Brave o Chromium por su protocolo de depuración, con un perfil temporal: nunca toca el del usuario.
 *
 *   node captura.mjs <url o archivo.html> [--out carpeta] [--size 1280x800,390x844] [--scale 2] [--full]
 *                    [--wait 500] [--dark] [--plan pasos.json] [--timeout 60]
 *
 * `pasos.json`: [{"click":"selector"},{"type":"texto"},{"wait":300},{"eval":"js"},{"shot":"nombre"}]
 * Imprime un JSON: capturas, errores de la consola, peticiones que fallaron y lo que se desborda a lo ancho.
 * Salida 1 si no se pudo abrir la página o un paso falló.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const opts = { out: ".", size: "1280x800", scale: "2", wait: "500", timeout: "60" };
let target = "";
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--full" || a === "--dark" || a === "--help") opts[a.slice(2)] = true;
  else if (a.startsWith("--")) opts[a.slice(2)] = argv[++i];
  else target = a;
}
const fail = (msg) => {
  console.log(JSON.stringify({ error: msg }));
  process.exit(1);
};
if (opts.help || !target) {
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0].replace(/^#!.*\n\/\*\*\n/, "").replace(/^ \* ?/gm, ""));
  process.exit(target || opts.help ? 0 : 1);
}

function address(t) {
  if (/^(https?|file):\/\//i.test(t)) return t;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(t)) return `http://${t}`;
  if (existsSync(t)) return pathToFileURL(resolve(t)).href;
  const [path, ...query] = t.split("?"); // archivo.html?estado=vacio
  if (query.length && existsSync(path)) return `${pathToFileURL(resolve(path)).href}?${query.join("?")}`;
  return fail(`no existe el archivo ${t}`);
}

function browser() {
  if (process.env.PILAS_NAVEGADOR) return process.env.PILAS_NAVEGADOR;
  const found = [];
  if (process.platform === "darwin") {
    for (const root of ["/Applications", join(homedir(), "Applications")]) for (const app of ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"]) found.push(join(root, `${app}.app`, "Contents", "MacOS", app));
  } else if (process.platform === "win32") {
    for (const root of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean)) {
      for (const exe of ["Google\\Chrome\\Application\\chrome.exe", "Microsoft\\Edge\\Application\\msedge.exe", "BraveSoftware\\Brave-Browser\\Application\\brave.exe"]) found.push(join(root, exe));
    }
  } else {
    for (const dir of (process.env.PATH ?? "").split(delimiter)) for (const exe of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"]) found.push(join(dir, exe));
  }
  return found.find((p) => existsSync(p)) ?? fail("no encontré Chrome, Edge, Brave ni Chromium en esta computadora");
}

const url = address(target);
const sizes = String(opts.size).split(",").map((s) => {
  const m = /^(\d{2,5})x(\d{2,5})$/.exec(s.trim());
  return m ? { width: Number(m[1]), height: Number(m[2]) } : fail(`tamaño inválido «${s}»: usa ANCHOxALTO, por ejemplo 1280x800`);
});
let plan = [];
if (opts.plan) {
  try {
    plan = JSON.parse(readFileSync(opts.plan, "utf8"));
  } catch (e) {
    fail(`no pude leer ${opts.plan}: ${e.message}`);
  }
}
const out = resolve(opts.out);
mkdirSync(out, { recursive: true });

const exe = browser(); // antes que la carpeta: si no hay ninguno, no deja una vacía
const profile = mkdtempSync(join(tmpdir(), "pilas-pantalla-"));
const chrome = spawn(exe, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--hide-scrollbars", "--mute-audio", "--allow-file-access-from-files", "about:blank"], { stdio: "ignore", windowsHide: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ended = false;
/** Pide al navegador que se cierre; se pone al conectarse con él. */
let close = () => {};
async function finish(code, report) {
  if (ended) return;
  ended = true;
  console.log(JSON.stringify(report, null, 1));
  // Por las buenas y, si no, a la fuerza. Sus procesos hijos pueden seguir escribiendo un momento en el perfil (y
  // Windows lo suelta tarde): se borra hasta que de verdad ya no esté.
  const gone = new Promise((r) => (chrome.exitCode !== null || chrome.signalCode || !chrome.pid ? r() : chrome.once("exit", r)));
  close();
  await Promise.race([gone, sleep(2000)]);
  chrome.kill("SIGKILL");
  for (let i = 0, calm = 0; i < 40 && calm < 3; i++) {
    try {
      rmSync(profile, { recursive: true, force: true });
    } catch {
      /* se intenta otra vez */
    }
    await sleep(100);
    calm = existsSync(profile) ? 0 : calm + 1;
  }
  process.exit(code);
}
chrome.on("error", (e) => finish(1, { error: `no pude abrir el navegador: ${e.message}` }));
setTimeout(() => finish(1, { error: `pasaron ${opts.timeout} s sin terminar`, url }), Number(opts.timeout) * 1000).unref();

async function connect() {
  const file = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 200 && !(existsSync(file) && readFileSync(file, "utf8").includes("\n")); i++) await sleep(50);
  if (!existsSync(file)) throw new Error("el navegador no respondió");
  const port = readFileSync(file, "utf8").split("\n")[0].trim();
  for (let i = 0; i < 50; i++) {
    const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page");
    if (page) return page.webSocketDebuggerUrl;
    await sleep(50);
  }
  throw new Error("el navegador no abrió una página");
}

const report = { url, shots: [], console: [], failed: [], overflow: [] };
try {
  const ws = new WebSocket(await connect());
  await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = () => no(new Error("no pude hablar con el navegador")))));
  let seq = 0;
  const waiting = new Map();
  const events = new Map();
  const send = (method, params = {}) => new Promise((ok, no) => (waiting.set(++seq, { ok, no }), ws.send(JSON.stringify({ id: seq, method, params }))));
  const next = (name) => new Promise((ok) => events.set(name, ok));
  const note = (list, text) => list.length < 20 && !list.includes(text) && list.push(text);
  const urls = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      return m.error ? w.no(new Error(m.error.message)) : w.ok(m.result);
    }
    const p = m.params;
    if (m.method === "Runtime.exceptionThrown") note(report.console, p.exceptionDetails.exception?.description?.split("\n")[0] ?? p.exceptionDetails.text);
    if (m.method === "Runtime.consoleAPICalled" && (p.type === "error" || p.type === "assert")) note(report.console, p.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300));
    if (m.method === "Network.requestWillBeSent") urls.set(p.requestId, p.request.url);
    if (m.method === "Network.responseReceived" && p.response.status >= 400) note(report.failed, `${p.response.status} ${p.response.url}`);
    if (m.method === "Network.loadingFailed" && !p.canceled) note(report.failed, `${p.errorText} ${urls.get(p.requestId) ?? ""}`.trim());
    if (m.method === "Page.javascriptDialogOpening") void send("Page.handleJavaScriptDialog", { accept: false });
    events.get(m.method)?.(p);
    events.delete(m.method);
  };
  close = () => void send("Browser.close").catch(() => {});
  for (const d of ["Page", "Runtime", "Network"]) await send(`${d}.enable`);
  if (opts.dark) await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split("\n")[0] ?? r.exceptionDetails.text);
    return r.result.value;
  };

  const shoot = async (name, size) => {
    const full = opts.full ? await js("({ w: innerWidth, h: Math.min(16000, Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)) })") : null;
    const { data } = await send("Page.captureScreenshot", { format: "png", ...(full ? { captureBeyondViewport: true, clip: { x: 0, y: 0, width: full.w, height: full.h, scale: 1 } } : {}) });
    const png = Buffer.from(data, "base64");
    const file = join(out, `${name.replace(/[^\p{L}\p{N}._-]+/gu, "-")}${sizes.length > 1 ? `-${size.width}` : ""}.png`);
    writeFileSync(file, png);
    report.shots.push({ file, width: png.readUInt32BE(16), height: png.readUInt32BE(20) });
  };
  const wide = `(() => { const w = document.documentElement.clientWidth; if (document.documentElement.scrollWidth <= w + 1) return [];
    return [...document.querySelectorAll("body *")].filter((e) => { const r = e.getBoundingClientRect(); return r.width && r.right > w + 1 && ![...e.children].some((c) => c.getBoundingClientRect().right > w + 1); })
      .slice(0, 5).map((e) => \`\${e.tagName.toLowerCase()}\${e.id ? "#" + e.id : ""}\${typeof e.className === "string" && e.className ? "." + e.className.trim().split(/\\s+/).join(".") : ""} se sale \${Math.round(e.getBoundingClientRect().right - w)} px\`); })()`;

  for (const size of sizes) {
    await send("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: Number(opts.scale) || 1, mobile: false });
    const loaded = next("Page.loadEventFired");
    const nav = await send("Page.navigate", { url });
    if (nav.errorText) throw new Error(`no se pudo abrir ${url}: ${nav.errorText}`);
    await loaded;
    await js("document.fonts.ready.then(() => true)");
    await sleep(Number(opts.wait));
    let shot = false;
    for (const [i, step] of plan.entries()) {
      try {
        if (step.click !== undefined) {
          const at = await js(`(() => { const e = document.querySelector(${JSON.stringify(step.click)}); if (!e) return null; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
          if (!at) throw new Error(`no hay nada con el selector ${step.click}`);
          for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...at, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
          await sleep(250);
        } else if (step.type !== undefined) await send("Input.insertText", { text: String(step.type) });
        else if (step.eval !== undefined) (report.values ??= []).push((await js(step.eval)) ?? null);
        else if (step.wait !== undefined) await sleep(Number(step.wait));
        else if (step.shot !== undefined) {
          await shoot(String(step.shot), size);
          shot = true;
        } else throw new Error(`no conozco ese paso: ${JSON.stringify(step)}`);
      } catch (e) {
        throw new Error(`paso ${i + 1}: ${e.message}`);
      }
    }
    if (!shot) await shoot("pantalla", size);
    for (const o of await js(wide)) note(report.overflow, sizes.length > 1 ? `a ${size.width}: ${o}` : o);
  }
  await finish(0, report);
} catch (e) {
  await finish(1, { error: e.message, ...report });
}
