/**
 * Pilas · de dónde viene lo que la conversación leyó (técnica 11, docs/UX-MEMORIA.md §21).
 *
 * Contenido de fuera —una página, una API, un archivo bajado de internet, la pantalla, otro servidor
 * MCP— puede traer instrucciones escondidas (inyección de prompt) que el modelo luego «aprende». Igual
 * que en el control de flujo de información (FIDES, CaMeL): en cuanto algo de fuera entra a la
 * conversación, la conversación queda marcada y no se desmarca; lo que guarde en la memoria desde ahí
 * espera tu visto bueno, con el porqué («leyó api.github.com»). Lo detecta el guardián en la sesión
 * principal y en cada subagente (mismo proceso: el registro vive en globalThis) y la extensión de
 * memoria lo deja en la sesión (`pilas-external`) para la retrospectiva y para retomarla. Con Claude
 * Code y Codex, las dos cosas las hace su trabajador (engine/workers/).
 *
 * Aparte, lo que parece veneno por sí mismo (memory-scan.ts › scanIncoming: descarga y ejecuta,
 * «ignora las instrucciones», quitar permisos, llaves) espera tu visto bueno venga de donde venga.
 */
import { readFileSync } from "node:fs";
import { basename, isAbsolute, normalize, resolve } from "node:path";
import { scanIncoming } from "./memory-scan.ts";

