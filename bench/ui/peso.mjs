// Lo que pesa la ventana: lo que pide al abrir (sumado y de verdad), lo que suma cada vista que va aparte y todo lo que viaja en el
// ejecutable.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { alAbrir, pide } from "../../vite.config.ts";
import { compila, sirve } from "./banco.mjs";
import { reparte } from "./ventana.mjs";

const suma = (archivos, ext) => archivos.filter(([f]) => f.endsWith(ext)).reduce((n, [, kb]) => n + kb, 0);
/** Como lo empotra Tauri: cada archivo por su cuenta, con brotli 9. */
const comprimido = (b) => brotliCompressSync(b, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: b.length } }).length / 1000;

/** Lo que la ventana pide de verdad en su primer segundo. La suma solo ve lo que se importa sin esperar: no un `import()` suelto ni un
 *  `<script>` de `public/`. Se corta 400 ms antes de que App.tsx traiga las demás vistas. */
async function pedido(raiz) {
  const [r] = await reparte(await sirve(raiz), "chrome", 1, [raiz], async (v) => {
    await v.abre();
    return v.js(() => {
      const hasta = performance.getEntriesByType("paint").at(-1).startTime + 800;
      return performance.getEntriesByType("resource").filter((e) => e.startTime < hasta).map((e) => [new URL(e.name).pathname.slice(1), e.decodedBodySize / 1000]);
    });
  });
  if (r.falla) throw new Error(r.falla);
  return r.filter(([f]) => !/^(pagina|rust|datos)\.js$/.test(f)); // los pone el banco
}

export async function peso({ raiz, limite }) {
  let abre, vistas;
  const dir = await compila(raiz, {
    name: "pesa",
    generateBundle: {
      order: "post",
      handler(_, todo) {
        const ya = alAbrir(todo);
        abre = [...ya];
        // Lo que ya vino al abrir no se vuelve a pedir. El trozo que solo traía CSS ya no está: Vite deja la pura hoja.
        const aparte = [...new Set(abre.flatMap(([f]) => todo[f].dynamicImports ?? []))].filter((f) => todo[f] && !ya.has(f));
        vistas = aparte.map((f) => [basename(todo[f].facadeModuleId ?? f).replace(/\.\w+$/, ""), [...pide(todo, [f])].filter(([g]) => !ya.has(g))]);
      },
    },
  });
  const deVerdad = await pedido(raiz);
  const todo = readdirSync(dir, { recursive: true }).filter((f) => statSync(join(dir, f)).isFile()).map((f) => [f, comprimido(readFileSync(join(dir, f)))]);
  const letras = todo.filter(([f]) => f.endsWith(".woff2")).map(([f]) => [f, statSync(join(dir, f)).size / 1000]);
  const lista = (archivos) => archivos.sort((a, b) => b[1] - a[1]).map(([f, kb]) => `  ${kb.toFixed(1).padStart(8)}  ${f}`);
  return {
    cifras: [
      ["JS al abrir", suma(abre, ".js"), limite.js, "KB"],
      ["CSS al abrir", suma(abre, ".css"), limite.css, "KB"],
      ["JS y CSS que de verdad pide en su primer segundo", [suma(deVerdad, ".js"), suma(deVerdad, ".css")], [limite.js, limite.css], "KB"],
      ["letras", suma(letras, ""), limite.letras, "KB"],
      ["todo, como viaja (brotli 9)", suma(todo, ""), limite.todo, "KB"],
      ...vistas.filter(([n]) => limite.vistas[n]).map(([n, a]) => [`+ ${n}, su JS y su CSS`, [suma(a, ".js"), suma(a, ".css")], limite.vistas[n], "KB"]),
    ],
    detalle: ["Al abrir (KB sin comprimir)", ...lista(abre), "", "Lo que de verdad pide en su primer segundo", ...lista(deVerdad), ...vistas.flatMap(([n, a]) => ["", `${n}, además`, ...lista(a)]), "", "Todo (KB con brotli 9)", ...lista(todo)],
  };
}
