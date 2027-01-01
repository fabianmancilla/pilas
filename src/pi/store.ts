import { loadFrom, loadOf, nextLoad, tokensText, type Load } from "../work/load";
import type { SkillsSnapshot } from "./bridge";
import { imageOf, textOf, type BridgeEvent, type MemoryNoteView, type MemorySnapshot, type PiEvent, type RetroSnapshot, type SubagentSnapshot } from "./bridge";
import type { RunState } from "../work/api";
import { toMs } from "../ui/work/time";

/**
 * Estado de la vista de chat de la tarea abierta.
 *
 * Desde el punto B el proceso Pi lo administra Rust (pool.rs): arranca con el primer mensaje, se
 * apaga por inactividad, se reanuda al escribir y se recupera solo tras una caída. La vista sigue
 * a la ejecución (`runState`) y a los eventos de Pi (agent_start → working, agent_settled → idle):
 *
 *   idle (tarea nueva o terminada) ⇄ starting (en cola / arrancando) ⇄ working
 *
 * `stopped` y `recovering` quedan para compatibilidad con registros viejos.
 * Las transiciones no previstas se anotan en el registro en vez de aplicarse en silencio.
 */
export type Status = "stopped" | "starting" | "idle" | "working" | "recovering";

const TRANSITIONS: Record<Status, Status[]> = {
  stopped: ["starting", "recovering"],
  starting: ["idle", "working", "stopped", "recovering"],
  idle: ["working", "stopped", "recovering", "starting"],
  working: ["idle", "stopped", "recovering", "starting"],
  recovering: ["starting", "stopped"],
};

function go(state: State, to: Status, why: string): State {
  if (state.status === to) return state;
  if (!TRANSITIONS[state.status].includes(to)) {
    return { ...state, log: pushLog(state.log, `estado   transición inesperada ${state.status} → ${to} (${why}); se aplica igual`), status: to };
  }
  return { ...state, status: to };
}

/** `at`: hora (ms) en que pasó; 0 si no se sabe (registros viejos). */
export type Item =
  | { kind: "user"; id: string; text: string; at: number }
  | {
      kind: "assistant";
      id: string;
      at: number;
      text: string;
      thinking: string;
      streaming: boolean;
      model?: string;
      error?: string;
    }
  | {
      kind: "tool";
      /** Única en la conversación (clave de React). Casi siempre es `callId`. */
      id: string;
      /** El id que da el proveedor; algunos lo repiten entre turnos. Las actualizaciones van a la más reciente. */
      callId: string;
      name: string;
      args: Record<string, unknown>;
      status: "running" | "done" | "error";
      output: string;
      /** última captura de pantalla que devolvió (escritorio) */
      image?: string;
      startedAt: number;
      durationMs?: number;
      /** Mientras hay un diálogo abierto (casi siempre el permiso que pidió el guardián antes de
       *  ejecutarla) la herramienta no corre: la tarjeta lo dice y ese rato no cuenta en su tiempo. */
      waiting?: "permiso" | "respuesta";
      waitingSince?: number;
      waitedMs?: number;
      /** `details` del resultado (p. ej. `agentId` de un subagente). */
      details?: Record<string, unknown>;
      /** El modelo todavía no la ejecuta: la está escribiendo o la terminó de escribir y va a correr.
       *  `draft` = sus argumentos tal como llegan (JSON a medias); `draftAt` = cuándo empezó a escribirla;
       *  `ci` = su bloque en el mensaje (los pedazos llegan por bloque). */
      pending?: boolean;
      draft?: string;
      draftAt?: number;
      ci?: number;
    }
  | { kind: "notice"; id: string; text: string; tone: "info" | "warn" | "error"; at: number };

/** Lo que pi-subagents guardó de cada subagente terminado (entrada `subagents:record` de la sesión). */
export type SubagentRecord = { id: string; type?: string; description?: string; status?: string; startedAt?: number; completedAt?: number; sessionFile?: string; result?: string };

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
  /** ms antes de que Pi lo dé por cancelado (si lo indica). */
  timeout?: number;
  /** cuándo llegó (para la cuenta regresiva). */
  at: number;
};

