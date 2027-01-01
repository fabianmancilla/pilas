/**
 * Cambio de modelo a media conversación: lo que Claude Code o Codex no vieron, contado en texto.
 *
 * Pi lee completo el archivo de la conversación. Claude Code y Codex guardan la suya aparte y ahí solo están sus
 * propios turnos: al volver a ellos hay que contarles lo que hizo el otro modelo, y la primera vez, todo.
 *
 * Lo que pediste y la respuesta final de cada mensaje van siempre que quepan; si no, pierden detalle primero los
 * mensajes más viejos, y se dice.
 *
 * Y lo que escribiste y nunca les llegó (lo detuviste o corregiste antes, o no arrancaron): en la conversación ya está, en su
 * lugar, así que va delante de lo siguiente que se les mande. El trabajador lo lleva en `unread`; si el turno cierra con algo
 * ahí, la sesión dice cuántos de tus últimos mensajes son (`pilas-unread`), para el proceso que la retome.
 */
type Message = { role?: string; content?: unknown; provider?: string; model?: string; toolCallId?: string; isError?: boolean };
/** `steps`, en orden; la respuesta final es su último texto. */
type Turn = { asked: string; steps: { tool: boolean; text: string }[] };

/** Unos 17 mil tokens. */
const LIMIT = 60_000;
const ASKED = 6_000;
const ANSWER = 8_000;

