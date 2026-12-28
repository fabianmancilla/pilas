/**
 * Qué hizo cada herramienta, dicho en una línea (docs/UX-CONVERSACION.md §5: «las tarjetas del trabajo»).
 * Registro por herramienta y, dentro de `bash`, por programa (git, pruebas, compilar…). Lo desconocido
 * cae en una descripción genérica. Puro: sin React, se prueba con `node scripts/ui/conversacion-test.ts`.
 *
 * `title` va en pasado (ya pasó), `act` en presente (mientras corre). Lo que va entre `comillas
 * invertidas` se pinta como código.
 */
import { connectorTool } from "../../work/connectors";

export type StepIcon = "term" | "test" | "branch" | "file" | "search" | "edit" | "filePlus" | "agent" | "code" | "mem" | "desk" | "list" | "folder" | "loop" | "doc" | "open" | "clock" | "steps" | "folderPlus";

export type StepInfo = {
  icon: StepIcon;
  /** Ya terminó: «Leyó `api.ts`». */
  title: string;
  /** Mientras corre: «Lee `api.ts`». */
  act: string;
  /** Datos cortos que se ven como etiquetas: «3 commits», «128 pruebas». */
  tags: string[];
  /** Pasos de trámite (el plan): tenues y no cuentan como trabajo. */
  quiet?: boolean;
};

/** Lo mínimo de una herramienta que hace falta para describirla. */
export type ToolLike = { name: string; args: Record<string, unknown>; output: string; status: "running" | "done" | "error"; pending?: boolean; draft?: string };

/**
 * Los argumentos de una herramienta que el modelo todavía escribe: llegan como JSON a medias
 * (`{"path":"a.html","content":"<html>\n<bo`). Se cierra lo que quedó abierto (la cadena, los
 * objetos y listas) y se lee; si aun así no se puede, queda vacío.
 */
export function partialArgs(draft: string): Record<string, unknown> {
  const s = draft.trim();
  if (!s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : {};
  } catch {
    /* a medias: se cierra abajo */
  }
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") stack.pop();
  }
  let t = esc ? s.slice(0, -1) : s;
  if (inStr) t += '"';
  t = t.replace(/[,:]\s*$/, (m) => (m.trim() === ":" ? ":null" : ""));
  const close = stack.reverse().join("");
  // Si lo último es una clave sin valor (`,"con`), se quita: lo demás sí se puede leer.
  for (const c of [t, t.replace(/([{,])\s*"(?:[^"\\]|\\.)*"\s*$/, (_m, p) => (p === "{" ? "{" : ""))]) {
    try {
      const v = JSON.parse(c + close);
      return v && typeof v === "object" ? v : {};
    } catch {
      /* siguiente intento */
    }
  }
  return {};
}

const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`);
const lineCount = (s: string) => (s ? s.split("\n").length : 0);

/** Lo que una herramienta en escritura lleva hasta ahora, para verlo crecer: el texto que escribe. */
export function draftText(t: ToolLike): string {
  if (!t.pending || t.draft === undefined) return "";
  const a = partialArgs(t.draft);
  if (t.name === "write") return str(a.content);
  if (t.name === "edit") {
    const edits = Array.isArray(a.edits) ? a.edits : [a];
    const last = edits[edits.length - 1] as Record<string, unknown> | undefined;
    return str(last?.newText ?? last?.new_string ?? "");
  }
  if (t.name === "bash" || t.name === "powershell") return str(a.command);
  return "";
}

const str = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));
const cut = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
/** Las dos últimas partes de una ruta: `src/api.ts`. */
export function leaf(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return path || ".";
  return parts.slice(-2).join("/");
}
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const code = (s: string) => `\`${s.replace(/`/g, "'")}\``;

// ── bash: un resumidor por programa ──

/** Corta una línea de shell en comandos (`&&`, `||`, `;`) fuera de comillas; de cada uno, lo de antes de `|`. */
export function commandsOf(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | null = null;
  let piped = false;
  const push = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = "";
    piped = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (q) {
      if (c === q) q = null;
      if (!piped) cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      if (!piped) cur += c;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      push();
      i++;
      continue;
    }
    if (c === ";" || c === "\n") {
      push();
      continue;
    }
    if (c === "|") {
      piped = true;
      continue;
    }
    if (!piped) cur += c;
  }
  push();
  return out;
}

