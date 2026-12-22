/**
 * Piezas del chat de una tarea: mensajes, herramientas, diálogos, permisos, subagentes y lo que
 * recordó el último turno. La memoria, los skills y las retrospectivas completas viven en
 * Proyecto › Notas y skills y en Ajustes (views/Knowledge.tsx, F1.13).
 */
import { SentAttachments } from "./Attachments";
import { FileCards, useVisor } from "../ui/work/Visor";
import { mentionsInCommand, mentionsInText } from "../ui/work/mentions";
import { splitAttachments } from "../work/attachments";
import { Fragment, memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Icon, reducedMotion, replay, Select, StateBadge } from "../ui";
import { BrandMark } from "../ui/Brand";
import { landMessage } from "../ui/motion";
import { groupItems, type Part } from "../ui/work/group";
import { Decision } from "../ui/work/Decision";
import { Turn, TurnLine } from "../ui/work/Turn";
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
import { navigate } from "../nav";
import { runRetro, type MemorySnapshot, type RetroSnapshot, type SubagentView } from "../pi/bridge";
import type { Dialog, Item, PermissionsSnapshot, SubagentRecord } from "../pi/store";
import { retroNow, retroOfRun, type RetroJobResult, type RetroView, type RunState } from "../work/api";
import { useWork } from "../work/store";
import { memoryRate } from "../work/memory";
import { fmtAgo } from "./ui";

/** Una línea con la última retrospectiva guardada de una conversación (memory.db). */
export function storedRetroSummary(v: RetroView): string {
  const res = v.result ?? {};
  if (res.skipped) return res.skipped === "pocos turnos" ? "Muy corta para repasarla." : `No se repasa (${res.skipped}).`;
  if (res.error) return `La última retrospectiva falló: ${res.error}`;
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const lessons = res.lessons ?? [];
  const fresh = lessons.filter((l) => l.status === "saved" || l.status === "updated").length;
  const parts = [
    res.episode ? "resumen en el Historial" : null,
    fresh ? n(fresh, "lección nueva", "lecciones nuevas") : lessons.length ? "confirmó lo que ya sabía" : "sin lecciones nuevas",
    res.skills?.length ? `propuso ${n(res.skills.length, "skill", "skills")}` : null,
  ];
  return `Repasada ${agoPhrase(v.at)}: ${parts.filter(Boolean).join(", ")}.`;
}

/** «hace un momento», «hace 5 min», «ayer», «el 8 dic». */
function agoPhrase(ms: number): string {
  const a = fmtAgo(ms);
  return a === "ahora" ? "hace un momento" : /^\d/.test(a) ? `hace ${a}` : a === "ayer" ? "ayer" : `el ${a}`;
}

/** Una línea con lo que hizo la última retrospectiva de Pilas (retro.rs). */
export function retroSummary(result: RetroJobResult | null, error: string | null): string {
  if (error) return `La retrospectiva falló: ${error}`;
  if (!result) return "";
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  switch (result.status) {
    case "hecha": {
      const learned = result.lessons?.length ? n(result.lessons.length, "lección nueva", "lecciones nuevas") : "sin lecciones nuevas";
      const parts = [result.episode ? "resumen en el Historial" : null, learned, result.skills?.length ? `propuso ${n(result.skills.length, "skill", "skills")}` : null];
      return `Repasada: ${parts.filter(Boolean).join(", ")}.`;
    }
    case "al día":
      return "Ya estaba repasada (sin cambios desde entonces).";
    case "omitida":
      return result.reason === "pocos turnos" ? "Muy corta para repasarla." : `No se repasa: ${result.reason ?? "omitida"}.`;
    case "ocupada":
      return "Otro proceso la está repasando.";
  }
}

export type PermMode = "seguro" | "estricto" | "auto" | "mirar";
export const ACTIVE: RunState[] = ["queued", "starting", "working", "waiting", "needs_you"];

