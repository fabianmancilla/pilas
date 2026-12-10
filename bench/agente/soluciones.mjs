// Soluciones de referencia: solo para `correr.mjs --verificar` (prueban que cada tarea se puede resolver
// y que los tests ocultos son correctos). Nunca se le muestran al agente.
export const SOLUCIONES = {
  "dias-entre": {
    "src/fechas.js": `export function diasEntre(a, b) {\n  const utc = (s) => { const [y, m, d] = s.split("-").map(Number); return Date.UTC(y, m - 1, d); };\n  return Math.round((utc(b) - utc(a)) / 86400000);\n}\n`,
  },
  slug: {
    "src/texto.js": `export function capitalizar(s) {\n  return s.charAt(0).toUpperCase() + s.slice(1);\n}\nexport function slugify(texto) {\n  return texto.normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");\n}\n`,
    "src/rutas.js": `import { slugify } from "./texto.js";\nexport function crearRuta(seccion, titulo) {\n  return "/" + seccion + "/" + slugify(titulo);\n}\n`,
  },
  renombrar: {
    "src/precios.js": `export function calcularTotal(items) {\n  return items.reduce((s, i) => s + i.precio * i.cantidad, 0);\n}\n`,
    "src/carrito.js": `import { calcularTotal } from "./precios.js";\nexport function resumen(items) {\n  return { total: calcularTotal(items), lineas: items.length };\n}\n`,
    "src/factura.js": `import { calcularTotal } from "./precios.js";\nexport function factura(items, iva = 0.16) {\n  const sub = calcularTotal(items);\n  return { subtotal: sub, iva: +(sub * iva).toFixed(2), total: +(sub * (1 + iva)).toFixed(2) };\n}\n`,
    "src/index.js": `export { calcularTotal } from "./precios.js";\nexport { resumen } from "./carrito.js";\nexport { factura } from "./factura.js";\n`,
  },
  csv: {
    "src/csv.js": `export function parseCsv(texto) {\n  const filas = []; let fila = [], campo = "", q = false;\n  for (let i = 0; i < texto.length; i++) {\n    const c = texto[i];\n    if (q) { if (c === '"') { if (texto[i + 1] === '"') { campo += '"'; i++; } else q = false; } else campo += c; continue; }\n    if (c === '"') q = true;\n    else if (c === ",") { fila.push(campo); campo = ""; }\n    else if (c === "\\n" || c === "\\r") { if (c === "\\r" && texto[i + 1] === "\\n") i++; fila.push(campo); filas.push(fila); fila = []; campo = ""; }\n    else campo += c;\n  }\n  if (campo !== "" || fila.length) { fila.push(campo); filas.push(fila); }\n  return filas;\n}\n`,
  },
  paginar: {
    "src/paginar.js": `export function paginar(items, pagina, porPagina) {\n  for (const v of [pagina, porPagina]) if (!Number.isInteger(v) || v < 1) throw new RangeError("entero positivo");\n  const inicio = (pagina - 1) * porPagina;\n  return { items: items.slice(inicio, inicio + porPagina), paginas: Math.ceil(items.length / porPagina) };\n}\n`,
  },
  "async-foreach": {
    "src/cargar.js": `export async function cargarTodos(ids, cargar) {\n  return Promise.all(ids.map((id) => cargar(id)));\n}\n`,
  },
  "deep-merge": {
    "src/config.js": `const esObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);\nexport function mezclar(base, cambios) {\n  const out = {};\n  for (const [k, v] of Object.entries(base)) out[k] = esObj(v) ? mezclar(v, {}) : Array.isArray(v) ? [...v] : v;\n  for (const [k, v] of Object.entries(cambios)) {\n    if (v === undefined) continue;\n    if (v === null) { delete out[k]; continue; }\n    out[k] = esObj(v) ? mezclar(esObj(out[k]) ? out[k] : {}, v) : Array.isArray(v) ? [...v] : v;\n  }\n  return out;\n}\n`,
  },
  "cli-palabras": {
    "bin/contar.js": `import { readFileSync, existsSync } from "node:fs";\nconst args = process.argv.slice(2);\nconst palabras = args.includes("--palabras");\nconst archivo = args.find((a) => a !== "--palabras");\nif (!archivo || !existsSync(archivo)) { process.stderr.write("No existe el archivo " + archivo + "\\n"); process.exit(2); }\nconst texto = readFileSync(archivo, "utf8");\nconsole.log(palabras ? texto.split(/\\s+/).filter(Boolean).length : texto.split("\\n").filter(Boolean).length);\n`,
  },
  "carrito-bugs": {
    "src/descuentos.js": `// porcentaje entre 0 y 100\nexport function aplicarDescuento(precio, porcentaje) {\n  return precio * (1 - porcentaje / 100);\n}\n`,
    "src/carrito.js": `import { aplicarDescuento } from "./descuentos.js";\nexport function total(lineas, descuento = 0) {\n  let t = 0;\n  for (const l of lineas) t += l.precio * l.cantidad;\n  return Math.round(aplicarDescuento(t, descuento) * 100) / 100;\n}\n`,
  },
  prioridad: {
    "src/modelo.js": `let n = 0;\nconst VALIDAS = ["alta", "media", "baja"];\nexport function crearTarea({ titulo, fecha, prioridad = "media" }) {\n  if (!titulo) throw new TypeError("titulo requerido");\n  if (!VALIDAS.includes(prioridad)) throw new TypeError("prioridad inválida");\n  return { id: ++n, titulo, fecha: fecha ?? "2026-01-01", prioridad };\n}\n`,
    "src/formato.js": `export function serializar(t) {\n  return [t.id, t.titulo, t.fecha, t.prioridad].join("|");\n}\nexport function deserializar(s) {\n  const [id, titulo, fecha, prioridad] = s.split("|");\n  return { id: Number(id), titulo, fecha, prioridad: prioridad || "media" };\n}\n`,
    "src/orden.js": `const P = { alta: 0, media: 1, baja: 2 };\nexport function ordenar(tareas) {\n  return [...tareas].sort((a, b) => (P[a.prioridad ?? "media"] - P[b.prioridad ?? "media"]) || a.fecha.localeCompare(b.fecha));\n}\n`,
  },
  email: {
    "src/validar.js": `const LOCAL = /^[A-Za-z0-9_%+-]+(\\.[A-Za-z0-9_%+-]+)*$/;\nconst ETIQUETA = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;\nexport function esEmailValido(s) {\n  if (typeof s !== "string") return false;\n  const partes = s.split("@");\n  if (partes.length !== 2) return false;\n  const [local, dominio] = partes;\n  if (local.length < 1 || local.length > 64 || !LOCAL.test(local)) return false;\n  const ets = dominio.split(".");\n  if (ets.length < 2 || !ets.every((e) => ETIQUETA.test(e))) return false;\n  return /^[A-Za-z]{2,}$/.test(ets.at(-1));\n}\n`,
  },
  "duplicados-rapido": {
    "src/dups.js": `export function contarDuplicados(xs) {\n  const m = new Map();\n  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);\n  const out = {};\n  for (const [k, v] of m) if (v > 1) out[k] = v;\n  return out;\n}\n`,
  },
};