/** Estado del guardián (engine/extensions/permissions.ts). */
export type PermissionsSnapshot = {
  v: 1;
  mode: "seguro" | "estricto" | "auto" | "mirar";
  allows: string[];
  asking: number;
  local: { model: string | null; waiting: number };
  /** Solo con Codex CLI: lo que su sandbox limita además del modo (engine/lib/codex-policy.ts). */
  codex?: string | null;
};

export type State = {
  status: Status;
  /** Ya se leyó lo que había (o nació aquí). Antes de eso, sin mensajes no quiere decir que esté vacía. */
  read: boolean;
  /** No se pudo leer lo que había en el disco (lo que se ve puede ser solo una parte). */
  lost: string | null;
  items: Item[];
  usage: Usage;
  /** Cuánto lleva la conversación (work/load.ts); `null` = aún no se sabe. */
  load: Load | null;
  subagents: SubagentSnapshot | null;
  /** Subagentes de conversaciones leídas del disco, por id (para ver sus pasos). */
  records: Record<string, SubagentRecord>;
  memory: MemorySnapshot | null;
  memoryList: MemoryNoteView[] | null;
  retro: RetroSnapshot | null;
  permissions: PermissionsSnapshot | null;
  skills: SkillsSnapshot | null;
  dialogs: Dialog[];
  queue: { steering: string[]; followUp: string[] };
  log: string[];
  pid?: number;
  cwd?: string;
};

export type Action =
  | { type: "starting" }
  | { type: "bridge"; ev: BridgeEvent }
  /** `beforeWaiting`: va antes de la herramienta que esperaba (p. ej. «Permitido una vez» antes del paso que lo pidió). */
  | { type: "notice"; text: string; tone?: "info" | "warn" | "error"; beforeWaiting?: boolean }
  /** `keep`: lo que ya se veía se queda mientras se vuelve a leer del disco. */
  | { type: "clear"; keep?: boolean }
  /** No hay nada que leer del disco: lo que se ve es todo. */
  | { type: "read" }
  | { type: "lost"; error: string }
  | { type: "dialogDone"; id: string }
  | { type: "recovering"; attempt: number }
  | { type: "stopped" }
  | { type: "hydrate"; messages: any[]; subagents?: SubagentRecord[] }
  /** Estado de la ejecución abierta según Rust (null = tarea nueva, aún sin ejecución). */
  | { type: "runState"; state: RunState | null };

export const initialState: State = {
  status: "idle",
  read: false,
  lost: null,
  items: [],
  usage: { input: 0, output: 0, cacheRead: 0, cost: 0, toolCost: 0 },
  load: null,
  subagents: null,
  records: {},
  memory: null,
  memoryList: null,
  retro: null,
  permissions: null,
  skills: null,
  dialogs: [],
  queue: { steering: [], followUp: [] },
  log: [],
};

const MAX_LOG = 400;
/** Lo que queda en la conversación donde la paraste. */
export const STOPPED = "Detenido.";
let seq = 0;
const uid = (p: string) => `${p}-${++seq}`;

/**
 * Una respuesta que llegó a su tope sin terminar (lo que razona también cuenta): sin decirlo, parecía que el
 * modelo había acabado. Si se cortó escribiendo una herramienta no hace falta: se ve ahí y el modelo sigue.
 */
const cutShort = (m: any): string | undefined =>
  m.stopReason === "length" && !(Array.isArray(m.content) && m.content.some((b: any) => b.type === "toolCall"))
    ? "La respuesta se cortó: el modelo llegó a su límite de salida. Escribe «continúa» para que siga."
    : undefined;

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

type ToolItemT = Extract<Item, { kind: "tool" }>;

/** Una herramienta que el modelo escribe: aparece con `toolcall_start`, crece con cada `toolcall_delta`
 *  y con `toolcall_end` queda con sus argumentos completos, lista para correr (`tool_execution_start`). */
