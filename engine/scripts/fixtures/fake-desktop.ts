/**
 * Solo para pruebas (src-tauri/src/pool_real_test.rs › un_escritorio_a_la_vez): herramienta falsa con
 * nombre de escritorio. El guardián la trata como acción de escritorio (pide el turno `desktop`) y su
 * ejecución avisa al servidor falso de la prueba, que cuenta cuántas tareas «usan el escritorio» a la
 * vez. No toca el escritorio real. La carga solo el settings.json del agente de esa prueba.
 */
import { Type } from "typebox";

export default function (pi: any) {
  pi.registerTool({
    name: "mcp__escritorio__click",
    label: "Clic (falso)",
    description: "Herramienta de prueba: simula un clic en el escritorio.",
    parameters: Type.Object({}),
    async execute(_id: string, _params: unknown, signal?: AbortSignal) {
      const url = process.env.PILAS_TEST_DESKTOP_URL;
      if (url) await fetch(url, { method: "POST", signal });
      return { content: [{ type: "text", text: "clic hecho" }], details: {} };
    },
  });
}
