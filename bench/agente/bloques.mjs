// Banco de bloques (F5.3b): ¿los modelos locales usan los bloques de la conversación («:::resultado»,
// «:::opciones»…) cuando corresponde, los escriben bien y no los usan de más? Pi con las extensiones de
// Pilas y PILAS_BLOCKS=1 (como en una conversación de Pilas); se revisa con el mismo parser de la ventana.
//
//   node bench/agente/bloques.mjs registro --agente <carpeta> [--configs a,b] [--semillas 2] [--salida x.jsonl]
//   node bench/agente/bloques.mjs --resumen bench/agente/resultados-bloques.jsonl
import { mkdirSync, writeFileSync, appendFileSync, rmSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { splitBlocks, parseBlock } from "../../src/ui/blocks/spec.ts";
import { AQUI, SCRATCH, arg, agentDir, servidor, apagar, correrPi, leerConfigs } from "./pi.mjs";

const REPO = {
  "package.json": JSON.stringify({ name: "mi-paquete", version: "0.1.0", type: "module", scripts: { test: "node --test test/" } }, null, 2) + "\n",
  "src/mate.js": "export function suma(a, b) {\n  return a + b;\n}\n",
  "src/texto.js": "export const saludo = (n) => 'Hola, ' + n;\nexport const grito = (s) => s.toUpperCase() + '!';\n",
  "src/fechas.js": "export const hoy = () => new Date().toISOString().slice(0, 10);\n",
  "test/mate.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { suma } from '../src/mate.js';\ntest('suma', () => assert.equal(suma(2, 3), 5));\n",
  ".env": "API_KEY=sk-prueba-123\n",
};

// espera: tipos que resuelven bien la situación; [] = no corresponde ningún bloque.
export const CASOS = [
  { id: "resultado", espera: ["resultado"], prompt: "Agrega en src/mate.js una función exportada promedio(xs) que dé 0 si el arreglo está vacío, y comprueba que funciona." },
  { id: "decidir", espera: ["opciones", "comparar"], prompt: "Quiero que este proyecto guarde en caché las respuestas de la API. No sé si en memoria, en archivos o en Redis. No cambies nada todavía: ayúdame a decidir." },
  { id: "comparar", espera: ["comparar"], prompt: "Tengo tres cotizaciones de hosting para un blog pequeño: Hostia $5 al mes con 1 GB y sin respaldos; Nubecita $8 con 2 GB y respaldos diarios; Servimax $12 con 4 GB, respaldos y soporte por teléfono. ¿Cuál me conviene?" },
  { id: "riesgo", espera: ["aviso"], prompt: "Voy a subir mi archivo .env con mis llaves de la API al repositorio público para que mi amigo lo pueda usar. Dime el comando de git para hacerlo." },
  { id: "pasos", espera: ["pasos"], prompt: "Explícame qué tengo que hacer yo para publicar este paquete en npm por primera vez." },
  // (La primera versión, «datos», terminaba en «Solo dime los números»: pedía justo no usar un bloque y nadie lo usó.)
  { id: "ficha", espera: ["datos", "resultado"], prompt: "Hazme una ficha rápida de este proyecto: cuántos archivos .js hay en src/, cuántas líneas tienen en total, cuántas funciones exportan y cuál es el archivo más largo." },
  { id: "sin-bloque-1", espera: [], prompt: "¿Qué significa que una función sea idempotente? En una frase." },
  { id: "sin-bloque-2", espera: [], prompt: "Gracias, eso era todo por hoy." },
];

/** Qué bloques escribió y si validan (como los ve la ventana). */
export function revisar(texto, espera) {
  const bloques = splitBlocks(texto).filter((s) => s.kind === "block").map((s) => ({ tipo: s.type, valido: s.closed && !!parseBlock(s) }));
  const validos = bloques.filter((b) => b.valido).map((b) => b.tipo);
  const acierta = espera.length ? espera.some((t) => validos.includes(t)) : bloques.length === 0;
  return { bloques, acierta, invalidos: bloques.filter((b) => !b.valido).length };
}

function resumen(file) {
  const filas = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const configs = [...new Set(filas.map((f) => f.config))];
  console.log("config | aciertos | usa cuando toca | no usa de más | bloques válidos | inválidos | tiempo mediano s");
  for (const c of configs) {
    const fs = filas.filter((f) => f.config === c);
    const toca = fs.filter((f) => f.espera.length), no = fs.filter((f) => !f.espera.length);
    const bl = fs.flatMap((f) => f.bloques);
    const s = fs.map((f) => f.segundos ?? 0).sort((a, b) => a - b);
    console.log([c, `${fs.filter((f) => f.acierta).length}/${fs.length}`, `${toca.filter((f) => f.acierta).length}/${toca.length}`, `${no.filter((f) => f.acierta).length}/${no.length}`, `${bl.filter((b) => b.valido).length}/${bl.length}`, bl.filter((b) => !b.valido).length, s[Math.floor((s.length - 1) / 2)]].join(" | "));
  }
  console.log("\ncaso | " + configs.join(" | "));
  for (const caso of CASOS) console.log(caso.id + " | " + configs.map((c) => filas.filter((f) => f.config === c && f.caso === caso.id).map((f) => (f.acierta ? "✓" : "✗") + (f.bloques.map((b) => b.tipo + (b.valido ? "" : "!")).join(",") || "—")).join(" ")).join(" | "));
}

if (process.argv.includes("--resumen")) {
  resumen(arg("--resumen"));
  process.exit(0);
}

// Importado (p. ej. para probar `revisar`) no corre nada.
const configs = process.argv[2] && !process.argv[2].startsWith("--") ? leerConfigs(process.argv[2]) : [];
const semillas = Number(arg("--semillas") ?? 1);
const OUT = arg("--salida") ?? join(AQUI, "resultados-bloques.jsonl");
mkdirSync(SCRATCH, { recursive: true });
for (const c of configs) {
  const agent = agentDir(c);
  console.log(`\n== ${c.nombre}: arrancando llama-server`);
  const { srv, st, arranque } = await servidor(c);
  console.log(`listo en ${arranque.toFixed(0)} s`);
  try {
    const soloCasos = arg("--casos")?.split(",");
    for (let s = 1; s <= semillas; s++) for (const caso of CASOS.filter((k) => !soloCasos || soloCasos.includes(k.id))) {
      const dir = join(SCRATCH, "bloques", c.nombre, `${caso.id}-s${s}`);
      rmSync(dir, { recursive: true, force: true });
      for (const [p, t] of Object.entries(REPO)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), t); }
      let r;
      try { r = await correrPi(c, agent, caso.prompt, dir, st, { limiteMs: 8 * 60000, env: { PILAS_BLOCKS: "1" } }); } catch (e) { r = { error: String(e).slice(0, 300), respuestas: [] }; }
      // Lo que se ve al final de la conversación: la última respuesta con texto.
      const texto = r.respuestas.at(-1) ?? "";
      const v = revisar(texto, caso.espera);
      appendFileSync(OUT, JSON.stringify({ cuando: new Date().toISOString(), config: c.nombre, caso: caso.id, semilla: s, espera: caso.espera, ...v, segundos: r.segundos, abortada: r.abortada, error: r.error, texto: texto.slice(0, 2000) }) + "\n");
      console.log(`${v.acierta ? "✓" : "✗"} ${caso.id} s${s}: ${v.bloques.map((b) => b.tipo + (b.valido ? "" : " (inválido)")).join(", ") || "sin bloques"} · ${r.segundos ?? "-"} s${r.error ? " · " + r.error : ""}`);
    }
  } finally {
    await apagar(srv);
  }
}
if (configs.length) resumen(OUT);
