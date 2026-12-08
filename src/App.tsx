import { useCallback, useDeferredValue, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Markdown } from "./components/Markdown";
import { ErrorBoundary } from "./components/ErrorBoundary";
import {
  enabledModelPatterns,
  filterModels,
  forgetMemory,
  requestMemoryList,
  runRetro,
  rpc,
  send as sendToPi,
  startPi,
  steerSubagent,
  stopPi,
  stopSubagent,
  type PiModel,
  type MemorySnapshot,
  type MemoryNoteView,
  type RetroSnapshot,
  type SubagentView,
  type SkillCandidate,
  type SkillsSnapshot,
  applySkill,
  deleteSkill,
} from "./pi/bridge";
import { openPath } from "@tauri-apps/plugin-opener";
import { initialState, reducer, type Dialog, type Item, type PermissionsSnapshot } from "./pi/store";
import "./App.css";

const STATUS_LABEL = {
  stopped: "detenido",
  starting: "arrancando…",
  idle: "listo",
  working: "trabajando",
  recovering: "recuperando…",
} as const;

const MAX_RECOVERIES = 3;
const RECOVERY_WINDOW_MS = 2 * 60_000;

const PERM_HELP = {
  seguro: "Pregunta solo lo riesgoso: borrar en masa, git push/destructivo, instalar, secretos, escribir fuera del proyecto, herramientas externas (escritorio).",
  estricto: "Pregunta toda escritura, comando y herramienta externa.",
  auto: "No pregunta nada (como Pi sin Pilas).",
} as const;

