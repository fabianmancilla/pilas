/**
 * Piezas del chat de una tarea: mensajes, herramientas, diálogos, permisos, subagentes y lo que
 * recordó el último turno. La memoria, los skills y las retrospectivas completas viven en
 * Memoria (views/Memory.tsx) y Skills (views/Skills.tsx).
 */
import { SentAttachments } from "./Attachments";
import { FileCards, useVisor } from "../ui/work/Visor";
import { mentionsInCommand, mentionsInText } from "../ui/work/mentions";
import { saidOf, type Facts } from "../work/said";
import { createContext, Fragment, memo, useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type WheelEvent as Wheel } from "react";
import { Button, glide, Icon, IconButton, reducedMotion, replay, StateBadge } from "../ui";
import { BrandMark } from "../ui/Brand";
import { isField } from "../ui/focus";
import { BRINGS, GROWS, landMessage, launching, MEASURED, REFLOWS, SENDS } from "../ui/motion";
import { groupItems, type Part } from "../ui/work/group";
import { Decision } from "../ui/work/Decision";
import { Turn, TurnLine, type Proof } from "../ui/work/Turn";
import { testRun } from "../ui/work/describe";
import { usePaced } from "../ui/work/pace";
import { ConvFind } from "../ui/work/ConvFind";
import type { Hit } from "../ui/work/find";
import { paintFound, rangesOf, SeekContext } from "../ui/work/mark";
import { TurnPile } from "../ui/work/TurnPile";
import { OPEN_TURNS, turnsOf, type TurnSpan } from "../ui/work/turns";
import { onReveal } from "../ui/work/reveal";
import { EditCard, OutputViewer, PermissionCard, StepGroup, SysLine, ThoughtFoot } from "../ui/work/Work";
import { AgentsPart } from "../ui/work/Agents";
import { atTime, dayLabel, dayShort, GAP_MS, hm, hms, sameDay, sameMinute, span, whenAt, whenRange } from "../ui/work/time";
import { Block } from "../ui/blocks/Blocks";
import { splitBlocks } from "../ui/blocks/spec";
import { Markdown } from "./Markdown";
import { ErrorBoundary } from "./ErrorBoundary";
import type { SubagentView } from "../pi/bridge";
import { STOPPED, type Dialog, type Item, type SubagentRecord } from "../pi/store";
import type { RunState } from "../work/api";
import { useDraft } from "../work/drafts";

export const ACTIVE: RunState[] = ["queued", "starting", "working", "waiting", "needs_you"];

/**
 * Diálogo pedido por Pi (permisos, preguntas de extensiones). No bloquea la ventana: va al final de la
 * conversación, donde ocurrió (`data-need` → la línea de estado avisa si quedó fuera de la vista).
 */
