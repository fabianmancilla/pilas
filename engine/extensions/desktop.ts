/**
 * Pilas · control del escritorio (cua-driver por MCP), en Windows y macOS (Linux: apagado).
 *
 * - Solo la sesión principal: el servidor se registra con `pi.registerMcpServer` (alcance de sesión)
 *   desde esta extensión `-e`, que los subagentes no cargan → nunca pelean por el mouse.
 * - 0 tokens hasta usarse: exposición `hidden` + un conjunto curado en `deferred` (el modelo las
 *   encuentra con `tool_search` cuando necesita el escritorio).
 * - Versión fijada por plataforma (engine/lib/tools-install.ts): Pilas la descarga, verifica y arranca
 *   sola; el proceso cuelga de Pi, así que muere con él (Job Object en Windows).
 * - Telemetría de cua apagada solo para esta copia (CUA_TELEMETRY=0); `run_script` deshabilitado.
 * - Permisos: las acciones (clic, teclear, abrir apps…) pasan por el guardián; mirar no pregunta.
 * - macOS: `mcp --direct` + `CUA_DRIVER_EMBEDDED=1`. El driver corre en su propio proceso hijo de Pi (no
 *   lanza /Applications/CuaDriver.app ni usa su socket compartido) y nunca muestra diálogos de permisos.
 *   macOS atribuye Accesibilidad y Grabación de pantalla al proceso responsable: Pilas (en desarrollo, la
 *   terminal desde la que se abrió). La guía está en Ajustes › Control del escritorio (Settings.tsx).
 *   Fuente: Skills/cua-driver/EMBEDDING.md y `cua-driver mcp --help` de cua-driver-rs 0.52.0.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripOldImages } from "../lib/images.ts";
import { cuaDriverFor, ensureTool, exePath, isInstalled } from "../lib/tools-install.ts";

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

/** En macOS existen las mismas (cua-driver-rs 0.52.0: platform-macos/src/tools/mod.rs y las comunes del núcleo)
 *  más `check_permissions`, que en modo embebido solo lee el estado y nunca pide permisos. */
export function deferredFor(platform: string): string[] {
  return platform === "darwin" ? [...DEFERRED, "check_permissions"] : DEFERRED;
}

/** Lo que el modelo lee cuando una herramienta del escritorio falla por permisos de macOS. */
export const SETTINGS_HINT =
  "Pilas: a macOS le falta un permiso para controlar el escritorio (Accesibilidad para hacer clic y teclear; Grabación de pantalla para ver ventanas y capturas). " +
  "No reintentes ni intentes darlo tú: dile al usuario que abra Pilas › Ajustes › Control del escritorio, dé el permiso que falta y, si es Grabación de pantalla, salga de Pilas y la vuelva a abrir.";

const WIN_DESCRIPTION =
  "Control del escritorio de Windows: ver ventanas y capturas, hacer clic, teclear y abrir apps nativas o el navegador. Úsalo solo cuando la tarea necesite la interfaz gráfica; las acciones piden permiso al usuario.";
const MAC_DESCRIPTION =
  "Control del escritorio de macOS: ver ventanas y capturas, hacer clic, teclear y abrir apps nativas o el navegador. Úsalo solo cuando la tarea necesite la interfaz gráfica; las acciones piden permiso al usuario. " +
  "Necesita los permisos de Accesibilidad y Grabación de pantalla de macOS: si algo falla o llega sin captura ni árbol de la ventana, revisa con check_permissions y, si falta uno, pídele al usuario que lo dé en Pilas › Ajustes › Control del escritorio.";

/** Cómo se registra el servidor en cada plataforma (Windows: igual que siempre). */
export function serverSpec(platform: string, command: string) {
  const mac = platform === "darwin";
  return {
    command,
    args: mac ? ["mcp", "--direct"] : ["mcp"],
    env: mac
      ? { CUA_TELEMETRY: "0", CUA_DRIVER_DISABLE_RUN_SCRIPT: "1", CUA_DRIVER_EMBEDDED: "1", CUA_DRIVER_HOST_BUNDLE_ID: "com.efeemece.pilas" }
      : { CUA_TELEMETRY: "0", CUA_DRIVER_DISABLE_RUN_SCRIPT: "1" },
    exposure: "hidden",
    toolExposure: Object.fromEntries(deferredFor(platform).map((t) => [t, "deferred"])),
    description: mac ? MAC_DESCRIPTION : WIN_DESCRIPTION,
  };
}

/** macOS: ¿el resultado dice que falta Accesibilidad o Grabación de pantalla? check_permissions trae
 *  `{accessibility, screen_recording}` y escribe «❌ Accessibility: NOT granted.»; lo demás, en inglés. */
export function missingPermission(content: { type: string; text?: string }[] | undefined, structured?: unknown): boolean {
  const s = structured as { accessibility?: unknown; screen_recording?: unknown } | undefined;
  if (s && typeof s === "object" && (s.accessibility === false || s.screen_recording === false)) return true;
  const text = (content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("\n");
  return (
    /\b(accessibility|screen recording|screen capture)\b[^\n]{0,80}\b(not granted|denied|not authorized|not trusted|missing|required|disabled)\b/i.test(text) ||
    /\bnot (a )?trusted accessibility client\b/i.test(text) ||
    /\b(grant|enable) (the )?(accessibility|screen recording)\b/i.test(text)
  );
}

type UI = { notify: (msg: string, type?: "info" | "warning" | "error") => void };

export default function (pi: ExtensionAPI) {
  const tool = cuaDriverFor(process.platform);
  if (!tool || process.env.PILAS_DESKTOP === "0") return;
  let ui: UI | undefined;
  let registered = false;

  const register = () => {
    if (registered) return;
    registered = true;
    pi.registerMcpServer(SERVER, serverSpec(process.platform, exePath(tool)) as any);
  };

  if (isInstalled(tool)) {
    register();
  } else {
    // Primera vez: se descarga sola (versión fijada + SHA-256) y se conecta al terminar.
    void ensureTool(tool, (msg) => ui?.notify(`Escritorio: ${msg}`, "info"))
      .then(register)
      .catch((err) => ui?.notify(`Escritorio: no pude instalar cua-driver (${err instanceof Error ? err.message : err}).`, "error"));
  }

  pi.on("session_start", async (_e, ctx: any) => {
    ui = ctx.ui as UI;
  });

  // macOS: sin permisos, que el modelo sepa a dónde mandar al usuario en vez de reintentar (y el usuario lo vea).
  if (process.platform === "darwin") {
    let warned = false;
    pi.on("tool_result", async (event: any) => {
      if (!String(event?.toolName ?? "").startsWith(`mcp__${SERVER}__`)) return;
      if (!missingPermission(event.content, event.structuredContent)) return;
      if (!warned) {
        warned = true;
        ui?.notify("Escritorio: a macOS le falta un permiso. Dalo en Ajustes › Control del escritorio.", "warning");
      }
      return { content: [...(event.content ?? []), { type: "text", text: SETTINGS_HINT }], structuredContent: event.structuredContent };
    });
  }

  // Solo las últimas capturas viajan al modelo (las viejas ya no sirven y cuestan tokens en cada llamada).
  pi.on("context", async (event: any) => {
    const { messages, stripped } = stripOldImages(event.messages as any[], KEEP_IMAGES);
    if (stripped) return { messages };
  });
}
