/**
 * Tarea (F1.8): el chat de su ejecución + encabezado (estado, "hecho cuando", fecha, notas,
 * proyecto, intento, modelo y permisos) + panel Trabajos + Aceptar / Pedir cambios / Otro intento /
 * Descartar. Sin ejecución: ▶ Ejecutar (su contexto va en el primer mensaje). Hecha o importada:
 * escribir continúa su conversación. Pestañas Conversación · Resultados (F2.7, `Results.tsx`).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { navigate } from "../nav";
import { RoutineRunBanner } from "./Routines";
import {
  getTask,
  localDate,
  permissionsGlobal,
  revertSummary,
  runAccept,
  runDialogReply,
  runDiscard,
  runPrompt,
  runSetOptions,
  runStop,
  runsOfTask,
  taskRun,
  visorFile,
  type VisorFile,
  GENERAL,
  planOf,
  RETRY_MESSAGE,
  type PromptMode,
  fmtUsd,
  ownCost,
  ownTokens,
  type InboxItem,
  type Run,
  type Task,
} from "../work/api";
import type { Dialog, Item } from "../pi/store";
import { rpc, setCurrentRun } from "../pi/bridge";
import { ACTIVE_STATES, adoptStarted, dispatchTo, useRunView } from "../pi/runViews";
import { cacheTask, deleteTasksNoted, moveTaskNoted, noteRun, updateTaskNoted, useWork } from "../work/store";
import { silenceText, useRunSilence } from "../work/presence";
import { MilestoneSelect } from "./Roadmap";
import { useModels } from "../work/catalog";
import { ModelSelect, ThinkingSelect, thinkingFor, thinkingLabel } from "../work/models";
import { AttachChips, ComposeTools, useAttachments } from "../components/Attachments";
import { seesImages, shortWithAttachments } from "../work/attachments";
import { workerLabel } from "../work/workers";
import { usePrices } from "../work/billing";
import { ChatWindow, DialogCard, fmtTokens, PermissionsControl, type PermMode } from "../components/chat";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { EditableText, Glyph, toast, toastError } from "../components/ui";
import { combo } from "../ui/keys";
import { DictadoBoton } from "../ui/Dictado";
import { AttemptDialog, DiscardDialog, Results, appliedCount, shortPath, useRunChanges } from "./Results";
import { Icon, IconButton, notify, reducedMotion, replay, type MenuOption, Select, Tag, ViewTabs } from "../ui";
import { Inline, MoreMenu, parsePermission, PERM_DENY, PERM_ONCE, PERM_SESSION, PlanDots, StatusLine, type StatusTone } from "../ui/work/Work";
import { TaskContext } from "./TaskContext";
import { TaskSide, type SideTab } from "./TaskSide";
import { ActivityBody, useNeeds } from "./NowPanel";
import { RunningTray } from "../ui/work/Running";
import { Viewer } from "../components/Viewer";
import { creationsOf, relTo, type Creation } from "../ui/work/creations";
import { VisorContext, type Visor } from "../ui/work/Visor";
import { appendTo, onAsk as onVistaAsk, takeAsks } from "../work/vistaAsk";
import { trailingQuestion } from "../ui/blocks/spec";
import { leaf } from "../ui/work/describe";
import { hm, span } from "../ui/work/time";

/** Lo escrito en cada tarea sobrevive al cambiar de pantalla. */
const drafts = new Map<string, string>();
function useDraft(taskId: string): [string, (v: string) => void] {
  const [text, setText] = useState(() => drafts.get(taskId) ?? "");
  useEffect(() => setText(drafts.get(taskId) ?? ""), [taskId]);
  return [
    text,
    (v: string) => {
      drafts.set(taskId, v);
      setText(v);
    },
  ];
}

/** Trabajos del panel: los más recientes (los demás siguen en la conversación). */

/** Métricas de este intento (tokens sin lo que ya llevaba la conversación que continúa, y tiempo) y,
 *  solo si se paga por uso (work/billing.ts), su precio y el de toda la tarea. */
