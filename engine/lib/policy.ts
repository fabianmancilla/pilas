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
import { basename, isAbsolute, relative, resolve } from "node:path";

export type Mode = "seguro" | "estricto" | "auto" | "mirar";
/** Cuánto deja esperar Claude Code al hook que te pregunta: siete días, o sea lo que tardes. Sin decirlo, lo
 *  corta a los 10 minutos y la acción se pierde. */
export const ASK_WAIT_S = 7 * 24 * 3600;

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
  // Reescribe el último commit, que quizá ya se subió (pedir antes de cambiar historia compartida).
  { id: "git-amend", re: /\bgit\s+commit\b[^|;&\n]*\s--amend\b/i, reason: "reescribir el último commit (git commit --amend), que quizá ya se subió" },
  { id: "git-no-verify", re: /\bgit\s+(commit|push|merge|rebase|am)\b[^|;&\n]*\s--no-verify\b/i, reason: "saltarse las revisiones del repositorio (--no-verify)" },
  // `audit fix --force` sube versiones mayores sin preguntar y puede romper el proyecto.
  { id: "forzar-dependencias", re: /\b(npm|pnpm)\s+audit\s+fix\b[^|;&\n]*\s--force\b/i, reason: "cambiar dependencias a la fuerza (audit fix --force puede subir versiones mayores)" },
  { id: "publicar-paquete", re: /\b(npm|pnpm|yarn)\s+(publish|unpublish)\b|\bcargo\s+publish\b|\btwine\s+upload\b/i, reason: "publicar un paquete" },
  { id: "instalar-sistema", re: /\b(npm|pnpm|yarn)\s+(i|install|add)\b[^|;&\n]*\s(-g|--global)\b|\b(winget|choco|scoop)\s+(install|uninstall|upgrade)\b|\bpip3?\s+install\b|\buv\s+tool\s+install\b|\bcargo\s+install\b|\bmsiexec\b|\bAdd-AppxPackage\b/i, reason: "instalar o desinstalar software" },
  { id: "script-remoto", re: /\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n]*\|\s*(sh|bash|zsh|iex|Invoke-Expression|powershell|pwsh|python)\b/i, reason: "descargar y ejecutar un script" },
  { id: "sistema", re: /\b(shutdown|restart-computer|stop-computer|diskpart|bcdedit|mkfs|sudo)\b|(^|[;&|]\s*)format(\.com)?\s+[a-z]:|\bFormat-Volume\b|\breg(\.exe)?\s+(add|delete|import)\b|\bsetx\b|\bsc(\.exe)?\s+(delete|stop|config|create)\b|\bSet-ExecutionPolicy\b|\bdd\s+if=/i, reason: "cambiar la configuración del sistema" },
  { id: "matar-procesos", re: /\btaskkill\b|\bStop-Process\b|\bkill\s+-9\b|\bpkill\b|\bkillall\b/i, reason: "terminar procesos" },
  { id: "secretos", re: /auth\.json|\.ssh[\\/]|id_(rsa|ed25519)|\.env(\.[a-z]+)?\b|credentials|\.npmrc|\.git-credentials/i, reason: "tocar credenciales o secretos" },
];

// ───────────── Comandos que solo leen (modo «mirar») ─────────────
//
// Una lista de lo permitido, no de lo prohibido: un programa que no está aquí, o que está pero con
// argumentos que no se conocen como inofensivos, necesita permiso. El comando se lee como lo leería
// el shell (comillas, escapes, tramos), porque las comillas mal leídas esconden opciones: `di'ff'`,
// o un `;` entre comillas que parte el comando donde el shell no lo parte.

/** Subcomandos de git que solo leen. `branch`, `remote`, `tag`, `stash`, `config` y `worktree` se ven aparte. */
const GIT_READ = new Set([
  "status", "log", "diff", "show", "blame", "ls-files", "ls-tree", "rev-parse", "rev-list", "describe", "shortlog",
  "grep", "cat-file", "for-each-ref", "name-rev", "merge-base", "count-objects", "check-ignore", "version", "help", "whatchanged",
]);
const PKG_READ = new Set(["outdated", "ls", "list", "view", "info", "show", "audit", "why", "explain", "-v", "--version", "version", "root", "prefix"]);
const VERSION_ONLY = /^(--version|-v|-V|version|--help|-h)$/;

const positional = (args: string[]) => args.filter((w) => !w.startsWith("-"));

