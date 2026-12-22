/**
 * Cuándo corre una rutina, dibujado (docs/DESIGN.md › Rutinas): los días como renglones, el día de 0 a 24 h, y una
 * tecla donde corre. Se arrastra para cambiar la hora, se toca un renglón para agregar o quitar el día, y la frase
 * de arriba se escribe sola. También al revés: se escribe la frase y el dibujo la sigue. Con el teclado: las
 * flechas mueven la hora (15 min; con Mayús, 5) y Supr la quita.
 */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Icon, IconButton, replay, Segmented, Select } from "../ui";
import type { SchedulePreview } from "../work/api";
import { addTime, clockOf, DAY_NAME, DEFAULTS, parseTime, phraseOf, planOf, runsOf, setTime, WEEK, type Plan } from "../work/schedule";
import { fmtWhen } from "../ui/work/time";

const DAY = 1440;
const pct = (min: number) => `${(min / DAY) * 100}%`;
const minutesOf = (ms: number) => new Date(ms).getHours() * 60 + new Date(ms).getMinutes();
const at = (min: number, more?: CSSProperties) => ({ "--x": pct(min), ...more }) as CSSProperties;

export function WhenEditor({ value, onChange, preview }: { value: string; onChange: (phrase: string) => void; /** Lo que entendió Rust de `value` (llega un instante después). */ preview: SchedulePreview | null }) {
  // Lo que se movió en el dibujo ya se sabe; lo que se escribe, lo dice Rust. Mientras llega, el dibujo de antes.
  const [drawn, setDrawn] = useState<{ phrase: string; plan: Plan | null }>({ phrase: "", plan: null });
  const read = preview?.cron && !preview.error ? planOf(preview.cron) : undefined;
  const plan = drawn.phrase === value ? drawn.plan : read === undefined ? drawn.plan : read;
  useEffect(() => {
    if (read !== undefined && drawn.phrase !== value) setDrawn({ phrase: value, plan: read });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview]);
  const draw = (p: Plan) => {
    const phrase = phraseOf(p);
    setDrawn({ phrase, plan: p });
    onChange(phrase);
  };
  const next = preview && !preview.error ? preview.next : [];
  const error = value.trim() ? preview?.error : null;
  return (
    <div className={`wh${error ? " is-stale" : ""}`}>
      <input className="wh-say" value={value} aria-label="Cuándo" spellCheck={false} placeholder="cada lunes a las 9" onChange={(e) => onChange(e.target.value)} />
      <div className="wh-bar">
        <Segmented
          label="Cada cuánto"
          value={(plan?.kind ?? "") as Plan["kind"]}
          onChange={(k) => draw(DEFAULTS[k])}
          options={[
            { value: "week", label: "Semana" },
            { value: "every", label: "Cada rato" },
            { value: "month", label: "Mes" },
          ]}
        />
        {plan && plan.kind !== "every" && <Times times={plan.times} onChange={(times) => draw({ ...plan, times })} />}
        {plan?.kind === "every" && <Every plan={plan} onChange={draw} />}
      </div>
      {plan && plan.kind !== "month" && <WeekGrid plan={plan} next={next[0]} onChange={draw} />}
      {plan?.kind === "month" && <MonthGrid plan={plan} next={next[0]} onChange={draw} />}
      <p className={`wh-next${error ? " is-err" : ""}`} role="status">
        {error ? (
          error
        ) : next.length > 0 ? (
          <>
            <Icon name="clock" small />
            <span>
              <b>{fmtWhen(next[0])}</b>
              {next.slice(1).map((t) => (
                <span key={t}>{fmtWhen(t)}</span>
              ))}
            </span>
          </>
        ) : null}
        {!error && preview?.hint && <em>{preview.hint}</em>}
      </p>
    </div>
  );
}

// ── Las horas, con números ────────────────────────────────────────────────────

