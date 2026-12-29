/**
 * Pilas · lo suyo no se cambia desde cualquier conversación, en ningún modo de permisos.
 *
 * Decisión de Fabian (24-dic-2026): si le pides algo que no tiene, lo primero es decírtelo, no ponerse a
 * programarse; y su código solo se cambia desde el proyecto de Pilas. Antes, en «Sin preguntar» nada lo impedía, y en
 * modo seguro un comando (`>>`, `sed -i`, `sqlite3`) pasaba sin preguntar. Tres cosas suyas:
 *
 * - su código: un repositorio de Pilas, reconocido por lo que contiene (también un clon o un worktree). Se cambia solo
 *   cuando la conversación es de un proyecto cuya carpeta es un repositorio de Pilas;
 * - la app instalada: nunca desde una conversación;
 * - sus datos (`~/.pilas`): nunca a mano. Excepción: los archivos de sus skills y los adjuntos.
 *
 * Leer todo eso sí se puede. Lo usan el guardián de Pi (guard/index.ts), Claude Code y Codex (workers/), antes de los
 * permisos. Lee el texto del comando: atrapa lo que un modelo escribe normalmente, no un programa que arme la ruta a
 * escondidas. Probado con `node engine/scripts/propio-test.ts`.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pilasDir } from "./pilas-home.ts";
import { commandParts, nativePath, partReads, programOf, psVariables } from "./policy.ts";
import { projectRoot } from "./project.ts";

export type Own = { kind: "codigo" | "app" | "datos"; path: string };
type Shell = "bash" | "powershell";
type Script = { path: string; text: string };

/** La ruta de verdad (sin enlaces), exista o no todavía. */
function real(path: string): string {
  const tail: string[] = [];
  for (let p = resolve(nativePath(path)); ; p = dirname(p)) {
    try {
      return join(realpathSync.native(p), ...tail);
    } catch {
      if (dirname(p) === p) return resolve(path);
      tail.unshift(basename(p));
    }
  }
}

