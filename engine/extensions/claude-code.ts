/**
 * Pilas · trabajador Claude Code.
 *
 * Registra la herramienta `claude_code`: el modelo de Pi le delega una tarea completa
 * a Claude Code en modo headless (`claude -p --output-format stream-json`), ve su avance
 * en vivo (tool_execution_update) y recibe el reporte final.
 *
 * Usa el binario oficial `claude` con su propio login (nada de tokens OAuth en Pi).
 * Las instrucciones de Claude Code (~30K tokens) viven en SU contexto, no en el de Pi.
 */
import { spawn, type ChildProcess } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { memoryRuntime } from "../lib/memory-runtime.ts";
import { projectRoot } from "../lib/project.ts";

const CLAUDE_BIN = process.env.PILAS_CLAUDE_BIN || "claude";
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

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(CLAUDE_BIN, args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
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
      });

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
