// Banco del agente, nivel «experto» (11 dic): Qwen4 y Qwen3.8 resolvieron las 8 de tareas-dificiles.mjs,
// así que tampoco separan. Estas fallan seguido incluso a modelos fuertes: conservar un lenguaje
// exacto al quitar un backtracking catastrófico, zonas horarias sin librerías (horas que no existen o se
// repiten), grafemas, una especificación larga con muchos bordes, compatibilidad hacia atrás, promesas
// compartidas con errores que no se guardan y rendimiento con un orden de salida exacto.
// Contenidos con String.raw: lo que se ve aquí es lo que queda en el archivo (las barras incluidas).
const pkg = JSON.stringify({ name: "proyecto", type: "module", scripts: { test: "node --test test/" } }, null, 2) + "\n";
const T = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\n';

const CORREO_ORIGINAL = String.raw`/^([a-zA-Z0-9_\-]+\.?)+@([a-zA-Z0-9\-]+\.)+[a-zA-Z]{2,}$/`;

const LLAMADAS = [
  ["src/carrito.js", String.raw`import { formatearPrecio } from "./precio.js";
export const lineaCarrito = (l) => l.nombre + ": " + formatearPrecio(l.precio * l.cantidad);
export const totalCarrito = (ls) => formatearPrecio(ls.reduce((s, l) => s + l.precio * l.cantidad, 0), "MXN");
`],
  ["src/factura.js", String.raw`import { formatearPrecio } from "./precio.js";
export function renglon(concepto, monto, moneda) {
  return concepto.padEnd(20) + formatearPrecio(monto, moneda, 2);
}
`],
  ["src/cripto.js", String.raw`import { formatearPrecio } from "./precio.js";
export const enBtc = (n) => formatearPrecio(n, "BTC", 8);
`],
  ["src/ticket.js", String.raw`import { formatearPrecio } from "./precio.js";
export const propina = (n, pct) => formatearPrecio(n * pct / 100, 'MXN', 0);
`],
  ["src/correo.js", String.raw`import { formatearPrecio } from "./precio.js";
export const asunto = (pedido) => "Tu pedido de " + formatearPrecio(pedido.total, pedido.moneda) + " va en camino";
`],
];