/** Quita variables de entorno y envoltorios (`npx`, `call`) para ver qué programa corre. */
function mainCommand(command: string): string {
  let c = command.trim();
  c = c.replace(/^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "");
  c = c.replace(/^(?:npx|call|&)\s+/i, "");
  return c;
}
const CD = /^(?:cd|Set-Location|pushd|popd)\b/i;
const words = (c: string) => c.match(/"[^"]*"|'[^']*'|\S+/g)?.map((w) => w.replace(/^["']|["']$/g, "")) ?? [];

type Counts = { passed: number; failed: number } | null;

/** Cuántas pruebas pasaron y fallaron, según lo que imprime cada corredor. */
export function testCounts(out: string): Counts {
  let passed = 0;
  let failed = 0;
  let seen = false;
  // cargo test: «test result: ok. 135 passed; 0 failed; …» (una línea por binario)
  for (const m of out.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)) {
    passed += +m[1];
    failed += +m[2];
    seen = true;
  }
  if (seen) return { passed, failed };
  // vitest: «Tests  2 failed | 126 passed (128)»
  const v = /^\s*Tests\s+(?:(\d+) failed\s*\|\s*)?(\d+) passed/m.exec(out);
  if (v) return { passed: +v[2], failed: +(v[1] ?? 0) };
  // jest: «Tests:       1 failed, 127 passed, 128 total»
  const j = /^Tests:\s+(?:(\d+) failed, )?(?:\d+ skipped, )?(\d+) passed/m.exec(out);
  if (j) return { passed: +j[2], failed: +(j[1] ?? 0) };
  // node --test: «# pass 12» / «# fail 0» (TAP) o «ℹ pass 12» (spec, Node ≥ 20)
  const np = /^(?:#|ℹ) pass (\d+)/m.exec(out);
  if (np) return { passed: +np[1], failed: +(/^(?:#|ℹ) fail (\d+)/m.exec(out)?.[1] ?? 0) };
  // pytest: «== 3 passed, 1 failed in 0.52s ==»
  const py = /=+ (?:(\d+) failed, )?(\d+) passed(?:, (\d+) failed)?.* in [\d.]+s/.exec(out);
  if (py) return { passed: +py[2], failed: +(py[1] ?? py[3] ?? 0) };
  return null;
}

function describeGit(w: string[], out: string, running: boolean): StepInfo {
  const sub = w[1] ?? "";
  const rest = w.slice(2).filter((x) => !x.startsWith("-"));
  const remote = rest[0] ?? "origin";
  const base = { icon: "branch" as const, tags: [] as string[] };
  switch (sub) {
    case "fetch": {
      const fresh = (out.match(/\[new (?:branch|tag)\]/g) ?? []).length;
      const moved = (out.match(/^\s+[0-9a-f]+\.\.[0-9a-f]+\s/gm) ?? []).length;
      return {
        ...base,
        act: `Trae lo nuevo de ${remote}`,
        title: running ? "" : fresh || moved ? `Trajo lo nuevo de ${remote}` : `Nada nuevo en ${remote}`,
        tags: [fresh && plural(fresh, "rama nueva", "ramas nuevas"), moved && plural(moved, "rama avanzó", "ramas avanzaron")].filter(Boolean) as string[],
      };
    }
    case "pull":
      return {
        ...base,
        act: "Trae y aplica lo nuevo",
        title: /Already up to date|Ya está actualizado/i.test(out) ? "Ya estaba al día" : "Aplicó lo nuevo",
        tags: /Fast-forward/.test(out) ? ["avance rápido"] : [],
      };
    case "log": {
      const n = out.split("\n").filter((l) => /^[0-9a-f]{7,40}\s/.test(l) || /^commit [0-9a-f]{40}/.test(l)).length;
      return { ...base, act: "Revisa el historial", title: "Revisó el historial", tags: n ? [plural(n, "commit", "commits")] : [] };
    }
    case "status": {
      const short = out.split("\n").filter((l) => /^(?:[ MADRCU?!]{2}) /.test(l)).length;
      return { ...base, act: "Revisa qué cambió", title: /nothing to commit|nada para hacer commit/i.test(out) ? "Sin cambios pendientes" : "Revisó qué cambió", tags: short ? [plural(short, "archivo", "archivos")] : [] };
    }
    case "diff":
    case "show":
      return { ...base, act: "Revisa los cambios", title: "Revisó los cambios", tags: [] };
    case "commit": {
      const i = w.findIndex((x) => x === "-m" || x === "--message");
      const msg = i >= 0 ? w[i + 1] ?? "" : "";
      return { ...base, act: "Hace commit", title: msg ? `Hizo commit «${cut(msg, 60)}»` : "Hizo commit", tags: [] };
    }
    case "push":
      return { ...base, act: `Publica en ${remote}`, title: `Publicó en ${remote}`, tags: [] };
    case "checkout":
    case "switch":
      return { ...base, act: `Cambia a ${rest[0] ?? "otra rama"}`, title: `Cambió a ${code(rest[0] ?? "otra rama")}`, tags: [] };
    case "add":
      return { ...base, act: "Prepara archivos para commit", title: "Preparó archivos para commit", tags: [] };
    case "branch":
      return { ...base, act: "Revisa las ramas", title: "Revisó las ramas", tags: [] };
    case "merge":
    case "rebase":
      return { ...base, act: `Integra ${rest[0] ?? "cambios"}`, title: `Integró ${code(rest[0] ?? "cambios")}`, tags: [] };
    case "stash":
      return { ...base, act: "Guarda cambios aparte", title: "Guardó cambios aparte (stash)", tags: [] };
    case "clone":
      return { ...base, act: "Clona el repositorio", title: "Clonó el repositorio", tags: [] };
    default:
      return { ...base, act: `git ${sub}`, title: code(cut(`git ${w.slice(1).join(" ")}`, 70)), tags: [] };
  }
}

const TEST = /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|vitest\b|jest\b|cargo\s+test\b|pytest\b|python\s+-m\s+pytest\b|node\s+--test\b|go\s+test\b|dotnet\s+test\b)/i;
const BUILD = /^(?:(?:npm|pnpm|yarn|bun)\s+run\s+build\b|cargo\s+(?:build|check)\b|tsc\b|vite\s+build\b|go\s+build\b|dotnet\s+build\b|make\b)/i;
const INSTALL = /^(?:(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|ci)\b|cargo\s+add\b|pip3?\s+install\b|uv\s+(?:add|pip\s+install|sync)\b)/i;

export function describeCommand(command: string, out: string, running: boolean): StepInfo {
  // De `cd x && npm test && git status` se describe el primero que no es `cd`; los demás, como etiqueta.
  const cmds = commandsOf(command).filter((x) => !CD.test(x));
  const info = describeOne(mainCommand(cmds[0] ?? command), out, running);
  if (cmds.length > 1) info.tags = [...info.tags, cmds.length === 2 ? "y 1 comando más" : `y ${cmds.length - 1} comandos más`];
  return info;
}

function describeOne(c: string, out: string, running: boolean): StepInfo {
  const w = words(c);
  const prog = (w[0] ?? "").toLowerCase().replace(/\.exe$/, "");
  const generic: StepInfo = { icon: "term", act: `Corre ${code(cut(c, 60))}`, title: `Corrió ${code(cut(c, 70))}`, tags: [] };
  if (prog === "git") return describeGit(w, out, running);
  if (TEST.test(c)) {
    const n = testCounts(out);
    const title = !n ? "Corrió las pruebas" : n.failed ? `${plural(n.failed, "prueba falló", "pruebas fallaron")}` : `${plural(n.passed, "prueba pasó", "pruebas pasaron")}`;
    return { icon: "test", act: `Corre las pruebas (${cut(c, 40)})`, title, tags: n && n.failed ? [`${n.passed} pasaron`] : [] };
  }
  if (BUILD.test(c)) {
    const errs = /Found (\d+) errors?/.exec(out)?.[1] ?? (out.match(/^error(?:\[E\d+\])?:/gm) ?? []).length;
    const n = Number(errs) || 0;
    return { icon: "code", act: `Compila (${cut(c, 40)})`, title: n ? `Compilar dio ${plural(n, "error", "errores")}` : "Compiló", tags: [] };
  }
  if (INSTALL.test(c)) return { icon: "loop", act: "Instala dependencias", title: "Instaló dependencias", tags: [] };
  const arg = w.slice(1).filter((x) => !x.startsWith("-"));
  switch (prog) {
    case "ls":
    case "dir":
    case "get-childitem":
    case "gci":
    case "tree":
      return folderStep(arg[0] ?? "", out, running);
    case "cat":
    case "type":
    case "get-content":
    case "gc":
    case "head":
    case "tail":
    case "less":
      return { icon: "file", act: `Lee ${code(leaf(arg[0] ?? ""))}`, title: `Leyó ${code(leaf(arg[0] ?? ""))}`, tags: [] };
    case "grep":
    case "rg":
    case "findstr":
    case "select-string": {
      const n = out ? out.split("\n").filter(Boolean).length : 0;
      return { icon: "search", act: `Busca «${cut(arg[0] ?? "", 40)}»`, title: `Buscó «${cut(arg[0] ?? "", 40)}»`, tags: running ? [] : [n ? plural(n, "resultado", "resultados") : "sin resultados"] };
    }
    case "mkdir":
    case "md":
    case "new-item":
      return { icon: "folder", act: "Crea una carpeta", title: `Creó ${code(leaf(arg[arg.length - 1] ?? ""))}`, tags: [] };
    case "rm":
    case "del":
    case "rmdir":
    case "remove-item":
      return { icon: "term", act: "Borra archivos", title: `Borró ${code(leaf(arg[0] ?? ""))}`, tags: [] };
    case "cp":
    case "copy":
    case "copy-item":
      return { icon: "file", act: "Copia archivos", title: `Copió ${code(leaf(arg[0] ?? ""))}`, tags: [] };
    case "mv":
    case "move":
    case "move-item":
    case "ren":
      return { icon: "file", act: "Mueve archivos", title: `Movió ${code(leaf(arg[0] ?? ""))}`, tags: [] };
    case "curl":
    case "wget":
    case "invoke-webrequest":
    case "iwr": {
      const url = arg.find((x) => /^https?:\/\//.test(x)) ?? "";
      const host = /^https?:\/\/([^/]+)/.exec(url)?.[1] ?? "la red";
      return { icon: "term", act: `Consulta ${host}`, title: `Consultó ${host}`, tags: [] };
    }
    case "node":
    case "python":
    case "python3":
    case "py":
    case "deno":
    case "bun":
    case "tsx": {
      const script = arg[0];
      return script ? { icon: "term", act: `Corre ${code(leaf(script))}`, title: `Corrió ${code(leaf(script))}`, tags: [] } : generic;
    }
  }
  return generic;
}

/** Listar una carpeta: dice cuál («la carpeta del proyecto» si es la de trabajo) y cuántas cosas hay. */
function folderStep(path: string, out: string, running: boolean): StepInfo {
  const p = path.trim().replace(/^["']|["']$/g, "");
  const where = !p || p === "." || p === "./" || p === ".\\" ? "la carpeta del proyecto" : `la carpeta ${code(`${leaf(p.replace(/[\\/]+$/, ""))}/`)}`;
  const n = running ? 0 : out.split("\n").filter((l) => l.trim()).length;
  return { icon: "folder", act: `Revisa qué hay en ${where}`, title: `Revisó qué hay en ${where}`, tags: n ? [plural(n, "elemento", "elementos")] : [] };
}

/** Qué hizo un grupo de pasos, por clase: «Buscó «x» · leyó 3 archivos · corrió 2 comandos». */
const KINDS: Partial<Record<StepIcon, (n: number) => string>> = {
  term: (n) => `corrió ${plural(n, "comando", "comandos")}`,
  file: (n) => `leyó ${plural(n, "archivo", "archivos")}`,
  folder: (n) => `revisó ${plural(n, "carpeta", "carpetas")}`,
  search: (n) => `buscó ${plural(n, "vez", "veces")}`,
  edit: (n) => `hizo ${plural(n, "cambio", "cambios")}`,
  filePlus: (n) => `escribió ${plural(n, "archivo", "archivos")}`,
  test: (n) => `corrió las pruebas ${plural(n, "vez", "veces")}`,
  code: (n) => `compiló ${plural(n, "vez", "veces")}`,
  mem: (n) => `usó la memoria ${plural(n, "vez", "veces")}`,
  desk: (n) => `${plural(n, "acción", "acciones")} en el escritorio`,
};
export function groupSummary(tools: ToolLike[]): string {
  const order: string[] = [];
  const by = new Map<string, ToolLike[]>();
  for (const t of tools) {
    const icon = describeTool(t).icon;
    const k = KINDS[icon] ? icon : `t:${by.size}:${t.name}`;
    if (!by.has(k)) {
      by.set(k, []);
      order.push(k);
    }
    by.get(k)!.push(t);
  }
  const parts = order.map((k) => {
    const ts = by.get(k)!;
    const f = KINDS[k as StepIcon];
    return ts.length === 1 || !f ? ts.map((t) => plain(describeTool(t).title)).join(" · ") : f(ts.length);
  });
  return parts.map((s, i) => (i ? s.charAt(0).toLowerCase() + s.slice(1) : s.charAt(0).toUpperCase() + s.slice(1))).join(" · ");
}

// ── El registro: una entrada por herramienta ──

const SKILL_DOES: Record<string, [string, string]> = { create: ["Crea", "Creó"], patch: ["Mejora", "Mejoró"], write_file: ["Completa", "Completó"], delete: ["Borra", "Borró"] };
/** Rutinas, tareas y proyectos desde el chat (engine/lib/operar.ts): en curso, hecho y, si no se hizo, qué era. */
const OPERATE_DOES: Record<string, [string, string, string]> = {
  create: ["Crea", "Creó", "crear"],
  update: ["Cambia", "Cambió", "cambiar"],
  delete: ["Elimina", "Eliminó", "eliminar"],
  pause: ["Pausa", "Pausó", "pausar"],
  resume: ["Reanuda", "Reanudó", "reanudar"],
  run: ["Corre", "Corrió", "correr"],
  move: ["Mueve", "Movió", "mover"],
  start: ["Empieza", "Empezó", "empezar"],
  archive: ["Archiva", "Archivó", "archivar"],
  unarchive: ["Reactiva", "Reactivó", "reactivar"],
};
const OPERATE_WHAT: Record<string, { icon: StepIcon; one: string; many: string; arg: string }> = {
  routine_manage: { icon: "clock", one: "la rutina", many: "las rutinas", arg: "routine" },
  task_manage: { icon: "steps", one: "la tarea", many: "las tareas", arg: "task" },
  project_manage: { icon: "folderPlus", one: "el proyecto", many: "los proyectos", arg: "project" },
};
/** Lo que se abre desde el paso: el primer enlace de Pilas de lo que contestó (no en una lista). */
export const operateLink = (t: ToolLike): string | undefined =>
  OPERATE_WHAT[t.name] && t.status !== "error" && t.args?.action !== "list" ? /\]\((pilas:\/\/[^)\s]+)\)/.exec(t.output ?? "")?.[1] : undefined;
function describeOperate(t: ToolLike): StepInfo {
  const { icon, one, many, arg } = OPERATE_WHAT[t.name];
  const a = t.args ?? {};
  const does = OPERATE_DOES[str(a.action)];
  if (!does) return { icon, act: `Revisa ${many}`, title: `Revisó ${many}`, tags: [] };
  // El nombre: el que quedó, el que pidió o, si solo dio un id, ninguno.
  const asked = str(a.title || a.name || a[arg]);
  const name = /\[([^\]]+)\]\(pilas:/.exec(t.output ?? "")?.[1] ?? (/^[a-z]+-[a-z0-9]{8,}$/i.test(asked) ? "" : asked);
  const what = name ? `${one} «${cut(name, 48)}»` : one;
  const [act, done, inf] = does;
  return { icon, act: `${act} ${what}`, title: t.status === "error" ? `No se hizo: ${inf} ${what}` : `${done} ${what}`, tags: [] };
}
const DESK: Record<string, [string, string]> = {
  screenshot: ["Toma una captura", "Tomó una captura"],
  get_window_state: ["Revisa la ventana", "Revisó la ventana"],
  list_windows: ["Revisa las ventanas abiertas", "Revisó las ventanas abiertas"],
  list_apps: ["Revisa las aplicaciones", "Revisó las aplicaciones"],
  launch_app: ["Abre una aplicación", "Abrió una aplicación"],
  click: ["Hace clic", "Hizo clic"],
  double_click: ["Hace doble clic", "Hizo doble clic"],
  right_click: ["Hace clic derecho", "Hizo clic derecho"],
  type_text: ["Escribe en la pantalla", "Escribió en la pantalla"],
  press_key: ["Presiona una tecla", "Presionó una tecla"],
  hotkey: ["Usa un atajo", "Usó un atajo"],
  scroll: ["Desplaza", "Desplazó"],
  set_value: ["Llena un campo", "Llenó un campo"],
  drag: ["Arrastra", "Arrastró"],
};

export function describeTool(t: ToolLike): StepInfo {
  if (t.pending) return describeDraft(t);
  return describeRun(t);
}

/** Mientras el modelo la escribe: qué prepara y cuánto lleva (crece en vivo). */
function describeDraft(t: ToolLike): StepInfo {
  const a = { ...t.args, ...(t.draft !== undefined ? partialArgs(t.draft) : {}) };
  const base = describeRun({ ...t, args: a, pending: undefined });
  const path = str(a.path ?? a.file_path);
  const text = draftText(t);
  switch (t.name) {
    case "write":
      // Algunos modelos (Inkling) mandan el contenido antes que la ruta: el nombre llega al final.
      return { ...base, act: path ? `Escribe ${code(leaf(path))}` : text ? "Escribe un archivo" : "Empieza a escribir un archivo", tags: text ? [kb(text.length), plural(lineCount(text), "línea", "líneas")] : [] };
    case "edit": {
      const n = Array.isArray(a.edits) ? a.edits.length : 0;
      return { ...base, act: path ? `Prepara un cambio en ${code(leaf(path))}` : "Prepara un cambio", tags: n > 1 ? [`${n} cambios`] : text ? [plural(lineCount(text), "línea", "líneas")] : [] };
    }
    case "bash":
    case "powershell":
      return { ...base, act: text ? `Prepara ${code(cut(text.split("\n")[0], 60))}` : "Prepara un comando", tags: [] };
    default:
      return { ...base, tags: [] };
  }
}

function describeRun(t: ToolLike): StepInfo {
  const a = t.args ?? {};
  const running = t.status === "running";
  const path = str(a.path ?? a.file_path);
  switch (t.name) {
    case "bash":
      return describeCommand(str(a.command), t.output ?? "", running);
    case "read": {
      // Abrir un SKILL.md es cargar ese skill, con cualquier motor (Claude Code lo pide con su herramienta Skill).
      const skill = /[\\/]skills[\\/]([^\\/]+)[\\/]SKILL\.md$/i.exec(path)?.[1];
      if (skill) return { icon: "doc", act: `Abre el skill ${code(skill)}`, title: `Usó el skill ${code(skill)}`, tags: [] };
      const from = Number(a.offset) || 0;
      const lim = Number(a.limit) || 0;
      return { icon: "file", act: `Lee ${code(leaf(path))}`, title: `Leyó ${code(leaf(path))}`, tags: from || lim ? [lim ? `líneas ${from || 1}–${(from || 1) + lim - 1}` : `desde la línea ${from}`] : [] };
    }
    case "edit": {
      const n = Array.isArray(a.edits) ? a.edits.length : 1;
      return { icon: "edit", act: `Cambia ${code(leaf(path))}`, title: `Cambió ${code(leaf(path))}`, tags: n > 1 ? [`${n} cambios`] : [] };
    }
    case "write":
      return { icon: "filePlus", act: `Escribe ${code(leaf(path))}`, title: `Escribió ${code(leaf(path))}`, tags: [] };
    case "grep": {
      const n = t.output ? t.output.split("\n").filter((l) => l.trim() && !/^No matches/i.test(l)).length : 0;
      return { icon: "search", act: `Busca «${cut(str(a.pattern), 40)}»`, title: `Buscó «${cut(str(a.pattern), 40)}»`, tags: running ? [] : [n ? plural(n, "resultado", "resultados") : "sin resultados"] };
    }
    case "find": {
      const n = t.output ? t.output.split("\n").filter((l) => l.trim() && !/^No files/i.test(l)).length : 0;
      return { icon: "search", act: `Busca archivos ${code(cut(str(a.pattern), 40))}`, title: `Buscó archivos ${code(cut(str(a.pattern), 40))}`, tags: running ? [] : [n ? plural(n, "archivo", "archivos") : "ninguno"] };
    }
    case "ls":
      return folderStep(path, t.output ?? "", running);
    case "Agent": {
      const d = cut(str(a.description || a.subagent_type || "subagente"), 60);
      return { icon: "agent", act: `Un subagente trabaja: ${d}`, title: `Subagente: ${d}`, tags: a.run_in_background ? ["en paralelo"] : [] };
    }
    case "claude_code":
      return { icon: "code", act: `Claude Code trabaja: ${cut(str(a.task), 60)}`, title: `Claude Code: ${cut(str(a.task), 60)}`, tags: a.mode === "plan" ? ["solo plan"] : [] };
    case "task_plan": {
      const steps = Array.isArray(a.steps) ? a.steps.length : 0;
      const done = Number(a.done) || 0;
      return { icon: "list", act: "Actualiza el plan", title: "Actualizó el plan", tags: steps ? [`${Math.min(done, steps)} de ${steps}`] : [], quiet: true };
    }
    case "memory_search":
      return { icon: "mem", act: "Busca en la memoria", title: `Buscó en la memoria «${cut(str(a.query), 40)}»`, tags: [] };
    case "memory_save":
      return { icon: "mem", act: "Guarda una nota", title: "Guardó una nota en la memoria", tags: [] };
    case "memory_forget":
      return { icon: "mem", act: "Olvida una nota", title: "Olvidó una nota de la memoria", tags: [] };
    case "routine_manage":
    case "task_manage":
    case "project_manage":
      return describeOperate(t);
    case "telegram_send": {
      const files = Array.isArray(a.files) ? a.files.map((f) => str(f).split(/[\\/]/).pop() || str(f)) : [];
      const what = files.length === 1 ? code(cut(files[0], 40)) : files.length ? `${files.length} archivos` : "un mensaje";
      return { icon: "open", act: `Te manda ${what} por Telegram`, title: t.status === "error" ? `No se pudo mandar ${what} por Telegram` : `Te mandó ${what} por Telegram`, tags: [] };
    }
    case "skill_manage":
      return { icon: "doc", act: `${SKILL_DOES[str(a.action)]?.[0] ?? "Cambia"} un skill`, title: `${SKILL_DOES[str(a.action)]?.[1] ?? "Cambió"} el skill ${code(str(a.name || "?"))}`, tags: [] };
    case "skill":
      return { icon: "doc", act: `Abre el skill ${code(str(a.name || "?"))}`, title: `Usó el skill ${code(str(a.name || "?"))}`, tags: ["de Claude Code"] };
    case "plan_propose":
      return { icon: "list", act: "Propone cambios a la ruta", title: "Propuso cambios a la ruta", tags: [] };
  }
  if (t.name.startsWith("mcp__escritorio__")) {
    const op = t.name.slice(17);
    const [act, title] = DESK[op] ?? [`Escritorio: ${op}`, `Escritorio: ${op}`];
    const app = str(a.name ?? a.app ?? a.text);
    return { icon: "desk", act, title, tags: app && op !== "type_text" ? [cut(app, 28)] : [] };
  }
  // Buscar una herramienta antes de usarla: así llegan los conectores, con Pi y con Claude Code.
  if (t.name === "tool_search" || t.name === "ToolSearch") return { icon: "search", act: "Busca la herramienta que necesita", title: "Buscó una herramienta", tags: [], quiet: true };
  const ext = connectorTool(t.name);
  if (ext) return { icon: "open", act: ext, title: ext, tags: [] };
  const v = a.command ?? a.path ?? a.file_path ?? a.task ?? a.pattern ?? a.query ?? a.name ?? "";
  const s = cut(str(v), 60);
  return { icon: "term", act: `${t.name}${s ? ` ${s}` : ""}`, title: `${t.name}${s ? ` · ${s}` : ""}`, tags: [] };
}

/** El texto sin las marcas de código (para resúmenes en una línea). */
export const plain = (s: string) => s.replace(/`([^`]*)`/g, "$1");