/** Diálogo pedido por Pi (permisos, preguntas de extensiones). No bloquea la ventana. */
function DialogCard({ d, onReply }: { d: Dialog; onReply: (reply: Record<string, unknown> | null) => void }) {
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

function PermissionsControl({ perm, disabled, onError }: { perm: PermissionsSnapshot | null; disabled: boolean; onError: (e: string) => void }) {
  if (!perm) return null;
  return (
    <>
      <select
        className="perm-mode"
        value={perm.mode}
        disabled={disabled}
        title={`Permisos · ${PERM_HELP[perm.mode]}${perm.allows.length ? `\nPermitido en esta sesión: ${perm.allows.join(", ")}` : ""}`}
        onChange={(e) => void rpc({ type: "prompt", message: `/pilas-permissions ${e.target.value}` }).catch((err) => onError(String(err)))}
      >
        <option value="seguro">🔐 seguro</option>
        <option value="estricto">🔒 estricto</option>
        <option value="auto">⚠ auto</option>
      </select>
      {perm.local.model && (
        <span className="local-badge" title="Modelo local en uso. Pilas permite uno a la vez para no saturar la memoria.">
          🖥 {perm.local.model.split("/").slice(1).join("/")}
          {perm.local.waiting > 0 && ` · ${perm.local.waiting} en espera`}
        </span>
      )}
    </>
  );
}

function fmtTokens(n: number) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function fmtMs(ms?: number) {
  if (ms === undefined) return "";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function argSummary(args: Record<string, unknown>) {
  const v = args.command ?? args.path ?? args.file_path ?? args.task ?? args.pattern ?? args.text ?? args.name ?? args.query ?? (args.pid ? `pid ${args.pid}` : "");
  const s = String(v).replace(/\s+/g, " ").trim();
  return s.length > 110 ? `${s.slice(0, 109)}…` : s;
}

function useElapsed(running: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);
}

function ToolCard({ item }: { item: Extract<Item, { kind: "tool" }> }) {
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
function AssistantText({ text, streaming }: { text: string; streaming: boolean }) {
  const deferred = useDeferredValue(text);
  return (
    <div className="msg-text">
      <Markdown text={streaming ? deferred : text} />
      {streaming && <span className="caret" />}
    </div>
  );
}

function ChatItem({ item }: { item: Item }) {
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

const SUB_STATUS: Record<string, string> = {
  queued: "en cola",
  running: "trabajando",
  completed: "listo",
  error: "error",
  stopped: "detenido",
  aborted: "abortado",
};

function SubagentCard({ a, onError }: { a: SubagentView; onError: (msg: string) => void }) {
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
function SkillCandidateCard({ c, source, onError }: { c: SkillCandidate; source: string; onError: (m: string) => void }) {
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

function SkillsPanel({ snap, onError }: { snap: SkillsSnapshot; onError: (m: string) => void }) {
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

const KIND_LABEL: Record<string, string> = { lesson: "lección", fact: "dato", episode: "episodio" };

const VERDICT: Record<string, string> = { useful: "útil", irrelevant: "irrelevante", wrong: "incorrecta" };

function RetroBlock({ retro, onError }: { retro: RetroSnapshot | null; onError: (msg: string) => void }) {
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

function MemoryPanel({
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

export default function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [models, setModels] = useState<PiModel[]>([]);
  const [model, setModel] = useState("");
  const [cwd, setCwd] = useState("");
  const [input, setInput] = useState("");
  const [showLog, setShowLog] = useState(false);
  const streamRef = useRef<HTMLDivElement>(null);

  const running = state.status === "idle" || state.status === "working";
  const jobs = useMemo(
    () => state.items.filter((it): it is Extract<Item, { kind: "tool" }> => it.kind === "tool").reverse(),
    [state.items],
  );
  const subagents = state.subagents?.agents ?? [];
  const activeSubagents = subagents.filter((a) => a.status === "running" || a.status === "queued").length;
  const activeJobs = jobs.filter((j) => j.status === "running").length + activeSubagents;
  const totalCost = state.usage.cost + state.usage.toolCost + (state.subagents?.totalCostUsd ?? 0);
  const notifyError = useCallback((text: string) => dispatch({ type: "notice", text, tone: "error" }), []);

  // Diálogos pedidos por extensiones: tarjetas en el chat (no bloquean la ventana).
  // Siempre se responden o expiran del lado de Pi, para no dejarlo esperando.
  const replyDialog = useCallback(
    (id: string, reply: Record<string, unknown> | null) => {
      if (reply) void sendToPi({ type: "extension_ui_response", id, ...reply }).catch(notifyError);
      dispatch({ type: "dialogDone", id });
    },
    [notifyError],
  );

  const refreshModels = useCallback(async () => {
    const [list, st, patterns] = await Promise.all([
      rpc<{ models: PiModel[] }>({ type: "get_available_models" }),
      rpc({ type: "get_state" }),
      enabledModelPatterns().catch(() => [] as string[]),
    ]);
    const all = list.data?.models ?? [];
    const current = st.data?.model as PiModel | undefined;
    const visible = filterModels(all, patterns);
    // El modelo activo siempre se muestra, aunque quede fuera del filtro.
    if (current && !visible.some((m) => m.provider === current.provider && m.id === current.id)) {
      visible.unshift(current);
    }
    setModels(visible);
    setModel(current ? `${current.provider}::${current.id}` : "");
  }, []);

  // --- ciclo de vida: arranque, parada manual y recuperación tras caídas ---
  const stoppingRef = useRef(false); // true = el usuario pidió detener (no es una caída)
  const sessionFileRef = useRef<string | undefined>(undefined);
  const crashesRef = useRef<number[]>([]);
  const startRef = useRef<(resume?: string) => Promise<void>>(async () => undefined);

  const rememberSession = useCallback(async () => {
    const st = await rpc({ type: "get_state" }).catch(() => null);
    const file = st?.data?.sessionFile as string | undefined;
    if (file) sessionFileRef.current = file;
  }, []);

  const recover = useCallback(() => {
    const now = Date.now();
    crashesRef.current = crashesRef.current.filter((t) => now - t < RECOVERY_WINDOW_MS).concat(now);
    const attempt = crashesRef.current.length;
    if (attempt > MAX_RECOVERIES) {
      dispatch({ type: "notice", text: `Pi se cayó ${MAX_RECOVERIES} veces en 2 minutos; no lo reinicio solo. Revisa el registro del motor y pulsa «Iniciar Pi».`, tone: "error" });
      return;
    }
    dispatch({ type: "recovering", attempt });
    setTimeout(() => void startRef.current(sessionFileRef.current), 1500 * attempt);
  }, []);

  const onBridge = useCallback(
    (ev: Parameters<Parameters<typeof startPi>[0]>[0]) => {
      dispatch({ type: "bridge", ev });
      if (ev.kind === "exited" && !stoppingRef.current) recover();
      if (ev.kind === "event" && ev.data.type === "agent_settled") void rememberSession();
    },
    [recover, rememberSession],
  );

  const start = useCallback(
    async (resume?: string) => {
      stoppingRef.current = false;
      dispatch({ type: "starting" });
      try {
        const info = await startPi(onBridge, cwd, resume);
        setCwd(info.cwd);
        if (info.extensions.length && !resume) {
          dispatch({ type: "notice", text: `Extensiones: ${info.extensions.map((p) => p.split(/[\\/]/).pop()).join(", ")}` });
        }
        await refreshModels();
        await rememberSession();
        if (resume) {
          const r = await rpc<{ messages: unknown[] }>({ type: "get_messages" });
          if (r.success) dispatch({ type: "hydrate", messages: (r.data?.messages ?? []) as any[] });
        }
      } catch (e) {
        dispatch({ type: "notice", text: String(e), tone: "error" });
        stoppingRef.current = true; // un fallo al arrancar no se reintenta en bucle
        dispatch({ type: "stopped" });
      }
    },
    [cwd, refreshModels, rememberSession, onBridge],
  );
  startRef.current = start;

  async function stop() {
    stoppingRef.current = true;
    await stopPi();
  }

  // Arranca Pi al abrir la app.
  const booted = useRef(false);
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void start();
  }, [start]);

  // Autoscroll mientras llegan eventos.
  useEffect(() => {
    const el = streamRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight;
  }, [state.items]);

  async function pickModel(value: string) {
    setModel(value);
    const [provider, modelId] = value.split("::");
    const r = await rpc({ type: "set_model", provider, modelId });
    if (!r.success) dispatch({ type: "notice", text: `No pude cambiar el modelo: ${r.error}`, tone: "error" });
  }

  async function send(mode: "prompt" | "steer" | "follow_up") {
    const message = input.trim();
    if (!message || !running) return;
    setInput("");
    const command =
      mode === "prompt" && state.status === "working"
        ? { type: "prompt", message, streamingBehavior: "steer" }
        : { type: mode, message };
    try {
      const r = await rpc(command);
      if (!r.success) dispatch({ type: "notice", text: r.error ?? "Pi rechazó el mensaje", tone: "error" });
    } catch (e) {
      dispatch({ type: "notice", text: String(e), tone: "error" });
    }
  }

  async function abort() {
    await rpc({ type: "clear_queue" }).catch(() => undefined);
    await rpc({ type: "abort" }, 60_000).catch((e) => dispatch({ type: "notice", text: String(e), tone: "error" }));
  }

  async function newSession() {
    await rpc({ type: "new_session" });
    dispatch({ type: "clear" });
    sessionFileRef.current = undefined;
    await rememberSession();
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          Pilas<span>π</span>
        </div>
        <span className={`status status-${state.status}`}>
          <span className="dot" />
          {STATUS_LABEL[state.status]}
        </span>
        <select value={model} onChange={(e) => void pickModel(e.target.value)} disabled={!running}>
          {!model && <option value="">(sin modelo)</option>}
          {models.map((m) => (
            <option key={`${m.provider}::${m.id}`} value={`${m.provider}::${m.id}`}>
              {m.provider} / {m.name ?? m.id}
            </option>
          ))}
        </select>
        <input
          className="cwd"
          value={cwd}
          onChange={(e) => setCwd(e.target.value)}
          placeholder="carpeta de trabajo"
          title="Carpeta de trabajo (se aplica al reiniciar Pi)"
        />
        <PermissionsControl perm={state.permissions} disabled={!running} onError={notifyError} />
        <div className="spacer" />
        <span className="usage" title="tokens de entrada / salida / leídos de caché · costo">
          ↑{fmtTokens(state.usage.input)} ↓{fmtTokens(state.usage.output)} ⟳{fmtTokens(state.usage.cacheRead)} · $
          {totalCost.toFixed(3)}
        </span>
        <button onClick={() => void newSession()} disabled={!running}>
          Nueva
        </button>
        {running ? (
          <button onClick={() => void stop()}>Detener Pi</button>
        ) : (
          <button className="primary" onClick={() => void start()} disabled={state.status === "starting"}>
            Iniciar Pi
          </button>
        )}
      </header>

      <main className="layout">
        <section className="chat">
          <div className="stream" ref={streamRef}>
            {state.items.length === 0 && (
              <div className="empty">
                <h2>¡Ponte pilas!</h2>
                <p>Escribe una tarea. Pilas puede delegar trabajo pesado a Claude Code y verás su avance en vivo a la derecha.</p>
              </div>
            )}
            {state.items.map((it) => (
              <ErrorBoundary key={it.id} name="mensaje">
                <ChatItem item={it} />
              </ErrorBoundary>
            ))}
          </div>

          {state.dialogs.length > 0 && (
            <div className="dialogs">
              {state.dialogs.map((d) => (
                <DialogCard key={d.id} d={d} onReply={(reply) => replyDialog(d.id, reply)} />
              ))}
            </div>
          )}

          {(state.queue.steering.length > 0 || state.queue.followUp.length > 0) && (
            <div className="queue">
              En cola: {[...state.queue.steering.map((s) => `↪ ${s}`), ...state.queue.followUp.map((s) => `⏭ ${s}`)].join(" · ")}
            </div>
          )}

          <div className="composer">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send("prompt");
                }
              }}
              placeholder={
                state.status === "working"
                  ? "Corrige el rumbo (Enter) o encola para después (⏭)…"
                  : "¿Qué hacemos? (Enter envía, Shift+Enter salto de línea)"
              }
              disabled={!running}
              rows={3}
            />
            <div className="composer-actions">
              {state.status === "working" ? (
                <>
                  <button onClick={() => void send("steer")} disabled={!input.trim()} title="Se entrega tras la herramienta en curso">
                    ↪ Corregir
                  </button>
                  <button onClick={() => void send("follow_up")} disabled={!input.trim()} title="Se entrega cuando termine">
                    ⏭ Después
                  </button>
                  <button className="danger" onClick={() => void abort()}>
                    ■ Parar
                  </button>
                </>
              ) : (
                <button className="primary" onClick={() => void send("prompt")} disabled={!running || !input.trim()}>
                  Enviar
                </button>
              )}
            </div>
          </div>
        </section>

        <aside className="side">
          {state.memory && (
            <ErrorBoundary name="Memoria">
              <MemoryPanel mem={state.memory} list={state.memoryList} retro={state.retro} onError={notifyError} />
            </ErrorBoundary>
          )}
          {state.skills && (
            <ErrorBoundary name="Skills">
              <SkillsPanel snap={state.skills} onError={notifyError} />
            </ErrorBoundary>
          )}
          {subagents.length > 0 && (
            <>
              <div className="side-head">
                <h3>Subagentes</h3>
                <span className="muted">
                  {activeSubagents > 0 ? `${activeSubagents} activos` : `${subagents.length} terminados`}
                </span>
              </div>
              <div className="subagents">
                {subagents.map((a) => (
                  <ErrorBoundary key={a.id} name="subagente">
                    <SubagentCard a={a} onError={notifyError} />
                  </ErrorBoundary>
                ))}
              </div>
            </>
          )}
          <div className="side-head">
            <h3>Trabajos</h3>
            <span className="muted">{activeJobs > 0 ? `${activeJobs} en curso` : "sin trabajos activos"}</span>
          </div>
          <div className="jobs">
            {jobs.length === 0 && <p className="muted small">Aquí aparecen herramientas y subagentes (Claude Code, etc.) con su avance en vivo.</p>}
            {jobs.map((j) => (
              <ToolCard key={j.id} item={j} />
            ))}
          </div>
          <button className="log-toggle" onClick={() => setShowLog((v) => !v)}>
            {showLog ? "Ocultar" : "Ver"} registro del motor ({state.log.length})
          </button>
          {showLog && (
            <pre className="log">
              {state.log.slice(-150).join("\n")}
            </pre>
          )}
        </aside>
      </main>
    </div>
  );
}
