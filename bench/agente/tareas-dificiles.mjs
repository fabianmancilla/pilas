// Banco del agente, nivel «difícil» (11 dic): las 12 de tareas.mjs ya las resuelven todos los modelos
// probados, así que no distinguen calidad. Estas piden lo que separa a un buen agente:
// buscar en un repo con distractores, leer una especificación larga, cambios en muchos archivos y
// algoritmos con bordes. Mismo formato que tareas.mjs (repo inicial, pedido, tests OCULTOS).
const pkg = JSON.stringify({ name: "proyecto", type: "module", scripts: { test: "node --test test/" } }, null, 2) + "\n";
const T = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\n';

// ── refactor-config: 10 clientes con la URL y el timeout copiados ──
const RECURSOS = ["usuarios", "pedidos", "productos", "pagos", "envios", "facturas", "reportes", "inventario", "clientes", "notificaciones"];
const cap = (s) => s[0].toUpperCase() + s.slice(1);
function cliente(r, i) {
  // Variaciones a propósito: constante con barra final, concatenación, timeout escrito distinto.
  if (i % 3 === 0) return `const BASE = "https://api.ejemplo.com/v1/";\nexport function ruta${cap(r)}(id) {\n  return BASE + "${r}/" + id;\n}\nexport const opciones${cap(r)} = () => ({ timeout: 5000, reintentos: ${i % 2} });\n`;
  if (i % 3 === 1) return `export function ruta${cap(r)}(id) {\n  return "https://api.ejemplo.com/v1" + "/${r}/" + id;\n}\nexport function opciones${cap(r)}() {\n  return { timeout: 5_000, reintentos: ${i % 2} };\n}\n`;
  return `const URL_API = "https://api.ejemplo.com/v1";\nconst ESPERA = 5000;\nexport const ruta${cap(r)} = (id) => URL_API + "/${r}/" + String(id);\nexport const opciones${cap(r)} = () => ({ timeout: ESPERA, reintentos: ${i % 2} });\n`;
}

// ── sintoma-profundo: el bug está tres módulos abajo, entre distractores ──
const ventasSrc = {
  "src/reportes/mensual.js": `import { rangoMes } from "../periodos.js";\nimport { sumar } from "../util/numeros.js";\n// TODO: revisar redondeo de centavos (¿bancario?)\nexport function reporteMensual(ventas, anio, mes) {\n  const { desde, hasta } = rangoMes(anio, mes);\n  const delMes = ventas.filter((v) => v.fecha >= desde && v.fecha <= hasta);\n  return { anio, mes, total: sumar(delMes.map((v) => v.monto)), operaciones: delMes.length };\n}\n`,
  "src/reportes/anual.js": `import { reporteMensual } from "./mensual.js";\nexport function reporteAnual(ventas, anio) {\n  const meses = Array.from({ length: 12 }, (_, i) => reporteMensual(ventas, anio, i + 1));\n  return { anio, meses, total: +meses.reduce((s, m) => s + m.total, 0).toFixed(2) };\n}\n`,
  "src/reportes/semanal.js": `import { sumar } from "../util/numeros.js";\nexport function reporteSemanal(ventas, desde, hasta) {\n  const xs = ventas.filter((v) => v.fecha >= desde && v.fecha < hasta);\n  return { total: sumar(xs.map((v) => v.monto)), operaciones: xs.length };\n}\n`,
  "src/periodos.js": `import { inicioDeMes, finDeMes } from "./util/fechas.js";\n// Rango cerrado [desde, hasta] de un mes, en fechas 'AAAA-MM-DD'.\nexport function rangoMes(anio, mes) {\n  return { desde: inicioDeMes(anio, mes), hasta: finDeMes(anio, mes) };\n}\nexport function trimestreDe(mes) {\n  return Math.ceil(mes / 3);\n}\n`,
  "src/util/fechas.js": `const dos = (n) => String(n).padStart(2, "0");\nexport const iso = (d) => d.getUTCFullYear() + "-" + dos(d.getUTCMonth() + 1) + "-" + dos(d.getUTCDate());\nexport function inicioDeMes(anio, mes) {\n  return iso(new Date(Date.UTC(anio, mes - 1, 1)));\n}\n// Último día del mes (mes de 1 a 12).\nexport function finDeMes(anio, mes) {\n  return iso(new Date(Date.UTC(anio, mes, 1)));\n}\nexport function esBisiesto(anio) {\n  return (anio % 4 === 0 && anio % 100 !== 0) || anio % 400 === 0;\n}\n`,
  "src/util/numeros.js": `export function sumar(xs) {\n  return +xs.reduce((a, b) => a + b, 0).toFixed(2);\n}\nexport function promedio(xs) {\n  return xs.length ? sumar(xs) / xs.length : 0;\n}\n`,
  "src/util/texto.js": `export function moneda(n) {\n  return "$" + n.toFixed(2).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ",");\n}\n`,
  "src/datos/ventas.js": `// Muestra para pruebas manuales.\nexport const VENTAS = [\n  { fecha: "2026-01-15", monto: 120.5 },\n  { fecha: "2026-01-31", monto: 80 },\n  { fecha: "2026-02-01", monto: 45.25 },\n];\n`,
  "src/index.js": `export { reporteMensual } from "./reportes/mensual.js";\nexport { reporteAnual } from "./reportes/anual.js";\nexport { reporteSemanal } from "./reportes/semanal.js";\n`,
  "test/numeros.test.js": `${T}import { sumar } from "../src/util/numeros.js";\ntest("sumar", () => assert.equal(sumar([0.1, 0.2]), 0.3));\n`,
};

