/**
 * El horario de una rutina como se dibuja: del cron que entiende el motor a un plan (semana, cada rato o mes), y del
 * plan a la frase que se guarda. La frase la interpreta siempre Rust (schedule.rs); que las dos partes digan lo
 * mismo lo cuidan `scripts/ui/horario-test.ts` y `schedule::tests::lo_que_escribe_el_dibujo`, con la misma lista
 * (scripts/ui/horarios.json). Puro.
 */
/** 0 = domingo … 6 = sábado. Horas en minutos desde medianoche. */
export type Plan =
  | { kind: "week"; days: number[]; times: number[] }
  /** Cada `every` minutos, desde la hora `from` hasta la hora `to`. */
  | { kind: "every"; every: number; from: number; to: number; days: number[] }
  | { kind: "month"; days: number[] | "last"; times: number[] };

/** Lunes primero, como se dice. */
export const WEEK = [1, 2, 3, 4, 5, 6, 0];
export const DAY_NAME = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const ALL = [0, 1, 2, 3, 4, 5, 6];

export const DEFAULTS: { [K in Plan["kind"]]: Extract<Plan, { kind: K }> } = {
  week: { kind: "week", days: [1, 2, 3, 4, 5], times: [540] },
  every: { kind: "every", every: 120, from: 9, to: 18, days: [1, 2, 3, 4, 5] },
  month: { kind: "month", days: [1], times: [540] },
};

/** «8:00», como se dice en la frase (Rust la escribe igual). */
export const clockOf = (min: number) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}`;
/** «08:00»: la hora sola, con dos cifras como en el resto de Pilas. */
export const hourOf = (min: number) => clockOf(min).padStart(5, "0");

/** «9», «9:30», «930», «9pm», «21 h» → minutos; `null` si no es una hora. */
export function parseTime(text: string): number | null {
  const m = /^\s*(\d{1,2})(?:\s*[:.]\s*(\d{1,2})|(\d{2}))?\s*(am|pm|a\.?\s?m\.?|p\.?\s?m\.?|h|hrs?)?\s*$/i.exec(text);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? m[3] ?? 0);
  const half = m[4]?.[0].toLowerCase();
  if ((half === "p" || half === "a") && (h < 1 || h > 12)) return null;
  if (half === "p" && h < 12) h += 12;
  if (half === "a" && h === 12) h = 0;
  return h < 24 && min < 60 ? h * 60 + min : null;
}

/** Las horas de una rutina comparten minutos (así las corre el motor): cambiar una lleva a las demás. */
export function setTime(times: number[], i: number, min: number): number[] {
  const m = min % 60;
  return [...new Set(times.map((t, k) => (k === i ? min : Math.floor(t / 60) * 60 + m)))].sort((a, b) => a - b);
}
/** Agrega una hora con los minutos de las demás. */
export const addTime = (times: number[], min: number) => [...new Set([...times, Math.floor(min / 60) * 60 + (times[0] ?? 0) % 60])].sort((a, b) => a - b);

function expand(field: string, lo: number, hi: number): number[] | null {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const [a, b] = m[1] === "*" ? [lo, hi] : m[1].includes("-") ? m[1].split("-").map(Number) : [Number(m[1]), m[2] ? hi : Number(m[1])];
    for (let i = a; i <= b; i += Number(m[2] ?? 1)) out.add(i);
  }
  return [...out].sort((a, b) => a - b);
}
const LIST = /^\d+(,\d+)*$/;

/** `null`: un horario que no se dibuja («el primer lunes», «cada 3 días», un cron a mano). */
export function planOf(cron: string): Plan | null {
  const [m, h, dom, mon, dow] = cron.trim().split(/\s+/);
  if (!dow || mon !== "*") return null;
  const days = dow === "*" ? ALL : (expand(dow, 0, 6)?.map((d) => d % 7) ?? null);
  if (!days) return null;
  const fixed = LIST.test(h) && /^\d+$/.test(m);
  const times = fixed ? h.split(",").map((x) => Number(x) * 60 + Number(m)) : [];
  if (dom !== "*") {
    if (!fixed || dow !== "*") return null;
    if (dom === "L") return { kind: "month", days: "last", times };
    return LIST.test(dom) ? { kind: "month", days: dom.split(",").map(Number), times } : null;
  }
  if (fixed) return { kind: "week", days, times };
  const span = /^(?:\*|(\d+)-(\d+))(?:\/(\d+))?$/.exec(h);
  if (!span) return null;
  const [from, to] = span[1] ? [Number(span[1]), Number(span[2])] : [0, 23];
  const each = /^\*\/(\d+)$/.exec(m);
  if (each && !span[3]) return { kind: "every", every: Number(each[1]), from, to, days };
  return m === "0" ? { kind: "every", every: Number(span[3] ?? 1) * 60, from, to, days } : null;
}

const join = (l: string[]) => (l.length < 2 ? (l[0] ?? "") : `${l.slice(0, -1).join(", ")} y ${l[l.length - 1]}`);
function daysText(days: number[]): string {
  const d = [...days].sort((a, b) => a - b);
  const key = d.join();
  if (d.length === 7) return "todos los días";
  if (key === "0,6") return "sábados y domingos";
  if (d.length === 1) return `cada ${DAY_NAME[d[0]]}`;
  if (d.length > 2 && d[d.length - 1] - d[0] === d.length - 1) return `de ${DAY_NAME[d[0]]} a ${DAY_NAME[d[d.length - 1]]}`;
  return join(WEEK.filter((x) => d.includes(x)).map((x) => DAY_NAME[x]));
}
function timesText(times: number[]): string {
  if (times.length > 1) return `a las ${join(times.map(clockOf))}`;
  const t = times[0];
  return t === 0 ? "a medianoche" : t === 720 ? "a mediodía" : `a ${Math.floor(t / 60) === 1 ? "la" : "las"} ${clockOf(t)}`;
}

/** Las mismas palabras con las que Rust la repite. */
export function phraseOf(p: Plan): string {
  if (p.kind === "week") return `${daysText(p.days)} ${timesText(p.times)}`;
  if (p.kind === "month") {
    const days = p.days === "last" ? "el último día" : p.days.length === 1 ? `el día ${p.days[0]}` : `los días ${join([...p.days].sort((a, b) => a - b).map(String))}`;
    return `${days} de cada mes ${timesText(p.times)}`;
  }
  const what = p.every % 60 ? `cada ${p.every} minutos` : p.every === 60 ? "cada hora" : `cada ${p.every / 60} horas`;
  const win = p.from === 0 && p.to === 23 ? "" : ` de ${p.from}:00 a ${p.to}:00`;
  return `${what}${win}${p.days.length === 7 ? "" : `, ${daysText(p.days)}`}`;
}

/** A qué horas corre en un día que le toca (minutos). */
export function runsOf(p: Plan): number[] {
  if (p.kind !== "every") return p.times;
  const out: number[] = [];
  // En horas cuenta desde `from`; en minutos, en cada hora (y hasta que acaba la última).
  if (p.every % 60 === 0) for (let h = p.from; h <= p.to; h += p.every / 60) out.push(h * 60);
  else for (let h = p.from; h <= p.to; h++) for (let m = 0; m < 60; m += p.every) out.push(h * 60 + m);
  return out;
}
