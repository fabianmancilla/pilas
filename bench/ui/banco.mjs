// Lo que comparten las medidas: compilar la interfaz (la de este repo o la de otra copia), servirla y repartir los casos.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build, normalizePath } from "vite";

const AQUI = import.meta.dirname;
export const REPO = resolve(AQUI, "../..");
/** Todo lo que se genera: compilaciones, el programa de WebKit y el detalle de cada medida. Fuera de git. */
export const SALE = join(AQUI, ".work");
mkdirSync(SALE, { recursive: true });
export const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

/** Compila `raiz` (la carpeta que trae `src/`) con su configuración de Vite o, si no trae, con la de este repo. Regresa la carpeta: cada
 *  corrida la suya, por si hay varias a la vez, y se borra al terminar. */
export async function compila(raiz, complemento) {
  const suya = join(raiz, "vite.config.ts");
  const { default: config } = await import(pathToFileURL(existsSync(suya) ? suya : join(REPO, "vite.config.ts")).href);
  const c = config(), outDir = mkdtempSync(join(SALE, `${basename(raiz)}-`));
  process.on("exit", () => rmSync(outDir, { recursive: true, force: true }));
  await build({
    ...c, configFile: false, root: raiz, logLevel: "error", cacheDir: join(SALE, "vite"),
    // Sin el tope: aquí se mide aunque no quepa.
    plugins: [complemento, ...c.plugins.flat().filter((p) => p.name !== "presupuesto")],
    build: { ...c.build, outDir },
  });
  return outDir;
}

/** La entrada de siempre con una mano, `window.__banco`, para llevarla a cada pantalla sin buscar por dónde se llega. */
const conMano = (raiz) => {
  const piezas = {
    [normalizePath(join(raiz, "src/banco.js"))]: `import * as nav from "./nav"; import * as panels from "./ui/panels"; import * as look from "./ui/look"; import * as toast from "./ui/toast"; window.__banco = { nav, panels, look, toast }; import "./main";`,
    // Las páginas que hace el modelo llegan por un protocolo de Rust que aquí no existe: salen de datos.js.
    [normalizePath(join(raiz, "src/marco.js"))]: `import { createElement } from "react"; export const SafeFrame = ({ url, title, sandbox, style, frameRef, onLoad }) => createElement("iframe", { ref: frameRef, title, sandbox, style, onLoad, srcDoc: window.__pages?.[decodeURIComponent(String(url).split("?")[0].split("/").pop())] ?? "Vista previa" });`,
  };
  const [entrada, marco] = Object.keys(piezas);
  return {
    name: "banco",
    enforce: "pre",
    resolveId: (id) => (id === "/src/banco.js" ? entrada : /\/SafeFrame$/.test(id) ? marco : null),
    load: (id) => piezas[id],
    transformIndexHtml: { order: "pre", handler: (h) => h.replace("/src/main.tsx", "/src/banco.js") },
  };
};

const TIPOS = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
// Rust simulado (el del auditor de tamaños) y, encima, datos de largo normal. Van antes que la app.
const DATOS = { "/pagina.js": join(AQUI, "pagina.js"), "/rust.js": join(REPO, "scripts/ui/responsivo/mock.js"), "/datos.js": join(AQUI, "datos.js") };

let servida;
/** Compila `raiz` con la mano y la sirve en un puerto libre, solo para esta computadora. Una vez, aunque la pidan varias medidas. */
export const sirve = (raiz) => (servida ??= pon(raiz));
async function pon(raiz) {
  const dir = await compila(raiz, conMano(raiz));
  const html = readFileSync(join(dir, "index.html"), "utf8").replace("<head>", `<head>${Object.keys(DATOS).map((s) => `<script src="${s}"></script>`).join("")}`);
  const s = createServer((q, r) => {
    const { pathname } = new URL(q.url, "http://x"), f = DATOS[pathname] ?? join(dir, pathname);
    if (pathname !== "/" && !existsSync(f)) return r.writeHead(404).end();
    r.writeHead(200, { "Content-Type": TIPOS[pathname === "/" ? ".html" : extname(f)] ?? "application/octet-stream" }).end(pathname === "/" ? html : readFileSync(f));
  });
  await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
  s.unref();
  return `http://127.0.0.1:${s.address().port}/`;
}
