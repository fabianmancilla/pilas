import { useCallback, useDeferredValue, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Markdown } from "./components/Markdown";
import { ErrorBoundary } from "./components/ErrorBoundary";
import {
  filterModels,
  forgetMemory,
  requestMemoryList,
  runRetro,
  rpc,
  setCurrentRun,
  steerSubagent,
  stopSubagent,
  type MemorySnapshot,
  type MemoryNoteView,
  type RetroSnapshot,
  type SubagentView,
  type SkillCandidate,
  type SkillsSnapshot,
  applySkill,
  deleteSkill,
} from "./pi/bridge";
import {
  chatBoot,
  getRun,
  listModels,
  quickStart,
  readSession,
  runAccept,
  runAttach,
  runDetach,
  runDialogReply,
  runPrompt,
  runSetOptions,
  runStop,
  setSetting,
  subscribe,
  RUN_STATE_LABEL,
  type AppEvent,
  type ModelCatalog,
  type ModelInfo,
  type PromptMode,
  type Run,
  type RunState,
  type Task,
} from "./work/api";
import { openPath } from "@tauri-apps/plugin-opener";
import { initialState, reducer, type Dialog, type Item, type PermissionsSnapshot } from "./pi/store";
import "./App.css";

type PermMode = "seguro" | "estricto" | "auto";
const ACTIVE: RunState[] = ["queued", "starting", "working", "waiting", "needs_you"];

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

