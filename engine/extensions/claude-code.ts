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
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { ClaudeChanges } from "../lib/claude-changes.ts";
import { claudeIsolation } from "../lib/claude-config.ts";
import { lessonsFor } from "../lib/lessons.ts";
import { externalSources, hostOf } from "../lib/memory-taint.ts";
import { killTree, spawnTree } from "../lib/process-tree.ts";
import { changesEnabled } from "../lib/turns.ts";

/** `claude`, o (pruebas) un script de Node que hace de Claude Code. */
const CLAUDE_BIN = process.env.PILAS_CLAUDE_BIN || "claude";

const MAX_PROGRESS_LINES = 20;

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
      // Sin la configuración personal del usuario ni la del repo; sí el CLAUDE.md del proyecto (claude-config.ts).
      const iso = claudeIsolation(cwd);
      args.push(...iso.args);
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

      // Lo que Claude Code leyó de fuera (M7): va en `details.external` y la conversación queda marcada.
      const external = new Set<string>();
      const readsOutside = (block: Record<string, any>) => {
        const name = String(block.name ?? "");
        const input = block.input ?? {};
        if (name === "WebFetch") external.add(hostOf(String(input.url ?? "")) || "internet");
        else if (name === "WebSearch") external.add("una búsqueda web");
        else if (name === "Bash") for (const s of externalSources("bash", { command: input.command })) external.add(s);
        else if (name.startsWith("mcp__")) for (const s of externalSources(name, input)) external.add(s);
      };
      const handle = (ev: ClaudeEvent) => {
        changes?.onStreamEvent(ev);
        if (ev.session_id) sessionId = ev.session_id;
        if (ev.type === "system" && ev.subtype === "init") {
          push(`▶ Claude Code iniciado${ev.model ? ` (${ev.model})` : ""} en ${cwd}`);
          if (lessons.ids.length) push(`🧠 ${lessons.ids.length} lecciones de memoria incluidas (${lessons.ids.join(", ")})`);
        } else if (ev.type === "assistant") {
          for (const block of ev.message?.content ?? []) {
            if (block.type === "text" && block.text?.trim()) push(`💬 ${brief(block.text, 160)}`);
            else if (block.type === "tool_use") {
              push(describeToolUse(block));
              readsOutside(block);
            }
          }
        } else if (ev.type === "result") {
          final = ev;
        }
      };

      const [bin, pre] = /\.(m?js|ts)$/i.test(CLAUDE_BIN) ? [process.execPath, [CLAUDE_BIN]] : [CLAUDE_BIN, []];
      const env = { ...process.env, ...iso.env, ...changes?.env() };
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        // Cancelar mata todo el árbol de Claude Code (en macOS/Linux, por grupo de procesos: process-tree.ts).
        const child = spawnTree(bin, [...pre, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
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
          external: [...external],
          numTurns: final.num_turns,
          durationMs: final.duration_ms,
          costUsd: final.total_cost_usd,
        },
      };
    },
  });
}
