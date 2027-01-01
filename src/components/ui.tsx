/** Piezas pequeñas compartidas por las vistas: texto editable, avisos flotantes, estado, fechas. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { planOf, RUN_STATE_LABEL, type Run, type Task } from "../work/api";
import { progressOf } from "../work/menu";
import { Filo, FILO_OF, notify, StateIcon, ViewSection, type TaskState } from "../ui";
import { modKey } from "../ui/keys";
import { dayShort, sameDay } from "../ui/work/time";
import { plain } from "../ui/work/describe";

const ACTIVE: ReadonlySet<string> = new Set(["queued", "starting", "working", "waiting", "needs_you"]);

/**
 * Lo que dice una ejecución en una línea (Inicio, Proyecto): con plan y trabajando, el paso actual
 * («2/5 Correr las pruebas · editando policy.ts»); si no, lo que hace o su estado (terminada pero con
 * algo de fondo vivo: «Para revisar · 1 proceso en segundo plano»).
 */
export function runLine(run: Run, asks = false): string {
  const says = run.activity && plain(run.activity);
  const active = ACTIVE.has(run.state);
  const plan = planOf(run);
  const doing = active ? (says ?? RUN_STATE_LABEL[run.state]) : RUN_STATE_LABEL[asks ? "needs_you" : run.state];
  if (plan && active && plan.done < plan.steps.length) {
    const step = `${plan.done + 1}/${plan.steps.length} ${plan.steps[plan.done]}`;
    return says && says !== "actualizando el plan" ? `${step} · ${says}` : step;
  }
  // Sin turno, la única actividad que queda es lo de fondo vivo («1 proceso en segundo plano»; runs.rs).
  return !active && says ? `${doing} · ${says}` : doing;
}

// ─────────────────────── Texto editable en línea ───────────────────────

/** Se ve como texto; al hacer clic se edita. Enter (o salir) guarda; Esc cancela. Si no se pudo guardar, lo dice con «Reintentar» y
 *  al abrirlo otra vez ahí sigue lo que escribiste. */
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
  /** Que truene si no se guardó: aquí se avisa. */
  onSave: (v: string) => void | Promise<unknown>;
  multiline?: boolean;
  className?: string;
  disabled?: boolean;
  title?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(value);
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  /** Lo que decía al abrirlo: si no lo tocaste y cambió por fuera, salir no escribe encima. */
  const opened = useRef(value);
  useEffect(() => {
    if (!editing) setText((opened.current = value));
  }, [value, editing]);
  useEffect(() => {
    if (editing) ref.current?.focus();
  }, [editing]);
  const save = (v: string) =>
    void Promise.resolve(onSave(v)).catch((e) => {
      setText(v);
      toast(String(e), "error", { label: "Reintentar", run: () => save(v) });
    });
  const commit = () => {
    setEditing(false);
    if (text.trim() !== opened.current.trim() && text.trim() !== value.trim()) save(text.trim());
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
      } else if (e.key === "Enter" && (!multiline || modKey(e))) {
        e.preventDefault();
        commit();
      }
    },
  };
  return multiline ? <textarea rows={4} {...common} /> : <input {...common} />;
}

// ─────────────────────── Avisos flotantes ───────────────────────

/** Aviso breve (errores de acciones fuera del chat). Con `action`, un botón (y dura más). Los pinta el
 *  sistema de diseño (src/ui/toast.tsx), que también da «Deshacer». */
export function toast(text: string, tone: "info" | "error" = "info", action?: { label: string; run: () => void }) {
  notify(text, { tone, action });
}

export const toastError = (e: unknown) => toast(String(e), "error");

const going = new Set<string>();
/** Una a la vez: un segundo clic mientras la primera va en camino no la repite. */
export async function once(key: string, run: () => Promise<unknown>) {
  if (going.has(key)) return;
  going.add(key);
  try {
    await run();
  } finally {
    going.delete(key);
  }
}

// ─────────────────────── Estado de tareas y ejecuciones ───────────────────────

/** El estado de una tarea en el vocabulario del sistema (StateIcon): su ejecución, si tiene, o su estado. `asks`: entregó preguntando
 *  (work/needs.ts › useAsks). */
export function taskState(task: Task, run: Run | null, asks = false): { st: TaskState; label: string } {
  if (run) {
    switch (run.state) {
      case "needs_you":
        return { st: "need", label: "tu turno" };
      case "queued":
      case "waiting":
        return { st: "queued", label: RUN_STATE_LABEL[run.state] };
      case "starting":
      case "working":
        return { st: "working", label: "trabajando" };
      case "review":
        return asks ? { st: "need", label: "tu turno" } : { st: "review", label: "entregada" };
      case "failed":
        return { st: "fail", label: "falló" };
      case "stopped":
        return { st: "stopped", label: "detenida" };
      default:
        break;
    }
  }
  switch (task.status) {
    case "done":
      return { st: "done", label: "cerrada" };
    case "archived":
      return { st: "archived", label: "archivada" };
    case "review":
      return { st: "review", label: "entregada" };
    case "doing":
      return { st: "doing", label: "en curso" };
    case "next":
      return { st: "next", label: "siguiente" };
    default:
      return { st: "todo", label: "backlog" };
  }
}

/** El estado en una lista de conversaciones: el filo. `plan` (la ruta): también dice siguiente, hecha, detenida… */
export function Glyph({ task, run, plan, asks }: { task: Task; run: Run | null; plan?: boolean; asks?: boolean }) {
  const g = taskState(task, run, asks);
  return plan ? <StateIcon st={g.st} label={g.label} /> : <Filo st={FILO_OF[g.st]} k={progressOf(run)} label={g.label} />;
}

// ─────────────────────── Fechas ───────────────────────

/** "3 min", "ayer", "12 dic". */
export function fmtAgo(ms: number | null | undefined): string {
  if (!ms) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "ahora";
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  if (sameDay(ms, Date.now() - 86_400_000)) return "ayer";
  return dayShort(ms);
}

/** Lo mismo dentro de una frase: «revisada hace 3 min», «ayer», «el 12 dic». */
export function fmtSince(ms: number | null | undefined): string {
  const a = fmtAgo(ms);
  return a === "ahora" ? "hace un momento" : /^\d+ (min|h)$/.test(a) ? `hace ${a}` : /^\d/.test(a) ? `el ${a}` : a;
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

/** "AAAA-MM-DD" → "lun 15 dic" (con su año si es lejano); y si ya venció. */
export function fmtDue(date: string, today: string): { text: string; late: boolean; isToday: boolean } {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(y, (m ?? 1) - 1, d ?? 1);
  return {
    text: `${dt.toLocaleDateString("es-MX", { weekday: "short" })} ${dayShort(+dt)}`,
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
/** Un grupo con rótulo: el `ViewSection` del sistema (ui/View.tsx) con el nombre de siempre; `.section`
 *  solo separa uno del siguiente. */
export function Section({ title, count, extra, children }: { title: string; count?: number; extra?: ReactNode; children: ReactNode }) {
  return (
    <ViewSection className="section" title={title} count={count} end={extra}>
      {children}
    </ViewSection>
  );
}