/**
 * Un guion de sed que solo imprime o transforma lo que lee: rangos (`1,10p`), direcciones (`/re/p`,
 * `/re/d`) y sustituciones sin las banderas `w` (escribe un archivo) ni `e` (ejecuta). Los comandos `w`,
 * `W` y `e`, y `-f guion`, no.
 */
const SED_SAFE = [
  /^\s*(\d+|\$)(\s*,\s*(\d+|\$))?\s*[pdq=]?\s*$/,
  /^\s*\/(?:[^\\\/\n]|\\.)*\/\s*!?\s*[pd]\s*$/,
  /^\s*s([^\w\s\\])(?:(?!\1)[^\\\n]|\\.)*\1(?:(?!\1)[^\\\n]|\\.)*\1[gpiIM0-9]*\s*$/,
];
function sedReadOnly(args: string[]): boolean {
  const scripts: string[] = [];
  let explicit = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (/^-[a-zA-Z]*[if]/.test(w) || /^--(in-place|file)/.test(w)) return false;
    if (w === "-e" || w === "--expression") {
      explicit = true;
      scripts.push(args[++i] ?? "");
    } else if (w.startsWith("--expression=")) {
      explicit = true;
      scripts.push(w.slice("--expression=".length));
    } else if (/^-e./.test(w)) {
      explicit = true;
      scripts.push(w.slice(2));
    }
  }
  if (!explicit) {
    const first = args.find((w) => !w.startsWith("-"));
    if (first !== undefined) scripts.push(first);
  }
  return scripts.length > 0 && scripts.every((sc) => sc.split(/[\n;]/).every((c) => !c.trim() || SED_SAFE.some((re) => re.test(c))));
}

