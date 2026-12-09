/** Piezas pequeñas compartidas por las vistas: texto editable, avisos flotantes, estado, fechas. */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { planOf, RUN_STATE_LABEL, type Run, type Task } from "../work/api";

const ACTIVE: ReadonlySet<string> = new Set(["queued", "starting", "working", "waiting", "needs_you"]);

/**
 * Lo que dice una ejecución en una línea (Inicio, Proyecto): con plan y trabajando, el paso actual
 * («2/5 Correr las pruebas · editando policy.ts»); si no, lo que hace o su estado.
 */
export function runLine(run: Run): string {
  const active = ACTIVE.has(run.state);
  const plan = planOf(run);
  const doing = active ? (run.activity ?? RUN_STATE_LABEL[run.state]) : RUN_STATE_LABEL[run.state];
  if (plan && active && plan.done < plan.steps.length) {
    const step = `${plan.done + 1}/${plan.steps.length} ${plan.steps[plan.done]}`;
    return run.activity && run.activity !== "actualizando el plan" ? `${step} · ${run.activity}` : step;
  }
  return doing;
}

/** Tarea › Plan (F2.8): los pasos que publicó el agente, con el actual marcado mientras trabaja. */
export function PlanBlock({ run }: { run: Run | null }) {
  const plan = planOf(run);
  if (!run || !plan) return null;
  const active = ACTIVE.has(run.state);
  const n = plan.steps.length;
  return (
    <div className="plan">
      <div className="side-head">
        <h3>Plan</h3>
        <span className="muted">{plan.done >= n ? "completo" : `${plan.done} de ${n} hechos`}</span>
      </div>
      <ol className="plan-steps">
        {plan.steps.map((s, i) => {
          const state = i < plan.done ? "done" : i === plan.done && active ? "now" : "todo";
          return (
            <li key={i} className={`plan-step ${state}`} title={state === "now" ? "en este paso" : undefined}>
              <span className="plan-mark" aria-hidden>
                {state === "done" ? "✓" : state === "now" ? "◐" : "○"}
              </span>
              <span>{s}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

// ─────────────────────── Texto editable en línea ───────────────────────

/** Se ve como texto; al hacer clic se edita. Enter (o salir) guarda; Esc cancela. */
export function EditableText({
  value,
  placeholder,
  onSave,
  multiline = false,
  className = "",
  disabled = false,
  title,
}: {
  value: string;
  placeholder: string;
  onSave: (v: string) => void | Promise<unknown>;
  multiline?: boolean;
  className?: string;
  disabled?: boolean;
  title?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(value);
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!editing) setText(value);
  }, [value, editing]);
  useEffect(() => {
    if (editing) ref.current?.focus();
  }, [editing]);
  const commit = () => {
    setEditing(false);
    if (text.trim() !== value.trim()) void onSave(text.trim());
  };
  if (!editing) {
    return (
      <span
        className={`editable ${value ? "" : "is-empty"} ${disabled ? "disabled" : ""} ${className}`}
        title={disabled ? title : (title ?? "Clic para editar")}
        tabIndex={disabled ? -1 : 0}
        role="button"
        onClick={() => !disabled && setEditing(true)}
        onKeyDown={(e) => {
          if (!disabled && (e.key === "Enter" || e.key === "F2")) {
            e.preventDefault();
            setEditing(true);
          }
        }}
      >
        {value || placeholder}
      </span>
    );
  }
  const common = {
    ref,
    value: text,
    placeholder,
    className: `editable-input ${className}`,
    onChange: (e: { target: { value: string } }) => setText(e.target.value),
    onBlur: commit,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        setText(value);
        setEditing(false);
      } else if (e.key === "Enter" && (!multiline || e.ctrlKey)) {
        e.preventDefault();
        commit();
      }
    },
  };
  return multiline ? <textarea rows={4} {...common} /> : <input {...common} />;
}

// ─────────────────────── Avisos flotantes ───────────────────────

type Toast = { id: number; text: string; tone: "info" | "error"; action?: { label: string; run: () => void } };
let toasts: Toast[] = [];
let seq = 0;
const toastListeners = new Set<() => void>();
const emitToasts = () => toastListeners.forEach((l) => l());

/** Aviso breve arriba al centro (errores de acciones fuera del chat). Con `action`, un botón (y dura más). */
export function toast(text: string, tone: Toast["tone"] = "info", action?: Toast["action"]) {
  const id = ++seq;
  toasts = [...toasts, { id, text: text.replace(/^Error: /, ""), tone, action }].slice(-3);
  emitToasts();
  setTimeout(() => dismissToast(id), action ? 9000 : tone === "error" ? 7000 : 3500);
}

function dismissToast(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emitToasts();
}

export const toastError = (e: unknown) => toast(String(e), "error");

export function Toasts() {
  const list = useSyncExternalStore(
    (l) => {
      toastListeners.add(l);
      return () => {
        toastListeners.delete(l);
      };
    },
    () => toasts,
  );
  if (!list.length) return null;
  return (
    <div className="toasts" role="status">
      {list.map((t) => (
        <div key={t.id} className={`toast toast-${t.tone} ${t.action ? "has-action" : ""}`}>
          {t.text}
          {t.action && (
            <button
              className="toast-action"
              onClick={() => {
                dismissToast(t.id);
                t.action!.run();
              }}
            >
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

// ─────────────────────── Estado de tareas y ejecuciones ───────────────────────

/** Glifo de una tarea según su ejecución (si tiene) o su estado. */
export function taskGlyph(task: Task, run: Run | null): { glyph: string; cls: string; label: string } {
  if (run) {
    switch (run.state) {
      case "needs_you":
        return { glyph: "?", cls: "g-needs", label: "te necesita" };
      case "queued":
      case "starting":
      case "waiting":
        return { glyph: "○", cls: "g-wait", label: RUN_STATE_LABEL[run.state] };
      case "working":
        return { glyph: "●", cls: "g-work", label: "trabajando" };
      case "review":
        return { glyph: "✓", cls: "g-review", label: "en revisión" };
      case "failed":
        return { glyph: "!", cls: "g-fail", label: "falló" };
      case "stopped":
        return { glyph: "■", cls: "g-stop", label: "detenida" };
      default:
        break;
    }
  }
  switch (task.status) {
    case "done":
      return { glyph: "✔", cls: "g-done", label: "hecha" };
    case "archived":
      return { glyph: "–", cls: "g-done", label: "archivada" };
    case "review":
      return { glyph: "✓", cls: "g-review", label: "en revisión" };
    case "doing":
      return { glyph: "■", cls: "g-stop", label: "en curso" };
    default:
      return { glyph: "○", cls: "g-todo", label: task.status === "next" ? "siguiente" : "backlog" };
  }
}

export function Glyph({ task, run }: { task: Task; run: Run | null }) {
  const g = taskGlyph(task, run);
  return (
    <span className={`glyph ${g.cls}`} title={g.label} aria-label={g.label}>
      {g.glyph}
    </span>
  );
}

// ─────────────────────── Fechas ───────────────────────

/** "hace 3 min", "ayer", "12 dic". */
export function fmtAgo(ms: number | null | undefined): string {
  if (!ms) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "ahora";
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  if (s < 2 * 86400) return "ayer";
  return new Date(ms).toLocaleDateString("es-MX", { day: "numeric", month: "short" });
}

/** Duración corta desde `ms`: "45 s", "3 min", "1 h 5 min". */
export function fmtElapsed(ms: number | null | undefined): string {
  if (!ms) return "";
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** "AAAA-MM-DD" → "lun 15 dic"; y si ya venció. */
export function fmtDue(date: string, today: string): { text: string; late: boolean; isToday: boolean } {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(y, (m ?? 1) - 1, d ?? 1);
  return {
    text: dt.toLocaleDateString("es-MX", { weekday: "short", day: "numeric", month: "short" }),
    late: date < today,
    isToday: date === today,
  };
}

/** Re-render cada `ms` (relojes de "hace X"). */
export function useTick(ms: number, on = true) {
  const [, set] = useState(0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms, on]);
}

/** Sección con título en versalitas y contador. */
export function Section({ title, count, extra, children }: { title: string; count?: number; extra?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      <div className="section-head">
        <h2>
          {title}
          {count !== undefined && <span className="count">{count}</span>}
        </h2>
        {extra}
      </div>
      {children}
    </section>
  );
}
