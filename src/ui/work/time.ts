/**
 * Horas de la conversación (docs/UX-CONVERSACION.md §12): cada cosa que pasa lleva la hora del reloj,
 * no solo «hace 5 min». Puro, sin React.
 */

/** Pi guarda la hora como milisegundos o como texto ISO (según la entrada): siempre ms, o 0 si no hay. */
export function toMs(t: unknown): number {
  if (typeof t === "number" && Number.isFinite(t)) return t;
  if (typeof t === "string") {
    const v = Date.parse(t);
    return Number.isFinite(v) ? v : 0;
  }
  return 0;
}

const two = (n: number) => String(n).padStart(2, "0");

/** 14:05 */
export function hm(ms: number): string {
  const d = new Date(ms);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** 14:05:32 */
export function hms(ms: number): string {
  const d = new Date(ms);
  return `${hm(ms)}:${two(d.getSeconds())}`;
}

/** Mismo minuto del reloj (para no repetir la hora en el riel). */
export const sameMinute = (a: number, b: number) => Math.floor(a / 60_000) === Math.floor(b / 60_000);

export const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

const DAYS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

/** «Hoy · jueves 11 de diciembre», «Ayer · …», «lunes 8 de diciembre» (y el año si no es este). */
export function dayLabel(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const base = `${DAYS[d.getDay()]} ${d.getDate()} de ${MONTHS[d.getMonth()]}${d.getFullYear() !== new Date(now).getFullYear() ? ` de ${d.getFullYear()}` : ""}`;
  if (sameDay(ms, now)) return `Hoy · ${base}`;
  if (sameDay(ms, now - 86_400_000)) return `Ayer · ${base}`;
  return base[0].toUpperCase() + base.slice(1);
}

/** Duraciones largas en palabras: «45 s», «12 min», «1 h 55 min». */
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/** «hace 32 s», «hace 4 min». */
export const agoShort = (ms: number) => `hace ${span(ms)}`;

/** Un hueco así o más largo entre dos cosas de la conversación se marca («2 h después»). */
export const GAP_MS = 15 * 60_000;