function Times({ times, onChange }: { times: number[]; onChange: (t: number[]) => void }) {
  /** Una libre: la tarde si hay mañana, o la que sigue. */
  const free = [18, 13, 9, 21, ...Array.from({ length: 24 }, (_, i) => i)].map((h) => h * 60).find((t) => addTime(times, t).length > times.length);
  return (
    <span className="wh-times" role="group" aria-label="A qué hora">
      {times.map((t, i) => (
        <span key={i} className="wh-time">
          <TimeField value={t} onChange={(v) => onChange(setTime(times, i, v))} />
          {times.length > 1 && <IconButton icon="x" label={`Quitar las ${clockOf(t)}`} onClick={() => onChange(times.filter((_, k) => k !== i))} />}
        </span>
      ))}
      {free !== undefined && times.length < 6 && <IconButton icon="plus" label="Otra hora" onClick={() => onChange(addTime(times, free))} />}
    </span>
  );
}

/** Una hora que se escribe como sea («9», «930», «9 pm») o se mueve con ↑/↓. */
function TimeField({ value, onChange }: { value: number; onChange: (min: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  const commit = () => {
    if (text === null) return;
    const v = parseTime(text);
    if (v === null) replay(ref.current, "shake");
    else if (v !== value) onChange(v);
    setText(null);
  };
  return (
    <input
      ref={ref}
      className="well wh-clock"
      inputMode="numeric"
      aria-label="Hora"
      value={text ?? clockOf(value)}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        } else if (e.key === "Escape" && text !== null) {
          e.stopPropagation();
          setText(null);
        } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          setText(null);
          onChange((value + (e.key === "ArrowUp" ? 15 : -15) + DAY) % DAY);
        }
      }}
    />
  );
}

const STEPS = [15, 30, 60, 120, 180, 240, 360, 480, 720];
function Every({ plan, onChange }: { plan: Extract<Plan, { kind: "every" }>; onChange: (p: Plan) => void }) {
  const steps = STEPS.includes(plan.every) ? STEPS : [...STEPS, plan.every].sort((a, b) => a - b);
  const hours = Array.from({ length: 24 }, (_, i) => i);
  const word = (m: number) => (m % 60 ? `${m} minutos` : m === 60 ? "hora" : `${m / 60} horas`);
  return (
    <span className="wh-every">
      <Select size="sm" align="start" below ariaLabel="Cada cuánto" value={String(plan.every)} onChange={(v) => onChange({ ...plan, every: Number(v) })} options={steps.map((m) => ({ value: String(m), label: word(m) }))} />
      de
      <Select size="sm" align="start" below ariaLabel="Desde las" value={String(plan.from)} onChange={(v) => onChange({ ...plan, from: Number(v), to: Math.max(plan.to, Math.min(23, Number(v) + 1)) })} options={hours.slice(0, 23).map((h) => ({ value: String(h), label: `${h}:00` }))} />
      a
      <Select size="sm" align="start" below ariaLabel="Hasta las" value={String(plan.to)} onChange={(v) => onChange({ ...plan, to: Number(v) })} options={hours.filter((h) => h > plan.from).map((h) => ({ value: String(h), label: `${h}:00` }))} />
    </span>
  );
}

// ── La semana ─────────────────────────────────────────────────────────────────

type Drag = { i: number; times: number[] };

