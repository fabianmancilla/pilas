import { backgroundStop, runRpc } from "../work/api";

/** Evento de sesión de Pi tal cual llega por stdout (ver docs/json.md de Pi). */
export type PiEvent = { type: string; [key: string]: any };

/**
 * Lo que el store recibe de la ejecución abierta (App traduce los `AppEvent` del pool a esto):
 * proceso arrancado, evento de Pi, línea de stderr o proceso terminado.
 */
export type BridgeEvent =
  | { kind: "started"; pid: number; cwd: string }
  | { kind: "event"; data: PiEvent }
  | { kind: "stderr"; line: string }
  | { kind: "exited"; code: number | null; crashed: boolean };

export type RpcResponse<T = any> = {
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

/**
 * Filtra modelos con los patrones de `enabledModels` (formato de `--models` de Pi):
 * `proveedor/id` o solo `id`, `*` como comodín, sufijo `:nivel` ignorado, sin distinguir mayúsculas.
 */
export function filterModels<M extends { provider: string; id: string }>(models: M[], patterns: string[]): M[] {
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

/** Ejecución abierta en la ventana: a ella van `rpc()` y los comandos de los paneles. */
let currentRun: string | null = null;
export function setCurrentRun(runId: string | null) {
  currentRun = runId;
}

/**
 * Comando RPC de Pi a la ejecución abierta (Rust asigna el `id`). Si su proceso se apagó por
 * inactividad, Rust lo reanuda antes (~2 s).
 */
export async function rpc<T = any>(command: Record<string, unknown>, timeoutMs?: number): Promise<RpcResponse<T>> {
  if (!currentRun) throw new Error("No hay una tarea abierta: escribe un mensaje para empezar una.");
  return runRpc<T>(currentRun, command, timeoutMs);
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
  /** Cuándo dio su última señal: un paso, tokens o un cambio de estado. */
  lastAt?: number;
  /** Su conversación en disco (pilas-bridge.ts); de ahí salen sus pasos con hora. */
  sessionFile?: string;
  /** `false`: no se le puede corregir el rumbo (los de Claude Code; claude-rpc.ts). */
  canSteer?: boolean;
  /** `command`: un comando de fondo de Claude Code (no tiene pasos ni se corrige). */
  kind?: "agent" | "command";
};

export type SubagentSnapshot = {
  v: 1;
  at: number;
  totalCostUsd: number;
  agents: SubagentView[];
  workflows: Array<Record<string, any>>;
};

/** Estado de memoria que publica engine/extensions/memory.ts. */
/** `kind: "claude"`: una nota de Claude Code (engine/lib/claude-memory.ts), con su repositorio, archivo y fecha. */
export type MemoryNoteView = { id: string; kind: string; scope: string; text: string; score?: number; via?: string; uses?: number; from?: string; path?: string; at?: number };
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
  /** Tarea sin memoria (M7): no usa ni guarda notas. */
  off?: boolean;
  /** Cuántas fuentes de fuera leyó la conversación (lo que guarde espera tu visto bueno). */
  external?: number;
  /** Notas de Claude Code que esta tarea puede usar. */
  claude?: number;
  /** El cuaderno del proyecto: notas que van en cada mensaje, sin buscarlas. */
  notebook?: { ids: string[]; tokens: number; cap: number };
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

export type RetroSnapshot = { v: 1; running: string | null; last: RetroOutcome | null; model: string };
/** Retrospectiva de la conversación abierta (despierta su proceso si estaba apagado). */
/** `/pilas-retro` dentro del proceso de Pi (para Pi sin Pilas). En Pilas la retrospectiva la hace Rust: `retroNow`. */
export const runRetro = () => rpc({ type: "prompt", message: "/pilas-retro" });

/** Controla subagentes vía comandos de pilas-bridge (se ejecutan al instante, incluso en un turno). */
export const steerSubagent = (id: string, message: string) =>
  rpc({ type: "prompt", message: `/pilas-steer ${id} ${message}` });
/** Rust confirma que dejó de correr: Pi contesta «bien» aunque el subagente siga. */
export async function stopSubagent(id: string): Promise<{ success: boolean; error?: string }> {
  if (!currentRun) return { success: false, error: "no hay una tarea abierta" };
  return (await backgroundStop(currentRun, id)) ? { success: true } : { success: false, error: "no contestó. En «En marcha» puedes forzarlo" };
}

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
