/**
 * Pilas · trabajador Claude Code.
 *
 * Registra la herramienta `claude_code`: el modelo de Pi le delega una tarea completa
 * a Claude Code en modo headless (`claude -p --output-format stream-json`), ve su avance
 * en vivo (tool_execution_update) y recibe el reporte final.
 *
 * Usa el binario oficial `claude` con su propio login (nada de tokens OAuth en Pi).
 * Las instrucciones de Claude Code (~30K tokens) viven en SU contexto, no en el de Pi.
 *
 * Con Pilas (F2.7), sus cambios en archivos entran a la cola de cambios como los de `edit`/`write`:
 * `ClaudeChanges` lanza Claude Code con hooks PreToolUse/PostToolUse (engine/guard/claude-hook.mjs)
 * que avisan aquí antes y después de cada Edit/Write; antes se toma el turno del archivo (nada se
 * empalma con otras tareas) y después el cambio va al diario con sus copias (Resultados, deshacer).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { fileKey, lineDelta, saveCopy, sha } from "../guard/files.ts";
import { memoryRuntime } from "../lib/memory-runtime.ts";
import { projectRoot } from "../lib/project.ts";
import { acquireTurn, changesEnabled, releaseTurn } from "../lib/turns.ts";

/** `claude`, o (pruebas) un script de Node que hace de Claude Code. */
const CLAUDE_BIN = process.env.PILAS_CLAUDE_BIN || "claude";
const HOOK = fileURLToPath(new URL("../guard/claude-hook.mjs", import.meta.url));
/** Herramientas de Claude Code que cambian archivos. */
const WRITE_TOOLS = "Edit|Write|MultiEdit|NotebookEdit";

type Pending = { abs: string; key: string; lease?: string; before: Buffer | null; tool: string };

/** Cambios de Claude Code en la cola de cambios de Pilas (ver arriba). Uno por llamada a claude_code. */
class ClaudeChanges {
  private server?: Server;
  private readonly token = randomUUID();
  private readonly pending = new Map<string, Pending>();
  private settingsFile?: string;
  private url?: string;
  /** Cambios que anotó (para el reporte). */
  count = 0;

  constructor(
    private readonly cwd: string,
    private readonly signal?: AbortSignal,
  ) {}

