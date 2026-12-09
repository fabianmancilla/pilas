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
 *   mirar    solo leer (rutinas sin supervisión, F3.3): leer archivos, buscar, comandos que solo
 *            leen (`readOnlyCommand`) y la propia memoria; todo lo demás necesita permiso.
 */
import { homedir, tmpdir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";

export type Mode = "seguro" | "estricto" | "auto" | "mirar";
export const MODES: Mode[] = ["seguro", "estricto", "auto", "mirar"];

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

// ───────────── Comandos que solo leen (modo «mirar») ─────────────

/** Subcomandos de git que solo leen. `branch`, `remote`, `tag`, `stash`, `config` y `worktree` se ven aparte. */
const GIT_READ = new Set([
  "status", "log", "diff", "show", "blame", "ls-files", "ls-tree", "rev-parse", "rev-list", "describe", "shortlog",
  "grep", "cat-file", "for-each-ref", "name-rev", "merge-base", "count-objects", "check-ignore", "version", "help", "whatchanged",
]);
const PKG_READ = new Set(["outdated", "ls", "list", "view", "info", "show", "audit", "why", "explain", "-v", "--version", "version", "root", "prefix"]);
const VERSION_ONLY = /^(--version|-v|-V|version|--help|-h)$/;

const positional = (args: string[]) => args.filter((w) => !w.startsWith("-"));

/** Programas que solo leen, con la condición de sus argumentos. */
const READ_PROGRAMS: Record<string, (args: string[]) => boolean> = {
  ls: () => true, dir: () => true, cat: () => true, type: () => true, head: () => true, tail: () => true, wc: () => true,
  grep: () => true, egrep: () => true, fgrep: () => true, rg: () => true, tree: () => true, pwd: () => true, echo: () => true,
  printf: () => true, date: () => true, whoami: () => true, hostname: () => true, which: () => true, where: () => true,
  file: () => true, stat: () => true, du: () => true, df: () => true, cut: () => true, tr: () => true, jq: () => true,
  column: () => true, basename: () => true, dirname: () => true, realpath: () => true, readlink: () => true,
  printenv: () => true, uname: () => true, ps: () => true, tasklist: () => true, ver: () => true, cd: () => true,
  pushd: () => true, popd: () => true, true: () => true, false: () => true, test: () => true, "[": () => true, sleep: () => true,
  nl: () => true, less: () => true, more: () => true, diff: () => true, cmp: () => true, md5sum: () => true, sha256sum: () => true,
  findstr: () => true, systeminfo: () => true, ipconfig: (a) => !a.some((w) => /^\/(release|renew|flushdns)/i.test(w)),
  find: (a) => !a.some((w) => /^-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(w)),
  sort: (a) => !a.some((w) => w === "-o" || w.startsWith("--output")),
  uniq: (a) => positional(a).length <= 1,
  sed: (a) => !a.some((w) => /^-[a-zA-Z]*i/.test(w) || w.startsWith("--in-place")),
  git: (a) => {
    // Sin las opciones globales `-C <carpeta>` y `-c <clave=valor>`.
    const b = a.filter((w, i) => !(i > 0 && /^-[Cc]$/.test(a[i - 1])) && !/^-[Cc]$/.test(w));
    const [sub, ...rest] = positional(b);
    if (!sub) return b.some((w) => VERSION_ONLY.test(w));
    if (GIT_READ.has(sub)) return true;
    const flags = b.filter((w) => w.startsWith("-"));
    switch (sub) {
      case "branch":
        return positional(rest).length === 0 && !flags.some((w) => /^-[a-zA-Z]*[dDmMcCu]|^--(delete|move|copy|set-upstream|unset-upstream|edit-description)/.test(w));
      case "remote":
        return rest.length === 0 || ["show", "get-url"].includes(rest[0]);
      case "tag":
        return rest.length === 0 && !flags.some((w) => /^-[a-zA-Z]*[adsfu]|^--(delete|annotate|sign|force)/.test(w));
      case "stash":
        return ["list", "show"].includes(rest[0]);
      case "worktree":
        return rest[0] === "list";
      case "config":
        return flags.some((w) => /^--(get|get-all|get-regexp|list)$|^-l$/.test(w));
      default:
        return false;
    }
  },
  npm: (a) => PKG_READ.has(positional(a)[0] ?? a[0] ?? "") && !a.includes("fix"),
  pnpm: (a) => PKG_READ.has(positional(a)[0] ?? a[0] ?? "") && !a.includes("fix"),
  yarn: (a) => PKG_READ.has(positional(a)[0] ?? a[0] ?? "") && !a.includes("fix"),
  pip: (a) => ["list", "show", "freeze", "check"].includes(positional(a)[0] ?? "") || a.some((w) => VERSION_ONLY.test(w)),
  pip3: (a) => ["list", "show", "freeze", "check"].includes(positional(a)[0] ?? "") || a.some((w) => VERSION_ONLY.test(w)),
  cargo: (a) => ["tree", "metadata", "search"].includes(positional(a)[0] ?? "") || a.some((w) => VERSION_ONLY.test(w)),
  go: (a) => ["list", "version", "env"].includes(positional(a)[0] ?? ""),
  uv: (a) => (positional(a)[0] === "pip" && ["list", "show", "freeze"].includes(positional(a)[1] ?? "")) || a.some((w) => VERSION_ONLY.test(w)),
  // Intérpretes y compiladores: solo su versión (con un script pueden hacer cualquier cosa).
  node: (a) => a.length === 1 && VERSION_ONLY.test(a[0]),
  python: (a) => a.length === 1 && VERSION_ONLY.test(a[0]),
  python3: (a) => a.length === 1 && VERSION_ONLY.test(a[0]),
  py: (a) => a.length === 1 && VERSION_ONLY.test(a[0]),
  deno: (a) => a.length === 1 && VERSION_ONLY.test(a[0]),
  bun: (a) => a.length === 1 && VERSION_ONLY.test(a[0]),
  rustc: (a) => a.length === 1 && VERSION_ONLY.test(a[0]),
  java: (a) => a.length === 1 && VERSION_ONLY.test(a[0]),
  dotnet: (a) => a.length === 1 && /^(--version|--info|--list-sdks|--list-runtimes)$/.test(a[0]),
  gh: (a) => ["view", "list", "status", "diff", "checks"].includes(positional(a)[1] ?? "") && !a.includes("--web"),
  // curl sin escribir archivos ni enviar datos (GET/HEAD).
  curl: (a) =>
    !a.some(
      (w) =>
        /^--(output|remote-name|remote-name-all|upload-file|data|data-raw|data-binary|data-urlencode|form|request|config|cookie-jar|dump-header|create-dirs|output-dir|json)\b/.test(w) ||
        /^-[a-zA-Z]*[oOTdFXKcD]/.test(w),
    ),
  // wget escribe un archivo salvo que la salida sea `-`.
  wget: (a) => a.some((w, i) => /^-[a-zA-Z]*O-$/.test(w) || w === "--output-document=-" || (/^-[a-zA-Z]*O$/.test(w) && a[i + 1] === "-")),
};

/** Cmdlets de PowerShell que solo leen (por verbo). */
const PS_READ = /^(get|select|measure|format|test|resolve|split|join|compare|find|where|sort|group|convertto|convertfrom)-[a-z]+$|^(out-string|out-host|write-output|write-host|write-verbose|set-location|start-sleep|foreach-object|where-object)$/i;
/** Cmdlets que cambian algo: en cualquier parte del comando (también dentro de `{ }` o `$( )`). */
const PS_WRITE = /\b(remove|set|new|add|clear|move|copy|rename|start|stop|restart|invoke|install|uninstall|update|export|import|enable|disable|register|unregister|suspend|resume|mount|dismount|send|publish|unpublish|save|push|pop|lock|unlock|grant|revoke|reset|write|out)-(?!location\b|sleep\b|output\b|host\b|verbose\b|string\b|strictmode\b|webrequest\b|restmethod\b)[a-z]+\b/i;
const PS_ALIASES: Record<string, string> = {
  gci: "get-childitem", gc: "get-content", cat: "get-content", ls: "get-childitem", dir: "get-childitem", sls: "select-string",
  select: "select-object", where: "where-object", "?": "where-object", "%": "foreach-object", sort: "sort-object",
  measure: "measure-object", ft: "format-table", fl: "format-list", gi: "get-item", gp: "get-itemproperty", gl: "get-location",
  pwd: "get-location", iwr: "invoke-webrequest", irm: "invoke-restmethod", echo: "write-output", type: "get-content", cd: "set-location",
};

/** Redirecciones que no escriben archivos. */
const HARMLESS_REDIRECT = /\d?>&\d|[*\d]?>\s*(\/dev\/null|nul|\$null)\b/gi;

function words(segment: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function programOf(word: string): string {
  return word.replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat|com)$/i, "").toLowerCase();
}