export function DialogCard({ d, onReply }: { d: Dialog; onReply: (reply: Record<string, unknown> | null) => void }) {
  const [text, setText] = useDraft(`pide:${d.id}`, d.prefill);
  useElapsed(d.timeout !== undefined);
  const left = d.timeout !== undefined ? Math.max(0, Math.ceil((d.at + d.timeout - Date.now()) / 1000)) : undefined;
  useEffect(() => {
    if (left === 0) onReply(null); // Pi ya lo dio por cancelado: solo se quita
  }, [left, onReply]);
  const [head, ...rest] = (d.title ?? "").split("\n");
  if (head.startsWith("🔐") && d.method === "select") return <PermissionCard title={d.title ?? ""} options={d.options} left={left} onReply={(value) => onReply({ value })} />;
  const body = [rest.join("\n"), d.message].filter(Boolean).join("\n");
  // Una pregunta con opciones es una decisión: los mismos renglones que la pregunta del modelo y el permiso.
  if (d.method === "select") {
    const opts = d.options ?? [];
    return (
      <Decision
        kind="ask"
        need="ask"
        title={head || "Pi pregunta"}
        detail={body || undefined}
        left={left}
        onPick={(o) => onReply({ value: o })}
        options={opts.map((o, i) => ({ label: o, rec: i === 0 && opts.length > 1 }))}
      />
    );
  }
  return (
    <div className="surface wcard is-need" data-need="ask">
      <div className="wcard-head">
        <StateBadge tone="need" icon="ask">
          Pregunta
        </StateBadge>
        <b>{head || "Pi pregunta"}</b>
        <span className="grow" />
        {left !== undefined && <span className="muted small">{left >= 60 ? `${Math.ceil(left / 60)} min` : `${left} s`}</span>}
      </div>
      {body && <pre className="out">{body}</pre>}
      {(d.method === "input" || d.method === "editor") && (
        <textarea className="dlg-text" rows={d.method === "editor" ? 6 : 2} value={text} placeholder={d.placeholder} onChange={(e) => setText(e.target.value)} />
      )}
      <div className="wcard-acts">
        {d.method === "confirm" && (
          <>
            <Button onClick={() => onReply({ confirmed: false })}>No</Button>
            <Button variant="primary" onClick={() => onReply({ confirmed: true })}>
              Sí
            </Button>
          </>
        )}
        {(d.method === "input" || d.method === "editor") && (
          <>
            <Button onClick={() => onReply({ cancelled: true })}>Cancelar</Button>
            <Button variant="primary" onClick={() => onReply({ value: text })}>
              Enviar
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

export function fmtTokens(n: number) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function useElapsed(running: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);
}

/**
 * Texto del asistente: Markdown y los bloques del catálogo (F5.3b, `ui/blocks`), que se pintan con el
 * sistema de diseño. Durante el streaming se re-renderiza con prioridad baja.
 */
export function AssistantText({ text, streaming, reply, onChoose }: { text: string; streaming: boolean; reply?: string; onChoose?: (label: string) => void }) {
  const paced = usePaced(text, streaming);
  const deferred = useDeferredValue(paced);
  const shown = streaming ? deferred : text;
  const segs = useMemo(() => splitBlocks(shown), [shown]);
  if (segs.length === 1 && segs[0].kind === "md") {
    return (
      <div className={streaming ? "say is-live" : "say"}>
        <Markdown text={shown} />
        {streaming && <span className="cv-caret" />}
      </div>
    );
  }
  return (
    <>
      {segs.map((s, i) =>
        s.kind === "md" ? (
          <div key={i} className={streaming && i === segs.length - 1 ? "say is-live" : "say"}>
            <Markdown text={s.text} />
            {streaming && i === segs.length - 1 && <span className="cv-caret" />}
          </div>
        ) : (
          <Block key={i} seg={s} chosen={s.type === "opciones" ? reply : undefined} onChoose={s.type === "opciones" && !streaming ? onChoose : undefined} />
        ),
      )}
    </>
  );
}

/** Los archivos que se pueden ver que menciona una respuesta: tarjetas debajo (visor, solo en una tarea). */
function SaidFiles({ text, ready }: { text: string; ready: boolean }) {
  const visor = useVisor();
  const mentions = useMemo(() => (visor && ready ? mentionsInText(text) : []), [visor, ready, text]);
  return <FileCards mentions={mentions} ready={ready} />;
}

/** Lo que crearon los comandos de unos pasos (`cp`, python, `say -o`…), aunque los pasos estén plegados. */
function CommandFiles({ steps }: { steps: Extract<Part, { kind: "steps" }>["steps"] }) {
  const visor = useVisor();
  const mentions = useMemo(() => {
    if (!visor) return [];
    const out: string[] = [];
    for (const s of steps) {
      if (s.kind !== "tool" || s.item.status !== "done" || (s.item.name !== "bash" && s.item.name !== "powershell")) continue;
      for (const m of mentionsInCommand(String(s.item.args.command ?? ""))) if (!out.includes(m)) out.push(m);
    }
    return out;
  }, [visor, steps]);
  return <FileCards mentions={mentions} ready />;
}

/** De la tarea abierta: sus notas y su proyecto van en el primer mensaje, y así se sabe dónde acaban (work/said.ts). */
export const TaskFacts = createContext<Facts>({});
/** De aquí en adelante, tu mensaje se recorta: se lee completo cuando lo pides. */
const LONG = { lines: 14, chars: 1200 };

/** Lo que dijiste. Lo que adjuntaste va como fichas, y lo que Pilas le agregó al primero, en un renglón que se abre. */
function Mine({ text: raw, fork }: { text: string; fork?: () => void }) {
  const facts = useContext(TaskFacts);
  const { text, files, lead, phone } = useMemo(() => saidOf(raw, facts), [raw, facts]);
  const [open, setOpen] = useState(false);
  const [whole, setWhole] = useState(false);
  const lines = text.split("\n").length;
  const long = lines > LONG.lines || text.length > LONG.chars;
  return (
    <div className="me">
      <span className="who">Tú</span>
      {text && (
        <div className={`me-b${long && !whole ? " is-cut" : ""}`}>
          <p>{text}</p>
          {long && (
            <button type="button" className="linkbtn" aria-expanded={whole} onClick={() => setWhole((v) => !v)}>
              {whole ? "Ver menos" : lines > LONG.lines ? `Ver los ${lines} renglones` : "Ver completo"}
            </button>
          )}
        </div>
      )}
      <SentAttachments files={files} />
      {phone && <small className="me-from">Desde Telegram</small>}
      {lead.length > 0 && (
        <button type="button" className="me-with" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {lead.length === 1 ? `Con ${{ Proyecto: "el objetivo del proyecto", "Hecho cuando": "lo que la da por hecha" }[lead[0][0]] ?? lead[0][0].replace(/^(La|Lo)/, (s) => s.toLowerCase())}` : "Con los datos de la tarea"}
          <Icon name="chev" small />
        </button>
      )}
      {open && (
        <div className="me-lead">
          <dl>
            {lead.map(([k, v]) => (
              <Fragment key={k}>
                {lead.length > 1 && <dt>{k}</dt>}
                <dd>{v}</dd>
              </Fragment>
            ))}
          </dl>
        </div>
      )}
      {fork && <IconButton icon="branch" className="me-fork" label="Otro camino desde aquí: cambia este mensaje y sigue por ahí" onClick={fork} />}
    </div>
  );
}

/**
 * Una parte de la conversación (F5.3a, docs/UX-CONVERSACION.md §8). `memo`: mientras el asistente
 * escribe solo cambia su parte (store.ts conserva los demás objetos).
 */
const ChatPart = memo(function ChatPart({
  part,
  onView,
  onOpenResults,
  onChoose,
  onPreview,
  onFork,
  live,
  records,
  tip,
}: {
  part: Part;
  /** Lo último de un turno que sigue: sus pasos llevan el renglón vivo (Work.tsx › StepGroup). */
  tip?: boolean;
  /** Otro camino desde este mensaje tuyo. */
  onFork?: (id: string) => void;
  onView: (title: string, text: string) => void;
  onOpenResults?: () => void;
  /** Abrir una página, imagen o documento que escribió la tarea en la vista previa. */
  onPreview?: (path: string) => void;
  onChoose?: (label: string) => void;
  /** Subagentes en vivo y guardados: solo los usan las tarjetas de subagentes. */
  live: SubagentView[];
  records: Record<string, SubagentRecord>;
}) {
  switch (part.kind) {
    case "user":
      return <Mine text={part.text} fork={onFork && (() => onFork(part.id))} />;
    case "say":
      return (
        <>
          <AssistantText text={part.item.text} streaming={part.item.streaming} reply={part.reply} onChoose={part.last ? onChoose : undefined} />
          <SaidFiles text={part.item.text} ready={!part.item.streaming} />
          {part.thought && <ThoughtFoot text={part.thought} />}
        </>
      );
    case "steps":
      return (
        <>
          <StepGroup steps={part.steps} tip={tip} onView={onView} />
          <CommandFiles steps={part.steps} />
        </>
      );
    case "edit":
      return <EditCard item={part.item} fails={part.fails} onOpen={onOpenResults} onPreview={onPreview} />;
    case "agents":
      return <AgentsPart tools={part.tools} live={live} records={records} onView={onView} />;
    case "notice":
      return <SysLine text={part.text} tone={part.tone} />;
    case "error":
      return <SysLine text={part.text} tone="error" />;
  }
}, samePart);

/**
 * `groupItems` arma partes nuevas en cada fragmento del streaming; dos partes son la misma si sus
 * mensajes son los mismos objetos (store.ts conserva los que no cambiaron). Así solo se vuelve a pintar
 * la parte que creció (medido con bench/chat/largo.js).
 */
type PartProps = { part: Part; tip?: boolean; onView: unknown; onOpenResults?: unknown; onChoose?: unknown; onPreview?: unknown; onFork?: unknown; live: unknown; records: unknown };
function samePart(a: PartProps, b: PartProps): boolean {
  if (a.tip !== b.tip || a.onView !== b.onView || a.onOpenResults !== b.onOpenResults || a.onChoose !== b.onChoose || a.onPreview !== b.onPreview) return false;
  const x = a.part;
  const y = b.part;
  if (x.kind === "user" && a.onFork !== b.onFork) return false; // «Otro camino desde aquí» solo se ofrece cuando no trabaja
  if (x === y) return true;
  if (x.kind !== y.kind || x.id !== y.id) return false;
  switch (x.kind) {
    case "say": {
      const z = y as typeof x;
      return x.item === z.item && x.reply === z.reply && x.last === z.last;
    }
    case "edit":
      return x.item === (y as typeof x).item && x.fails === (y as typeof x).fails;
    case "agents": {
      const ys = (y as typeof x).tools;
      return a.live === b.live && a.records === b.records && x.tools.length === ys.length && x.tools.every((t, i) => t === ys[i]);
    }
    case "steps": {
      const ys = (y as typeof x).steps;
      return x.steps.length === ys.length && x.steps.every((s, i) => (s.kind === "tool" ? s.item === (ys[i] as typeof s).item : s.kind === ys[i].kind && s.text === (ys[i] as typeof s).text && s.streaming === (ys[i] as typeof s).streaming));
    }
    default:
      return (x as { text: string }).text === (y as { text: string }).text;
  }
}

/** Mensajes que se montan al abrir una conversación, y cuántos más al pedir los anteriores. */
export const CHAT_WINDOW = 120;
const CHAT_PAGE = 200;
/** Siguiendo el final en vivo, la ventana avanza cuando se juntan CHAT_WINDOW + esto montados. */
const CHAT_SLACK = 80;
/** A menos de esto del final, «estás abajo»: lo nuevo te lleva al final. */
const STICK_PX = 160;

/**
 * La conversación con ventana (F2.9). Monta solo los últimos `CHAT_WINDOW` mensajes; «Mostrar
 * anteriores» agrega de a `CHAT_PAGE` sin mover lo que estás leyendo. Al abrir otra conversación
 * (`resetKey`) o cuando se vuelve a cargar entera, vuelve a las últimas y baja hasta el final.
 * Medido con `bench/chat/largo.js`: con 1100 mensajes, cada fragmento del streaming pasó de ~96 ms a
 * lo mismo que con una conversación corta.
 *
 * Seguir el final: se recuerda si estabas abajo ANTES de que llegara lo nuevo (al desplazarte). Medirlo
 * después fallaba: una herramienta con salida larga (hasta 160 px de golpe) dejaba de seguirse. Mientras
 * lo sigues en vivo, la ventana avanza para que no se acumulen montados.
 *
 * Es dueño de su contenedor (`.stream`): con la ref del `div` de la vista, sus efectos la veían en
 * null al montarse (React la asigna después de los efectos del hijo) y no seguía el final. `children`
 * va antes de los mensajes (los estados vacíos de la Tarea); `tail`, después (lo que te necesita es lo
 * último de la conversación: permisos y preguntas). Los mensajes se agrupan en partes (`groupItems`):
 * los pasos entre dos textos se pliegan y los cambios a archivos van aparte. La salida completa de un
 * paso se abre en un visor encima de la conversación (`OutputViewer`), no en una barra dentro de otra.
 */
export function ChatWindow({
  items,
  resetKey,
  children,
  tail,
  onOpenResults,
  onNeedVisible,
  onChoose,
  onPreview,
  subagents = NO_AGENTS,
  records = NO_RECORDS,
  since = null,
  endedAt = null,
  finding = 0,
  working,
  delivered = true,
  onFindClose,
  onFork,
}: {
  items: Item[];
  /** El turno sigue: lo último de la conversación está vivo. */
  working?: boolean;
  /** El último turno entregó: ni terminó preguntando, ni falló, ni lo paraste. */
  delivered?: boolean;
  resetKey: string;
  /** Buscar aquí (Ctrl+F): 0 = cerrado; cambia cada vez que se pide. */
  finding?: number;
  onFindClose?: () => void;
  /** Otro camino desde un mensaje tuyo (estable); sin él, no se ofrece. */
  onFork?: (id: string) => void;
  children?: ReactNode;
  tail?: ReactNode;
  onOpenResults?: () => void;
  /** Elegir una opción de la última respuesta (bloque «opciones»): se manda como tu respuesta. */
  onChoose?: (label: string) => void;
  /** Abrir en la vista previa algo que escribió la tarea (estable: useCallback). */
  onPreview?: (path: string) => void;
  /** Si lo que te necesita (`[data-need]`) quedó fuera de la vista: para el aviso «↓ Te pide…». */
  onNeedVisible?: (visible: boolean) => void;
  /** Subagentes en vivo (pilas-bridge.ts) y los guardados en la conversación. */
  subagents?: SubagentView[];
  records?: Record<string, SubagentRecord>;
  /** Desde cuándo no la veías: marca «Desde que te fuiste» y el aviso de arriba (§12). */
  since?: number | null;
  /** Cuándo terminó la ejecución (para el aviso: «terminó a las 14:14»). */
  endedAt?: number | null;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewer, setViewer] = useState<{ title: string; text: string } | null>(null);
  const onView = useCallback((title: string, text: string) => setViewer({ title, text }), []);
  const start = (n: number) => Math.max(0, n - CHAT_WINDOW);
  // Otra conversación (o se volvió a cargar entera: cambia el primer id): la ventana se ajusta en el
  // mismo render. Con un efecto, el primer render usaba la de antes y montaba cientos de mensajes.
  const key = `${resetKey}|${items[0]?.id ?? ""}`;
  const [win, setWin] = useState(() => ({ key, from: start(items.length) }));
  let from = win.from;
  if (win.key !== key) {
    from = start(items.length);
    setWin({ key, from });
  }
  // Turnos: los últimos se ven completos y los de antes en un renglón. Lo que abres o pliegas a mano se
  // respeta. Mientras lees arriba, un turno nuevo no pliega nada (lo que lees no se mueve).
  const turns = useMemo(() => turnsOf(items), [items]);
  const [folds, setFolds] = useState<{ key: string; map: Record<string, boolean> }>({ key: resetKey, map: {} });
  const manual = folds.key === resetKey ? folds.map : NO_FOLDS;
  const [keep, setKeep] = useState({ key, n: turns.length - OPEN_TURNS });
  let folded = keep.n;
  if (keep.key !== key) {
    folded = turns.length - OPEN_TURNS;
    setKeep({ key, n: folded });
  }
  const [reading, setReading] = useState<string | null>(null);
  /** Turno al que hay que llegar en cuanto se pinte abierto. */
  const jump = useRef<string | null>(null);
  const keepFromBottom = useRef<number | null>(null);
  const openedKey = useRef<string | null>(null);
  const stick = useRef(true);
  const [awayOff, setAwayOff] = useState<number | null>(null);
  const checkNeed = () => {
    const el = scrollRef.current;
    if (!el || !onNeedVisible) return;
    const need = el.querySelector("[data-need]");
    if (!need) return onNeedVisible(true);
    const a = need.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    // La barra de escribir flota encima del final: lo que queda debajo de ella no está a la vista.
    const dock = el.parentElement?.querySelector<HTMLElement>(".conv-dock")?.offsetHeight ?? 0;
    onNeedVisible(a.top < b.bottom - dock - 16 && a.bottom > b.top + padTop(el) + 6);
  };
  // Tras un salto de Pilas (abrir en «Desde que te fuiste») no se sigue el final hasta que tú muevas la
  // conversación (rueda, teclado, arrastrar): en una conversación corta la marca queda cerca del final
  // y seguirlo la taparía.
  const pinned = useRef(false);
  /** La estás moviendo tú (rueda, barra, teclado): con poco que la subas deja de seguir el final. Si la movió otra cosa (un salto de
   *  Pilas, VoiceOver), solo cuando quedó lejos: que algo crezca o se quite también la aleja un poco. */
  const hand = useRef({ until: 0, drag: false, lift: 0 });
  const byHand = () => hand.current.drag || performance.now() < hand.current.until;
  /** Recién abierta y sin tocar: lo que llega tarde (la tarjeta de un archivo, una imagen) no deja la vista a medio camino. */
  const fresh = useRef(true);
  const last = useRef(0);
  const onScroll = () => {
    const el = scrollRef.current;
    if (el) {
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      const up = el.scrollTop < last.current - 1, down = el.scrollTop > last.current + 1;
      if (!pinned.current && !gliding.current) {
        if (!up && (gap < 2 || (down && gap < STICK_PX))) stick.current = true;
        else if (up && gap > (byHand() ? 24 : STICK_PX)) stick.current = false;
      }
      // Ya lees otro renglón. Si el texto se acortó (se guardó un panel), el navegador sube la vista hasta el nuevo final: ése no eres tú.
      if ((down || (up && gap >= 2)) && Math.abs(drift(el.getBoundingClientRect().top) ?? 0) >= 1) anchor.current = [];
      last.current = el.scrollTop;
    }
    noteSoon();
    checkNeed();
    checkReading();
  };
  /** El renglón a un tercio de la vista (o lo que acabas de abrir) y a qué altura se ve, y su bloque, por si esa letra deja de
   *  pintarse. Si cambia el ancho (un panel, otra conversación al lado, la ventana) o algo llega tarde arriba, se queda ahí; o al
   *  final si estabas al final. */
  const anchor = useRef<Mark[]>([]);
  const anchorTimer = useRef(0);
  /** Cuánto se movió dentro de la vista. */
  const drift = (view: number) => {
    for (const m of anchor.current) {
      const b = markBox(m);
      if (b) return b.top - view - m.top;
    }
    return null;
  };
  const note = (at: Range | Element | undefined, view: number) => {
    const block = at && (at instanceof Range ? at.startContainer.parentElement! : at).closest(BLOCKS);
    anchor.current = [at, block].flatMap((at) => (at ? { at, top: at.getBoundingClientRect().top - view, n: at instanceof Range ? at.startOffset : 0 } : []));
  };
  const noteLine = () => {
    const el = scrollRef.current;
    if (!el) return;
    const v = el.getBoundingClientRect(), left = el.querySelector(".conv-col")?.getBoundingClientRect().left ?? v.left;
    // Si la letra sigue en su lugar, es la misma: solo cambió el ancho, y al regresar el panel todo vuelve exacto.
    const a = anchor.current[0], was = a && markBox(a);
    if (was && Math.abs(was.top - v.top - a.top) < 1) return;
    /** La letra, el botón o el ícono que va ahí, o lo más cercano; si no hay nada (una imagen), el bloque que sigue. */
    const spot = () => {
      for (const y of [0, 20, -20, 40, 60].map((d) => v.top + v.height / 3 + d))
        for (const x of [64, 160, 320]) {
          const r = document.caretRangeFromPoint(left + x, y), n = r?.startContainer;
          if (!r || !n || !el.contains(n)) continue;
          if (n instanceof Text) letter(r, n, Math.max(0, Math.min(r.startOffset, n.length - 1)));
          const at = n instanceof Element ? n : r, b = at.getBoundingClientRect();
          if (b.height && b.height < 48 && b.top < y + 12 && b.bottom > y - 12) return at;
        }
    };
    note(spot() ?? [...el.querySelectorAll(BLOCKS)].find((x) => x.getBoundingClientRect().top >= v.top + v.height / 3), v.top);
  };
  /** Cuando la vista se queda quieta y lo que se abre o se cierra ya llegó a su lugar (lo que gira sin fin no cuenta). Mientras va
   *  bajando al final no hay renglón: con la computadora ocupada se anotaba uno de paso y el final se perdía. */
  const noteSoon = () => {
    clearTimeout(anchorTimer.current);
    const quiet = (tries: number) => {
      const slides = tries > 0 && (gliding.current || scrollRef.current?.getAnimations({ subtree: true }).some((a) => a.playState === "running" && Number(a.effect?.getComputedTiming().endTime) < 2000));
      if (slides) anchorTimer.current = window.setTimeout(quiet, 60, tries - 1);
      else noteLine();
    };
    const el = scrollRef.current;
    if (el && (!stick.current || el.scrollHeight - el.scrollTop - el.clientHeight >= 24)) anchorTimer.current = window.setTimeout(quiet, 80, 8);
  };
  /** La vista se queda a donde la llevan (un salto de Pilas, un turno que abres): ni sigue el final ni regresa a lo que leías. */
  const stay = () => {
    pinned.current = true;
    stick.current = false;
    anchor.current = [];
    noteSoon();
  };
  /** Vuelve a seguir el final: ya no hay renglón que cuidar. */
  const rejoin = () => {
    pinned.current = false;
    stick.current = true;
    anchor.current = [];
  };
  /** Lo que abres se queda donde lo tocaste: el final deja de seguirse. Al cerrarlo, si quedas al final, se vuelve a seguir. */
  const onToggle = (e: { target: EventTarget }) => {
    const el = scrollRef.current, b = (e.target as Element).closest(".conv-col [aria-expanded]:not([aria-haspopup])");
    if (!el || !b) return;
    stay();
    fresh.current = false;
    note(b, el.getBoundingClientRect().top);
    if (b.ariaExpanded === "true") requestAnimationFrame(() => el.scrollHeight - el.scrollTop - el.clientHeight < 2 && rejoin());
  };
  /** El renglón de un paso no es un botón: Enter y la barra espaciadora lo abren sin dar clic. */
  const onToggleKey = (e: { key: string; target: EventTarget }) => {
    if ((e.key === "Enter" || e.key === " ") && (e.target as Element).matches("[aria-expanded]:not(button)")) onToggle(e);
  };
  const keepLine = () => {
    const el = scrollRef.current;
    if (!el) return;
    const by = drift(el.getBoundingClientRect().top) ?? 0;
    // Menos de un pixel no se ve, y ponerlo cortaría un desplazamiento que apenas empieza.
    if (Math.abs(by) >= 1) el.scrollTop += by;
    last.current = el.scrollTop; // no lo moviste tú
  };
  /** Qué turno se está leyendo: el último que ya pasó el primer cuarto de la vista (al final, el último). */
  const checkReading = () => {
    const el = scrollRef.current;
    if (!el) return;
    const rows = el.querySelectorAll<HTMLElement>("[data-turn]");
    let at: string | null = rows[0]?.dataset.turn ?? null;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 24) at = rows[rows.length - 1]?.dataset.turn ?? null;
    else {
      const line = el.getBoundingClientRect().top + padTop(el) + el.clientHeight / 4;
      for (const r of rows) {
        if (r.getBoundingClientRect().top > line) break;
        at = r.dataset.turn ?? at;
      }
    }
    setReading(at); // el mismo valor no vuelve a pintar
  };
  const onFold = useCallback(
    (id: string, open: boolean) => {
      stay(); // lo que tocas se queda donde está: no se baja al final
      setFolds((f) => ({ key: resetKey, map: { ...(f.key === resetKey ? f.map : {}), [id]: open } }));
    },
    [resetKey],
  );
  const goTurn = useCallback(
    (id: string) => {
      jump.current = id;
      onFold(id, true);
    },
    [onFold],
  );
  // Buscar: `seek` es a dónde hay que llegar cuando se pinte; `found`, lo último a lo que se llegó.
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ itemId: string; nth: number } | null>(null);
  const seek = useRef<{ itemId: string; nth: number; query: string } | null>(null);
  const painted = useRef(false);
  const onQuery = useCallback((q: string) => {
    setQuery(q);
    setFound(null);
  }, []);
  const goHit = (h: Hit, q: string) => {
    seek.current = { itemId: h.itemId, nth: h.nth, query: q };
    setFound({ itemId: h.itemId, nth: h.nth });
    if (h.turnId) return onFold(h.turnId, true);
    // Antes de tu primer mensaje no hay turno que abrir: se monta desde ahí.
    stay();
    const i = items.findIndex((x) => x.id === h.itemId);
    setWin((w) => ({ ...w, from: Math.min(w.from, Math.max(0, i)) }));
  };
  const turnsRef = useRef<TurnSpan[]>(turns);
  turnsRef.current = turns;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(
    () =>
      onReveal((itemId) => {
        const i = itemsRef.current.findIndex((x) => x.id === itemId);
        const t = i < 0 ? undefined : turnsRef.current.find((x) => i >= x.from && i < x.to);
        if (t) onFold(t.id, true);
        return !!t;
      }),
    [onFold],
  );
  /** La vista se acerca al final un poco en cada cuadro en vez de brincar un renglón; en cuanto tú la mueves, se suelta. */
  const gliding = useRef(0);
  const toEnd = useCallback((jump = false) => {
    const el = scrollRef.current;
    if (!el) return;
    if (jump || reducedMotion()) {
      cancelAnimationFrame(gliding.current);
      gliding.current = 0;
      el.scrollTop = el.scrollHeight;
      return;
    }
    if (gliding.current) return;
    let last = performance.now();
    let at = el.scrollTop;
    const step = (now: number) => {
      const gap = el.scrollHeight - el.clientHeight - at;
      if (!stick.current || gap < 0.5) {
        if (stick.current) el.scrollTop = el.scrollHeight;
        gliding.current = 0;
        return;
      }
      at += gap * (1 - Math.exp(-(now - last) / 70));
      last = now;
      el.scrollTop = at;
      gliding.current = requestAnimationFrame(step);
    };
    gliding.current = requestAnimationFrame(step);
  }, []);
  useEffect(() => () => cancelAnimationFrame(gliding.current), []);
  const unpin = () => {
    hand.current.until = performance.now() + 800;
    pinned.current = false;
    fresh.current = false;
    cancelAnimationFrame(gliding.current);
    gliding.current = 0;
    last.current = scrollRef.current?.scrollTop ?? 0; // lo que venía bajando no lo moviste tú
  };
  /** Subir poco a poco también suelta el final, aunque el texto que llega la siga bajando. */
  const onWheel = (e: Wheel) => {
    const el = scrollRef.current;
    for (let n = e.target as HTMLElement | null; n && n !== el; n = n.parentElement) if (n.scrollTop > 0) return; // la salida de un paso, por dentro
    unpin();
    hand.current.lift = e.deltaY < 0 ? hand.current.lift - e.deltaY : 0;
    if (hand.current.lift > 24) stick.current = false;
  };
  useEffect(() => {
    const el = scrollRef.current, conv = el?.closest(".conv");
    if (!el || !conv) return;
    const press = (e: PointerEvent) => void ((hand.current.drag = el.contains(e.target as Node)) && unpin());
    const free = (e: PointerEvent) => void (e.buttons || (hand.current.drag = false)); // la barra no avisa cuando la sueltas
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement, page = e.key === "PageUp" ? -0.7 : e.key === "PageDown" ? 0.7 : 0;
      if (e.defaultPrevented || !(t === document.body || conv.contains(t))) return;
      const inside = el.contains(t);
      // RePág y AvPág también la recorren desde la caja vacía.
      const box = t instanceof HTMLTextAreaElement && !t.value && !inside && page !== 0;
      if (isField(t) && !box) return;
      unpin();
      // Subir suelta el final desde la tecla: con texto llegando, lo siguiente la regresaba antes de que alcanzara a moverse.
      if ((box || inside) && /^(PageUp|ArrowUp|Home)$/.test(e.key) && el.scrollTop > 0) stick.current = false;
      if (!box) return;
      e.preventDefault();
      el.scrollBy({ top: page * el.clientHeight, behavior: e.repeat ? "auto" : glide() });
    };
    const mend = () => queueMicrotask(() => stick.current && el.scrollTop < last.current && (el.scrollTop = last.current));
    const off = new AbortController(), o = { signal: off.signal, passive: true };
    window.addEventListener("pointerdown", press, o);
    window.addEventListener("pointermove", free, o);
    window.addEventListener("pointerup", free, o);
    window.addEventListener("keydown", key, { signal: off.signal });
    el.addEventListener(BRINGS, stay, o);
    el.addEventListener(SENDS, rejoin, o);
    document.addEventListener(MEASURED, mend, o);
    return () => off.abort();
  }, []);
  const toMarker = (smooth: boolean) => {
    const el = scrollRef.current;
    const m = el?.querySelector<HTMLElement>(".away-sep");
    if (!el || !m) return false;
    // Debajo del aviso de arriba (que se queda fijo), con un poco de lo de antes a la vista.
    const top = m.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 54 - padTop(el);
    stay();
    el.scrollTo({ top: Math.max(0, top), behavior: smooth ? glide() : "auto" });
    return true;
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const target = jump.current ? el.querySelector<HTMLElement>(`[data-turn="${CSS.escape(jump.current)}"]`) : null;
    if (target) {
      jump.current = null;
      el.scrollTo({ top: Math.max(0, target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 20 - padTop(el)), behavior: glide() });
      replay(target, "is-flash");
    } else if (seek.current && itemEl(el, seek.current.itemId)) {
      const { itemId, nth, query: q } = seek.current;
      seek.current = null;
      const box = itemEl(el, itemId)!;
      const rs = rangesOf(box, q);
      const r = rs[Math.min(nth, rs.length - 1)];
      if (r) showAcross(r, el);
      // A un tercio de la vista; si ya se ve completo, la conversación no se mueve.
      const to = (r ?? box).getBoundingClientRect();
      const v = el.getBoundingClientRect();
      const dock = el.parentElement?.querySelector<HTMLElement>(".conv-dock")?.offsetHeight ?? 0;
      if (to.top < v.top + padTop(el) + 8 || to.bottom > v.bottom - dock - 8)
        el.scrollTo({ top: Math.max(0, to.top - v.top + el.scrollTop - padTop(el) - (el.clientHeight - padTop(el) - dock) / 3), behavior: glide() });
      // Lo que se encontró no siempre está escrito igual en la pantalla (una liga, un comando recortado).
      if (!r) replay(box, "is-flash");
    } else if (keepFromBottom.current !== null) {
      el.scrollTop = el.scrollHeight - keepFromBottom.current; // lo que leías se queda donde estaba
      last.current = el.scrollTop; // no lo moviste tú
      keepFromBottom.current = null;
    } else if (openedKey.current !== key && items.length) {
      openedKey.current = key;
      stick.current = fresh.current = true;
      // Al volver, abre donde la dejaste («Desde que te fuiste»), no hasta abajo.
      if (!toMarker(false)) el.scrollTop = el.scrollHeight;
    } else if (stick.current) {
      if (items.length - from > CHAT_WINDOW + CHAT_SLACK) setWin((w) => ({ ...w, from: start(items.length) }));
      if (turns.length - OPEN_TURNS > folded) setKeep((k) => ({ ...k, n: turns.length - OPEN_TURNS }));
      // Cerca del final, no en él, escribir en la caja no te baja: solo lo que llega o lo que mandas.
      if (working || launching() || !anchor.current.length) toEnd(!working || launching());
    }
    checkNeed();
    checkReading();
    landMessage();
  });
  // El texto sigue saliendo entre un mensaje del motor y el siguiente (pace.ts): lo que crece se sigue.
  useEffect(() => {
    const el = scrollRef.current, col = el?.querySelector(".conv-col");
    if (!el || !col) return;
    let size = "";
    const fit = () => {
      const was = size;
      // En una ventana ancha la columna ya no crece, pero la letra sí: también acomoda distinto el texto. Y si la ventana se hace
      // más baja, lo último quedaría debajo.
      size = `${Math.round(col.getBoundingClientRect().width)} ${getComputedStyle(col).fontSize} ${el.clientHeight}`;
      const resized = was !== "" && size !== was;
      // Estabas cerca del final, no en él: te quedas en tu renglón y deja de seguirlo hasta que bajes.
      if (resized && anchor.current.length) stick.current = false;
      if (stick.current) return void ((resized || working || fresh.current) && toEnd(resized || !working));
      // También sin cambiar de tamaño: arriba de lo que lees pudo llegar algo tarde (la tarjeta de un archivo, una imagen).
      keepLine();
      noteSoon();
    };
    const ro = new ResizeObserver(fit);
    ro.observe(col);
    ro.observe(el);
    // Un panel se movió: se acomoda antes de que el vidrio se mida, no un cuadro después.
    document.addEventListener(REFLOWS, fit);
    return () => {
      ro.disconnect();
      document.removeEventListener(REFLOWS, fit);
    };
  }, [working, toEnd]);
  // Algo crece con movimiento (motion.ts › growing): si se seguía el final, se sigue mientras crece. Solo eso: lo que
  // abres tú no mueve la conversación.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let until = 0;
    let frame = 0;
    const follow = () => {
      if (stick.current) el.scrollTop = el.scrollHeight;
      frame = performance.now() < until ? requestAnimationFrame(follow) : 0;
    };
    const grows = (e: Event) => {
      until = Math.max(until, performance.now() + (e as CustomEvent<number>).detail);
      frame ||= requestAnimationFrame(follow);
    };
    el.addEventListener(GROWS, grows);
    return () => {
      el.removeEventListener(GROWS, grows);
      cancelAnimationFrame(frame);
    };
  }, []);
  // Marcar lo que se busca, en lo que está montado.
  useEffect(() => {
    const el = scrollRef.current;
    // Las marcas son de toda la ventana: solo las quita quien las puso (la otra conversación puede estar buscando).
    if (!el || !query) {
      if (painted.current) paintFound([], null);
      painted.current = false;
      return;
    }
    painted.current = true;
    const frame = requestAnimationFrame(() => {
      const box = found && itemEl(el, found.itemId);
      const own = box ? rangesOf(box, query) : [];
      paintFound(rangesOf(el, query), own[Math.min(found?.nth ?? 0, own.length - 1)] ?? null);
    });
    return () => cancelAnimationFrame(frame);
  }, [query, found, items, folds, win]);
  useEffect(() => () => void (painted.current && paintFound([], null)), []);
  const hidden = Math.min(from, items.length);
  const more = () => {
    const el = scrollRef.current;
    keepFromBottom.current = el ? el.scrollHeight - el.scrollTop : null;
    setWin((w) => ({ ...w, from: Math.max(0, w.from - CHAT_PAGE) }));
  };
  const parts = useMemo(() => groupItems(items.slice(hidden)), [items, hidden]);
  const tip = working ? parts[parts.length - 1]?.id : undefined;
  // Lo de «mientras no estabas» llega hasta que volviste; lo que pasa con la conversación abierta ya lo ves.
  const backAt = useMemo(() => (since ? Date.now() : 0), [since]);
  const afterAway = since ? parts.filter((p) => p.at >= since && p.at <= backAt) : [];
  const showAway = !!since && afterAway.length > 0 && awayOff !== since;

  // Lo montado, repartido entre sus turnos: lo que va antes del primer mensaje tuyo es del turno que la
  // ventana cortó (o de antes de cualquier turno).
  const byTurn = new Map<string, Part[]>();
  const loose: Part[] = [];
  let into = loose;
  for (const p of parts) {
    if (p.kind === "user") byTurn.set(p.id, (into = []));
    into.push(p);
  }

  // Cada parte con su hora a la izquierda, y entre partes: el día, los huecos largos, lo que tardó un
  // paso largo y desde dónde no la veías. `line` lleva la cuenta de un turno al siguiente.
  // La hora en el riel acompaña lo que lees: va fija mientras recorres su tramo (lo que pasó en ese
  // minuto) y la releva la del siguiente. Si no es de hoy, lleva la fecha.
  const line = { at: 0, end: 0, kind: "", away: false };
  const rowsOf = (ps: Part[]) => {
    // Los separadores que preceden al turno van fuera de él.
    const pre: ReactNode[] = [];
    const rows: ReactNode[] = [];
    let tramo: { key: string; at: number; rows: ReactNode[] } | null = null;
    const close = () => {
      if (tramo) rows.push(<Stretch key={tramo.key} at={tramo.at}>{tramo.rows}</Stretch>);
      tramo = null;
    };
    ps.forEach((p, i) => {
      const at = p.at;
      const sep = (node: ReactNode) => {
        close();
        (i === 0 ? pre : rows).push(node);
      };
      if (at) {
        if (!line.at || !sameDay(at, line.at)) sep(<DaySep key={`day:${p.id}`} at={at} />);
        else if (line.end && at - line.end >= GAP_MS) sep(<GapSep key={`gap:${p.id}`} text={`${span(at - line.end)} después`} />);
      }
      if (showAway && !line.away && at >= since!) {
        line.away = true;
        sep(<AwaySep key="away" since={since!} />);
      }
      // La parte anterior a esta (para saber si la respuesta de Pilas abre aquí).
      const before = line.kind;
      line.kind = p.kind;
      if (!tramo || (at && !sameMinute(at, tramo.at))) {
        close();
        tramo = { key: p.id, at, rows: [] };
      }
      tramo.rows.push(
        <div key={p.id} data-part={p.id} className={`tp k-${p.kind}${before && before !== p.kind ? ` after-${before}` : ""}`}>
          <div className="tp-b">
            {/* Cada respuesta de Pilas abre con su marca (la primera parte que lo dice, no cada fragmento). */}
            {p.kind === "say" && before && before !== "say" && (
              <div className="who pilas" aria-label="Pilas">
                <BrandMark size={14} />
                Pilas
              </div>
            )}
            <ErrorBoundary name="mensaje">
              <ChatPart part={p} tip={p.id === tip} onView={onView} onOpenResults={onOpenResults} onChoose={onChoose} onPreview={onPreview} onFork={p.id === turns[0]?.id ? undefined : onFork} live={subagents} records={records} />
            </ErrorBoundary>
          </div>
        </div>,
      );
      if (at && p.end && p.end - at >= GAP_MS) tramo.rows.push(<GapSep key={`long:${p.id}`} long text={`${span(p.end - at)} · terminó ${hm(p.end)}`} />);
      if (at) line.at = at;
      line.end = Math.max(line.end, p.end ?? at);
    });
    close();
    return { pre, rows };
  };
  const olderButton = (n: number) =>
    n > 0 && (
      <div className="chat-more">
        <button type="button" className="linkbtn" onClick={more}>
          {n === 1 ? "Mostrar el mensaje anterior" : `Mostrar ${Math.min(CHAT_PAGE, n)} mensajes anteriores`}
        </button>
        <span className="muted">· {n} sin mostrar</span>
      </div>
    );
  const first = turns[0]?.from ?? items.length;
  const body: ReactNode[] = [];
  if (hidden < first) {
    const { pre, rows } = rowsOf(loose);
    body.push(<Fragment key="lead">{olderButton(hidden)}{pre}{rows}</Fragment>);
  }
  for (const t of turns) {
    const byHand = manual[t.id];
    const cutHere = t.from < hidden; // la ventana lo cortó, o quedó entero antes de ella
    const whileAway = showAway && t.end >= since! && t.at <= backAt;
    const isOpen = byHand ?? ((t.n > folded || whileAway) && t.to > hidden);
    if (!isOpen) {
      if (t.at && (!line.at || !sameDay(t.at, line.at))) body.push(<DaySep key={`day:${t.id}`} at={t.at} />);
      body.push(<TurnLine key={t.id} id={t.id} n={t.n} text={t.text} at={t.at} ms={t.at ? t.end - t.at : 0} onFold={onFold} />);
      if (t.at) line.at = t.at;
      line.end = Math.max(line.end, t.end);
      line.kind = "";
      continue;
    }
    // Abierto a mano, entero; si no, lo que la ventana alcanza. El mensaje que sigue entra para saber si
    // contestaste sus opciones, y se quita.
    const own = !cutHere ? (byTurn.get(t.id) ?? []) : byHand ? groupItems(items.slice(t.from, t.to + 1)).filter((p) => p.kind !== "user" || p.id === t.id) : loose;
    const { pre, rows } = rowsOf(own);
    const st = turnStats(own);
    // Entre un paso y el siguiente nada corre, pero el turno sigue: todavía no entrega.
    const open = st.open || (!!working && t === turns[turns.length - 1]);
    // El día y los huecos van sueltos, con la misma llave plegado y abierto: al plegar un turno no parpadean.
    body.push(
      ...pre,
      <Turn key={t.id} id={t.id} n={t.n} start={t.at || st.start} end={open ? null : st.end} steps={st.steps} files={st.files} proof={st.proof} delivered={(delivered || t !== turns[turns.length - 1]) && !st.cut} onOpenResults={onOpenResults} onFold={onFold}>
        {cutHere && !byHand && olderButton(hidden - t.from)}
        {rows}
      </Turn>,
    );
  }

  return (
    <>
      <div className="stream conv-scroll" ref={scrollRef} onScroll={onScroll} onClickCapture={onToggle} onKeyDownCapture={onToggleKey} onWheel={onWheel}>
        {showAway && (
          <AwayBar
            since={since!}
            backAt={backAt}
            parts={afterAway}
            endedAt={endedAt}
            onFrom={() => toMarker(true)}
            onEnd={() => {
              unpin();
              rejoin();
              scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: glide() });
            }}
            onClose={() => setAwayOff(since)}
          />
        )}
        <div className="conv-col">
          {children}
          <SeekContext.Provider value={found}>{body}</SeekContext.Provider>
          {tail}
        </div>
      </div>
      {finding ? (
        <ConvFind key={resetKey} items={items} turns={turns} reading={reading} focus={finding} onTurn={goTurn} onHit={goHit} onQuery={onQuery} onClose={() => onFindClose?.()} />
      ) : (
        <TurnPile turns={turns} at={reading} onGo={goTurn} />
      )}
      {viewer && <OutputViewer title={viewer.title} text={viewer.text} onClose={() => setViewer(null)} />}
    </>
  );
}

