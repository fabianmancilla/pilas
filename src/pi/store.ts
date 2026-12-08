import { textOf, type BridgeEvent, type MemoryNoteView, type MemorySnapshot, type PiEvent, type RetroSnapshot, type SubagentSnapshot } from "./bridge";

export type Status = "stopped" | "starting" | "idle" | "working";

export type Item =
  | { kind: "user"; id: string; text: string }
  | {
      kind: "assistant";
      id: string;
      text: string;
      thinking: string;
      streaming: boolean;
      model?: string;
      error?: string;
    }
  | {
      kind: "tool";
      id: string;
      name: string;
      args: Record<string, unknown>;
      status: "running" | "done" | "error";
      output: string;
      startedAt: number;
      durationMs?: number;
    }
  | { kind: "notice"; id: string; text: string; tone: "info" | "warn" | "error" };

/** `cost` = modelo principal; `toolCost` = trabajadores con costo propio (p. ej. claude_code). */
export type Usage = { input: number; output: number; cacheRead: number; cost: number; toolCost: number };

/** Diálogo pedido por una extensión (select/confirm/input/editor); hay que responderlo. */
export type Dialog = {
  id: string;
  method: "select" | "confirm" | "input" | "editor";
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
};

export type State = {
  status: Status;
  items: Item[];
  usage: Usage;
  subagents: SubagentSnapshot | null;
  memory: MemorySnapshot | null;
  memoryList: MemoryNoteView[] | null;
  retro: RetroSnapshot | null;
  dialogs: Dialog[];
  queue: { steering: string[]; followUp: string[] };
  log: string[];
  pid?: number;
  cwd?: string;
  agentDir?: string;
};

export type Action =
  | { type: "starting" }
  | { type: "bridge"; ev: BridgeEvent }
  | { type: "notice"; text: string; tone?: "info" | "warn" | "error" }
  | { type: "clear" }
  | { type: "dialogDone"; id: string };

export const initialState: State = {
  status: "stopped",
  items: [],
  usage: { input: 0, output: 0, cacheRead: 0, cost: 0, toolCost: 0 },
  subagents: null,
  memory: null,
  memoryList: null,
  retro: null,
  dialogs: [],
  queue: { steering: [], followUp: [] },
  log: [],
};

const MAX_LOG = 400;
let seq = 0;
const uid = (p: string) => `${p}-${++seq}`;

function pushLog(log: string[], line: string): string[] {
  const next = log.length >= MAX_LOG ? log.slice(log.length - MAX_LOG + 1) : log.slice();
  next.push(line);
  return next;
}

/** Último mensaje del asistente que sigue transmitiendo. */
function lastStreaming(items: Item[]): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "assistant" && it.streaming) return i;
  }
  return -1;
}

function updateAt(items: Item[], index: number, patch: (it: Item) => Item): Item[] {
  if (index < 0) return items;
  const next = items.slice();
  next[index] = patch(items[index]);
  return next;
}

function updateTool(items: Item[], toolCallId: string, patch: (it: Extract<Item, { kind: "tool" }>) => Item) {
  const index = items.findIndex((it) => it.kind === "tool" && it.id === toolCallId);
  return updateAt(items, index, (it) => patch(it as Extract<Item, { kind: "tool" }>));
}

function onPiEvent(state: State, e: PiEvent): State {
  switch (e.type) {
    case "agent_start":
      return { ...state, status: "working" };

    case "agent_settled":
      return {
        ...state,
        status: "idle",
        items: e.aborted
          ? [...state.items, { kind: "notice", id: uid("n"), text: "Detenido.", tone: "warn" }]
          : state.items,
      };

    case "message_start": {
      const m = e.message ?? {};
      if (m.role === "user") {
        return { ...state, items: [...state.items, { kind: "user", id: uid("u"), text: textOf(m.content) }] };
      }
      if (m.role === "assistant") {
        return {
          ...state,
          items: [
            ...state.items,
            { kind: "assistant", id: uid("a"), text: "", thinking: "", streaming: true, model: m.model },
          ],
        };
      }
      return state; // system / toolResult / custom: no se muestran como burbuja
    }

    case "message_update": {
      const ame = e.assistantMessageEvent ?? {};
      if (ame.type !== "text_delta" && ame.type !== "thinking_delta") return state;
      const index = lastStreaming(state.items);
      return {
        ...state,
        items: updateAt(state.items, index, (it) =>
          it.kind !== "assistant"
            ? it
            : ame.type === "text_delta"
              ? { ...it, text: it.text + ame.delta }
              : { ...it, thinking: it.thinking + ame.delta },
        ),
      };
    }

    case "message_end": {
      const m = e.message ?? {};
      if (m.role !== "assistant") return state;
      const blocks: any[] = Array.isArray(m.content) ? m.content : [];
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
      const thinking = blocks.filter((b) => b.type === "thinking").map((b) => b.thinking).join("\n");
      const u = m.usage ?? {};
      const index = lastStreaming(state.items);
      return {
        ...state,
        usage: {
          input: state.usage.input + (u.input ?? 0),
          output: state.usage.output + (u.output ?? 0),
          cacheRead: state.usage.cacheRead + (u.cacheRead ?? 0),
          cost: state.usage.cost + (u.cost?.total ?? 0),
          toolCost: state.usage.toolCost,
        },
        items: updateAt(state.items, index, (it) =>
          it.kind !== "assistant"
            ? it
            : {
                ...it,
                text,
                thinking,
                streaming: false,
                error:
                  m.stopReason === "error" || m.stopReason === "aborted"
                    ? (m.errorMessage ?? m.stopReason)
                    : undefined,
              },
        ),
      };
    }

    case "tool_execution_start":
      return {
        ...state,
        items: [
          ...state.items,
          {
            kind: "tool",
            id: e.toolCallId,
            name: e.toolName,
            args: e.args ?? {},
            status: "running",
            output: "",
            startedAt: Date.now(),
          },
        ],
      };

    case "tool_execution_update":
      return {
        ...state,
        items: updateTool(state.items, e.toolCallId, (it) => ({ ...it, output: textOf(e.partialResult) })),
      };

    case "tool_execution_end":
      return {
        ...state,
        usage: {
          ...state.usage,
          toolCost: state.usage.toolCost + (Number(e.result?.details?.costUsd) || 0),
        },
        items: updateTool(state.items, e.toolCallId, (it) => ({
          ...it,
          status: e.isError ? "error" : "done",
          output: textOf(e.result) || it.output,
          durationMs: e.durationMs ?? Date.now() - it.startedAt,
        })),
      };

    case "queue_update":
      return { ...state, queue: { steering: e.steering ?? [], followUp: e.followUp ?? [] } };

    case "compaction_start":
      return notice(state, `Compactando contexto (${e.reason})…`, "info");
    case "auto_retry_start":
      return notice(state, `Reintento ${e.attempt}/${e.maxAttempts}: ${e.errorMessage}`, "warn");
    case "auto_retry_end":
      return e.success ? state : notice(state, `Falló tras reintentos: ${e.finalError}`, "error");
    case "extension_error":
      return notice(state, `Error en extensión ${e.extensionPath}: ${e.error}`, "error");

    case "extension_ui_request":
      return onExtensionUi(state, e);

    default:
      return state;
  }
}

