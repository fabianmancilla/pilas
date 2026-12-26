/**
 * Codex CLI dentro de Pilas: lo que no depende de un proceso (probado con
 * engine/scripts/codex-worker-test.mjs). Lo usa engine/workers/codex-rpc.ts.
 *
 * ── Permisos: modo de Pilas → sandbox de Codex ──────────────────────────────────────────────────────
 *
 * Codex corre con TRES capas; ninguna le da más de lo que Pilas daría:
 *
 * 1. El guardián de Pilas (la que decide). Un hook PreToolUse de Codex (`-c hooks.PreToolUse=…`, en
 *    TODAS las herramientas locales: comandos, `apply_patch`, MCP) le pregunta a Pilas antes de cada
 *    herramienta; Pilas decide con engine/lib/policy.ts (`classify`) en el modo de la conversación y te
 *    pregunta con la misma tarjeta 🔐. Si Pilas no responde, el hook niega.
 * 2. El sandbox de Codex (el piso, lo aplica el sistema operativo: Seatbelt en macOS, el sandbox de
 *    Windows). Aunque el guardián fallara, Codex no puede pasar de aquí:
 *
 *    | Modo de Pilas            | Pilas sin preguntar                          | `sandbox_mode`    | Red  | Aprobación |
 *    |--------------------------|----------------------------------------------|-------------------|------|------------|
 *    | mirar («Solo mirar»)     | leer, comandos que solo leen                 | `read-only`       | no   | `never`    |
 *    | estricto                 | leer (todo lo demás pregunta)                | `workspace-write` | no   | `never`    |
 *    | seguro (por defecto)     | escribir en el proyecto, comandos no riesgosos | `workspace-write` | no   | `never`    |
 *    | auto («Sin preguntar»)   | todo, también fuera del proyecto             | `workspace-write` | sí   | `never`    |
 *
 *    - `danger-full-access` y `--dangerously-bypass-approvals-and-sandbox` NUNCA se usan: ni «auto» los
 *      pide (Codex sin sandbox no tiene a nadie que lo vigile si el hook falla). Con Codex, «auto» queda
 *      en la carpeta del proyecto (con red); lo de fuera no se puede aunque Pilas lo permitiera.
 *    - En «mirar», lo que permitas en la tarjeta 🔐 que escriba igual no se hace: el sandbox es de solo
 *      lectura. Es a propósito (el piso no se mueve con un clic).
 *    - Aprobación `never`: Codex nunca pide salir del sandbox; si algo falla por el sandbox, el modelo lo
 *      ve como error y sigue.
 *    - El sandbox se fija al lanzar cada proceso (uno por mensaje). Si cambias de modo a media tarea, el
 *      guardián usa el modo nuevo de inmediato; el sandbox, desde el siguiente mensaje.
 * 3. Vigilancia: si Codex corre una herramienta sin pasar por el hook (o el hook no se cargó: un
 *    `requirements.toml` de empresa que los apaga, otra versión de Codex), el trabajador lo detecta y
 *    detiene todo. El hook de SessionStart es el «canario»: corre antes de la primera petición al
 *    modelo, así que si llega un evento del modelo sin canario, los hooks no están.
 *
 * Además: `--ignore-user-config` (sin los servidores MCP, plugins ni reglas de tu ~/.codex/config.toml:
 * control del escritorio, navegador… y sin proyectos «de confianza», así los `.codex/` del repositorio
 * no aportan hooks ni configuración), `--ignore-rules` (las reglas `.rules` no aprueban comandos) y
 * `--dangerously-bypass-hook-trust`, que solo hace que corran los hooks de Pilas sin el paso de
 * «confiar» de `/hooks` (hooks de usuario en `~/.codex/hooks.json`, si los hubiera, también correrían).
 */
import { isOperate } from "./operar.ts";
import { MODES, type Mode } from "./policy.ts";

/** Lo que Codex recibe para un modo de Pilas. */
export type Sandbox = { sandbox: "read-only" | "workspace-write"; network: boolean; approval: "never" };

export function sandboxFor(mode: Mode | string): Sandbox {
  switch (mode) {
    case "auto":
    case "seguro":
    case "estricto":
      // Con internet (decisión de Fabian, 12 dic: `npm install`, `git pull`, etc.); los comandos siguen
      // pasando por el guardián de Pilas y solo escriben dentro de la carpeta del proyecto.
      return { sandbox: "workspace-write", network: true, approval: "never" };
    default:
      // «mirar» y cualquier modo que no conozcamos: lo más restrictivo.
      return { sandbox: "read-only", network: false, approval: "never" };
  }
}