/** Algo de la conversación que no se debe mover de su altura en la vista. `n`: qué letra de su texto es. */
type Mark = { at: Range | Element; top: number; n: number };
const BLOCKS = "p, li, pre, tr, .steps-head, [data-item], [data-turn]";
const letter = (r: Range, t: Text, i: number) => (r.setStart(t, i), r.setEnd(t, Math.min(i + 1, t.length)));
/** Dónde se ve. El párrafo que se está escribiendo cambia de texto entero y la marca se encoge a su primera letra: antes regresa a la suya. */
function markBox({ at, n }: Mark): DOMRect | null {
  if (at instanceof Range && at.collapsed) {
    const t = at.startContainer;
    if (!(t instanceof Text) || t.length <= n) return null;
    letter(at, t, n);
  }
  const b = at.getBoundingClientRect();
  return b.height ? b : null;
}

/** Lo que tapa arriba el encabezado de vidrio (work.css › --cab-pad), con su aire. */
const padTop = (el: Element) => parseFloat(getComputedStyle(el).paddingTop) || 0;
/** Lo encontrado puede estar a la derecha, en un bloque de código o una tabla que se desplaza: se trae a la vista. */
function showAcross(r: Range, until: Element) {
  for (let p = r.startContainer.parentElement; p && p !== until; p = p.parentElement) {
    if (p.scrollWidth <= p.clientWidth + 1 || !/auto|scroll/.test(getComputedStyle(p).overflowX)) continue;
    const a = r.getBoundingClientRect();
    const b = p.getBoundingClientRect();
    if (a.left < b.left + 16 || a.right > b.right - 16) p.scrollLeft += a.left - b.left - b.width / 3;
  }
}
/** Dónde se pintó un mensaje o un paso. */
const itemEl = (root: Element, id: string) => root.querySelector<HTMLElement>(`[data-item="${CSS.escape(id)}"], [data-part="${CSS.escape(id)}"]`);
const NO_FOLDS: Record<string, boolean> = {};
const NO_AGENTS: SubagentView[] = [];
const NO_RECORDS: Record<string, SubagentRecord> = {};