function composing(state: State, ame: any): State {
  if (ame.type === "toolcall_start") {
    const now = Date.now();
    const id = toolKey((k) => state.items.some((it) => it.id === k), String(ame.id ?? uid("tc")));
    const it: ToolItemT = { kind: "tool", id, callId: String(ame.id ?? id), name: String(ame.toolName ?? ""), args: {}, status: "running", output: "", startedAt: now, pending: true, draft: "", draftAt: now, ci: ame.contentIndex };
    return { ...state, items: [...state.items, it] };
  }
  let index = -1;
  for (let i = state.items.length - 1; i >= 0 && index < 0; i--) {
    const it = state.items[i];
    if (it.kind === "tool" && it.pending && it.ci === ame.contentIndex) index = i;
  }
  if (index < 0) return state;
  return {
    ...state,
    items: updateAt(state.items, index, (it) => {
      if (it.kind !== "tool") return it;
      if (ame.type === "toolcall_delta") return { ...it, draft: (it.draft ?? "") + String(ame.delta ?? "") };
      const call = ame.toolCall ?? {};
      return { ...it, callId: call.id ? String(call.id) : it.callId, args: call.arguments && typeof call.arguments === "object" ? call.arguments : it.args, draft: undefined };
    }),
  };
}

/** Las que seguían escribiéndose cuando el mensaje terminó sin pedir herramientas: no van a correr. */
function dropPending(items: Item[], why: string): Item[] {
  if (!items.some((it) => it.kind === "tool" && it.pending)) return items;
  return items.map((it) => (it.kind === "tool" && it.pending ? { ...it, pending: undefined, draft: undefined, ci: undefined, status: "error" as const, output: why, durationMs: 0 } : it));
}

function updateTool(items: Item[], toolCallId: string, patch: (it: Extract<Item, { kind: "tool" }>) => Item) {
  let index = -1;
  for (let i = items.length - 1; i >= 0 && index < 0; i--) {
    const it = items[i];
    if (it.kind === "tool" && it.callId === toolCallId) index = i;
  }
  return updateAt(items, index, (it) => patch(it as Extract<Item, { kind: "tool" }>));
}

/** Clave única para una herramienta: su id, o uno derivado si ese ya se usó en la conversación. */
function toolKey(taken: (id: string) => boolean, callId: string): string {
  return callId && !taken(callId) ? callId : `${callId || "tool"}#${uid("t")}`;
}