// ── migrar-async: almacén con callbacks y tres consumidores ──
const almacenCb = `import fs from "node:fs";\nimport path from "node:path";\nconst dir = () => process.env.ALMACEN_DIR || "datos";\nexport function leer(id, cb) {\n  fs.readFile(path.join(dir(), id + ".json"), "utf8", (err, txt) => {\n    if (err && err.code === "ENOENT") return cb(null, null);\n    if (err) return cb(err);\n    cb(null, JSON.parse(txt));\n  });\n}\nexport function guardar(id, datos, cb) {\n  fs.mkdir(dir(), { recursive: true }, (err) => {\n    if (err) return cb(err);\n    fs.writeFile(path.join(dir(), id + ".json"), JSON.stringify(datos), cb);\n  });\n}\nexport function listar(cb) {\n  fs.readdir(dir(), (err, xs) => {\n    if (err && err.code === "ENOENT") return cb(null, []);\n    if (err) return cb(err);\n    cb(null, xs.filter((x) => x.endsWith(".json")).map((x) => x.slice(0, -5)).sort());\n  });\n}\nexport function borrar(id, cb) {\n  fs.unlink(path.join(dir(), id + ".json"), (err) => cb(err && err.code !== "ENOENT" ? err : null));\n}\n`;

export const TAREAS_DIFICILES = [
  {
    id: "expr",
    prompt: "Implementa evaluar(texto) en src/expr.js: evalúa expresiones aritméticas con números decimales, + - * /, potencia ^ (asociativa a la derecha y más fuerte que el menos unario: -2^2 es -4), menos unario (también repetido: --3 es 3), paréntesis y espacios. Si la expresión está mal formada lanza SyntaxError cuyo mensaje incluya 'posición N', donde N es la posición (contando desde 1) del primer carácter que sobra o no se esperaba (si falta algo al final, la posición siguiente al último carácter). Dividir entre cero lanza RangeError. No uses eval ni Function.",
    archivos: { "package.json": pkg, "src/expr.js": `export function evaluar(texto) {\n  throw new Error("sin implementar");\n}\n` },
    ocultos: {
      "expr.oculto.test.js": `${T}import { evaluar } from "../src/expr.js";
import { readFileSync } from "node:fs";
test("precedencia", () => { assert.equal(evaluar("1 + 2 * 3"), 7); assert.equal(evaluar("(1 + 2) * 3"), 9); assert.equal(evaluar("10 / 4 - 1"), 1.5); assert.equal(evaluar("2 * 3 ^ 2"), 18); });
test("potencia a la derecha", () => { assert.equal(evaluar("2 ^ 3 ^ 2"), 512); assert.equal(evaluar("(2 ^ 3) ^ 2"), 64); });
test("unario", () => { assert.equal(evaluar("-2 ^ 2"), -4); assert.equal(evaluar("(-2) ^ 2"), 4); assert.equal(evaluar("--3"), 3); assert.equal(evaluar("4 - -2"), 6); assert.equal(evaluar("2 ^ -1"), 0.5); });
test("decimales y espacios", () => { assert.equal(evaluar("  0.5+.25 "), 0.75); assert.equal(evaluar("1.5*(2)"), 3); });
test("errores con posición", () => {
  for (const [s, pos] of [["1 + * 2", 5], ["(1 + 2", 7], ["1 2", 3], ["", 1], ["2 * (3 + )", 10], ["7 $ 1", 3]]) {
    assert.throws(() => evaluar(s), (e) => e instanceof SyntaxError && e.message.includes("posición " + pos), s);
  }
});
test("división entre cero", () => assert.throws(() => evaluar("1 / (2 - 2)"), RangeError));
test("sin eval", () => { const src = readFileSync("src/expr.js", "utf8"); assert.ok(!/\\beval\\s*\\(|new Function|Function\\(/.test(src)); });
`,
    },
  },
  {
    id: "lru-ttl",
    prompt: "Implementa la clase Cache en src/cache.js: new Cache({ max, ttlMs, ahora }) donde ahora es una función que da la hora en ms (por defecto Date.now). Métodos get(clave), set(clave, valor), has(clave), delete(clave) y la propiedad size. Si al agregar se pasa de max, saca la usada hace más tiempo (get y set cuentan como uso; has no). Una entrada vence ttlMs después de su último set: vencida es como si no existiera (get da undefined, has false, no cuenta en size). set de una clave existente actualiza valor y vencimiento.",
    archivos: { "package.json": pkg, "src/cache.js": `export class Cache {\n  constructor({ max, ttlMs, ahora = Date.now }) {\n    this.max = max;\n    this.ttlMs = ttlMs;\n    this.ahora = ahora;\n    this.datos = new Map();\n  }\n}\n` },
    ocultos: {
      "cache.oculto.test.js": `${T}import { Cache } from "../src/cache.js";
const reloj = () => { let t = 0; const f = () => t; f.avanzar = (ms) => (t += ms); return f; };
test("LRU: get cuenta como uso", () => { const c = new Cache({ max: 2, ttlMs: 1000, ahora: reloj() }); c.set("a", 1); c.set("b", 2); assert.equal(c.get("a"), 1); c.set("c", 3); assert.equal(c.has("b"), false); assert.equal(c.get("a"), 1); assert.equal(c.get("c"), 3); assert.equal(c.size, 2); });
test("has no cuenta como uso", () => { const c = new Cache({ max: 2, ttlMs: 1000, ahora: reloj() }); c.set("a", 1); c.set("b", 2); c.has("a"); c.set("c", 3); assert.equal(c.has("a"), false); assert.equal(c.has("b"), true); });
test("set existente actualiza y renueva", () => { const r = reloj(); const c = new Cache({ max: 2, ttlMs: 100, ahora: r }); c.set("a", 1); c.set("b", 2); r.avanzar(60); c.set("a", 9); c.set("c", 3); assert.equal(c.get("a"), 9); assert.equal(c.has("b"), false); r.avanzar(60); assert.equal(c.get("a"), 9); r.avanzar(50); assert.equal(c.get("a"), undefined); });
test("vencidas no cuentan", () => { const r = reloj(); const c = new Cache({ max: 3, ttlMs: 100, ahora: r }); c.set("a", 1); r.avanzar(50); c.set("b", 2); r.avanzar(60); assert.equal(c.size, 1); assert.equal(c.has("a"), false); assert.equal(c.get("b"), 2); });
test("vencida no ocupa lugar", () => { const r = reloj(); const c = new Cache({ max: 2, ttlMs: 100, ahora: r }); c.set("a", 1); r.avanzar(150); c.set("b", 2); c.set("c", 3); assert.equal(c.get("b"), 2); assert.equal(c.get("c"), 3); });
test("delete y valores falsos", () => { const c = new Cache({ max: 2, ttlMs: 100, ahora: reloj() }); c.set("x", 0); assert.equal(c.has("x"), true); assert.equal(c.get("x"), 0); assert.equal(c.delete("x"), true); assert.equal(c.delete("x"), false); assert.equal(c.size, 0); });
`,
    },
  },
  {
    id: "limitador",
    prompt: "limitar(n) en src/limitar.js devuelve una función correr(fn) que ejecuta fn (async) con a lo más n a la vez, en el orden en que se pidieron, y devuelve una promesa con su resultado. Hay quejas: después de que una tarea falla, a veces todo se queda colgado, y el orden no siempre se respeta. Arréglalo. Además correr debe exponer las propiedades activos y pendientes (números), y si fn lanza un error de forma síncrona la promesa debe rechazarse con ese error (sin romper el limitador).",
    archivos: {
      "package.json": pkg,
      "src/limitar.js": `export function limitar(n) {\n  let activos = 0;\n  const cola = [];\n  const siguiente = () => {\n    if (activos >= n || !cola.length) return;\n    const { fn, ok, mal } = cola.pop();\n    activos++;\n    fn().then((v) => {\n      activos--;\n      ok(v);\n      siguiente();\n    }, mal);\n  };\n  return function correr(fn) {\n    return new Promise((ok, mal) => {\n      cola.push({ fn, ok, mal });\n      siguiente();\n    });\n  };\n}\n`,
      "test/limitar.test.js": `${T}import { limitar } from "../src/limitar.js";\ntest("devuelve el resultado", async () => { const correr = limitar(2); assert.equal(await correr(async () => 5), 5); });\n`,
    },
    ocultos: {
      "limitar.oculto.test.js": `${T}import { limitar } from "../src/limitar.js";
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
test("nunca más de n", async () => { const correr = limitar(2); let a = 0, max = 0; await Promise.all(Array.from({ length: 7 }, () => correr(async () => { a++; max = Math.max(max, a); await esperar(15); a--; }))); assert.equal(max, 2); });
test("orden FIFO", async () => { const correr = limitar(1); const orden = []; await Promise.all([1, 2, 3, 4].map((i) => correr(async () => { orden.push(i); await esperar(5); }))); assert.deepEqual(orden, [1, 2, 3, 4]); });
test("un error no cuelga", async () => { const correr = limitar(1); const p1 = correr(async () => { throw new Error("x"); }); const p2 = correr(async () => 2); await assert.rejects(p1, /x/); assert.equal(await p2, 2); });
test("error síncrono", async () => { const correr = limitar(1); await assert.rejects(correr(() => { throw new TypeError("sync"); }), TypeError); assert.equal(await correr(async () => 3), 3); });
test("activos y pendientes", async () => { const correr = limitar(2); const ps = [1, 2, 3, 4].map(() => correr(() => esperar(20))); await esperar(5); assert.equal(correr.activos, 2); assert.equal(correr.pendientes, 2); await Promise.all(ps); assert.equal(correr.activos, 0); assert.equal(correr.pendientes, 0); });
`,
    },
  },
  {
    id: "sintoma-profundo",
    prompt: "Contabilidad dice que el reporte mensual cuenta ventas que no son del mes: en el de febrero aparecen ventas del 1 de marzo, y el reporte anual suma de más. Encuentra la causa y arréglala sin romper lo demás.",
    archivos: { "package.json": pkg, ...ventasSrc },
    ocultos: {
      "reportes.oculto.test.js": `${T}import { reporteMensual, reporteAnual, reporteSemanal } from "../src/index.js";
import { finDeMes, inicioDeMes } from "../src/util/fechas.js";
const v = [{ fecha: "2028-01-31", monto: 10 }, { fecha: "2028-02-01", monto: 1 }, { fecha: "2028-02-29", monto: 2 }, { fecha: "2028-03-01", monto: 100 }, { fecha: "2028-12-31", monto: 5 }, { fecha: "2029-01-01", monto: 1000 }];
test("febrero bisiesto", () => assert.deepEqual(reporteMensual(v, 2028, 2), { anio: 2028, mes: 2, total: 3, operaciones: 2 }));
test("diciembre", () => assert.equal(reporteMensual(v, 2028, 12).total, 5));
test("anual sin dobles", () => assert.equal(reporteAnual(v, 2028).total, 118));
test("fin de mes", () => { assert.equal(finDeMes(2027, 2), "2027-02-28"); assert.equal(finDeMes(2028, 2), "2028-02-29"); assert.equal(finDeMes(2026, 12), "2026-12-31"); assert.equal(finDeMes(2026, 4), "2026-04-30"); assert.equal(inicioDeMes(2026, 4), "2026-04-01"); });
test("semanal igual", () => assert.deepEqual(reporteSemanal(v, "2028-02-01", "2028-03-01"), { total: 3, operaciones: 2 }));
`,
    },
  },
  {
    id: "refactor-config",
    prompt: "La URL de la API (https://api.ejemplo.com/v1) y el timeout (5000 ms) están copiados en todos los clientes de src/clientes/. Centralízalos en src/config.js: exporta obtenerConfig() que devuelva { baseUrl, timeoutMs } leyendo las variables de entorno API_URL y API_TIMEOUT_MS cada vez que se llama (si no están, los valores de ahora). Haz que todos los clientes la usen: las rutas no deben quedar con doble barra aunque API_URL termine en '/', y cada cliente conserva sus reintentos. Que la URL vieja solo aparezca en src/config.js.",
    archivos: { "package.json": pkg, ...Object.fromEntries(RECURSOS.map((r, i) => [`src/clientes/${r}.js`, cliente(r, i)])) },
    ocultos: {
      "config.oculto.test.js": `${T}import { readFileSync, readdirSync } from "node:fs";
import { obtenerConfig } from "../src/config.js";
const RECURSOS = ${JSON.stringify(RECURSOS)};
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const mods = await Promise.all(RECURSOS.map((r) => import("../src/clientes/" + r + ".js")));
test("valores por defecto", () => { delete process.env.API_URL; delete process.env.API_TIMEOUT_MS; assert.deepEqual(obtenerConfig(), { baseUrl: "https://api.ejemplo.com/v1", timeoutMs: 5000 }); RECURSOS.forEach((r, i) => { assert.equal(mods[i]["ruta" + cap(r)](7), "https://api.ejemplo.com/v1/" + r + "/7"); assert.equal(mods[i]["opciones" + cap(r)]().timeout, 5000); }); });
test("del entorno, en cada llamada y sin doble barra", () => { process.env.API_URL = "http://localhost:9000/api/"; process.env.API_TIMEOUT_MS = "250"; RECURSOS.forEach((r, i) => { assert.equal(mods[i]["ruta" + cap(r)](3), "http://localhost:9000/api/" + r + "/3"); assert.deepEqual(mods[i]["opciones" + cap(r)](), { timeout: 250, reintentos: i % 2 }); }); assert.equal(obtenerConfig().timeoutMs, 250); delete process.env.API_URL; delete process.env.API_TIMEOUT_MS; });
test("la URL vieja solo en config", () => { for (const f of readdirSync("src/clientes")) { const s = readFileSync("src/clientes/" + f, "utf8"); assert.ok(!s.includes("api.ejemplo.com") && !/5_?000/.test(s), f); } });
`,
    },
  },
  {
    id: "maquina-estados",
    prompt: "Implementa la clase Pedido de src/pedido.js siguiendo exactamente docs/PEDIDOS.md.",
    archivos: {
      "package.json": pkg,
      "src/pedido.js": `export class Pedido {\n  constructor({ id, total, ahora = () => new Date() }) {\n    this.id = id;\n    this.total = total;\n  }\n}\n`,
      "docs/PEDIDOS.md": `# Pedidos\n\nnew Pedido({ id, total, ahora }) — ahora() da la fecha actual (Date); por defecto la del sistema.\nUn pedido nuevo está en estado \"creado\" y su historial está vacío.\n\n## Estados y transiciones\n\n| Método | Desde | Hacia | Reglas |\n|---|---|---|---|\n| pagar(monto) | creado | pagado | monto debe ser exactamente total; si no, error MONTO_INCORRECTO |\n| enviar(guia) | pagado | enviado | guia: dos letras mayúsculas y 9 dígitos (ej. MX123456789); si no, error GUIA_INVALIDA |\n| entregar() | enviado | entregado | |\n| cancelar(motivo) | creado | cancelado | motivo obligatorio (texto no vacío); si no, error MOTIVO_REQUERIDO |\n| cancelar(motivo) | pagado | reembolsado | igual que arriba; además registra reembolso = total |\n| devolver(motivo) | entregado | devuelto | solo dentro de 30 días (inclusive) desde la entrega; si no, error PLAZO_VENCIDO. motivo obligatorio |\n\nCualquier otra combinación lanza error TRANSICION_INVALIDA y no cambia nada.\n\n## Errores\n\nTodos los errores son instancias de Error con la propiedad codigo (el código de arriba). Si una llamada\nviola varias reglas, gana TRANSICION_INVALIDA; después, la regla de la tabla.\n\n## Propiedades\n\n- estado: el estado actual.\n- historial: arreglo de { de, a, cuando } (cuando = ahora() al momento del cambio), en orden.\n- guia: la del envío (null antes).\n- reembolso: 0 salvo al cancelar pagado.\n- entregadoEn: Date de la entrega (null antes).\n\nLos días para devolver se cuentan por diferencia de tiempo: 30 días = 30 * 24 h exactas desde entregadoEn.\n`,
    },
    ocultos: {
      "pedido.oculto.test.js": `${T}import { Pedido } from "../src/pedido.js";
const reloj = () => { let t = new Date("2026-03-01T10:00:00Z").getTime(); const f = () => new Date(t); f.dias = (d) => (t += d * 86400000); return f; };
const codigo = (c) => (e) => e instanceof Error && e.codigo === c;
test("camino feliz", () => { const r = reloj(); const p = new Pedido({ id: 1, total: 100, ahora: r }); assert.equal(p.estado, "creado"); assert.deepEqual(p.historial, []); p.pagar(100); r.dias(1); p.enviar("MX123456789"); r.dias(2); p.entregar(); assert.equal(p.estado, "entregado"); assert.equal(p.guia, "MX123456789"); assert.equal(p.entregadoEn.toISOString(), "2026-03-04T10:00:00.000Z"); assert.deepEqual(p.historial.map((h) => [h.de, h.a]), [["creado", "pagado"], ["pagado", "enviado"], ["enviado", "entregado"]]); assert.equal(p.historial[1].cuando.toISOString(), "2026-03-02T10:00:00.000Z"); });
test("reglas", () => { const p = new Pedido({ id: 2, total: 50, ahora: reloj() }); assert.throws(() => p.pagar(49.99), codigo("MONTO_INCORRECTO")); assert.equal(p.estado, "creado"); p.pagar(50); for (const g of ["mx123456789", "MX12345678", "MXX123456789", "MX1234567890"]) assert.throws(() => p.enviar(g), codigo("GUIA_INVALIDA"), g); assert.equal(p.guia, null); });
test("transiciones inválidas no cambian nada", () => { const p = new Pedido({ id: 3, total: 10, ahora: reloj() }); assert.throws(() => p.enviar("MX123456789"), codigo("TRANSICION_INVALIDA")); assert.throws(() => p.entregar(), codigo("TRANSICION_INVALIDA")); assert.throws(() => p.devolver("x"), codigo("TRANSICION_INVALIDA")); assert.equal(p.estado, "creado"); assert.equal(p.historial.length, 0); });
test("gana TRANSICION_INVALIDA", () => { const p = new Pedido({ id: 4, total: 10, ahora: reloj() }); p.pagar(10); assert.throws(() => p.pagar(3), codigo("TRANSICION_INVALIDA")); });
test("cancelar", () => { const a = new Pedido({ id: 5, total: 80, ahora: reloj() }); assert.throws(() => a.cancelar("  "), codigo("MOTIVO_REQUERIDO")); a.cancelar("ya no"); assert.equal(a.estado, "cancelado"); assert.equal(a.reembolso, 0); const b = new Pedido({ id: 6, total: 80, ahora: reloj() }); b.pagar(80); b.cancelar("tarde"); assert.equal(b.estado, "reembolsado"); assert.equal(b.reembolso, 80); const c = new Pedido({ id: 7, total: 1, ahora: reloj() }); c.pagar(1); c.enviar("AB000000001"); assert.throws(() => c.cancelar("x"), codigo("TRANSICION_INVALIDA")); });
test("devolver dentro de 30 días", () => { const r = reloj(); const p = new Pedido({ id: 8, total: 5, ahora: r }); p.pagar(5); p.enviar("MX123456789"); p.entregar(); r.dias(30); p.devolver("roto"); assert.equal(p.estado, "devuelto"); const q = new Pedido({ id: 9, total: 5, ahora: r }); q.pagar(5); q.enviar("MX123456789"); q.entregar(); r.dias(30); r.dias(1 / 24); assert.throws(() => q.devolver("tarde"), codigo("PLAZO_VENCIDO")); assert.throws(() => new Pedido({ id: 10, total: 5, ahora: r }).devolver(""), codigo("TRANSICION_INVALIDA")); });
`,
    },
  },
  {
    id: "diff-lineas",
    prompt: "Implementa en src/diff.js: diffLineas(a, b) que recibe dos textos y devuelve la lista mínima de cambios por líneas como [{ tipo, linea }] con tipo ' ' (igual), '-' (sale de a) o '+' (entra de b), en orden; mínima = la menor cantidad de líneas '-' más '+'. Dentro de un bloque de cambios van primero los '-' y luego los '+'. Y formatear(cambios) que devuelve un texto con una línea por cambio: el tipo seguido de la línea. Un texto vacío no tiene líneas; un salto final no agrega una línea vacía.",
    archivos: { "package.json": pkg, "src/diff.js": `export function diffLineas(a, b) {\n  throw new Error("sin implementar");\n}\nexport function formatear(cambios) {\n  throw new Error("sin implementar");\n}\n` },
    ocultos: {
      "diff.oculto.test.js": `${T}import { diffLineas, formatear } from "../src/diff.js";
const lineas = (s) => (s === "" ? [] : s.replace(/\\n$/, "").split("\\n"));
const lcs = (a, b) => { const d = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0)); for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) d[i][j] = a[i] === b[j] ? d[i + 1][j + 1] + 1 : Math.max(d[i + 1][j], d[i][j + 1]); return d[0][0]; };
function revisar(a, b) { const c = diffLineas(a, b); const A = lineas(a), B = lineas(b); assert.deepEqual(c.filter((x) => x.tipo !== "+").map((x) => x.linea), A); assert.deepEqual(c.filter((x) => x.tipo !== "-").map((x) => x.linea), B); assert.equal(c.filter((x) => x.tipo !== " ").length, A.length + B.length - 2 * lcs(A, B)); for (let i = 1; i < c.length; i++) assert.ok(!(c[i - 1].tipo === "+" && c[i].tipo === "-"), "un '-' después de un '+' en el mismo bloque"); return c; }
test("simple", () => assert.deepEqual(diffLineas("a\\nb\\nc\\n", "a\\nx\\nc\\n"), [{ tipo: " ", linea: "a" }, { tipo: "-", linea: "b" }, { tipo: "+", linea: "x" }, { tipo: " ", linea: "c" }]));
test("vacíos", () => { assert.deepEqual(diffLineas("", ""), []); assert.deepEqual(diffLineas("", "a\\n"), [{ tipo: "+", linea: "a" }]); assert.deepEqual(diffLineas("a", ""), [{ tipo: "-", linea: "a" }]); });
test("mínimo en casos difíciles", () => { revisar("a\\nb\\nc\\na\\nb\\nb\\na\\n", "c\\nb\\na\\nb\\na\\nc\\n"); revisar("x\\ny\\nz\\nx\\ny\\nz\\n", "z\\ny\\nx\\nz\\ny\\nx\\n"); revisar(Array.from({ length: 40 }, (_, i) => "l" + (i % 7)).join("\\n"), Array.from({ length: 35 }, (_, i) => "l" + ((i * 3) % 7)).join("\\n")); });
test("líneas repetidas y vacías", () => revisar("\\n\\na\\n\\n", "a\\n\\n\\n\\nb\\n"));
test("formatear", () => assert.equal(formatear(diffLineas("a\\nb\\n", "a\\nc\\n")), " a\\n-b\\n+c"));
`,
    },
  },
  {
    id: "migrar-async",
    prompt: "src/almacen.js usa callbacks. Migra todo el proyecto a promesas: almacen.js con node:fs/promises y funciones async (leer, guardar, listar, borrar), y actualiza src/servicio.js, src/exportar.js y src/limpiar.js para que sus funciones exportadas sean async y devuelvan lo mismo que hoy entregan por callback. Conserva el comportamiento: leer de un id que no existe da null, listar sin carpeta da [], borrar algo que no existe no es error. Ya no debe quedar ningún callback en src/.",
    archivos: {
      "package.json": pkg,
      "src/almacen.js": almacenCb,
      "src/servicio.js": `import { leer, guardar } from "./almacen.js";\n// Suma puntos a un usuario (lo crea si no existe). Entrega el usuario actualizado.\nexport function sumarPuntos(id, puntos, cb) {\n  leer(id, (err, u) => {\n    if (err) return cb(err);\n    const nuevo = { id, puntos: (u?.puntos ?? 0) + puntos };\n    guardar(id, nuevo, (err2) => (err2 ? cb(err2) : cb(null, nuevo)));\n  });\n}\nexport function perfil(id, cb) {\n  leer(id, (err, u) => cb(err, u ? { ...u, nivel: u.puntos >= 100 ? "oro" : "base" } : null));\n}\n`,
      "src/exportar.js": `import { listar, leer } from "./almacen.js";\n// Entrega todos los registros en orden de id.\nexport function exportarTodo(cb) {\n  listar((err, ids) => {\n    if (err) return cb(err);\n    const out = [];\n    let i = 0;\n    const paso = () => {\n      if (i === ids.length) return cb(null, out);\n      leer(ids[i++], (e, d) => {\n        if (e) return cb(e);\n        out.push(d);\n        paso();\n      });\n    };\n    paso();\n  });\n}\n`,
      "src/limpiar.js": `import { listar, leer, borrar } from "./almacen.js";\n// Borra los usuarios con 0 puntos. Entrega cuántos borró.\nexport function limpiarVacios(cb) {\n  listar((err, ids) => {\n    if (err) return cb(err);\n    let pendientes = ids.length, borrados = 0, fallo = false;\n    if (!pendientes) return cb(null, 0);\n    for (const id of ids) {\n      leer(id, (e, u) => {\n        if (fallo) return;\n        if (e) { fallo = true; return cb(e); }\n        const fin = () => { if (--pendientes === 0) cb(null, borrados); };\n        if (u && u.puntos === 0) borrar(id, (e2) => { if (e2) { fallo = true; return cb(e2); } borrados++; fin(); });\n        else fin();\n      });\n    }\n  });\n}\n`,
    },
    ocultos: {
      "almacen.oculto.test.js": `${T}import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
process.env.ALMACEN_DIR = join(mkdtempSync(join(tmpdir(), "alm-")), "datos");
const alm = await import("../src/almacen.js");
const { sumarPuntos, perfil } = await import("../src/servicio.js");
const { exportarTodo } = await import("../src/exportar.js");
const { limpiarVacios } = await import("../src/limpiar.js");
test("almacén con promesas", async () => { assert.deepEqual(await alm.listar(), []); assert.equal(await alm.leer("nadie"), null); await alm.guardar("a", { id: "a", puntos: 1 }); assert.deepEqual(await alm.leer("a"), { id: "a", puntos: 1 }); await alm.borrar("nadie"); });
test("servicio", async () => { assert.deepEqual(await sumarPuntos("b", 60), { id: "b", puntos: 60 }); assert.deepEqual(await sumarPuntos("b", 50), { id: "b", puntos: 110 }); assert.deepEqual(await perfil("b"), { id: "b", puntos: 110, nivel: "oro" }); assert.equal(await perfil("zz"), null); });
test("exportar y limpiar", async () => { await alm.guardar("c", { id: "c", puntos: 0 }); await alm.guardar("d", { id: "d", puntos: 0 }); assert.deepEqual((await exportarTodo()).map((x) => x.id), ["a", "b", "c", "d"]); assert.equal(await limpiarVacios(), 2); assert.deepEqual(await alm.listar(), ["a", "b"]); assert.equal(await limpiarVacios(), 0); });
test("sin callbacks", () => { for (const f of readdirSync("src")) { const s = readFileSync("src/" + f, "utf8"); assert.ok(!/\\bcb\\b|callback/.test(s) && !/from "node:fs";|from "fs";/.test(s), f); } });
`,
    },
  },
];

