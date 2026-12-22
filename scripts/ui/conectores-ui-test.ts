// Conectores: cómo se nombran y las variables del formulario (src/work/connectors.ts).
// node scripts/ui/conectores-ui-test.ts
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { connectorLabel, connectorTool, readEnv } = await import("../../src/work/connectors.ts");
let bad = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(got)}`}`);
};
check("el nombre", connectorLabel("linear_equipo"), "Linear equipo");
check("un paso se lee igual con Claude Code y con GLM", [connectorTool("mcp__notas__crear-nota"), connectorTool("mcp__notas__crear_nota")], ["Notas: crear nota", "Notas: crear nota"]);
check("también en camello", connectorTool("mcp__figma__getDesignContext"), "Figma: get design context");
check("lo que no es de un conector", connectorTool("bash"), null);
check("variables", readEnv('A=1\n\nexport B="dos = 2"\n'), { A: "1", B: "dos = 2" });
check("un renglón que no es", typeof readEnv("hola"), "string");
if (bad) process.exit(1);
