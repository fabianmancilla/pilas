/**
 * Una vista por ejecución (docs/PLAN-PROYECTOS.md F1.6): el estado del chat de cada ejecución vive
 * aquí, fuera de React, y solo el componente que la muestra se suscribe. Con 1–4 ejecuciones
 * transmitiendo, solo la tarea abierta se vuelve a pintar con cada token.
 *
 * Eventos crudos: Rust solo los manda de ejecuciones *adjuntas*. Una vista se adjunta al abrirse y
 * sigue adjunta mientras su ejecución trabaja (para no perder el hilo); cuando ya no trabaja y nadie
 * la mira, se suelta y la próxima vez se recarga del archivo de sesión (sin arrancar Pi).
 */
import { useEffect, useSyncExternalStore } from "react";
import { initialState, reducer, type Action, type State } from "./store";
import { readSession, runAttach, runDetach, type AppEvent, type Run, type RunState } from "../work/api";

export const ACTIVE_STATES: ReadonlySet<RunState> = new Set(["queued", "starting", "working", "waiting", "needs_you"]);

class RunView {
  state: State = initialState;
  private listeners = new Set<() => void>();
  /** Recibe eventos crudos de Rust. */
  attached = false;
  /** La conversación está completa: se cargó del disco o se siguió desde el inicio. */
  fresh = false;
  /** Cuántas vistas la muestran ahora. */
  open = 0;
  /** Cuántos mensajes y pasos han terminado mientras está adjunta. */
  heard = 0;
  runState: RunState | null = null;
  cwd = "";

  constructor(readonly id: string) {}

  dispatch(a: Action) {
    const next = reducer(this.state, a);
    if (next === this.state) return;
    this.state = next;
    this.listeners.forEach((l) => l());
  }

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  };

  getSnapshot = () => this.state;

  /** Deja de recibir eventos si ya no trabaja y nadie la mira. */
  releaseIfIdle() {
    if (this.open > 0 || !this.attached || (this.runState && ACTIVE_STATES.has(this.runState))) return;
    this.attached = false;
    this.fresh = false;
    void runDetach(this.id).catch(() => undefined);
    resting = [...resting.filter((v) => v !== this), this];
    if (resting.length > KEEP) resting.shift()!.forget();
  }

  /** Suelta lo leído; si la abres otra vez, se lee de su archivo. */
  forget() {
    if (!this.attached) this.state = initialState;
  }
}

/** Volver a una de las últimas es inmediato; de las demás no se guarda nada (una larga ocupa más de 1 MB). */
const KEEP = 4;
let resting: RunView[] = [];

const views = new Map<string, RunView>();

function view(id: string): RunView {
  let v = views.get(id);
  if (!v) {
    v = new RunView(id);
    views.set(id, v);
  }
  return v;
}

/** Lee del disco lo que ya se dijo. */
const pull = (v: RunView, file: string, tries = 3) => {
  const heard = v.heard;
  void readSession(file)
    // Terminó algo mientras se leía: lo leído ya es viejo y lo borraría. Se lee otra vez.
    .then((s) => (v.heard !== heard && tries ? pull(v, file, tries - 1) : v.dispatch({ type: "hydrate", messages: s.messages, subagents: s.subagents })))
    .catch((e) => v.dispatch({ type: "lost", error: String(e) }));
};
/** «Reintentar», cuando no se pudo. */
export const reread = (run: Run) => run.sessionFile && pull(view(run.id), run.sessionFile);

/**
 * Una ejecución recién creada con `attach` (Ctrl+K, ▶ Ejecutar, otro intento): su vista nace
 * completa. Al continuar una conversación vieja, primero se carga lo anterior del disco.
 */
export function adoptStarted(run: Run, previousSession?: string | null) {
  const v = view(run.id);
  v.attached = true;
  v.fresh = true;
  v.runState = run.state;
  v.cwd = run.cwd;
  v.dispatch({ type: "runState", state: run.state });
  if (previousSession) pull(v, previousSession);
  else v.dispatch({ type: "read" });
}