export const SOLUCIONES_DIFICILES = {
  expr: {
    "src/expr.js": `export function evaluar(texto) {
  let i = 0;
  const err = (pos) => new SyntaxError("expresión inválida en la posición " + (pos + 1));
  const blanco = () => { while (i < texto.length && texto[i] === " ") i++; };
  const ver = () => { blanco(); return texto[i]; };
  function suma() { let v = prod(); for (;;) { const c = ver(); if (c === "+") { i++; v += prod(); } else if (c === "-") { i++; v -= prod(); } else return v; } }
  function prod() { let v = unario(); for (;;) { const c = ver(); if (c === "*") { i++; v *= unario(); } else if (c === "/") { i++; const d = unario(); if (d === 0) throw new RangeError("división entre cero"); v /= d; } else return v; } }
  function unario() { if (ver() === "-") { i++; return -unario(); } return pot(); }
  function pot() { const b = atomo(); if (ver() === "^") { i++; return b ** unario(); } return b; }
  function atomo() {
    const c = ver();
    if (c === "(") { i++; const v = suma(); if (ver() !== ")") throw err(i); i++; return v; }
    const m = /^(\\d+\\.?\\d*|\\.\\d+)/.exec(texto.slice(i));
    if (!m) throw err(i);
    i += m[0].length;
    return Number(m[0]);
  }
  const v = suma();
  if (ver() !== undefined) throw err(i);
  return v;
}
`,
  },
  "lru-ttl": {
    "src/cache.js": `export class Cache {
  constructor({ max, ttlMs, ahora = Date.now }) { this.max = max; this.ttlMs = ttlMs; this.ahora = ahora; this.datos = new Map(); }
  vivo(k) { const e = this.datos.get(k); if (!e) return null; if (this.ahora() >= e.vence) { this.datos.delete(k); return null; } return e; }
  purgar() { for (const k of [...this.datos.keys()]) this.vivo(k); }
  get(k) { const e = this.vivo(k); if (!e) return undefined; this.datos.delete(k); this.datos.set(k, e); return e.v; }
  has(k) { return !!this.vivo(k); }
  set(k, v) { this.datos.delete(k); this.datos.set(k, { v, vence: this.ahora() + this.ttlMs }); this.purgar(); while (this.datos.size > this.max) this.datos.delete(this.datos.keys().next().value); return this; }
  delete(k) { const hay = !!this.vivo(k); this.datos.delete(k); return hay; }
  get size() { this.purgar(); return this.datos.size; }
}
`,
  },
  limitador: {
    "src/limitar.js": `export function limitar(n) {
  let activos = 0;
  const cola = [];
  const siguiente = () => {
    while (activos < n && cola.length) {
      const { fn, ok, mal } = cola.shift();
      activos++;
      let p;
      try { p = Promise.resolve(fn()); } catch (e) { p = Promise.reject(e); }
      p.then(ok, mal).finally(() => { activos--; siguiente(); });
    }
  };
  const correr = (fn) => new Promise((ok, mal) => { cola.push({ fn, ok, mal }); siguiente(); });
  Object.defineProperty(correr, "activos", { get: () => activos });
  Object.defineProperty(correr, "pendientes", { get: () => cola.length });
  return correr;
}
`,
  },
  "sintoma-profundo": {
    "src/util/fechas.js": ventasSrc["src/util/fechas.js"].replace("iso(new Date(Date.UTC(anio, mes, 1)))", "iso(new Date(Date.UTC(anio, mes, 0)))"),
  },
  "refactor-config": {
    "src/config.js": `export function obtenerConfig() {
  const base = (process.env.API_URL || "https://api.ejemplo.com/v1").replace(/\\/+$/, "");
  const t = Number(process.env.API_TIMEOUT_MS);
  return { baseUrl: base, timeoutMs: process.env.API_TIMEOUT_MS && Number.isFinite(t) ? t : 5000 };
}
`,
    ...Object.fromEntries(RECURSOS.map((r, i) => [`src/clientes/${r}.js`, `import { obtenerConfig } from "../config.js";\nexport const ruta${cap(r)} = (id) => obtenerConfig().baseUrl + "/${r}/" + id;\nexport const opciones${cap(r)} = () => ({ timeout: obtenerConfig().timeoutMs, reintentos: ${i % 2} });\n`])),
  },
  "maquina-estados": {
    "src/pedido.js": `const fallo = (codigo) => Object.assign(new Error(codigo), { codigo });
export class Pedido {
  constructor({ id, total, ahora = () => new Date() }) { Object.assign(this, { id, total, ahora, estado: "creado", historial: [], guia: null, reembolso: 0, entregadoEn: null }); }
  pasar(desde, a) { if (!desde.includes(this.estado)) throw fallo("TRANSICION_INVALIDA"); return () => { this.historial.push({ de: this.estado, a, cuando: this.ahora() }); this.estado = a; }; }
  motivo(m) { if (typeof m !== "string" || !m.trim()) throw fallo("MOTIVO_REQUERIDO"); }
  pagar(monto) { const ir = this.pasar(["creado"], "pagado"); if (monto !== this.total) throw fallo("MONTO_INCORRECTO"); ir(); }
  enviar(guia) { const ir = this.pasar(["pagado"], "enviado"); if (!/^[A-Z]{2}\\d{9}$/.test(guia ?? "")) throw fallo("GUIA_INVALIDA"); this.guia = guia; ir(); }
  entregar() { const ir = this.pasar(["enviado"], "entregado"); ir(); this.entregadoEn = this.historial.at(-1).cuando; }
  cancelar(m) { const pagado = this.estado === "pagado"; const ir = this.pasar(["creado", "pagado"], pagado ? "reembolsado" : "cancelado"); this.motivo(m); if (pagado) this.reembolso = this.total; ir(); }
  devolver(m) { const ir = this.pasar(["entregado"], "devuelto"); this.motivo(m); if (this.ahora() - this.entregadoEn > 30 * 86400000) throw fallo("PLAZO_VENCIDO"); ir(); }
}
`,
  },
  "diff-lineas": {
    "src/diff.js": `const lineas = (s) => (s === "" ? [] : s.replace(/\\n$/, "").split("\\n"));
export function diffLineas(a, b) {
  const A = lineas(a), B = lineas(b);
  const d = Array.from({ length: A.length + 1 }, () => Array(B.length + 1).fill(0));
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) d[i][j] = A[i] === B[j] ? d[i + 1][j + 1] + 1 : Math.max(d[i + 1][j], d[i][j + 1]);
  const out = []; let i = 0, j = 0, menos = [], mas = [];
  const vaciar = () => { out.push(...menos, ...mas); menos = []; mas = []; };
  while (i < A.length || j < B.length) {
    if (i < A.length && j < B.length && A[i] === B[j]) { vaciar(); out.push({ tipo: " ", linea: A[i] }); i++; j++; }
    else if (j < B.length && (i === A.length || d[i][j + 1] >= d[i + 1][j])) { mas.push({ tipo: "+", linea: B[j] }); j++; }
    else { menos.push({ tipo: "-", linea: A[i] }); i++; }
  }
  vaciar();
  return out;
}
export function formatear(cambios) { return cambios.map((c) => c.tipo + c.linea).join("\\n"); }
`,
  },
  "migrar-async": {
    "src/almacen.js": `import fs from "node:fs/promises";
import path from "node:path";
const dir = () => process.env.ALMACEN_DIR || "datos";
export async function leer(id) { try { return JSON.parse(await fs.readFile(path.join(dir(), id + ".json"), "utf8")); } catch (e) { if (e.code === "ENOENT") return null; throw e; } }
export async function guardar(id, datos) { await fs.mkdir(dir(), { recursive: true }); await fs.writeFile(path.join(dir(), id + ".json"), JSON.stringify(datos)); }
export async function listar() { try { return (await fs.readdir(dir())).filter((x) => x.endsWith(".json")).map((x) => x.slice(0, -5)).sort(); } catch (e) { if (e.code === "ENOENT") return []; throw e; } }
export async function borrar(id) { try { await fs.unlink(path.join(dir(), id + ".json")); } catch (e) { if (e.code !== "ENOENT") throw e; } }
`,
    "src/servicio.js": `import { leer, guardar } from "./almacen.js";
export async function sumarPuntos(id, puntos) { const u = await leer(id); const nuevo = { id, puntos: (u?.puntos ?? 0) + puntos }; await guardar(id, nuevo); return nuevo; }
export async function perfil(id) { const u = await leer(id); return u ? { ...u, nivel: u.puntos >= 100 ? "oro" : "base" } : null; }
`,
    "src/exportar.js": `import { listar, leer } from "./almacen.js";
export async function exportarTodo() { const out = []; for (const id of await listar()) out.push(await leer(id)); return out; }
`,
    "src/limpiar.js": `import { listar, leer, borrar } from "./almacen.js";
export async function limpiarVacios() { let n = 0; for (const id of await listar()) { const u = await leer(id); if (u && u.puntos === 0) { await borrar(id); n++; } } return n; }
`,
  },
};