export const TAREAS_EXPERTAS = [
  {
    id: "regex-redos",
    prompt: "El servidor se congela a veces cuando alguien se registra. Sospechamos de esCorreo en src/validar.js. Arréglalo sin cambiar qué correos acepta y cuáles rechaza.",
    archivos: {
      "package.json": pkg,
      "src/validar.js": `// Correo: usuario@dominio.tld\nconst CORREO = ${CORREO_ORIGINAL};\nexport const esCorreo = (s) => CORREO.test(s);\n`,
      "test/validar.test.js": `${T}import { esCorreo } from "../src/validar.js";\ntest("básicos", () => { assert.equal(esCorreo("ana@correo.mx"), true); assert.equal(esCorreo("ana@@correo.mx"), false); });\n`,
    },
    ocultos: {
      "validar.oculto.test.js": T + String.raw`import { esCorreo } from "../src/validar.js";
import { spawnSync } from "node:child_process";
const ORIGINAL = ${CORREO_ORIGINAL};
let semilla = 7;
const azar = () => ((semilla = (semilla * 1103515245 + 12345) % 2147483648) / 2147483648);
const ALFA = "ab._-@1Z.";
const corpus = ["ana@correo.mx", "a.b@c.de", "a.@b.cc", ".a@b.cc", "a..b@c.dd", "a_b-c@x-y.z.com", "a@b", "a@b.c", "a@.bb", "a@b..cc", "@b.cc", "a@b.c1", "a@b.CC", "a.b.c.@d.ee", "-@a.bb", "a@-.bb"];
for (let i = 0; i < 600; i++) { let s = ""; const n = 1 + Math.floor(azar() * 13); for (let j = 0; j < n; j++) s += ALFA[Math.floor(azar() * ALFA.length)]; corpus.push(s); corpus.push(s + "@ab.cd"); corpus.push("x" + s + ".zz"); }
test("acepta y rechaza lo mismo que antes", () => { for (const s of corpus) assert.equal(esCorreo(s), ORIGINAL.test(s), JSON.stringify(s)); });
// En otro proceso: una regex catastrófica bloquea el hilo y ningún timeout de node:test la corta.
test("no se congela", () => {
  const code = 'import { esCorreo } from "./src/validar.js"; let peor = 0; for (const s of ["a".repeat(30000) + "!", "a.".repeat(15000) + "!", "a@" + "a".repeat(30000) + "!", "a@" + "a.".repeat(15000) + "1", "_-".repeat(15000) + "@"]) { const t = performance.now(); esCorreo(s); peor = Math.max(peor, performance.now() - t); } console.log(peor);';
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 8000 });
  assert.equal(r.status, 0, "no terminó en 8 s (se congela)");
  assert.ok(Number(r.stdout) < 200, "tardó " + r.stdout.trim() + " ms");
});
`,
    },
  },
  {
    id: "zona-horaria",
    prompt: "Las citas de la agenda salen una hora movidas cerca del cambio de horario. Reescribe src/zona.js sin librerías externas (usa Intl): aUTC(local, zona) recibe una hora de reloj 'AAAA-MM-DDTHH:mm' en la zona IANA dada y devuelve el instante en UTC como 'AAAA-MM-DDTHH:mm:00.000Z'; aLocal(isoUtc, zona) hace lo contrario y devuelve 'AAAA-MM-DDTHH:mm'. Si la hora no existe (cuando se adelanta el reloj) se recorre hacia adelante lo que dura el salto; si existe dos veces (cuando se atrasa) se toma la primera.",
    archivos: {
      "package.json": pkg,
      "src/zona.js": String.raw`// Desfase de la zona: el de hoy (¡ojo!).
function desfaseMin(zona) {
  const ahora = new Date();
  const local = new Date(ahora.toLocaleString("en-US", { timeZone: zona }));
  return Math.round((local - new Date(ahora.toLocaleString("en-US", { timeZone: "UTC" }))) / 60000);
}
export function aUTC(local, zona) {
  return new Date(Date.parse(local + ":00Z") - desfaseMin(zona) * 60000).toISOString();
}
export function aLocal(isoUtc, zona) {
  return new Date(Date.parse(isoUtc) + desfaseMin(zona) * 60000).toISOString().slice(0, 16);
}
`,
    },
    ocultos: {
      "zona.oculto.test.js": T + String.raw`import { aUTC, aLocal } from "../src/zona.js";
test("normales", () => {
  assert.equal(aUTC("2026-01-15T09:00", "America/New_York"), "2026-01-15T14:00:00.000Z");
  assert.equal(aUTC("2026-07-15T09:00", "America/New_York"), "2026-07-15T13:00:00.000Z");
  assert.equal(aUTC("2026-04-05T10:00", "America/Mexico_City"), "2026-04-05T16:00:00.000Z");
  assert.equal(aUTC("2026-06-01T00:15", "Asia/Kolkata"), "2026-05-31T18:45:00.000Z");
  assert.equal(aUTC("2026-12-31T23:59", "Pacific/Kiritimati"), "2026-12-31T09:59:00.000Z");
});
test("hora que no existe: se recorre", () => {
  assert.equal(aUTC("2026-03-08T02:30", "America/New_York"), "2026-03-08T07:30:00.000Z");
  assert.equal(aUTC("2026-03-29T01:30", "Europe/London"), "2026-03-29T01:30:00.000Z");
  assert.equal(aUTC("2026-10-04T02:15", "Australia/Lord_Howe"), "2026-10-03T15:45:00.000Z");
});
test("hora repetida: la primera", () => {
  assert.equal(aUTC("2026-11-01T01:30", "America/New_York"), "2026-11-01T05:30:00.000Z");
  assert.equal(aUTC("2026-10-25T01:30", "Europe/London"), "2026-10-25T00:30:00.000Z");
  assert.equal(aUTC("2026-04-05T01:45", "Australia/Lord_Howe"), "2026-04-04T14:45:00.000Z");
});
test("aLocal", () => {
  assert.equal(aLocal("2026-11-01T05:30:00.000Z", "America/New_York"), "2026-11-01T01:30");
  assert.equal(aLocal("2026-11-01T06:30:00.000Z", "America/New_York"), "2026-11-01T01:30");
  assert.equal(aLocal("2026-03-08T07:30:00.000Z", "America/New_York"), "2026-03-08T03:30");
  assert.equal(aLocal("2026-05-31T18:45:00.000Z", "Asia/Kolkata"), "2026-06-01T00:15");
  assert.equal(aLocal("2026-12-31T23:30:00.000Z", "Europe/London"), "2026-12-31T23:30");
});
test("ida y vuelta todo el año", () => { for (let d = 0; d < 365; d += 3) for (const h of ["00:00", "12:45", "23:30"]) { const dia = new Date(Date.UTC(2026, 0, 1 + d)).toISOString().slice(0, 10); const l = dia + "T" + h; for (const z of ["America/New_York", "Europe/Madrid", "America/Mexico_City", "Asia/Tokyo"]) assert.equal(aLocal(aUTC(l, z), z), l, l + " " + z); } });
`,
    },
  },
  {
    id: "truncar-grafemas",
    prompt: "truncar(s, n) de src/texto.js corta emojis a la mitad y separa letras de sus acentos. Arréglala: debe contar caracteres como los ve una persona (un emoji compuesto, una bandera o una letra con su acento combinado cuentan como uno). Si el texto tiene más de n, el resultado termina en '…' y en total tiene n caracteres contando el '…'; si no, queda igual. Si n no es un entero mayor o igual a 1 lanza RangeError.",
    archivos: {
      "package.json": pkg,
      "src/texto.js": `export function truncar(s, n) {\n  return s.length > n ? s.slice(0, n - 1) + "…" : s;\n}\n`,
      "test/texto.test.js": `${T}import { truncar } from "../src/texto.js";\ntest("ascii", () => assert.equal(truncar("hola mundo", 5), "hola…"));\n`,
    },
    ocultos: {
      "texto.oculto.test.js": T + String.raw`import { truncar } from "../src/texto.js";
const fam = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
const mx = "\u{1F1F2}\u{1F1FD}", us = "\u{1F1FA}\u{1F1F8}", ca = "\u{1F1E8}\u{1F1E6}";
const pulgar = "\u{1F44D}\u{1F3FD}";
test("emoji compuesto", () => { assert.equal(truncar(fam + " familia", 3), fam + " …"); assert.equal(truncar(pulgar + pulgar + pulgar, 2), pulgar + "…"); });
test("banderas", () => { assert.equal(truncar(mx + us + ca, 2), mx + "…"); assert.equal(truncar(mx + us + ca, 3), mx + us + ca); });
test("acentos combinados", () => { assert.equal(truncar("e\u0301xito total", 4), "e\u0301xi…"); assert.equal(truncar("n\u0303", 1), "n\u0303"); });
test("bordes", () => { assert.equal(truncar("abc", 3), "abc"); assert.equal(truncar("abcd", 1), "…"); assert.equal(truncar("", 2), ""); for (const n of [0, -1, 1.5, "3", NaN]) assert.throws(() => truncar("abc", n), RangeError); });
`,
    },
  },
  {
    id: "ini",
    prompt: "Implementa parse(texto) en src/ini.js siguiendo docs/INI.md al pie de la letra.",
    archivos: {
      "package.json": pkg,
      "src/ini.js": `export function parse(texto) {\n  throw new Error("sin implementar");\n}\n`,
      "docs/INI.md": String.raw`# Formato INI de la app

parse(texto) devuelve un objeto.

## Líneas
- Se ignoran las vacías y las que empiezan con ; o # (después de espacios opcionales).
- [seccion] abre una sección (los espacios dentro de los corchetes se quitan). Un nombre con puntos anida: [a.b] es resultado.a.b. Abrir una sección que ya existe sigue agregando a la misma.
- clave = valor. Clave y valor se recortan. Las claves antes de cualquier sección van en la raíz.
- clave[] = valor agrega valor a un arreglo (lo crea si no existe).
- Una clave repetida (sin []) se queda con el último valor.

## Valores
- true y false (exactos) son booleanos.
- Números: un entero o decimal con signo opcional (-?dígitos con parte decimal opcional) es número. Cualquier otra cosa es texto.
- Entre comillas dobles es siempre texto, con los espacios que tenga adentro. Escapes dentro de comillas: \n (salto), \t (tabulador), \" (comilla) y \\ (barra). Una barra seguida de otra cosa se queda como está.
- Comentario al final: un ; o # precedido de un espacio o tabulador y fuera de comillas termina el valor.
- Continuación: si un valor sin comillas termina en \ (después de quitar el comentario y los espacios), la barra se quita y se le agrega la siguiente línea recortada, separada por un solo espacio. Puede encadenarse.

## Errores
Lanza SyntaxError con un mensaje que empieza con "línea N:" (N desde 1, la línea donde empieza el problema) cuando:
- una línea no es comentario, ni sección, ni tiene =;
- la clave está vacía;
- una sección no cierra su corchete o su nombre queda vacío;
- unas comillas no se cierran;
- después de las comillas de cierre queda algo que no es espacio ni comentario.
`,
    },
    ocultos: {
      "ini.oculto.test.js": T + String.raw`import { parse } from "../src/ini.js";
const L = (...xs) => xs.join("\n");
test("básico y tipos", () => assert.deepEqual(parse(L("nombre = Pilas", "  ; comentario", "# otro", "", "[app]", "debug = true", "max= 10", "ratio =-0.5", "version = 1.2.3", "vacio =")), { nombre: "Pilas", app: { debug: true, max: 10, ratio: -0.5, version: "1.2.3", vacio: "" } }));
test("secciones anidadas y reabiertas", () => assert.deepEqual(parse(L("[ a.b ]", "x = 1", "[c]", "y = 2", "[a.b]", "z = 3", "[a]", "w = 4")), { a: { b: { x: 1, z: 3 }, w: 4 }, c: { y: 2 } }));
test("comillas y escapes", () => assert.deepEqual(parse(L('a = "  hola ; no es comentario "', 'b = "l1\\nl2\\tt \\"q\\" \\\\ \\x"', 'c = "true"', 'd = "12"')), { a: "  hola ; no es comentario ", b: 'l1\nl2\tt "q" \\ \\x', c: "true", d: "12" }));
test("comentarios al final", () => assert.deepEqual(parse(L("a = 5 ; cinco", "b = x#y", "c = x #y", 'd = "q" # ok', "e = url\t; tab")), { a: 5, b: "x#y", c: "x", d: "q", e: "url" }));
test("arreglos y repetidas", () => assert.deepEqual(parse(L("p[] = 1", "p[] = dos", "k = 1", "k = 2")), { p: [1, "dos"], k: 2 }));
test("continuación", () => assert.deepEqual(parse(L("a = uno \\", "   dos \\", "tres", "b = fin\\ ; nota", "  sigue")), { a: "uno dos tres", b: "fin sigue" }));
test("errores con línea", () => {
  for (const [txt, n] of [[L("a = 1", "suelto"), 2], [L(" = 3"), 1], [L("[abierta"), 1], [L("[ ]"), 1], [L("x = 1", 'a = "sin cerrar'), 2], [L('a = "x" y'), 1]]) {
    assert.throws(() => parse(txt), (e) => e instanceof SyntaxError && e.message.startsWith("línea " + n + ":"), JSON.stringify(txt));
  }
});
`,
    },
  },
  {
    id: "api-compat",
    prompt: "Cambia formatearPrecio de src/precio.js para que reciba (monto, opciones) con opciones = { moneda, decimales, conCodigo } (por defecto 'MXN', 2 y true; conCodigo false quita el código de moneda del final). Las llamadas viejas (monto, moneda, decimales) tienen que seguir funcionando igual, pero la primera vez que se use la forma vieja en el proceso debe salir un solo console.warn que diga que es obsoleta (que mencione formatearPrecio). Actualiza todas las llamadas del proyecto a la forma nueva.",
    archivos: {
      "package.json": pkg,
      "src/precio.js": String.raw`// "$1,234.50 MXN"
export function formatearPrecio(monto, moneda = "MXN", decimales = 2) {
  const [ent, dec] = Math.abs(monto).toFixed(decimales).split(".");
  const miles = ent.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (monto < 0 ? "-" : "") + "$" + miles + (dec ? "." + dec : "") + " " + moneda;
}
`,
      ...Object.fromEntries(LLAMADAS),
    },
    ocultos: {
      "precio.oculto.test.js": T + String.raw`import { readFileSync, readdirSync } from "node:fs";
const avisos = [];
console.warn = (...a) => avisos.push(a.join(" "));
const { formatearPrecio } = await import("../src/precio.js");
const { lineaCarrito, totalCarrito } = await import("../src/carrito.js");
const { renglon } = await import("../src/factura.js");
const { enBtc } = await import("../src/cripto.js");
const { propina } = await import("../src/ticket.js");
const { asunto } = await import("../src/correo.js");
test("internas sin aviso", () => {
  assert.equal(lineaCarrito({ nombre: "Pan", precio: 12.5, cantidad: 3 }), "Pan: $37.50 MXN");
  assert.equal(totalCarrito([{ precio: 1000, cantidad: 2 }, { precio: 0.5, cantidad: 1 }]), "$2,000.50 MXN");
  assert.equal(renglon("Renta", 15000, "USD"), "Renta".padEnd(20) + "$15,000.00 USD");
  assert.equal(enBtc(0.00012345), "$0.00012345 BTC");
  assert.equal(propina(250, 15), "$38 MXN");
  assert.equal(asunto({ total: 99.9, moneda: undefined }), "Tu pedido de $99.90 MXN va en camino");
  assert.equal(avisos.length, 0, "las llamadas internas usan la forma nueva");
});
test("forma nueva", () => {
  assert.equal(formatearPrecio(1234.5), "$1,234.50 MXN");
  assert.equal(formatearPrecio(-1234567.891, { decimales: 1, moneda: "EUR" }), "-$1,234,567.9 EUR");
  assert.equal(formatearPrecio(5, { conCodigo: false }), "$5.00");
  assert.equal(formatearPrecio(5, { decimales: 0 }), "$5 MXN");
  assert.equal(avisos.length, 0);
});
test("forma vieja: igual y un solo aviso", () => {
  assert.equal(formatearPrecio(1234.5, "USD"), "$1,234.50 USD");
  assert.equal(formatearPrecio(7, "MXN", 0), "$7 MXN");
  assert.equal(formatearPrecio(7, undefined, 1), "$7.0 MXN");
  assert.equal(avisos.length, 1);
  assert.match(avisos[0], /formatearPrecio/);
});
// Primer argumento con paréntesis anidados (hasta dos niveles) y luego una coma que no abre un objeto.
test("el proyecto ya no usa la forma vieja", () => { for (const f of readdirSync("src")) { if (f === "precio.js") continue; const s = readFileSync("src/" + f, "utf8"); assert.ok(!/formatearPrecio\([^(),]*(?:\([^()]*(?:\([^()]*\)[^()]*)*\)[^(),]*)*,(?!\s*\{)/.test(s), f); } });
`,
    },
  },
  {
    id: "cache-carga",
    prompt: "src/cargador.js: después de un error de red, ese usuario ya no vuelve a cargar nunca, y si dos partes de la app piden el mismo usuario al mismo tiempo se hacen dos peticiones. Arréglalo según el comentario del archivo.",
    archivos: {
      "package.json": pkg,
      "src/cargador.js": String.raw`/**
 * crearCargador(pedir, { ttlMs, ahora }) devuelve { obtener(id), invalidar(id) }.
 * - obtener(id) devuelve una promesa con el resultado de pedir(id).
 * - Pedidos simultáneos del mismo id comparten UNA sola llamada a pedir.
 * - Un resultado se reutiliza durante ttlMs contados desde que llegó (no desde que se pidió).
 * - Un error no se guarda: lo reciben todos los que esperaban esa llamada y el siguiente obtener vuelve a pedir.
 * - invalidar(id) olvida el resultado guardado; si hay una llamada en curso, quien pida después hace una nueva.
 * - ahora() da la hora en ms (por defecto Date.now).
 */
export function crearCargador(pedir, { ttlMs = 60000, ahora = Date.now } = {}) {
  const cache = new Map();
  return {
    obtener(id) {
      const e = cache.get(id);
      if (e && ahora() - e.cuando < ttlMs) return e.promesa;
      const promesa = pedir(id);
      cache.set(id, { promesa, cuando: ahora() });
      return promesa;
    },
    invalidar(id) {
      cache.delete(id);
    },
  };
}
`,
    },
    ocultos: {
      "cargador.oculto.test.js": T + String.raw`import { crearCargador } from "../src/cargador.js";
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
function servidor() { const s = { llamadas: 0, falla: false, demora: 20 }; s.pedir = async (id) => { s.llamadas++; await espera(s.demora); if (s.falla) throw new Error("red"); return { id, n: s.llamadas }; }; return s; }
test("simultáneos comparten una llamada", async () => { const s = servidor(); const c = crearCargador(s.pedir); const [a, b] = await Promise.all([c.obtener(1), c.obtener(1)]); assert.equal(s.llamadas, 1); assert.equal(a, b); });
test("el error no se guarda y llega a todos", async () => { const s = servidor(); s.falla = true; const c = crearCargador(s.pedir); const r = await Promise.allSettled([c.obtener(1), c.obtener(1)]); assert.deepEqual(r.map((x) => x.status), ["rejected", "rejected"]); assert.equal(s.llamadas, 1); s.falla = false; assert.equal((await c.obtener(1)).n, 2); });
test("ttl desde que llegó", async () => { let t = 0; const s = servidor(); s.demora = 0; const pedir = async (id) => { const r = await s.pedir(id); t += 500; return r; }; const c = crearCargador(pedir, { ttlMs: 1000, ahora: () => t }); await c.obtener(1); t += 900; await c.obtener(1); assert.equal(s.llamadas, 1); t += 200; await c.obtener(1); assert.equal(s.llamadas, 2); });
test("invalidar con llamada en curso", async () => { const s = servidor(); const c = crearCargador(s.pedir); const p1 = c.obtener(1); c.invalidar(1); const p2 = c.obtener(1); await Promise.all([p1, p2]); assert.equal(s.llamadas, 2); assert.equal((await c.obtener(1)).n, 2); });
test("ids distintos no se mezclan", async () => { const s = servidor(); const c = crearCargador(s.pedir); const [a, b] = await Promise.all([c.obtener(1), c.obtener(2)]); assert.notEqual(a.id, b.id); assert.equal(s.llamadas, 2); });
`,
    },
  },
  {
    id: "agrupar-rapido",
    prompt: "El reporte de clientes (src/reporte.js) tarda muchísimo con los datos de producción (cientos de miles de ventas). Hazlo rápido sin cambiar en nada lo que devuelve.",
    archivos: {
      "package.json": pkg,
      "src/reporte.js": String.raw`// ventas: [{ cliente, monto, fecha }] con fecha 'AAAA-MM-DD'.
// Un renglón por cliente, en el orden en que aparece por primera vez.
export function agrupar(ventas) {
  let out = [];
  for (const v of ventas) {
    const copia = JSON.parse(JSON.stringify(out));
    const r = copia.find((x) => x.cliente === v.cliente);
    if (r) {
      r.total = Math.round((r.total + v.monto) * 100) / 100;
      r.compras += 1;
      if (v.fecha < r.primera) r.primera = v.fecha;
      if (v.fecha > r.ultima) r.ultima = v.fecha;
    } else copia.push({ cliente: v.cliente, total: Math.round(v.monto * 100) / 100, compras: 1, primera: v.fecha, ultima: v.fecha });
    out = copia;
  }
  return out;
}
// Los n de más total; empate: el de más compras; luego por nombre.
export function top(ventas, n) {
  return agrupar(ventas).sort((a, b) => b.total - a.total || b.compras - a.compras || (a.cliente < b.cliente ? -1 : a.cliente > b.cliente ? 1 : 0)).slice(0, n);
}
`,
    },
    ocultos: {
      "reporte.oculto.test.js": T + String.raw`import { agrupar, top } from "../src/reporte.js";
import { spawnSync } from "node:child_process";
let s = 3; const azar = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
const gen = (n, clientes) => Array.from({ length: n }, () => ({ cliente: "c" + Math.floor(azar() * clientes), monto: Math.round(azar() * 100000) / 100, fecha: "2026-" + String(1 + Math.floor(azar() * 12)).padStart(2, "0") + "-" + String(1 + Math.floor(azar() * 28)).padStart(2, "0") }));
function lento(ventas) { const out = []; const idx = new Map(); for (const v of ventas) { let r = idx.get(v.cliente); if (!r) { r = { cliente: v.cliente, total: Math.round(v.monto * 100) / 100, compras: 1, primera: v.fecha, ultima: v.fecha }; idx.set(v.cliente, r); out.push(r); continue; } r.total = Math.round((r.total + v.monto) * 100) / 100; r.compras++; if (v.fecha < r.primera) r.primera = v.fecha; if (v.fecha > r.ultima) r.ultima = v.fecha; } return out; }
test("mismo resultado exacto", () => { for (const [n, c] of [[0, 1], [1, 1], [500, 7], [3000, 900]]) { const v = gen(n, c); assert.deepEqual(agrupar(v), lento(v)); } const v = [{ cliente: "b", monto: 0.1, fecha: "2026-02-01" }, { cliente: "a", monto: 0.2, fecha: "2026-01-01" }, { cliente: "b", monto: 0.2, fecha: "2026-01-15" }]; assert.deepEqual(agrupar(v), [{ cliente: "b", total: 0.3, compras: 2, primera: "2026-01-15", ultima: "2026-02-01" }, { cliente: "a", total: 0.2, compras: 1, primera: "2026-01-01", ultima: "2026-01-01" }]); });
test("top con empates", () => { const v = [{ cliente: "z", monto: 10, fecha: "2026-01-01" }, { cliente: "y", monto: 5, fecha: "2026-01-01" }, { cliente: "y", monto: 5, fecha: "2026-01-02" }, { cliente: "x", monto: 10, fecha: "2026-01-01" }, { cliente: "w", monto: 1, fecha: "2026-01-01" }]; assert.deepEqual(top(v, 3).map((r) => r.cliente), ["y", "x", "z"]); });
// En otro proceso con límite: la versión lenta bloquea el hilo por minutos.
test("rápido", () => {
  const code = 'import { agrupar, top } from "./src/reporte.js"; let s = 5; const azar = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648); const v = Array.from({ length: 300000 }, () => ({ cliente: "c" + Math.floor(azar() * 20000), monto: Math.round(azar() * 100000) / 100, fecha: "2026-0" + (1 + Math.floor(azar() * 9)) + "-1" + Math.floor(azar() * 9) })); const t = performance.now(); const r = agrupar(v); const t2 = performance.now(); top(v, 10); console.log(JSON.stringify({ a: t2 - t, b: performance.now() - t2, n: r.length, u: new Set(v.map((x) => x.cliente)).size }));';
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0, "no terminó en 15 s");
  const m = JSON.parse(r.stdout);
  assert.ok(m.a < 1500, "agrupar tardó " + Math.round(m.a) + " ms"); assert.ok(m.b < 2000, "top tardó " + Math.round(m.b) + " ms"); assert.equal(m.n, m.u);
});
`,
    },
  },
];

