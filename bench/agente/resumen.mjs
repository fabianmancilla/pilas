// Resume resultados del banco del agente por configuración y por tarea.
//   node bench/agente/resumen.mjs bench/agente/resultados-qwen38.jsonl
import { readFileSync } from "node:fs";
const filas = readFileSync(process.argv[2], "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const sum = (o) => Object.values(o ?? {}).reduce((a, b) => a + b, 0);
const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN; };
const configs = [...new Set(filas.map((f) => f.config))];
const tareas = [...new Set(filas.map((f) => f.tarea))];
console.log("config | resueltas | tiempo total s | mediana s | herramientas | con error | turnos | tok salida | aceptación | abortadas | diálogos | errores parseo");
for (const c of configs) {
  const fs = filas.filter((f) => f.config === c);
  const acc = fs.map((f) => f.aceptacion).filter((x) => x != null);
  console.log([c, `${fs.filter((f) => f.resuelta).length}/${fs.length}`, fs.reduce((a, f) => a + (f.segundos ?? 0), 0), med(fs.map((f) => f.segundos ?? 0)),
    fs.reduce((a, f) => a + sum(f.herramientas), 0), fs.reduce((a, f) => a + sum(f.errores), 0), fs.reduce((a, f) => a + (f.llamadasModelo ?? 0), 0),
    fs.reduce((a, f) => a + (f.tokens?.output ?? 0), 0), acc.length ? (acc.reduce((a, b) => a + b, 0) / acc.length).toFixed(2) : "-",
    fs.filter((f) => f.abortada).length, fs.reduce((a, f) => a + (f.dialogos ?? 0), 0), fs.reduce((a, f) => a + (f.erroresParseo ?? 0), 0)].join(" | "));
}
console.log("\ntarea | " + configs.join(" | ") + "   (✓/✗ por semilla, segundos)");
for (const t of tareas) console.log(t + " | " + configs.map((c) => filas.filter((f) => f.config === c && f.tarea === t).sort((a, b) => a.semilla - b.semilla).map((f) => `${f.resuelta ? "✓" : "✗"}${f.segundos ?? "-"}${f.abortada ? "A" : ""}${f.error ? "E" : ""}`).join(" ")).join(" | "));
console.log("\nfallos:");
for (const f of filas.filter((f) => !f.resuelta)) console.log(`- ${f.config} ${f.tarea} s${f.semilla}: ${f.pass}/${f.pass + f.fail} tests${f.abortada ? " ABORTADA" : ""}${f.error ? " ERROR " + f.error.slice(0, 150) : ""} · ${f.diff}`);
console.log("\nerrores de herramientas (muestras):");
for (const c of configs) { const e = filas.filter((f) => f.config === c).flatMap((f) => (f.erroresTexto ?? []).map((x) => `${f.tarea}: ${x}`)); console.log(`${c} (${e.length}):`); for (const x of e.slice(0, 6)) console.log("   " + x.slice(0, 200)); }
