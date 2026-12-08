import { Channel, invoke } from "@tauri-apps/api/core";

/** Evento de sesión de Pi tal cual llega por stdout (ver docs/json.md de Pi). */
export type PiEvent = { type: string; [key: string]: any };

/** Lo que manda el backend Rust por el Channel (src-tauri/src/pi.rs → BridgeEvent). */
export type BridgeEvent =
  | { kind: "started"; pid: number; cwd: string; agentDir: string }
  | { kind: "event"; data: PiEvent }
  | { kind: "stderr"; line: string }
  | { kind: "exited"; code: number | null };

export type StartInfo = { pid: number; cwd: string; agentDir: string; extensions: string[] };

export type RpcResponse<T = any> = {
  id: string;
  type: "response";
  command: string;
  success: boolean;
  data?: T;
  error?: string;
};

export type PiModel = {
  id: string;
  name?: string;
  provider: string;
  contextWindow?: number;
  reasoning?: boolean;
};

let currentStart = 0;

/**
 * Cada arranque usa su propio canal. Solo el canal del arranque más reciente entrega eventos:
 * al reiniciar, el `exited` tardío del proceso anterior no debe marcar como detenido al nuevo.
 */
export function startPi(onEvent: (ev: BridgeEvent) => void, cwd?: string, session?: string): Promise<StartInfo> {
  const token = ++currentStart;
  const channel = new Channel<BridgeEvent>();
  channel.onmessage = (ev) => {
    if (token === currentStart) onEvent(ev);
  };
  return invoke<StartInfo>("pi_start", { onEvent: channel, cwd: cwd || null, session: session || null });
}

export function stopPi(): Promise<void> {
  return invoke("pi_stop");
}

/** Patrones `enabledModels` de ~/.pilas/agent/settings.json (vacío = todos). */
export function enabledModelPatterns(): Promise<string[]> {
  return invoke<string[]>("pi_enabled_models");
}

/**
 * Filtra modelos con los patrones de `enabledModels` (formato de `--models` de Pi):
 * `proveedor/id` o solo `id`, `*` como comodín, sufijo `:nivel` ignorado, sin distinguir mayúsculas.
 */
export function filterModels(models: PiModel[], patterns: string[]): PiModel[] {
  const regexes = patterns
    .map((p) => p.trim().replace(/:[a-z]+$/i, ""))
    .filter(Boolean)
    .map((p) => ({
      full: p.includes("/") && !p.startsWith("*"),
      re: new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i"),
    }));
  if (regexes.length === 0) return models;
  return models.filter((m) =>
    regexes.some(({ full, re }) => re.test(`${m.provider}/${m.id}`) || (!full && re.test(m.id))),
  );
}

/** Comando RPC de Pi (sin `id`; Rust lo asigna y correlaciona la respuesta). */
export function rpc<T = any>(command: Record<string, unknown>, timeoutMs?: number): Promise<RpcResponse<T>> {
  return invoke<RpcResponse<T>>("pi_request", { command, timeoutMs: timeoutMs ?? null });
}

/** Envía un registro a Pi sin esperar respuesta (respuestas a diálogos de extensiones). */
export function send(message: Record<string, unknown>): Promise<void> {
  return invoke("pi_send", { message });
}

/** Foto de subagentes que publica engine/extensions/pilas-bridge.ts. */
export type SubagentView = {
  id: string;
  type?: string;
  name?: string;
  description?: string;
  status?: string;
  depth?: number;
  model?: string;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  toolUses?: number;
  tokens?: { input?: number; output?: number; total?: number };
  costUsd?: number;
  result?: string;
  error?: string;
  parentAgentId?: string;
  workflowId?: string;
  lastSteer?: string;
};

export type SubagentSnapshot = {
  v: 1;
  at: number;
  totalCostUsd: number;
  agents: SubagentView[];
  workflows: Array<Record<string, any>>;
};

/** Estado de memoria que publica engine/extensions/memory.ts. */
export type MemoryNoteView = { id: string; kind: string; scope: string; text: string; score?: number; via?: string; uses?: number };
export type MemorySnapshot = {
  v: 1;
  engine: string;
  error?: string;
  counts: { lesson: number; fact: number; episode: number };
  budget: number;
  corePath: string;
  coreTokens: number;
  coreTruncated: boolean;
  project: string;
  lastRecall: { query: string; tokens: number; ms: number; notes: MemoryNoteView[] } | null;
};

/** Resultado de retro.ts (widget pilas:retro). */
export type RetroOutcome = {
  sessionFile: string;
  at: number;
  model: string;
  episode?: { id: string; text: string };
  lessons: Array<{ status: string; id?: string; text: string }>;
  feedback: Array<{ id: string; verdict: string; result: string }>;
  skills: SkillCandidate[];
  frictions: number;
  userTurns: number;
  error?: string;
};
export type SkillCandidate = { action?: "create" | "patch"; name: string; why: string; description?: string; body?: string; scope?: "global" | "project" };

/** Skills disponibles (engine/extensions/skills.ts). */
export type SkillView = { name: string; description: string; scope: "global" | "project"; author: string; uses: number; lastUsed?: number; updated: number; file: string };
export type SkillsSnapshot = { v: 1; promptTokens: number; warn: boolean; skills: SkillView[] };

/** base64 de texto UTF-8 (para pasar el borrador como argumento de un comando). */
const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
export const applySkill = (c: SkillCandidate, source?: string) =>
  rpc({ type: "prompt", message: `/pilas-skill-apply ${b64(JSON.stringify({ ...c, source }))}` });
export const deleteSkill = (name: string) => rpc({ type: "prompt", message: `/pilas-skill-delete ${name}` });

export type RetroSnapshot = { v: 1; running: string | null; last: RetroOutcome | null; model: string };
export const runRetro = () => rpc({ type: "prompt", message: "/pilas-retro" });

export const forgetMemory = (id: string) => rpc({ type: "prompt", message: `/pilas-memory-forget ${id}` });
export const requestMemoryList = () => rpc({ type: "prompt", message: "/pilas-memory-list" });

/** Controla subagentes vía comandos de pilas-bridge (se ejecutan al instante, incluso en un turno). */
export const steerSubagent = (id: string, message: string) =>
  rpc({ type: "prompt", message: `/pilas-steer ${id} ${message}` });
export const stopSubagent = (id: string) => rpc({ type: "prompt", message: `/pilas-stop ${id}` }, 20_000);

/** Texto plano de un contenido de mensaje/resultado de Pi. */
/** Última imagen (captura de pantalla) de un resultado de herramienta, como data URL. */
export function imageOf(content: unknown): string | undefined {
  const blocks = Array.isArray(content)
    ? content
    : content && typeof content === "object" && "content" in content
      ? (content as { content: unknown }).content
      : undefined;
  if (!Array.isArray(blocks)) return undefined;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b?.type === "image" && typeof b.data === "string") return `data:${b.mimeType ?? "image/png"};base64,${b.data}`;
  }
  return undefined;
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("");
  }
  if (content && typeof content === "object" && "content" in content) {
    return textOf((content as { content: unknown }).content);
  }
  return "";
}
