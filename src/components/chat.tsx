/**
 * Piezas del chat de una tarea: mensajes, herramientas, diálogos, permisos y paneles
 * (subagentes, skills, memoria y retrospectiva). Antes vivían en App.tsx.
 */
import { useDeferredValue, useEffect, useState } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import { Markdown } from "./Markdown";
import {
  forgetMemory,
  requestMemoryList,
  runRetro,
  steerSubagent,
  stopSubagent,
  applySkill,
  deleteSkill,
  type MemorySnapshot,
  type MemoryNoteView,
  type RetroSnapshot,
  type SubagentView,
  type SkillCandidate,
  type SkillsSnapshot,
} from "../pi/bridge";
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

/** Borrador de skill propuesto por la retrospectiva: se revisa y se aplica con un clic. */
export function SkillCandidateCard({ c, source, onError }: { c: SkillCandidate; source: string; onError: (m: string) => void }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  const patching = c.action === "patch";
  return (
    <div className="retro-item skill-cand">
      <div>
        <span className="retro-tag">{patching ? "mejorar skill" : "skill nuevo"}</span> <strong>{c.name}</strong>: {c.why}
      </div>
      {c.body && (
        <div className="skill-cand-actions">
          <button className="link" onClick={() => setOpen((v) => !v)}>
            {open ? "ocultar borrador" : "ver borrador"}
          </button>
          <button
            className="link"
            disabled={done}
            onClick={() =>
              void applySkill(c, source)
                .then(() => setDone(true))
                .catch((e) => onError(String(e)))
            }
          >
            {done ? "aplicado ✓" : patching ? "aplicar mejora" : "crear skill"}
          </button>
        </div>
      )}
      {open && c.body && (
        <div className="sub-result">
          {c.description && <p className="muted small">{c.description}</p>}
          <Markdown text={c.body} />
        </div>
      )}
    </div>
  );
}