function onExtensionUi(state: State, e: PiEvent): State {
  switch (e.method) {
    case "setWidget":
      if (e.widgetKey === "pilas:memory" || e.widgetKey === "pilas:memory-list") {
        try {
          const data = e.widgetLines?.[0] ? JSON.parse(e.widgetLines[0]) : null;
          return e.widgetKey === "pilas:memory" ? { ...state, memory: data } : { ...state, memoryList: data?.notes ?? null };
        } catch {
          return state;
        }
      }
      if (e.widgetKey === "pilas:retro") {
        try {
          return { ...state, retro: e.widgetLines?.[0] ? JSON.parse(e.widgetLines[0]) : null };
        } catch {
          return state;
        }
      }
      if (e.widgetKey === "pilas:subagents") {
        try {
          return { ...state, subagents: e.widgetLines?.[0] ? JSON.parse(e.widgetLines[0]) : null };
        } catch {
          return state;
        }
      }
      return state;
    case "notify":
      return notice(
        state,
        String(e.message ?? ""),
        e.notifyType === "error" ? "error" : e.notifyType === "warning" ? "warn" : "info",
      );
    case "select":
    case "confirm":
    case "input":
    case "editor":
      return {
        ...state,
        dialogs: [
          ...state.dialogs,
          {
            id: e.id,
            method: e.method,
            title: e.title,
            message: e.message,
            options: e.options,
            placeholder: e.placeholder,
            prefill: e.prefill,
          },
        ],
      };
    default:
      return state; // setStatus, setTitle, set_editor_text: sin uso por ahora
  }
}

function notice(state: State, text: string, tone: "info" | "warn" | "error" = "info"): State {
  return { ...state, items: [...state.items, { kind: "notice", id: uid("n"), text, tone }] };
}

/** Cierra mensajes y herramientas que seguían abiertos cuando Pi terminó o se reinició. */
function interruptOpen(items: Item[]): Item[] {
  return items.map((it): Item =>
    it.kind === "assistant" && it.streaming
      ? { ...it, streaming: false, error: "interrumpido" }
      : it.kind === "tool" && it.status === "running"
        ? { ...it, status: "error", output: `${it.output}\n(interrumpido)` }
        : it,
  );
}

export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "starting":
      return { ...state, status: "starting", dialogs: [], items: interruptOpen(state.items) };
    case "notice":
      return notice(state, action.text, action.tone);
    case "clear":
      return { ...state, items: [], usage: initialState.usage, subagents: null, queue: initialState.queue };
    case "dialogDone":
      return { ...state, dialogs: state.dialogs.filter((d) => d.id !== action.id) };
    case "bridge": {
      const ev = action.ev;
      switch (ev.kind) {
        case "started":
          return {
            ...notice(state, `Pi listo (pid ${ev.pid}) en ${ev.cwd}`, "info"),
            status: "idle",
            pid: ev.pid,
            cwd: ev.cwd,
            agentDir: ev.agentDir,
          };
        case "exited":
          return {
            ...notice(state, `Pi terminó (código ${ev.code ?? "?"}).`, ev.code === 0 ? "info" : "warn"),
            status: "stopped",
            pid: undefined,
            dialogs: [],
            items: interruptOpen(state.items),
          };
        case "stderr":
          return { ...state, log: pushLog(state.log, `stderr  ${ev.line}`) };
        case "event": {
          const next = onPiEvent(state, ev.data);
          if (ev.data.type === "message_update") return next; // demasiado ruido para el log
          return { ...next, log: pushLog(next.log, `evento  ${JSON.stringify(ev.data).slice(0, 240)}`) };
        }
      }
    }
  }
  return state;
}