const fold = (p: string) => (process.platform === "linux" ? p : p.toLowerCase());
function inside(child: string, parent: string): boolean {
  const rel = relative(fold(parent), fold(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const repos = new Map<string, boolean>();
/** ¿Esta ruta está en un repositorio de Pilas? Por su contenido, no por su nombre. */
export function inPilasRepo(path: string): boolean {
  const root = projectRoot(real(path));
  let is = repos.get(root);
  if (is === undefined) {
    try {
      is = existsSync(join(root, ".git")) && /"identifier"\s*:\s*"com\.efeemece\.pilas/.test(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));
    } catch {
      is = false;
    }
    repos.set(root, is);
  }
  return is;
}

/** Dónde está instalada la app que corre este motor (en desarrollo corre desde el repositorio: ninguna). */
export function appRoots(engine = fileURLToPath(new URL("..", import.meta.url))): string[] {
  const bundle = /^(.+?\.app)[\\/]Contents[\\/]/.exec(engine)?.[1];
  const own = bundle ?? (inPilasRepo(engine) ? undefined : dirname(resolve(engine)));
  return [...(own ? [own] : []), ...(process.platform === "darwin" ? ["/Applications/Pilas.app"] : [])];
}

/** De `~/.pilas`, lo que una conversación sí escribe: los archivos de sus skills, lo que le adjuntaste, donde se prueba un
 *  agente (agents.rs › tests_dir) y, con `PILAS_HOME`, los proyectos de esa Pilas de prueba (home.rs). */
const OPEN = [["agent", "skills"], ["agent", "project-skills"], ["agent", "claude-skills"], ["adjuntos"], ["pruebas-agentes"], ["Pilas"]];

/** Qué de Pilas es esta ruta, si no se puede cambiar desde `from` (la carpeta de la conversación). */
export function ownOf(path: string, from = process.cwd()): Own | undefined {
  const p = real(path);
  if (appRoots().some((a) => inside(p, real(a)))) return { kind: "app", path };
  const data = real(pilasDir());
  if (inside(p, data)) return OPEN.some((d) => inside(p, join(data, ...d))) ? undefined : { kind: "datos", path };
  return inPilasRepo(p) && !inPilasRepo(from) ? { kind: "codigo", path } : undefined;
}

// ─────────────────────────── Comandos ───────────────────────────

/** Copian: lo que cambia es el destino (lo último), no lo que leen. */
const COPIES = new Set(["cp", "rsync", "scp", "ditto", "install", "ln", "copy", "copy-item", "cpi", "xcopy", "robocopy"]);
/** Además de los de policy.ts: abren, miden o describen sin cambiar nada. */
const LOOKS = new Set(["open", "start", "shasum", "sha1sum", "md5", "xxd", "hexdump", "od", "strings", "otool", "lipo", "mdls", "lsof", "pgrep", "awk", "for", "done", "fi", "case", "esac", "return", "exit", "export", "local", "set", "lsappinfo"]);
const WRAPPERS = new Set(["sudo", "env", "nohup", "command", "exec", "nice", "caffeinate"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "eval", "powershell", "pwsh"]);
const CODE = new Set(["python", "python3", "py", "node", "bun", "deno", "ruby", "perl", "php", "osascript", "sqlite3"]);

/** Señas de que un trozo de código (Python, Node, SQL…) escribe, borra o lanza algo. */
const WRITES =
  /\bopen\([^)\n]*,\s*(mode\s*=\s*)?['"][rbt]*[wax+]|(?<!stdout|stderr)\.write(_text|_bytes|lines|File|Sync)?\b|\bwriteFile|\bappendFile|\bunlink|\brmtree|\brm(Sync|dir)?\(|\bremove\(|\brename|\bcp(Sync)?\(|\bcopy(file|tree|2|FileSync)?\(|\bmkdir|\bshutil\b|\bsubprocess\b|\bos\.system|child_process|\bexec(Sync|File)|\bspawn|\b(insert|replace)\s+(or\s+\w+\s+)?into\b|\bupdate\s+\w+\s+set\b|\bdelete\s+from\b|\b(drop|alter|create)\s+(table|index|trigger|view|unique)\b|^\s*\.(restore|import|save)\b/im;
const PATHS = process.platform === "win32" ? /(?:~|\/[^\\/\s"'`<>|*?,;:()[\]{}]+|\b[A-Za-z]:)(?:[\\/]+[^\\/\s"'`<>|*?,;:()[\]{}]+)+/g : /(?:~|\/[^/\s"'`<>|*?,;:()[\]{}]+)(?:\/[^/\s"'`<>|*?,;:()[\]{}]+)+/g;

type Look = { from: string; vars: Map<string, string>; bodies: string[] };

const expand = (w: string, vars: Map<string, string>) =>
  w
    .replace(/^~(?=[\\/]|$)/, homedir())
    .replace(/\$env:(USERPROFILE|HOME)\b/gi, homedir())
    .replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a, b) => vars.get(a ?? b) ?? (/^(HOME|USERPROFILE)$/.test(a ?? b) ? homedir() : all));

/** Lo de Pilas que menciona un código, si además tiene señas de escribir. */
function ownInCode(code: string, look: Look): Own | undefined {
  if (!WRITES.test(code)) return undefined;
  for (const m of expand(code, look.vars).matchAll(PATHS)) {
    const own = ownOf(m[0].replace(/^~/, homedir()), look.from);
    if (own) return own;
  }
  // `Path.home() / ".pilas"`: sin la ruta completa.
  return /["'/\\]\.pilas\b/.test(code) && inside(join(homedir(), ".pilas"), pilasDir()) ? { kind: "datos", path: pilasDir() } : undefined;
}

const pathLike = (w: string, at: string) => (/\s/.test(w) ? existsSync(resolve(at, nativePath(w))) : /[\\/~]/.test(w) || existsSync(resolve(at, nativePath(w))));

/** Lo de Pilas que cambiaría un comando que no solo lee. `at`: la carpeta donde corre. */
function ownInPart(words: string[], at: string, shell: Shell, look: Look): Own | undefined {
  if (!words.length || partReads(words, shell)) return undefined;
  const prog = programOf(words[0]);
  const args = words.slice(1);
  if (LOOKS.has(prog)) return undefined;
  if (WRAPPERS.has(prog)) {
    const first = args.findIndex((a) => !/^-|^\w+=/.test(a));
    return first < 0 ? undefined : ownInPart(args.slice(first), at, shell, look);
  }
  const check = (w: string) => ownOf(resolve(at, nativePath(w)), look.from);
  const plain = args.filter((a) => !a.startsWith("-"));
  const body = () => args.flatMap((a) => look.bodies[Number(/^__HEREDOC(\d+)__$/.exec(a)?.[1] ?? -1)] ?? []).join("\n");
  if (SHELLS.has(prog)) {
    const inline = prog === "eval" ? args.join(" ") : args.find((_a, i) => /^-(\w*c|command)$/i.test(args[i - 1] ?? ""));
    return ownInCommand([inline ?? "", body()].join("\n"), prog.startsWith("p") ? "powershell" : "bash", at, look.from);
  }
  if (CODE.has(prog)) {
    // Correr un programa de Pilas no la cambia (el skill de Office se corre desde su carpeta). Un script de otro lado se
    // lee aparte (`scripts`), y `sqlite3 -readonly` no puede escribir.
    if (prog === "sqlite3" && args.some((a) => /^-readonly$|mode=ro\b|immutable=1/.test(a))) return undefined;
    return ownInCode([...args, body()].join("\n"), look);
  }
  if (COPIES.has(prog)) {
    const t = args.findIndex((a) => /^(-t|--target-directory|-Destination)$/i.test(a));
    const dest = t >= 0 ? args[t + 1] : plain[plain.length - 1];
    return dest ? check(dest) : undefined;
  }
  if (prog === "codesign" && !args.some((a) => /^(-\w*[sf]\w*|--sign|--force|--remove-signature)$/.test(a))) return undefined;
  if (prog === "git" && args.includes("clone")) return check(plain[plain.indexOf("clone") + 2] ?? ".");
  if (prog === "tar" && /^-?[a-z]*c/.test(args[0] ?? "")) return plain[0] ? check(/^-/.test(args[0]) ? plain[0] : (plain[1] ?? ".")) : undefined;
  // Lo demás (rm, sed -i, tee, npm run, git commit, un programa que no conocemos): donde corre y lo que nombra.
  for (const a of [".", ...args.map((x) => (/^--?[\w-]+=/.test(x) ? x.slice(x.indexOf("=") + 1) : x)).filter((x) => !x.startsWith("-") && pathLike(x, at))]) {
    const own = check(a);
    if (own) return own;
  }
  return undefined;
}

/** Lo de Pilas que cambiaría un texto de shell, si algo. */
export function ownInCommand(command: string, shell: Shell, cwd: string, from = process.cwd(), scripts: Script[] = []): Own | undefined {
  const look: Look = { from, vars: new Map(), bodies: [] };
  // Lo que va en un heredoc es texto para ese comando, no comandos: una nota que habla de `~/.pilas` no la cambia.
  const typed = command.replace(/<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1([^\n]*)\n([\s\S]*?)(?:^[ \t]*\2[ \t]*$|(?![\s\S]))/gm, (_m, _q, _tag, rest, body) => ` __HEREDOC${look.bodies.push(body) - 1}__ ${rest}\n`);
  // PowerShell separa carpetas con `\` también en macOS y Linux, donde `resolve` lo toma por parte del nombre. Ahí `\` no escapa nada.
  const text = shell === "powershell" && process.platform !== "win32" ? typed.replace(/\\/g, "/") : typed;
  // PowerShell: `$p = "C:\…"; Remove-Item "$p\x"` también guarda la ruta en una variable (en bash la sigue el `while` de abajo).
  if (shell === "powershell") for (const [name, value] of psVariables(text)) look.vars.set(name, expand(value, look.vars));
  let at = cwd;
  for (const part of commandParts(text, shell)) {
    const words = part.words.map((w) => expand(w, look.vars));
    while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) {
      const [name, ...value] = words.shift()!.split("=");
      look.vars.set(name, value.join("=").replace(/^~(?=\/|$)/, homedir()));
    }
    for (const w of part.writes) {
      const own = ownOf(resolve(at, nativePath(expand(w, look.vars))), from);
      if (own) return own;
    }
    if (/^(cd|pushd|chdir|set-location|sl)$/i.test(words[0] ?? "")) {
      at = resolve(at, nativePath(words.slice(1).find((w) => !w.startsWith("-")) ?? homedir()));
      continue;
    }
    const own = ownInPart(words, at, shell, look);
    if (own) return own;
  }
  for (const s of scripts) {
    const sh = /\.(sh|bash|zsh|ps1|psm1)$/i.test(s.path) || !/\.\w+$/.test(s.path);
    const own = sh ? ownInCommand(s.text, /\.psm?1$/i.test(s.path) ? "powershell" : "bash", at, from) : s.text.split("\n").reduce<Own | undefined>((o, l) => o ?? ownInCode(l, look), undefined);
    if (own) return own;
  }
  return undefined;
}

// ─────────────────────────── Herramientas ───────────────────────────

const WHY: Record<Own["kind"], (path: string) => string> = {
  codigo: (p) => `Esto cambiaría el código de Pilas (${p}) desde otro proyecto, y eso solo se hace desde el proyecto de Pilas. Leerlo sí puedes.`,
  app: (p) => `La Pilas instalada (${p}) no se modifica desde una conversación.`,
  datos: (p) => `Los datos de Pilas (${p}) no se cambian a mano ni con comandos: se cambian en sus pantallas (Rutinas, Memoria, Skills, Ajustes). Leerlos sí puedes.`,
};

/** Por qué no se hace esta llamada, si cambiaría algo de Pilas. `cwd`: donde corre; `from`: la carpeta de la conversación. */
export function ownBlock(tool: string, input: Record<string, any> | undefined, cwd: string, opts: { from?: string; scripts?: () => Script[] } = {}): string | undefined {
  const from = opts.from ?? process.cwd();
  let own: Own | undefined;
  if (tool === "edit" || tool === "write") own = input?.path ? ownOf(resolve(cwd, nativePath(expand(String(input.path), new Map()))), from) : undefined;
  else if (tool === "bash" || tool === "powershell") own = ownInCommand(String(input?.command ?? ""), tool, cwd, from, opts.scripts?.());
  else if (tool === "claude_code" && input?.mode !== "plan") own = ownOf(resolve(cwd, nativePath(expand(String(input?.cwd || cwd), new Map()))), from);
  if (!own) return undefined;
  return `${WHY[own.kind](own.path.replace(homedir(), "~"))} No lo intentes de otra forma: dile al usuario qué falta y qué opciones tiene, y espera a que elija.`;
}
