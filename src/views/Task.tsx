/**
 * Tarea (F1.8): su conversación ocupa toda la vista. El encabezado (proyecto / título · Cambios · Artifacts ·
 * Ficha · Cerrar) flota en vidrio sobre ella, y lo demás (plan, archivos, memoria, intento, fecha, notas)
 * en la Ficha, que se abre cuando la pides. «Cambios» muestra lo que modificó (F2.7, `Results.tsx`).
 * Sin ejecución: ▶ Ejecutar (su contexto va en el primer mensaje). Hecha o importada: escribir la continúa.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { closeBeside, justArrived, leaveTask, navigate, onShowNeed, openBeside, type Pane } from "../nav";
import { RoutineRunBanner } from "./Routines";
import {
  getTask,
  localDate,
  permissionsGlobal,
  revertSummary,
  runDialogReply,
  runDiscard,
  runFork,
  runNewAttempt,
  runPrompt,
  runRpc,
  runSetOptions,
  runStop,
  runsOfTask,
  TASK_STATUS_LABEL,
  taskRun,
  visorFile,
  type VisorFile,
  GENERAL,
  planOf,
  RETRY_MESSAGE,
  type PromptMode,
  type InboxItem,
  type Run,
  type Task,
} from "../work/api";
import type { Dialog, Item } from "../pi/store";
import { setCurrentRun } from "../pi/bridge";
import { ACTIVE_STATES, adoptStarted, dispatchTo, reread, useRunView } from "../pi/runViews";
import { cacheTask, deleteTasksNoted, moveTaskNoted, moveToProject, noteRun, putAway, updateTaskNoted, useWork, getWork, type RunEntry } from "../work/store";
import { progressOf, type Conv } from "../work/menu";
import { silenceText, useRunSilence } from "../work/presence";
import { useModels } from "../work/catalog";
import { ModelSelect, ThinkingSelect, thinkingFor, thinkingLabel, visibleModels } from "../work/models";
import { isCodex, workerLabel } from "../work/workers";
import { AttachChips, ComposeTools, useAttachments } from "../components/Attachments";
import { seesImages } from "../work/attachments";
import { ChatWindow, DialogCard, TaskFacts } from "../components/chat";
import { PermissionsControl, type PermMode } from "../components/permissions";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { EditableText, toast, toastError } from "../components/ui";
import { useAsks } from "../work/needs";
import { DictadoBoton } from "../ui/Dictado";
import { AttemptDialog, DiscardDialog, onFile, Results, appliedCount, useRunChanges } from "./Results";
import { cantRead, Empty, Button, Icon, IconButton, notify, replay, type MenuOption, Select, Tag, useRetry, refuse, useTall } from "../ui";
import { MAC, modKey } from "../ui/keys";
import { PopMenu } from "../ui/Button";
import { busyLayer, byMouse, give, isField, offerFocus } from "../ui/focus";
import { bring, launchFrom, leaves, ms } from "../ui/motion";
import { LoadMeter } from "../ui/work/LoadMeter";
import { fullAt, HANDOFF_ASK, handoffMessage, handoffOf, windowFrom } from "../work/load";
import { getPanels, isPanelOpen, setArt, setPanel, togglePanel, usePanels } from "../ui/panels";
import { Preview } from "./Preview";
import { parsePermission, PERM_DENY, PERM_ONCE, PERM_SESSION } from "../ui/work/permission";
import { Inline, MoreMenu, PlanPeek, StatusLine, type StatusTone } from "../ui/work/Work";
import { NO_PICK, PickFromBox, type BoxPick } from "../ui/work/Decision";
import { Permit } from "../ui/work/Permit";
import { Waits } from "../ui/work/Waits";
import { Ficha, Steps } from "./Ficha";
import "./Task.css";
import { TaskProposals } from "./Proposal";
import { lastSeen, leftIt, markUnseen, opened } from "../work/seen";
import { RunningTray } from "../ui/work/Running";
import { Viewer } from "../components/Viewer";
import { creationKind, creationsOf, relTo, type Creation, type CreationKind } from "../ui/work/creations";
import { VisorContext, type Visor } from "../ui/work/Visor";
import { takeOut } from "../work/at";
import { appendTo, onAsk as onVistaAsk, takeAsks } from "../work/vistaAsk";
import { useAtFiles } from "../ui/work/AtFiles";
import { trailingQuestion } from "../ui/blocks/spec";
import { fromMenu, useActions, type Action } from "../work/actions";
import { drafts, giveBack, toResend, useDraft } from "../work/drafts";
import { offPhone, saidOf } from "../work/said";
import { useSent } from "../work/sent";
import { leaf } from "../ui/work/describe";
import { atTime, whenAt, num } from "../ui/work/time";

/** Al abrir una tarea a media marcha: el primer paso después de tu último mensaje (si ya hubo uno). */
function turnStartOf(items: Item[]): { user: string; at: number } | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const u = items[i];
    if (u.kind !== "user") continue;
    // La hora de tu mensaje; en registros sin hora, la de la primera herramienta que siguió.
    const t = items.slice(i + 1).find((x) => x.kind === "tool");
    const at = u.at || (t && t.kind === "tool" ? t.startedAt : 0);
    return at ? { user: u.id, at } : null;
  }
  return null;
}

/** Un permiso o pregunta pendiente de Inicio (inbox.rs guarda la petición de Pi en `payload`). */
function dialogOfInbox(i: InboxItem): Dialog | null {
  let p: { dialogId?: string; method?: string; request?: Record<string, any> } = {};
  try {
    p = JSON.parse(i.payload ?? "{}");
  } catch {
    return null;
  }
  if (!p.dialogId) return null;
  const r = p.request ?? {};
  const method = (p.method ?? r.method ?? "select") as Dialog["method"];
  return { id: p.dialogId, method, title: r.title ?? i.title, message: r.message, options: r.options ?? [], placeholder: r.placeholder, prefill: r.prefill, timeout: r.timeout, at: i.createdAt };
}

/** Las conversaciones que dejaste con «Artifacts» al lado: al volver, así siguen (mientras Pilas siga abierta). */
const withArt = new Set<string>();
const NO_RUNS: Run[] = [];
const NO_ITEMS: Item[] = [];
/** Lo que se usa mientras conversas va al lado; una imagen o un documento, en el visor. */
const besides = (kind: CreationKind | null) => kind === "page" || kind === "app";

/** Tiempo fuera a partir del cual se marca «Desde que te fuiste» (como presence.rs). */
const AWAY_MS = 5 * 60_000;

/**
 * Desde cuándo no veías esta tarea (docs/UX-CONVERSACION.md §12): la última vez que la dejaste
 * (guardado al salir de ella) o, con la tarea abierta, desde que te fuiste de Pilas (presence.rs).
 * Menos de 5 minutos no cuenta.
 */
function useAwaySince(taskId: string): number | null {
  const returned = useWork((s) => s.returned);
  const [since, setSince] = useState<number | null>(null);
  useEffect(() => {
    const v = lastSeen(taskId);
    setSince(v && Date.now() - v >= AWAY_MS ? v : null);
    opened(taskId);
    const save = () => leftIt(taskId);
    window.addEventListener("beforeunload", save);
    return () => {
      // Un instante después: en desarrollo React desmonta y vuelve a montar al abrir, y guardar ya
      // borraría la hora que el montaje de nuevo tiene que leer.
      setTimeout(save, 0);
      window.removeEventListener("beforeunload", save);
    };
  }, [taskId]);
  const seenSeq = useRef(returned?.seq);
  useEffect(() => {
    if (!returned || returned.seq === seenSeq.current) return;
    seenSeq.current = returned.seq;
    if (Date.now() - returned.since >= AWAY_MS) setSince(returned.since);
  }, [returned]);
  return since;
}

/** Poner otra conversación al lado: primero las que te esperan, luego las que corren. Con dos, el botón la quita. */
function BesidePick({ id, others, pair }: { id: string; others: Conv[]; pair: boolean }) {
  const [open, setOpen] = useState(false);
  const projects = useWork((s) => s.projects);
  const here = others.find((c) => c.task.id === id)?.task.projectId;
  const rank = (c: Conv) => (c.st === "turn" || c.st === "fail" ? 0 : c.st === "idle" ? 2 : 1);
  const options: MenuOption[] = others
    .filter((c) => c.task.id !== id)
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 7)
    .map((c) => ({
      key: c.task.id,
      group: "Abrir al lado",
      label: c.task.title,
      // De qué proyecto es solo si es otro: en el suyo se repetiría en cada renglón.
      hint: [c.task.projectId !== here && (projects.find((p) => p.id === c.task.projectId)?.name ?? "General"), c.what].filter(Boolean).join(" · ") || undefined,
      onSelect: () => openBeside(c.task.id, c.st === "turn" ? "need" : undefined),
    }));
  return (
    <span className="beside-pick">
      <button
        type="button"
        className="cab-btn is-icon"
        aria-label={pair ? "Quitar la conversación de al lado" : "Abrir otra conversación al lado"}
        aria-pressed={pair}
        aria-haspopup={pair ? undefined : "menu"}
        aria-expanded={pair ? undefined : open}
        title={pair ? "Quitar la de al lado" : `Abrir otra al lado (también con ${MAC ? "⌘" : "Ctrl"} y clic en el menú)`}
        onClick={() => (pair ? closeBeside() : setOpen((v) => !v))}
      >
        <Icon name="columns" small />
      </button>
      {open && !pair && (
        <PopMenu
          below
          options={options}
          empty="No hay otra conversación abierta."
          onClose={() => setOpen(false)}
        />
      )}
    </span>
  );
}

