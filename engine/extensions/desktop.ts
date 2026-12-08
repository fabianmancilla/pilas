/**
 * Pilas · control del escritorio (cua-driver por MCP).
 *
 * - Solo la sesión principal: el servidor se registra con `pi.registerMcpServer` (alcance de sesión)
 *   desde esta extensión `-e`, que los subagentes no cargan → nunca pelean por el mouse.
 * - 0 tokens hasta usarse: exposición `hidden` + un conjunto curado en `deferred` (el modelo las
 *   encuentra con `tool_search` cuando necesita el escritorio).
 * - Versión fijada (engine/lib/tools-install.ts): Pilas la descarga, verifica y arranca sola; el
 *   proceso cuelga de Pi, así que muere con él (Job Object).
 * - Telemetría de cua apagada solo para esta copia (CUA_TELEMETRY=0); `run_script` deshabilitado.
 * - Permisos: las acciones (clic, teclear, abrir apps…) pasan por el guardián; mirar no pregunta.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripOldImages } from "../lib/images.ts";
import { CUA_DRIVER, ensureTool, exePath, isInstalled } from "../lib/tools-install.ts";

const KEEP_IMAGES = Number(process.env.PILAS_KEEP_SCREENSHOTS) || 2;

export const SERVER = "escritorio";

/** Herramientas que el modelo puede encontrar. El resto queda oculto (config, portapapeles, matar procesos, descargas…). */
const DEFERRED = [
  "list_apps", "list_windows", "launch_app", "bring_to_front", "set_window_frame",
  "get_window_state", "get_desktop_state", "get_screen_size", "get_cursor_position", "zoom", "verify_state",
  "click", "double_click", "right_click", "drag", "scroll", "type_text", "press_key", "hotkey", "set_value", "invoke_menu", "run_steps",
  "get_guide",
  "browser_prepare", "get_browser_state", "page", "browser_navigate", "browser_click", "browser_type", "browser_pointer", "browser_select", "browser_dialog",
];

type UI = { notify: (msg: string, type?: "info" | "warning" | "error") => void };

export default function (pi: ExtensionAPI) {
  if (process.platform !== "win32" || process.env.PILAS_DESKTOP === "0") return;
  let ui: UI | undefined;
  let registered = false;

  const register = () => {
    if (registered) return;
    registered = true;
    pi.registerMcpServer(SERVER, {
      command: exePath(CUA_DRIVER),
      args: ["mcp"],
      env: { CUA_TELEMETRY: "0", CUA_DRIVER_DISABLE_RUN_SCRIPT: "1" },
      exposure: "hidden",
      toolExposure: Object.fromEntries(DEFERRED.map((t) => [t, "deferred"])),
      description:
        "Control del escritorio de Windows: ver ventanas y capturas, hacer clic, teclear y abrir apps nativas o el navegador. Úsalo solo cuando la tarea necesite la interfaz gráfica; las acciones piden permiso al usuario.",
    } as any);
  };

  if (isInstalled(CUA_DRIVER)) {
    register();
  } else {
    // Primera vez: se descarga sola (versión fijada + SHA-256) y se conecta al terminar.
    void ensureTool(CUA_DRIVER, (msg) => ui?.notify(`Escritorio: ${msg}`, "info"))
      .then(register)
      .catch((err) => ui?.notify(`Escritorio: no pude instalar cua-driver (${err instanceof Error ? err.message : err}).`, "error"));
  }

  pi.on("session_start", async (_e, ctx: any) => {
    ui = ctx.ui as UI;
  });

  // Solo las últimas capturas viajan al modelo (las viejas ya no sirven y cuestan tokens en cada llamada).
  pi.on("context", async (event: any) => {
    const { messages, stripped } = stripOldImages(event.messages as any[], KEEP_IMAGES);
    if (stripped) return { messages };
  });
}