/** Qué limita el sandbox de Codex por encima del guardián, por modo (para la UI). */
export function sandboxNote(mode: Mode | string): string | null {
  if (mode === "mirar") return "Con Codex, «Solo mirar» no escribe nada, aunque lo permitas en la tarjeta (sandbox de solo lectura).";
  if (mode === "auto") return "Con Codex, «Sin preguntar» trabaja solo dentro de la carpeta del proyecto (sandbox de Codex).";
  return "Con Codex, los comandos solo escriben dentro de la carpeta del proyecto (sandbox de Codex).";
}

/** Valor TOML de una cadena (JSON es un subconjunto válido de las cadenas básicas de TOML). */
const toml = (s: string) => JSON.stringify(s);

export type HookCommands = { start: string; gate: string; post: string };

/** El comando de un hook: Node + el script + la fase, con comillas (en Windows Codex lo corre con
 *  `cmd /C "<comando>"`, que respeta `"ruta con espacios" args`; en Unix, `$SHELL -lc`). */
export function hookCommand(node: string, script: string, phase: string): string {
  return `"${node}" "${script}" ${phase}`;
}

/**
 * Argumentos de `codex exec` (o `codex exec resume`) que fijan permisos y hooks. Van con `-c` porque
 * `exec resume` no acepta `--sandbox`. Sin `danger-full-access` ni `--dangerously-bypass-approvals-and-sandbox`.
 */
export function permissionArgs(mode: Mode | string, hooks: HookCommands, opts: { windowsSandbox?: string; tools?: { command: string; script: string }; connectors?: { command: string; script: string; servers: { name: string; env: string[] }[] } } = {}): string[] {
  const s = sandboxFor(mode);
  const hook = (command: string, timeout: number) => `{type="command",command=${toml(command)},timeout=${timeout}}`;
  const args = [
    "--ignore-user-config",
    "--ignore-rules",
    "--enable",
    "hooks",
    "--dangerously-bypass-hook-trust",
    "-c",
    `sandbox_mode=${toml(s.sandbox)}`,
    "-c",
    `approval_policy=${toml(s.approval)}`,
    "-c",
    `sandbox_workspace_write.network_access=${s.network}`,
    // Las variables de Pilas (la dirección del guardián, el diario…) no llegan a los comandos del modelo.
    "-c",
    `shell_environment_policy.exclude=["PILAS_*"]`,
    "-c",
    `hooks.SessionStart=[{hooks=[${hook(hooks.start, 30)}]}]`,
    // 600 s: el hook espera a que respondas un permiso, que con Codex vence a los 5 min (codex-rpc.ts).
    "-c",
    `hooks.PreToolUse=[{matcher="*",hooks=[${hook(hooks.gate, 600)}]}]`,
    "-c",
    `hooks.PostToolUse=[{matcher="apply_patch",hooks=[${hook(hooks.post, 60)}]}]`,
  ];
  // En Windows, `--ignore-user-config` también ignora qué sandbox preparaste (`[windows] sandbox`): se
  // repite aquí; sin uno preparado, `unelevated` (no necesita administrador).
  if (opts.windowsSandbox) args.push("-c", `windows.sandbox=${toml(opts.windowsSandbox)}`);
  // Las herramientas de Pilas (rutinas, tareas y proyectos: engine/lib/operar.ts), por el mismo servidor MCP que
  // usa Claude Code. `approve` es solo de este servidor: con `approval_policy = never` Codex cancela la llamada sin
  // preguntar («user cancelled MCP tool call», 0.147); quien pregunta es Pilas. La espera cubre tu respuesta.
  if (opts.tools) {
    const set = (key: string, value: string) => args.push("-c", `mcp_servers.pilas.${key}=${value}`);
    set("command", toml(opts.tools.command));
    set("args", `[${toml(opts.tools.script)}]`);
    set("env_vars", `["PILAS_CC_URL","PILAS_TOOLS"]`);
    set("default_tools_approval_mode", toml("approve"));
    set("tool_timeout_sec", "600");
  }
  // Los conectores (engine/lib/conectores.ts), cada uno por su puente. `approve` por lo mismo: el permiso lo decide el
  // hook PreToolUse, que pasa por cada llamada. El puente contesta aunque el servicio no conecte; se le da ese rato.
  for (const c of opts.connectors?.servers ?? []) {
    const set = (key: string, value: string) => args.push("-c", `mcp_servers.${c.name}.${key}=${value}`);
    set("command", toml(opts.connectors!.command));
    set("args", `[${toml(opts.connectors!.script)},${toml(c.name)}]`);
    set("env_vars", `[${[...new Set(["PILAS_CC_URL", "PI_CODING_AGENT_DIR", "PILAS_PROJECT_ID", ...c.env])].map(toml).join(",")}]`);
    set("default_tools_approval_mode", toml("approve"));
    set("startup_timeout_sec", "30");
    set("tool_timeout_sec", "600");
  }
  return args;
}