/** Modo de permisos de la tarea abierta (o de la tarea nueva) y el candado del modelo local. */
function PermissionsControl({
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
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  // Tarea nueva (aún sin ejecución): modelo y permisos elegidos antes del primer mensaje.
  const [draftModel, setDraftModel] = useState("");
  const [draftPerm, setDraftPerm] = useState<PermMode | null>(null);
  const [globalPerm, setGlobalPerm] = useState<PermMode | null>(null);
  const [cwd, setCwd] = useState("");
  // Tarea abierta (punto B: el chat es una tarea; el pool de Rust maneja su proceso).
  const [run, setRun] = useState<Run | null>(null);
  const [task, setTask] = useState<Task | null>(null);
  const [alive, setAlive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState("");
  const [showLog, setShowLog] = useState(false);
  const streamRef = useRef<HTMLDivElement>(null);
  const runRef = useRef<Run | null>(null);

  const starting = state.status === "starting";
  const jobs = useMemo(
    () => state.items.filter((it): it is Extract<Item, { kind: "tool" }> => it.kind === "tool").reverse(),
    [state.items],
  );
  const subagents = state.subagents?.agents ?? [];
  const activeSubagents = subagents.filter((a) => a.status === "running" || a.status === "queued").length;
  const activeJobs = jobs.filter((j) => j.status === "running").length + activeSubagents;
  const totalCost = state.usage.cost + state.usage.toolCost + (state.subagents?.totalCostUsd ?? 0);
  const notifyError = useCallback((text: string) => dispatch({ type: "notice", text, tone: "error" }), []);

  /** Rust manda: estado, actividad, costo y errores de la ejecución abierta. */
  const applyRun = useCallback((r: Run) => {
    const prev = runRef.current;
    if (prev && prev.id !== r.id) return;
    runRef.current = r;
    setRun(r);
    dispatch({ type: "runState", state: r.state });
    if (r.state === "failed" && prev?.state !== "failed") {
      dispatch({ type: "notice", text: `La ejecución falló: ${r.error ?? "sin detalle"}. Escribe para reintentar.`, tone: "error" });
    }
  }, []);

  /** Abre una ejecución en el chat: recibe sus eventos y, si se pide, recarga su conversación. */
  const openRun = useCallback(
    async (r: Run, t: Task | null, isAlive: boolean, hydrate: boolean) => {
      const prev = runRef.current;
      if (prev && prev.id !== r.id) void runDetach(prev.id).catch(() => undefined);
      runRef.current = null;
      applyRun(r);
      setCurrentRun(r.id);
      setTask(t);
      setAlive(isAlive);
      await runAttach(r.id);
      if (!hydrate) return;
      try {
        if (isAlive) {
          const resp = await rpc<{ messages: unknown[] }>({ type: "get_messages" });
          if (resp.success) dispatch({ type: "hydrate", messages: (resp.data?.messages ?? []) as any[] });
        } else if (r.sessionFile) {
          // Sin arrancar Pi: se lee el archivo de la sesión.
          const view = await readSession(r.sessionFile);
          dispatch({ type: "hydrate", messages: view.messages });
        }
      } catch (e) {
        notifyError(`No pude abrir la conversación: ${e}`);
      }
    },
    [applyRun, notifyError],
  );

  /** Eventos del pool: solo los de la tarea abierta tocan el chat. */
  const onAppEvent = useCallback(
    (ev: AppEvent) => {
      const current = runRef.current;
      switch (ev.kind) {
        case "runEvent":
          if (ev.runId !== current?.id) return;
          setAlive(true);
          dispatch({ type: "bridge", ev: { kind: "event", data: ev.data } });
          return;
        case "runStderr":
          if (ev.runId === current?.id) dispatch({ type: "bridge", ev: { kind: "stderr", line: ev.line } });
          return;
        case "runProcess":
          if (ev.runId !== current?.id) return;
          setAlive(ev.alive);
          if (ev.alive) dispatch({ type: "bridge", ev: { kind: "started", pid: ev.pid, cwd: current.cwd } });
          // pool.rs avisa la salida ANTES de marcar la caída: si la ejecución seguía activa, fue una caída.
          else dispatch({ type: "bridge", ev: { kind: "exited", code: ev.code, crashed: ACTIVE.includes(current.state) } });
          return;
        case "runChanged":
          if (ev.run.id === current?.id) applyRun(ev.run);
          return;
        case "taskChanged":
          setTask((t) => (t && t.id === ev.task.id ? ev.task : t));
          return;
      }
    },
    [applyRun],
  );

  // Diálogos pedidos por extensiones: tarjetas en el chat (no bloquean la ventana).
  // Siempre se responden o expiran del lado de Pi, para no dejarlo esperando.
  const replyDialog = useCallback(
    (id: string, reply: Record<string, unknown> | null) => {
      const runId = runRef.current?.id;
      if (reply && runId) void runDialogReply(runId, id, reply).catch((e) => notifyError(String(e)));
      dispatch({ type: "dialogDone", id });
    },
    [notifyError],
  );

  // Al abrir la app: suscribirse, reabrir la última tarea del chat y traer el catálogo de modelos.
  const booted = useRef(false);
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void (async () => {
      try {
        await subscribe(onAppEvent);
        const b = await chatBoot();
        setCwd(b.cwd);
        setGlobalPerm((b.permissionMode as PermMode | null) ?? null);
        if (b.run) await openRun(b.run, b.task, b.alive, true);
      } catch (e) {
        notifyError(String(e));
      }
      try {
        setCatalog(await listModels());
      } catch (e) {
        notifyError(`No pude listar los modelos: ${e}`);
      }
    })();
  }, [onAppEvent, openRun, notifyError]);

  // Autoscroll mientras llegan eventos.
  useEffect(() => {
    const el = streamRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight;
  }, [state.items]);

  const visibleModels = useMemo(() => {
    if (!catalog) return [] as ModelInfo[];
    const list = filterModels(catalog.models, catalog.enabledPatterns);
    const cur = run?.model;
    // El modelo de la tarea siempre se muestra, aunque quede fuera del filtro.
    if (cur && !list.some((m) => `${m.provider}/${m.id}` === cur)) {
      const [provider, ...rest] = cur.split("/");
      list.unshift({ provider, id: rest.join("/"), context: "", reasoning: false, images: false });
    }
    return list;
  }, [catalog, run?.model]);
  const selectedModel = run ? (run.model ?? "") : draftModel;
  const permMode: PermMode = run
    ? ((state.permissions?.mode as PermMode | undefined) ?? run.permissionMode ?? globalPerm ?? "seguro")
    : (draftPerm ?? globalPerm ?? "seguro");

  async function pickModel(value: string) {
    if (!run) return setDraftModel(value);
    if (!value) return;
    try {
      await runSetOptions(run.id, { model: value }); // el estado llega por eventos
    } catch (e) {
      notifyError(`No pude cambiar el modelo: ${e}`);
    }
  }

  async function pickPerm(mode: PermMode) {
    if (!run) return setDraftPerm(mode);
    try {
      await runSetOptions(run.id, { permissionMode: mode }); // el estado llega por eventos
      setGlobalPerm(mode); // el guardián también lo guarda como modo global
    } catch (e) {
      notifyError(`No pude cambiar los permisos: ${e}`);
    }
  }

  async function send(mode: PromptMode) {
    const message = input.trim();
    if (!message || busy || starting) return;
    setInput("");
    setBusy(true);
    try {
      if (!run) {
        // Primer mensaje: tarea nueva (en el proyecto de la carpeta, o en General) y su ejecución.
        dispatch({ type: "clear" });
        const r = await quickStart({
          message,
          cwd: cwd.trim() || undefined,
          model: draftModel || undefined,
          permissionMode: draftPerm ?? undefined,
        });
        await openRun(r.run, r.task, false, false);
        // Los eventos de antes de adoptarla se perdieron: estado fresco de la base.
        const fresh = await getRun(r.run.id).catch(() => null);
        if (fresh) applyRun(fresh);
        void setSetting("chat:run", r.run.id).catch(() => undefined);
        void setSetting("chat:cwd", r.run.cwd).catch(() => undefined);
      } else {
        // El estado llega por eventos (runChanged); la respuesta del comando podría ser más vieja.
        const m: PromptMode = mode === "prompt" && state.status === "working" ? "steer" : mode;
        await runPrompt(run.id, message, m);
      }
    } catch (e) {
      setInput(message); // que no se pierda lo escrito
      notifyError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function abort() {
    if (!run) return;
    await rpc({ type: "clear_queue" }).catch(() => undefined);
    try {
      await runStop(run.id); // el estado llega por eventos
    } catch (e) {
      notifyError(String(e));
    }
  }

  /** Deja la tarea abierta como está (en revisión, detenida…) y empieza otra. */
  function newTask() {
    const prev = runRef.current;
    if (prev) void runDetach(prev.id).catch(() => undefined);
    runRef.current = null;
    setCurrentRun(null);
    setRun(null);
    setTask(null);
    setAlive(false);
    setDraftModel(prev?.model ?? draftModel);
    dispatch({ type: "clear" });
    dispatch({ type: "runState", state: null });
    void setSetting("chat:run", "").catch(() => undefined);
  }

  async function accept() {
    if (!run) return;
    try {
      await runAccept(run.id);
      newTask();
      dispatch({ type: "notice", text: "Tarea marcada como hecha.", tone: "info" });
    } catch (e) {
      notifyError(String(e));
    }
  }

  const placeholder = !run
    ? "¿Qué hacemos? Se crea una tarea nueva (Enter envía, Shift+Enter salto de línea)"
    : state.status === "working"
      ? "Corrige el rumbo (Enter) o encola para después (⏭)…"
      : run.state === "review"
        ? "Pide cambios o sigue la conversación…"
        : "Escribe para continuar…";

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          Pilas<span>π</span>
        </div>
        <span className={`status status-${state.status}`} title={run?.activity ?? (alive ? "proceso activo" : "sin proceso: arranca al escribir")}>
          <span className="dot" />
          {run ? RUN_STATE_LABEL[run.state] : "tarea nueva"}
          {run?.activity && state.status === "working" ? ` · ${run.activity}` : ""}
        </span>
        {task && (
          <span className="task-title" title={`${task.title}\n${run ? `intento ${run.attempt} · ${alive ? "proceso activo" : "proceso apagado"}` : ""}`}>
            {task.title}
          </span>
        )}
        <select value={selectedModel} onChange={(e) => void pickModel(e.target.value)} disabled={starting || busy}>
          {!selectedModel && (
            <option value="">{catalog?.defaultModel ? `predeterminado (${catalog.defaultModel})` : catalog ? "predeterminado" : "cargando modelos…"}</option>
          )}
          {visibleModels.map((m) => (
            <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
              {m.provider} / {m.id}
            </option>
          ))}
        </select>
        <input
          className="cwd"
          value={run ? run.cwd : cwd}
          onChange={(e) => setCwd(e.target.value)}
          disabled={!!run}
          placeholder="carpeta (vacío = General)"
          title={
            run
              ? "Carpeta de esta tarea"
              : "Carpeta de trabajo de la tarea nueva: si pertenece a un proyecto, la tarea va a ese proyecto; si no, a General"
          }
        />
        <PermissionsControl mode={permMode} perm={run ? state.permissions : null} disabled={starting || busy} onChange={(m) => void pickPerm(m)} />
        <div className="spacer" />
        <span className="usage" title="tokens de entrada / salida / leídos de caché · costo">
          ↑{fmtTokens(state.usage.input)} ↓{fmtTokens(state.usage.output)} ⟳{fmtTokens(state.usage.cacheRead)} · $
          {totalCost.toFixed(3)}
        </span>
        <button onClick={newTask} disabled={!run} title="Deja esta tarea como está y empieza otra">
          Nueva
        </button>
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
              placeholder={placeholder}
              disabled={starting || busy}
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
                <>
                  {run?.state === "review" && (
                    <button onClick={() => void accept()} title="Marca la tarea como hecha y empieza otra">
                      ✓ Hecha
                    </button>
                  )}
                  <button className="primary" onClick={() => void send("prompt")} disabled={starting || busy || !input.trim()}>
                    Enviar
                  </button>
                </>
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
