/**
 * La guía de permisos de Ajustes › Control del escritorio (src/work/desktop-perms.ts): en Windows no
 * aparece; en macOS dice qué falta, a qué app darle el permiso y qué pasa al recompilar.
 *   node scripts/ui/escritorio-mac-test.ts
 */
import assert from "node:assert/strict";
import { desktopGuide, type DesktopPermissions } from "../../src/work/desktop-perms.ts";

let n = 0;
const ok = (cond: unknown, msg: string) => {
  assert.ok(cond, msg);
  n++;
};
const mac = (over: Partial<DesktopPermissions> = {}): DesktopPermissions => ({
  applies: true,
  accessibility: false,
  screenRecording: false,
  grantee: "Pilas",
  devBuild: false,
  ...over,
});
const all = (g: ReturnType<typeof desktopGuide>) => g.lines.join("\n");

// Windows (y sin backend): la sección no aparece.
ok(!desktopGuide({ applies: false, accessibility: true, screenRecording: true, grantee: null, devBuild: false }).show, "Windows: no aparece");
ok(!desktopGuide(null).show, "sin respuesta de Rust: no aparece");

// macOS sin permisos, app Pilas.
let g = desktopGuide(mac());
ok(g.show && !g.ready, "macOS sin permisos: aparece y no está listo");
ok(g.rows.map((r) => r.key).join(",") === "accessibility,screenRecording", "dos permisos, en orden");
ok(g.rows.every((r) => !r.ok), "los dos faltan");
ok(g.isPilas && all(g).includes("activa «Pilas»"), "a quién activarlo: Pilas");
ok(all(g).includes("pierde estos permisos cada vez que se vuelve a compilar"), "avisa que se pierden al recompilar");
ok(all(g).includes("quítala con «−»"), "y cómo arreglar una entrada vieja");
ok(all(g).includes("sal de Pilas y vuelve a abrirla"), "grabación de pantalla pide reabrir");
ok(all(g).includes("Pilas nunca abre el diálogo"), "explica que no hay diálogo");

// Solo falta Grabación de pantalla.
g = desktopGuide(mac({ accessibility: true }));
ok(g.rows[0]!.ok && !g.rows[1]!.ok && !g.ready, "solo falta grabación");

// Listo.
g = desktopGuide(mac({ accessibility: true, screenRecording: true }));
ok(g.ready && g.lines[0]!.startsWith("Listo"), "con los dos: listo");
ok(!all(g).includes("vuelve a abrirla"), "listo: no pide reabrir");
ok(!all(g).includes("agrégala con «+»"), "listo: no pide activar nada");

// Desarrollo desde una terminal: el permiso es de la terminal.
g = desktopGuide(mac({ grantee: "iTerm", devBuild: true }));
ok(!g.isPilas && all(g).includes("activa «iTerm»"), "desarrollo: activar la terminal");
ok(all(g).includes("Abriste Pilas desde «iTerm»") && all(g).includes("No se pierden al recompilar"), "explica por qué es la terminal");
ok(all(g).includes("sal de «iTerm» y vuelve a abrirla"), "reabrir la terminal tras grabación");
ok(!all(g).includes("pierde estos permisos cada vez"), "la terminal no los pierde al recompilar");

// Sin saber quién (la función privada no está): texto genérico.
g = desktopGuide(mac({ grantee: null, devBuild: true }));
ok(all(g).includes("activa la terminal desde la que abriste Pilas"), "desarrollo sin nombre: la terminal");
g = desktopGuide(mac({ grantee: null, devBuild: false }));
ok(g.isPilas && all(g).includes("activa «Pilas»") === false && all(g).includes("activa Pilas"), "app sin nombre: Pilas");

// El binario de desarrollo abierto desde Finder se llama «pilas».
ok(desktopGuide(mac({ grantee: "pilas", devBuild: true })).isPilas, "«pilas» cuenta como Pilas");

console.log(`✔ escritorio-mac: ${n} casos`);