function onPiEvent(state: State, e: PiEvent): State {
  switch (e.type) {
    case "agent_start":
      return go(state, "working", "agent_start");

    case "agent_settled":
      return {
        ...go(state, "idle", "agent_settled"),
        items: e.aborted
          ? [...dropPending(state.items, "Se detuvo mientras la escribía."), { kind: "notice", id: uid("n"), text: STOPPED, tone: "warn", at: Date.now() }]
          : dropPending(state.items, "No llegó a correr."),
      };

    case "message_start": {
      const m = e.message ?? {};
      if (m.role === "user") {
        return { ...state, items: [...state.items, { kind: "user", id: uid("u"), text: textOf(m.content), at: toMs(m.timestamp) || Date.now() }] };
      }
      if (m.role === "assistant") {
        return {
          ...state,
          items: [
            ...state.items,
            { kind: "assistant", id: uid("a"), at: toMs(m.timestamp) || Date.now(), text: "", thinking: "", streaming: true, model: m.model },
          ],
        };
      }
      return state; // system / toolResult / custom: no se muestran como burbuja
    }

    case "message_update": {
      const ame = e.assistantMessageEvent ?? {};
      if (ame.type === "toolcall_start" || ame.type === "toolcall_delta" || ame.type === "toolcall_end") return composing(state, ame);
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
      // Herramientas que el modelo empezó a escribir y no van a correr (se cortó, falló, llegó a su límite).
      const dropped = m.stopReason === "toolUse" ? null : m.stopReason === "length" ? "Se cortó: el modelo llegó a su límite de salida mientras la escribía." : "Se interrumpió mientras la escribía.";
      const blocks: any[] = Array.isArray(m.content) ? m.content : [];
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
      const thinking = blocks.filter((b) => b.type === "thinking").map((b) => b.thinking).join("\n");
      const u = m.usage ?? {};
      const index = lastStreaming(state.items);
      const before = dropped ? dropPending(state.items, dropped) : state.items;
      const end = { text, thinking, streaming: false, error: m.stopReason === "error" || m.stopReason === "aborted" ? (m.errorMessage ?? m.stopReason) : cutShort(m) };
      // La abriste a medio mensaje: su principio no llegó (o se lo llevó la lectura del archivo), pero el final lo trae completo.
      const late = (items: Item[]): Item[] => {
        const had = [...items].reverse().find((it) => it.kind === "assistant");
        if ((!text && !thinking && !end.error) || (had?.kind === "assistant" && had.text === text && had.thinking === thinking)) return items;
        return [...items, { kind: "assistant", id: uid("a"), at: toMs(m.timestamp) || Date.now(), model: m.model, ...end }];
      };
      return {
        ...state,
        usage: {
          input: state.usage.input + (u.input ?? 0),
          output: state.usage.output + (u.output ?? 0),
          cacheRead: state.usage.cacheRead + (u.cacheRead ?? 0),
          cost: state.usage.cost + (u.cost?.total ?? 0),
          toolCost: state.usage.toolCost,
        },
        load: nextLoad(state.load, loadOf(m)),
        items: index < 0 ? late(before) : updateAt(before, index, (it) => (it.kind !== "assistant" ? it : { ...it, ...end })),
      };
    }

    case "tool_execution_start": {
      // Ya la veíamos mientras el modelo la escribía: ahora corre (su tiempo cuenta desde aquí).
      const i = state.items.findIndex((it) => it.kind === "tool" && it.pending && it.callId === e.toolCallId);
      if (i >= 0) {
        return {
          ...state,
          items: updateAt(state.items, i, (it) =>
            it.kind !== "tool" ? it : { ...it, name: e.toolName ?? it.name, args: e.args ?? it.args, pending: undefined, draft: undefined, ci: undefined, startedAt: Date.now() },
          ),
        };
      }
      return {
        ...state,
        items: [
          ...state.items,
          {
            kind: "tool",
            id: toolKey((id) => state.items.some((it) => it.id === id), e.toolCallId),
            callId: e.toolCallId,
            name: e.toolName,
            args: e.args ?? {},
            status: "running",
            output: "",
            startedAt: Date.now(),
          },
        ],
      };
    }

    case "tool_execution_update":
      return {
        ...state,
        items: updateTool(state.items, e.toolCallId, (it) => ({ ...it, output: textOf(e.partialResult), image: imageOf(e.partialResult) ?? it.image })),
      };

    case "tool_execution_end":
      return pruneImages({
        ...state,
        usage: {
          ...state.usage,
          toolCost: state.usage.toolCost + (Number(e.result?.details?.costUsd) || 0),
        },
        items: updateTool(state.items, e.toolCallId, (it) => ({
          ...it,
          status: e.isError ? "error" : "done",
          output: textOf(e.result) || it.output,
          image: imageOf(e.result) ?? it.image,
          details: e.result?.details && typeof e.result.details === "object" ? e.result.details : it.details,
          durationMs: e.durationMs ?? Date.now() - it.startedAt - waitedMs(it),
          waiting: undefined,
          waitingSince: undefined,
        })),
      });

    case "queue_update":
      return { ...state, queue: { steering: e.steering ?? [], followUp: e.followUp ?? [] } };

    case "compaction_start":
      return notice(state, COMPACTING, "info");
    case "compaction_end": {
      const calm = { ...state, items: state.items.filter((it) => it.kind !== "notice" || it.text !== COMPACTING) };
      if (e.aborted) return calm;
      if (!e.result) return notice(calm, `No pudo resumir lo anterior${e.errorMessage ? `: ${e.errorMessage}` : ""}.`, "warn");
      // Cuánto quedó: Claude Code lo sabe; Pi manda su cálculo.
      const r = e.result as { tokensBefore?: number; tokensAfter?: number; estimatedTokensAfter?: number };
      const was = r.tokensBefore, is = r.tokensAfter ?? r.estimatedTokensAfter;
      const how = was ? ` (iba en ${tokensText(was)}${is ? `, quedó en ${r.tokensAfter ? "" : "unos "}${tokensText(is)}` : ""})` : "";
      return notice({ ...calm, load: is ? { tokens: is, window: state.load?.window ?? null } : null }, `Se llenó: resumió lo anterior para seguir${how}.`, "info");
    }
    case "auto_retry_start":
      // Por ritmo no es una falla: la línea de estado dice que espera su lugar (runs.rs › retry_text).
      return tooManyAtOnce(e.errorMessage) ? state : notice(state, `Reintento ${e.attempt}/${e.maxAttempts}: ${e.errorMessage}`, "warn");
    case "auto_retry_end":
      if (e.success) return state;
      return notice(state, tooManyAtOnce(e.finalError) ? "z.ai siguió al tope después de varios intentos. Escríbele para que siga, o cambia de modelo." : `Falló tras reintentos: ${e.finalError}`, "error");
    case "extension_error":
      return notice(state, `Error en extensión ${e.extensionPath}: ${e.error}`, "error");

    case "extension_ui_request":
      return onExtensionUi(state, e);

    default:
      return state;
  }
}

