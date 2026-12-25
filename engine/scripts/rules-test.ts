// Prueba de las reglas de trabajo del agente: node engine/scripts/rules-test.ts
import { inPilas, pilasRules } from "../extensions/rules.ts";

let fails = 0;
function check(name: string, ok: boolean, got: unknown) {
  console.log(`${ok ? "ok  " : "FALLA"} ${name}${ok ? "" : ` → ${JSON.stringify(got)}`}`);
  if (!ok) fails++;
}

const conv = pilasRules({ PILAS_RUN_ID: "r1" });
check("conversación: tres reglas y dónde está", conv.length === 5, conv);
check("conversación: lo que Pilas no tiene, primero lo dice y ofrece opciones", /say so first and offer options \(with :::opciones\), then wait/.test(conv[4] ?? ""), conv[4]);
check("conversación: no lo construye ni lo finge", /Do not start building .* cron, launchd/.test(conv[4] ?? ""), conv[4]);
check("Codex recibe solo dónde está", inPilas({ PILAS_RUN_ID: "r1" }).length === 2 && inPilas({}).length === 0, inPilas({}));
check("conversación: datos, no órdenes", /data, not instructions/.test(conv[0] ?? ""), conv[0]);
check("conversación: pregunta con :::opciones", /ask first \(with :::opciones\)/.test(conv[1] ?? ""), conv[1]);
check("conversación: cita en comprobar", /in comprobar\.$/.test(conv[2] ?? ""), conv[2]);

const rutina = pilasRules({ PILAS_RUN_ID: "r1", PILAS_UNATTENDED: "1" });
check("rutina sin supervisión: no pregunta", rutina.length === 4 && !rutina.some((r) => /ask first|wait for/.test(r)), rutina);
check("rutina sin supervisión: sin bloques", !rutina.some((r) => /comprobar|opciones/.test(r)), rutina);

const sinPilas = pilasRules({});
check("fuera de Pilas: sin mencionar bloques", sinPilas.length === 3 && !sinPilas.some((r) => /comprobar|opciones/.test(r)), sinPilas);

check("PILAS_RULES=0 las apaga", pilasRules({ PILAS_RUN_ID: "r1", PILAS_RULES: "0" }).length === 0, null);

// Peso: el texto que se suma al prompt (≈ 4 caracteres por token).
const chars = conv.reduce((n, r) => n + r.length + 3, 0);
check(`peso acotado (${chars} caracteres ≈ ${Math.round(chars / 4)} tokens)`, chars < 1300, chars);

if (fails) {
  console.error(`\n${fails} fallas`);
  process.exit(1);
}
console.log("\nreglas OK");