export function SkillsPanel({ snap, onError }: { snap: SkillsSnapshot; onError: (m: string) => void }) {
  const [open, setOpen] = useState(false);
  const own = snap.skills.filter((s) => s.author === "pilas").length;
  return (
    <div className="skills">
      <div className="side-head">
        <h3>Skills</h3>
        <span className="muted" title="Lo que cuestan sus descripciones en cada prompt">
          {snap.skills.length} ({own} de Pilas) · ~{snap.promptTokens} tok{snap.warn ? " ⚠" : ""}
        </span>
      </div>
      {snap.skills.length === 0 ? (
        <p className="muted small">Pilas guardará aquí los procedimientos que aprenda (o pídele «guarda esto como skill»).</p>
      ) : (
        <>
          <button className="link" onClick={() => setOpen((v) => !v)}>
            {open ? "ocultar" : "ver skills"}
          </button>
          {open && (
            <div className="mem-list">
              {snap.skills.map((s) => (
                <div key={`${s.scope}:${s.name}`} className="mem-note">
                  <div className="mem-note-head">
                    <span className="mem-id">{s.name}</span>
                    <span>{s.author === "pilas" ? "de Pilas" : "tuyo"}</span>
                    {s.scope === "project" && <span>proyecto</span>}
                    <span>usado {s.uses}×</span>
                    <button className="link" onClick={() => void openPath(s.file).catch((e) => onError(String(e)))}>
                      abrir
                    </button>
                    <button
                      className="mem-x"
                      title="Borrar (queda respaldo en .trash)"
                      onClick={() => {
                        if (window.confirm(`¿Borrar el skill «${s.name}»? Queda un respaldo en .trash.`)) void deleteSkill(s.name).catch((e) => onError(String(e)));
                      }}
                    >
                      ×
                    </button>
                  </div>
                  <div>{s.description}</div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export const KIND_LABEL: Record<string, string> = { lesson: "lección", fact: "dato", episode: "episodio" };

export const VERDICT: Record<string, string> = { useful: "útil", irrelevant: "irrelevante", wrong: "incorrecta" };

export function RetroBlock({ retro, onError }: { retro: RetroSnapshot | null; onError: (msg: string) => void }) {
  const raw = retro?.last as (RetroSnapshot["last"] & { skipped?: string }) | null | undefined;
  const last = raw && !raw.skipped
    ? { ...raw, lessons: raw.lessons ?? [], feedback: raw.feedback ?? [], skills: raw.skills ?? [] }
    : null;
  const when = last ? new Date(last.at).toLocaleString("es-MX", { dateStyle: "short", timeStyle: "short" }) : "";
  return (
    <div className="retro">
      <div className="retro-head">
        <strong>Auto-mejora</strong>
        <span className="muted small">{retro?.running ? "revisando sesión…" : last ? `última: ${when}` : "sin retrospectivas"}</span>
        <button
          className="link"
          disabled={!!retro?.running}
          title="Revisa esta sesión: guarda el episodio, aprende lecciones y califica las notas usadas"
          onClick={() => void runRetro().catch((e) => onError(String(e)))}
        >
          retrospectiva
        </button>
      </div>
      {last && !retro?.running && (
        <div className="retro-body">
          {last.error ? (
            <div className="notice-error small">⚠ {last.error}</div>
          ) : (
            <>
              <div className="muted small">
                {last.userTurns} turnos · {last.frictions} fricciones · {last.model}
              </div>
              {last.lessons.map((l, i) => (
                <div key={i} className="retro-item">
                  <span className="retro-tag">{l.status === "saved" ? "nueva" : l.status === "updated" ? "corregida" : l.status}</span> {l.text}
                </div>
              ))}
              {last.feedback.length > 0 && (
                <div className="muted small">
                  Notas usadas: {last.feedback.map((f) => `${f.id} ${VERDICT[f.verdict] ?? f.verdict}${f.result === "deleted" || f.result === "borrada" ? " (borrada)" : ""}`).join(" · ")}
                </div>
              )}
              {last.skills.map((s, i) => (
                <SkillCandidateCard key={`${last.at}-${i}`} c={s} source={last.sessionFile} onError={onError} />
              ))}
              {!last.lessons.length && !last.skills.length && <div className="muted small">Sin lecciones nuevas.</div>}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function MemoryPanel({
  mem,
  list,
  retro,
  onError,
}: {
  mem: MemorySnapshot;
  list: MemoryNoteView[] | null;
  retro: RetroSnapshot | null;
  onError: (msg: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const total = mem.counts.lesson + mem.counts.fact + mem.counts.episode;
  const recall = mem.lastRecall;

  async function forget(id: string) {
    if (!window.confirm(`¿Borrar la nota ${id} de la memoria?`)) return;
    const r = await forgetMemory(id).catch((e) => ({ success: false, error: String(e) }));
    if (!r.success) return onError(`No pude borrar ${id}: ${r.error}`);
    if (showAll) void requestMemoryList();
  }
  async function toggleAll() {
    if (!showAll) await requestMemoryList().catch((e) => onError(String(e)));
    setShowAll((v) => !v);
  }

  const Note = ({ n }: { n: MemoryNoteView }) => (
    <div className="mem-note">
      <div className="mem-note-head">
        <span className="mem-id">{n.id}</span>
        <span>{KIND_LABEL[n.kind] ?? n.kind}</span>
        {n.scope === "project" && <span>proyecto</span>}
        {n.score !== undefined && <span>{n.score.toFixed(2)}</span>}
        {n.uses !== undefined && <span>usada {n.uses}×</span>}
        <button className="mem-x" title="Borrar" onClick={() => void forget(n.id)}>
          ×
        </button>
      </div>
      <div>{n.text}</div>
    </div>
  );

  return (
    <div className="memory">
      <div className="side-head">
        <h3>Memoria</h3>
        <span className="muted" title={mem.error}>
          {mem.engine} · {total} notas
        </span>
      </div>
      <div className="sub-meta">
        <span title={mem.corePath}>
          núcleo {mem.coreTokens} tok{mem.coreTruncated ? " (recortado)" : ""}
        </span>
        <span>tope {mem.budget} tok/turno</span>
        <button className="link" onClick={() => void openPath(mem.corePath).catch((e) => onError(String(e)))}>
          editar núcleo
        </button>
        <button className="link" onClick={() => void toggleAll()}>
          {showAll ? "ocultar todas" : "ver todas"}
        </button>
      </div>
      {showAll ? (
        <div className="mem-list">{(list ?? []).length ? list!.map((n) => <Note key={n.id} n={n} />) : <p className="muted small">Sin notas.</p>}</div>
      ) : recall ? (
        <>
          <div className="muted small">
            Último turno: {recall.notes.length} notas · {recall.tokens} tok · {recall.ms} ms
          </div>
          <div className="mem-list">
            {recall.notes.map((n) => (
              <Note key={n.id} n={n} />
            ))}
          </div>
        </>
      ) : (
        <p className="muted small">El último turno no necesitó memoria.</p>
      )}
      <RetroBlock retro={retro} onError={onError} />
    </div>
  );
}
