/**
 * Piezas del chat de una tarea: mensajes, herramientas, diálogos, permisos, subagentes y lo que
 * recordó el último turno. La memoria, los skills y las retrospectivas completas viven en
 * Proyecto › Notas y skills y en Ajustes (views/Knowledge.tsx, F1.13).
 */
import { memo, useDeferredValue, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Markdown } from "./Markdown";
import { ErrorBoundary } from "./ErrorBoundary";
import { navigate } from "../nav";
import { runRetro, steerSubagent, stopSubagent, type MemorySnapshot, type RetroSnapshot, type SubagentView } from "../pi/bridge";
import type { Dialog, Item, PermissionsSnapshot } from "../pi/store";
import { retroNow, retroOfRun, type RetroJobResult, type RetroView, type RunState } from "../work/api";
import { useWork } from "../work/store";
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

/** Diálogo pedido por Pi (permisos, preguntas de extensiones). No bloquea la ventana. */
export function DialogCard({ d, onReply }: { d: Dialog; onReply: (reply: Record<string, unknown> | null) => void }) {
  const [text, setText] = useState(d.prefill ?? "");
  useElapsed(d.timeout !== undefined);
  const left = d.timeout !== undefined ? Math.max(0, Math.ceil((d.at + d.timeout - Date.now()) / 1000)) : undefined;
  useEffect(() => {
    if (left === 0) onReply(null); // Pi ya lo dio por cancelado: solo se quita
  }, [left, onReply]);
  const [head, ...rest] = (d.title ?? "").split("\n");
  const body = [rest.join("\n"), d.message].filter(Boolean).join("\n");
  const permission = head.startsWith("🔐");
  return (
    <div className={`dialog ${permission ? "dialog-perm" : ""}`}>
      <div className="dialog-head">
        <strong>{head || "Pi pregunta"}</strong>
        {left !== undefined && <span className="muted small">{left >= 60 ? `${Math.ceil(left / 60)} min` : `${left} s`}</span>}
      </div>
      {body && <pre className="dialog-body">{body}</pre>}
      {d.method === "select" && (
        <div className="dialog-actions">
          {(d.options ?? []).map((o, i) => (
            <button key={o} className={i === 0 ? "primary" : /rechaz|cancel|no\b/i.test(o) ? "danger" : ""} onClick={() => onReply({ value: o })}>
              {o}
            </button>
          ))}
        </div>
      )}
      {d.method === "confirm" && (
        <div className="dialog-actions">
          <button className="primary" onClick={() => onReply({ confirmed: true })}>Sí</button>
          <button className="danger" onClick={() => onReply({ confirmed: false })}>No</button>
        </div>
      )}
      {(d.method === "input" || d.method === "editor") && (
        <>
          <textarea rows={d.method === "editor" ? 6 : 2} value={text} placeholder={d.placeholder} onChange={(e) => setText(e.target.value)} />
          <div className="dialog-actions">
            <button className="primary" onClick={() => onReply({ value: text })}>Enviar</button>
            <button onClick={() => onReply({ cancelled: true })}>Cancelar</button>
          </div>
        </>
      )}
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
      <select
        className="perm-mode"
        value={mode}
        disabled={disabled}
        title={`Permisos · ${PERM_HELP[mode]}${perm?.allows.length ? `\nPermitido en esta sesión: ${perm.allows.join(", ")}` : ""}`}
        onChange={(e) => onChange(e.target.value as PermMode)}
      >
        <option value="seguro">🔐 seguro</option>
        <option value="estricto">🔒 estricto</option>
        <option value="auto">⚠ auto</option>
        <option value="mirar">👁 solo mirar</option>
      </select>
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

export function fmtMs(ms?: number) {
  if (ms === undefined) return "";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function argSummary(args: Record<string, unknown>) {
  const v = args.command ?? args.path ?? args.file_path ?? args.task ?? args.pattern ?? args.text ?? args.name ?? args.query ?? args.summary ?? (args.pid ? `pid ${args.pid}` : "");
  const s = String(v).replace(/\s+/g, " ").trim();
  return s.length > 110 ? `${s.slice(0, 109)}…` : s;
}

export function useElapsed(running: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);
}

/** `memo`: en el chat y en Trabajos solo se vuelve a pintar la herramienta que cambió. */
export const ToolCard = memo(function ToolCard({ item }: { item: Extract<Item, { kind: "tool" }> }) {
  // Esperando un diálogo (el permiso del guardián): no corre, así que no cuenta tiempo.
  const waiting = item.status === "running" ? item.waiting : undefined;
  useElapsed(item.status === "running" && !waiting);
  const elapsed = item.durationMs ?? Date.now() - item.startedAt - (item.waitedMs ?? 0);
  return (
    <div className={`tool tool-${item.status}${waiting ? " tool-waiting" : ""}`}>
      <div className="tool-head">
        <span className="dot" />
        <strong>{item.name.startsWith("mcp__escritorio__") ? `🖥 ${item.name.slice(17)}` : item.name}</strong>
        <span className="muted">{argSummary(item.args)}</span>
        <span className="tool-time">{waiting ? (waiting === "permiso" ? "esperando permiso" : "esperando tu respuesta") : elapsed > 0 ? fmtMs(elapsed) : ""}</span>
      </div>
      {item.image && (
        <img className="tool-shot" src={item.image} alt="captura" title="Clic para abrir en grande" onClick={() => window.open(item.image, "_blank")} />
      )}
      {item.output && <pre className="tool-output">{item.output.slice(-2000)}</pre>}
    </div>
  );
});

/** Texto del asistente en Markdown; durante el streaming se re-renderiza con prioridad baja. */
export function AssistantText({ text, streaming }: { text: string; streaming: boolean }) {
  const deferred = useDeferredValue(text);
  return (
    <div className="msg-text">
      <Markdown text={streaming ? deferred : text} />
      {streaming && <span className="caret" />}
    </div>
  );
}

/**
 * Un mensaje del chat. `memo`: mientras el asistente escribe solo cambia el objeto del último
 * mensaje (store.ts conserva los demás), así que solo ese se vuelve a pintar.
 */
export const ChatItem = memo(function ChatItem({ item }: { item: Item }) {
  switch (item.kind) {
    case "user":
      return <div className="msg msg-user">{item.text}</div>;
    case "assistant":
      return (
        <div className="msg msg-assistant">
          {item.thinking && (
            <details className="thinking" open={item.streaming && !item.text}>
              <summary>razonamiento</summary>
              <pre>{item.thinking}</pre>
            </details>
          )}
          <AssistantText text={item.text} streaming={item.streaming} />
          {item.error && <div className="msg-error">⚠ {item.error}</div>}
          {item.model && <div className="msg-model">{item.model}</div>}
        </div>
      );
    case "tool":
      return <ToolCard item={item} />;
    case "notice":
      return <div className={`notice notice-${item.tone}`}>{item.text}</div>;
  }
});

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
 * va antes de los mensajes (los estados vacíos de la Tarea).
 */
export function ChatWindow({ items, resetKey, children }: { items: Item[]; resetKey: string; children?: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null);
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
  const keepFromBottom = useRef<number | null>(null);
  const openedKey = useRef<string | null>(null);
  const stick = useRef(true);
  const onScroll = () => {
    const el = scrollRef.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX;
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (keepFromBottom.current !== null) {
      el.scrollTop = el.scrollHeight - keepFromBottom.current; // lo que leías se queda donde estaba
      keepFromBottom.current = null;
    } else if (openedKey.current !== resetKey && items.length) {
      openedKey.current = resetKey;
      stick.current = true;
      el.scrollTop = el.scrollHeight;
    } else if (stick.current) {
      if (items.length - from > CHAT_WINDOW + CHAT_SLACK) setWin((w) => ({ ...w, from: start(items.length) }));
      el.scrollTop = el.scrollHeight;
    }
  });
  const hidden = Math.min(from, items.length);
  const more = () => {
    const el = scrollRef.current;
    keepFromBottom.current = el ? el.scrollHeight - el.scrollTop : null;
    setWin((w) => ({ ...w, from: Math.max(0, w.from - CHAT_PAGE) }));
  };
  return (
    <div className="stream" ref={scrollRef} onScroll={onScroll}>
      {children}
      {hidden > 0 && (
        <div className="chat-more">
          <button className="link" onClick={more}>
            Mostrar {Math.min(CHAT_PAGE, hidden)} mensajes anteriores
          </button>
          <span className="muted">· {hidden} sin mostrar</span>
        </div>
      )}
      {items.slice(hidden).map((it) => (
        <ErrorBoundary key={it.id} name="mensaje">
          <ChatItem item={it} />
        </ErrorBoundary>
      ))}
    </div>
  );
}

export const SUB_STATUS: Record<string, string> = {
  queued: "en cola",
  running: "trabajando",
  completed: "listo",
  error: "error",
  stopped: "detenido",
  aborted: "abortado",
};

export function SubagentCard({ a, onError }: { a: SubagentView; onError: (msg: string) => void }) {
  const active = a.status === "running" || a.status === "queued";
  useElapsed(active);
  const elapsed = active && a.startedAt ? Date.now() - a.startedAt : a.durationMs;
  const tone = active ? "running" : a.status === "completed" ? "done" : "error";
  const label = a.name ?? a.type ?? "agente";

  async function steer() {
    const msg = window.prompt(`Corregir a «${label}»:`);
    if (!msg?.trim()) return;
    const r = await steerSubagent(a.id, msg.trim()).catch((e) => ({ success: false, error: String(e) }));
    if (!r.success) onError(`No pude corregir a ${label}: ${r.error}`);
  }
  async function stop() {
    const r = await stopSubagent(a.id).catch((e) => ({ success: false, error: String(e) }));
    if (!r.success) onError(`No pude detener a ${label}: ${r.error}`);
  }

  return (
    <div className={`tool tool-${tone} subagent`} style={{ marginLeft: Math.max(0, (a.depth ?? 1) - 1) * 14 }}>
      <div className="tool-head">
        <span className="dot" />
        <strong>{label}</strong>
        <span className="muted">{a.description}</span>
        <span className="tool-time">{elapsed ? fmtMs(elapsed) : ""}</span>
      </div>
      <div className="sub-meta">
        <span>{SUB_STATUS[a.status ?? ""] ?? a.status}</span>
        {a.model && <span>{a.model}</span>}
        <span>🔧 {a.toolUses ?? 0}</span>
        {a.tokens?.total ? <span>{fmtTokens(a.tokens.total)} tok</span> : null}
        {a.costUsd ? <span>${a.costUsd.toFixed(3)}</span> : null}
        {a.workflowId && <span>workflow</span>}
      </div>
      {a.lastSteer && <div className="sub-steer">↪ {a.lastSteer}</div>}
      {a.error && <pre className="tool-output">{a.error.slice(0, 1200)}</pre>}
      {!a.error && a.result && (
        <div className="sub-result">
          <Markdown text={a.result.slice(0, 4000)} />
        </div>
      )}
      {active && (
        <div className="sub-actions">
          <button onClick={() => void steer()}>↪ Corregir</button>
          <button className="danger" onClick={() => void stop()}>
            ■ Detener
          </button>
        </div>
      )}
    </div>
  );
}

export const KIND_LABEL: Record<string, string> = { lesson: "lección", fact: "dato", episode: "episodio" };

/**
 * Memoria dentro de la tarea: qué recordó Pilas en el último turno de esta conversación y su
 * retrospectiva. Ver y administrar todo (notas, skills, retrospectivas): Proyecto › Notas y skills.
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
        <button className="link" onClick={() => navigate({ kind: "project", id: projectId, tab: "notes" })} title="Memoria, skills y retrospectivas del proyecto">
          Notas y skills →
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
                    <span className="mem-id">{n.id}</span>
                    <span>{KIND_LABEL[n.kind] ?? n.kind}</span>
                    {n.scope === "project" && <span>proyecto</span>}
                    {n.score !== undefined && <span>{n.score.toFixed(2)}</span>}
                  </div>
                  <div>{n.text}</div>
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <p className="muted small">{mem ? "El último turno no necesitó memoria." : "Aquí verás qué recordó Pilas en cada turno."}</p>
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
