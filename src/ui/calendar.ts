/** Fechas de calendario («2026-12-24», sin hora) para elegir un día. Puro: `node scripts/ui/calendario-test.ts`. */
const two = (n: number) => String(n).padStart(2, "0");
const DAYS = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
export const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

export const toIso = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
/** A mediodía: un cambio de horario no la mueve de día. */
export function fromIso(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d, 12);
}
export function addDays(iso: string, n: number): string {
  const d = fromIso(iso);
  d.setDate(d.getDate() + n);
  return toIso(d);
}
/** Otro mes, el mismo día (o el último, si ese mes no llega: 31 ene → 28 feb). */
export function addMonths(iso: string, n: number): string {
  const d = fromIso(iso);
  const first = new Date(d.getFullYear(), d.getMonth() + n, 1, 12);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  first.setDate(Math.min(d.getDate(), last));
  return toIso(first);
}
export const nextMonday = (iso: string) => addDays(iso, ((8 - fromIso(iso).getDay()) % 7) || 7);

/** Las semanas que cubren el mes de `iso`, de lunes a domingo (con los días de los meses vecinos). */
export function weeksOf(iso: string): string[][] {
  const first = `${iso.slice(0, 7)}-01`;
  const start = addDays(first, -((fromIso(first).getDay() + 6) % 7));
  const out: string[][] = [];
  for (let i = 0; i === 0 || addDays(start, i).slice(0, 7) === iso.slice(0, 7); i += 7) out.push(Array.from({ length: 7 }, (_, d) => addDays(start, i + d)));
  return out;
}

/** «hoy», «mañana», «ayer», «jue 24 dic» (y el año si no es este). */
export function dayWord(iso: string, today: string): string {
  if (iso === today) return "hoy";
  if (iso === addDays(today, 1)) return "mañana";
  if (iso === addDays(today, -1)) return "ayer";
  const d = fromIso(iso);
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}${iso.slice(0, 4) === today.slice(0, 4) ? "" : ` ${d.getFullYear()}`}`;
}
