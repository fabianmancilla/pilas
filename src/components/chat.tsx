/**
 * Piezas del chat de una tarea: mensajes, herramientas, diálogos, permisos, subagentes y lo que
 * recordó el último turno. La memoria, los skills y las retrospectivas completas viven en
 * Proyecto › Notas y skills y en Ajustes (views/Knowledge.tsx, F1.13).
 */
import { useDeferredValue, useEffect, useState } from "react";
import { Markdown } from "./Markdown";
import { navigate } from "../nav";
import { runRetro, steerSubagent, stopSubagent, type MemorySnapshot, type RetroSnapshot, type SubagentView } from "../pi/bridge";
import type { Dialog, Item, PermissionsSnapshot } from "../pi/store";
import type { RunState } from "../work/api";

export type PermMode = "seguro" | "estricto" | "auto";
export const ACTIVE: RunState[] = ["queued", "starting", "working", "waiting", "needs_you"];

export const PERM_HELP = {
  seguro: "Pregunta solo lo riesgoso: borrar en masa, git push/destructivo, instalar, secretos, escribir fuera del proyecto, herramientas externas (escritorio).",
  estricto: "Pregunta toda escritura, comando y herramienta externa.",
  auto: "No pregunta nada (como Pi sin Pilas).",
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
  const v = args.command ?? args.path ?? args.file_path ?? args.task ?? args.pattern ?? args.text ?? args.name ?? args.query ?? (args.pid ? `pid ${args.pid}` : "");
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

export function ToolCard({ item }: { item: Extract<Item, { kind: "tool" }> }) {
  useElapsed(item.status === "running");
  const elapsed = item.durationMs ?? Date.now() - item.startedAt;
  return (
    <div className={`tool tool-${item.status}`}>
      <div className="tool-head">
        <span className="dot" />
        <strong>{item.name.startsWith("mcp__escritorio__") ? `🖥 ${item.name.slice(17)}` : item.name}</strong>
        <span className="muted">{argSummary(item.args)}</span>
        <span className="tool-time">{elapsed > 0 ? fmtMs(elapsed) : ""}</span>
      </div>
      {item.image && (
        <img className="tool-shot" src={item.image} alt="captura" title="Clic para abrir en grande" onClick={() => window.open(item.image, "_blank")} />
      )}
      {item.output && <pre className="tool-output">{item.output.slice(-2000)}</pre>}
    </div>
  );
}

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

export function ChatItem({ item }: { item: Item }) {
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
  sessionFile,
  canRetro,
  onError,
}: {
  mem: MemorySnapshot | null;
  retro: RetroSnapshot | null;
  projectId: string;
  /** Sesión de esta conversación: la retrospectiva que publica el proceso puede ser de otra. */
  sessionFile: string | null;
  canRetro: boolean;
  onError: (msg: string) => void;
}) {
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
      {canRetro && (
        <div className="retro-head">
          <span className="muted small">
            {retro?.running
              ? "revisando la conversación…"
              : last
                ? `retrospectiva: ${plural((last.lessons ?? []).length, "lección", "lecciones")}, ${plural((last.skills ?? []).length, "skill propuesto", "skills propuestos")}`
                : ""}
          </span>
          <button
            className="link"
            disabled={!!retro?.running}
            title="Revisa esta conversación: guarda un resumen, aprende lecciones y propone skills (el resultado queda en Notas y skills)"
            onClick={() => void runRetro().catch((e) => onError(String(e)))}
          >
            retrospectiva
          </button>
        </div>
      )}
    </div>
  );
}