/** Banderas que NUNCA deben salir de Pilas hacia Codex. */
export const FORBIDDEN = ["danger-full-access", "--dangerously-bypass-approvals-and-sandbox", "--full-auto", "--yolo"];

/** Para pruebas: todos los modos conocidos. */
export const ALL_MODES: string[] = [...MODES];

// ─────────────────────────── Herramientas de Codex → las de Pi ───────────────────────────

export type PatchFile = { kind: "add" | "update" | "delete"; path: string; moveTo?: string; content?: string; edits: { oldText: string; newText: string }[] };

/** Lee un parche de `apply_patch` (`*** Begin Patch` … `*** End Patch`). */
export function parsePatch(text: string): PatchFile[] {
  const files: PatchFile[] = [];
  let cur: PatchFile | undefined;
  let hunk: { old: string[]; neu: string[] } | undefined;
  const closeHunk = () => {
    if (cur && hunk && (hunk.old.length || hunk.neu.length)) cur.edits.push({ oldText: hunk.old.join("\n"), newText: hunk.neu.join("\n") });
    hunk = undefined;
  };
  const closeFile = () => {
    closeHunk();
    if (cur?.kind === "add") cur.content = cur.edits.map((e) => e.newText).join("\n");
    if (cur) files.push(cur);
    cur = undefined;
  };
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(raw);
    if (m) {
      closeFile();
      cur = { kind: m[1].toLowerCase() as PatchFile["kind"], path: m[2].trim(), edits: [] };
      if (cur.kind === "add") hunk = { old: [], neu: [] };
      continue;
    }
    if (!cur) continue;
    const mv = /^\*\*\* Move to: (.+)$/.exec(raw);
    if (mv) {
      cur.moveTo = mv[1].trim();
      continue;
    }
    if (/^\*\*\* End (Patch|of File)/.test(raw)) {
      if (raw.startsWith("*** End Patch")) closeFile();
      continue;
    }
    if (raw.startsWith("@@")) {
      closeHunk();
      hunk = { old: [], neu: [] };
      continue;
    }
    if (cur.kind === "delete") continue;
    hunk ??= { old: [], neu: [] };
    const c = raw[0];
    const body = raw.slice(1);
    if (c === "+") hunk.neu.push(body);
    else if (c === "-") hunk.old.push(body);
    else if (c === " ") {
      hunk.old.push(body);
      hunk.neu.push(body);
    }
  }
  closeFile();
  return files;
}

/** Las rutas que toca un parche (también el destino de un «Move to»). */
export function patchPaths(files: PatchFile[]): string[] {
  return [...new Set(files.flatMap((f) => (f.moveTo ? [f.path, f.moveTo] : [f.path])))];
}

export type PiCall = { name: string; args: Record<string, any> };

/**
 * Herramienta de Codex (como llega al hook PreToolUse) → la(s) de Pi equivalente(s), para la política.
 * Un parche que toca varios archivos son varias escrituras: cada una pasa por `classify`.
 */