/** Mientras el motor resume lo anterior; al terminar lo reemplaza lo que pasó. */
const COMPACTING = "Se llenó: está resumiendo lo anterior para seguir…";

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
      if (e.widgetKey === "pilas:skills") {
        try {
          return { ...state, skills: e.widgetLines?.[0] ? JSON.parse(e.widgetLines[0]) : null };
        } catch {
          return state;
        }
      }
      if (e.widgetKey === "pilas:permissions") {
        try {
          return { ...state, permissions: e.widgetLines?.[0] ? JSON.parse(e.widgetLines[0]) : null };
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
      if (e.widgetKey === "pilas:dialogo") {
        // Quien abrió el diálogo lo abandonó (Claude Code corregido): la tarjeta ya no sirve.
        try {
          const { closed, closedTitle } = JSON.parse(e.widgetLines?.[0] ?? "{}");
          const dialogs = state.dialogs.filter((d) => d.id !== closed && !(closedTitle && d.title === closedTitle));
          return dialogs.length === state.dialogs.length ? state : { ...state, dialogs, items: dialogs.length ? state.items : endWaiting(state.items) };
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
        items: markWaiting(state.items, String(e.title ?? "")),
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
            timeout: typeof e.timeout === "number" ? e.timeout : undefined,
            at: Date.now(),
          },
        ],
      };
    default:
      return state; // setStatus, setTitle, set_editor_text: sin uso por ahora
  }
}

type ToolItem = Extract<Item, { kind: "tool" }>;

/** Lo que lleva esperando una herramienta (diálogos ya cerrados + el que sigue abierto). */
function waitedMs(it: ToolItem, now = Date.now()): number {
  return (it.waitedMs ?? 0) + (it.waitingSince ? now - it.waitingSince : 0);
}

/** Llegó un diálogo: las herramientas en curso esperan (permiso si es del guardián, 🔐). */
function markWaiting(items: Item[], title: string): Item[] {
  if (title.startsWith("pilas:")) return items; // turnos y consultas internas: los contesta Pilas
  const why = title.startsWith("🔐") ? "permiso" : "respuesta";
  const now = Date.now();
  return items.map((it) => (it.kind === "tool" && it.status === "running" && !it.waitingSince ? { ...it, waiting: why, waitingSince: now } : it));
}