/** Lo que hizo un turno: cuándo, cuánto, cuántos pasos y qué archivos tocó; si algo sigue abierto, no cerró. */
function turnStats(ps: Part[]) {
  let steps = 0;
  const files = new Set<string>();
  let start = 0;
  let end = 0;
  let open = false;
  let proof: Proof = null;
  let edited = false;
  let cut = false; // acabó porque lo paraste o por un error: hizo cosas, pero no entregó
  for (const p of ps) {
    if (p.kind === "error" || (p.kind === "notice" && p.text === STOPPED)) cut = true;
    else if (p.kind !== "notice") cut = false;
    if (p.at && (!start || p.at < start)) start = p.at;
    // El fin es lo último que se sabe: el fin de un paso o, si no lo trae (una respuesta, los subagentes),
    // cuándo apareció. Solo con `end`, un turno que acaba en una respuesta duraba «0 s».
    const last = Math.max(p.end ?? 0, p.at ?? 0);
    if (last > end) end = last;
    if (p.kind === "steps") {
      steps += p.steps.length;
      if (p.steps.some((s) => (s.kind === "tool" ? s.item.status === "running" : s.streaming))) open = true;
      for (const s of p.steps) if (edited && s.kind === "tool") proof = testRun(s.item) ?? proof;
    }
    if (p.kind === "say" && p.item.streaming) open = true;
    if (p.kind === "edit") {
      steps++;
      const path = (p.item.args as { path?: unknown } | undefined)?.path;
      if (typeof path === "string") files.add(path);
      proof = "untested";
      edited = true;
    }
    if (p.kind === "agents") {
      steps += p.tools.length;
      if (proof === "untested") proof = null; // pudo probarlo el subagente: no se afirma nada
      if (p.tools.some((t) => t.status === "running")) open = true;
    }
  }
  return { start, end, open, cut, steps, files: [...files], proof: files.size ? proof : null };
}

