#!/usr/bin/env node
// Mide la interfaz de Pilas y dice si algo pasó de su límite (salida 1). Qué mide cada una, cuánto tarda y con qué se compara: LEEME.md.
//   node bench/ui/medir.mjs <peso|contraste|desbordes|teclas|movimiento|todo> [--raiz <carpeta con src/>] [--final] [--solo <texto>]
import { existsSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { REPO, SALE } from "./banco.mjs";
import { LIMITES } from "./limites.mjs";
import { casosVistos, MAC } from "./ventana.mjs";

const MEDIDAS = ["peso", "contraste", "desbordes", "teclas", "movimiento"];
const { values: op, positionals } = parseArgs({ allowPositionals: true, options: { raiz: { type: "string", default: REPO }, final: { type: "boolean" }, solo: { type: "string", default: "" } } });
const cuales = positionals[0] === "todo" ? MEDIDAS : MEDIDAS.filter((m) => m === positionals[0]);
const raiz = resolve(op.raiz);
if (!cuales.length || !existsSync(join(raiz, "src/main.tsx"))) {
  console.error(cuales.length ? `En ${raiz} no está src/main.tsx.` : `Uso: node bench/ui/medir.mjs <${MEDIDAS.join("|")}|todo> [--raiz <carpeta con src/>] [--final] [--solo <texto>]`);
  process.exit(2);
}

// Una cifra es [qué, cuánto, límite, unidad]; «cuánto» y «límite» pueden ser varios, en el mismo orden.
const varios = (x) => (x == null ? [] : [x].flat());
const di = (x) => varios(x).map((v) => v.toLocaleString("en-US", { maximumFractionDigits: 1 })).join(" y ");
const pasa = ([, v, tope]) => varios(tope).some((t, i) => varios(v)[i] > t);
async function corre(que) {
  const t0 = performance.now(), { [que]: mide } = await import(`./${que}.mjs`);
  const { cifras, detalle } = await mide({ raiz, solo: op.solo, limite: LIMITES[op.final ? "final" : "hoy"][que] });
  const largo = Math.max(...cifras.map((c) => c[0].length)), renglones = cifras.map((c) => `  ${c[0].padEnd(largo)}  ${`${di(c[1])} ${c[3] ?? ""}`.trim().padStart(14)}${c[2] == null ? "" : `   límite ${di(c[2])}`}${pasa(c) ? "  ← SE PASÓ" : ""}`);
  if (!MAC && !/peso|contraste/.test(que)) renglones.push("  Sin lo de WebKit: solo corre en Mac.");
  const archivo = join(SALE, `${que}-${basename(raiz)}.txt`);
  writeFileSync(archivo, [...renglones, "", ...detalle, ""].join("\n"));
  console.log(`${que} · ${raiz} · contra ${op.final ? "lo final" : "lo de hoy"} · ${Math.round((performance.now() - t0) / 1000)} s\n${renglones.join("\n")}\n  detalle: ${relative(process.cwd(), archivo)}\n`);
  return cifras.some(pasa);
}
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => process.exit(130)); // para que al cortarlo también se borre lo suyo
// Teclas y movimiento dependen de tiempos: cada una va sola. A las demás no les importa ir juntas.
const mal = [];
for (const juntas of [["peso", "contraste", "desbordes"], ["teclas"], ["movimiento"]]) mal.push(...(await Promise.all(juntas.filter((q) => cuales.includes(q)).map(corre))));
if (op.solo && !casosVistos) {
  console.error(`Con --solo «${op.solo}» no se midió nada.`);
  process.exit(2);
}
process.exit(mal.includes(true) ? 1 : 0);