function RunUsage({ run, runs }: { run: Run; runs: Run[] }) {
  const prices = usePrices();
  const t = ownTokens(run);
  const priced = prices.pays(run.model);
  const cost = ownCost(run);
  const task = runs.filter((r) => prices.pays(r.model)).reduce((a, r) => a + ownCost(r), 0);
  const many = runs.length > 1;
  const why = ["Tokens de entrada / salida de este intento."];
  if (run.tokensInBase > 0) why.push("No incluye lo que ya llevaba la conversación que continúa.");
  if (priced) {
    why.push(`Se paga por uso: ${fmtUsd(cost)} este intento.`);
    if (run.extraCost > 0) why.push(`Modelo ${fmtUsd(cost - run.extraCost)} + Claude Code y subagentes ${fmtUsd(run.extraCost)}.`);
    if (many) why.push(`Toda la tarea (${runs.length} intentos): ${fmtUsd(task)}.`);
  }
  return (
    <span className="usage" title={why.join("\n")}>
      ↑{fmtTokens(t.in)} ↓{fmtTokens(t.out)}
      {priced && <> · {fmtUsd(cost)}</>}
      {priced && many && <span className="muted"> · tarea {fmtUsd(task)}</span>}
    </span>
  );
}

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

/** Tiempo fuera a partir del cual se marca «Desde que te fuiste» (como presence.rs). */
const AWAY_MS = 5 * 60_000;
const seenKey = (taskId: string) => `pilas.vista.${taskId}`;

/**
 * Desde cuándo no veías esta tarea (docs/UX-CONVERSACION.md §12): la última vez que la dejaste
 * (guardado al salir de ella) o, con la tarea abierta, desde que te fuiste de Pilas (presence.rs).
 * Menos de 5 minutos no cuenta.
 */