function WeekGrid({ plan, next, onChange }: { plan: Exclude<Plan, { kind: "month" }>; next?: number; onChange: (p: Plan) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  /** Soltar fuera de la tecla también cuenta como clic en su renglón: ese no agrega nada. */
  const dropped = useRef(0);
  /** Dónde está el cursor: ahí caería una hora nueva. */
  const [ghost, setGhost] = useState<{ day: number; min: number } | null>(null);
  const week = plan.kind === "week" ? plan : null;
  const runs = drag ? drag.times : runsOf(plan);
  // Muy juntas no caben las etiquetas: la hora se ve al pasar el cursor y en los números de arriba.
  const tight = runs.some((t, i) => i > 0 && t - runs[i - 1] < 105);
  const now = new Date();
  const nextDay = next === undefined ? -1 : new Date(next).getDay();
  const nextMin = next === undefined ? -1 : minutesOf(next);
  const soon = next !== undefined && next - Date.now() < 7 * 86_400_000;

  const minAt = (e: { clientX: number }, step: number) => {
    const r = box.current!.querySelector(".wk-track")!.getBoundingClientRect();
    return Math.max(0, Math.min(DAY - step, Math.round((((e.clientX - r.left) / r.width) * DAY) / step) * step));
  };
  const toggle = (day: number) => {
    const days = plan.days.includes(day) ? plan.days.filter((d) => d !== day) : [...plan.days, day];
    // Al menos un día: el último no se quita.
    if (!days.length) return replay(box.current, "shake");
    onChange({ ...plan, days });
  };
  const grab = (e: PointerEvent<HTMLElement>, i: number) => {
    if (!week || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.focus({ preventScroll: true });
    const from = week.times[i];
    const x0 = e.clientX;
    let now: Drag | null = null;
    const move = (ev: globalThis.PointerEvent) => {
      if (!now && Math.abs(ev.clientX - x0) < 3) return;
      const w = box.current!.querySelector(".wk-track")!.getBoundingClientRect().width;
      const min = Math.max(0, Math.min(DAY - 15, Math.round((from + ((ev.clientX - x0) / w) * DAY) / 15) * 15));
      const times = week.times.map((t, k) => (k === i ? min : Math.floor(t / 60) * 60 + (min % 60)));
      setDrag((now = { i, times }));
      // La frase y los números la siguen mientras se mueve.
      onChange({ ...week, times: setTime(week.times, i, min) });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDrag(null);
      if (now) dropped.current = performance.now();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };
  const keys = (e: KeyboardEvent, i: number) => {
    if (!week) return;
    const dir = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0;
    if (dir) {
      e.preventDefault();
      onChange({ ...week, times: setTime(week.times, i, (week.times[i] + dir * (e.shiftKey ? 5 : 15) + DAY) % DAY) });
    } else if ((e.key === "Delete" || e.key === "Backspace") && week.times.length > 1) {
      e.preventDefault();
      onChange({ ...week, times: week.times.filter((_, k) => k !== i) });
    }
  };
  const first = WEEK.find((d) => plan.days.includes(d));
  const showGhost = week && ghost && !drag && plan.days.includes(ghost.day) && week.times.length < 6 && !week.times.some((t) => Math.abs(t - ghost.min) < 75);
  const ghostAt = showGhost ? Math.floor(ghost.min / 60) * 60 + (week.times[0] % 60) : null;
  return (
    <div ref={box} className={`wk${tight ? " is-tight" : ""}${drag ? " is-dragging" : ""}${week ? "" : " is-every"}`} onPointerLeave={() => setGhost(null)}>
      {WEEK.map((day) => {
        const on = plan.days.includes(day);
        const today = now.getDay() === day;
        return (
          <div key={day} className={`wk-row${on ? " is-on" : ""}`}>
            <button type="button" className="wk-day" aria-pressed={on} title={on ? `Quitar el ${DAY_NAME[day]}` : `Agregar el ${DAY_NAME[day]}`} onClick={() => toggle(day)}>
              {DAY_NAME[day].slice(0, 3)}
            </button>
            <div
              className="wk-track"
              onPointerMove={(e) => !drag && setGhost({ day, min: minAt(e, 60) })}
              onClick={(e) => {
                if (performance.now() - dropped.current < 80) return;
                if (!on) toggle(day);
                else if (week && ghostAt !== null) {
                  onChange({ ...week, times: addTime(week.times, minAt(e, 60)) });
                  setGhost(null);
                }
              }}
            >
              {plan.kind === "every" && on && <i className="wk-win" style={at(plan.from * 60, { "--w": pct(Math.min(DAY, (plan.to + 1) * 60) - plan.from * 60) } as CSSProperties)} />}
              {today && <i className="wk-now" style={at(minutesOf(Date.now()))} title="Ahora" />}
              {on &&
                runs.map((t, i) => {
                  const isNext = soon && day === nextDay && t === nextMin;
                  if (!week) return <i key={t} className={`wk-tick${isNext ? " is-next" : ""}`} style={at(t)} title={clockOf(t)} />;
                  return (
                    <button
                      key={i}
                      type="button"
                      className={`wk-run${isNext ? " is-next" : ""}`}
                      style={at(t)}
                      // La hora es de todos los días: con el teclado basta llegar a la del primero.
                      tabIndex={day === first ? 0 : -1}
                      role="slider"
                      aria-label={`Hora ${i + 1}`}
                      aria-valuemin={0}
                      aria-valuemax={DAY - 1}
                      aria-valuenow={t}
                      aria-valuetext={clockOf(t)}
                      title={isNext ? `${clockOf(t)} · la siguiente` : clockOf(t)}
                      onPointerDown={(e) => grab(e, i)}
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => keys(e, i)}
                    >
                      {clockOf(t)}
                    </button>
                  );
                })}
              {on && ghostAt !== null && (
                <span className="wk-run is-ghost" style={at(ghostAt)} aria-hidden="true">
                  {clockOf(ghostAt)}
                </span>
              )}
              {!on && ghost?.day === day && runs.map((t) => (week ? <span key={t} className="wk-run is-ghost" style={at(t)} aria-hidden="true">{clockOf(t)}</span> : <i key={t} className="wk-tick is-ghost" style={at(t)} />))}
            </div>
          </div>
        );
      })}
      <div className="wk-axis" aria-hidden="true">
        {[0, 6, 12, 18, 24].map((h) => (
          <span key={h} style={at(h * 60)}>
            {h}
          </span>
        ))}
      </div>
    </div>
  );
}

// ── El mes ────────────────────────────────────────────────────────────────────

function MonthGrid({ plan, next, onChange }: { plan: Extract<Plan, { kind: "month" }>; next?: number; onChange: (p: Plan) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const days = plan.days === "last" ? [] : plan.days;
  const nextDay = next === undefined ? 0 : new Date(next).getDate();
  const toggle = (d: number) => {
    const to = days.includes(d) ? days.filter((x) => x !== d) : [...days, d].sort((a, b) => a - b);
    if (!to.length) return replay(box.current, "shake");
    onChange({ ...plan, days: to });
  };
  return (
    <div ref={box} className="mo" role="group" aria-label="Días del mes">
      {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
        <button key={d} type="button" aria-pressed={days.includes(d)} className={`${days.includes(d) ? "is-on" : ""}${days.includes(d) && d === nextDay ? " is-next" : ""}${d > 28 ? " is-rare" : ""}`} title={d > 28 ? "Los meses que no llegan a este día se saltan" : undefined} onClick={() => toggle(d)}>
          {d}
        </button>
      ))}
      <button type="button" aria-pressed={plan.days === "last"} className={`mo-last${plan.days === "last" ? " is-on" : ""}`} onClick={() => onChange({ ...plan, days: plan.days === "last" ? [1] : "last" })}>
        último día
      </button>
    </div>
  );
}

// ── En chico, para la lista ───────────────────────────────────────────────────

/** El horario de un vistazo: los siete días y a qué hora; lo que no se dibuja, en palabras. */
export function MiniWhen({ cron, text }: { cron: string; text: string }): ReactNode {
  const plan = planOf(cron);
  if (!plan) return <span className="mw">{text}</span>;
  if (plan.kind === "month") {
    const days = plan.days === "last" ? "último día" : `día ${plan.days.join(", ")}`;
    return (
      <span className="mw" title={text}>
        <b>{days}</b> {plan.times.map(clockOf).join(", ")}
      </span>
    );
  }
  const every = plan.kind === "every" && (plan.every % 60 ? `cada ${plan.every} min` : `cada ${plan.every / 60} h`);
  return (
    <span className="mw" title={text}>
      <span className="mw-days" aria-hidden="true">
        {WEEK.map((d) => (
          <i key={d} className={plan.days.includes(d) ? "is-on" : undefined}>
            {DAY_NAME[d][0].toUpperCase()}
          </i>
        ))}
      </span>
      {every || (plan.kind === "week" && plan.times.map(clockOf).join(", "))}
    </span>
  );
}
