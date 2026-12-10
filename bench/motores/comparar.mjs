// Compara los textos greedy de dos corridas de spec.jsonl (por nombre) y dice si son idénticos.
// uso: node comparar.mjs "<nombre A>" "<nombre B>"
import { readFileSync } from "node:fs";
const filas = readFileSync(new URL("./spec.jsonl", import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const ultima = (n) => filas.filter((f) => f.nombre === n).at(-1);
const [a, b] = [ultima(process.argv[2]), ultima(process.argv[3])];
for (const ra of a.resultados) {
  const rb = b.resultados.find((r) => r.k === ra.k);
  const ta = ra.texto, tb = rb?.texto ?? "";
  let i = 0; while (i < ta.length && ta[i] === tb[i]) i++;
  const igual = ta === tb;
  console.log(`prompt ${ra.k}: ${igual ? "IDÉNTICO" : `difiere en el carácter ${i} de ${ta.length}/${tb.length}`} · tokens ${ra.gen}/${rb?.gen} · tg ${ra.tg} → ${rb?.tg}`);
  if (!igual && ra.lp) {
    // token de A donde empieza la diferencia (el texto de A empieza tras "\n---\n" si no hay razonamiento)
    let pos = ta.indexOf("\n---\n") + 5, c = 0;
    for (const [tok, lp, top] of ra.lp) {
      if (pos + c + tok.length > i) { console.log(`   en ese token A eligió ${JSON.stringify(tok)} (p=${Math.exp(lp).toFixed(3)}); alternativas: ${top.map(([t, l]) => `${JSON.stringify(t)} p=${Math.exp(l).toFixed(3)}`).join(", ")}`); break; }
      c += tok.length;
    }
  }
  if (!igual) console.log(`   A: …${JSON.stringify(ta.slice(Math.max(0, i - 60), i + 80))}\n   B: …${JSON.stringify(tb.slice(Math.max(0, i - 60), i + 80))}`);
}
