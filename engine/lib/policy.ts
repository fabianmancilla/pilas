/**
 * Política de permisos de Pilas: decide si una llamada a herramienta necesita aprobación.
 * Función pura (sin Pi), probada con `node engine/scripts/policy-test.ts`.
 *
 * Modos:
 *   seguro   (por defecto) pregunta solo lo riesgoso: borrar en masa, git destructivo/push,
 *            instalar en el sistema, ejecutar scripts descargados, tocar secretos,
 *            escribir fuera del proyecto y cualquier herramienta MCP (escritorio, etc.).
 *   estricto pregunta toda escritura, comando y herramienta MCP.
 *   auto     no pregunta nada (como Pi sin Pilas).
 */
import { homedir, tmpdir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";

export type Mode = "seguro" | "estricto" | "auto";
export const MODES: Mode[] = ["seguro", "estricto", "auto"];

export type Risk = {
  /** Clave para "permitir en esta sesión" (misma clave = misma clase de acción). */
  key: string;
  /** Por qué pregunta, en español. */
  reason: string;
  /** Qué se va a hacer (comando, ruta, herramienta). */
  detail: string;
};

type Rule = { id: string; re: RegExp; reason: string };

const SHELL_RULES: Rule[] = [
  { id: "borrado-recursivo", re: /\brm\s+(-[a-z]*\s+)*-[a-z]*r|\brm\s+--recursive|\b(rmdir|rd)\s+\/s|\bdel\s+(\/[a-z]\s+)*\/[sq]|Remove-Item\b[^|;&\n]*-Recurse/i, reason: "borrar carpetas o archivos en masa" },
  { id: "git-push", re: /\bgit\s+push\b/i, reason: "publicar cambios en un remoto (git push)" },
  { id: "git-destructivo", re: /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D|rebase\b|stash\s+(drop|clear)|checkout\s+--\s|checkout\s+\.(\s*$|\s*[;&|])|restore\s+(?!--staged)\S)/i, reason: "descartar cambios o reescribir la historia de git" },
  // `git stash` a secas aparta TODOS los cambios sin commit, también los de otras tareas que trabajan ahí.
  { id: "git-stash", re: /\bgit\s+stash(?=\s*($|[;&|)])|\s+(push|save)\b|\s+-)/i, reason: "apartar con git stash los cambios sin commit (también los de otras tareas)" },
  { id: "publicar-paquete", re: /\b(npm|pnpm|yarn)\s+(publish|unpublish)\b|\bcargo\s+publish\b|\btwine\s+upload\b/i, reason: "publicar un paquete" },
  { id: "instalar-sistema", re: /\b(npm|pnpm|yarn)\s+(i|install|add)\b[^|;&\n]*\s(-g|--global)\b|\b(winget|choco|scoop)\s+(install|uninstall|upgrade)\b|\bpip3?\s+install\b|\buv\s+tool\s+install\b|\bcargo\s+install\b|\bmsiexec\b|\bAdd-AppxPackage\b/i, reason: "instalar o desinstalar software" },
  { id: "script-remoto", re: /\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n]*\|\s*(sh|bash|zsh|iex|Invoke-Expression|powershell|pwsh|python)\b/i, reason: "descargar y ejecutar un script" },
  { id: "sistema", re: /\b(shutdown|restart-computer|stop-computer|diskpart|bcdedit|mkfs|sudo)\b|(^|[;&|]\s*)format(\.com)?\s+[a-z]:|\bFormat-Volume\b|\breg(\.exe)?\s+(add|delete|import)\b|\bsetx\b|\bsc(\.exe)?\s+(delete|stop|config|create)\b|\bSet-ExecutionPolicy\b|\bdd\s+if=/i, reason: "cambiar la configuración del sistema" },
  { id: "matar-procesos", re: /\btaskkill\b|\bStop-Process\b|\bkill\s+-9\b|\bpkill\b|\bkillall\b/i, reason: "terminar procesos" },
  { id: "secretos", re: /auth\.json|\.ssh[\\/]|id_(rsa|ed25519)|\.env(\.[a-z]+)?\b|credentials|\.npmrc|\.git-credentials/i, reason: "tocar credenciales o secretos" },
];

/**
 * Qué cambios sin commit descartaría (o apartaría) un comando de git: `"all"` (todo el árbol:
 * `reset --hard`, `clean -f`, `stash`, `checkout .`), las rutas que nombra (`checkout -- a b`,
 * `restore a b`) o `null` si no descarta nada. El guardián lo usa para no tocar los cambios de otras
 * tareas que trabajan en el mismo repositorio.
 */