/** Lo que pasó en un mismo minuto, con su hora al lado: se queda a la vista mientras lo recorres. */
function Stretch({ at, children }: { at: number; children: ReactNode }) {
  return (
    <div className="tp-g">
      {at > 0 && (
        <time className="tp-t" dateTime={new Date(at).toISOString()} title={`${dayLabel(at)}, ${hms(at)}`}>
          {!sameDay(at, Date.now()) && <span>{dayShort(at)}</span>}
          {hm(at)}
        </time>
      )}
      <div className="tp-rows">{children}</div>
    </div>
  );
}

/** «Hoy · jueves 11 de diciembre» (al empezar y cada vez que cambia el día). */
function DaySep({ at }: { at: number }) {
  return (
    <div className="day-sep">
      <span>{dayLabel(at)}</span>
    </div>
  );
}

/** «2 h después» (nada pasó en ese rato) o, bajo un paso largo, «1 h 55 min · terminó 14:05». */
function GapSep({ text, long }: { text: string; long?: boolean }) {
  return (
    <div className={`gap-sep${long ? " is-dur" : ""}`}>
      <span className="rule" />
      <span>{text}</span>
      <span className="rule" />
    </div>
  );
}

/** Dónde empieza lo que pasó mientras no estabas. */
function AwaySep({ since }: { since: number }) {
  return (
    <div className="away-sep">
      <span className="lbl">
        <Icon name="clock" small />
        Desde que te fuiste · {whenAt(since)}
      </span>
      <span className="rule" />
    </div>
  );
}

