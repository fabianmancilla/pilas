/**
 * Avisos de abajo (docs/UX-INICIO-Y-NAVEGACION.md §4.7): un texto breve, a veces con una acción o con
 * «Deshacer» (5 s, también Ctrl+Z). Una línea abajo muestra cuánto queda; con el ratón encima se pausa.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import { followBack, isField } from "./focus";
import { Over } from "./Over";
import { useFlip } from "./motion";

export type ToastTone = "info" | "error";
export type ToastAction = { label: string; run: () => void };
type Item = {
  id: number;
  text: string;
  tone: ToastTone;
  action?: ToastAction;
  undo?: () => void;
  ms: number;
  left: number;
  t0: number;
  paused: boolean;
};

let items: Item[] = [];
let seq = 0;
const timers = new Map<number, number>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function arm(t: Item, ms: number) {
  clearTimeout(timers.get(t.id));
  timers.set(t.id, window.setTimeout(() => dismissToast(t.id), ms));
}

/** Muestra un aviso. `undo` agrega «Deshacer» (5 s y Ctrl+Z); `action`, un botón (9 s). */
export function notify(text: string, opts: { tone?: ToastTone; action?: ToastAction; undo?: () => void; ms?: number } = {}): number {
  const id = ++seq;
  const tone = opts.tone ?? "info";
  const ms = opts.ms ?? (opts.undo ? 5000 : opts.action ? 9000 : tone === "error" ? 7000 : 3500);
  const t: Item = { id, text: text.replace(/^Error: /, ""), tone, action: opts.action, undo: opts.undo, ms, left: ms, t0: performance.now(), paused: false };
  const dropped = items.slice(0, Math.max(0, items.length - 2));
  dropped.forEach((d) => clearTimeout(timers.get(d.id)));
  items = [...items.slice(-2), t];
  arm(t, ms);
  emit();
  return id;
}

export function dismissToast(id: number) {
  clearTimeout(timers.get(id));
  timers.delete(id);
  if (!items.some((t) => t.id === id)) return;
  items = items.filter((t) => t.id !== id);
  emit();
}

/** Ctrl+Z: el «Deshacer» más reciente que siga en pantalla. */
export function undoLast(): boolean {
  const t = [...items].reverse().find((x) => x.undo);
  if (!t) return false;
  dismissToast(t.id);
  t.undo!();
  if (document.activeElement === document.body || document.activeElement?.closest("[data-row]")) followBack(document.activeElement);
  return true;
}

function pause(id: number, on: boolean) {
  items = items.map((t) => {
    if (t.id !== id || t.paused === on) return t;
    if (on) {
      clearTimeout(timers.get(id));
      return { ...t, paused: true, left: t.left - (performance.now() - t.t0) };
    }
    const next = { ...t, paused: false, t0: performance.now() };
    arm(next, Math.max(600, t.left));
    return next;
  });
  emit();
}

/** Escribes ahí: ⌘Z es de tu texto. En una caja vacía, donde empieza el cursor, no hay qué deshacer. */
const writing = (el: EventTarget | null) => isField(el) && (el as HTMLInputElement).value !== "";

/** Lo que tenía el foco antes de pasar a los avisos. */
let entered: Element | null = null;

/** Un aviso: llega desde su orilla y, al irse, se apaga ahí mismo mientras los demás ocupan su lugar. */
function Toast({ t }: { t: Item }) {
  return (
    <div
      data-flip={t.id}
      className={`toast toast--${t.tone}${t.paused ? " paused" : ""}`}
      style={{ "--toast-ms": `${t.ms}ms` } as React.CSSProperties}
      onPointerEnter={() => pause(t.id, true)}
      onPointerLeave={() => pause(t.id, false)}
      onFocus={() => pause(t.id, true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && pause(t.id, false)}
    >
      <span>{t.text}</span>
      {t.undo && (
        <button
          type="button"
          className="toast-act"
          data-kbd="Ctrl Z"
          title="Deshacer"
          onClick={(e) => {
            const keyed = !e.detail;
            dismissToast(t.id);
            t.undo!();
            if (keyed) followBack(entered);
          }}
        >
          Deshacer
        </button>
      )}
      {t.action && (
        <button
          type="button"
          className="toast-act"
          onClick={() => {
            dismissToast(t.id);
            t.action!.run();
          }}
        >
          {t.action.label}
        </button>
      )}
    </div>
  );
}

export function ToastHost() {
  const list = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => items,
  );
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z" && !writing(e.target) && undoLast()) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const box = useRef<HTMLDivElement>(null);
  useFlip(box, [list.map((t) => t.id).join()], { own: true });
  // La región está siempre, aunque vacía: un lector de pantalla solo avisa de lo que llega a una que ya existía.
  return (
    <Over>
      <div ref={box} className="toasts" role="status" aria-live="polite" onFocus={(e) => !e.currentTarget.contains(e.relatedTarget) && (entered = e.relatedTarget)}>
        {list.map((t) => (
          <Toast key={t.id} t={t} />
        ))}
      </div>
    </Over>
  );
}