/** Primer tramo del comando que no solo lee (o `null` si todo solo lee). */
function firstWriter(command: string, shell: "bash" | "powershell"): string[] | null {
  const ps = shell === "powershell";
  const text = command.replace(HARMLESS_REDIRECT, " ");
  // Escribir archivos con `>`, o ejecutar lo que salga de otro comando: no es solo mirar.
  if (/>/.test(text)) return ["redirigir la salida a un archivo"];
  if (!ps && (/`/.test(text) || /\$\(/.test(text) || /<\(/.test(text))) return ["sustitución de comandos"];
  if (ps && PS_WRITE.test(text)) return [PS_WRITE.exec(text)![0]];
  for (const raw of text.split(/&&|\|\||[;&|\n]/)) {
    let w = words(raw.trim().replace(/^[({]+\s*/, ""));
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1); // VAR=valor comando
    if (!w.length) continue;
    if (/^(export|set|let|declare|local)$/i.test(w[0]) && !ps) continue;
    const prog = programOf(w[0]);
    const args = w.slice(1);
    if (ps) {
      const cmd = PS_ALIASES[prog] ?? prog;
      if (PS_READ.test(cmd)) continue;
      if (cmd === "invoke-webrequest" || cmd === "invoke-restmethod") {
        const m = args.findIndex((x) => /^-method$/i.test(x));
        const okMethod = m < 0 || /^(get|head)$/i.test(args[m + 1] ?? "");
        if (okMethod && !args.some((x) => /^-(outfile|infile|body|form)$/i.test(x))) continue;
        return w;
      }
      if (/^\$[a-z_][\w.]*$/i.test(w[0]) || /^\$/.test(w[0])) continue; // mostrar una variable
    }
    const check = READ_PROGRAMS[prog];
    if (check && check(args)) continue;
    return w;
  }
  return null;
}

/** ¿El comando solo lee? Conservador: lo que no conoce, no lo es. */
export function readOnlyCommand(command: string, shell: "bash" | "powershell" = "bash"): boolean {
  return firstWriter(command, shell) === null;
}

/** Herramientas con subcomandos: la clave del permiso lleva el subcomando («npm audit», «npm run build»). */
const MULTI = new Set(["git", "npm", "pnpm", "yarn", "npx", "cargo", "uv", "pip", "pip3", "dotnet", "go", "docker", "kubectl", "gh", "az", "aws", "gcloud", "winget"]);

/** Clave de «Permitir y repetir» para un comando: programa (+ subcomando). */
export function commandKey(command: string, shell: "bash" | "powershell" = "bash"): string {
  const w = firstWriter(command, shell);
  if (!w || !w.length) return "comando";
  if (w.length === 1 && !/^[\w.-]+$/.test(w[0])) return `comando:${w[0]}`;
  const prog = programOf(w[0]);
  const rest = positional(w.slice(1));
  if (MULTI.has(prog) && rest[0] && /^[a-z][\w:-]*$/i.test(rest[0])) {
    const sub = ["run", "exec", "x", "dlx"].includes(rest[0]) && rest[1] && /^[\w:.-]+$/.test(rest[1]) ? `${rest[0]} ${rest[1]}` : rest[0];
    return `comando:${prog} ${sub}`;
  }
  return `comando:${prog}`;
}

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
  const look = mode === "mirar";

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
    const shell = toolName === "powershell" ? "powershell" : "bash";
    if (look && !readOnlyCommand(command, shell)) {
      return { key: commandKey(command, shell), reason: "ejecutar un comando que puede cambiar algo", detail: clip(command) };
    }
    return null;
  }

  if (toolName === "write" || toolName === "edit") {
    const target = abs(String(input?.path ?? ""), cwd);
    if (SENSITIVE_PATH.test(target)) return { key: `archivo:${target}`, reason: "modificar un archivo sensible", detail: target };
    const allowed = inside(target, project) || inside(target, tmpdir());
    if (!allowed) return { key: `fuera:${project}`, reason: "escribir fuera del proyecto", detail: target };
    if (mode === "estricto" || look) return { key: "escritura:proyecto", reason: "modificar archivos del proyecto", detail: target };
    return null;
  }

  if (toolName === "claude_code") {
    const where = abs(String(input?.cwd || cwd), cwd);
    const edits = input?.mode !== "plan";
    if (edits && !inside(where, project)) return { key: `claude:fuera:${where}`, reason: "que Claude Code edite fuera del proyecto", detail: where };
    if (edits && (mode === "estricto" || look)) return { key: "claude:editar", reason: "que Claude Code edite archivos", detail: clip(String(input?.task ?? ""), 200) };
    return null;
  }

  if (toolName === "skill_manage") {
    // Escribir procedimientos propios es parte de aprender: libre en "seguro", salvo scripts y borrar.
    const name = String(input?.name ?? "");
    if (input?.action === "delete") return { key: `skill:borrar:${name}`, reason: `borrar el skill «${name}»`, detail: name };
    if (input?.action === "write_file" && /^scripts[\\/]/.test(String(input?.path ?? ""))) {
      return { key: `skill:script:${name}`, reason: `guardar un script ejecutable en el skill «${name}»`, detail: `${input.path}\n${clip(String(input?.content ?? ""), 400)}` };
    }
    if (mode === "estricto" || look) return { key: "skill:escribir", reason: "crear o cambiar un skill", detail: `${input?.action} ${name}` };
    return null;
  }

  // «Mirar» puede recordar (memoria propia de Pilas, no toca tus archivos), pero no olvidar.
  if ((mode === "estricto" && (toolName === "memory_forget" || toolName === "memory_save")) || (look && toolName === "memory_forget")) {
    return { key: `memoria:${toolName}`, reason: "cambiar la memoria", detail: clip(JSON.stringify(input ?? {}), 200) };
  }
  return null;
}
