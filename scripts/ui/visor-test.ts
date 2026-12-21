/**
 * Visor (src/ui/work/mentions.ts): qué archivos que se pueden ver aparecen en lo que dice el agente y en
 * los comandos que corre, para pintarlos como miniatura en la conversación. Rust decide después si se
 * pueden abrir (src-tauri/src/visor.rs); aquí, que se encuentren los que son y no los que no.
 *   node scripts/ui/visor-test.ts
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const M = await import("../../src/ui/work/mentions.ts");

let n = 0;
const caso = (nombre: string, fn: () => void) => {
  fn();
  n++;
  console.log(`✔ ${nombre}`);
};

caso("la respuesta real que obligó a abrir por fuera: rutas en código en línea y en el texto", () => {
  const t = "Abierto en Preview: las dos imágenes del boceto en una sola ventana (`boceto-home.png` y `~/Desktop/outputs/pilas/boceto-tarea.png`). El resumen quedó en `informe.md`.";
  assert.deepEqual(M.mentionsInText(t), ["boceto-home.png", "~/Desktop/outputs/pilas/boceto-tarea.png", "informe.md"]);
});

caso("rutas absolutas de Mac y de Windows, con y sin espacios", () => {
  const t = "Quedó en /Users/usuario/Desktop/outputs/pilas/x.png y en C:\\Users\\yo\\Desktop\\a.png. Con espacios: `C:\\Users\\yo\\Mis documentos\\r.pdf` y `/Users/mi usuario/b c.svg`; también C:/Users/yo/d.html.";
  assert.deepEqual(M.mentionsInText(t), [
    "/Users/usuario/Desktop/outputs/pilas/x.png",
    "C:\\Users\\yo\\Desktop\\a.png",
    "C:\\Users\\yo\\Mis documentos\\r.pdf",
    "/Users/mi usuario/b c.svg",
    "C:/Users/yo/d.html",
  ]);
});

caso("enlaces e imágenes de Markdown (con <>, %20 y file://), no las direcciones web", () => {
  const t = "Mira [el informe](informe.md), ![boceto](</Users/a b/boceto.png>), [otro](docs/a%20b.md#parte), [web](https://ejemplo.com/x.png), [f](file:///C:/Users/yo/z.pdf), [ancla](#arriba) y https://ejemplo.com/y.png";
  assert.deepEqual(M.mentionsInText(t), ["informe.md", "/Users/a b/boceto.png", "docs/a b.md", "C:/Users/yo/z.pdf"]);
});

caso("no las de los bloques de código (ejemplos) ni las que no se ven, y sin repetir", () => {
  const t = "Ejemplo:\n```bash\nopen ~/ejemplo.png\n```\nListo ~/a.png, ~/a.png otra vez, node.js, notas.txt, /a/b.md.bak, archivo.mdx y v1.2.3";
  assert.deepEqual(M.mentionsInText(t), ["~/a.png"]);
  // Un bloque sin cerrar (a medias mientras se escribe) tampoco.
  assert.deepEqual(M.mentionsInText("Va:\n```\n~/b.png"), []);
  assert.deepEqual(M.mentionsInText(""), []);
});

caso("puntuación alrededor: paréntesis, comillas, punto final", () => {
  assert.deepEqual(M.mentionsInText("(ver ~/x.png). «~/y.svg», \"~/z.html\"; ~/w.md:"), ["~/x.png", "~/y.svg", "~/z.html", "~/w.md"]);
});

caso("lo que crean los comandos: cp, python, redirecciones, opciones con =; no variables ni comodines", () => {
  const c = `cp a.png ~/Desktop/outputs/pilas/b.png && python3 -c "plt.savefig('/Users/f/out/g.png')" > log.txt; magick in.jpg --out=sal.webp; cp "$HOME/x y.png" *.png "/Users/f/con espacio.pdf"; curl -o https://e.com/q.png`;
  assert.deepEqual(M.mentionsInCommand(c), ["a.png", "~/Desktop/outputs/pilas/b.png", "/Users/f/out/g.png", "in.jpg", "sal.webp", "/Users/f/con espacio.pdf"]);
  assert.deepEqual(M.mentionsInCommand('Copy-Item C:\\tmp\\a.png -Destination "C:\\Users\\yo\\Desktop\\b.png"'), ["C:\\tmp\\a.png", "C:\\Users\\yo\\Desktop\\b.png"]);
  assert.deepEqual(M.mentionsInCommand("ls -la && git status"), []);
});

caso("tipo por la extensión (la misma lista que visor.rs)", () => {
  assert.equal(M.visibleKind("A.PNG"), "image");
  assert.equal(M.visibleKind("x.pdf"), "pdf");
  assert.equal(M.visibleKind("x.htm"), "page");
  assert.equal(M.visibleKind("x.markdown"), "doc");
  assert.equal(M.visibleKind("x.xlsx"), "office");
  assert.equal(M.visibleKind("demo.MP4"), "video");
  assert.equal(M.visibleKind("demo.webm"), "video");
  assert.deepEqual(M.mentionsInText("Quedó en `C:\\Users\\yo\\out\\demo.mp4`."), ["C:\\Users\\yo\\out\\demo.mp4"]);
  assert.equal(M.visibleKind("id_rsa"), null);
  assert.equal(M.visibleKind("x.txt"), null);
  assert.equal(M.linkPath("https://a.com/x.png"), null);
  assert.equal(M.linkPath("mailto:a@b.c"), null);
  assert.equal(M.leafOf("C:\\a\\b.png"), "b.png");
});

caso("la imagen de un paso que leyó un archivo abre ese archivo (Pi `path`, Claude Code `file_path`)", () => {
  assert.equal(M.shotFile({ path: "/Users/usuario/Desktop/outputs/proyecto/boceto-mapa-project.png" }), "/Users/usuario/Desktop/outputs/proyecto/boceto-mapa-project.png");
  assert.equal(M.shotFile({ file_path: "C:\\Users\\yo\\a.JPG" }), "C:\\Users\\yo\\a.JPG");
  assert.equal(M.shotFile({ path: "notas.md" }), null, "solo imágenes");
  assert.equal(M.shotFile({}), null, "una captura de pantalla no tiene archivo");
  assert.equal(M.shotFile(undefined), null);
});

console.log(`\n${n} casos del visor pasaron.`);