/** Ya no queda ningún diálogo abierto: las herramientas siguen y su espera se descuenta. */
function endWaiting(items: Item[]): Item[] {
  const now = Date.now();
  return items.map((it) => (it.kind === "tool" && it.waitingSince ? { ...it, waitedMs: waitedMs(it, now), waiting: undefined, waitingSince: undefined } : it));
}

/** z.ai: muchas a la vez o muy seguidas (los códigos de engine/lib/provider-error.ts › tooManyAtOnce). */
const tooManyAtOnce = (error: unknown) => /429/.test(String(error)) && /"130[235]"/.test(String(error));

function notice(state: State, text: string, tone: "info" | "warn" | "error" = "info"): State {
  return { ...state, items: [...state.items, { kind: "notice", id: uid("n"), text, tone, at: Date.now() }] };
}

const MAX_UI_IMAGES = 12;

/** La UI guarda solo las últimas capturas (cada una pesa cientos de KB en memoria). */
function pruneImages(state: State): State {
  let seen = 0;
  let changed = false;
  const items = state.items.slice();
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== "tool" || !it.image) continue;
    if (++seen > MAX_UI_IMAGES) {
      items[i] = { ...it, image: undefined };
      changed = true;
    }
  }
  return changed ? { ...state, items } : state;
}

/**
 * Reconstruye el chat desde `get_messages` o un archivo de sesión. `open`: las herramientas que aún
 * no tienen resultado siguen corriendo (los pasos de un subagente vivo); si no, se dan por terminadas.
 */
