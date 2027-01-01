/**
 * Lo que dijiste y lo que Pilas le puso antes. El primer mensaje de una conversación le llega al modelo con el objetivo del
 * proyecto y los datos de la tarea (work.rs › quick_start y compose_first_message; roadmap.rs › planning_message y
 * review_message). En la conversación se lee lo que pediste; lo demás queda a la mano, sin decirlo por ti.
 */
import { splitAttachments, withCount, type SentFile } from "./attachments.ts";

/** Cada dato que se le pasó, con su nombre. */
export type Lead = Array<[label: string, text: string]>;
/** Lo que se sabe de la tarea abierta: dice dónde acaba lo de Pilas y empieza lo tuyo. */
export type Facts = { notes?: string; name?: string; goal?: string };
/** Lo que mandas desde el celular llega con esta línea (telegram.rs › FROM_PHONE). */
const PHONE = /\n\n\(Desde Telegram\)(?=\n\n|$)/g;
export const offPhone = (raw: string) => raw.replace(PHONE, "");
const ASKS = ["Trabaja en esta tarea hasta que se cumpla «Hecho cuando».", "Trabaja en esta tarea."];

/** «Proyecto: Nombre — objetivo». El objetivo puede traer varios renglones: acaba donde dice el de ahora o, si ya cambió, en el primer renglón vacío. */
function projectOf(raw: string, { name, goal }: Facts): string | undefined {
  const lead = `Proyecto: ${name} — `, known = `${lead}${goal?.trim()}`;
  if (name && goal && raw.startsWith(`${known}\n`)) return known.slice(10);
  if (name && raw.startsWith(lead)) return /^Proyecto: ([\s\S]+?)(?=\nTarea: |\n\n)/.exec(raw)?.[1];
  return /^Proyecto: ([^\n]+)\n/.exec(raw)?.[1];
}

function split(raw: string, facts: Facts): { text: string; lead: Lead } {
  const plan = /^Planifiquemos juntos la ruta del proyecto «.+?».*?\.\n\n([\s\S]*)$/.exec(raw);
  if (plan) {
    const [want, rest] = [/\n\nLo que quiero lograr:\n([\s\S]*?)\n\nCómo trabajamos:/.exec(plan[1])?.[1], plan[1]];
    return { text: want ?? "Planifiquemos juntos la ruta.", lead: [["La ruta de hoy y cómo trabajar", rest]] };
  }
  if (raw.startsWith("Revisa la semana.\n\n")) return { text: "Revisa la semana.", lead: [["Lo que pasó en la semana", raw.slice(19)]] };
  const project = projectOf(raw, facts);
  const from = project === undefined ? 0 : 11 + project.length;
  const task = /^Tarea: ([^\n]+)(?:\nHecho cuando: ([\s\S]*?))?(?=\nNotas:\n|\n\n)/.exec(raw.slice(from));
  const of: Lead = project ? [["Proyecto", project]] : [];
  // Una conversación rápida: solo el proyecto con su objetivo.
  if (!task) return project?.includes(" — ") && raw[from] === "\n" ? { text: raw.slice(from + 1), lead: of } : { text: raw, lead: [] };
  let after = raw.slice(from + task[0].length);
  let kept: string | undefined;
  if (after.startsWith("\nNotas:\n")) {
    after = after.slice(8);
    const known = splitAttachments(facts.notes ?? "").text.trim();
    const ask = ASKS.find((a) => after.endsWith(`\n\n${a}`));
    const cut = known && after.startsWith(`${known}\n\n`) ? known.length : ask ? after.length - ask.length - 2 : -1;
    // Sin saber dónde acaban las notas, se quedan a la vista.
    if (cut >= 0) (kept = after.slice(0, cut)), (after = after.slice(cut));
  }
  const said = after.trim();
  const own = !ASKS.includes(said);
  const lead: Lead = [...(own ? [["Tarea", task[1]] as [string, string]] : []), ...(task[2] ? [["Hecho cuando", task[2]] as [string, string]] : []), ...(kept ? [["Notas", kept] as [string, string]] : []), ...of];
  return { text: own ? said : task[1], lead };
}

/** Un mensaje tuyo, listo para leerse: tu texto, lo que adjuntaste y lo que Pilas le agregó. */
export function saidOf(raw: string, facts: Facts = {}): { text: string; files: SentFile[]; lead: Lead; phone: boolean } {
  const a = splitAttachments(raw), text = offPhone(a.text);
  return { ...split(text, facts), files: a.files, phone: text !== a.text };
}

/** En un renglón (turnos plegados, el índice de ⌘F): «hola (+2 adjuntos)». */
export function saidShort(raw: string): string {
  const { text, files } = saidOf(raw);
  return withCount(text, files);
}
