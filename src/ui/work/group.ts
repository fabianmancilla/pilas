/**
 * La conversación como partes (docs/UX-CONVERSACION.md §8): lo que el modelo dice, los pasos entre dos
 * cosas que dice (plegables), los cambios a archivos (nunca se pliegan), los subagentes (su propia
 * tarjeta, §12) y los avisos. Cada parte sabe cuándo empezó y, si ya terminó, cuándo terminó. Puro.
 */
import type { Item } from "../../pi/store";
import { modelName } from "../../work/workers";

export type ToolItem = Extract<Item, { kind: "tool" }>;
export type AssistantItem = Extract<Item, { kind: "assistant" }>;

export type Step = { kind: "tool"; id: string; item: ToolItem } | { kind: "thought"; id: string; text: string; streaming: boolean; at: number };

/** `at`: cuándo empezó (ms; 0 = no se sabe). `end`: cuándo terminó, si ya terminó y se sabe. */
type Timed = { at: number; end?: number };
export type Part = Timed &
  (
    | { kind: "user"; id: string; text: string }
    /** `reply`: lo que escribiste después (contesta sus opciones); `last`: la última respuesta, sin contestar.
     *  `thought`: lo que razonó antes de decirlo (va discreto debajo, no como un paso). */
    | { kind: "say"; id: string; item: AssistantItem; reply?: string; last?: boolean; thought?: string }
    | { kind: "steps"; id: string; steps: Step[] }
    /** `fails`: intentos del mismo cambio que no se aplicaron antes de este (el texto ya no coincidía). */
    | { kind: "edit"; id: string; item: ToolItem; fails?: number }
    /** Subagentes lanzados juntos (herramienta `Agent`): una tarjeta por cada uno. */
    | { kind: "agents"; id: string; tools: ToolItem[] }
    | { kind: "notice"; id: string; text: string; tone: "info" | "warn" | "error" }
    | { kind: "error"; id: string; text: string }
  );

/** Un cambio a un archivo que ya se aplicó: va como tarjeta propia con su diff. */
export const isEditCard = (t: ToolItem) => (t.name === "edit" || t.name === "write") && t.status === "done";

/** Lanzar un subagente (pi-subagents o Claude Code) o un comando de fondo de Claude Code
 *  (`details.background`, engine/workers/claude-rpc.ts): tarjeta propia con su avance. */
export const isAgentCall = (t: ToolItem) => t.name === "Agent" || t.name === "claude_code" || t.details?.background === "command";

/** Pasos de trámite: no cuentan como trabajo en el resumen del grupo. */
export const isQuiet = (s: Step) => s.kind === "thought" || s.item.name === "task_plan";

/** Cuándo empezó un paso y cuándo terminó (si ya terminó). */
export function stepTimes(s: Step): { at: number; end?: number } {
  if (s.kind === "thought") return { at: s.at, end: s.streaming ? undefined : s.at };
  const t = s.item;
  // Lo que el modelo todavía escribe cuenta desde que empezó a escribirlo.
  if (t.status === "running") return { at: t.draftAt ?? t.startedAt };
  return { at: t.startedAt, end: t.durationMs !== undefined ? t.startedAt + t.durationMs + (t.waitedMs ?? 0) : t.startedAt };
}

function stepsSpan(steps: Step[]): Timed {
  const times = steps.map(stepTimes);
  const known = times.map((t) => t.at).filter((x) => x > 0);
  const at = known.length ? Math.min(...known) : 0;
  const open = times.some((t) => t.end === undefined);
  return { at, end: open ? undefined : Math.max(at, ...times.map((t) => t.end ?? 0)) };
}