export function itemsFromMessages(messages: any[], { open = false }: { open?: boolean } = {}): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, number>();
  const keys = new Set<string>();
  for (const m of messages ?? []) {
    if (m.role === "user") {
      const text = textOf(m.content);
      if (text.trim() && !text.startsWith("/pilas-")) items.push({ kind: "user", id: uid("u"), text, at: toMs(m.timestamp) });
    } else if (m.role === "assistant") {
      const blocks: any[] = Array.isArray(m.content) ? m.content : [];
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
      const thinking = blocks.filter((b) => b.type === "thinking").map((b) => b.thinking).join("\n");
      if (text || thinking || m.errorMessage) {
        items.push({ kind: "assistant", id: uid("a"), at: toMs(m.timestamp), text, thinking, streaming: false, model: m.model, error: m.stopReason === "error" ? m.errorMessage : cutShort(m) });
      }
      for (const b of blocks.filter((b) => b.type === "toolCall")) {
        tools.set(b.id, items.length); // si el id se repite, el resultado va a la más reciente
        const id = toolKey((k) => keys.has(k), b.id);
        keys.add(id);
        items.push({ kind: "tool", id, callId: b.id, name: b.name, args: b.arguments ?? {}, status: open ? "running" : "done", output: "", startedAt: toMs(m.timestamp) || Date.now(), durationMs: open ? undefined : 0 });
      }
    } else if (m.role === "toolResult") {
      const i = tools.get(m.toolCallId);
      const it = i !== undefined ? items[i] : undefined;
      if (it && it.kind === "tool") {
        // El resultado trae cuándo terminó y cuánto tardó: empezó a la hora del resultado menos eso.
        // Sin `durationMs` (registros viejos) se aproxima con la hora del mensaje que la pidió.
        const end = toMs(m.timestamp);
        const took = typeof m.durationMs === "number" ? m.durationMs : end && it.startedAt ? Math.max(0, end - it.startedAt) : 0;
        const startedAt = end && typeof m.durationMs === "number" ? end - m.durationMs : it.startedAt;
        const details = m.details && typeof m.details === "object" ? m.details : undefined;
        items[i!] = { ...it, status: m.isError ? "error" : "done", output: textOf(m.content), image: imageOf(m.content), startedAt, durationMs: took, details };
      }
    } else if (m.role === "stopped") items.push({ kind: "notice", id: uid("n"), text: STOPPED, tone: "warn", at: toMs(m.timestamp) }); // sessions.rs › read_session
  }
  return items;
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
      return { ...go(state, "starting", "start"), dialogs: [], items: interruptOpen(state.items) };
    case "runState": {
      // La ejecución manda: en cola/arrancando → arrancando; trabajando/esperando/te necesita →
      // trabajando; terminada (revisión, falló, detenida) o sin ejecución → lista para escribir.
      const s = action.state;
      const to: Status = s === "queued" || s === "starting" ? "starting" : s === "working" || s === "waiting" || s === "needs_you" ? "working" : "idle";
      return to === state.status ? state : { ...state, status: to };
    }
    case "recovering":
      return notice(
        { ...go(state, "recovering", "caída"), dialogs: [], items: interruptOpen(state.items) },
        `Pi se detuvo inesperadamente. Reiniciando y reabriendo la conversación (intento ${action.attempt}/3)…`,
        "warn",
      );
    case "stopped":
      return go(state, "stopped", "manual");
    case "hydrate": {
      const records: Record<string, SubagentRecord> = { ...state.records };
      for (const r of action.subagents ?? []) if (r?.id) records[r.id] = r;
      return { ...state, read: true, lost: null, items: itemsFromMessages(action.messages), load: loadFrom(action.messages), records };
    }
    case "notice": {
      let at = -1;
      if (action.beforeWaiting) for (let i = state.items.length - 1; i >= 0 && at < 0; i--) if (state.items[i].kind === "tool" && (state.items[i] as { waiting?: string }).waiting) at = i;
      if (at < 0) return notice(state, action.text, action.tone);
      const items = [...state.items];
      items.splice(at, 0, { kind: "notice", id: uid("notice"), text: action.text, tone: action.tone ?? "info", at: Date.now() });
      return { ...state, items };
    }
    case "clear":
      return { ...state, lost: null, items: action.keep ? state.items : [], usage: initialState.usage, load: null, subagents: null, records: {}, queue: initialState.queue };
    case "read":
      return state.read ? state : { ...state, read: true };
    case "lost":
      return { ...state, read: true, lost: action.error };
    case "dialogDone": {
      const dialogs = state.dialogs.filter((d) => d.id !== action.id);
      // Uno que vino de Inicio no está aquí: sin cambio, o quien lo quita al vencer se cicla (Permit.tsx, chat.tsx).
      if (dialogs.length === state.dialogs.length && !state.items.some((it) => it.kind === "tool" && it.waitingSince)) return state;
      return { ...state, dialogs, items: dialogs.length ? state.items : endWaiting(state.items) };
    }
    case "bridge": {
      const ev = action.ev;
      switch (ev.kind) {
        case "started":
          // El estado lo decide la ejecución (runState); aquí solo se anota el proceso.
          return { ...state, pid: ev.pid, cwd: ev.cwd, log: pushLog(state.log, `proceso  Pi arrancó (pid ${ev.pid}) en ${ev.cwd}`) };
        case "exited":
          if (ev.crashed) {
            // Pilas (pool.rs) lo reanuda solo con la misma conversación y repite el turno.
            return notice(
              { ...state, pid: undefined, dialogs: [], queue: initialState.queue, items: interruptOpen(state.items) },
              `Pi se detuvo inesperadamente (código ${ev.code ?? "?"}). Pilas lo reanuda con la misma conversación…`,
              "warn",
            );
          }
          // Apagado normal (inactividad, tarea cerrada): al escribir se reanuda solo.
          return { ...state, pid: undefined, dialogs: [], queue: initialState.queue, log: pushLog(state.log, `proceso  Pi se apagó (código ${ev.code ?? "?"}); se reanuda al escribir`) };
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

// Recarga en caliente (Vite; la Pilas de uso diario corre así): este módulo guarda estado de toda la
// ventana. Si un cambio lo alcanza, volver a ejecutarlo dejaría una copia nueva y vacía mientras la
// ventana sigue suscrita a la vieja, así que mejor se recarga la ventana entera.
if (import.meta.hot) {
  import.meta.hot.accept(() => location.reload());
}
