/**
 * Elegir un día (docs/DESIGN.md › Datos): el valor en palabras («jue 24 dic»); al tocarlo, el mes con los atajos
 * de siempre (hoy, mañana, el lunes). Sustituye al `<input type="date">`, que en cada sistema se ve distinto y
 * vacío enseña una fecha que nadie puso. Teclado: flechas, Re Pág/Av Pág cambian de mes, Enter elige, Esc cierra.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "./Button";
import { addDays, addMonths, dayWord, fromIso, MONTHS, nextMonday, toIso, weeksOf } from "./calendar";
import { useLeave } from "./motion";
import { place } from "./place";

export function DateField({ value, onChange, label, placeholder = "Agregar", className }: { /** «AAAA-MM-DD»; vacío = sin fecha. */ value: string; onChange: (iso: string) => void; label: string; placeholder?: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const today = toIso(new Date());
  return (
    <span className={["datef", className].filter(Boolean).join(" ")}>
      <button ref={btn} type="button" className={`datef-btn${value ? "" : " is-empty"}`} aria-haspopup="dialog" aria-expanded={open} aria-label={`${label}: ${value ? dayWord(value, today) : "sin fecha"}`} onClick={() => setOpen((v) => !v)}>
        {value ? dayWord(value, today) : placeholder}
      </button>
      {open && (
        <Calendar
          value={value}
          today={today}
          label={label}
          onPick={(d) => {
            setOpen(false);
            btn.current?.focus();
            if (d !== value) onChange(d);
          }}
          onClose={(refocus) => {
            setOpen(false);
            if (refocus) btn.current?.focus();
          }}
        />
      )}
    </span>
  );
}

const STEP: Record<string, (d: string) => string> = {
  ArrowLeft: (d) => addDays(d, -1),
  ArrowRight: (d) => addDays(d, 1),
  ArrowUp: (d) => addDays(d, -7),
  ArrowDown: (d) => addDays(d, 7),
  PageUp: (d) => addMonths(d, -1),
  PageDown: (d) => addMonths(d, 1),
};

function Calendar({ value, today, label, onPick, onClose }: { value: string; today: string; label: string; onPick: (d: string) => void; onClose: (refocus: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  /** El día con el foco: de él sale qué mes se ve. */
  const [at, setAt] = useState(value || today);
  const keyed = useRef(true);
  useLayoutEffect(() => {
    if (box.current) place(box.current, true);
  }, []);
  useEffect(() => {
    if (keyed.current) box.current?.querySelector<HTMLButtonElement>(`[data-day="${at}"]`)?.focus({ preventScroll: true });
    keyed.current = false;
  }, [at]);
  const close = useRef(onClose);
  close.current = onClose;
  useLeave(box);
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (!box.current?.parentElement?.contains(e.target as Node)) close.current(false);
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, []);
  const d = fromIso(at);
  const quick: Array<[string, string]> = [["Hoy", today], ["Mañana", addDays(today, 1)], ["El lunes", nextMonday(today)]];
  return (
    <div
      ref={box}
      className="cal"
      role="dialog"
      aria-label={label}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose(true);
        } else if (STEP[e.key] && (e.target as HTMLElement).dataset.day) {
          e.preventDefault();
          keyed.current = true;
          setAt(STEP[e.key](at));
        }
      }}
    >
      <div className="cal-quick">
        {quick.map(([name, day]) => (
          <button key={name} type="button" className={value === day ? "is-on" : undefined} onClick={() => onPick(day)}>
            {name}
          </button>
        ))}
        {value && (
          <button type="button" onClick={() => onPick("")}>
            Quitar
          </button>
        )}
      </div>
      <div className="cal-head">
        <b aria-live="polite">
          {MONTHS[d.getMonth()]} {d.getFullYear()}
        </b>
        <IconButton icon="chevl" label="Mes anterior" onClick={() => setAt(addMonths(at, -1))} />
        <IconButton icon="chevr" label="Mes siguiente" onClick={() => setAt(addMonths(at, 1))} />
      </div>
      <div className="cal-grid">
        {["L", "M", "M", "J", "V", "S", "D"].map((x, i) => (
          <span key={i} aria-hidden="true">
            {x}
          </span>
        ))}
        {weeksOf(at)
          .flat()
          .map((day) => (
            <button
              key={day}
              type="button"
              data-day={day}
              tabIndex={day === at ? 0 : -1}
              className={[day.slice(0, 7) !== at.slice(0, 7) && "is-out", day === today && "is-today", day === value && "is-on"].filter(Boolean).join(" ") || undefined}
              aria-pressed={day === value}
              aria-label={dayWord(day, today)}
              onClick={() => onPick(day)}
            >
              {Number(day.slice(8))}
            </button>
          ))}
      </div>
    </div>
  );
}