export function groupItems(items: Item[]): Part[] {
  const out: Part[] = [];
  let steps: Step[] = [];
  let by: string | undefined; // quién contesta: si cambias de modelo a media conversación, se dice dónde
  const flush = () => {
    if (steps.length) out.push({ kind: "steps", id: `g:${steps[0].id}`, steps, ...stepsSpan(steps) });
    steps = [];
  };
  for (const it of items) {
    switch (it.kind) {
      case "user":
        flush();
        out.push({ kind: "user", id: it.id, text: it.text, at: it.at });
        break;
      case "notice":
        flush();
        out.push({ kind: "notice", id: it.id, text: it.text, tone: it.tone, at: it.at });
        break;
      case "tool":
        if (isEditCard(it)) {
          flush();
          out.push({ kind: "edit", id: it.id, item: it, at: it.startedAt, end: it.startedAt + (it.durationMs ?? 0) });
        } else if (isAgentCall(it)) {
          flush();
          const prev = out[out.length - 1];
          // Varios subagentes seguidos (en paralelo) van en la misma tarjeta.
          if (prev?.kind === "agents") out[out.length - 1] = { ...prev, tools: [...prev.tools, it] };
          else out.push({ kind: "agents", id: `ag:${it.id}`, tools: [it], at: it.startedAt });
        } else {
          // Si ya pasó a una herramienta, lo que pensaba antes ya terminó (aunque su mensaje siga abierto).
          for (let i = 0; i < steps.length; i++) {
            const s = steps[i];
            if (s.kind === "thought" && s.streaming) steps[i] = { ...s, streaming: false };
          }
          steps.push({ kind: "tool", id: it.id, item: it });
        }
        break;
      case "assistant":
        if (it.model && /^\w/.test(it.model)) {
          if (by && by !== it.model) {
            flush();
            out.push({ kind: "notice", id: `m:${it.id}`, text: `Desde aquí contesta ${modelName(it.model)}`, tone: "info", at: it.at });
          }
          by = it.model;
        }
        // Lo que razonó antes de decir algo va con eso que dijo (discreto, se abre ahí). Si solo razonó
        // y pasó a herramientas, es un paso tenue del grupo que no cuenta como trabajo.
        if (it.text.trim()) {
          flush();
          out.push({ kind: "say", id: it.id, item: it, at: it.at, ...(it.thinking.trim() ? { thought: it.thinking } : {}) });
        } else if (it.thinking.trim()) steps.push({ kind: "thought", id: `t:${it.id}`, text: it.thinking, streaming: it.streaming, at: it.at });
        if (it.error) {
          flush();
          out.push({ kind: "error", id: `e:${it.id}`, text: it.error, at: it.at });
        }
        break;
    }
  }
  flush();
  foldRetries(out);
  // Lo que escribiste después de una respuesta la contesta: sus opciones dicen «Elegiste …».
  let next: string | undefined;
  let seenSay = false;
  for (let i = out.length - 1; i >= 0; i--) {
    const p = out[i];
    if (p.kind === "user") next = p.text;
    else if (p.kind === "say") {
      if (next !== undefined) out[i] = { ...p, reply: next };
      else if (!seenSay) out[i] = { ...p, last: true };
      next = undefined;
      seenSay = true; // solo la última respuesta queda para contestar
    }
  }
  return out;
}

const pathOf = (t: ToolItem) => String(t.args.path ?? t.args.file_path ?? "").replace(/\\/g, "/").toLowerCase();

/**
 * Un cambio que no se aplicó (el texto que buscaba ya no coincidía) y que el modelo rehízo después no
 * es un paso aparte en rojo: la tarjeta del cambio que sí se aplicó dice «al 2.º intento». Los que
 * nunca se lograron se quedan como fallas. Cambia `out` en su lugar.
 */
function foldRetries(out: Part[]) {
  const pending = new Map<string, { part: number; id: string }[]>();
  const drop = new Set<string>();
  out.forEach((p, i) => {
    if (p.kind === "user") pending.clear();
    else if (p.kind === "steps") {
      for (const s of p.steps) {
        if (s.kind !== "tool" || s.item.status !== "error" || (s.item.name !== "edit" && s.item.name !== "write")) continue;
        const k = pathOf(s.item);
        if (!pending.has(k)) pending.set(k, []);
        pending.get(k)!.push({ part: i, id: s.id });
      }
    } else if (p.kind === "edit") {
      const prev = pending.get(pathOf(p.item));
      if (!prev?.length) return;
      out[i] = { ...p, fails: prev.length };
      for (const x of prev) drop.add(x.id);
      pending.delete(pathOf(p.item));
    }
  });
  if (!drop.size) return;
  for (let i = out.length - 1; i >= 0; i--) {
    const p = out[i];
    if (p.kind !== "steps" || !p.steps.some((s) => drop.has(s.id))) continue;
    const steps = p.steps.filter((s) => !drop.has(s.id));
    if (steps.length) out[i] = { ...p, steps, id: `g:${steps[0].id}`, ...stepsSpan(steps) };
    else out.splice(i, 1);
  }
}

/** Líneas añadidas y quitadas de un `edit` (por bloque: lo distinto entre el texto viejo y el nuevo). */
export type DiffLine = { k: "add" | "del" | "ctx"; text: string };
export function editDiff(args: Record<string, unknown>): { lines: DiffLine[]; add: number; del: number } {
  const edits: { oldText?: unknown; newText?: unknown }[] = Array.isArray(args.edits) ? (args.edits as never[]) : [{ oldText: args.oldText, newText: args.newText }];
  const lines: DiffLine[] = [];
  let add = 0;
  let del = 0;
  edits.forEach((e, i) => {
    const a = String(e.oldText ?? "").split("\n");
    const b = String(e.newText ?? "").split("\n");
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
    let suf = 0;
    while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
    if (i > 0) lines.push({ k: "ctx", text: "…" });
    if (pre) lines.push({ k: "ctx", text: a[pre - 1] });
    for (const l of a.slice(pre, a.length - suf)) lines.push({ k: "del", text: l });
    for (const l of b.slice(pre, b.length - suf)) lines.push({ k: "add", text: l });
    if (suf) lines.push({ k: "ctx", text: a[a.length - suf] });
    del += a.length - suf - pre;
    add += b.length - suf - pre;
  });
  return { lines, add, del };
}