export function discardTargets(command: string): "all" | string[] | null {
  let all = false;
  const paths: string[] = [];
  for (const part of command.split(/[;&|\n]+/)) {
    const m = /\bgit\s+(.*)$/i.exec(part.trim());
    if (!m) continue;
    const words = m[1].trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ""));
    const [sub, ...rest] = words;
    const files = (from: string[]) => from.filter((w) => w && !w.startsWith("-"));
    if (/^reset$/i.test(sub) && rest.includes("--hard")) all = true;
    else if (/^clean$/i.test(sub) && rest.some((w) => /^-[a-z]*f/i.test(w))) all = true;
    else if (/^stash$/i.test(sub) && (rest.length === 0 || /^(push|save)$/i.test(rest[0]) || rest[0].startsWith("-"))) all = true;
    else if (/^checkout$/i.test(sub) && (rest.includes("--") || rest[0] === ".")) {
      const named = rest.includes("--") ? files(rest.slice(rest.indexOf("--") + 1)) : ["."];
      if (named.some((w) => w === "." || /[*?]/.test(w))) all = true;
      else paths.push(...named);
    } else if (/^restore$/i.test(sub) && !(rest.includes("--staged") && !rest.includes("--worktree"))) {
      const named = files(rest.filter((w) => !/^--source=/.test(w)));
      if (named.length === 0 || named.some((w) => w === "." || /[*?]/.test(w))) all = true;
      else paths.push(...named);
    }
  }
  return all ? "all" : paths.length ? paths : null;
}

const SENSITIVE_PATH = /([\\/]\.git[\\/])|([\\/]\.ssh[\\/])|auth\.json$|\.env(\.[a-z]+)?$|\.npmrc$|\.git-credentials$/i;

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function abs(p: string, cwd: string): string {
  const expanded = p.startsWith("~") ? homedir() + p.slice(1) : p;
  return resolve(cwd, expanded);
}

const clip = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Herramientas MCP que solo observan (por nombre), por si el servidor no declara `readOnlyHint`. */
const MCP_READ_ONLY = /^(get_|list_|zoom$|verify_state$|page$|check_permissions$|health_report$)/;

/** Herramientas que solo leen: nunca preguntan. */
const READ_ONLY = new Set(["read", "grep", "find", "ls", "memory_search", "get_subagent_result", "tool_search"]);

/**
 * `null` = se permite sin preguntar. `project` = raíz del proyecto (escrituras dentro: libres en modo seguro).
 */
export function classify(
  mode: Mode,
  toolName: string,
  input: Record<string, any>,
  cwd: string,
  project: string,
  hints?: { readOnly?: boolean },
): Risk | null {
  if (mode === "auto" || READ_ONLY.has(toolName)) return null;

  if (toolName.startsWith("mcp__")) {
    const [, server = "mcp", tool = ""] = toolName.split("__");
    // Mirar (capturas, listas de ventanas) no pregunta; actuar sí. En estricto pregunta todo.
    if (mode !== "estricto" && (hints?.readOnly === true || MCP_READ_ONLY.test(tool))) return null;
    const reason = server === "escritorio" ? "controlar el escritorio (clic, teclado, abrir apps)" : `usar la herramienta externa «${server}»`;
    return { key: `mcp:${server}`, reason, detail: `${tool} ${clip(JSON.stringify(input ?? {}), 200)}` };
  }

  if (toolName === "bash" || toolName === "powershell") {
    const command = String(input?.command ?? "");
    for (const r of SHELL_RULES) {
      if (r.re.test(command)) return { key: `shell:${r.id}`, reason: r.reason, detail: clip(command) };
    }
    if (mode === "estricto") return { key: "shell:cualquiera", reason: "ejecutar un comando", detail: clip(command) };
    return null;
  }

  if (toolName === "write" || toolName === "edit") {
    const target = abs(String(input?.path ?? ""), cwd);
    if (SENSITIVE_PATH.test(target)) return { key: `archivo:${target}`, reason: "modificar un archivo sensible", detail: target };
    const allowed = inside(target, project) || inside(target, tmpdir());
    if (!allowed) return { key: `fuera:${project}`, reason: "escribir fuera del proyecto", detail: target };
    if (mode === "estricto") return { key: "escritura:proyecto", reason: "modificar archivos del proyecto", detail: target };
    return null;
  }

  if (toolName === "claude_code") {
    const where = abs(String(input?.cwd || cwd), cwd);
    const edits = input?.mode !== "plan";
    if (edits && !inside(where, project)) return { key: `claude:fuera:${where}`, reason: "que Claude Code edite fuera del proyecto", detail: where };
    if (edits && mode === "estricto") return { key: "claude:editar", reason: "que Claude Code edite archivos", detail: clip(String(input?.task ?? ""), 200) };
    return null;
  }

  if (toolName === "skill_manage") {
    // Escribir procedimientos propios es parte de aprender: libre en "seguro", salvo scripts y borrar.
    const name = String(input?.name ?? "");
    if (input?.action === "delete") return { key: `skill:borrar:${name}`, reason: `borrar el skill «${name}»`, detail: name };
    if (input?.action === "write_file" && /^scripts[\\/]/.test(String(input?.path ?? ""))) {
      return { key: `skill:script:${name}`, reason: `guardar un script ejecutable en el skill «${name}»`, detail: `${input.path}\n${clip(String(input?.content ?? ""), 400)}` };
    }
    if (mode === "estricto") return { key: "skill:escribir", reason: "crear o cambiar un skill", detail: `${input?.action} ${name}` };
    return null;
  }

  if (mode === "estricto" && (toolName === "memory_forget" || toolName === "memory_save")) {
    return { key: `memoria:${toolName}`, reason: "cambiar la memoria", detail: clip(JSON.stringify(input ?? {}), 200) };
  }
  return null;
}
