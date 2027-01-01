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

/** 1190 → «1,190». Dinero, líneas y conteos, siempre igual. */
export const num = (n: number, decimals = 0) => {
  const [int, dec] = n.toFixed(decimals).split(".");
  return int.replace(/\B(?=(\d{3})+$)/g, ",") + (dec ? `.${dec}` : "");
};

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

/** El año solo cuando el día se podría confundir: en otro año y a más de medio año de hoy («2 ene», no «2 ene 2027», el 30 de diciembre). */
const yearOf = (d: Date, now: number) => (d.getFullYear() !== new Date(now).getFullYear() && Math.abs(d.getTime() - now) > 183 * 86_400_000 ? d.getFullYear() : 0);

/** «Hoy · jueves 11 de diciembre», «Ayer · …», «lunes 8 de diciembre». */
export function dayLabel(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const base = `${DAYS[d.getDay()]} ${d.getDate()} de ${MONTHS[d.getMonth()]}${yearOf(d, now) ? ` de ${d.getFullYear()}` : ""}`;
  if (sameDay(ms, now)) return `Hoy · ${base}`;
  if (sameDay(ms, now - 86_400_000)) return `Ayer · ${base}`;
  return base[0].toUpperCase() + base.slice(1);
}

/** «16 dic». */
export function dayShort(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}${yearOf(d, now) ? ` ${d.getFullYear()}` : ""}`;
}

/** La hora; si no es de hoy, con su fecha: «14:05», «16 dic, 14:05». */
export const whenAt = (ms: number, now = Date.now()) => (sameDay(ms, now) ? hm(ms) : `${dayShort(ms, now)}, ${hm(ms)}`);

/** Lo mismo dentro de una frase: «a las 14:05», «el 16 dic a las 14:05». */
export const atTime = (ms: number, now = Date.now()) => (sameDay(ms, now) ? `a las ${hm(ms)}` : `el ${dayShort(ms, now)} a las ${hm(ms)}`);

/** De cuándo a cuándo: «14:05–15:30», «16 dic, 14:05–15:30», «17 dic, 13:50 → 21 dic, 15:48». */
export function whenRange(a: number, b: number, now = Date.now()): string {
  if (sameMinute(a, b)) return whenAt(a, now);
  if (sameDay(a, b)) return `${whenAt(a, now)}–${hm(b)}`;
  return `${dayShort(a, now)}, ${hm(a)} → ${sameDay(b, now) ? "hoy" : dayShort(b, now)}, ${hm(b)}`;
}

/** Lo que viene o pasó, contado desde hoy: «hoy 08:00», «mañana 09:30», «jue 24 dic 08:00». */
export function fmtWhen(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const noon = (t: number) => new Date(t).setHours(12, 0, 0, 0);
  const diff = Math.round((noon(ms) - noon(now)) / 86_400_000);
  const day = diff === 0 ? "hoy" : diff === 1 ? "mañana" : diff === -1 ? "ayer" : `${DAYS[d.getDay()].slice(0, 3)} ${dayShort(ms, now)}`;
  return `${day} ${hm(ms)}`;
}

/** Duraciones largas en palabras: «45 s», «12 min», «1 h 55 min», «4 d 2 h». */
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h >= 24) return h % 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${h / 24} d`;
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/** «hace 32 s», «hace 4 min». */
export const agoShort = (ms: number) => `hace ${span(ms)}`;

/** Un hueco así o más largo entre dos cosas de la conversación se marca («2 h después»). */
export const GAP_MS = 15 * 60_000;

/** Reloj de la línea de estado: 0:42, 12:05, 1:02:10. */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}