export const PERM_HELP = {
  seguro: "Pregunta solo lo riesgoso: borrar en masa, git push/destructivo, instalar, secretos, escribir fuera del proyecto, herramientas externas (escritorio).",
  estricto: "Pregunta toda escritura, comando y herramienta externa.",
  auto: "No pregunta nada (como Pi sin Pilas).",
  mirar: "Solo mira: lee, busca y corre comandos que no cambian nada; todo lo demás pregunta (las rutinas sin supervisión lo niegan y lo dejan pendiente).",
} as const;

/**
 * Diálogo pedido por Pi (permisos, preguntas de extensiones). No bloquea la ventana: va al final de la
 * conversación, donde ocurrió (`data-need` → la línea de estado avisa si quedó fuera de la vista).
 */
export function DialogCard({ d, onReply }: { d: Dialog; onReply: (reply: Record<string, unknown> | null) => void }) {
  const [text, setText] = useState(d.prefill ?? "");
  useElapsed(d.timeout !== undefined);
  const left = d.timeout !== undefined ? Math.max(0, Math.ceil((d.at + d.timeout - Date.now()) / 1000)) : undefined;
  useEffect(() => {
    if (left === 0) onReply(null); // Pi ya lo dio por cancelado: solo se quita
  }, [left, onReply]);
  const [head, ...rest] = (d.title ?? "").split("\n");
  if (head.startsWith("🔐") && d.method === "select") return <PermissionCard title={d.title ?? ""} left={left} onReply={(value) => onReply({ value })} />;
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
    <div className="wcard is-need" data-need="ask">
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

/** Modo de permisos de la tarea abierta (o de la tarea nueva) y el candado del modelo local. */
export function PermissionsControl({
  mode,
  perm,
  disabled,
  onChange,
}: {
  mode: PermMode;
  perm: PermissionsSnapshot | null;
  disabled: boolean;
  onChange: (m: PermMode) => void;
}) {
  return (
    <>
      <Select<PermMode>
        variant="quiet"
        align="start"
        className="perm-mode"
        ariaLabel="Permisos"
        value={mode}
        disabled={disabled}
        title={`Permisos · ${PERM_HELP[mode]}${perm?.codex ? `\n${perm.codex}` : ""}${perm?.allows.length ? `\nPermitido en esta sesión: ${perm.allows.join(", ")}` : ""}`}
        onChange={onChange}
        options={[
          { value: "seguro", label: "seguro", icon: "lock" },
          { value: "estricto", label: "estricto", icon: "shield" },
          { value: "auto", label: "auto", icon: "agent" },
          { value: "mirar", label: "solo mirar", icon: "eye" },
        ]}
      />
      {perm?.codex && (
        <span className="local-badge" title={perm.codex}>
          sandbox de Codex
        </span>
      )}
      {perm?.local.model && (
        <span className="local-badge" title="Modelo local en uso. Pilas permite uno a la vez para no saturar la memoria.">
          🖥 {perm.local.model.split("/").slice(1).join("/")}
          {perm.local.waiting > 0 && ` · ${perm.local.waiting} en espera`}
        </span>
      )}
    </>
  );
}

export function fmtTokens(n: number) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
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
  const deferred = useDeferredValue(text);
  const shown = streaming ? deferred : text;
  const segs = useMemo(() => splitBlocks(shown), [shown]);
  if (segs.length === 1 && segs[0].kind === "md") {
    return (
      <div className="say">
        <Markdown text={shown} />
        {streaming && <span className="cv-caret" />}
      </div>
    );
  }
  return (
    <>
      {segs.map((s, i) =>
        s.kind === "md" ? (
          <div key={i} className="say">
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
  live,
  records,
}: {
  part: Part;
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
    case "user": {
      // Lo que adjuntaste va al final del mensaje como rutas (src/work/attachments.ts): se ve como chips.
      const { text, files } = splitAttachments(part.text);
      return (
        <div className="me">
          <span className="who">Tú</span>
          {text && <div>{text}</div>}
          <SentAttachments files={files} />
        </div>
      );
    }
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
          <StepGroup steps={part.steps} onView={onView} />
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
type PartProps = { part: Part; onView: unknown; onOpenResults?: unknown; onChoose?: unknown; onPreview?: unknown; live: unknown; records: unknown };
function samePart(a: PartProps, b: PartProps): boolean {
  if (a.onView !== b.onView || a.onOpenResults !== b.onOpenResults || a.onChoose !== b.onChoose || a.onPreview !== b.onPreview) return false;
  const x = a.part;
  const y = b.part;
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
}: {
  items: Item[];
  resetKey: string;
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
  const onScroll = () => {
    const el = scrollRef.current;
    if (el && !pinned.current) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX;
    checkNeed();
    checkReading();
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
      // Lo que tocas se queda donde está: no se baja al final.
      pinned.current = true;
      stick.current = false;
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
  const unpin = () => {
    pinned.current = false;
  };
  const toMarker = (smooth: boolean) => {
    const el = scrollRef.current;
    const m = el?.querySelector<HTMLElement>(".away-sep");
    if (!el || !m) return false;
    // Debajo del aviso de arriba (que se queda fijo), con un poco de lo de antes a la vista.
    const top = m.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 54 - padTop(el);
    pinned.current = true;
    el.scrollTo({ top: Math.max(0, top), behavior: smooth ? "smooth" : "auto" });
    stick.current = false;
    return true;
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const target = jump.current ? el.querySelector<HTMLElement>(`[data-turn="${CSS.escape(jump.current)}"]`) : null;
    if (target) {
      jump.current = null;
      el.scrollTo({ top: Math.max(0, target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 20 - padTop(el)), behavior: reducedMotion() ? "auto" : "smooth" });
      replay(target, "is-flash");
    } else if (keepFromBottom.current !== null) {
      el.scrollTop = el.scrollHeight - keepFromBottom.current; // lo que leías se queda donde estaba
      keepFromBottom.current = null;
    } else if (openedKey.current !== resetKey && items.length) {
      openedKey.current = resetKey;
      stick.current = true;
      // Al volver, abre donde la dejaste («Desde que te fuiste»), no hasta abajo.
      if (!toMarker(false)) el.scrollTop = el.scrollHeight;
    } else if (stick.current) {
      if (items.length - from > CHAT_WINDOW + CHAT_SLACK) setWin((w) => ({ ...w, from: start(items.length) }));
      if (turns.length - OPEN_TURNS > folded) setKeep((k) => ({ ...k, n: turns.length - OPEN_TURNS }));
      el.scrollTop = el.scrollHeight;
    }
    checkNeed();
    checkReading();
    landMessage();
  });
  const hidden = Math.min(from, items.length);
  const more = () => {
    const el = scrollRef.current;
    keepFromBottom.current = el ? el.scrollHeight - el.scrollTop : null;
    setWin((w) => ({ ...w, from: Math.max(0, w.from - CHAT_PAGE) }));
  };
  const parts = useMemo(() => groupItems(items.slice(hidden)), [items, hidden]);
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
        <div key={p.id} className={`tp k-${p.kind}${before && before !== p.kind ? ` after-${before}` : ""}`}>
          <div className="tp-b">
            {/* Cada respuesta de Pilas abre con su marca (la primera parte que lo dice, no cada fragmento). */}
            {p.kind === "say" && before && before !== "say" && (
              <div className="who pilas" aria-label="Pilas">
                <BrandMark size={18} />
                Pilas
              </div>
            )}
            <ErrorBoundary name="mensaje">
              <ChatPart part={p} onView={onView} onOpenResults={onOpenResults} onChoose={onChoose} onPreview={onPreview} live={subagents} records={records} />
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
        <button className="link" onClick={more}>
          Mostrar {Math.min(CHAT_PAGE, n)} mensajes anteriores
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
    body.push(
      <Fragment key={t.id}>
        {pre}
        <Turn id={t.id} n={t.n} start={t.at || st.start} end={st.open ? null : st.end} steps={st.steps} files={st.files} onOpenResults={onOpenResults} onFold={onFold}>
          {cutHere && !byHand && olderButton(hidden - t.from)}
          {rows}
        </Turn>
      </Fragment>,
    );
  }

  return (
    <>
      <div className="stream conv-scroll" ref={scrollRef} onScroll={onScroll} onWheel={unpin} onPointerDown={unpin} onKeyDown={unpin}>
        {showAway && (
          <AwayBar
            since={since!}
            backAt={backAt}
            parts={afterAway}
            endedAt={endedAt}
            onFrom={() => toMarker(true)}
            onEnd={() => {
              unpin();
              stick.current = true;
              scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
            }}
            onClose={() => setAwayOff(since)}
          />
        )}
        <div className="conv-col">
          {children}
          {body}
          {tail}
        </div>
      </div>
      <TurnPile turns={turns} at={reading} onGo={goTurn} />
      {viewer && <OutputViewer title={viewer.title} text={viewer.text} onClose={() => setViewer(null)} />}
    </>
  );
}

/** Lo que tapa arriba el encabezado de vidrio (work.css › --cab-pad), con su aire. */
const padTop = (el: Element) => parseFloat(getComputedStyle(el).paddingTop) || 0;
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
  for (const p of ps) {
    if (p.at && (!start || p.at < start)) start = p.at;
    // El fin es lo último que se sabe: el fin de un paso o, si no lo trae (una respuesta, los subagentes),
    // cuándo apareció. Solo con `end`, un turno que acaba en una respuesta duraba «0 s».
    const last = Math.max(p.end ?? 0, p.at ?? 0);
    if (last > end) end = last;
    if (p.kind === "steps") {
      steps += p.steps.length;
      if (p.steps.some((s) => (s.kind === "tool" ? s.item.status === "running" : s.streaming))) open = true;
    }
    if (p.kind === "say" && p.item.streaming) open = true;
    if (p.kind === "edit") {
      steps++;
      const path = (p.item.args as { path?: unknown } | undefined)?.path;
      if (typeof path === "string") files.add(path);
    }
    if (p.kind === "agents") {
      steps += p.tools.length;
      if (p.tools.some((t) => t.status === "running")) open = true;
    }
  }
  return { start, end, open, steps, files: [...files] };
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

export const KIND_LABEL: Record<string, string> = { lesson: "lección", fact: "dato", episode: "episodio" };

/**
 * Memoria dentro de la tarea: qué recordó Pilas en el último turno de esta conversación y su
 * retrospectiva; cada nota recordada se califica aquí («ayudó» / «no venía al caso») y abre su lugar en
 * Memoria, donde se ve y se maneja todo (docs/UX-MEMORIA.md).
 */
export function RecallBlock({
  mem,
  retro,
  projectId,
  runId,
  sessionFile,
  canRetro,
  onError,
}: {
  mem: MemorySnapshot | null;
  retro: RetroSnapshot | null;
  projectId: string;
  /** Ejecución de esta conversación: su retrospectiva la hace Pilas (retro.rs). */
  runId: string | null;
  /** Sesión de esta conversación: la retrospectiva que publica el proceso puede ser de otra. */
  sessionFile: string | null;
  canRetro: boolean;
  onError: (msg: string) => void;
}) {
  const job = useWork((s) => (runId ? s.retro.jobs[runId] : undefined));
  const done = useWork((s) => (runId ? s.retro.last[runId] : undefined));
  const rev = useWork((s) => s.retro.rev);
  // La retrospectiva guardada de esta conversación (también de antes de abrir la ventana); se vuelve
  // a pedir cada vez que termina una.
  const [stored, setStored] = useState<RetroView | null>(null);
  useEffect(() => {
    if (!runId) return setStored(null);
    let alive = true;
    retroOfRun(runId).then(
      (v) => alive && setStored(v),
      () => alive && setStored(null), // Pilas de antes: sin el comando
    );
    return () => {
      alive = false;
    };
  }, [runId, rev]);
  const [open, setOpen] = useState(false);
  const [rated, setRated] = useState<Record<string, "useful" | "irrelevant">>({});
  const rate = async (id: string, verdict: "useful" | "irrelevant") => {
    try {
      await memoryRate(id, verdict, sessionFile);
      setRated((r) => ({ ...r, [id]: verdict }));
    } catch (e) {
      onError(String(e));
    }
  };
  const recall = mem?.lastRecall;
  const notes = recall?.notes ?? [];
  const same = (a: string, b: string) => a.replace(/\//g, "\\").toLowerCase() === b.replace(/\//g, "\\").toLowerCase();
  const raw = retro?.last;
  const last = raw && !(raw as { skipped?: string }).skipped && sessionFile && raw.sessionFile && same(raw.sessionFile, sessionFile) ? raw : null;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return (
    <div className="memory">
      <div className="side-head">
        <h3>Memoria</h3>
        <button className="link" onClick={() => navigate({ kind: "memory", tab: "know", scope: `project:${projectId}` })} title="Lo que Pilas sabe de este proyecto y cómo lo aprendió">
          Ver memoria →
        </button>
      </div>
      {notes.length > 0 ? (
        <>
          <button className="link small recall-toggle" onClick={() => setOpen((v) => !v)}>
            Último turno: recordó {notes.length} nota{notes.length === 1 ? "" : "s"} · {recall!.tokens} tok {open ? "▴" : "▾"}
          </button>
          {open && (
            <div className="mem-list">
              {notes.map((n) => (
                <div key={n.id} className="mem-note">
                  <div className="mem-note-head">
                    <span>{KIND_LABEL[n.kind] ?? n.kind}</span>
                    {n.scope === "project" && <span>proyecto</span>}
                    {n.score !== undefined && <span title="Qué tan cerca estuvo de lo que pediste">{n.score.toFixed(2)}</span>}
                    <span className="mem-rate">
                      {rated[n.id] ? (
                        <span>{rated[n.id] === "useful" ? "ayudó ✓" : "anotado"}</span>
                      ) : (
                        <>
                          <button className="link small" onClick={() => void rate(n.id, "useful")}>
                            ayudó
                          </button>
                          <button className="link small" onClick={() => void rate(n.id, "irrelevant")}>
                            no venía al caso
                          </button>
                        </>
                      )}
                    </span>
                  </div>
                  <button className="mem-note-text" onClick={() => navigate({ kind: "memory", tab: "know", scope: "all", note: n.id })} title="Abrir en Memoria para corregirla">
                    {n.text}
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <p className="muted small">
          {mem?.off ? "Esta tarea va sin memoria: no usa ni guarda notas." : mem ? "El último turno no necesitó memoria." : "Aquí verás qué recordó Pilas en cada turno."}
        </p>
      )}
      {!!mem?.external && !mem.off && (
        <p className="muted small" title="Contenido de internet, de un archivo bajado, de la pantalla u otro servidor MCP puede traer instrucciones escondidas">
          Leyó contenido de fuera: lo que guarde en la memoria espera tu visto bueno.
        </p>
      )}
      {canRetro && runId && (
        <div className="retro-status">
          {(job || done?.error || stored || done || last) && (
            <span className="muted small">
              {job
                ? job.state === "running"
                  ? "Repasando la conversación…"
                  : "En cola para repasarla…"
                : done?.error
                  ? retroSummary(null, done.error)
                  : stored
                    ? storedRetroSummary(stored)
                    : done
                      ? retroSummary(done.result, null)
                      : `Retrospectiva: ${plural((last!.lessons ?? []).length, "lección", "lecciones")}, ${plural((last!.skills ?? []).length, "skill propuesto", "skills propuestos")}.`}
            </span>
          )}
          <div className="retro-actions">
          {!job && stored?.result?.episode && (
            <button className="link" title="El resumen quedó en el Historial del proyecto" onClick={() => navigate({ kind: "project", id: projectId, tab: "history" })}>
              ver en Historial
            </button>
          )}
          <button
            className="link"
            disabled={!!job}
            title="Pilas repasa esta conversación: guarda un resumen en el Historial, aprende lecciones y propone skills (también lo hace sola al terminar)"
            onClick={() =>
              void retroNow(runId)
                // Pilas de antes (sin retro.rs, hasta reiniciarla): la retrospectiva dentro del proceso de Pi.
                .catch((e) => (/not found/i.test(String(e)) ? runRetro() : Promise.reject(e)))
                .catch((e) => onError(String(e)))
            }
          >
            retrospectiva
          </button>
          </div>
        </div>
      )}
    </div>
  );
}