const blocks = (m: Message): any[] => (Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }]);
const said = (m: Message) => blocks(m).filter((b) => b?.type === "text").map((b) => b.text ?? "").join("");
const textOf = (m: Message) => said(m).trim();
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n).trimEnd()}… (recortado)` : s);
const line = (s: string, n: number) => cut(s.replace(/\s+/g, " ").trim(), n);
/** Que nada de lo dicho pueda cerrar el bloque antes de tiempo. */
const inside = (s: string) => s.replace(/<(\/?)(conversacion|mientras-tanto)>/gi, "‹$1$2›");

function turnsOf(messages: Message[]): Turn[] {
  const turns: Turn[] = [];
  for (const m of messages) {
    const text = textOf(m);
    if (m.role === "user") {
      if (text.startsWith("/pilas-")) continue;
      turns.push({ asked: text || "(solo una imagen)", steps: [] });
    } else if (m.role === "assistant") {
      if (!turns.length) turns.push({ asked: "", steps: [] });
      const t = turns[turns.length - 1];
      if (text) t.steps.push({ tool: false, text });
      for (const b of blocks(m)) if (b?.type === "toolCall") t.steps.push({ tool: true, text: `${b.name} ${JSON.stringify(b.arguments ?? {})}` });
    }
  }
  return turns;
}

/** `detail`: 3 = con sus pasos · 2 = lo pedido y la respuesta · 1 = una línea de cada uno. */
function tell(t: Turn, detail: number): string {
  const out: string[] = [];
  if (t.asked) out.push(`Usuario: ${detail > 1 ? cut(t.asked, ASKED) : line(t.asked, 300)}`);
  const answer = t.steps.findLast((s) => !s.tool);
  for (const s of t.steps) {
    if (s === answer) out.push(`Asistente: ${detail > 1 ? cut(s.text, ANSWER) : line(s.text, 300)}`);
    else if (detail > 2) out.push(s.tool ? `(usó ${line(s.text, 160)})` : `Asistente: ${line(s.text, 400)}`);
  }
  return out.join("\n");
}

/** Los archivos que escribió o editó y no fallaron. Lo que haya cambiado con comandos no se puede saber de aquí. */
export function filesOf(messages: Message[]): string[] {
  const failed = new Set(messages.filter((m) => m.role === "toolResult" && m.isError).map((m) => m.toolCallId));
  const calls = messages.filter((m) => m.role === "assistant").flatMap(blocks).filter((b) => b?.type === "toolCall" && /^(write|edit)$/i.test(b.name) && !failed.has(b.id));
  return [...new Set(calls.map((b) => String(b.arguments?.path ?? b.arguments?.file_path ?? "")).filter(Boolean))];
}

/** Lo dicho, en orden y dentro de `limit`. `short`: algo va resumido o falta. */
export function digest(messages: Message[], limit = LIMIT): { text: string; short: boolean } {
  const turns = turnsOf(messages);
  const detail = turns.map(() => 3);
  const size = () => turns.reduce((n, t, i) => n + tell(t, detail[i]).length + 1, 0);
  for (let level = 2; level > 0 && size() > limit; level--) {
    for (let i = 0; i < turns.length && size() > limit; i++) detail[i] = level;
  }
  const told = turns.map((t, i) => tell(t, detail[i])).join("\n");
  return told.length > limit ? { text: `…${told.slice(-limit)}`, short: true } : { text: told, short: detail.some((d) => d < 3) };
}

/**
 * El mensaje `text` con lo que falta contar delante. `seen`: cuántos de `messages` ya tiene en su propia
 * conversación. `own`: su proveedor, si tiene conversación propia (entonces solo falta contar lo que contestó
 * otro). Sin nada que contar, `text` tal cual.
 */
export function relay(messages: Message[], seen: number, own: string | undefined, text: string, limit = LIMIT): string {
  const missed = messages.slice(seen);
  const others = missed.filter((m) => m.role === "assistant" && (!own || m.provider !== own));
  const told = digest(missed, limit);
  if ((own && !others.length) || !told.text) return text;
  const models = [...new Set(others.flatMap((m) => (m.model ? [m.model] : [])))].join(", ");
  const files = filesOf(missed);
  const tag = seen ? "mientras-tanto" : "conversacion";
  return [
    seen
      ? `Desde tu última respuesta, esta conversación la siguió otro modelo${models ? ` (${models})` : ""}, en la misma carpeta. Esto pasó:`
      : "Esta conversación la venía haciendo otro modelo; así va:",
    `<${tag}>\n${inside(told.text)}\n</${tag}>`,
    ...(told.short ? ["Por espacio, lo más viejo va resumido o falta: si necesitas algo de ahí, pregúntalo."] : []),
    ...(files.length ? [`Archivos que escribió o editó: ${files.slice(0, 40).join(", ")}${files.length > 40 ? ` y ${files.length - 40} más` : ""}. Pudo cambiar otros con comandos: vuelve a leer lo que vayas a tocar.`] : []),
    "",
    `Ahora sigue tú:\n${text}`,
  ].join("\n");
}

/** Lo que le toca leer: `unread` junto, como Rust junta la fila, con sus imágenes; delante, lo que hizo otro modelo. */
export function toRead(messages: Message[], unread: Message[], seen: number, own: string | undefined) {
  const same = (m: Message) => JSON.stringify(m.content);
  const once = unread.filter((m, i) => !unread.slice(i + 1).some((x) => same(x) === same(m))); // si volviste a mandar lo mismo, va una vez: la última
  const asked = once.map(said).join("\n\n");
  const text = relay(messages.filter((m) => !unread.includes(m)), seen, own, asked);
  return { asked, text, images: once.flatMap(blocks).filter((b) => b?.type === "image") };
}

/** Ya recibió `last` y lo de antes: el programa dijo algo después de que se lo mandaron. */
export function received(unread: Message[], last: Message | undefined, append: (customType: string, data: Record<string, unknown>) => void) {
  if (unread.splice(0, unread.indexOf(last!) + 1).length) append("pilas-unread", { last: unread.length });
}

/** Al retomar la conversación: lo que no recibió. Si después contestó otro modelo, ese ya lo leyó. */
export function unreadIn(chain: { customType?: string; data?: any; message?: any }[], own: string): Message[] {
  const i = chain.findLastIndex((e) => e.customType === "pilas-unread");
  const n = chain[i]?.data?.last;
  if (!n || chain.slice(i).some(({ message: m }) => m?.role === "assistant" && m.provider !== own)) return [];
  return chain.slice(0, i).flatMap(({ message: m }) => (m?.role === "user" ? [m] : [])).slice(-n);
}

const author = (m: Message) => `${m.provider}/${m.model}`;
const named = (a: string) => (a.startsWith("claude-code/") ? `Claude Code (${a.slice(12)})` : a.startsWith("codex-cli/") ? `Codex (${a.slice(10)})` : a.slice(a.indexOf("/") + 1));

/**
 * Para los modelos que leen el archivo completo (Pi): ahí todas las respuestas parecen suyas. Donde cambió quién
 * contesta, tu mensaje lleva una nota (con GLM, decir quién hizo cada cambio: 0 de 5 sin ella, 5 de 5 con ella).
 * Solo depende de lo ya dicho y de `current` («proveedor/modelo», quien
 * contesta ahora): entre una llamada y otra no cambia nada de lo que el modelo ya leyó.
 */
export function markAuthors<T extends Message>(messages: T[], current: string): { messages: T[]; marked: number } {
  const wrote = (m: T) => m.role === "assistant" && !!m.provider && blocks(m).length > 0;
  let marked = 0;
  let before = "";
  const out = messages.map((m, i) => {
    if (wrote(m)) before = author(m);
    if (m.role !== "user" || !before) return m;
    const next = messages.slice(i + 1).find((x) => wrote(x) || x.role === "user");
    // Sin respuesta (la detuviste o falló) no hay a quién nombrar, salvo en el último, que contesta `current`.
    const after = next ? (wrote(next) ? author(next) : before) : current;
    if (after === before) return m;
    marked++;
    const who = (a: string, you: string, other: string) => (a === current ? you : `${other} otro modelo, ${named(a)}`);
    const note = `[Nota de Pilas: lo anterior ${who(before, "lo contestaste tú", "lo contestó")}. Desde aquí ${who(after, "contestas tú", "contestó")}.]`;
    return { ...m, content: [{ type: "text", text: note }, ...blocks(m)] };
  });
  return marked ? { messages: out, marked } : { messages, marked: 0 };
}

/** Lo que pesa pedirle a un modelo que resuma esto (Pi recorta cada resultado a 2,000 letras). */
export const summaryChars = (messages: Message[]) =>
  messages.reduce((n, m) => n + blocks(m).reduce((k, b) => k + (b?.type === "text" ? Math.min(b.text?.length ?? 0, m.role === "toolResult" ? 2_000 : Infinity) : b?.type === "toolCall" ? JSON.stringify(b.arguments ?? {}).length + 40 : 0), 0), 0);
