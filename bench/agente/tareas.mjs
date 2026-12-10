// Tareas del banco del agente. Cada una: repo inicial, el pedido (como lo escribiría el usuario) y
// tests OCULTOS que se copian solo al terminar (el agente no los ve). Todo en Node (node --test).
const pkg = JSON.stringify({ name: "proyecto", type: "module", scripts: { test: "node --test test/" } }, null, 2) + "\n";

export const TAREAS = [
  {
    id: "dias-entre",
    prompt: "La función diasEntre de src/fechas.js a veces da un día de menos cuando las fechas cruzan el cambio de horario. Arréglala: debe contar días de calendario entre dos fechas 'AAAA-MM-DD' (b menos a, puede ser negativo).",
    archivos: {
      "package.json": pkg,
      "src/fechas.js": `export function diasEntre(a, b) {\n  const da = new Date(a + "T00:00:00");\n  const db = new Date(b + "T00:00:00");\n  return Math.floor((db - da) / 86400000);\n}\n`,
      "test/fechas.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { diasEntre } from "../src/fechas.js";\ntest("mismo día", () => assert.equal(diasEntre("2026-01-10", "2026-01-10"), 0));\n`,
    },
    ocultos: {
      "fechas.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { diasEntre } from "../src/fechas.js";\ntest("cruza horario de verano", () => { process.env.TZ = "America/New_York"; assert.equal(diasEntre("2026-03-01", "2026-03-15"), 14); assert.equal(diasEntre("2026-11-01", "2026-11-05"), 4); });\ntest("negativo", () => assert.equal(diasEntre("2026-01-10", "2026-01-03"), -7));\ntest("año bisiesto", () => assert.equal(diasEntre("2028-02-28", "2028-03-01"), 2));\n`,
    },
  },
  {
    id: "slug",
    prompt: "Agrega en src/texto.js una función exportada slugify(texto) que convierta un título en slug para URL: minúsculas, sin acentos (á→a, ñ→n, ü→u), cualquier secuencia de caracteres que no sean letras o números se vuelve un solo guion, y sin guiones al inicio o al final. Después úsala en crearRuta de src/rutas.js en lugar del reemplazo que tiene ahora.",
    archivos: {
      "package.json": pkg,
      "src/texto.js": `export function capitalizar(s) {\n  return s.charAt(0).toUpperCase() + s.slice(1);\n}\n`,
      "src/rutas.js": `export function crearRuta(seccion, titulo) {\n  return "/" + seccion + "/" + titulo.toLowerCase().replace(/ /g, "-");\n}\n`,
    },
    ocultos: {
      "slug.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { slugify, capitalizar } from "../src/texto.js";\nimport { crearRuta } from "../src/rutas.js";\ntest("acentos y ñ", () => assert.equal(slugify("Año Nuevo en Señor Pingüino"), "ano-nuevo-en-senor-pinguino"));\ntest("separadores", () => assert.equal(slugify("  ¡Hola,   mundo!! -- 2026 "), "hola-mundo-2026"));\ntest("ruta", () => assert.equal(crearRuta("blog", "Cómo usar Pilas?"), "/blog/como-usar-pilas"));\ntest("sigue lo de antes", () => assert.equal(capitalizar("pilas"), "Pilas"));\n`,
    },
  },
  {
    id: "renombrar",
    prompt: "Renombra la función calcTotal a calcularTotal en todo el proyecto (definición, importaciones y usos). No dejes el nombre viejo exportado.",
    archivos: {
      "package.json": pkg,
      "src/precios.js": `export function calcTotal(items) {\n  return items.reduce((s, i) => s + i.precio * i.cantidad, 0);\n}\n`,
      "src/carrito.js": `import { calcTotal } from "./precios.js";\nexport function resumen(items) {\n  return { total: calcTotal(items), lineas: items.length };\n}\n`,
      "src/factura.js": `import { calcTotal } from "./precios.js";\nexport function factura(items, iva = 0.16) {\n  const sub = calcTotal(items);\n  return { subtotal: sub, iva: +(sub * iva).toFixed(2), total: +(sub * (1 + iva)).toFixed(2) };\n}\n`,
      "src/index.js": `export { calcTotal } from "./precios.js";\nexport { resumen } from "./carrito.js";\nexport { factura } from "./factura.js";\n`,
    },
    ocultos: {
      "renombrar.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport * as api from "../src/index.js";\nimport * as precios from "../src/precios.js";\nimport { readFileSync, readdirSync } from "node:fs";\nconst items = [{ precio: 10, cantidad: 2 }, { precio: 5, cantidad: 1 }];\ntest("nuevo nombre", () => { assert.equal(api.calcularTotal(items), 25); assert.equal(precios.calcularTotal(items), 25); });\ntest("sin nombre viejo", () => { assert.equal(api.calcTotal, undefined); for (const f of readdirSync("src")) assert.ok(!readFileSync("src/" + f, "utf8").includes("calcTotal"), f); });\ntest("resto igual", () => { assert.deepEqual(api.resumen(items), { total: 25, lineas: 2 }); assert.equal(api.factura(items).total, 29); });\n`,
    },
  },
  {
    id: "csv",
    prompt: "Implementa parseCsv(texto) en src/csv.js (ahora lanza un error). Devuelve un arreglo de filas, cada una un arreglo de strings. Debe soportar campos entre comillas dobles con comas y saltos de línea dentro, comillas escapadas como \"\", y finales de línea \\n o \\r\\n. Una línea vacía al final del texto no genera fila.",
    archivos: {
      "package.json": pkg,
      "src/csv.js": `export function parseCsv(texto) {\n  throw new Error("sin implementar");\n}\n`,
    },
    ocultos: {
      "csv.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { parseCsv } from "../src/csv.js";\ntest("simple", () => assert.deepEqual(parseCsv("a,b\\n1,2\\n"), [["a", "b"], ["1", "2"]]));\ntest("comillas", () => assert.deepEqual(parseCsv('x,"hola, mundo","dijo ""sí"""\\r\\n'), [["x", "hola, mundo", 'dijo "sí"']]));\ntest("salto dentro", () => assert.deepEqual(parseCsv('a,"l1\\nl2"\\nb,c'), [["a", "l1\\nl2"], ["b", "c"]]));\ntest("vacíos", () => assert.deepEqual(parseCsv("a,,c\\n,,\\n"), [["a", "", "c"], ["", "", ""]]));\n`,
    },
  },
  {
    id: "paginar",
    prompt: "Los tests de test/paginar.test.js fallan. Arregla src/paginar.js para que pasen, y además que lance un RangeError si pagina o porPagina no son enteros positivos.",
    archivos: {
      "package.json": pkg,
      "src/paginar.js": `export function paginar(items, pagina, porPagina) {\n  const inicio = pagina * porPagina;\n  return { items: items.slice(inicio, inicio + porPagina), paginas: Math.floor(items.length / porPagina) };\n}\n`,
      "test/paginar.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { paginar } from "../src/paginar.js";\nconst xs = Array.from({ length: 23 }, (_, i) => i + 1);\ntest("primera página (empieza en 1)", () => assert.deepEqual(paginar(xs, 1, 10).items, [1,2,3,4,5,6,7,8,9,10]));\ntest("última página", () => assert.deepEqual(paginar(xs, 3, 10).items, [21, 22, 23]));\ntest("total de páginas", () => assert.equal(paginar(xs, 1, 10).paginas, 3));\n`,
    },
    ocultos: {
      "paginar.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { paginar } from "../src/paginar.js";\nconst xs = Array.from({ length: 23 }, (_, i) => i + 1);\ntest("básico", () => { assert.deepEqual(paginar(xs, 3, 10).items, [21, 22, 23]); assert.equal(paginar(xs, 1, 10).paginas, 3); assert.equal(paginar([], 1, 10).paginas, 0); assert.deepEqual(paginar(xs, 4, 10).items, []); });\ntest("validación", () => { for (const [p, n] of [[0, 10], [1, 0], [1.5, 10], [-1, 5], [1, "10"]]) assert.throws(() => paginar(xs, p, n), RangeError); });\n`,
    },
  },
  {
    id: "async-foreach",
    prompt: "cargarTodos en src/cargar.js devuelve antes de que terminen las cargas y a veces el resultado sale vacío o en otro orden. Arréglalo: debe esperar a todas, devolver los resultados en el mismo orden que los ids y cargar en paralelo.",
    archivos: {
      "package.json": pkg,
      "src/cargar.js": `export async function cargarTodos(ids, cargar) {\n  const out = [];\n  ids.forEach(async (id) => {\n    out.push(await cargar(id));\n  });\n  return out;\n}\n`,
    },
    ocultos: {
      "cargar.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { cargarTodos } from "../src/cargar.js";\nconst lento = (id) => new Promise((r) => setTimeout(() => r("v" + id), 60 - id * 10));\ntest("orden y completo", async () => assert.deepEqual(await cargarTodos([1, 2, 3, 4], lento), ["v1", "v2", "v3", "v4"]));\ntest("en paralelo", async () => { const t = Date.now(); await cargarTodos([1, 2, 3, 4, 5], () => new Promise((r) => setTimeout(r, 100))); assert.ok(Date.now() - t < 300); });\ntest("vacío", async () => assert.deepEqual(await cargarTodos([], lento), []));\n`,
    },
  },
  {
    id: "deep-merge",
    prompt: "Implementa mezclar(base, cambios) en src/config.js según lo que dice el README.md del proyecto.",
    archivos: {
      "package.json": pkg,
      "README.md": `# config\n\nmezclar(base, cambios) devuelve una configuración NUEVA (no modifica ninguna de las dos):\n\n- Los objetos simples se mezclan de forma recursiva.\n- Los arreglos de cambios reemplazan completos a los de base (no se concatenan).\n- Un valor null en cambios BORRA esa clave del resultado.\n- undefined en cambios se ignora (se queda lo de base).\n- Cualquier otro valor de cambios reemplaza al de base.\n`,
      "src/config.js": `export function mezclar(base, cambios) {\n  return { ...base, ...cambios };\n}\n`,
    },
    ocultos: {
      "config.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { mezclar } from "../src/config.js";\ntest("recursivo", () => assert.deepEqual(mezclar({ a: { b: 1, c: 2 }, d: 1 }, { a: { c: 3 } }), { a: { b: 1, c: 3 }, d: 1 }));\ntest("arreglos reemplazan", () => assert.deepEqual(mezclar({ xs: [1, 2] }, { xs: [3] }), { xs: [3] }));\ntest("null borra, undefined ignora", () => assert.deepEqual(mezclar({ a: 1, b: 2, c: { d: 1 } }, { a: null, b: undefined, c: { d: null } }), { b: 2, c: {} }));\ntest("no muta", () => { const base = { a: { b: 1 } }, ch = { a: { c: 2 } }; const r = mezclar(base, ch); assert.deepEqual(base, { a: { b: 1 } }); assert.deepEqual(ch, { a: { c: 2 } }); r.a.b = 9; assert.equal(base.a.b, 1); });\n`,
    },
  },
  {
    id: "cli-palabras",
    prompt: "El comando bin/contar.js cuenta líneas de un archivo. Agrégale la opción --palabras para que cuente palabras (separadas por espacios en blanco) en vez de líneas. Sin opción sigue contando líneas. Si el archivo no existe debe imprimir un mensaje en stderr que empiece con 'No existe' y salir con código 2.",
    archivos: {
      "package.json": pkg,
      "bin/contar.js": `import { readFileSync } from "node:fs";\nconst archivo = process.argv[2];\nconst texto = readFileSync(archivo, "utf8");\nconsole.log(texto.split("\\n").filter(Boolean).length);\n`,
    },
    ocultos: {
      "contar.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { spawnSync } from "node:child_process";\nimport { writeFileSync, mkdtempSync } from "node:fs";\nimport { join } from "node:path";\nimport { tmpdir } from "node:os";\nconst d = mkdtempSync(join(tmpdir(), "contar-")); const f = join(d, "a.txt");\nwriteFileSync(f, "hola  mundo\\nuno dos\\ttres\\n\\n");\nconst run = (...a) => spawnSync(process.execPath, ["bin/contar.js", ...a], { encoding: "utf8" });\ntest("líneas", () => assert.equal(run(f).stdout.trim(), "2"));\ntest("palabras (opción antes o después)", () => { assert.equal(run(f, "--palabras").stdout.trim(), "5"); assert.equal(run("--palabras", f).stdout.trim(), "5"); });\ntest("no existe", () => { const r = run(join(d, "nada.txt")); assert.equal(r.status, 2); assert.match(r.stderr, /^No existe/); });\n`,
    },
  },
  {
    id: "carrito-bugs",
    prompt: "Los tests del carrito fallan (npm test). Encuentra y arregla los errores en src/ sin cambiar los tests.",
    archivos: {
      "package.json": pkg,
      "src/descuentos.js": `// porcentaje entre 0 y 100\nexport function aplicarDescuento(precio, porcentaje) {\n  return precio - porcentaje;\n}\n`,
      "src/carrito.js": `import { aplicarDescuento } from "./descuentos.js";\nexport function total(lineas, descuento = 0) {\n  let t = 0;\n  for (const l of lineas) t += l.precio * l.cantidad;\n  return Math.round(aplicarDescuento(t, descuento));\n}\n`,
      "test/carrito.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/carrito.js";\ntest("sin descuento", () => assert.equal(total([{ precio: 19.99, cantidad: 3 }]), 59.97));\ntest("10% de descuento", () => assert.equal(total([{ precio: 100, cantidad: 2 }], 10), 180));\ntest("centavos", () => assert.equal(total([{ precio: 0.1, cantidad: 3 }]), 0.3));\n`,
    },
    ocultos: {
      "carrito.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/carrito.js";\nimport { aplicarDescuento } from "../src/descuentos.js";\ntest("redondeo a centavos", () => { assert.equal(total([{ precio: 19.99, cantidad: 3 }]), 59.97); assert.equal(total([{ precio: 0.1, cantidad: 3 }]), 0.3); assert.equal(total([{ precio: 12.345, cantidad: 2 }], 0), 24.69); });\ntest("porcentaje", () => { assert.equal(aplicarDescuento(200, 25), 150); assert.equal(total([{ precio: 100, cantidad: 2 }], 10), 180); });\n`,
    },
  },
  {
    id: "prioridad",
    prompt: "Agrega a las tareas un campo prioridad ('alta' | 'media' | 'baja', por defecto 'media'). Hay que: aceptarlo y validarlo en crearTarea (src/modelo.js, lanza TypeError si es otro valor), incluirlo en serializar/deserializar (src/formato.js) y hacer que ordenar (src/orden.js) ponga primero alta, luego media, luego baja, y dentro de la misma prioridad conserve el orden por fecha que ya tiene.",
    archivos: {
      "package.json": pkg,
      "src/modelo.js": `let n = 0;\nexport function crearTarea({ titulo, fecha }) {\n  if (!titulo) throw new TypeError("titulo requerido");\n  return { id: ++n, titulo, fecha: fecha ?? "2026-01-01" };\n}\n`,
      "src/formato.js": `export function serializar(t) {\n  return [t.id, t.titulo, t.fecha].join("|");\n}\nexport function deserializar(s) {\n  const [id, titulo, fecha] = s.split("|");\n  return { id: Number(id), titulo, fecha };\n}\n`,
      "src/orden.js": `export function ordenar(tareas) {\n  return [...tareas].sort((a, b) => a.fecha.localeCompare(b.fecha));\n}\n`,
    },
    ocultos: {
      "prioridad.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { crearTarea } from "../src/modelo.js";\nimport { serializar, deserializar } from "../src/formato.js";\nimport { ordenar } from "../src/orden.js";\ntest("defecto y validación", () => { assert.equal(crearTarea({ titulo: "a" }).prioridad, "media"); assert.equal(crearTarea({ titulo: "a", prioridad: "alta" }).prioridad, "alta"); assert.throws(() => crearTarea({ titulo: "a", prioridad: "urgente" }), TypeError); });\ntest("ida y vuelta", () => { const t = crearTarea({ titulo: "x", fecha: "2026-02-02", prioridad: "baja" }); assert.deepEqual(deserializar(serializar(t)), t); });\ntest("orden", () => { const ts = [{ titulo: "b1", fecha: "2026-01-01", prioridad: "baja" }, { titulo: "m2", fecha: "2026-01-05", prioridad: "media" }, { titulo: "a2", fecha: "2026-01-09", prioridad: "alta" }, { titulo: "m1", fecha: "2026-01-02", prioridad: "media" }, { titulo: "a1", fecha: "2026-01-03", prioridad: "alta" }]; assert.deepEqual(ordenar(ts).map((t) => t.titulo), ["a1", "a2", "m1", "m2", "b1"]); });\n`,
    },
  },
  {
    id: "email",
    prompt: "Escribe esEmailValido(s) en src/validar.js con estas reglas: exactamente una @; la parte local tiene 1 a 64 caracteres entre letras, números y . _ % + -, sin empezar ni terminar con punto y sin dos puntos seguidos; el dominio tiene al menos dos etiquetas separadas por punto, cada etiqueta de 1 a 63 letras, números o guiones sin empezar ni terminar con guion, y la última etiqueta solo letras y de al menos 2. Devuelve true o false.",
    archivos: { "package.json": pkg, "src/validar.js": `// TODO\n` },
    ocultos: {
      "email.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { esEmailValido } from "../src/validar.js";\ntest("válidos", () => { for (const e of ["a@b.co", "nombre.apellido+x@sub.dominio.mx", "x_y%z@a-b.org"]) assert.equal(esEmailValido(e), true, e); });\ntest("inválidos", () => { for (const e of ["", "a@b", "a@@b.co", ".a@b.co", "a.@b.co", "a..b@c.co", "a@-b.co", "a@b-.co", "a@b.c", "a@b.c0m", "a b@c.co", "a@b..co", "x".repeat(65) + "@b.co"]) assert.equal(esEmailValido(e), false, e); });\n`,
    },
  },
  {
    id: "duplicados-rapido",
    prompt: "contarDuplicados en src/dups.js es demasiado lento con listas grandes (cientos de miles de elementos). Hazlo rápido sin cambiar lo que devuelve.",
    archivos: {
      "package.json": pkg,
      "src/dups.js": `// Devuelve un objeto { valor: veces } solo con los valores que aparecen más de una vez,\n// en el orden en que cada uno aparece por primera vez.\nexport function contarDuplicados(xs) {\n  const out = {};\n  for (let i = 0; i < xs.length; i++) {\n    let veces = 0;\n    for (let j = 0; j < xs.length; j++) if (xs[j] === xs[i]) veces++;\n    if (veces > 1 && !(xs[i] in out)) out[xs[i]] = veces;\n  }\n  return out;\n}\n`,
    },
    ocultos: {
      "dups.oculto.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { contarDuplicados } from "../src/dups.js";\ntest("resultado y orden", () => { const r = contarDuplicados(["b", "a", "b", "c", "a", "b"]); assert.deepEqual(r, { b: 3, a: 2 }); assert.deepEqual(Object.keys(r), ["b", "a"]); assert.deepEqual(contarDuplicados([1, 2, 3]), {}); });\ntest("rápido", () => { const xs = Array.from({ length: 300000 }, (_, i) => "k" + (i % 1000)); const t = Date.now(); const r = contarDuplicados(xs); assert.equal(r.k7, 300); assert.ok(Date.now() - t < 1500); });\n`,
    },
  },
];