/** Programas que solo leen, con la condición de sus argumentos. */
const READ_PROGRAMS: Record<string, (args: string[]) => boolean> = {
  ls: () => true, dir: () => true, cat: () => true, type: () => true, head: () => true, tail: () => true, wc: () => true,
  grep: () => true, egrep: () => true, fgrep: () => true, pwd: () => true, echo: () => true,
  printf: () => true, whoami: () => true, which: () => true, where: () => true,
  stat: () => true, du: () => true, df: () => true, cut: () => true, tr: () => true, jq: () => true,
  column: () => true, basename: () => true, dirname: () => true, realpath: () => true, readlink: () => true,
  printenv: () => true, uname: () => true, ps: () => true, tasklist: () => true, ver: () => true, cd: () => true,
  pushd: () => true, popd: () => true, true: () => true, false: () => true, test: () => true, "[": () => true, sleep: () => true,
  nl: () => true, more: () => true, diff: () => true, cmp: () => true, md5sum: () => true, sha256sum: () => true,
  findstr: () => true, systeminfo: () => true, ipconfig: (a) => !a.some((w) => /^\/(release|renew|flushdns)/i.test(w)),
  // Con estas opciones escriben un archivo, ejecutan otro programa o cambian el sistema.
  rg: (a) => !a.some((w) => w === "--pre" || w.startsWith("--pre=")),
  tree: (a) => !a.some((w) => /^-[a-zA-Z]*o/.test(w)),
  less: (a) => !a.some((w) => /^-[a-zA-Z]*[oO]/.test(w) || /^--log-file/i.test(w)),
  file: (a) => !a.some((w) => /^-[a-zA-Z]*C/.test(w) || w === "--compile"),
  date: (a) => !a.some((w) => /^-(?!I)[a-zA-Z]*s/.test(w) || w.startsWith("--set")),
  hostname: (a) => positional(a).length === 0,
  find: (a) => !a.some((w) => /^-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(w)),
  sort: (a) => !a.some((w) => /^-[a-zA-Z]*o/.test(w) || w.startsWith("--output") || w.startsWith("--compress-program")),
  uniq: (a) => positional(a).length <= 1,
  sed: sedReadOnly,
  git: (a) => {
    // Antes del subcomando: `-C <carpeta>`, `--git-dir` y `--work-tree` solo eligen el repositorio;
    // `-c clave=valor`, `--config-env` y `--exec-path` pueden hacer que git ejecute otra cosa
    // (core.fsmonitor con `status`, diff.external con `diff`).
    let i = 0;
    while (i < a.length && a[i].startsWith("-")) {
      const o = a[i];
      if (/^-c/.test(o) || /^--(config-env|exec-path)/.test(o)) return false;
      if (VERSION_ONLY.test(o)) return true;
      i += /^(-C|--git-dir|--work-tree|--namespace)$/.test(o) ? 2 : 1;
    }
    const [sub, ...rest] = a.slice(i);
    if (!sub) return false;
    const flags = rest.filter((w) => w.startsWith("-"));
    // Escribir la salida en un archivo (`--output`) o abrir los resultados con otro programa (`grep -O`).
    if (flags.some((w) => w.startsWith("--output") || (sub === "grep" && (/^-O/.test(w) || w.startsWith("--open-files-in-pager"))))) return false;
    if (GIT_READ.has(sub)) return true;
    const pos = positional(rest);
    switch (sub) {
      case "branch":
        return pos.length === 0 && !flags.some((w) => /^-[a-zA-Z]*[dDmMcCu]|^--(delete|move|copy|set-upstream|unset-upstream|edit-description)/.test(w));
      case "remote":
        return pos.length === 0 || ["show", "get-url"].includes(pos[0]);
      case "tag":
        return pos.length === 0 && !flags.some((w) => /^-[a-zA-Z]*[adsfu]|^--(delete|annotate|sign|force)/.test(w));
      case "stash":
        return ["list", "show"].includes(pos[0]);
      case "worktree":
        return pos[0] === "list";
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
        /^--(output|remote-name|remote-name-all|upload-file|data|data-raw|data-binary|data-urlencode|form|request|config|cookie-jar|dump-header|create-dirs|output-dir|json|libcurl|trace|trace-ascii|stderr|etag-save|hsts|alt-svc)\b/.test(w) ||
        /^-[a-zA-Z]*[oOTdFXKcD]/.test(w) ||
        /%output\{/.test(w),
    ),
  // wget escribe un archivo salvo que la salida sea `-`; sin registro (-o, -a), segundo plano (-b),
  // órdenes de wgetrc (-e) ni envío de datos.
  wget: (a) =>
    a.some((w, i) => /^-[a-zA-Z]*O-$/.test(w) || w === "--output-document=-" || (/^-[a-zA-Z]*O$/.test(w) && a[i + 1] === "-")) &&
    !a.some((w) => /^-[a-zA-Z]*[oabe]/.test(w) || /^--(output-file|append-output|background|execute|config|post-data|post-file|method|body-data|body-file|save-cookies|warc-file)/.test(w)),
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
/** .NET desde PowerShell: clases estáticas que solo calculan (`[math]::Round`). Las demás (`[IO.File]::Delete`) no. */
const PS_STATIC_OK = /^\[(system\.)?(math|datetime|datetimeoffset|timespan|string|char|int|int32|int64|long|double|decimal|bool|guid|convert|regex|text\.encoding)\]$/i;
/** Métodos de objetos que solo calculan o dan formato (texto, fechas, colecciones en memoria). Los
 *  demás pueden escribir: `$_.Delete()`, `(Get-Item a).Replace(b, c)`, `.MoveTo()`, `.Kill()`… */
const PS_SAFE_METHODS = new Set([
  "tostring", "toupper", "tolower", "toupperinvariant", "tolowerinvariant", "trim", "trimstart", "trimend", "split", "substring",
  "contains", "startswith", "endswith", "indexof", "lastindexof", "padleft", "padright", "equals", "compareto", "gettype",
  "gethashcode", "tochararray", "normalize", "where", "foreach", "getenumerator", "containskey", "containsvalue", "add",
  "adddays", "addhours", "addminutes", "addseconds", "addmilliseconds", "addmonths", "addyears", "toshortdatestring",
  "tolongdatestring", "toshorttimestring", "tolongtimestring", "touniversaltime", "tolocaltime", "round", "floor", "ceiling",
  "abs", "max", "min", "pow", "sqrt", "isnullorempty", "isnullorwhitespace", "join", "format", "parse", "tryparse", "match",
  "matches", "ismatch", "escape", "getstring", "getbytes", "tobase64string", "frombase64string", "newguid",
]);

/** Variables de entorno que no cambian lo que hace un programa que solo lee. Otras sí (GIT_EXTERNAL_DIFF,
 *  LESSOPEN, LD_PRELOAD, core.pager…): pueden hacer que ejecute otra cosa. */
const HARMLESS_ENV = /^(LANG|LANGUAGE|LC_[A-Z]+|TZ|NO_COLOR|FORCE_COLOR|CLICOLOR(_FORCE)?|TERM|COLUMNS|LINES)$/i;
function harmlessAssignment(w: string): boolean {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(w);
  if (!m) return false;
  return HARMLESS_ENV.test(m[1]) || (/^(PAGER|GIT_PAGER|MANPAGER)$/i.test(m[1]) && /^(cat)?$/.test(m[2]));
}

/** Redirecciones que no escriben archivos. */
const HARMLESS_REDIRECT = /\d?>&\d|[*\d]?>\s*(\/dev\/null|nul|\$null)\b/gi;

type Tok = { t: "w"; v: string; quoted: boolean; bare: string } | { t: "op"; v: string };

/**
 * Palabras y operadores como los lee el shell: respeta las comillas y las quita (`di'ff'` es `diff`),
 * y un `;` o un `|` entre comillas no parte nada. En bash `\` escapa (entre comillas dobles, solo
 * `$`, `` ` ``, `"` y `\`); en PowerShell, el acento grave. `bare`: lo que estaba sin comillas (para ver
 * expansiones del shell); `quoted`: la palabra tenía comillas (en PowerShell es un texto, no un comando).
 */
function tokenize(text: string, ps: boolean): Tok[] {
  const out: Tok[] = [];
  const esc = ps ? "`" : "\\";
  let cur = "";
  let bare = "";
  let has = false;
  let quoted = false;
  let q: string | null = null;
  const word = () => {
    if (has) out.push({ t: "w", v: cur, quoted, bare });
    cur = bare = "";
    has = quoted = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === q) q = null;
      else if (q === '"' && c === esc && i + 1 < text.length && (ps || '$`"\\\n'.includes(text[i + 1]))) cur += text[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      has = quoted = true;
      bare += "_";
      continue;
    }
    if (c === esc && i + 1 < text.length) {
      cur += text[++i];
      bare += "_";
      has = true;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (two === "&&" || two === "||" || (ps && (two === "$(" || two === "@(" || two === "@{"))) {
      word();
      out.push({ t: "op", v: two });
      i++;
    } else if ("|;&\n()".includes(c) || (ps && "{}=".includes(c))) {
      word();
      out.push({ t: "op", v: c });
    } else if (/\s/.test(c)) {
      word();
    } else {
      cur += c;
      bare += c;
      has = true;
    }
  }
  word();
  return out;
}

/** bash: los comandos de cada tramo (`;`, `&&`, `||`, `|`, `&`, saltos de línea, `( )` de un subshell). */
function bashCommands(toks: Tok[]): string[][] {
  const cmds: string[][] = [];
  let cur: string[] = [];
  for (const k of toks) {
    if (k.t === "op") {
      if (cur.length) cmds.push(cur);
      cur = [];
    } else cur.push(k.v);
  }
  if (cur.length) cmds.push(cur);
  return cmds;
}

/**
 * PowerShell: los comandos dondequiera que puedan ir (al principio de cada tramo, dentro de `( )`,
 * `$( )`, `@( )` y de un bloque `{ }`, y a la derecha de `$x =`), no solo el primero de cada tramo:
 * `gci | % { rm $_ }` también ejecuta `rm`. Un texto, una variable o un número no son comandos. Devuelve
 * el motivo si algo no se puede leer así (`& 'programa.exe'`, `$env:X = …`).
 */
function psCommands(toks: Tok[]): string[][] | string {
  const cmds: string[][] = [];
  const frames: { cur: string[] | null; hash: boolean }[] = [];
  let cur: string[] | null = null;
  let hash = false; // dentro de @{ }: `;` separa claves, no comandos
  let expect = true; // la próxima palabra va donde va un comando
  const end = () => {
    if (cur?.length) cmds.push(cur);
    cur = null;
  };
  for (let i = 0; i < toks.length; i++) {
    const k = toks[i];
    if (k.t === "w") {
      if (!expect) {
        cur?.push(k.v);
        continue;
      }
      expect = false;
      if (!k.quoted && /^[A-Za-z_.\\/%?]/.test(k.v) && !/^\.\d/.test(k.v)) {
        cur = [k.v];
        continue;
      }
      cur = null; // una expresión: variable, texto, número, [tipo]
      const next = toks[i + 1];
      if (/^\$env:/i.test(k.v) && next?.t === "op" && next.v === "=") {
        const value = toks[i + 2];
        const name = k.v.slice("$env:".length);
        if (!harmlessAssignment(`${name}=${value?.t === "w" ? value.v : ""}`)) return `variable de entorno ${name}`;
      }
      continue;
    }
    switch (k.v) {
      case "&":
        return "operador &";
      case "=":
        // `$x = …` o el valor en `@{ a = … }`: lo que sigue puede ser un comando.
        if (!cur) expect = true;
        break;
      case "|":
      case "&&":
      case "||":
        end();
        expect = true;
        break;
      case ";":
      case "\n":
        end();
        expect = !hash;
        break;
      case "(":
      case "$(":
      case "@(":
      case "{":
      case "@{":
        frames.push({ cur, hash });
        cur = null;
        hash = k.v === "@{";
        expect = !hash;
        break;
      case ")":
      case "}": {
        end();
        const f = frames.pop();
        cur = f?.cur ?? null;
        hash = f?.hash ?? false;
        expect = false;
        cur?.push("(…)");
        break;
      }
    }
  }
  end();
  return cmds;
}

export function programOf(word: string): string {
  return word.replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat|com)$/i, "").toLowerCase();
}

/** ¿Este comando de PowerShell (ya separado en palabras) solo lee? */
function psCommandReads(w: string[]): boolean {
  const prog = programOf(w[0]);
  const cmd = PS_ALIASES[prog] ?? prog;
  if (PS_READ.test(cmd)) return true;
  const args = w.slice(1);
  if (cmd === "invoke-webrequest" || cmd === "invoke-restmethod") {
    const m = args.findIndex((x) => /^-method$/i.test(x));
    const okMethod = m < 0 || /^(get|head)$/i.test(args[m + 1] ?? "");
    return okMethod && !args.some((x) => /^-(outfile|infile|body|form)$/i.test(x));
  }
  const check = READ_PROGRAMS[prog];
  return !!check && check(args);
}

/** Primer tramo del comando que no solo lee (o `null` si todo solo lee). */
function firstWriter(command: string, shell: "bash" | "powershell"): string[] | null {
  const ps = shell === "powershell";
  const text = command.replace(HARMLESS_REDIRECT, " ");
  // Escribir archivos con `>`, o ejecutar lo que salga de otro comando: no es solo mirar.
  if (/>/.test(text)) return ["redirigir la salida a un archivo"];
  if (ps) {
    if (PS_WRITE.test(text)) return [PS_WRITE.exec(text)![0]];
    for (const m of text.matchAll(/(\[[\w.]+\])\s*::/g)) if (!PS_STATIC_OK.test(m[1])) return [`${m[1]}::`];
    for (const m of text.matchAll(/\.([A-Za-z_]\w*)\s*\(/g)) if (!PS_SAFE_METHODS.has(m[1].toLowerCase())) return [`.${m[1]}()`];
    const cmds = psCommands(tokenize(text, true));
    if (typeof cmds === "string") return [cmds];
    return cmds.find((w) => !psCommandReads(w)) ?? null;
  }
  if (/`/.test(text) || /\$\(/.test(text) || /<\(/.test(text)) return ["sustitución de comandos"];
  // Expansiones que pueden armar una opción que no se ve: `${X:-…}`, `$'\x2d…'`, `{--output=f,}`.
  if (/\$[{'"]/.test(text)) return ["expansión del shell"];
  const toks = tokenize(text, false);
  if (toks.some((k) => k.t === "w" && /\{[^{}]*(,|\.\.)[^{}]*\}/.test(k.bare))) return ["expansión de llaves"];
  for (let w of bashCommands(toks)) {
    while (w.length && /^[{}!]$/.test(w[0])) w = w.slice(1);
    // `VAR=valor comando`: solo variables que no cambian lo que hace el comando.
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) {
      if (!harmlessAssignment(w[0])) return [`variable de entorno ${w[0].split("=")[0]}`];
      w = w.slice(1);
    }
    if (!w.length) continue;
    if (/^(export|declare|typeset|local|readonly|let)$/.test(w[0])) {
      const bad = w.slice(1).find((x) => x.includes("=") && !harmlessAssignment(x));
      if (bad) return [`variable de entorno ${bad.split("=")[0]}`];
      continue;
    }
    if (w[0] === "set") continue;
    const check = READ_PROGRAMS[programOf(w[0])];
    if (check && check(w.slice(1))) continue;
    return w;
  }
  return null;
}

/** ¿El comando solo lee? Conservador: lo que no conoce, no lo es. */
export function readOnlyCommand(command: string, shell: "bash" | "powershell" = "bash"): boolean {
  return firstWriter(command, shell) === null;
}

/** Un comando de un texto de shell: sus palabras (sin comillas) y los archivos a los que redirige su salida. */
export type CommandPart = { words: string[]; writes: string[] };

/** Palabras del shell que van antes de un comando sin serlo (`do git …`, `then rm …`). */
const SHELL_WORDS = /^(do|then|else|elif|if|while|until|time|[{}!])$/;

/** Los comandos de un texto, uno por uno, como los lee el shell. Lo usa lib/propio.ts para saber qué toca cada uno. */
export function commandParts(command: string, shell: "bash" | "powershell" = "bash"): CommandPart[] {
  const text = command.replace(HARMLESS_REDIRECT, " ");
  if (shell === "powershell") {
    const cmds = psCommands(tokenize(text, true));
    // Lo que no se entiende (`& 'x.exe' …`) se mira como una sola lista de palabras.
    const list = typeof cmds === "string" ? [text.split(/[\s;|&()]+/).map((w) => w.replace(/^["']|["']$/g, "")).filter(Boolean)] : cmds;
    return list.map((w) => ({ words: w.filter((x) => !/^\d?>/.test(x)), writes: w.flatMap((x, i) => (/^\d?>>?$/.test(x) ? w.slice(i + 1, i + 2) : /^\d?>>?./.test(x) ? [x.replace(/^\d?>>?/, "")] : [])) }));
  }
  const out: CommandPart[] = [];
  let cur: CommandPart = { words: [], writes: [] };
  let next: "write" | "read" | undefined;
  const end = () => {
    while (cur.words.length && SHELL_WORDS.test(cur.words[0])) cur.words.shift();
    if (cur.words.length || cur.writes.length) out.push(cur);
    cur = { words: [], writes: [] };
    next = undefined;
  };
  for (const k of tokenize(text, false)) {
    if (k.t === "op") {
      end();
      continue;
    }
    if (next) {
      if (next === "write") cur.writes.push(k.v);
      next = undefined;
      continue;
    }
    // `>` solo cuenta fuera de comillas (`bare`): `echo "a > b"` no escribe ningún archivo.
    const m = /^([^<>]*?)\d?(>>?\|?|<)(.*)$/.exec(k.bare);
    if (!m) {
      cur.words.push(k.v);
      continue;
    }
    if (m[1]) cur.words.push(k.v.slice(0, k.v.search(/\d?[<>]/)));
    const target = m[3] ? k.v.slice(k.v.indexOf(m[2][0]) + m[2].length) : "";
    if (!target) next = m[2] === "<" ? "read" : "write";
    else if (m[2] !== "<") cur.writes.push(target);
  }
  end();
  return out;
}

/** ¿Este comando (ya en palabras) solo lee? Lo que no conoce, no. */
export function partReads(words: string[], shell: "bash" | "powershell" = "bash"): boolean {
  if (!words.length) return true;
  if (shell === "powershell") return psCommandReads(words);
  return !!READ_PROGRAMS[programOf(words[0])]?.(words.slice(1));
}

/**
 * PowerShell: las variables a las que el texto les guarda una ruta (`$p = "C:\…"`, `$p = Join-Path $env:USERPROFILE ".pilas"`),
 * con su valor tal cual está escrito. Lo que se arma con un comando (`$p = (Get-Item x).FullName`) no se puede saber.
 * Lo usa lib/propio.ts: en `Remove-Item "$p\x"` lo que cambia es lo que haya en `$p`.
 */
export function psVariables(command: string): Map<string, string> {
  const vars = new Map<string, string>();
  const toks = tokenize(command, true);
  for (let i = 0; i < toks.length; i++) {
    const k = toks[i];
    const eq = toks[i + 1];
    if (k.t !== "w" || !/^\$[A-Za-z_]\w*$/.test(k.v) || eq?.t !== "op" || eq.v !== "=") continue;
    const value: string[] = [];
    let j = i + 2;
    for (; j < toks.length && toks[j].t === "w"; j++) value.push(toks[j].v);
    // `$p = (Get-Item x).FullName`, `$p = @(…)`: una expresión, no una ruta.
    const end = toks[j];
    if (end && !(end.t === "op" && /^[;|&\n)}]/.test(end.v))) continue;
    const name = k.v.slice(1);
    if (value.length === 1) vars.set(name, value[0]);
    else if (/^join-path$/i.test(value[0] ?? "") && value.length > 1) vars.set(name, value.slice(1).filter((w) => !/^-(path|childpath)$/i.test(w)).join("/"));
  }
  return vars;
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

/**
 * La ruta como la ve el sistema. Git Bash escribe `C:\…` como `/c/…` (y WSL, `/mnt/c/…`): para `resolve` sería una carpeta `c`
 * en el disco actual. Solo en Windows: en macOS y Linux `/c/…` es una carpeta normal y no se toca. `//equipo/…` es un
 * recurso de red, no el disco: tampoco.
 */
export const nativePath = (p: string) =>
  process.platform === "win32" ? p.replace(/^\/(?:mnt\/)?([a-z])([\\/]|$)/i, (_m, d: string, sep: string) => `${d}:${sep || "\\"}`) : p;

function abs(p: string, cwd: string): string {
  const expanded = p.startsWith("~") ? homedir() + p.slice(1) : p;
  return resolve(cwd, nativePath(expanded));
}

const clip = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Herramientas MCP que solo observan (por nombre), por si el servidor no declara `readOnlyHint`. */
const MCP_READ_ONLY = /^(get_|list_|zoom$|verify_state$|page$|check_permissions$|health_report$)/;

/** Una herramienta de un conector que solo lee: no pregunta (salvo en estricto). */
export const mcpReadOnly = (tool: string, hint?: boolean) => hint === true || MCP_READ_ONLY.test(tool);

/** Archivos que un intérprete ejecuta: su contenido se revisa con las mismas reglas que un comando. */
const SCRIPT_EXT = /\.(sh|bash|zsh|ps1|psm1|py|js|mjs|cjs|ts|mts|cts|rb|pl|php|cmd|bat)$/i;
/** Programas que ejecutan el archivo que se les pasa → sus opciones de código en línea (ese código ya
 *  está en el comando: no hay archivo que leer). */
const RUNNERS: Record<string, RegExp> = {
  bash: /^-c$/, sh: /^-c$/, zsh: /^-c$/, dash: /^-c$/, source: /^$/, ".": /^$/,
  node: /^(-e|--eval|-p|--print)$/, bun: /^(-e|--eval)$/, tsx: /^(-e|--eval)$/,
  python: /^(-c|-m)$/, python3: /^(-c|-m)$/, py: /^(-c|-m)$/, ruby: /^-e$/, perl: /^-e$/, php: /^-r$/,
  powershell: /^-(c|command|ec|encodedcommand)$/i, pwsh: /^-(c|command|ec|encodedcommand)$/i,
};
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "source", "."]);

/**
 * Los archivos de script que ejecuta un comando (`bash x.sh`, `./x.sh`, `python x.py`,
 * `powershell -File x.ps1`, `. ./env.sh`…), tal como están escritos (relativos al cwd). El guardián los
 * lee y `classify` revisa su contenido: así un script guardado en un skill no esconde sus comandos.
 * Como mucho 3. Lo que no se puede leer así (un comando de PowerShell que no se entiende) no devuelve
 * nada.
 */
export function scriptPaths(command: string, shell: "bash" | "powershell" = "bash"): string[] {
  const ps = shell === "powershell";
  const cmds = ps ? psCommands(tokenize(command, true)) : bashCommands(tokenize(command, false));
  if (typeof cmds === "string") return [];
  const out: string[] = [];
  for (const w of cmds) {
    let i = 0;
    while (i < w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i])) i++; // FOO=1 bash x.sh
    if (w[i] === "&" || (ps && w[i] === ".")) i++; // & .\x.ps1 · . .\x.ps1
    const first = w[i];
    if (!first) continue;
    if (SCRIPT_EXT.test(first)) {
      out.push(first); // ./x.sh · scripts/run.py · .\build.ps1
      continue;
    }
    const prog = programOf(first);
    const inline = RUNNERS[prog];
    if (!inline) continue;
    const args = w.slice(i + 1);
    const file = args.findIndex((a) => /^-(f|file)$/i.test(a));
    if ((prog === "powershell" || prog === "pwsh") && file >= 0) {
      if (args[file + 1]) out.push(args[file + 1]);
      continue;
    }
    for (const a of args) {
      if (inline.test(a)) break;
      if (a.startsWith("-")) continue;
      if (SHELLS.has(prog) || SCRIPT_EXT.test(a)) out.push(a);
      break;
    }
  }
  return [...new Set(out)].slice(0, 3);
}