  /** Arranca el servidor local y devuelve los argumentos extra para `claude`. */
  async start(): Promise<string[]> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((ok) => this.server!.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/${this.token}`;
    const cmd = (phase: string) => `"${process.execPath.replace(/\\/g, "/")}" "${HOOK.replace(/\\/g, "/")}" ${phase}`;
    const settings = {
      hooks: {
        PreToolUse: [{ matcher: WRITE_TOOLS, hooks: [{ type: "command", command: cmd("pre"), timeout: 150 }] }],
        PostToolUse: [{ matcher: WRITE_TOOLS, hooks: [{ type: "command", command: cmd("post"), timeout: 60 }] }],
      },
    };
    this.settingsFile = join(tmpdir(), `pilas-claude-${process.pid}-${this.token.slice(0, 8)}.json`);
    await writeFile(this.settingsFile, JSON.stringify(settings));
    return ["--settings", this.settingsFile];
  }

  env(): Record<string, string> {
    return this.url ? { PILAS_CC_URL: this.url } : {};
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const prefix = `/${this.token}/`;
    if (req.method !== "POST" || !req.url?.startsWith(prefix)) {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    let out: Record<string, unknown> = {};
    try {
      const ev = JSON.parse(body);
      out = req.url.slice(prefix.length) === "pre" ? await this.pre(ev) : await this.post(ev);
    } catch {
      // un aviso que no se entiende no frena a Claude Code
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  }

  private target(ev: any): string | null {
    const p = ev?.tool_input?.file_path ?? ev?.tool_input?.notebook_path;
    if (typeof p !== "string" || !p) return null;
    return isAbsolute(p) ? p : resolve(typeof ev.cwd === "string" ? ev.cwd : this.cwd, p);
  }

  /** Antes de escribir: el turno del archivo y su contenido de antes. */
  private async pre(ev: any): Promise<Record<string, unknown>> {
    // Lo pendiente es de herramientas que ya terminaron (si fallaron, no hubo PostToolUse).
    await this.settleAll();
    const abs = this.target(ev);
    if (!abs) return {};
    const key = await fileKey(abs);
    const turn = await acquireTurn(`file:${key}`, "claude_code", this.signal);
    if ("aborted" in turn) return { block: "Se canceló mientras esperaba el archivo." };
    const before = await readFile(abs).catch(() => null);
    this.pending.set(String(ev.tool_use_id ?? abs), { abs, key, lease: "lease" in turn ? turn.lease : undefined, before, tool: String(ev.tool_name ?? "") });
    return {};
  }

  /** Después de escribir: el cambio al diario (con copias) y el turno se suelta. */
  private async post(ev: any): Promise<Record<string, unknown>> {
    const id = ev?.tool_use_id && this.pending.has(String(ev.tool_use_id)) ? String(ev.tool_use_id) : this.target(ev);
    const p = id ? this.pending.get(id) : undefined;
    if (!p || !id) return {};
    this.pending.delete(id);
    await this.settle(p);
    return {};
  }

  private async settle(p: Pending) {
    let change: Record<string, unknown> | undefined;
    try {
      const after = await readFile(p.abs).catch(() => null);
      if (after && !(p.before && after.equals(p.before))) {
        const dir = process.env.PILAS_CHANGES_DIR || undefined;
        if (p.before) await saveCopy(dir, sha(p.before), p.before);
        const h = sha(after);
        await saveCopy(dir, h, after);
        const { added, removed } = lineDelta(p.before?.toString("utf-8") ?? "", after.toString("utf-8"));
        change = { path: p.abs, key: p.key, tool: "claude_code", before: p.before ? sha(p.before) : null, after: h, added, removed };
        this.count++;
      }
    } catch {
      // sin registro de este cambio, pero el turno se suelta igual
    }
    if (p.lease) releaseTurn(p.lease, change ? "escrito" : "sin cambios", undefined, change ? { change } : undefined);
  }

  private async settleAll() {
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) await this.settle(p);
  }

  async stop() {
    await this.settleAll();
    this.server?.close();
    if (this.settingsFile) await unlink(this.settingsFile).catch(() => undefined);
  }
}
const MAX_PROGRESS_LINES = 20;
const LESSON_MIN_SCORE = 0.35; // un poco más estricto que la memoria del orquestador (0.32)
const LESSON_MAX = 3;

/** Lecciones de la memoria de Pilas relevantes para la tarea (Claude Code no ve la conversación). */
export async function lessonsFor(task: string, cwd: string): Promise<{ block: string; ids: string[] }> {
  try {
    const { store } = memoryRuntime();
    const project = projectRoot(cwd);
    const hits = await store.search(task, { project, kinds: ["lesson", "fact"], limit: 8, waitMs: 3000 });
    const top = hits[0]?.score ?? 0;
    const chosen = hits
      .filter((h) => h.via !== "embeddings" || (h.score >= LESSON_MIN_SCORE && h.score >= top - 0.12))
      .slice(0, LESSON_MAX);
    if (!chosen.length) return { block: "", ids: [] };
    store.markUsed(chosen.map((h) => h.id));
    return {
      block: `\n\nLecciones de experiencias anteriores en esta máquina (tenlas en cuenta):\n${chosen.map((h) => `- ${h.text}`).join("\n")}`,
      ids: chosen.map((h) => h.id),
    };
  } catch (err) {
    if (process.env.PILAS_DEBUG) console.error("lessonsFor:", err);
    return { block: "", ids: [] }; // la memoria es opcional para el trabajador
  }
}

type ClaudeEvent = {
  type: string;
  subtype?: string;
  model?: string;
  session_id?: string;
  message?: { content?: Array<Record<string, any>> };
  result?: string;
  is_error?: boolean;
  num_turns?: number;
  duration_ms?: number;
  total_cost_usd?: number;
};

function brief(value: unknown, max = 90): string {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function describeToolUse(block: Record<string, any>): string {
  const input = block.input ?? {};
  const hint =
    input.file_path ?? input.path ?? input.command ?? input.pattern ?? input.description ?? input.url ?? "";
  return `→ ${block.name}${hint ? ` ${brief(hint, 80)}` : ""}`;
}

function killTree(child: ChildProcess) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  } else {
    child.kill("SIGTERM");
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "claude_code",
    label: "Claude Code",
    description:
      "Delegate a self-contained coding task to Claude Code (Anthropic's coding agent, run headless). " +
      "It works in its own context with its own tools and returns a final report. It cannot see this " +
      "conversation: include the goal, relevant files, constraints and how to verify the result. " +
      "mode 'plan' = read-only analysis; mode 'edit' (default) = may edit files. Shell commands that need " +
      "approval are denied unless allowed in the project's .claude/settings.json.",
    promptSnippet: "Delegate a self-contained coding task to Claude Code and receive its final report",
    promptGuidelines: [
      "Use claude_code for substantial multi-file coding work; claude_code cannot see this conversation, so pass every detail it needs.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "Complete, self-contained task for Claude Code" }),
      cwd: Type.Optional(Type.String({ description: "Working directory; defaults to the current one" })),
      mode: Type.Optional(StringEnum(["plan", "edit"] as const)),
      resumeSessionId: Type.Optional(
        Type.String({ description: "Continue a previous Claude Code session (id from an earlier report)" }),
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const cwd = params.cwd || ctx.cwd;
      const args = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        params.mode === "plan" ? "plan" : "acceptEdits",
      ];
      if (params.resumeSessionId) args.push("--resume", params.resumeSessionId);
      // Con Pilas, sus cambios en archivos van a la cola de cambios (turno por archivo y diario).
      const changes = changesEnabled() && params.mode !== "plan" ? new ClaudeChanges(cwd, signal) : undefined;
      if (changes) args.push(...(await changes.start()));
      const lessons = params.resumeSessionId ? { block: "", ids: [] as string[] } : await lessonsFor(params.task, cwd);

      const progress: string[] = [];
      let sessionId: string | undefined;
      let final: ClaudeEvent | undefined;
      let stderr = "";

      const push = (line: string) => {
        progress.push(line);
        if (progress.length > MAX_PROGRESS_LINES) progress.shift();
        onUpdate?.({
          content: [{ type: "text", text: progress.join("\n") }],
          details: { status: "running", sessionId },
        });
      };

      const handle = (ev: ClaudeEvent) => {
        if (ev.session_id) sessionId = ev.session_id;
        if (ev.type === "system" && ev.subtype === "init") {
          push(`▶ Claude Code iniciado${ev.model ? ` (${ev.model})` : ""} en ${cwd}`);
          if (lessons.ids.length) push(`🧠 ${lessons.ids.length} lecciones de memoria incluidas (${lessons.ids.join(", ")})`);
        } else if (ev.type === "assistant") {
          for (const block of ev.message?.content ?? []) {
            if (block.type === "text" && block.text?.trim()) push(`💬 ${brief(block.text, 160)}`);
            else if (block.type === "tool_use") push(describeToolUse(block));
          }
        } else if (ev.type === "result") {
          final = ev;
        }
      };

      const [bin, pre] = /\.(m?js|ts)$/i.test(CLAUDE_BIN) ? [process.execPath, [CLAUDE_BIN]] : [CLAUDE_BIN, []];
      const env = { ...process.env, ...changes?.env() };
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(bin, [...pre, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        const onAbort = () => killTree(child);
        signal?.addEventListener("abort", onAbort, { once: true });

        let buffer = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          buffer += chunk;
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl).replace(/\r$/, "");
            buffer = buffer.slice(nl + 1);
            if (!line.trim()) continue;
            try {
              handle(JSON.parse(line));
            } catch {
              /* línea no JSON: se ignora */
            }
          }
        });
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-4000);
        });
        child.on("error", (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(new Error(`No pude lanzar Claude Code (${CLAUDE_BIN}): ${err.message}`));
        });
        child.on("close", (code) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(code);
        });
        // La tarea va por stdin: evita problemas de comillas/saltos de línea en Windows.
        child.stdin.end(params.task + lessons.block);
      }).finally(() => changes?.stop());

      if (signal?.aborted) throw new Error("Claude Code cancelado.");
      if (!final) {
        throw new Error(`Claude Code terminó (código ${exitCode}) sin resultado.\n${stderr.trim()}`);
      }
      if (final.is_error) {
        throw new Error(`Claude Code reportó un error: ${final.result ?? stderr.trim()}`);
      }

      const footer = [
        sessionId && `sesión ${sessionId}`,
        final.num_turns !== undefined && `${final.num_turns} turnos`,
        final.duration_ms !== undefined && `${Math.round(final.duration_ms / 1000)} s`,
        final.total_cost_usd !== undefined && `≈ $${final.total_cost_usd.toFixed(3)}`,
        changes?.count && `${changes.count} ${changes.count === 1 ? "cambio" : "cambios"} en archivos (Resultados)`,
      ]
        .filter(Boolean)
        .join(" · ");

      return {
        content: [{ type: "text", text: `${final.result ?? "(sin texto)"}\n\n[Claude Code · ${footer}]` }],
        details: {
          status: "done",
          sessionId,
          lessonIds: lessons.ids,
          numTurns: final.num_turns,
          durationMs: final.duration_ms,
          costUsd: final.total_cost_usd,
        },
      };
    },
  });
}
