/**
 * Pilas · revisión tras editar (como el hook typecheck-lint-adaptive de Claude Code).
 *
 * Cuando el agente cambia archivos (`edit`/`write` con éxito, `claude_code` en modo edit al terminar,
 * o un subagente que no es de solo mirar), a los ~2.5 s corre en segundo plano la revisión de tipos o
 * de lint del proyecto (engine/lib/check-core.ts: qué correr; check-run.ts: base, candado, tiempo) y
 * le avisa al modelo SOLO de los errores nuevos respecto a la línea base del proyecto.
 *
 * Cómo le llega el aviso:
 * - Si la tarea sigue corriendo: nota efímera (hook `context`, como memory.ts) pegada al mensaje que
 *   era el último cuando llegó el resultado; se repite en cada llamada de esa corrida en el MISMO lugar
 *   (el prefijo cacheado no cambia) y no se guarda en la sesión. Refleja siempre la última revisión:
 *   si arregla los errores, desaparece.
 * - Si ya terminó (o el resultado llegó cuando ya no habrá otra llamada): la despierta UNA vez con un
 *   mensaje propio (`pi.sendMessage` followUp + triggerTurn, el mismo mecanismo con que pi-subagents
 *   avisa que acabó un subagente en segundo plano). Máximo un despertar por pedido del usuario y solo
 *   con errores que el modelo no haya visto; nunca tras un «Detener».
 * - La ventana recibe un aviso discreto (`ui.notify`, que pinta una nota en la conversación).
 *
 * Costo: 0 tokens si no hay errores nuevos; nada en el prompt de sistema.
 * Apagadores: PILAS_CHECK=0; archivo `.pilas-sin-revision` en la raíz del proyecto; no corre en modo
 * «mirar» ni en rutinas sin supervisión (PILAS_UNATTENDED=1: nadie lee el aviso y despertarla daría una
 * segunda respuesta que no se pidió). Rust (cargo check) solo con PILAS_CHECK_CARGO=1.
 *
 * No cubre: Codex como trabajador (engine/workers/codex-rpc.ts) ni Claude Code como motor principal
 * (claude-rpc.ts): corren en otro engine sin estas extensiones. Tampoco lo que cambie `bash` (sed, etc.).
 * Los subagentes no cargan las `-e` (pi.rs): su revisión la pide esta sesión al terminar el subagente
 * y el aviso le llega a quien lo lanzó.
 */
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { agentPerm } from "../lib/agent-file.ts";
import { checkKey, detectChecks, formatCleared, formatNote, formatNotice, relevantKinds, type Check, type CheckError, type CheckKind } from "../lib/check-core.ts";
import { log, readBase, requestCheck } from "../lib/check-run.ts";
import { guardRuntime } from "../lib/guard-runtime.ts";
import { projectRoot } from "../lib/project.ts";

const EDIT_TOOLS = new Set(["edit", "write"]);
/** Tipos de subagente de pi-subagents que solo leen. */
const READONLY_AGENTS = new Set(["Explore", "Plan"]);
export const CUSTOM_TYPE = "pilas-check";

export function checkEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PILAS_CHECK !== "0" && env.PILAS_UNATTENDED !== "1";
}

type UI = { notify: (msg: string, type?: "info" | "warning" | "error") => void };
type Latest = { check: Check; errors: CheckError[] };