function useAwaySince(taskId: string): number | null {
  const returned = useWork((s) => s.returned);
  const [since, setSince] = useState<number | null>(null);
  useEffect(() => {
    const v = Number(localStorage.getItem(seenKey(taskId)) || 0);
    setSince(v && Date.now() - v >= AWAY_MS ? v : null);
    const save = () => localStorage.setItem(seenKey(taskId), String(Date.now()));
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

/** «Ficha»: la tarjeta con lo demás de la tarea (hecho cuando, fecha, proyecto, hito, notas). Se abre bajo su botón. */
function TaskSheet({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);
  return (
    <span className="sheet-wrap" ref={ref}>
      <button type="button" className="linkbtn sheet-btn" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        Ficha
      </button>
      {open && (
        <div className="pop-menu below task-sheet" role="dialog" aria-label="Ficha de la tarea">
          {children}
        </div>
      )}
    </span>
  );
}

export function TaskView({ id, focus }: { id: string; focus?: "proposals" | "need" | "delivery" }) {
  const cached = useWork((s) => s.tasks[id]);
  const awaySince = useAwaySince(id);
  // Al punto justo: desde Inicio («Revisar propuestas») a sus propuestas; desde Actividad o un aviso, a la
  // decisión que te espera («need») o a la última entrega («delivery»). Resaltado un momento.
  useEffect(() => {
    if (!focus) return;
    if (focus === "need" || focus === "delivery") setTab("chat");
    const sel = focus === "proposals" ? ".task .proposal" : focus === "need" ? ".conv-scroll [data-need]" : ".task .deliver";
    let tries = 0;
    const t = window.setInterval(() => {
      const all = document.querySelectorAll<HTMLElement>(sel);
      const el = focus === "delivery" ? all[all.length - 1] : all[0];
      if (!el && ++tries < 25) return;
      clearInterval(t);
      if (!el) return;
      el.scrollIntoView({ block: focus === "proposals" ? "start" : "center", behavior: reducedMotion() ? "auto" : "smooth" });
      replay(el, "is-flash");
    }, 120);
    return () => clearInterval(t);
  }, [focus, id]);
  const projects = useWork((s) => s.projects);
  const openRuns = useWork((s) => s.runs);
  // Lo que te necesita en cualquier parte: el contador de la pestaña «Actividad».
  const needsCount = useNeeds().length;
  const [task, setTask] = useState<Task | null>(cached ?? null);
  const [missing, setMissing] = useState(false);
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [draft, setDraft] = useDraft(id);
  const [draftModel, setDraftModel] = useState("");
  /** Razonamiento elegido antes de empezar (docs/UX-RAZONAMIENTO.md); null = sin elegir. */
  const [draftThinking, setDraftThinking] = useState<string | null>(null);
  const [draftPerm, setDraftPerm] = useState<PermMode | null>(null);
  const [globalPerm, setGlobalPerm] = useState<PermMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  /** Conversación o Resultados (F2.7). */
  const [tab, setTab] = useState<"chat" | "results">("chat");
  const [attemptOpen, setAttemptOpen] = useState(false);
  /** Descartar con cambios en la carpeta: cuántos archivos (abre el diálogo). */
  const [discardApplied, setDiscardApplied] = useState<number | null>(null);
  /** Ejecución para la que ya se eligió la pestaña al abrir (en revisión con cambios → Resultados). */
  const autoTab = useRef<string | null>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  const reloadRuns = useCallback(async () => {
    try {
      setRuns(await runsOfTask(id));
    } catch (e) {
      toastError(e);
    }
  }, [id]);

  useEffect(() => {
    setTask(cached ?? null);
    setMissing(false);
    setRuns(null);
    setPicked(null);
    setTab("chat");
    setAttemptOpen(false);
    setDiscardApplied(null);
    autoTab.current = null;
    setDraftModel("");
    setDraftPerm(null);
    void getTask(id)
      .then((t) => {
        if (!t) return setMissing(true);
        setTask(t);
        cacheTask(t);
      })
      .catch(toastError);
    void reloadRuns();
    void permissionsGlobal()
      .then((m) => setGlobalPerm(m))
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  useEffect(() => {
    if (cached) setTask(cached);
  }, [cached]);

  // Cambios de las ejecuciones abiertas (estado, actividad, costo) sin volver a consultar.
  useEffect(() => {
    if (!runs) return;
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

  const last = runs && runs.length ? runs[runs.length - 1] : null;
  const shown = (picked && runs?.find((r) => r.id === picked)) || last;
  // En silencio: su proceso no manda nada hace un rato (presence.ts). Se dice en la línea de estado y a los
  // 4 min se actúa. (Hook antes de cualquier `return` temprano.)
  const silence = useRunSilence(last);
  // Cerrar sin ceremonia: una conversación entregada (o detenida/fallida) se da por hecha con ⌘⇧Enter.
  const canAcceptKey = !!last && (last.state === "review" || last.state === "stopped" || last.state === "failed") && task?.status !== "done" && task?.status !== "archived";
  useEffect(() => {
    if (!canAcceptKey) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === "Enter") {
        e.preventDefault();
        void accept();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canAcceptKey, id]);
  const isLast = !shown || shown.id === last?.id; // sin intentos también se escribe (▶ Ejecutar)
  const view = useRunView(shown ?? null);
  const project = projects.find((p) => p.id === task?.projectId);
  const files = useRunChanges(shown?.id ?? null);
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

  // Resultados empieza arriba (el encabezado del intento) al cambiar de pestaña o de intento.
  useEffect(() => {
    resultsRef.current?.scrollTo(0, 0);
  }, [tab, shown?.id]);

  // Al abrir una tarea en revisión que cambió archivos, se ve primero lo que hizo (Resultados).
  useEffect(() => {
    if (!shown || files === null || autoTab.current === shown.id) return;
    autoTab.current = shown.id;
    if (shown.state === "review" && files.length > 0) setTab("results");
  }, [shown, files]);

  // Los paneles (memoria, skills, …) y `rpc()` hablan con la ejecución abierta.
  useEffect(() => {
    setCurrentRun(isLast && last ? last.id : null);
    return () => setCurrentRun(null);
  }, [isLast, last?.id]);

  // «Contexto» va en el panel de la orilla que pone App.tsx (mismo lugar que «Ahora»): un portal.
  const [ctxSlot, setCtxSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => setCtxSlot(document.getElementById("ctx-slot")), []);
  /** Lo que te necesita (permiso, pregunta) está a la vista en la conversación. */
  const [needVisible, setNeedVisible] = useState(true);
  const showNeed = () => {
    setTab("chat");
    requestAnimationFrame(() => document.querySelector(".conv-scroll [data-need]")?.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" }));
  };
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // Estable: la conversación no vuelve a pintar todas sus partes en cada fragmento del streaming.
  const openResults = useCallback(() => setTab("results"), []);
  // Elegir una opción de un bloque «opciones» la manda como tu respuesta (estable para la conversación).
  const sendRef = useRef<(mode: PromptMode, text?: string) => void>(() => undefined);
  const choose = useCallback((label: string) => sendRef.current("prompt", label), []);

  // Vista previa (docs/UX-VISTA-PREVIA.md): lo que crea la ejecución que se ve, funcionando a la derecha.
  const creations = useMemo(() => (shown ? creationsOf(view?.items ?? [], shown.cwd) : []), [view?.items, shown?.id, shown?.cwd]);
  const [sideTab, setSideTab] = useState<SideTab>("context");
  // El visor (modal): qué creación se ve (`pvSel`) y si está abierto. Ya no es una pestaña de la orilla.
  const [pvSel, setPvSel] = useState<string | null>(null);
  const [viewerOpen, setViewerOpen] = useState(false);
  const mountedAt = useRef(Date.now());
  useEffect(() => {
    setSideTab("context");
    setPvSel(null);
    setViewerOpen(false);
    mountedAt.current = Date.now();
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
      setPvSel(f.rel);
      setViewerOpen(true);
    },
    [],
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
      setPvSel(rel);
      setViewerOpen(true);
    },
    [shown?.id, shown?.cwd, openMention],
  );
  const viewable = useMemo(() => [...creations, ...opened.filter((o) => !creations.some((c) => c.rel === o.rel))], [creations, opened]);
  // Lo nuevo que se escribe se sigue solo; la primera vez que la tarea crea algo que se puede ver
  // (mientras la miras) la vista previa se abre sola.
  const newest = creations[0];
  useEffect(() => {
    if (!newest || newest.at < mountedAt.current) return;
    if (newest.live !== undefined) setPvSel(null);
    const key = `pilas.vista.abierta.${id}`;
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, "1");
    // Un modal que se abre solo interrumpe: mejor un aviso con «Ver» (la miniatura de la conversación también abre).
    const rel = newest.rel;
    toast(newest.kind === "app" ? `La app corre en ${rel}` : `Creó ${rel.slice(rel.lastIndexOf("/") + 1)}`, "info", {
      label: "Ver",
      run: () => {
        setPvSel(newest.live !== undefined ? null : rel);
        setViewerOpen(true);
      },
    });
  }, [newest?.toolId]);
  const askFix = useCallback(
    (text: string) => {
      setDraft(text);
      setTab("chat");
      requestAnimationFrame(() => composerRef.current?.focus());
    },
    [setDraft],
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
  const closeSide = useCallback(() => setViewerOpen(false), []);
  /** Cuándo empezó el turno en curso (el reloj de «Trabajando» cuenta el turno, no el intento). */
  const turnRef = useRef<{ run: string; user: string | null; at: number } | null>(null);
  // La caja crece con el texto (40 → 160 px) y vuelve a una línea al enviar.
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(160, Math.max(40, el.scrollHeight))}px`;
  }, [draft]);

  // Adjuntos de la caja (pegar, soltar o el clip): src/components/Attachments.tsx. Antes de los `return`.
  const att = useAttachments();
  const catalog = useModels();

  if (missing) return <div className="view-empty">Esta tarea no existe.</div>;
  if (!task || runs === null) return <div className="view-empty">Cargando…</div>;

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
    adoptStarted(r.run, previousSession);
    noteRun(r.run, r.task);
    setPicked(null);
    setDraft("");
    await reloadRuns();
  }

  const execute = () =>
    act(async () => {
      const files = await att.payload();
      await started(await taskRun({ taskId: id, message: draft.trim() || undefined, ...options(), ...(files.length ? { attachments: files } : {}) }));
      if (files.length) att.clear();
    });

  /** `text`: lo que se manda en lugar de la caja (una opción elegida de un bloque «opciones»); sin
   *  `text`, la caja con sus adjuntos. */
  function send(mode: PromptMode, given?: string) {
    const text = (given ?? draft).trim();
    const withFiles = given === undefined && att.items.length > 0;
    if (!text && !withFiles) return;
    return act(async () => {
      const files = withFiles ? await att.payload() : [];
      const extra = files.length ? { attachments: files } : {};
      if (!last) {
        await started(await taskRun({ taskId: id, message: text || undefined, ...options(), ...extra }));
      } else if (last.state === "closed") {
        const prevSession = [...runs!].reverse().find((r) => r.sessionFile)?.sessionFile;
        await started(await taskRun({ taskId: id, message: text, continueLast: true, model: draftModel || undefined, permissionMode: draftPerm ?? undefined, thinking: draftThinking ?? undefined, ...extra }), prevSession);
      } else {
        await runPrompt(last.id, text, working && mode === "prompt" ? "steer" : mode, files.length ? files : undefined);
        if (given === undefined) setDraft("");
      }
      if (withFiles) att.clear();
    });
  }

  sendRef.current = (mode, text) => void send(mode, text);

  /** Detener: corta el turno. Si hay mensajes encolados, sigue de inmediato con ellos (así se corrige el
   *  rumbo: escribes, se encola y detienes). */
  const stop = () =>
    act(async () => {
      if (!last) return;
      const q = await rpc<{ steering?: string[]; followUp?: string[] }>({ type: "clear_queue" }).catch(() => null);
      await runStop(last.id);
      const next = [...(q?.data?.steering ?? []), ...(q?.data?.followUp ?? [])].filter((t) => t.trim());
      if (next.length) await runPrompt(last.id, next.join("\n\n"));
    });
  const accept = () =>
    act(async () => {
      const r = await runAccept(last!.id);
      noteRun(r.run, r.task);
      await reloadRuns();
      toast("Tarea hecha.");
    });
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
      const n = await appliedCount(runs ?? []);
      if (n > 0) setDiscardApplied(n);
      else await doDiscard(false);
    });
  const newAttempt = () => setAttemptOpen(true);
  async function attemptStarted(run: Run) {
    adoptStarted(run);
    const t = await getTask(id);
    if (t) noteRun(run, t);
    setDraft("");
    setPicked(null);
    setAttemptOpen(false);
    setTab("chat");
    autoTab.current = run.id;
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

  const replyDialog = (dialogId: string, reply: Record<string, unknown> | null) => {
    if (!shown) return;
    if (reply) void runDialogReply(shown.id, dialogId, reply).catch(toastError);
    // Un permiso respondido deja su línea de registro donde ocurrió (§8: «después queda una línea»).
    const d = dialogs.find((x) => x.id === dialogId);
    if (reply && d?.title?.startsWith("🔐")) {
      const { detail, what } = parsePermission(d.title);
      const how = reply.value === PERM_ONCE ? "Permitido una vez" : reply.value === PERM_SESSION ? "Permitido en esta tarea" : "No lo permitiste";
      const first = detail.split("\n")[0] || what;
      const short = /^[A-Za-z]:[\\/]|^\//.test(first) && !/\s/.test(first) ? leaf(first) : first.slice(0, 90);
      dispatchTo(shown.id, { type: "notice", text: `${how} · ${short}`, tone: reply.value === PERM_DENY ? "warn" : "info", beforeWaiting: true });
    }
    dispatchTo(shown.id, { type: "dialogDone", id: dialogId });
  };

  // ── La línea de estado (F5.3a, docs/UX-CONVERSACION.md §8): una sola, sobre la caja; el encabezado
  // ya no repite el estado. Dice si va bien, si te necesita o si falló, con la acción que toca. ──
  const plan = planOf(shown ?? null);
  const permDialog = isLast ? dialogs.find((d) => d.title?.startsWith("🔐")) : undefined;
  const askDialog = isLast ? dialogs.find((d) => !d.title?.startsWith("🔐")) : undefined;
  const retry = () => act(async () => runPrompt(last!.id, RETRY_MESSAGE));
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
      what: `Al ejecutarla, Pilas recibe el título${task.doneWhen ? ", «hecho cuando»" : ""}${task.notes ? ", las notas" : ""}${project && project.id !== GENERAL && project.goal ? " y el objetivo del proyecto" : ""}.`,
    };
  } else if (last.state === "queued" || last.state === "waiting") {
    sl = { tone: "queued", what: queuedWhy ? `${queuedWhy[0].toUpperCase()}${queuedWhy.slice(1)}. Empieza sola en cuanto haya lugar.` : "Esperando turno del modelo." };
  } else if (last.state === "starting") {
    sl = { tone: "queued", label: "Arrancando", what: "Pilas prepara la conversación…" };
  } else if (question && (last.state === "review" || (last.state === "needs_you" && !dialogs.length))) {
    sl = {
      tone: "need",
      what: (
        <>
          Pregunta: <b>{question.q}</b>
        </>
      ),
      actions: (
        <>
          {!needVisible && <IconButton icon="arrowDown" label="Ver la pregunta" onClick={showNeed} />}
          <MoreMenu options={[{ key: "done", label: "Marcar hecha", hint: "ya no hace falta contestar", onSelect: () => void accept() }, ...moreActions]} disabled={busy} />
        </>
      ),
    };
  } else if (last.state === "needs_you") {
    sl = {
      tone: "need",
      what: permDialog ? (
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
            <b>{last.activity ? <Inline text={`${last.activity[0].toUpperCase()}${last.activity.slice(1)}`} /> : "Trabajando"}</b>
            {plan && plan.done < plan.steps.length && (
              <>
                {" "}
                · paso {plan.done + 1} de {plan.steps.length}
                <PlanDots total={plan.steps.length} done={plan.done} />
              </>
            )}
          </span>
          {silence && (
            <span className={`quiet${silence.hard ? " hard" : ""}`} title="Su proceso no manda nada desde hace ese rato. Si se colgó, reintenta; el vigilante la da por fallida a los 5 min.">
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
          {last.endedAt ? `Terminó a las ${hm(last.endedAt)} · ` : ""}
          <b>{files.length === 1 ? "1 archivo cambiado" : `${files.length} archivos cambiados`}</b> · +{added} −{removed}
        </>
      ) : (
        <b>{last.endedAt ? `Terminó a las ${hm(last.endedAt)}.` : "Terminó."} ¿Quedó como querías?</b>
      ),
      actions: (
        <>
          {!!files?.length && tab !== "results" && <IconButton icon="file" label="Revisar cambios" onClick={() => setTab("results")} />}
          <MoreMenu options={moreActions} disabled={busy} />
          <IconButton icon="check" className="is-main" label="Marcar hecha" onClick={() => void accept()} disabled={busy} />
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
          {last.endedAt ? ` · ${hm(last.endedAt)}` : ""}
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
    sl = { tone: "ok", what: "La marcaste como hecha.", actions: <IconButton icon="loop" label="Reabrir (vuelve a Siguiente)" onClick={() => void act(() => moveTaskNoted(id, "next"))} disabled={busy} /> };
  } else {
    sl = {
      tone: "idle",
      label: "Cerrada",
      what: canContinue ? "Escribe abajo para seguir esta conversación." : "Este intento terminó.",
      actions: <IconButton icon="play" label="Ejecutar de nuevo: conversación nueva con el contexto de la tarea (para seguir la anterior, escribe arriba)" onClick={() => void execute()} disabled={busy} />,
    };
  }

  // ── Archivar y eliminar la tarea (menú «···» del encabezado): sin confirmar, con «Deshacer». ──
  const anyActive = runs.some((r) => ACTIVE_STATES.has(r.state));
  const archive = () =>
    act(async () => {
      const before = task.status;
      await moveTaskNoted(id, "archived");
      notify(`Archivaste «${task.title}». Sale de las listas; su conversación se conserva.`, { undo: () => void moveTaskNoted(id, before).catch(toastError) });
    });
  const remove = () =>
    act(async () => {
      if ((await deleteTasksNoted([{ id, title: task.title }])) > 0) navigate({ kind: "project", id: task.projectId });
    });
  const taskMenu: MenuOption[] = [
    task.status === "archived"
      ? { key: "unarchive", label: "Desarchivar", hint: "vuelve a Backlog", onSelect: () => void act(() => moveTaskNoted(id, "backlog")) }
      : { key: "archive", label: "Archivar", hint: anyActive ? "está trabajando: detenla primero" : "sale de las listas; su conversación se conserva", onSelect: () => void archive() },
    { key: "delete", label: "Eliminar", hint: anyActive ? "está trabajando: detenla primero" : "con sus intentos y conversaciones (se puede deshacer)", onSelect: () => void remove() },
  ];

  const composerDisabled = busy || starting || !isLast || task.status === "archived";
  const placeholder = !isLast
    ? "Estás viendo un intento anterior."
    : !last
      ? "Instrucciones para empezar (opcional)…"
      : working
        ? "Escribe: se entrega al terminar (o detén para que lo lea ya)…"
        : queuedWhy
          ? "En cola: empieza sola en cuanto haya lugar."
          : starting
            ? "Arrancando…"
            : question
              ? "Elige arriba o escribe otra respuesta…"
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
    if (el) replay(el, "shake");
    el?.focus();
  };
  const submit = (mode: PromptMode) => {
    if (!last) return void execute();
    if (!draft.trim() && !att.items.length) return shake();
    void send(mode);
  };
  const queued = view ? [...view.queue.steering, ...view.queue.followUp] : [];
  const sendLabel = !last ? "Ejecutar" : working ? "Encolar: se entrega al terminar" : question ? "Responder" : "Enviar";
  const today = localDate();

  return (
    <div className="task lienzo">
      <header className="task-head">
        {/* Una sola línea: volver, el pulso, el título y «Ficha» (lo demás de la tarea vive ahí y en Contexto). */}
        <div className="task-title-row">
          <IconButton
            icon="chevl"
            className="task-back"
            label={`Volver a ${project?.name ?? "el proyecto"}`}
            onClick={() => navigate({ kind: "project", id: task.projectId })}
          />
          <Glyph task={task} run={last && last.state !== "closed" ? last : null} />
          <h1>
            <EditableText value={task.title} placeholder="Título" title={`${task.title} (clic para editar)`} onSave={(v) => { if (v) void updateTaskNoted(id, { title: v }).catch(toastError); }} />
          </h1>
          {task.dueDate && task.dueDate < today && task.status !== "done" && (
            <Tag small tone="warn">
              vencida
            </Tag>
          )}
          <div className="spacer" />
          {/* Cerrar sin ceremonia: en una conversación entregada, la marca de hecha al pasar el ratón por el título (o ⌘⇧Enter). */}
          {canAcceptKey && <IconButton icon="check" className="title-done" label="Hecha (⌘⇧Enter)" onClick={() => void accept()} disabled={busy} />}
          <TaskSheet>
            <div className="ts-row">
              <span className="ts-l">Hecho cuando</span>
              <EditableText
                className="done-when"
                value={task.doneWhen}
                title={task.doneWhen ? `${task.doneWhen} (clic para editar)` : undefined}
                placeholder="¿Cómo sabremos que está hecha?"
                onSave={(v) => updateTaskNoted(id, { doneWhen: v }).catch(toastError)}
              />
            </div>
            <div className="ts-row">
              <span className="ts-l">Fecha</span>
              <div className="ts-inline">
                <input type="date" className="well due" value={task.dueDate ?? ""} aria-label="Fecha" title="Fecha" onChange={(e) => void updateTaskNoted(id, { dueDate: e.target.value }).catch(toastError)} />
                <IconButton
                  icon="sun"
                  className={task.today ? "is-on" : ""}
                  label={task.today ? "Quitar de Hoy" : "Para hoy"}
                  aria-pressed={task.today}
                  onClick={() => void updateTaskNoted(id, { today: !task.today }).catch(toastError)}
                />
                {task.dueDate && task.dueDate < today && task.status !== "done" && (
                  <Tag small tone="warn">
                    vencida
                  </Tag>
                )}
              </div>
            </div>
            <div className="ts-row">
              <span className="ts-l">Proyecto</span>
              <Select
                variant="quiet"
                className="project-move"
                ariaLabel="Proyecto de la tarea"
                value={task.projectId}
                title="Mover la tarea a otro proyecto"
                onChange={(v) => void updateTaskNoted(id, { projectId: v }).catch(toastError)}
                options={projects.map((p) => ({ value: p.id, label: p.id === GENERAL ? "General" : p.name }))}
              />
            </div>
            <div className="ts-row">
              <span className="ts-l">Hito</span>
              <MilestoneSelect task={task} />
            </div>
            <div className="ts-row">
              <span className="ts-l">Notas</span>
              <button type="button" className={`linkbtn${task.notes ? " has" : ""}`} aria-expanded={showNotes} onClick={() => setShowNotes((v) => !v)}>
                {showNotes ? "Ocultar las notas" : task.notes ? "Mostrar las notas •" : "Escribir notas"}
              </button>
            </div>
          </TaskSheet>
          <MoreMenu below label="Más acciones de la tarea" options={taskMenu} disabled={busy} />
        </div>
        {showNotes && (
          <div className="notes">
            <EditableText multiline value={task.notes} placeholder={combo("Notas, enlaces, contexto (Ctrl+Enter guarda)…")} onSave={(v) => updateTaskNoted(id, { notes: v }).catch(toastError)} />
          </div>
        )}
        <RoutineRunBanner task={task} run={shown ?? null} />
      </header>

      <div className="task-body is-conv">
        <section className="chat conv">
          {shown && (
            <ViewTabs
              className="run-tabs"
              label="Conversación o resultados"
              value={tab}
              onPick={setTab}
              tabs={[
                { key: "chat", label: "Conversación" },
                { key: "results", label: "Resultados", count: files?.length, countTitle: files?.length === 1 ? "1 archivo cambiado" : `${files?.length ?? 0} archivos cambiados` },
              ]}
              end={
              <div className="run-meta">
                {runs.length > 1 ? (
                  <Select
                    variant="quiet"
                    className="attempt"
                    ariaLabel="Intento que se muestra"
                    value={shown?.id ?? ""}
                    onChange={(v) => setPicked(v === last?.id ? null : v)}
                    title="Intentos de esta tarea"
                    options={runs.map((r) => ({
                      value: r.id,
                      label: `Intento ${r.attempt} de ${runs.length}${r.via === "claude_code" ? " · Claude Code" : r.model ? ` · ${workerLabel(r.model, undefined, true)}` : ""}`,
                    }))}
                  />
                ) : (
                  <span className="muted">Intento 1</span>
                )}
                <RunWhen run={shown} />
                <span className="mono cwd" title={shown.cwd}>
                  {shortPath(shown.cwd)}
                </span>
                <RunUsage run={shown} runs={runs ?? []} />
              </div>
              }
            />
          )}
          {tab === "results" && shown ? (
            <div className="stream results-stream" ref={resultsRef}>
              <ErrorBoundary name="Resultados">
                <Results run={shown} runs={runs} files={files} items={view?.items ?? []} onShowChat={() => setTab("chat")} />
              </ErrorBoundary>
            </div>
          ) : (
            <VisorContext.Provider value={visor}>
            <ChatWindow
              items={view?.items ?? []}
              resetKey={shown?.id ?? task.id}
              onOpenResults={openResults}
              onNeedVisible={setNeedVisible}
              onChoose={choose}
              onPreview={openPreview}
              subagents={view?.subagents?.agents}
              records={view?.records}
              since={isLast ? awaySince : null}
              endedAt={shown?.endedAt ?? null}
              tail={
                isLast && dialogs.length > 0 && dialogs.map((d) => <DialogCard key={d.id} d={d} onReply={(reply) => replyDialog(d.id, reply)} />)
              }
            >
              {!last && (
                <div className="empty">
                  <h2>Lista para ejecutar</h2>
                  <p>Escribe abajo instrucciones extra si quieres, y Enter.</p>
                </div>
              )}
              {last && view && view.items.length === 0 && <div className="empty muted">{starting ? "Arrancando…" : queuedWhy ? "En cola." : "Sin mensajes todavía."}</div>}
            </ChatWindow>
            </VisorContext.Provider>
          )}

          <div className="conv-dock">
            {sl.tone === "need" && !needVisible && tab === "chat" && (
              <button type="button" className="jump" onClick={showNeed}>
                <Icon name="arrowDown" small />
                {permDialog ? "Te pide permiso" : "Te pregunta algo"}
              </button>
            )}
            <div className="conv-dock-in">
              {last && isLast && (
                <ErrorBoundary key={last.id} name="En marcha">
                  <RunningTray run={last} title={task.title} />
                </ErrorBoundary>
              )}
              {queued.map((t, i) => (
                <div key={i} className="queued-note" title="Se entrega cuando termine; detén para que lo lea ya">
                  <Icon name="clock" small />
                  <span>En cola: «{shortWithAttachments(t)}»</span>
                </div>
              ))}
              {isLast && (
                <>
                  <AttachChips attachments={att} blind={blind} />
                  <div className={`compose${att.dragging ? " is-drop" : ""}`} {...att.dropProps}>
                    <textarea
                      ref={composerRef}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onPaste={att.onPaste}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          submit(working ? "follow_up" : "prompt");
                        }
                      }}
                      placeholder={placeholder}
                      disabled={composerDisabled}
                      rows={1}
                    />
                    <div className="btns">
                      <ComposeTools attachments={att} disabled={composerDisabled} className="cbtn cbtn--tool" />
                      <DictadoBoton target={composerRef} value={draft} onChange={setDraft} disabled={composerDisabled} />
                      {working && (
                        <IconButton
                          icon="stop"
                          className="cbtn"
                          label={queued.length ? "Detener y seguir con lo encolado" : "Detener"}
                          onClick={() => void stop()}
                          disabled={busy}
                        />
                      )}
                      <IconButton
                        icon={!last ? "play" : "send"}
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
                    <PermissionsControl mode={permMode} perm={view?.permissions ?? null} disabled={busy || starting} onChange={(m) => void pickPerm(m)} />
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
                        { value: "on", label: "con memoria", icon: "mem" },
                        { value: "off", label: "sin memoria", icon: "minus" },
                      ]}
                    />
                  </div>
                </>
              )}
              <StatusLine tone={sl.tone} label={sl.label} since={sl.since} actions={sl.actions}>
                {sl.what}
              </StatusLine>
            </div>
          </div>
        </section>
      </div>
      {ctxSlot &&
        createPortal(
          <TaskSide
            tab={sideTab}
            onTab={setSideTab}
            activity={<ActivityBody />}
            needs={needsCount}
            context={
              <ErrorBoundary name="Contexto">
                <TaskContext taskId={task.id} projectId={task.projectId} kind={task.kind} run={shown ?? null} view={view} files={files} title={task.title} onOpenResults={openResults} />
              </ErrorBoundary>
            }
          />,
          ctxSlot,
        )}
      {viewerOpen && shown && (
        <ErrorBoundary name="Visor">
          <Viewer runId={shown.id} taskId={id} creations={viewable} selected={pvSel} onSelect={setPvSel} onAsk={askFix} onAppend={appendQuiet} onClose={closeSide} />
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

/** Cuándo fue el intento: «11:02–14:14 · 3 h 12 min», o «desde 11:02» si sigue. */
function RunWhen({ run }: { run: Run }) {
  const start = run.startedAt ?? run.createdAt;
  if (!start) return null;
  const end = run.endedAt;
  const text = end ? `${hm(start)}–${hm(end)} · ${span(end - start)}` : `desde ${hm(start)}`;
  return (
    <span className="run-when mono" title={end ? `De ${new Date(start).toLocaleString()} a ${new Date(end).toLocaleString()}` : `Empezó ${new Date(start).toLocaleString()}`}>
      {text}
    </span>
  );
}
