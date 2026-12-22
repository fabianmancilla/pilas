/**
 * Última señal de lo que corre de fondo (subagentes y comandos), igual para cualquier motor.
 *
 * «En marcha» (src/ui/work/Running.tsx) dice qué hace cada uno y hace cuánto no da señales. Eso sale de lo
 * que cada uno va escribiendo: la conversación del subagente (`sessionFile`, formato de Pi, la escriba Pi o
 * claude-rpc.ts) o la salida del comando. Solo se lee el final del archivo, y solo cuando cambió.
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

/** La herramienta en la que va (la ventana la describe con `describeTool`) o la última que usó. */
export type ActivityNow = { tool: string; args: Record<string, unknown>; running: boolean; at: number };
export type Activity = {
  /** Cuándo dio su última señal (ms). */
  lastAt?: number;
  now?: ActivityNow;
  /** Comandos: sus últimas líneas. */
  tail?: string;
};

const SESSION_BYTES = 64 * 1024;
const OUTPUT_BYTES = 8 * 1024;
const TAIL_LINES = 6;
const TAIL_CHARS = 700;
const ARG_CHARS = 200;
/** Lo que `describeTool` necesita para decir qué hace; lo demás (el contenido de un archivo) no viaja. */
const ARG_KEYS = ["command", "path", "file_path", "pattern", "query", "url", "description", "glob", "task", "subagent_type", "model"];

/** El final de un archivo (`null` si no se puede leer). `cut`: no empieza desde el principio. */
function endOf(file: string, bytes: number): { text: string; cut: boolean } | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const n = Math.min(size, bytes);
    const buf = Buffer.alloc(n);
    const read = readSync(fd, buf, 0, n, size - n);
    return { text: buf.toString("utf8", 0, read), cut: size > n };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function smallArgs(args: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!args || typeof args !== "object") return out;
  for (const k of ARG_KEYS) {
    const v = (args as Record<string, unknown>)[k];
    if (typeof v === "string") out[k] = v.length > ARG_CHARS ? `${v.slice(0, ARG_CHARS - 1)}…` : v;
  }
  return out;
}

/** La última herramienta de una conversación en formato de Pi, y si sigue sin resultado. */
export function lastTool(text: string, cut = false): ActivityNow | undefined {
  const lines = text.split("\n");
  if (cut) lines.shift(); // el primer renglón llegó a medias
  const done = new Set<string>();
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    let e: any;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      continue; // el último, a medio escribir
    }
    const m = e?.message;
    if (e?.type !== "message" || !m) continue;
    if (m.role === "toolResult" && m.toolCallId) done.add(String(m.toolCallId));
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    const calls = m.content.filter((b: any) => b?.type === "toolCall" && b.name);
    if (!calls.length) continue;
    // De varias a la vez, la que sigue abierta dice más que la última.
    const c = calls.findLast((b: any) => !done.has(String(b.id))) ?? calls[calls.length - 1];
    const at = Date.parse(e.timestamp) || Number(m.timestamp) || 0;
    return { tool: String(c.name), args: smallArgs(c.arguments), running: !done.has(String(c.id)), at };
  }
  return undefined;
}

/** Las últimas líneas con algo de la salida de un comando (sin colores ni barras de avance encimadas). */
export function lastLines(text: string): string | undefined {
  const clean = text
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .split("\n")
    .map((l) => (l.includes("\r") ? (l.split("\r").findLast((x) => x.trim()) ?? "") : l).trimEnd())
    .filter((l) => l.trim());
  const out = clean.slice(-TAIL_LINES).join("\n");
  return out ? (out.length > TAIL_CHARS ? `…${out.slice(-(TAIL_CHARS - 1))}` : out) : undefined;
}

type Seen = { mtime: number; size: number; value: Activity };

/** Recuerda lo leído de cada archivo: preguntar por uno que no cambió cuesta un `stat`. */
export class ActivityReader {
  private readonly seen = new Map<string, Seen>();

  /** `kind: "command"` lee la salida (`file`); un subagente, su conversación. */
  read(kind: "agent" | "command", file: string | undefined): Activity {
    if (!file) return {};
    let st: { mtimeMs: number; size: number };
    try {
      st = statSync(file);
    } catch {
      return this.seen.get(file)?.value ?? {};
    }
    const old = this.seen.get(file);
    if (old && old.mtime === st.mtimeMs && old.size === st.size) return old.value;
    const end = endOf(file, kind === "command" ? OUTPUT_BYTES : SESSION_BYTES);
    const value: Activity = { lastAt: Math.round(st.mtimeMs) };
    if (end && kind === "command") value.tail = lastLines(end.text);
    else if (end) value.now = lastTool(end.text, end.cut) ?? old?.value.now;
    this.seen.set(file, { mtime: st.mtimeMs, size: st.size, value });
    return value;
  }

  forget(file: string | undefined) {
    if (file) this.seen.delete(file);
  }
}

/** «Command running in background with ID: b1. Output is being written to: <ruta>. You will be…» → la ruta. */
export function outputPathOf(text: string): string | undefined {
  const m = /Output is being written to:\s*(.+?\.output)\b/s.exec(text);
  return m?.[1]?.trim() || undefined;
}