/** Arriba de la conversación al volver: qué pasó mientras no estabas, y para ir ahí o al final. */
function AwayBar({ since, backAt, parts, endedAt, onFrom, onEnd, onClose }: { since: number; backAt: number; parts: Part[]; endedAt: number | null; onFrom: () => void; onEnd: () => void; onClose: () => void }) {
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const steps = parts.reduce((a, p) => a + (p.kind === "steps" ? p.steps.filter((s) => s.kind === "tool").length : 0), 0);
  const agents = parts.reduce((a, p) => a + (p.kind === "agents" ? p.tools.length : 0), 0);
  const edits = parts.filter((p) => p.kind === "edit").length;
  const what = [steps && n(steps, "paso", "pasos"), agents && n(agents, "subagente", "subagentes"), edits && n(edits, "archivo cambiado", "archivos cambiados")].filter(Boolean).join(", ");
  const ended = endedAt && endedAt >= since && endedAt <= backAt ? ` · terminó ${atTime(endedAt)}` : "";
  return (
    <div className="away-bar" role="status">
      <Icon name="clock" small />
      <span className="txt">
        <b>Mientras no estabas</b> ({whenRange(since, backAt)}): {what || "siguió la conversación"}
        {ended}
      </span>
      <button type="button" className="linkbtn" onClick={onFrom}>
        Desde {sameDay(since, backAt) ? `las ${hm(since)}` : `el ${dayShort(since)}`}
      </button>
      <button type="button" className="linkbtn" onClick={onEnd}>
        Al final
      </button>
      <button type="button" className="iconbtn" title="Entendido" aria-label="Entendido" onClick={onClose}>
        <Icon name="x" small />
      </button>
    </div>
  );
}