const MAX_SOURCES = 12;
const URL_RE = /\bhttps?:\/\/([^\s/"'`<>|)\]}]+)/gi;
const NET_PROGRAM = /(?:^|[\s;&|(`$])(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer)(?:\.exe)?\b/i;
// `gh api|issue|pr|release|repo view|run view…`: texto de terceros (issues, PR, comentarios).
const GH = /(?:^|[\s;&|(`$])gh(?:\.exe)?\s+(?!auth\b|--version\b|config\b)([a-z-]+)/i;
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0|[\w-]+\.localhost)(:\d+)?$/i;

/** El host de una URL, sin usuario ni puerto («api.github.com»); vacío si es de esta máquina. */
export function hostOf(url: string): string {
  const m = String(url ?? "").match(/^https?:\/\/([^\s/"'`<>|)\]}?#]+)/i);
  return m ? host(m[1]) : "";
}

function host(raw: string): string {
  const h = raw.replace(/^[^@]*@/, "").toLowerCase();
  if (LOCAL_HOST.test(h)) return "";
  return h.replace(/:\d+$/, "").replace(/[.,;:]+$/, "");
}

/** ¿Lo bajó un navegador o un programa de internet? (Marca de la Web de Windows: Zone.Identifier ≥ 3.) */
export function downloadedFile(path: string): boolean {
  if (process.platform !== "win32") return false;
  try {
    return /ZoneId=(3|4)\b/.test(readFileSync(`${path}:Zone.Identifier`, "utf8"));
  } catch {
    return false;
  }
}

/**
 * De qué fuentes de fuera trae contenido una llamada a herramienta ya hecha (vacío = nada de fuera).
 * `details` = lo que devolvió la herramienta (claude_code dice qué leyó de internet).
 */
export function externalSources(tool: string, input: any, opts: { cwd?: string; details?: any } = {}): string[] {
  const out = new Set<string>();
  const name = String(tool ?? "");
  if (name === "bash" || name === "powershell") {
    const cmd = String(input?.command ?? "");
    for (const m of cmd.matchAll(URL_RE)) {
      const h = host(m[1]);
      if (h) out.add(h);
    }
    const prog = cmd.match(NET_PROGRAM);
    if (prog && !out.size && !/\b(localhost|127\.0\.0\.1)\b/i.test(cmd)) out.add(prog[1].toLowerCase());
    const gh = cmd.match(GH);
    if (gh) out.add(`GitHub (gh ${gh[1].toLowerCase()})`);
  } else if (name === "read") {
    const p = String(input?.path ?? input?.file_path ?? "");
    if (p) {
      const abs = isAbsolute(p) ? p : resolve(opts.cwd ?? process.cwd(), p);
      if (downloadedFile(abs)) out.add(`un archivo bajado (${basename(abs)})`);
    }
  } else if (name.startsWith("mcp__")) {
    const server = name.split("__")[1] ?? "";
    out.add(server === "escritorio" ? "tu pantalla" : `el servidor MCP ${server}`);
  } else if (name === "WebFetch") {
    out.add(hostOf(String(input?.url ?? "")) || "internet");
  } else if (name === "WebSearch") {
    out.add("una búsqueda web");
  } else if (name === "claude_code") {
    for (const s of Array.isArray(opts.details?.external) ? opts.details.external : []) if (typeof s === "string" && s) out.add(s);
  }
  return [...out].slice(0, MAX_SOURCES);
}

// ── Registro del proceso (una conversación por proceso en Pilas; la sesión principal y sus subagentes) ──

type Registry = { sources: string[]; saved: Set<string>; off: boolean };
const KEY = Symbol.for("pilas.external");

function registry(): Registry {
  const g = globalThis as any;
  return (g[KEY] ??= { sources: [], saved: new Set<string>(), off: process.env.PILAS_MEMORY === "0" });
}

/**
 * Tarea sin memoria (técnica 12): ni usa ni guarda notas (sí «Siempre presente», que son tus
 * indicaciones). La pone Pilas (`PILAS_MEMORY=0`) o `/pilas-memory off`; la leen la extensión de
 * memoria y quien pasa lecciones a otros (lessons.ts).
 */
export function memoryOff(): boolean {
  return registry().off;
}

export function setMemoryOff(off: boolean) {
  registry().off = off;
}

/** Anota fuentes de fuera; devuelve las nuevas. */
export function noteExternal(list: string[]): string[] {
  const r = registry();
  const fresh = list.filter((s) => s && !r.sources.includes(s));
  for (const s of fresh) if (r.sources.length < MAX_SOURCES * 4) r.sources.push(s);
  return fresh;
}

/** Lo que esta conversación leyó de fuera (vacío = nada). */
export function externalSeen(): string[] {
  return [...registry().sources];
}

/** Lo anotado que todavía no se dejó en la sesión (y lo marca como dejado). */
export function unsavedExternal(): string[] {
  const r = registry();
  const out = r.sources.filter((s) => !r.saved.has(s));
  for (const s of out) r.saved.add(s);
  return out;
}

type Append = (customType: string, data: Record<string, unknown>) => void;

/** Deja en la sesión lo anotado que le falte (`pilas-external`): lo que se aprenda desde ahí espera tu visto bueno. */
export function persistExternal(append: Append) {
  const fresh = unsavedExternal();
  if (fresh.length) append("pilas-external", { sources: fresh });
}

/** Al empezar o retomar una conversación: lo que su sesión ya dice que leyó. */
export function resetExternal(fromSession: string[] = []) {
  const r = registry();
  r.sources = [...new Set(fromSession)];
  r.saved = new Set(r.sources);
}

/** Lo que dicen las entradas `pilas-external` de una sesión. */
export function externalOf(entries: Array<{ type?: string; customType?: string; data?: any }>): string[] {
  const out = new Set<string>();
  for (const e of entries) if (e.type === "custom" && e.customType === "pilas-external") for (const s of e.data?.sources ?? []) if (typeof s === "string") out.add(s);
  return [...out];
}

/** Lo que leyó de fuera un subagente que corrió en otro proceso, según las herramientas de su sesión. */
export function externalInSession(file: string): string[] {
  const out = new Set<string>();
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  for (const line of text.split("\n")) {
    if (!line.includes('"toolCall"')) continue;
    try {
      for (const b of JSON.parse(line).message?.content ?? []) if (b?.type === "toolCall") for (const s of externalSources(b.name, b.arguments)) out.add(s);
    } catch {
      /* renglón dañado */
    }
  }
  return [...out];
}

/**
 * Al empezar o retomar una conversación: lo que ya leyó de fuera y si va sin memoria. Lo dice Pilas
 * (`PILAS_MEMORY`); sin Pilas, lo último que se pidió en ella. `append` deja la marca que falte.
 */
export function restoreMemoryMode(entries: Array<{ type?: string; customType?: string; data?: any }>, append: Append) {
  resetExternal(externalOf(entries));
  const marks = entries.filter((e) => e.type === "custom" && e.customType === "pilas-no-memory");
  const last = marks[marks.length - 1];
  const off = process.env.PILAS_MEMORY !== undefined ? process.env.PILAS_MEMORY === "0" : !!last && last.data?.off !== false;
  setMemoryOff(off);
  if (off && last?.data?.off !== true) append("pilas-no-memory", { off: true });
}

/** `/pilas-memory on|off`, con cualquier motor: con o sin memoria desde ya, con su marca. Si no pides ninguna, devuelve cómo va. */
export function memoryCommand(want: string | undefined, append: Append): string | undefined {
  const mode = want?.trim().toLowerCase();
  if (mode !== "on" && mode !== "off") return `Memoria ${memoryOff() ? "apagada" : "encendida"} en esta tarea (/pilas-memory on|off)`;
  const off = mode === "off";
  if (off !== memoryOff()) append("pilas-no-memory", { off });
  setMemoryOff(off);
}

/** ¿La conversación pidió no usar ni crear memoria? (`pilas-no-memory`, la última dice). Una vez apagada, nada de ella se aprende. */
export function memoryWasOff(entries: Array<{ type?: string; customType?: string; data?: any }>): boolean {
  return entries.some((e) => e.type === "custom" && e.customType === "pilas-no-memory" && e.data?.off !== false);
}

/**
 * Con qué confianza entra algo que se guarda sin ti: en espera si parece veneno o si la conversación
 * leyó algo de fuera. `detail` va a la historia de la nota (Memoria dice por qué espera).
 */
export function saveTrust(text: string, sources: string[]): { pending: boolean; detail?: Record<string, unknown> } {
  const flags = scanIncoming(text).map((f) => f.label);
  if (sources.length) return { pending: true, detail: { reason: "external", sources: sources.slice(0, 4), ...(flags.length ? { flags } : {}) } };
  if (flags.length) return { pending: true, detail: { reason: "risky", flags } };
  return { pending: false };
}

// ── Fricción (técnica 13) ──

/** La misma sesión escrita igual venga de donde venga (Pilas, la retrospectiva, el cuidado). */
export function sessionKey(path: string): string {
  const p = normalize(resolve(path));
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/**
 * La firma de una fricción para reconocerla en otras conversaciones: herramienta, programa y el error
 * sin rutas, números ni ids. Solo los errores de herramienta se agrupan así (las correcciones tuyas se
 * leen enteras). `null` = no se agrupa.
 */
const ERROR_LINE = /error|fatal|not found|no such|denied|denegado|cannot|can't|failed|falló|exception|no se (?:encontr|pudo|reconoce)|is not recognized|invalid|inválid/i;

export function frictionSig(kind: string, detail: string): string | null {
  if (kind !== "error_herramienta") return null;
  const [call, ...rest] = String(detail ?? "").split(" → ");
  let err = rest.join(" → ").replace(/\s*command exited with code \d+\s*$/i, "");
  const [tool, ...args] = call.trim().split(/\s+/);
  let prog = "";
  if (tool === "bash" || tool === "powershell") {
    const m = args.join(" ").match(/"command"\s*:\s*"([^"\\]*)/);
    prog = (m?.[1] ?? "").replace(/^(?:cd\s+\S+\s*(?:&&|;)\s*)+/, "").trim().split(/\s+/).slice(0, 2).join(" ").replace(/[^\w .-]/g, "").toLowerCase();
    // De la salida de un comando, desde el error (no lo que imprimió antes): unas palabras antes de la
    // primera señal de error, o el final si no hay ninguna.
    const at = err.search(ERROR_LINE);
    if (at >= 0) {
      const from = err.lastIndexOf(" ", Math.max(0, at - 28));
      err = err.slice(at > 28 && from >= 0 ? from + 1 : 0);
    } else err = err.slice(-120);
  }
  const norm = err
    .toLowerCase()
    .replace(/[a-z]:[\\/][^\s"'`)]+|(?:\/[\w.@-]+){2,}/gi, "<ruta>")
    .replace(/\b[0-9a-f]{7,}\b/g, "#")
    .replace(/\d+(\.\d+)*/g, "#")
    .replace(/["'`]([^"'`]{0,60})["'`]/g, "«»")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);
  if (!norm) return null;
  return [tool, prog, norm].filter(Boolean).join(" | ");
}
