// Conectores: cómo se nombran y las variables del formulario (src/work/connectors.ts).
// node scripts/ui/conectores-ui-test.ts
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { connectorLabel, connectorTool, projectAt, readEnv, toggleWhere, whereLabel } = await import("../../src/work/connectors.ts");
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
const places = [{ id: "general", name: "General", folder: "/u/Pilas/General" }, { id: "a", name: "Tienda", folder: "/u/dev/tienda" }, { id: "b", name: "Blog", folder: "C:\\Dev\\Blog" }];
check("dónde vale", [undefined, [], ["a"], ["a", "general"], ["borrado"]].map((p) => whereLabel(p, places)), ["En todos", "En ninguno", "Solo en Tienda", "En 2 proyectos", "En ninguno"]);
check("un nombre largo se cuenta, no se corta", whereLabel(["l"], [{ id: "l", name: "Investigación de mercado 2027" }]), "En 1 proyecto");
check("marcar uno deja de ser en todos; quitar el último es en ninguno", [toggleWhere(undefined, "a"), toggleWhere(["a"], "b"), toggleWhere(["a"], "a"), toggleWhere(["a"], null) ?? "todos"], [["a"], ["a", "b"], [], "todos"]);
check("el proyecto de esa carpeta", [projectAt("/u/dev/tienda/", places)?.id, projectAt("c:/dev/blog", places)?.id, projectAt("/u/dev/tienda/api", places)?.id ?? null, projectAt(undefined, places)?.id ?? null], ["a", "b", null, null]);
if (bad) process.exit(1);