export default function (pi: ExtensionAPI) {
  if (!checkEnabled()) return;
  const debounceMs = Number(process.env.PILAS_CHECK_DEBOUNCE_MS) || 2500;

  let ui: UI | undefined;
  let cwd = process.cwd();
  let running = false;
  let aborted = false;
  let wokeThisPrompt = false;
  let closed = false;
  const argsById = new Map<string, any>();
  /** Lo pendiente de revisar: archivo → tipos que le importan; carpeta → todos. */
  const pendingFiles = new Map<string, CheckKind[]>();
  const pendingDirs = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Último resultado con errores nuevos por revisión (clave = checkKey). */
  const latest = new Map<string, Latest>();
  /** Firmas que el modelo ya vio (nota efímera o despertar). */
  const seen = new Set<string>();
  /** Nota efímera vigente y el mensaje al que va pegada. */
  let note: { text: string; sigs: string[]; anchor?: { role: string; ts: number } } | undefined;
  const baselined = new Set<string>();

  const notify = (msg: string, type: "info" | "warning") => {
    try {
      if (typeof ui?.notify === "function") ui.notify(msg, type);
    } catch {
      /* UI no lista */
    }
  };

  const lookOnly = () => guardRuntime().mode === "mirar" || process.env.PILAS_AGENT_PERM === "mirar";

  const rebuildNote = () => {
    const blocks = [...latest.values()].map(({ check, errors }) => ({
      kind: check.kind,
      display: check.display,
      where: resolve(check.cwd) === resolve(cwd) ? "" : check.cwd,
      errors,
    }));
    const text = formatNote(blocks);
    if (!text) {
      note = undefined;
      return;
    }
    const sigs = blocks.flatMap((b) => b.errors.map((e) => e.sig));
    note = { text, sigs, anchor: note?.text === text ? note.anchor : undefined };
  };

  const maybeWake = () => {
    if (!note || aborted || wokeThisPrompt || closed) return;
    if (!note.sigs.some((s) => !seen.has(s))) return;
    wokeThisPrompt = true;
    for (const s of note.sigs) seen.add(s);
    const text = note.text;
    note = undefined;
    try {
      pi.sendMessage({ customType: CUSTOM_TYPE, content: text, display: true, details: { checks: [...latest.values()].map((l) => ({ command: l.check.display, root: l.check.root, errors: l.errors.length })) } }, { triggerTurn: true, deliverAs: "followUp" });
      log(`despertar: ${text.split("\n")[0]}`);
    } catch (e) {
      log(`despertar falló: ${e instanceof Error ? e.message : e}`);
    }
  };

  const onOutcome = (check: Check, outcome: Awaited<ReturnType<typeof requestCheck>>, quiet: boolean) => {
    const key = checkKey(check);
    if (outcome.kind !== "ok") {
      log(`${outcome.kind} ${check.display} en ${check.cwd} (${outcome.ms} ms): ${outcome.detail}`);
      return;
    }
    log(`ok ${check.display} en ${check.cwd} (${outcome.ms} ms): ${outcome.total} errores, ${outcome.fresh.length} nuevos${outcome.created ? ", base creada" : ""}`);
    if (closed || quiet) return;
    const prev = latest.get(key);
    if (!outcome.fresh.length) {
      if (prev) {
        latest.delete(key);
        notify(formatCleared(check), "info");
        rebuildNote();
      }
      return;
    }
    const changed = !prev || prev.errors.map((e) => e.sig).join("\n") !== outcome.fresh.map((e) => e.sig).join("\n");
    latest.set(key, { check, errors: outcome.fresh });
    if (changed) notify(formatNotice({ kind: check.kind, display: check.display, errors: outcome.fresh }), "warning");
    rebuildNote();
    if (!running) maybeWake();
  };

  const runChecks = (checks: Check[], quiet = false) => {
    const unique = new Map(checks.map((c) => [checkKey(c), c]));
    for (const c of unique.values()) {
      void requestCheck(c)
        .then((o) => onOutcome(c, o, quiet))
        .catch((e) => log(`error interno: ${e instanceof Error ? e.stack : e}`)); // nunca tumbar a Pi
    }
  };

  const flush = () => {
    timer = undefined;
    if (closed || lookOnly()) {
      pendingFiles.clear();
      pendingDirs.clear();
      return;
    }
    const checks: Check[] = [];
    for (const [file, kinds] of pendingFiles) checks.push(...detectChecks(file, { kinds }));
    for (const dir of pendingDirs) checks.push(...detectChecks(dir));
    pendingFiles.clear();
    pendingDirs.clear();
    runChecks(checks);
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, debounceMs);
    timer.unref?.();
  };

  pi.on("session_start", async (_event, ctx) => {
    ui = ctx.ui as unknown as UI;
    cwd = ctx.cwd;
  });

  pi.on("session_shutdown", async () => {
    closed = true;
    if (timer) clearTimeout(timer);
    offSubagents?.();
  });

  pi.on("before_agent_start", async (event, ctx) => {
    cwd = ctx.cwd;
    ui = ctx.ui as unknown as UI;
    if (event.messageType === "user") {
      wokeThisPrompt = false;
      aborted = false;
      latest.clear(); // lo de pedidos anteriores puede estar viejo; la próxima revisión lo dirá
    }
    // Línea base antes de la primera edición (una vez por proyecto: la base queda en disco). Sin esto,
    // la primera revisión llegaría después de editar y los errores de esa edición entrarían a la base.
    const root = projectRoot(cwd);
    if (baselined.has(root) || lookOnly()) return;
    baselined.add(root);
    const fresh = detectChecks(cwd).filter((c) => !readBase(c));
    if (fresh.length) runChecks(fresh, true);
  });

  pi.on("agent_start", async () => {
    running = true;
  });

  pi.on("tool_execution_start", async (event: any) => {
    if (EDIT_TOOLS.has(event.toolName) || event.toolName === "claude_code") argsById.set(event.toolCallId, event.args ?? {});
  });

  pi.on("tool_execution_end", async (event: any, ctx) => {
    const args = argsById.get(event.toolCallId);
    argsById.delete(event.toolCallId);
    if (!args || event.isError) return;
    if (EDIT_TOOLS.has(event.toolName)) {
      const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
      if (!path) return;
      const file = resolve(ctx.cwd, path);
      const kinds = relevantKinds(file);
      if (!kinds.length) return;
      pendingFiles.set(file, [...new Set([...(pendingFiles.get(file) ?? []), ...kinds])]);
    } else if (event.toolName === "claude_code") {
      if (args.mode === "plan") return;
      pendingDirs.add(resolve(ctx.cwd, typeof args.cwd === "string" && args.cwd ? args.cwd : "."));
    }
    schedule();
  });

  // Subagentes: no cargan esta extensión; al terminar uno que pudo editar, se revisa la carpeta.
  const offSubagents = pi.events.on("subagents:completed", (info: any) => {
    if (closed || !info || !(Number(info.toolUses) > 0)) return;
    const type = String(info.type ?? "");
    if (READONLY_AGENTS.has(type)) return;
    try {
      if (type && agentPerm(type, projectRoot(cwd), getAgentDir()) === "mirar") return;
    } catch {
      /* sin definición: puede editar */
    }
    pendingDirs.add(cwd);
    schedule();
  });

  // Nota efímera: pegada siempre al mismo mensaje (el último cuando apareció) para no mover el caché.
  pi.on("context", async (event) => {
    if (!note) return;
    const msgs = event.messages as any[];
    let i = -1;
    if (note.anchor) i = msgs.findIndex((m) => m?.role === note!.anchor!.role && m?.timestamp === note!.anchor!.ts);
    if (i < 0) {
      for (let j = msgs.length - 1; j >= 0 && i < 0; j--) if (msgs[j]?.role === "user" || msgs[j]?.role === "toolResult") i = j;
      if (i < 0) return;
      note.anchor = { role: msgs[i].role, ts: msgs[i].timestamp };
    }
    const m = msgs[i];
    const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
    msgs[i] = { ...m, content: [...content, { type: "text", text: note.text }] };
    for (const s of note.sigs) seen.add(s);
    return { messages: msgs };
  });

  pi.on("agent_settled", async (event: any) => {
    running = false;
    if (event?.aborted) aborted = true;
    // El resultado llegó cuando ya no hubo otra llamada (o el modelo terminó sin verlo): despertar.
    maybeWake();
    note = undefined;
  });
}