/**
 * Un script que trae Pilas en sus skills (`engine/skills/…`): es parte de Pilas (versionado y probado
 * con ella), así que su contenido no se revisa renglón por renglón — el lanzador del skill office arma
 * su Python con `uv pip install` y eso, leído suelto, parecía «instalar software» en cada llamada.
 * El comando mismo sigue pasando por las reglas, y cambiar esos archivos es escribir fuera del proyecto.
 */
export function builtinScript(path: string, builtinRoot: string): boolean {
  const norm = (p: string) => resolve(p).replace(/\\/g, "/").toLowerCase();
  const root = norm(builtinRoot).replace(/\/+$/, "") + "/";
  return norm(path).startsWith(root) && !norm(path).slice(root.length).split("/").includes("..");
}

/** Renglones de un script sin comentarios (un comando comentado no se ejecuta); un comando que sigue
 *  en el renglón de abajo (`\` en bash, `` ` `` en PowerShell) queda en uno solo. */
const codeLines = (text: string) =>
  text
    .replace(/[\\`]\r?\n/g, " ")
    .split(/\r?\n/)
    .filter((l) => !/^\s*(#|\/\/|::|rem\s)/i.test(l));

/** Pedazo de los scripts para el detalle del permiso (en estricto y mirar, que preguntan todo). */
function scriptsShown(scripts: { path: string; text: string }[] | undefined): string {
  return (scripts ?? []).map((s) => `\n${s.path}:\n${clip(codeLines(s.text).join("\n").trim(), 300)}`).join("");
}

/** Herramientas que solo leen: nunca preguntan. */
const READ_ONLY = new Set(["read", "grep", "find", "ls", "memory_search", "get_subagent_result", "tool_search"]);

/** «Subagente de Pilas» que Pilas le da a Claude Code (engine/workers/pilas-subagent-mcp.mjs): llega como
 *  herramienta MCP, pero es como el `Agent` de Pi o de Claude Code (lanzarlo no pregunta; cada herramienta
 *  del subagente pasa por esta política dentro de su propio proceso), no una herramienta externa. */
export const PILAS_SUBAGENT_TOOL = "mcp__pilas__subagente";

/**
 * `null` = se permite sin preguntar. `project` = raíz del proyecto (escrituras dentro: libres en modo seguro).
 */
export function classify(
  mode: Mode,
  toolName: string,
  input: Record<string, any>,
  cwd: string,
  project: string,
  hints?: { readOnly?: boolean; scripts?: { path: string; text: string }[] },
): Risk | null {
  if (mode === "auto" || READ_ONLY.has(toolName)) return null;
  if (toolName === PILAS_SUBAGENT_TOOL) return classify(mode, "Agent", input, cwd, project, hints);
  const look = mode === "mirar";

  if (toolName.startsWith("mcp__")) {
    const [, server = "mcp", tool = ""] = toolName.split("__");
    // Mirar (capturas, listas de ventanas) no pregunta; actuar sí. En estricto pregunta todo.
    if (mode !== "estricto" && mcpReadOnly(tool, hints?.readOnly)) return null;
    const reason = server === "escritorio" ? "controlar el escritorio (clic, teclado, abrir apps)" : `usar la herramienta externa «${server}»`;
    return { key: `mcp:${server}`, reason, detail: `${tool} ${clip(JSON.stringify(input ?? {}), 200)}` };
  }

  if (toolName === "bash" || toolName === "powershell") {
    const command = String(input?.command ?? "");
    for (const r of SHELL_RULES) {
      if (r.re.test(command)) return { key: `shell:${r.id}`, reason: r.reason, detail: clip(command) };
    }
    // Un script (de un skill, del proyecto…) no muestra sus comandos: su contenido pasa por las mismas
    // reglas, renglón por renglón.
    for (const s of hints?.scripts ?? []) {
      const lines = codeLines(s.text);
      for (const r of SHELL_RULES) {
        const hit = lines.find((l) => r.re.test(l));
        if (hit !== undefined) {
          return { key: `shell:${r.id}`, reason: `${r.reason} (lo hace el script ${basename(s.path)})`, detail: `${clip(command)}\n${s.path}: ${clip(hit.trim(), 200)}` };
        }
      }
    }
    if (mode === "estricto") return { key: "shell:cualquiera", reason: "ejecutar un comando", detail: clip(command) + scriptsShown(hints?.scripts) };
    const shell = toolName === "powershell" ? "powershell" : "bash";
    if (look && !readOnlyCommand(command, shell)) {
      return { key: commandKey(command, shell), reason: "ejecutar un comando que puede cambiar algo", detail: clip(command) + scriptsShown(hints?.scripts) };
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
