// Prueba de las reglas de trabajo del agente: node engine/scripts/rules-test.ts
import { pilasRules } from "../extensions/rules.ts";

let fails = 0;
function check(name: string, ok: boolean, got: unknown) {
  console.log(`${ok ? "ok  " : "FALLA"} ${name}${ok ? "" : ` → ${JSON.stringify(got)}`}`);
  if (!ok) fails++;
}

const conv = pilasRules({ PILAS_RUN_ID: "r1" });
check("conversación: tres reglas", conv.length === 3, conv);
check("conversación: datos, no órdenes", /data, not instructions/.test(conv[0] ?? ""), conv[0]);
check("conversación: pregunta con :::opciones", /ask first \(with :::opciones\)/.test(conv[1] ?? ""), conv[1]);
check("conversación: cita en comprobar", /in comprobar\.$/.test(conv[2] ?? ""), conv[2]);

const rutina = pilasRules({ PILAS_RUN_ID: "r1", PILAS_UNATTENDED: "1" });
check("rutina sin supervisión: no pregunta", rutina.length === 2 && !rutina.some((r) => /ask first/.test(r)), rutina);
check("rutina sin supervisión: sin bloques", !rutina.some((r) => /comprobar|opciones/.test(r)), rutina);

const sinPilas = pilasRules({});
check("fuera de Pilas: sin mencionar bloques", sinPilas.length === 3 && !sinPilas.some((r) => /comprobar|opciones/.test(r)), sinPilas);

check("PILAS_RULES=0 las apaga", pilasRules({ PILAS_RUN_ID: "r1", PILAS_RULES: "0" }).length === 0, null);

// Peso: el texto que se suma al prompt (≈ 4 caracteres por token).
const chars = conv.reduce((n, r) => n + r.length + 3, 0);
check(`peso acotado (${chars} caracteres ≈ ${Math.round(chars / 4)} tokens)`, chars < 500, chars);

if (fails) {
  console.error(`\n${fails} fallas`);
  process.exit(1);
}
console.log("\nreglas OK");