/** Respuesta a un diálogo dada fuera del chat (Inicio): quitar su tarjeta. */
export function dialogAnswered(runId: string, dialogId: string) {
  views.get(runId)?.dispatch({ type: "dialogDone", id: dialogId });
}

/** Eventos del pool que tocan una ejecución (los llama work/store.ts). */
export function routeRunEvent(ev: AppEvent) {
  switch (ev.kind) {
    case "runEvent": {
      // Rust solo manda crudos de ejecuciones adjuntas: si no había vista, nace adjunta.
      const v = view(ev.runId);
      if (!v.attached) {
        v.attached = true;
        v.fresh = true;
        v.dispatch({ type: "read" });
      }
      if (ev.data.type === "message_end" || ev.data.type === "tool_execution_end") v.heard++;
      v.dispatch({ type: "bridge", ev: { kind: "event", data: ev.data } });
      return;
    }
    case "runStderr":
      views.get(ev.runId)?.dispatch({ type: "bridge", ev: { kind: "stderr", line: ev.line } });
      return;
    case "runProcess": {
      const v = views.get(ev.runId);
      if (!v) return;
      if (ev.alive) v.dispatch({ type: "bridge", ev: { kind: "started", pid: ev.pid, cwd: v.cwd } });
      // pool.rs avisa la salida ANTES de marcar la caída: si seguía activa, fue una caída.
      else v.dispatch({ type: "bridge", ev: { kind: "exited", code: ev.code, crashed: !!v.runState && ACTIVE_STATES.has(v.runState) } });
      return;
    }
    case "runChanged": {
      const v = views.get(ev.run.id);
      if (!v) return;
      const prev = v.runState;
      v.runState = ev.run.state;
      v.cwd = ev.run.cwd;
      v.dispatch({ type: "runState", state: ev.run.state });
      if (ev.run.state === "failed" && prev !== "failed") {
        v.dispatch({ type: "notice", text: `La ejecución falló: ${ev.run.error ?? "sin detalle"}`, tone: "error" });
      }
      v.releaseIfIdle();
      return;
    }
    default:
      return;
  }
}

const noSubscribe = () => () => undefined;
const noSnapshot = () => null;

/**
 * La tarea abierta muestra una ejecución: se adjunta, y si no estaba completa, carga la
 * conversación del archivo de sesión (también mientras el proceso trabaja: Pi escribe cada mensaje
 * al terminarlo).
 */
export function useRunView(run: Run | null): State | null {
  const v = run ? view(run.id) : null;
  const runId = run?.id;
  const sessionFile = run?.sessionFile ?? null;
  useEffect(() => {
    if (!v || !run) return;
    v.open++;
    v.runState = run.state;
    v.cwd = run.cwd;
    if (!v.attached) {
      v.attached = true;
      void runAttach(v.id).catch(() => undefined);
    }
    if (!v.fresh) {
      v.fresh = true;
      // Al volver a una conversación, lo que ya se veía se queda mientras se lee otra vez: vaciarla un instante parecía recarga.
      v.dispatch({ type: "clear", keep: !!sessionFile });
      v.dispatch({ type: "runState", state: run.state });
      if (sessionFile) pull(v, sessionFile);
      else v.dispatch({ type: "read" });
    }
    return () => {
      v.open--;
      v.releaseIfIdle();
    };
    // Solo al cambiar de ejecución (o cuando aparece su archivo de sesión).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, sessionFile]);
  return useSyncExternalStore(v ? v.subscribe : noSubscribe, v ? v.getSnapshot : noSnapshot);
}

/** Despacha una acción local a la vista de una ejecución (avisos, diálogos respondidos). */
export function dispatchTo(runId: string, a: Action) {
  views.get(runId)?.dispatch(a);
}