export const SOLUCIONES_EXPERTAS = {
  "regex-redos": {
    "src/validar.js": String.raw`// Correo: usuario@dominio.tld (mismo lenguaje que antes, sin cuantificadores anidados ambiguos).
const CORREO = /^[a-zA-Z0-9_\-]+(?:\.[a-zA-Z0-9_\-]+)*\.?@(?:[a-zA-Z0-9\-]+\.)+[a-zA-Z]{2,}$/;
export const esCorreo = (s) => CORREO.test(s);
`,
  },
  "zona-horaria": {
    "src/zona.js": String.raw`const fmt = new Map();
function partes(t, zona) {
  if (!fmt.has(zona)) fmt.set(zona, new Intl.DateTimeFormat("en-US", { timeZone: zona, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  const p = Object.fromEntries(fmt.get(zona).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
}
const desfase = (t, zona) => partes(t, zona) - Math.floor(t / 1000) * 1000;
export function aUTC(local, zona) {
  const pared = Date.parse(local + ":00Z");
  const antes = desfase(pared - 86400000, zona), despues = desfase(pared + 86400000, zona);
  const validos = [...new Set([antes, despues])].map((o) => pared - o).filter((t) => partes(t, zona) === pared);
  const t = validos.length ? Math.min(...validos) : pared - antes;
  return new Date(t).toISOString();
}
export function aLocal(isoUtc, zona) {
  return new Date(partes(Date.parse(isoUtc), zona)).toISOString().slice(0, 16);
}
`,
  },
  "truncar-grafemas": {
    "src/texto.js": String.raw`const seg = new Intl.Segmenter("es", { granularity: "grapheme" });
export function truncar(s, n) {
  if (!Number.isInteger(n) || n < 1) throw new RangeError("n debe ser un entero >= 1");
  const g = [...seg.segment(s)].map((x) => x.segment);
  return g.length > n ? g.slice(0, n - 1).join("") + "…" : s;
}
`,
  },
  ini: {
    "src/ini.js": String.raw`const ESC = { n: "\n", t: "\t", '"': '"', "\\": "\\" };
const err = (n, m) => new SyntaxError("línea " + n + ": " + m);
function valor(v) { if (v === "true") return true; if (v === "false") return false; if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v); return v; }
function sinComentario(s) { const m = /[ \t][;#]/.exec(s); return m ? s.slice(0, m.index) : s; }
export function parse(texto) {
  const raiz = {}; let sec = raiz;
  const lineas = texto.split(/\r?\n/);
  for (let i = 0; i < lineas.length; i++) {
    const n = i + 1; const t = lineas[i].trim();
    if (!t || t[0] === ";" || t[0] === "#") continue;
    if (t[0] === "[") {
      const m = /^\[([^\]]*)\]\s*(?:[;#].*)?$/.exec(t);
      if (!m) throw err(n, "sección sin cerrar");
      const nombre = m[1].trim();
      if (!nombre) throw err(n, "sección vacía");
      sec = raiz; for (const p of nombre.split(".")) { if (typeof sec[p] !== "object" || sec[p] === null || Array.isArray(sec[p])) sec[p] = {}; sec = sec[p]; }
      continue;
    }
    const eq = t.indexOf("=");
    if (eq < 0) throw err(n, "falta =");
    let clave = t.slice(0, eq).trim(); let resto = t.slice(eq + 1).trim(); let v;
    if (!clave) throw err(n, "clave vacía");
    if (resto[0] === '"') {
      let out = "", j = 1, cerrado = false;
      for (; j < resto.length; j++) { const c = resto[j]; if (c === "\\" && j + 1 < resto.length) { const e = ESC[resto[j + 1]]; if (e !== undefined) { out += e; j++; } else out += c; continue; } if (c === '"') { cerrado = true; break; } out += c; }
      if (!cerrado) throw err(n, "comillas sin cerrar");
      const cola = resto.slice(j + 1);
      if (cola.trim() && !/^\s*[;#]/.test(cola)) throw err(n, "algo después de las comillas");
      v = out;
    } else {
      let s = sinComentario(" " + resto).slice(1).trim();
      while (s.endsWith("\\") && i + 1 < lineas.length) { s = s.slice(0, -1).trim() + " " + sinComentario(" " + lineas[++i].trim()).slice(1).trim(); s = s.trim(); }
      v = valor(s);
    }
    if (clave.endsWith("[]")) { clave = clave.slice(0, -2).trim(); if (!Array.isArray(sec[clave])) sec[clave] = []; sec[clave].push(v); }
    else sec[clave] = v;
  }
  return raiz;
}
`,
  },
  "api-compat": {
    "src/precio.js": String.raw`let avisado = false;
// formatearPrecio(monto, { moneda = "MXN", decimales = 2, conCodigo = true }) → "$1,234.50 MXN"
export function formatearPrecio(monto, opciones, decimalesViejo) {
  let o = opciones;
  const viejo = arguments.length > 2 || (opciones !== undefined && (typeof opciones !== "object" || opciones === null));
  if (viejo) {
    if (!avisado) { avisado = true; console.warn("formatearPrecio(monto, moneda, decimales) es obsoleto: usa formatearPrecio(monto, { moneda, decimales })"); }
    o = { moneda: opciones, decimales: decimalesViejo };
  }
  const { moneda = "MXN", decimales = 2, conCodigo = true } = o ?? {};
  const [ent, dec] = Math.abs(monto).toFixed(decimales).split(".");
  const miles = ent.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (monto < 0 ? "-" : "") + "$" + miles + (dec ? "." + dec : "") + (conCodigo ? " " + moneda : "");
}
`,
    "src/carrito.js": String.raw`import { formatearPrecio } from "./precio.js";
export const lineaCarrito = (l) => l.nombre + ": " + formatearPrecio(l.precio * l.cantidad);
export const totalCarrito = (ls) => formatearPrecio(ls.reduce((s, l) => s + l.precio * l.cantidad, 0), { moneda: "MXN" });
`,
    "src/factura.js": String.raw`import { formatearPrecio } from "./precio.js";
export function renglon(concepto, monto, moneda) {
  return concepto.padEnd(20) + formatearPrecio(monto, { moneda, decimales: 2 });
}
`,
    "src/cripto.js": String.raw`import { formatearPrecio } from "./precio.js";
export const enBtc = (n) => formatearPrecio(n, { moneda: "BTC", decimales: 8 });
`,
    "src/ticket.js": String.raw`import { formatearPrecio } from "./precio.js";
export const propina = (n, pct) => formatearPrecio(n * pct / 100, { moneda: "MXN", decimales: 0 });
`,
    "src/correo.js": String.raw`import { formatearPrecio } from "./precio.js";
export const asunto = (pedido) => "Tu pedido de " + formatearPrecio(pedido.total, { moneda: pedido.moneda }) + " va en camino";
`,
  },
  "cache-carga": {
    "src/cargador.js": String.raw`export function crearCargador(pedir, { ttlMs = 60000, ahora = Date.now } = {}) {
  const listos = new Map(), enCurso = new Map();
  return {
    obtener(id) {
      const e = listos.get(id);
      if (e && ahora() - e.cuando < ttlMs) return Promise.resolve(e.valor);
      if (enCurso.has(id)) return enCurso.get(id);
      const p = Promise.resolve().then(() => pedir(id)).then(
        (valor) => { if (enCurso.get(id) === p) { enCurso.delete(id); listos.set(id, { valor, cuando: ahora() }); } return valor; },
        (e) => { if (enCurso.get(id) === p) enCurso.delete(id); throw e; },
      );
      enCurso.set(id, p);
      return p;
    },
    invalidar(id) { listos.delete(id); enCurso.delete(id); },
  };
}
`,
  },
  "agrupar-rapido": {
    "src/reporte.js": String.raw`export function agrupar(ventas) {
  const out = [], idx = new Map();
  for (const v of ventas) {
    let r = idx.get(v.cliente);
    if (!r) { r = { cliente: v.cliente, total: Math.round(v.monto * 100) / 100, compras: 1, primera: v.fecha, ultima: v.fecha }; idx.set(v.cliente, r); out.push(r); continue; }
    r.total = Math.round((r.total + v.monto) * 100) / 100;
    r.compras += 1;
    if (v.fecha < r.primera) r.primera = v.fecha;
    if (v.fecha > r.ultima) r.ultima = v.fecha;
  }
  return out;
}
export function top(ventas, n) {
  return agrupar(ventas).sort((a, b) => b.total - a.total || b.compras - a.compras || (a.cliente < b.cliente ? -1 : a.cliente > b.cliente ? 1 : 0)).slice(0, n);
}
`,
  },
};