export function asPiCalls(tool: string, input: any, platform: NodeJS.Platform = process.platform): PiCall[] {
  switch (tool) {
    case "Bash":
    case "exec_command":
    case "shell":
    case "local_shell": {
      const command = typeof input?.command === "string" ? input.command : Array.isArray(input?.command) ? input.command.join(" ") : String(input?.cmd ?? "");
      // En Windows Codex corre los comandos con PowerShell.
      return [{ name: platform === "win32" ? "powershell" : "bash", args: { command } }];
    }
    case "apply_patch":
    case "Edit":
    case "Write": {
      const files = parsePatch(String(input?.command ?? input?.patch ?? input?.input ?? ""));
      if (!files.length) return [{ name: "edit", args: { path: "", edits: [] } }];
      const calls: PiCall[] = [];
      for (const f of files) {
        if (f.kind === "add") calls.push({ name: "write", args: { path: f.path, content: f.content ?? "" } });
        else calls.push({ name: "edit", args: { path: f.path, edits: f.edits } });
        if (f.moveTo) calls.push({ name: "write", args: { path: f.moveTo, content: "" } });
      }
      return calls;
    }
    case "update_plan": {
      const plan: any[] = Array.isArray(input?.plan) ? input.plan : [];
      return [{ name: "task_plan", args: { steps: plan.map((p) => String(p.step ?? "")), done: plan.filter((p) => p.status === "completed").length } }];
    }
    case "spawn_agent":
    case "Agent":
      return [{ name: "Agent", args: { description: input?.description ?? input?.agent_type, prompt: input?.message ?? input?.prompt } }];
    default:
      return [{ name: ownTool(tool), args: input ?? {} }];
  }
}

/** `mcp__pilas__routine_manage` → `routine_manage`: las de Pilas se llaman igual con cualquier motor. */
export const ownTool = (tool: string): string => (isOperate(tool.replace(/^mcp__pilas__/, "")) ? tool.replace(/^mcp__pilas__/, "") : tool);

/** Herramientas de Codex que no cambian nada fuera de la conversación. */
const CODEX_HARMLESS = new Set(["update_plan", "view_image", "request_user_input", "spawn_agent", "Agent", "wait", "send_input", "close_agent", "resume_agent"]);

/** ¿Es una herramienta que Pilas no conoce y que, en «mirar»/«estricto», debe preguntar? */
export function unknownTool(tool: string): boolean {
  return !CODEX_HARMLESS.has(tool) && !["Bash", "exec_command", "shell", "local_shell", "apply_patch", "Edit", "Write"].includes(tool) && !tool.startsWith("mcp__");
}

/** Tipo de evento JSONL que produce una herramienta que pasó por el hook (para la vigilancia). */
export function itemKind(tool: string): "command" | "patch" | "mcp" | null {
  if (["Bash", "exec_command", "shell", "local_shell"].includes(tool)) return "command";
  if (["apply_patch", "Edit", "Write"].includes(tool)) return "patch";
  if (tool.startsWith("mcp__")) return "mcp";
  return null;
}

/** El mensaje de error de Codex, sin el JSON de la API alrededor. */
export function codexError(message: unknown): string {
  const text = typeof message === "string" ? message : JSON.stringify(message ?? "");
  try {
    const o = JSON.parse(text);
    const inner = o?.error?.message ?? o?.message;
    if (typeof inner === "string" && inner) return inner;
  } catch {
    /* no es JSON */
  }
  return text;
}

/** Uso de un turno: `turn.completed.usage` es el total del hilo (acumulado), así que va la diferencia. */
export type CodexUsage = { input_tokens?: number; cached_input_tokens?: number; cache_write_input_tokens?: number; output_tokens?: number };
export function usageDelta(total: CodexUsage, before: CodexUsage | undefined) {
  const n = (u: CodexUsage | undefined, k: keyof CodexUsage) => Number(u?.[k]) || 0;
  // Si el total bajó (otro hilo, Codex lo reinició), el total entero es de este turno.
  const reset = n(total, "input_tokens") < n(before, "input_tokens") || n(total, "output_tokens") < n(before, "output_tokens");
  const b = reset ? undefined : before;
  const input = Math.max(0, n(total, "input_tokens") - n(b, "input_tokens"));
  const cached = Math.max(0, n(total, "cached_input_tokens") - n(b, "cached_input_tokens"));
  return {
    // Como Pi: `input` sin lo que salió de la caché.
    input: Math.max(0, input - cached),
    cacheRead: cached,
    cacheWrite: Math.max(0, n(total, "cache_write_input_tokens") - n(b, "cache_write_input_tokens")),
    output: Math.max(0, n(total, "output_tokens") - n(b, "output_tokens")),
  };
}