/** «Otro camino» a medias, por conversación: el mensaje que se rehace y lo que había en la caja. */
type Fork = { nth: number; said: string; tail: string; before: string };
const forks = new Map<string, Fork>();

export function TaskView({ id, focus, pane, on, others }: {
  id: string;
  focus?: "proposals" | "need" | "delivery";
  pane: Pane;
  /** Es la que usas: suyos son los atajos, la Ficha y lo que mandan los paneles. */
  on: boolean;
  /** Las conversaciones abiertas, para poner otra al lado. */
  others: Conv[];
}) {
  const onRef = useRef(on);
  onRef.current = on;
  // Puede haber dos conversaciones al lado: cada una busca solo dentro de la suya.
  const root = useRef<HTMLDivElement>(null);
  // La conversación se desvanece justo antes de la caja de escribir, mida lo que mida (work.css › --dock-h).
  // Con estado y no con `useRef`: la caja aparece después de cargar la conversación.
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!dock) return;
    const fit = () => root.current?.style.setProperty("--dock-h", `${dock.offsetHeight + 10}px`);
    const ro = new ResizeObserver(fit);
    ro.observe(dock);
    fit();
    return () => ro.disconnect();
  }, [dock]);
  // El cursor está en la caja desde que abre: se escribe sin buscarla. Al pasar a Cambios sale de ella (V es suya ahí).
  useEffect(() => {
    if (dock && onRef.current) offerFocus(composerRef.current);
  }, [dock, id]);
  const cached = useWork((s) => s.tasks[id]);
  const awaySince = useAwaySince(id);
  // Al punto justo: desde Inicio («Revisar propuestas») a sus propuestas; desde Actividad o un aviso, a la
  // decisión que te espera («need») o a la última entrega («delivery»). Resaltado un momento.
  useEffect(() => {
    if (!focus) return;
    setTab("chat");
    const sel = focus === "proposals" ? ".conv-scroll .proposal" : focus === "need" ? "[data-need]" : ".deliver";
    let tries = 0;
    const t = window.setInterval(() => {
      const all = root.current?.querySelectorAll<HTMLElement>(sel) ?? [];
      const el = focus === "delivery" ? all[all.length - 1] : all[0];
      if (!el && ++tries < 25) return;
      clearInterval(t);
      if (!el) return;
      bring(el, focus === "proposals" ? "start" : "center");
      replay(el, "is-flash");
    }, 120);
    return () => clearInterval(t);
  }, [focus, id]);
  const projects = useWork((s) => s.projects);
  // Solo las suyas: con todas, cada paso de otra tarea volvía a pintar esta conversación.
  const own = useRef<Record<string, RunEntry>>({});
  const openRuns = useWork((s) => {
    const now = Object.values(s.runs).filter((e) => e.task.id === id), was = own.current;
    if (now.length === Object.keys(was).length && now.every((e) => was[e.run.id] === e)) return was;
    return (own.current = Object.fromEntries(now.map((e) => [e.run.id, e])));
  });
  const [task, setTask] = useState<Task | null>(cached ?? null);
  const [missing, setMissing] = useState(false);
  /** Mientras llegan todos sus intentos, el que la app ya conoce: la conversación se arma desde el primer cuadro. */
  const known = () => {
    const open = Object.values(getWork().runs).filter((e) => e.task.id === id);
    return open.length ? open.map((e) => e.run).sort((a, b) => a.attempt - b.attempt) : null;
  };
  const [found, setRuns] = useState<Run[] | null>(known);
  const runs = found ?? NO_RUNS;
  /** Ya se sabe si tiene intentos: antes de eso no se dice que está por empezar. */
  const read = found !== null;
  const [picked, setPicked] = useState<string | null>(null);
  const [draft, setDraft] = useDraft(id);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [draftModel, setDraftModel] = useState("");
  /** Razonamiento elegido antes de empezar (docs/UX-RAZONAMIENTO.md); null = sin elegir. */
  const [draftThinking, setDraftThinking] = useState<string | null>(null);
  const [draftPerm, setDraftPerm] = useState<PermMode | null>(null);
  const [globalPerm, setGlobalPerm] = useState<PermMode | null>(null);
  const [busy, setBusy] = useState(false);
  /** Conversación o Resultados (F2.7). */
  const [tab, setTab] = useState<"chat" | "results">("chat");
  const [attemptOpen, setAttemptOpen] = useState(false);
  /** Lo que había en la caja al abrir «Otro intento». */
  const asked0 = useRef("");
  const replying = useRef(new Set<string>());
  /** Descartar con cambios en la carpeta: cuántos archivos (abre el diálogo). */
  const [discardApplied, setDiscardApplied] = useState<number | null>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  const fail = useRetry();
  const reloadRuns = useCallback(async () => {
    try {
      setRuns(await runsOfTask(id));
    } catch (e) {
      fail.setError(cantRead("esta conversación", e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    setTask(cached ?? null);
    setMissing(false);
    setRuns(known());
    setPicked(null);
    setTab("chat");
    setAttemptOpen(false);
    setDiscardApplied(null);
    setDraftModel("");
    setDraftPerm(null);
    void getTask(id)
      .then((t) => {
        if (!t) return setMissing(true);
        setTask(t);
        cacheTask(t);
      })
      .catch((e) => fail.setError(cantRead("esta conversación", e)));
    void reloadRuns();
    void permissionsGlobal()
      .then(setGlobalPerm)
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, fail.n]);
  const had = useRef(false);
  /** La estás eliminando desde aquí: ya te vas a otra pantalla. */
  const leaving = useRef(false);
  useEffect(() => {
    if (cached) setTask(cached);
    // Se eliminó por otro lado (un agente, Telegram, su proyecto): si vuelve con «Deshacer», aquí sigue.
    if (cached || (had.current && !leaving.current)) setMissing(!cached);
    had.current = !!cached;
  }, [cached]);

  // Cambios de las ejecuciones abiertas (estado, actividad, costo) sin volver a consultar.
  useEffect(() => {
    if (!read) return;
    let changed = false;
    let vanished = false;
    const next = runs.map((r) => {
      const e = openRuns[r.id];
      if (e && e.run !== r) {
        changed = true;
        return e.run;
      }
      if (!e && r.state !== "closed") vanished = true; // se cerró (aceptada, descartada, movida)
      return r;
    });
    for (const e of Object.values(openRuns)) {
      if (e.task.id === id && !next.some((r) => r.id === e.run.id)) {
        next.push(e.run);
        changed = true;
      }
    }
    if (vanished) void reloadRuns();
    else if (changed) setRuns(next.sort((a, b) => a.attempt - b.attempt));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRuns]);

  const last = runs.length ? runs[runs.length - 1] : null;
  const shown = (picked && runs.find((r) => r.id === picked)) || last;
  // En silencio: su proceso no manda nada hace un rato (presence.ts). Se dice en la línea de estado y a los
  // 4 min se actúa. (Hook antes de cualquier `return` temprano.)
  const silence = useRunSilence(last);
  // Cerrar sin ceremonia: una conversación entregada (o detenida/fallida) se da por hecha con ⌘⇧Enter.
  const canAcceptKey = !!last && (last.state === "review" || last.state === "stopped" || last.state === "failed") && task?.status !== "done" && task?.status !== "archived";
  useEffect(() => {
    if (!canAcceptKey || !on) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === "Enter" && !busyLayer()) {
        e.preventDefault();
        void accept();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canAcceptKey, id, on]);
  const isLast = !shown || shown.id === last?.id; // sin intentos también se escribe (▶ Ejecutar)
  const view = useRunView(shown ?? null);
  const project = projects.find((p) => p.id === task?.projectId);
  const { files, error: filesError, retry: retryFiles } = useRunChanges(shown?.id ?? null);
  // Mencionar archivos con @: los de su carpeta, primero los que ya cambió.
  const cwd = shown?.cwd ?? project?.folder;
  const touched = useMemo(() => (files && cwd ? files.map((f) => relTo(f.path, cwd)).filter((p): p is string => !!p) : undefined), [files, cwd]);
  const atFiles = useAtFiles({ box: composerRef, value: draft, onChange: setDraft, cwd, recent: touched });
  useTall(composerRef, draft);
  const inbox = useWork((s) => s.inbox);
  // Lo que pidió antes de abrir la tarea (sin adjuntar no llegan sus eventos) está en Inicio con el mismo
  // id de diálogo: también va al final de la conversación, donde se contesta igual.
  const dialogs = useMemo(() => {
    const own = view?.dialogs ?? [];
    if (!last) return own;
    const extra = inbox
      .filter((i) => i.runId === last.id && !i.resolvedAt && (i.kind === "permission" || i.kind === "question"))
      .map(dialogOfInbox)
      .filter((d): d is Dialog => !!d && !own.some((o) => o.id === d.id));
    return extra.length ? [...own, ...extra] : own;
  }, [view?.dialogs, inbox, last]);
  // La respuesta terminó con una pregunta con opciones (bloque «opciones», F5.3b) y aún no la contestas.
  const question = useMemo(() => {
    const items = view?.items ?? [];
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === "user") return null;
      if (it.kind === "assistant" && it.text.trim()) return it.streaming ? null : trailingQuestion(it.text);
    }
    return null;
  }, [view?.items]);
  // Terminó preguntando sin dar opciones: para Inicio y el menú es una pregunta (pool.rs), así que aquí también.
  const asks = useAsks()(last);

  // Resultados empieza arriba (el encabezado del intento) al cambiar de pestaña o de intento.
  useEffect(() => {
    resultsRef.current?.scrollTo(0, 0);
  }, [tab, shown?.id]);
  useEffect(() => {
    if (!onRef.current) return;
    if (tab === "chat") offerFocus(composerRef.current);
    else if (document.activeElement === composerRef.current || document.activeElement === document.body) resultsRef.current?.focus({ preventScroll: true });
  }, [tab]);
  // Empezar a escribir fuera de la caja también es escribir en ella.
  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement, third = e.getModifierState("AltGraph"); // en Windows, «@» llega con Ctrl y Alt
      if (e.defaultPrevented || e.metaKey || ((e.ctrlKey || (e.altKey && !MAC)) && !third) || (e.key.length !== 1 && e.key !== "Dead")) return;
      // El espacio presiona el botón enfocado o baja la página, salvo que un clic te haya sacado de media frase.
      if (e.key === " " && (!composerRef.current?.value || (t !== document.body && !byMouse(t)))) return;
      if (isField(t) || (t !== document.body && !t.closest(".main, .now-panel")) || (tab === "results" && e.key.toLowerCase() === "v" && onFile()) || busyLayer()) return;
      const box = composerRef.current;
      if (box && !box.disabled) give(box);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [on, tab]);

  // Los paneles (memoria, skills, …) y `rpc()` hablan con la ejecución abierta.
  useEffect(() => {
    if (!on) return;
    setCurrentRun(isLast && last ? last.id : null);
    return () => setCurrentRun(null);
  }, [isLast, last?.id, on]);

  // Dos portales (App.tsx): el encabezado, en `.cab-bar`, y la Ficha, en la orilla.
  const [ctxEl, setCtxSlot] = useState<HTMLElement | null>(null);
  const ctxSlot = on ? ctxEl : null;
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setCtxSlot(document.getElementById("ctx-slot"));
    setBarSlot(document.getElementById(`tb-slot-${pane}`));
  }, [pane]);
  // Buscar en la conversación (Ctrl+F; en Mac, solo ⌘F: Ctrl+F mueve el cursor en los campos).
  const [finding, setFinding] = useState(0);
  const openFind = useCallback(() => {
    setTab("chat");
    setFinding((n) => n + 1);
  }, []);
  const closeFind = useCallback(() => {
    setFinding(0);
    requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
  }, []);
  useEffect(() => {
    if (!on) return setFinding(0);
    const onKey = (e: KeyboardEvent) => {
      if (!(MAC ? e.metaKey : e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f") return;
      e.preventDefault();
      if (!document.querySelector(".palette-overlay, [aria-modal='true']")) openFind();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openFind, on]);
  const panels = usePanels();
  const actions = useActions(on);
  // La orilla es de la que usas; en la otra, sus botones no salen encendidos.
  const artOpen = on && panels.art && !panels.overlay;
  const fichaOpen = on && isPanelOpen("now", panels) && !panels.art;
  // Tocar «Ficha» o «Artifacts» en la que no usabas ya enseña la suya si la orilla estaba abierta: ese clic no
  // debe además cerrarla.
  const justCame = (e: { detail: number }) => justArrived(e) && isPanelOpen("now");
  // Al cerrar «Artifacts» su contenido se queda mientras la orilla se guarda (si no hay Ficha debajo).
  const [artStays, setArtStays] = useState(false);
  useEffect(() => {
    if (artOpen) return setArtStays(true);
    const t = setTimeout(() => setArtStays(false), isPanelOpen("now") ? 0 : ms("travel"));
    return () => clearTimeout(t);
  }, [artOpen]);
  /** Lo que te necesita (permiso, pregunta) está a la vista en la conversación. */
  const [needVisible, setNeedVisible] = useState(true);
  const showNeed = () => {
    setTab("chat");
    requestAnimationFrame(() => {
      const el = root.current?.querySelector("[data-need]");
      if (el) bring(el);
      replay(el, "is-flash");
      offerFocus(composerRef.current);
    });
  };
  // ⌘J y la única que te espera es esta: se te enseña qué pide.
  useEffect(() => (on ? onShowNeed(showNeed) : undefined), [on]);
  // Otro camino desde un mensaje tuyo: su texto vuelve a la caja y al mandarlo sigue ahí un intento nuevo, con
  // una copia de la conversación hasta ese punto. `tail`: las rutas de lo que adjuntaste entonces, que van igual.
  const [fork, putFork] = useState<Fork | null>(() => forks.get(id) ?? null);
  const setFork = useCallback((to: Fork | null | ((f: Fork | null) => Fork | null)) => putFork((was) => {
    const next = typeof to === "function" ? to(was) : to;
    if (next) forks.set(id, next);
    else forks.delete(id);
    return next;
  }), [id]);
  // Otro intento a la vista: el camino era de aquel.
  const forkOf = useRef(shown?.id);
  useEffect(() => {
    if (forkOf.current && shown?.id && forkOf.current !== shown.id) setFork(null);
    forkOf.current = shown?.id ?? forkOf.current;
  }, [shown?.id, setFork]);
  // Al seguir una conversación cerrada nace otro intento: mientras lee lo de antes, se queda a la vista lo que ya estaba.
  const [carry, setCarry] = useState<{ run: string; items: Item[] } | null>(null);
  const mine = useSent(id, (carry && carry.run === shown?.id && !view?.read ? carry.items : view?.items) ?? NO_ITEMS);
  const itemsRef = useRef<Item[]>([]);
  itemsRef.current = mine.items;
  const facts = useMemo(() => ({ notes: task?.notes, name: project?.name, goal: project?.goal }), [task?.notes, project?.name, project?.goal]);
  const factsRef = useRef(facts);
  factsRef.current = facts;
  const startFork = useCallback(
    (itemId: string) => {
      const yours = itemsRef.current.filter((x): x is Extract<Item, { kind: "user" }> => x.kind === "user" && !!x.text.trim() && !x.text.startsWith("/pilas-"));
      const nth = yours.findIndex((x) => x.id === itemId);
      if (nth < 0) return;
      const said = yours[nth].text, plain = offPhone(said);
      const { text } = saidOf(plain, factsRef.current);
      setFork((f) => ({ nth, said, tail: plain.slice(plain.indexOf(text) + text.length), before: f ? f.before : (drafts.get(id) ?? "") }));
      setDraft(text);
      requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );
  const dropFork = () => {
    if (!fork) return;
    setDraft(fork.before);
    setFork(null);
    composerRef.current?.focus({ preventScroll: true });
  };
  // Estable: la conversación no vuelve a pintar todas sus partes en cada fragmento del streaming.
  const openResults = useCallback(() => setTab("results"), []);
  // Elegir una opción de un bloque «opciones» la manda como tu respuesta (estable para la conversación).
  const sendRef = useRef<(mode: PromptMode, text?: string) => void>(() => undefined);
  const choose = useCallback((label: string) => {
    composerRef.current?.focus({ preventScroll: true });
    sendRef.current("prompt", label);
  }, []);

  // Vista previa (docs/UX-VISTA-PREVIA.md): lo que crea la ejecución que se ve, funcionando a la derecha.
  const creations = useMemo(() => (shown ? creationsOf(view?.items ?? [], shown.cwd) : []), [view?.items, shown?.id, shown?.cwd]);
  // El visor (modal): qué creación se ve (`pvSel`) y si está abierto. Ya no es una pestaña de la orilla.
  const [pvSel, setPvSel] = useState<string | null>(null);
  const [viewerOpen, setViewerOpen] = useState(false);
  /** El visor se abrió con «En grande»: al cerrarlo vuelve al lado. */
  const fromSide = useRef(false);
  const mountedAt = useRef(Date.now());
  useEffect(() => {
    setPvSel(null);
    setViewerOpen(false);
    fromSide.current = false;
    mountedAt.current = Date.now();
    return () => void (onRef.current && setArt(false));
  }, [id]);
  /** Abrir algo que se puede ver, donde le toca (en ventanas angostas, siempre en el visor). */
  const openArt = useCallback(
    (rel: string | null, side: boolean) => {
      setPvSel(rel);
      if (side && !getPanels().overlay) {
        withArt.add(id);
        setArt(true);
      } else setViewerOpen(true);
    },
    [id],
  );
  const closeArt = useCallback(() => {
    withArt.delete(id);
    setArt(false);
  }, [id]);
  // Visor (docs/UX-VISTA-PREVIA.md §12): lo que abres desde la conversación (una miniatura, un enlace, un
  // adjunto) se suma a las creaciones en el mismo panel, aunque esté fuera de la carpeta de la tarea.
  const [opened, setOpened] = useState<Creation[]>([]);
  useEffect(() => setOpened([]), [id, shown?.id]);
  // Estable mientras se escribe (las creaciones cambian en cada fragmento; el visor de la conversación no).
  const creationsRef = useRef(creations);
  creationsRef.current = creations;
  const showFile = useCallback(
    (f: VisorFile) => {
      if (!creationsRef.current.some((c) => c.rel === f.rel)) {
        const c: Creation = { rel: f.rel, path: f.path, kind: f.kind, at: Date.now(), toolId: `visor:${f.rel}` };
        setOpened((xs) => [c, ...xs.filter((x) => x.rel !== f.rel)]);
      }
      openArt(f.rel, besides(f.kind));
    },
    [openArt],
  );
  const openMention = useCallback(
    (mention: string) => {
      if (!shown) return;
      void visorFile(shown.id, mention)
        .then(showFile)
        .catch((e) => notify(`No se puede abrir en el visor: ${String(e)}`, { tone: "error" }));
    },
    [shown?.id, showFile],
  );
  const visor = useMemo<Visor | null>(() => (shown ? { runId: shown.id, open: showFile, openMention } : null), [shown?.id, showFile, openMention]);
  const openPreview = useCallback(
    (path: string) => {
      const rel = shown ? relTo(path, shown.cwd) : null;
      // Escrito fuera de la carpeta de la tarea: por el visor.
      if (shown && rel === null) return openMention(path);
      openArt(rel, besides(creationKind(path)));
    },
    [shown?.id, shown?.cwd, openMention, openArt],
  );
  const viewable = useMemo(() => [...creations, ...opened.filter((o) => !creations.some((c) => c.rel === o.rel))], [creations, opened]);
  // Al volver a una conversación que dejaste con «Artifacts» al lado, sigue así.
  const anyArt = viewable.length > 0;
  useEffect(() => {
    if (on) setArt(anyArt && withArt.has(id));
  }, [id, anyArt, on]);
  // Lo nuevo que se escribe se sigue solo; la primera vez que la tarea crea algo que se puede ver
  // (mientras la miras) lo dice un aviso con «Ver».
  const newest = creations[0];
  useEffect(() => {
    if (!newest || newest.at < mountedAt.current) return;
    if (newest.live !== undefined) setPvSel(null);
    const key = `pilas.vista.abierta.${id}`;
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, "1");
    // Nada se abre solo encima de lo que haces (la miniatura de la conversación también lo abre).
    const rel = newest.rel;
    toast(newest.kind === "app" ? `La app corre en ${rel}` : `Creó ${rel.slice(rel.lastIndexOf("/") + 1)}`, "info", {
      label: "Ver",
      run: () => openArt(newest.live !== undefined ? null : rel, besides(newest.kind)),
    });
  }, [newest?.toolId]);
  const askFix = useCallback(
    (text: string) => {
      setDraft(appendTo(drafts.get(id) ?? "", text));
      setTab("chat");
      requestAnimationFrame(() => composerRef.current?.focus());
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );
  // Comentar una línea de un cambio (Results.tsx): se suma a tu mensaje sin sacarte de los cambios.
  const comments = useMemo(
    () => ({
      add: (text: string) => setDraft(appendTo(drafts.get(id) ?? "", text)),
      remove: (text: string) => setDraft(takeOut(drafts.get(id) ?? "", text)),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );
  // «Señalar» (y lo que llega de una ventana aparte): se SUMA a lo que estés escribiendo.
  const appendAsk = useCallback(
    (text: string, focus = true) => {
      setDraft(appendTo(drafts.get(id) ?? "", text));
      setTab("chat");
      // Desde el visor no: sigue abierto encima (se puede seguir señalando).
      if (focus) requestAnimationFrame(() => composerRef.current?.focus());
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );
  const appendQuiet = useCallback((text: string) => appendAsk(text, false), [appendAsk]);
  useEffect(() => {
    const pull = () => takeAsks(id).forEach((t) => appendAsk(t));
    pull();
    return onVistaAsk(id, pull);
  }, [id, appendAsk]);
  const closeViewer = useCallback(() => {
    setViewerOpen(false);
    if (fromSide.current && !getPanels().overlay) setArt(true);
    fromSide.current = false;
  }, []);
  /** Cuándo empezó el turno en curso (el reloj de «Trabajando» cuenta el turno, no el intento). */
  const turnRef = useRef<{ run: string; user: string | null; at: number } | null>(null);

  // Adjuntos de la caja (pegar, soltar o el clip): src/components/Attachments.tsx. Antes de los `return`.
  const att = useAttachments(id);
  // Un número solo en la caja elige ese renglón de lo que te pregunta: se marca arriba y Enter lo manda.
  const digit = !fork && !att.items.length && /^[1-9]$/.test(draft.trim()) ? Number(draft.trim()) : null;
  const chosen = useRef<(() => void) | null>(null);
  const boxPick = useMemo<BoxPick>(() => ({ n: digit, go: chosen }), [digit]);
  const catalog = useModels();

  if (missing)
    return (
      <div className="task lienzo">
        <Empty icon="ask" title="Esta conversación ya no está" action={<Button onClick={() => leaveTask(pane)}>{document.querySelector(".panes.is-pair") ? "Quitarla de la vista" : "Ir a Inicio"}</Button>}>
          Se eliminó, sola o junto con su proyecto.
        </Empty>
      </div>
    );
  if (!task) return <div className="task lienzo"><Empty loading error={fail.error} onRetry={fail.retry} /></div>;

  const active = !!last && ACTIVE_STATES.has(last.state);
  const starting = last?.state === "queued" || last?.state === "starting";
  /** En cola: por qué espera (admission.rs), p. ej. «en cola: otra tarea trabaja en este repositorio». */
  const queuedWhy = last?.state === "queued" ? (last.activity ?? "en cola") : null;
  const working = active && !starting;
  const canContinue = !!last && last.state === "closed" && runs.some((r) => r.sessionFile);
  const permMode: PermMode =
    (last && !["closed"].includes(last.state) ? ((view?.permissions?.mode as PermMode | undefined) ?? (last.permissionMode as PermMode | null)) : null) ??
    draftPerm ??
    (project?.permissionMode as PermMode | null) ??
    globalPerm ??
    "seguro";
  const openRunForOptions = last && last.state !== "closed" ? last : null;
  // Al continuar sin elegir otro, sigue el modelo de la conversación (task_run hace lo mismo).
  const modelValue = openRunForOptions ? (openRunForOptions.model ?? "") : draftModel || (canContinue ? (last?.model ?? "") : "");
  const blind = !seesImages(modelValue || project?.defaultModel, catalog);
  // Razonamiento: el del intento abierto; si no, lo elegido aquí; al continuar sin otro modelo, el de la
  // conversación; si no, el del proyecto cuando el modelo es el suyo (db.rs › run_create hace lo mismo).
  const effectiveModel = modelValue || project?.defaultModel || catalog?.defaultModel || "";
  const projectThinking = !modelValue || modelValue === project?.defaultModel ? (project?.defaultThinking ?? "") : "";
  const thinkingValue = openRunForOptions
    ? (openRunForOptions.thinking ?? "")
    : (draftThinking ?? (canContinue && !draftModel ? (last?.thinking ?? "") : projectThinking));

  async function act(fn: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }

  const options = () => ({
    model: openRunForOptions ? undefined : draftModel || undefined,
    permissionMode: openRunForOptions ? undefined : (draftPerm ?? undefined),
    thinking: openRunForOptions ? undefined : (draftThinking ?? undefined),
  });

  async function started(r: { run: Run; task: Task }, previousSession?: string | null) {
    if (previousSession) setCarry({ run: r.run.id, items: view?.items ?? NO_ITEMS });
    adoptStarted(r.run, previousSession);
    noteRun(r.run, r.task);
    setPicked(null);
    await reloadRuns();
  }

  /** Tu mensaje sale de la caja y aparece en la conversación en cuanto lo mandas; si algo falla, vuelve a la caja. */
  async function sending(text: string, fromBox: boolean, run: () => Promise<void>) {
    if (fromBox) setDraft("");
    if (!working && !fork) mine.say(text);
    try {
      await run();
    } catch (e) {
      mine.unsay();
      const now = drafts.get(id) ?? "";
      if (fromBox) setDraft(now.trim() ? `${text}\n\n${now}` : text);
      throw e;
    }
  }

  const execute = () =>
    act(async () => {
      const { files, sent } = await att.take();
      const text = draft.trim();
      await sending(text, true, async () => started(await taskRun({ taskId: id, message: text || undefined, ...options(), ...(files.length ? { attachments: files } : {}) })));
      sent();
    });

  /** `text`: lo que se manda en lugar de la caja (una opción elegida de un bloque «opciones»); sin
   *  `text`, la caja con sus adjuntos. */
  function send(mode: PromptMode, given?: string) {
    const text = (given ?? draft).trim();
    const withFiles = given === undefined && att.items.length > 0;
    if (!text && !withFiles) return;
    return act(async () => {
      const { files, sent } = withFiles ? await att.take() : { files: [], sent: undefined };
      const extra = files.length ? { attachments: files } : {};
      await sending(text, given === undefined, async () => {
        if (last && fork && given === undefined) {
          const r = await runFork(last.id, fork.nth, fork.said, text + fork.tail, files.length ? files : undefined);
          await started(r, r.run.sessionFile);
          setFork(null);
          notify("Sigue por otro camino. El anterior está en la Ficha.");
        } else if (!last) {
          await started(await taskRun({ taskId: id, message: text || undefined, ...options(), ...extra }));
        } else if (last.state === "closed") {
          const prevSession = [...runs].reverse().find((r) => r.sessionFile)?.sessionFile;
          await started(await taskRun({ taskId: id, message: text, continueLast: true, model: draftModel || undefined, permissionMode: draftPerm ?? undefined, thinking: draftThinking ?? undefined, ...extra }), prevSession);
        } else await runPrompt(last.id, text, working && mode === "prompt" ? "steer" : mode, files.length ? files : undefined);
      });
      sent?.();
    });
  }

  sendRef.current = (mode, text) => void send(mode, text);

  /** Detener: corta el turno. Si hay mensajes encolados, sigue de inmediato con ellos (así se corrige el
   *  rumbo: escribes, se encola y detienes). */
  const stop = () => act(async () => last && runStop(last.id, true));
  /** Saca un mensaje de los que faltan que lea y hace algo con él. El motor los devuelve todos juntos: los demás vuelven a su
   *  lugar, y lo que no logre salir regresa a la caja. */
  const unqueue = (i: number, then: (text: string) => unknown) =>
    act(async () => {
      if (!last) return;
      const it = queued[i], twins = queued.slice(0, i).filter((t) => t === it).length;
      const q = await runRpc<{ steering?: string[]; followUp?: string[] }>(last.id, { type: "clear_queue" });
      const left: Array<{ t: string; mode: PromptMode }> = [...(q?.data?.steering ?? []).map((t) => ({ t, mode: "steer" as const })), ...(q?.data?.followUp ?? []).map((t) => ({ t, mode: "follow_up" as const }))];
      // Mientras tanto pudo leer uno: se busca por lo que dice, no por su lugar.
      const same = left.filter((x) => x.t === it), one = same[Math.min(twins, same.length - 1)];
      try {
        if (one) {
          await then(one.t);
          left.splice(left.indexOf(one), 1);
        } else notify("Ese ya lo leyó.");
        for (; left.length; left.shift()) await runPrompt(last.id, left[0].t, left[0].mode);
      } catch (e) {
        setDraft([...left.map((x) => x.t), drafts.get(id)?.trim()].filter(Boolean).join("\n\n"));
        throw e;
      }
    });
  /** Tocaste un paso del plan: la caja queda lista para decirle algo de él. */
  const writeAbout = (n: number, step: string) => {
    const lead = `Sobre el paso ${n} («${step}»): `;
    if (!draft.startsWith(lead)) setDraft(lead + draft);
    requestAnimationFrame(() => {
      const el = composerRef.current;
      el?.focus();
      el?.setSelectionRange(el.value.length, el.value.length);
    });
  };
  const accept = () => act(() => putAway([task!], "done", reloadRuns));
  async function doDiscard(undo: boolean) {
    const r = await runDiscard(last!.id, undo);
    noteRun(r.run, r.task);
    setDiscardApplied(null);
    await reloadRuns();
    const undone = r.reverted ? ` ${revertSummary(r.reverted)}` : "";
    toast(`Descartada: la tarea volvió a Siguiente.${undone}`, r.reverted?.skipped.length ? "error" : "info");
  }
  // Si los intentos dejaron cambios en la carpeta, se pregunta qué hacer con ellos.
  const discard = () =>
    act(async () => {
      const n = await appliedCount(runs);
      if (n > 0) setDiscardApplied(n);
      else await doDiscard(false);
    });
  const newAttempt = () => ((asked0.current = draft), setAttemptOpen(true));
  async function attemptStarted(run: Run, used = true) {
    adoptStarted(run);
    const t = await getTask(id);
    if (t) noteRun(run, t);
    if (used && drafts.get(id) === asked0.current) setDraft(""); // sus instrucciones salieron de la caja
    setPicked(null);
    setAttemptOpen(false);
    setTab("chat");
    await reloadRuns();
  }

  async function pickModel(v: string) {
    if (!openRunForOptions) {
      // El nivel era de ese modelo: con otro, el del modelo nuevo.
      setDraftThinking(null);
      return setDraftModel(v);
    }
    if (v) await runSetOptions(openRunForOptions.id, { model: v }).catch(toastError);
  }
  async function pickThinking(v: string) {
    if (!openRunForOptions) {
      // «El del modelo» con un proyecto que trae otro nivel: se pide el del modelo explícito.
      const t = thinkingFor(catalog, effectiveModel);
      return setDraftThinking(v === "" && projectThinking && t?.start ? t.start : v);
    }
    const run = await runSetOptions(openRunForOptions.id, { thinking: v }).catch(toastError);
    if (!run) return;
    // Una Pilas abierta desde antes ignora el campo sin error: se compara lo devuelto.
    if (run.thinking === undefined) return notify("Reinicia Pilas para cambiar el razonamiento", { tone: "error" });
    const t = thinkingFor(catalog, effectiveModel);
    const shown = v || (t?.cli ? "" : (t?.start ?? ""));
    const what = shown ? thinkingLabel(shown, t) : "razonamiento automático";
    notify(`${what[0].toUpperCase()}${what.slice(1)} desde el siguiente mensaje`);
  }
  async function pickPerm(m: PermMode) {
    if (!openRunForOptions) return setDraftPerm(m);
    await runSetOptions(openRunForOptions.id, { permissionMode: m })
      .catch(toastError);
  }

  /** Lo que ya contestaste y Rust todavía no recibe: un segundo clic no lo manda otra vez. */
  const replyDialog = (dialogId: string, reply: Record<string, unknown> | null) => {
    if (!shown) return;
    if (reply) composerRef.current?.focus({ preventScroll: true });
    // El renglón de lo que contestaste sale cuando de verdad llegó: si truena, el permiso sigue ahí y no dice lo contrario.
    let line = () => undefined as void;
    if (reply && replying.current.has(dialogId)) return;
    if (reply) replying.current.add(dialogId);
    if (reply) void runDialogReply(shown.id, dialogId, reply).then(() => line(), toastError).finally(() => replying.current.delete(dialogId));
    // Un permiso respondido deja su línea de registro donde ocurrió (§8: «después queda una línea»).
    const d = dialogs.find((x) => x.id === dialogId);
    if (reply && d?.title?.startsWith("🔐")) {
      const { detail, what } = parsePermission(d.title);
      // Sin «en esta sesión» era una confirmación (PermissionCard): se recuerda qué confirmaste, no un permiso.
      const asked = d.options && !d.options.includes(PERM_SESSION) ? what.replace(/^.*? quiere /, "") : "";
      const how = asked
        ? reply.value === PERM_ONCE ? "Confirmaste" : "Dijiste que no"
        : reply.value === PERM_ONCE ? "Permitido una vez" : reply.value === PERM_SESSION ? "Permitido en esta tarea" : "No lo permitiste";
      const first = asked || detail.split("\n")[0] || what;
      const short = /^[A-Za-z]:[\\/]|^\//.test(first) && !/\s/.test(first) ? leaf(first) : first.slice(0, 90);
      line = () => dispatchTo(shown.id, { type: "notice", text: `${how} · ${short}`, tone: reply.value === PERM_DENY ? "warn" : "info", beforeWaiting: true });
    }
    dispatchTo(shown.id, { type: "dialogDone", id: dialogId });
  };

  // ── La línea de estado (F5.3a, docs/UX-CONVERSACION.md §8): una sola, sobre la caja; el encabezado
  // ya no repite el estado. Dice si va bien, si te necesita o si falló, con la acción que toca. ──
  const plan = planOf(shown ?? null);
  const permDialog = isLast ? dialogs.find((d) => d.title?.startsWith("🔐")) : undefined;
  // Un permiso va pegado a la caja (Permit.tsx); la confirmación de algo en particular y las preguntas se leen con calma donde ocurrieron.
  const permits = isLast ? dialogs.filter((d) => d.title?.startsWith("🔐") && d.method === "select" && (d.options?.includes(PERM_SESSION) ?? true)) : [];
  const askDialog = isLast ? dialogs.find((d) => !d.title?.startsWith("🔐")) : undefined;
  /** Lo primero que te pregunta en la conversación: de él es el número que escribas solo en la caja. */
  const asked = isLast ? dialogs.find((d) => !permits.includes(d)) : undefined;
  const retry = () => {
    launchFrom(composerRef.current?.closest(".compose")); // mandar te lleva a tu mensaje, también desde aquí
    return toResend(id) ? send("prompt") : act(async () => runPrompt(last!.id, RETRY_MESSAGE));
  };
  const moreActions: MenuOption[] = [
    { key: "attempt", label: "Otro intento", hint: "conversación nueva: otro modelo o Claude Code", onSelect: () => newAttempt() },
    { key: "discard", label: "Descartar", hint: "cierra este intento; la tarea vuelve a Siguiente", onSelect: () => void discard() },
  ];
  const added = files?.reduce((n, f) => n + f.added, 0) ?? 0;
  const removed = files?.reduce((n, f) => n + f.removed, 0) ?? 0;
  if (working && last) {
    // El turno empieza con tu último mensaje: si escribes otro, el reloj vuelve a empezar.
    const turn = turnStartOf(view?.items ?? []);
    if (turnRef.current?.run !== last.id || (turn && turn.user !== turnRef.current.user)) turnRef.current = { run: last.id, user: turn?.user ?? null, at: turn?.at ?? Date.now() };
  } else turnRef.current = null;
  type Sline = { tone: StatusTone; label?: string; what: React.ReactNode; since?: number | null; actions?: React.ReactNode };
  let sl: Sline;
  if (!isLast) {
    sl = {
      tone: "idle",
      label: "Intento anterior",
      what: `Viendo el intento ${shown?.attempt} (cerrado).`,
      actions: <IconButton icon="chevr" label="Ir al último intento" onClick={() => setPicked(null)} />,
    };
  } else if (task.status === "archived") {
    sl = { tone: "idle", label: "Archivada", what: "No aparece en las listas.", actions: <IconButton icon="tray" label="Desarchivar (vuelve a Backlog)" onClick={() => void act(() => moveTaskNoted(id, "backlog"))} disabled={busy} /> };
  } else if (!last) {
    sl = {
      tone: "idle",
      what: read && `Al ejecutarla, Pilas recibe el título${task.doneWhen ? ", «hecho cuando»" : ""}${task.notes ? ", las notas" : ""}${project && project.id !== GENERAL && project.goal ? " y el objetivo del proyecto" : ""}.`,
    };
  } else if (last.state === "queued" || last.state === "waiting") {
    sl = { tone: "queued", what: queuedWhy ? `${queuedWhy[0].toUpperCase()}${queuedWhy.slice(1)}. Empieza sola en cuanto haya lugar.` : last.activity ? `${last.activity[0].toUpperCase()}${last.activity.slice(1)}.` : "Esperando turno del modelo." };
  } else if (last.state === "starting") {
    sl = { tone: "queued", label: "Arrancando", what: "Pilas prepara la conversación…" };
  } else if (asks || (question && (last.state === "review" || (last.state === "needs_you" && !dialogs.length)))) {
    sl = {
      tone: "need",
      what: question ? (
        <>
          Pregunta: <b>{question.q}</b>
        </>
      ) : (
        "Terminó con una pregunta. Contéstala en la caja y sigue."
      ),
      actions: (
        <>
          {question && !needVisible && <IconButton icon="arrowDown" label="Ver la pregunta" onClick={showNeed} />}
          <MoreMenu options={[{ key: "done", label: "Cerrar", hint: "ya no hace falta contestar", onSelect: () => void accept() }, ...moreActions]} disabled={busy} />
        </>
      ),
    };
  } else if (last.state === "needs_you") {
    sl = {
      tone: "need",
      since: permits[0]?.at,
      what: permits.length ? (
        "Contesta aquí arriba para que siga."
      ) : permDialog ? (
        <>
          Pide permiso para <b>{parsePermission(permDialog.title ?? "").what.replace(/^.*? quiere /, "")}</b>
        </>
      ) : askDialog ? (
        <>
          Pregunta: <b>{(askDialog.title ?? "").split("\n")[0]}</b>
        </>
      ) : (
        <Inline text={last.activity ?? "Espera tu respuesta."} />
      ),
      actions: !needVisible && (permDialog || askDialog) && <IconButton icon="arrowDown" label={permDialog ? "Ver el permiso" : "Ver la pregunta"} onClick={showNeed} />,
    };
  } else if (working) {
    sl = {
      tone: "run",
      what: (
        <>
          <span className="act">
            <b>{last.activity ? <Inline text={`${last.activity[0].toUpperCase()}${last.activity.slice(1)}`} /> : "Empezando…"}</b>
            {plan && plan.done < plan.steps.length && (
              <>
                {" "}
                <span className="act-plan">
                  · <PlanPeek plan={plan}>{(close) => <Steps run={last} onPick={(n, step) => (close(), writeAbout(n, step))} />}</PlanPeek>
                </span>
              </>
            )}
          </span>
          {silence && (
            <span className={`quiet${silence.hard ? " hard" : ""}`} title={`Su proceso no manda nada desde hace ese rato. Si se colgó, reintenta; el vigilante la da por fallida a los ${silence.local ? 15 : 5} min.`}>
              {" "}
              · {silence.hard ? "¿se colgó? · " : ""}
              {silenceText(silence.ms)}
            </span>
          )}
        </>
      ),
      since: turnRef.current?.at ?? last.startedAt ?? last.createdAt,
      actions: silence?.hard && (
        <>
          <IconButton icon="loop" label="Reintentar (se colgó)" onClick={() => void retry()} disabled={busy} />
          <IconButton icon="stop" label="Detener" onClick={() => void stop()} disabled={busy} />
        </>
      ),
    };
  } else if (last.state === "review") {
    sl = {
      tone: "review",
      what: files?.length ? (
        <>
          <b>{files.length === 1 ? "1 archivo cambiado" : `${files.length} archivos cambiados`}</b>
          <span className="give">
            +{num(added)} −{num(removed)}
          </span>
          {last.endedAt && <span className="give">· terminó {atTime(last.endedAt)}</span>}
        </>
      ) : (
        <b>{last.endedAt ? `Terminó ${atTime(last.endedAt)}.` : "Terminó."} ¿Quedó como querías?</b>
      ),
      actions: (
        <>
          {!!files?.length && tab !== "results" && <IconButton icon="file" label="Revisar cambios" onClick={() => setTab("results")} />}
          <MoreMenu options={moreActions} disabled={busy} />
          <IconButton icon="check" className="is-main" label="Cerrar" onClick={() => void accept()} disabled={busy} />
        </>
      ),
    };
  } else if (last.state === "failed" || last.state === "stopped") {
    sl = {
      tone: "fail",
      label: last.state === "stopped" ? "Detenida" : undefined,
      what: (
        <>
          <b>{last.state === "stopped" ? "La paraste." : (last.error ?? "Algo salió mal.")}</b>
          {last.endedAt ? ` · ${whenAt(last.endedAt)}` : ""}
        </>
      ),
      actions: (
        <>
          <MoreMenu options={moreActions} disabled={busy} />
          <IconButton icon="loop" className="is-main" label={last.state === "stopped" ? "Seguir donde se quedó" : "Reintentar"} onClick={() => void retry()} disabled={busy} />
        </>
      ),
    };
  } else if (task.status === "done") {
    sl = { tone: "ok", what: "La cerraste.", actions: <IconButton icon="loop" label="Reabrir (vuelve a Siguiente)" onClick={() => void act(() => moveTaskNoted(id, "next"))} disabled={busy} /> };
  } else {
    sl = {
      tone: "idle",
      label: TASK_STATUS_LABEL[task.status],
      what: canContinue ? "Escribe arriba para seguir esta conversación." : "Este intento terminó.",
      actions: <IconButton icon="play" label="Ejecutar de nuevo: conversación nueva con el contexto de la tarea (para seguir la anterior, escribe arriba)" onClick={() => void execute()} disabled={busy} />,
    };
  }

  // ── Archivar y eliminar la tarea (menú «···» del encabezado): sin confirmar, con «Deshacer». ──
  const anyActive = runs.some((r) => ACTIVE_STATES.has(r.state));
  const archive = () => act(() => putAway([task], "archived", reloadRuns));
  const remove = () =>
    act(async () => {
      const alone = !document.querySelector(".panes.is-pair");
      leaving.current = true;
      if (!(await deleteTasksNoted([{ id, title: task.title }]))) return void (leaving.current = false);
      if (alone) navigate({ kind: "project", id: task.projectId });
      else leaveTask(pane);
    });
  // Seguir en una conversación nueva: primero se pide aquí el resumen, a la vista; con él listo, otro intento
  // de la misma tarea lo recibe (mismos modelo, permisos y carpeta; esta queda en la Ficha).
  const summary = isLast && !working && !starting ? handoffOf(view?.items ?? []) : null;
  const moveOn = () =>
    act(async () => {
      if (!last || !summary) return;
      const r = await runNewAttempt(id, { message: handoffMessage(summary), model: last.model ?? undefined, permissionMode: last.permissionMode ?? undefined, thinking: last.thinking ?? undefined, via: null });
      await attemptStarted(r.run, false);
      notify("Sigue aquí, con el resumen. La anterior está en la Ficha.");
    });
  const canMove = isLast && !!last && !!view?.items.length && !starting && task.status !== "archived";
  const moveOption: MenuOption = {
    key: "move-on",
    label: "Seguir en una nueva",
    hint: working ? "en cuanto termine, escribe aquí un resumen para que lo revises" : "primero escribe aquí un resumen para que lo revises",
    onSelect: () => void send(working ? "follow_up" : "prompt", HANDOFF_ASK),
  };
  const load = isLast && view?.load ? { ...view.load, window: view.load.window ?? windowFrom(catalog?.models.find((m) => `${m.provider}/${m.id}` === effectiveModel)?.context) } : null;

  const taskMenu: MenuOption[] = [
    ...(canMove && !summary ? [moveOption] : []),
    ...(last?.state === "review" && last.endedAt
      ? [{ key: "unseen", label: "Marcar como no vista", hint: "sale de aquí y vuelve a verse como nueva en Inicio y en el menú", onSelect: () => (markUnseen(id, last.endedAt!), leaveTask(pane)) }]
      : []),
    ...[moveToProject([task], projects)].filter((o) => o !== null),
    task.status === "archived"
      ? { key: "unarchive", label: "Desarchivar", hint: "vuelve a Backlog", onSelect: () => void act(() => moveTaskNoted(id, "backlog")) }
      : { key: "archive", label: "Archivar", hint: anyActive ? "está trabajando: detenla primero" : "sale de las listas; su conversación se conserva", onSelect: () => void archive() },
    { key: "delete", label: "Eliminar", hint: anyActive ? "está trabajando: detenla primero" : "con sus intentos y conversaciones (se puede deshacer)", onSelect: () => void remove() },
  ];

  // Lo mismo, desde ⌘K.
  const say = (key: string, label: string, icon: Action["icon"], run: () => void, more: Partial<Action> = {}): Action => ({ key, label, icon, run, ...more });
  actions.current = [
    // Primero lo que no cambia nada: es lo que queda elegido al abrir ⌘K.
    ...(files?.length ? [say("changes", tab === "results" ? "Volver a la conversación" : "Ver los cambios", "edit", () => setTab(tab === "results" ? "chat" : "results"), { hint: tab === "results" ? undefined : `${files.length} ${files.length === 1 ? "archivo" : "archivos"}`, also: "archivos diferencia" })] : []),
    say("ficha", fichaOpen ? "Guardar la Ficha" : "Abrir la Ficha", "list", () => togglePanel("now"), { keys: "Ctrl Alt B", also: "plan detalles tarea" }),
    ...(view?.items.length ? [say("find", "Buscar en esta conversación", "search", () => openFind(), { keys: "Ctrl F" })] : []),
    ...(working ? [say("stop", "Detener", "stopFull", () => void stop(), { also: "parar pausar" })] : []),
    ...(canAcceptKey ? [say("done", "Cerrar esta conversación", "check", () => void accept(), { keys: "Ctrl Shift Enter", hint: "queda en Cerradas", also: "marcar hecha terminar" })] : []),
    ...(last ? fromMenu(moreActions, { attempt: "branch", discard: "x" }) : []),
    ...fromMenu(taskMenu, { "move-on": "arrowDown", unseen: "circle", project: "folder", archive: "tray", unarchive: "tray", delete: "trash" }),
    ...visibleModels(catalog).map((m) => say(`modelo-${m.provider}/${m.id}`, `Que siga con ${workerLabel(`${m.provider}/${m.id}`)}`, "chip", () => void pickModel(`${m.provider}/${m.id}`), { deep: true, also: "modelo cambiar" })),
  ];

  /** La caja se apaga solo donde no se puede escribir; mientras arranca o manda algo, sigues escribiendo y lo que espera es el envío. */
  const boxOff = !isLast || task.status === "archived";
  const composerDisabled = busy || starting || !read || boxOff;
  const placeholder = !isLast
    ? "Estás viendo un intento anterior."
    : !read
    ? ""
    : !last
      ? "Instrucciones para empezar (opcional)…"
      : working
        ? "Escribe: lo lee en su siguiente pausa…"
        : queuedWhy
          ? "En cola: empieza sola en cuanto haya lugar."
          : starting
            ? "Arrancando…"
            : question
              ? "Elige arriba o escribe otra respuesta…"
              : asks
              ? "Escribe tu respuesta…"
              : last.state === "review"
              ? "¿Algo que cambiar?"
              : last.state === "failed"
                ? "O dile qué hacer distinto…"
                : last.state === "closed"
                  ? canContinue
                    ? "Escribe para seguir…"
                    : "Escribe para empezar de nuevo…"
                  : "Escribe para continuar…";
  /** Enter sin texto: la caja tiembla (ningún botón se ve apagado, §8 regla 6). */
  const shake = () => {
    const el = composerRef.current;
    if (el) refuse(el);
    el?.focus();
  };
  const submit = (mode: PromptMode) => {
    const box = composerRef.current;
    box?.focus({ preventScroll: true });
    const answer = chosen.current;
    const empty = !draft.trim() && !att.items.length;
    if (!answer && (busy || starting || !read || (last && empty))) return busy && empty ? undefined : shake();
    // Tu mensaje sale de la caja y llega a su lugar en la conversación.
    launchFrom(box?.closest(".compose"));
    if (answer) return setDraft(""), answer();
    if (!last) return void execute();
    void send(mode);
  };
  const queued = view ? [...view.queue.steering, ...view.queue.followUp] : [];
  const sendLabel = !last ? "Ejecutar" : fork ? "Seguir por este camino" : working ? "Encolar: lo lee en su siguiente pausa" : question || asks ? "Responder" : "Enviar";
  const today = localDate();

  const late = !!task.dueDate && task.dueDate < today && task.status !== "done";
  const vencida = late && (
    <Tag small tone="warn">
      vencida
    </Tag>
  );
  // Una sola línea, sobre la conversación: de qué proyecto es, cómo se llama y lo que se abre desde aquí.
  const head = (
    <div className="cab">
      <div className="cab-name">
        <button type="button" className="cab-project" title={`Ver las conversaciones de ${project?.name ?? "General"}`} onClick={() => navigate({ kind: "project", id: task.projectId })}>
          {project?.name ?? "General"}
        </button>
        <span className="cab-sep" aria-hidden="true">
          /
        </span>
        <h1>
          <EditableText value={task.title} placeholder="Título" title={`${task.title} (clic para editar)`} onSave={(v) => (v ? updateTaskNoted(id, { title: v }) : undefined)} />
        </h1>
        {vencida}
      </div>
      <div className="cab-acts">
        {(tab === "results" || !!files?.length || filesError) && (
          <button type="button" className="cab-btn" aria-pressed={tab === "results"} title={tab === "results" ? "Volver a la conversación" : (filesError ?? "Los archivos que cambió, con su diferencia")} onClick={() => setTab(tab === "results" ? "chat" : "results")}>
            <Icon name={filesError ? "alert" : "edit"} small />
            <span className="w">Cambios</span>
            {files?.length ? <span className="n">{files.length}</span> : null}
          </button>
        )}
        {viewable.length > 0 && (
          <button
            type="button"
            className="cab-btn"
            data-edge="now"
            aria-pressed={panels.overlay ? undefined : artOpen}
            aria-haspopup={panels.overlay ? "dialog" : undefined}
            title="Lo que creó: páginas, imágenes y documentos"
            onClick={(e) => (artOpen && !justCame(e) ? closeArt() : openArt(null, true))}
          >
            <Icon name="browser" small />
            <span className="w">Artifacts</span>
            <span className="n">{viewable.length}</span>
          </button>
        )}
        {!!view?.items.length && (
          <button type="button" className="cab-btn is-icon" aria-label="Buscar en esta conversación" aria-pressed={finding > 0} title="Buscar en esta conversación y ver sus turnos" data-kbd="Ctrl F" onClick={() => (finding ? closeFind() : openFind())}>
            <Icon name="search" small />
          </button>
        )}
        {pane === "main" && !panels.overlay && <BesidePick id={id} others={others} pair={panels.pair} />}
        <button type="button" className="cab-btn" data-edge="now" aria-pressed={fichaOpen} aria-controls="now-panel" title="Plan, archivos, memoria y datos de la tarea" data-kbd="Ctrl Alt B" onClick={(e) => (withArt.delete(id), artOpen || justCame(e) ? setPanel("now", true) : togglePanel("now"))}>
          Ficha
        </button>
        {canAcceptKey && (
          <button type="button" className="cab-btn" title="Sale del menú y queda en su proyecto" data-kbd="Ctrl Shift Enter" onClick={() => void accept()} disabled={busy}>
            Cerrar
          </button>
        )}
        <MoreMenu below label="Más acciones de la tarea" options={taskMenu} disabled={busy} />
        {pane === "beside" && <IconButton icon="x" label="Quitarla de al lado (sigue en el menú)" onClick={closeBeside} />}
      </div>
    </div>
  );

  return (
    <div className="task lienzo" ref={root}>
      {barSlot && createPortal(head, barSlot)}
      <RoutineRunBanner task={task} run={shown ?? null} />

      <div className="task-body is-conv">
        <section className="chat conv">
          {tab === "results" && shown ? (
            <div className="stream results-stream" ref={resultsRef} tabIndex={-1} aria-label="Cambios" role="region">
              <ErrorBoundary name="Cambios">
                <Results run={shown} title={task.title} runs={runs} files={files} error={filesError} onRetry={retryFiles} items={view?.items ?? []} comments={boxOff ? undefined : comments} draft={draft} />
              </ErrorBoundary>
            </div>
          ) : (
            <VisorContext.Provider value={visor}>
            <TaskFacts.Provider value={facts}>
            <PickFromBox.Provider value={asked ? NO_PICK : boxPick}>
            <ChatWindow
              items={mine.items}
              resetKey={shown?.id ?? task.id}
              working={isLast && sl.tone === "run"}
              delivered={isLast ? sl.tone !== "need" && sl.tone !== "fail" : shown?.state !== "failed" && shown?.state !== "stopped"}
              onOpenResults={openResults}
              onNeedVisible={setNeedVisible}
              onChoose={choose}
              onPreview={openPreview}
              subagents={view?.subagents?.agents}
              records={view?.records}
              since={isLast ? awaySince : null}
              endedAt={shown?.endedAt ?? null}
              finding={finding}
              onFindClose={closeFind}
              onFork={isLast && !active && last?.sessionFile && task.status !== "archived" ? startFork : undefined}
              tail={
                isLast && (
                  <>
                    {/* Lo que propuso para la ruta se decide aquí, donde lo propuso. */}
                    <ErrorBoundary name="Propuesta">
                      <TaskProposals taskId={task.id} planning={task.kind === "planning"} review={task.kind === "review"} />
                    </ErrorBoundary>
                    {summary && (
                      <div className="surface handoff">
                        <p>La nueva empieza con este resumen y te espera. Si le falta algo, díselo allá.</p>
                        <Button onClick={() => void moveOn()} disabled={busy}>
                          Seguir en una nueva
                        </Button>
                      </div>
                    )}
                    {dialogs.filter((d) => !permits.includes(d)).map((d) => (
                      <PickFromBox.Provider key={d.id} value={d === asked ? boxPick : NO_PICK}>
                        <DialogCard d={d} onReply={(reply) => replyDialog(d.id, reply)} />
                      </PickFromBox.Provider>
                    ))}
                  </>
                )
              }
            >
              {read && !last && !mine.items.length && (
                <div className="empty">
                  <h2>Lista para ejecutar</h2>
                  <p>Escribe abajo instrucciones extra si quieres, y Enter.</p>
                </div>
              )}
              {(!read || (view && !view.read)) && !mine.items.length && <Empty loading error={!read && fail.error} onRetry={fail.retry} />}
              {shown && view?.lost && <Empty line={mine.items.length > 0} error={cantRead("la conversación", view.lost)} onRetry={() => reread(shown)} />}
              {last && view?.read && !view.lost && mine.items.length === 0 && <div className="empty muted">{starting ? "Arrancando…" : queuedWhy ? "En cola." : "Sin mensajes todavía."}</div>}
            </ChatWindow>
            </PickFromBox.Provider>
            </TaskFacts.Provider>
            </VisorContext.Provider>
          )}

          <div className="conv-dock">
            {sl.tone === "need" && !needVisible && tab === "chat" && (
              <button ref={leaves} type="button" className="jump" onClick={showNeed}>
                <Icon name="arrowDown" small />
                {permDialog ? "Te pide permiso" : "Te pregunta algo"}
              </button>
            )}
            <div className="conv-dock-in" ref={setDock} onKeyDown={(e) => fork && e.key === "Escape" && !e.defaultPrevented && dropFork()}>
              {last && isLast && (
                <ErrorBoundary key={last.id} name="En marcha">
                  <RunningTray run={last} title={task.title} />
                </ErrorBoundary>
              )}
              <Waits
                texts={queued}
                disabled={busy}
                onNow={(i) => void unqueue(i, (t) => runPrompt(last!.id, t, "steer"))}
                onEdit={(i) => void unqueue(i, (t) => (setDraft([t, drafts.get(id)?.trim()].filter(Boolean).join("\n\n")), composerRef.current?.focus()))}
                onDrop={(i) => void unqueue(i, (t) => notify("Quitado de lo que falta que lea", { undo: () => void runPrompt(last!.id, t, "follow_up").catch((e) => (giveBack(id, [t], false), toastError(e))) }))}
              />
              {permits[0] && <Permit key={permits[0].id} d={permits[0]} of={permits.length} keys={on && !draft.trim() && !att.items.length} onReply={replyDialog} />}
              {isLast && (
                <>
                  {fork && (
                    <div className="fork-note">
                      <Icon name="branch" small />
                      <span>
                        <b>Otro camino desde el turno {fork.nth + 1}.</b> Lo que siguió queda en el intento anterior; los archivos, como están.
                      </span>
                      <IconButton icon="x" label="Mejor no" kbd="Esc" onClick={dropFork} />
                    </div>
                  )}
                  <AttachChips attachments={att} blind={blind} />
                  <div className={`compose${att.dragging ? " is-drop" : ""}`} {...att.dropProps}>
                    <textarea
                      ref={composerRef}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onPaste={att.onPaste}
                      {...atFiles.boxProps}
                      onKeyDown={(e) => {
                        if (atFiles.onKey(e)) return;
                        if (permits[0] && !draft.trim() && !att.items.length && modKey(e)) return; // ⌘Enter con la caja vacía es del permiso
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          submit(working ? "follow_up" : "prompt");
                        }
                      }}
                      placeholder={placeholder}
                      aria-label="Mensaje"
                      data-first
                      disabled={boxOff}
                      rows={1}
                    />
                    {atFiles.menu}
                    <div className="btns">
                      <ComposeTools attachments={att} disabled={composerDisabled} className="cbtn cbtn--tool" />
                      <DictadoBoton target={composerRef} value={draft} onChange={setDraft} disabled={composerDisabled} />
                      {working && (
                        <IconButton
                          icon="stopFull"
                          className="cbtn cbtn--stop"
                          label={queued.length ? "Detener y seguir con lo encolado" : "Detener"}
                          onClick={() => void stop()}
                          disabled={busy}
                        />
                      )}
                      <IconButton
                        icon={!last ? "playFull" : "send"}
                        className="cbtn cbtn--send"
                        label={sendLabel}
                        kbd="Enter"
                        onClick={() => submit(working ? "follow_up" : "prompt")}
                        disabled={working ? busy : composerDisabled}
                      />
                    </div>
                  </div>
                  <div className="compose-foot">
                    <ModelSelect quiet value={modelValue} onChange={(v) => void pickModel(v)} fallback={project?.defaultModel} disabled={busy || starting} projectId={project?.id} />
                    <ThinkingSelect quiet compact model={effectiveModel} value={thinkingValue} onChange={(v) => void pickThinking(v)} disabled={busy || starting} />
                    <PermissionsControl mode={permMode} perm={view?.permissions ?? null} disabled={busy || starting} onChange={(m) => void pickPerm(m)} onForget={last ? () => void runRpc(last.id, { type: "prompt", message: "/pilas-permissions-reset" }).then(() => notify("Olvidé lo permitido: la próxima vez vuelve a preguntar."), toastError) : undefined} />
                    <Select<"on" | "off">
                      variant="quiet"
                      align="start"
                      className="mem-mode"
                      ariaLabel="Memoria"
                      value={task.memoryOff ? "off" : "on"}
                      disabled={starting}
                      title={
                        task.memoryOff
                          ? "Sin memoria: no usa ni guarda notas y esta conversación no deja nada aprendido. Siempre presente sí aplica."
                          : isCodex(effectiveModel)
                            ? "Codex no recibe las notas de Pilas, pero al terminar se aprende de esta conversación."
                            : "Con memoria: usa lo que sabe de ti y de este proyecto, y aprende de esta conversación."
                      }
                      onChange={(v) =>
                        void updateTaskNoted(id, { memoryOff: v === "off" }).then(
                          // Una Pilas abierta desde antes ignora el campo sin error: se compara lo devuelto.
                          (t) =>
                            !!t.memoryOff === (v === "off")
                              ? notify(v === "off" ? "Sin memoria: esta conversación no usa ni deja nada en la memoria" : "Con memoria otra vez")
                              : notify("Reinicia Pilas para usar «sin memoria»", { tone: "error" }),
                          toastError,
                        )
                      }
                      options={[
                        { value: "on", label: isCodex(effectiveModel) ? "aprende de esta" : "con memoria", icon: "mem" },
                        { value: "off", label: "sin memoria", icon: "minus" },
                      ]}
                    />
                    {load && canMove && <LoadMeter load={load} full={fullAt(effectiveModel)} options={[moveOption]} />}
                  </div>
                </>
              )}
              <StatusLine tone={sl.tone} label={sl.label} since={sl.since} k={sl.tone === "run" ? progressOf(last) : null} actions={sl.actions}>
                {sl.what}
              </StatusLine>
            </div>
          </div>
        </section>
      </div>
      {ctxSlot && (artOpen || artStays) && shown && anyArt && !panels.overlay
        ? createPortal(
            <ErrorBoundary name="Artifacts">
              <Preview runId={shown.id} taskId={id} creations={viewable} selected={pvSel} onSelect={setPvSel} onAsk={askFix} onAppend={appendQuiet} onClose={closeArt} onBig={() => { fromSide.current = true; setArt(false); setViewerOpen(true); }} />
            </ErrorBoundary>,
            ctxSlot,
          )
        : ctxSlot &&
        createPortal(
          <>
            <div className="ficha-head">
              <h2>Ficha</h2>
              <IconButton icon="x" label="Guardar la ficha" kbd="Ctrl Alt B" onClick={() => togglePanel("now")} />
            </div>
            <div className="scroll">
              <ErrorBoundary name="Ficha">
                <Ficha task={task} projects={projects} run={shown ?? null} runs={runs} view={view} files={files} late={late} onPickRun={(v) => setPicked(v === last?.id ? null : v)} onOpenResults={openResults} />
              </ErrorBoundary>
            </div>
          </>,
          ctxSlot,
        )}
      {viewerOpen && shown && (
        <ErrorBoundary name="Visor">
          <Viewer runId={shown.id} taskId={id} creations={viewable} selected={pvSel} onSelect={setPvSel} onAsk={askFix} onAppend={appendQuiet} onSide={panels.overlay ? undefined : () => { fromSide.current = false; setViewerOpen(false); withArt.add(id); setArt(true); }} onClose={closeViewer} />
        </ErrorBoundary>
      )}
      {attemptOpen && (
        <AttemptDialog task={task} project={project} runs={runs} draft={draft} onClose={() => setAttemptOpen(false)} onStarted={(run) => void attemptStarted(run).catch(toastError)} />
      )}
      {discardApplied !== null && (
        <DiscardDialog applied={discardApplied} busy={busy} onClose={() => setDiscardApplied(null)} onDiscard={(undo) => void act(() => doDiscard(undo))} />
      )}
    </div>
  );
}
