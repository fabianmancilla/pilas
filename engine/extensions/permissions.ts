/**
 * Pilas · permisos (solo sesión principal). Le da al guardián (engine/guard/) la forma de
 * preguntarle al usuario, publica el estado a la UI y expone los comandos de control.
 *
 * - Pregunta con un diálogo `select` (la UI lo muestra sin bloquear la ventana). Espera tu respuesta sin límite; si quien
 *   preguntó se va (lo detuviste), la tarjeta se cierra sola.
 * - "Permitir en esta sesión" vale para la misma clase de acción hasta la próxima sesión.
 * - /pilas-permissions <seguro|estricto|auto> [--sesion], /pilas-permissions-reset
 *   Con --sesion cambia solo esta conversación (lo que pide Pilas desde el encabezado de una tarea);
 *   sin él también queda como modo global en permissions.json.
 * - Widget "pilas:permissions": { mode, allows, asking, local: { model, waiting } }.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardRuntime, type Decision } from "../lib/guard-runtime.ts";
import { MODES, type Mode } from "../lib/policy.ts";

const WIDGET_KEY = "pilas:permissions";
/** Cierra en Pilas la tarjeta de un diálogo que se abandonó (runs.rs › DIALOG_KEY). */
const DIALOG_KEY = "pilas:dialogo";
const OPTIONS = ["Permitir una vez", "Permitir en esta sesión", "Rechazar"] as const;

type UI = {
  select: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
  setWidget: (key: string, lines: string[] | undefined) => void;
  notify: (msg: string, type?: "info" | "warning" | "error") => void;
};

export default function (pi: ExtensionAPI) {
  const rt = guardRuntime();
  let ui: UI | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const publish = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      try {
        ui?.setWidget(WIDGET_KEY, [JSON.stringify(rt.snapshot())]);
      } catch {
        /* UI no lista */
      }
    }, 100);
  };
  rt.onChange(publish);

  rt.asker = async (req, gone): Promise<Decision> => {
    if (!ui) return "deny";
    const title = `🔐 ${req.who} quiere ${req.reason}:\n${req.detail}`;
    const choice = await ui.select(title, [...OPTIONS], { signal: gone });
    if (choice === OPTIONS[0]) return "once";
    if (choice === OPTIONS[1]) return "session";
    // Pi no dice el id del diálogo: se cierra por su título.
    if (choice === undefined && gone.aborted) ui.setWidget(DIALOG_KEY, [JSON.stringify({ closedTitle: title })]);
    return "deny";
  };

  pi.on("session_start", async (event: any, ctx: any) => {
    ui = ctx.ui as UI;
    // Lo permitido "en esta sesión" no pasa a otra conversación.
    if (event?.reason !== "reload") rt.sessionAllows.clear();
    publish();
  });

  pi.registerCommand("pilas-permissions", {
    description: "Pilas: modo de permisos (seguro | estricto | auto); --sesion = solo esta conversación",
    handler: async (args, ctx: any) => {
      const [mode, flag] = (args ?? "").trim().split(/\s+/) as [Mode, string | undefined];
      if (!MODES.includes(mode)) {
        ctx.ui.notify(`Modo desconocido «${mode}». Usa: ${MODES.join(", ")}.`, "warning");
        return;
      }
      rt.setMode(mode, flag !== "--sesion");
      publish();
    },
  });

  pi.registerCommand("pilas-permissions-reset", {
    description: "Pilas: olvida lo permitido en esta sesión",
    handler: async () => {
      rt.sessionAllows.clear();
      rt.changed();
    },
  });
}
