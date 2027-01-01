/**
 * Inicio (docs/UX-INICIO-Y-NAVEGACION.md) contesta tres preguntas: qué está en tu turno, qué trabaja y qué
 * entregó mientras no estabas. «Tu turno» se atiende ahí mismo: la tarjeta confirma el resultado en su lugar,
 * se cierra y las vecinas se acomodan; quitarla (×) y «Cerrar» se pueden deshacer (5 s o Ctrl+Z). Lo de
 * la derecha sale de las mismas conversaciones que el menú (work/conversations.ts): dan la misma cuenta.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { navigate, type Route, type SettingsSection } from "../nav";
import {
  allowAndRetry,
  getSetting,
  listTasks,
  localDate,
  RETRY_MESSAGE,
  GENERAL,
  openRoutineOutput,
  promoteRoutineRun,
  reopenInbox,
  resolveInbox,
  routineOutcome,
  runAccept,
  runChanges,
  runDialogReply,
  runPrompt,
  runReopen,
  runRoutineNow,
  setSetting,
  type ImportReportView,
  type InboxItem,
  type Project,
  type RoutineOutcome,
  type Task,
} from "../work/api";
import { ACTIVE_STATES, dialogAnswered } from "../pi/runViews";
import { bumpRoutines, ensureTasks, noteRun, noteTask, useWork } from "../work/store";
import { fmtAgo, fmtDue, runLine, toastError, useTick } from "../components/ui";
import { combo, kbd } from "../ui/keys";
import { DictadoBoton } from "../ui/Dictado";
import type { Conversations } from "../work/conversations";
import type { Conv } from "../work/menu";
import { minutes } from "../work/running";
import { markSeen } from "../work/seen";
import { Button, Counter, Icon, IconButton, notify, reducedMotion, replay, SplitButton, StateBadge, StateIcon, Tag, useBump, useFlip, type IconName, type StateTone } from "../ui";
import { busyLayer } from "../ui/focus";
import { allowOptions } from "../ui/work/Permit";
import { useModels } from "../work/catalog";
import { StartBox } from "../components/StartBox";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { needsPiModel } from "../work/onboarding";
import "./Home.css";

// ─────────────────────── Qué es cada aviso ───────────────────────

type Kind = "permission" | "question" | "review" | "failure" | "routine-review" | "routine-denied" | "routine-failed" | "routine" | "info";

const KIND: Record<Kind, { tone: StateTone; label: string; icon: IconName }> = {
  permission: { tone: "need", label: "Te necesita", icon: "alert" },
  question: { tone: "need", label: "Pregunta", icon: "alert" },
  review: { tone: "review", label: "Para revisar", icon: "eye" },
  failure: { tone: "fail", label: "Falló", icon: "fail" },
  "routine-review": { tone: "routine", label: "Rutina", icon: "loop" },
  "routine-denied": { tone: "need", label: "Rutina", icon: "loop" },
  "routine-failed": { tone: "fail", label: "Rutina", icon: "loop" },
  routine: { tone: "routine", label: "Rutina", icon: "loop" },
  info: { tone: "routine", label: "Aviso", icon: "alert" },
};

/** Lo que la tarjeta confirma en su lugar: tono, ícono que se dibuja y texto. */
const OUTCOME = {
  allow: ["ok", "check", "Permitido una vez"],
  "allow-task": ["ok", "check", "Permitido en esta tarea"],
  deny: ["neutral", "x", "No permitido"],
  answer: ["ok", "check", "Respondido"],
  done: ["ok", "check", "Cerrada"],
  retry: ["info", "loop", "Reintentando"],
  "allow-retry": ["ok", "check", "Permitido · la repito"],
  repeat: ["info", "loop", "Repitiendo"],
  send: ["ok", "send", "Respuesta enviada"],
  promote: ["ok", "check", "En Siguiente"],
  seen: ["ok", "open", "Abierto"],
  dismiss: ["neutral", "x", "Quitado de Inicio"],
} as const satisfies Record<string, readonly ["ok" | "neutral" | "info", IconName, string]>;
type OutcomeKey = keyof typeof OUTCOME;


type DialogPayload = { dialogId?: string; method?: string; request?: { options?: string[]; title?: string; message?: string; placeholder?: string } };

function parsePayload(p: string | null): DialogPayload {
  if (!p) return {};
  try {
    return JSON.parse(p) as DialogPayload;
  } catch {
    return {};
  }
}

/** El aviso en texto: sin marcas de Markdown ni renglones vacíos. */
function plain(md: string): string {
  return md
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\n\s*\n/g, "\n")
    .trim();
}

type Model = {
  kind: Kind;
  title: string;
  /** Lo que dice el aviso, completo. */
  full: string;
  tags: { text: string; code?: boolean; title?: string }[];
  dialog: { id: string; method: string; options: string[]; placeholder?: string } | null;
  routine: RoutineOutcome | null;
  /** Se contesta escribiendo (caja de respuesta en lugar de botones). */
  reply: "dialog" | "prompt" | null;
};

function describe(item: InboxItem, task: Task | undefined): Model {
  const payload = parsePayload(item.payload);
  const routine = item.kind === "routine" ? routineOutcome(item) : null;
  const dialog =
    (item.kind === "permission" || item.kind === "question") && payload.dialogId && item.runId
      ? { id: payload.dialogId, method: payload.method ?? "", options: payload.request?.options ?? [], placeholder: payload.request?.placeholder }
      : null;
  const taskTitle = task?.title ?? "";
  const tags: Model["tags"] = [];
  let kind: Kind;
  let title = taskTitle || item.title;
  let full = plain(item.body ?? "");
  let reply: Model["reply"] = null;
  if (item.kind === "permission") {
    kind = "permission";
    // «Pi quiere escribir un archivo fuera del proyecto:» + el comando o la ruta.
    full = item.title.replace(/:\s*$/, ".");
    const detail = (item.body ?? "").trim();
    const confirm = !!dialog && !dialog.options.some((o) => /sesi[oó]n/i.test(o)); // texto para leer, no un comando
    if (detail) tags.push({ text: detail.split("\n")[0], code: !confirm, title: detail });
  } else if (item.kind === "question") {
    kind = "question";
    if (dialog) {
      // Las opciones ya son botones: el renglón «Opciones: …» sobra.
      const body = (item.body ?? "").split("\n").filter((l) => !(dialog.options.length && l.startsWith("Opciones:")));
      full = [item.title, ...body].filter(Boolean).join("\n").trim();
      if (dialog.method === "input" || dialog.method === "editor") reply = "dialog";
    } else {
      reply = item.runId ? "prompt" : null;
    }
  } else if (item.kind === "review") {
    kind = "review";
  } else if (item.kind === "failure") {
    kind = "failure";
  } else if (routine) {
    title = item.title;
    if (routine.proposals?.length) {
      kind = "routine-review";
      tags.push({ text: routine.proposals.length === 1 ? "1 propuesta" : `${routine.proposals.length} propuestas` });
    } else if (routine.outcome === "denied") {
      kind = "routine-denied";
      for (const d of (routine.denied ?? []).slice(0, 2)) tags.push({ text: d.detail, code: true, title: d.detail });
      if ((routine.denied?.length ?? 0) > 2) tags.push({ text: `+${routine.denied!.length - 2}` });
    } else if (routine.outcome === "failed") {
      kind = "routine-failed";
    } else {
      kind = "routine";
      if (routine.file) tags.push({ text: routine.file.split(/[\\/]/).pop() ?? "archivo", title: routine.file });
    }
  } else {
    kind = "info";
  }
  if (!full && item.title && item.title !== title) full = item.title;
  return { kind, title, full, tags, dialog, routine, reply };
}

// ─────────────────────── Resolver una tarjeta ───────────────────────

type Fx = { item: InboxItem; outcome: OutcomeKey | null; label?: string; phase: "outcome" | "gone" | "hidden" | "back"; token: object };
type Resolve = (
  item: InboxItem,
  key: OutcomeKey,
  perform: () => Promise<unknown>,
  opts?: { text?: string; undo?: () => Promise<unknown>; after?: boolean; label?: string },
) => Promise<boolean>;

type Ctx = {
  resolve: Resolve;
  dismiss: (item: InboxItem) => void;
  open: (item: InboxItem, focus?: "proposals") => void;
};

const openTask = (item: InboxItem, focus?: "proposals") => {
  if (item.taskId) return navigate({ kind: "task", id: item.taskId, focus });
  const to = linkOf(item);
  if (to) navigate(to);
};

/** Adónde lleva un aviso sin tarea (`payload: {open: "settings", section}` o `{open: "team", tab}`). */
function linkOf(item: InboxItem): Route | null {
  if (item.taskId || !item.payload) return null;
  try {
    const p = JSON.parse(item.payload) as { open?: string; section?: SettingsSection; tab?: "agents" | "models" };
    if (p.open === "team") return { kind: "team", tab: p.tab };
    return p.open === "settings" ? { kind: "settings", section: p.section } : null;
  } catch {
    return null;
  }
}

function Actions({ item, model, ctx, project }: { item: InboxItem; model: Model; ctx: Ctx; project?: Project }) {
  const { resolve } = ctx;
  const open = (
    <Button variant="ghost" icon="open" onClick={() => ctx.open(item)}>
      Abrir
    </Button>
  );
  const runId = item.runId;
  const reply = (value: Record<string, unknown>) => async () => {
    await runDialogReply(runId!, model.dialog!.id, value);
    dialogAnswered(runId!, model.dialog!.id);
  };
  switch (model.kind) {
    case "permission": {
      if (!model.dialog || !runId) return open;
      const opts = model.dialog.options;
      const once = opts.find((o) => /una vez/i.test(o)) ?? opts[0];
      const always = opts.find((o) => o !== once && /sesi[oó]n|tarea|siempre/i.test(o));
      const deny = opts.find((o) => /rechaz|no permit|deneg|cancel/i.test(o));
      // Sin «en esta sesión» es el sí a algo en particular, como una rutina nueva (PermissionCard): aquí solo cabe su
      // primer renglón, así que se confirma allá, leyendo lo que hará.
      if (!always)
        return (
          <>
            {deny && <Button onClick={() => void resolve(item, "deny", reply({ value: deny }), { text: "Dijiste que no: no se hizo.", label: "Dijiste que no" })}>No</Button>}
            <Button variant="primary" icon="open" onClick={() => ctx.open(item)}>
              Revisar
            </Button>
          </>
        );
      const allowOnce = () => void resolve(item, "allow", reply({ value: once }), { text: "Permitido una vez: la tarea sigue." });
      const allowTask = () => void resolve(item, "allow-task", reply({ value: always }), { text: "Permitido en esta tarea: la tarea sigue." });
      return (
        <>
          {deny && <Button onClick={() => void resolve(item, "deny", reply({ value: deny }), { text: "No permitido: la tarea sigue sin hacerlo." })}>No permitir</Button>}
          <SplitButton
            label="Permitir"
            onClick={allowOnce}
            options={allowOptions(allowOnce, allowTask)}
          />
        </>
      );
    }
    case "question": {
      if (!model.dialog || !runId) return open;
      if (model.dialog.method === "confirm")
        return (
          <>
            {open}
            <Button onClick={() => void resolve(item, "answer", reply({ confirmed: false }), { text: "Le respondiste que no.", label: "Respondiste que no" })}>No</Button>
            <Button variant="primary" onClick={() => void resolve(item, "answer", reply({ confirmed: true }), { text: "Le respondiste que sí.", label: "Respondiste que sí" })}>
              Sí
            </Button>
          </>
        );
      return (
        <>
          {open}
          {model.dialog.options.map((o, i) => (
            <Button
              key={o}
              variant={i === 0 ? "primary" : /rechaz|cancel|no\b|deneg/i.test(o) ? "danger" : "secondary"}
              onClick={() => void resolve(item, "answer", reply({ value: o }), { text: `Respondiste «${o}».`, label: o })}
            >
              {o}
            </Button>
          ))}
        </>
      );
    }
    case "review":
      return (
        <>
          {open}
          {runId && (
            <Button
              variant="primary"
              icon="check"
              onClick={() =>
                void resolve(
                  item,
                  "done",
                  async () => {
                    const r = await runAccept(runId);
                    noteRun(r.run, r.task);
                  },
                  {
                    text: `«${model.title}» está en Cerradas.`,
                    undo: async () => {
                      const r = await runReopen(runId);
                      noteRun(r.run, r.task);
                    },
                  },
                )
              }
            >
              Cerrar
            </Button>
          )}
        </>
      );
    case "failure":
      return (
        <>
          {open}
          {runId && (
            <Button variant="primary" onClick={() => void resolve(item, "retry", () => runPrompt(runId, RETRY_MESSAGE), { text: "Reintentando en la misma conversación." })}>
              Reintentar
            </Button>
          )}
        </>
      );
    case "routine-review":
      return (
        <>
          {open}
          <Button variant="primary" onClick={() => ctx.open(item, "proposals")}>
            Revisar propuestas
          </Button>
        </>
      );
    case "routine-denied":
      return (
        <>
          {open}
          {runId && (
            <Button
              variant="primary"
              onClick={() =>
                void resolve(
                  item,
                  "allow-retry",
                  async () => {
                    await allowAndRetry(runId);
                    bumpRoutines();
                  },
                  { text: "Le di el permiso y la estoy repitiendo." },
                )
              }
            >
              Permitir y repetir
            </Button>
          )}
        </>
      );
    case "routine-failed":
      return (
        <>
          {open}
          {model.routine?.routineId && (
            <Button
              variant="primary"
              onClick={() =>
                void resolve(
                  item,
                  "repeat",
                  async () => {
                    await runRoutineNow(model.routine!.routineId!);
                    await resolveInbox(item.id, "repetida");
                    bumpRoutines();
                  },
                  { text: "La estoy repitiendo." },
                )
              }
            >
              Repetir
            </Button>
          )}
        </>
      );
    case "routine": {
      const file = model.routine?.file;
      return (
        <>
          {runId && (
            <Button
              title={`La pasa a Siguiente${project && project.id !== GENERAL ? ` en ${project.name}` : ""}, con su conversación`}
              onClick={() =>
                void resolve(
                  item,
                  "promote",
                  async () => {
                    const t = await promoteRoutineRun(runId);
                    noteTask(t);
                    await resolveInbox(item.id, "tarea").catch(() => false);
                  },
                  { text: "Quedó en Siguiente, con su conversación." },
                )
              }
            >
              Crear tarea
            </Button>
          )}
          <Button
            variant="primary"
            icon="open"
            onClick={() => {
              if (file) {
                void resolve(item, "seen", () => openRoutineOutput(file).then(() => resolveInbox(item.id, "visto")), {
                  text: "Abrí el resultado.",
                  undo: () => reopenInbox(item.id),
                });
              } else {
                void resolveInbox(item.id, "visto").catch(() => undefined);
                ctx.open(item);
              }
            }}
          >
            Abrir resultado
          </Button>
        </>
      );
    }
    default: {
      // Avisos que no son de una tarea y llevan a otra parte (`payload.open`), p. ej. «Pi 1.9.0 disponible».
      const to = linkOf(item);
      if (to)
        return (
          <Button variant="primary" onClick={() => navigate(to)}>
            {to.kind === "team" ? "Ver modelos" : "Abrir Ajustes"}
          </Button>
        );
      return item.taskId ? open : null;
    }
  }
}

/** Caja de respuesta: crece con el texto; Enter envía. Vacía, tiembla en lugar de avisar. */
function ReplyBox({ placeholder, onSend, onOpen }: { placeholder: string; onSend: (text: string) => Promise<boolean>; onOpen?: () => void }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const send = async () => {
    if (sending) return;
    if (!text.trim()) {
      replay(ta.current, "shake");
      ta.current?.focus();
      return;
    }
    setSending(true);
    if (!(await onSend(text.trim()))) setSending(false);
  };
  return (
    <div className="reply-box">
      <textarea
        ref={ta}
        rows={1}
        placeholder={placeholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void send();
          }
        }}
      />
      <DictadoBoton
        target={ta}
        value={text}
        onChange={setText}
        disabled={sending}
      />
      {onOpen && (
        <Button variant="ghost" icon="open" onClick={onOpen}>
          Abrir
        </Button>
      )}
      <Button variant="primary" icon="send" sending={sending} onClick={() => void send()}>
        {sending ? "Enviando" : "Responder"}
      </Button>
    </div>
  );
}

function replyHandler(item: InboxItem, model: Model, resolve: Resolve) {
  return (text: string) =>
    resolve(
      item,
      "send",
      async () => {
        if (model.reply === "dialog") {
          await runDialogReply(item.runId!, model.dialog!.id, { value: text });
          dialogAnswered(item.runId!, model.dialog!.id);
        } else {
          await runPrompt(item.runId!, text);
        }
      },
      { text: "Respuesta enviada: la conversación sigue.", after: true },
    );
}

function Tags({ model }: { model: Model }) {
  if (!model.tags.length) return null;
  return (
    <>
      {model.tags.map((t, i) => (
        <Tag key={i} code={t.code} title={t.title}>
          {t.text}
        </Tag>
      ))}
    </>
  );
}

// ─────────────────────── Tarjeta ───────────────────────

function AttCard({
  item,
  model,
  fx,
  entering,
  flashSeq,
  ctx,
  project,
}: {
  item: InboxItem;
  model: Model;
  fx: Fx | undefined;
  entering: boolean;
  flashSeq: number;
  ctx: Ctx;
  project?: Project;
}) {
  const k = KIND[model.kind];
  const box = useRef<HTMLElement>(null);
  // Lo nuevo (o lo que vuelve con Deshacer) se abre en su lugar: sin altura, recortado, y crece. Solo al aparecer.
  const [enter, setEnter] = useState(entering);
  const [clip, setClip] = useState(entering);
  useLayoutEffect(() => {
    if (!enter) return;
    if (reducedMotion()) {
      setEnter(false);
      setClip(false);
      return;
    }
    let t = 0;
    const raf = requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        setEnter(false);
        t = window.setTimeout(() => setClip(false), 420);
      }),
    );
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (flashSeq > 0) replay(box.current, "is-flash");
  }, [flashSeq]);
  const outcome = fx?.outcome ? OUTCOME[fx.outcome] : null;
  const gone = fx?.phase === "gone";
  return (
    <div className={`att-card is-calm${gone ? " gone" : ""}${enter ? " entering" : ""}${clip || gone ? " clip" : ""}`} data-id={item.id}>
      <div className="in">
        <article ref={box} className={`att-box${model.kind === "permission" ? " is-need" : ""}`} tabIndex={-1} data-card={item.id}>
          <div className="card-hd">
            <StateBadge tone={k.tone} icon={k.icon}>
              {k.label}
            </StateBadge>
            <span className="card-title" title={model.title}>
              {model.title}
            </span>
            <span className="card-time">{fmtAgo(item.createdAt)}</span>
            <IconButton
              icon="x"
              label="Quitar de Inicio (la tarea sigue en su proyecto)"
              kbd="Supr"
              onClick={(e) => {
                e.stopPropagation();
                ctx.dismiss(item);
              }}
            />
          </div>
          {model.full && <div className="card-body">{model.full}</div>}
          {model.reply ? (
            <>
              {model.tags.length > 0 && (
                <div className="card-tags">
                  <Tags model={model} />
                </div>
              )}
              <ReplyBox
                placeholder={model.dialog?.placeholder || "Respóndele aquí (Enter envía)"}
                onSend={replyHandler(item, model, ctx.resolve)}
                onOpen={item.taskId ? () => ctx.open(item) : undefined}
              />
            </>
          ) : (
            <div className="card-foot">
              <div className="card-tags">
                <Tags model={model} />
              </div>
              <div className="card-acts">
                <Actions item={item} model={model} ctx={ctx} project={project} />
              </div>
            </div>
          )}
          {outcome && (
            <div className={`outcome ${outcome[0]}`} role="status">
              <Icon name={outcome[1]} drawn />
              <span>{fx?.label ?? outcome[2]}</span>
            </div>
          )}
        </article>
      </div>
    </div>
  );
}

function GroupLabel({ project, count }: { project: Project | undefined; count: number }) {
  const n = useBump<HTMLSpanElement>(count);
  return (
    <h2 className="att-group-label">
      <Icon name={!project || project.id === GENERAL ? "tray" : "folder"} small />
      <span className="name">{project?.name ?? "General"}</span>
      <span ref={n} className="n">
        {count}
      </span>
    </h2>
  );
}

// ─────────────────────── Avisos de arriba ───────────────────────

/** Primera vez (o sin cuentas): sin un modelo de Pi no corre ninguna tarea. Abre el asistente de primera vez. */
function NoProviderNotice() {
  const c = useModels();
  if (!needsPiModel(c)) return null;
  return (
    <div className="att-notice">
      <span>
        <strong>Conecta un proveedor de modelos para empezar.</strong> <span className="muted">Con tu suscripción (ChatGPT, z.ai, Copilot, Kimi) o una llave de API.</span>
      </span>
      <Button variant="primary" size="sm" onClick={() => navigate({ kind: "welcome" })}>
        Conectar
      </Button>
    </div>
  );
}

function ImportNotice() {
  const [report, setReport] = useState<ImportReportView | null>(null);
  const [which, setWhich] = useState(false);
  useEffect(() => {
    void Promise.all([getSetting("import:last"), getSetting("import:told")])
      .then(([v, told]) => {
        const r = v ? (JSON.parse(v) as ImportReportView) : null;
        // Rust lo intenta de nuevo en cada arranque: si no se pudo con las mismas, ya lo sabes.
        if (r && (r.imported > 0 || (r.errors?.length && r.errors.join("\n") !== told))) setReport(r);
      })
      .catch(() => undefined);
  }, []);
  if (!report) return null;
  const bad = report.errors ?? [];
  return (
    <div className="att-notice">
      <span>
        {report.imported > 0 && `Importé ${report.imported === 1 ? "1 conversación anterior como tarea hecha" : `${report.imported} conversaciones anteriores como tareas hechas`}${report.projectsCreated.length ? ` (proyecto nuevo: ${report.projectsCreated.join(", ")})` : ""}. Puedes ${report.imported === 1 ? "abrirla y continuarla" : "abrirlas y continuarlas"}. `}
        {bad.length > 0 && (
          <>
            {bad.length === 1 ? "Una conversación anterior no se pudo leer." : `${bad.length} conversaciones anteriores no se pudieron leer.`}{" "}
            <button type="button" className="linkbtn" aria-expanded={which} onClick={() => setWhich((v) => !v)}>
              {which ? "Ocultar" : bad.length === 1 ? "Ver cuál" : "Ver cuáles"}
            </button>
          </>
        )}
        {which && (
          <span className="att-list">
            {bad.map((e, i) => (
              <span key={i}>{e}</span>
            ))}
          </span>
        )}
      </span>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          setReport(null);
          void setSetting("import:last", "");
          void setSetting("import:told", bad.join("\n"));
        }}
      >
        Entendido
      </Button>
    </div>
  );
}

// ─────────────────────── Trabajando · Entregó · Para hoy ───────────────────────

/** Una conversación en un renglón: en qué va, y te lleva al punto justo. */
function ConvLine({ c, project, time, focus, children }: { c: Conv; project?: Project; time: string; focus?: "delivery"; children?: ReactNode }) {
  return (
    <button type="button" className={`now-row is-${c.st}${c.quiet ? " is-quiet" : ""}`} data-flip={c.task.id} title={c.task.title} onClick={() => navigate({ kind: "task", id: c.task.id, focus })}>
      <StateIcon st={c.st === "new" ? "done" : c.st === "queue" ? "queued" : "working"} />
      <span className="now-t">{c.task.title}</span>
      <span className="now-tm">{time}</span>
      <span className="now-s">
        {project?.name ?? "General"}
        {children}
      </span>
    </button>
  );
}

type Changed = { n: number; added: number; removed: number };

function Side({ convs, projectOf }: { convs: Conversations; projectOf: Record<string, Project> }) {
  const version = useWork((s) => s.tasksVersion);
  const working = convs.all.filter((c) => c.st === "work" || c.st === "queue").sort((a, b) => Number(a.st === "queue") - Number(b.st === "queue") || (a.run?.startedAt ?? 0) - (b.run?.startedAt ?? 0));
  const delivered = convs.all.filter((c) => c.st === "new").sort((a, b) => b.at - a.at);
  const list = useRef<HTMLElement>(null);
  useTick(15_000, working.length > 0);

  // Cuánto cambió cada entrega (una consulta por intento).
  const [changed, setChanged] = useState<Record<string, Changed>>({});
  const asked = useRef(new Set<string>());
  const runIds = delivered.map((c) => c.run!.id).join();
  useEffect(() => {
    for (const id of runIds.split(",").filter(Boolean)) {
      if (asked.current.has(id)) continue;
      asked.current.add(id);
      void runChanges(id)
        .then((l) => setChanged((m) => ({ ...m, [id]: { n: l.length, added: l.reduce((a, f) => a + f.added, 0), removed: l.reduce((a, f) => a + f.removed, 0) } })))
        .catch(() => asked.current.delete(id));
    }
  }, [runIds]);

  // «Para hoy» solo aparece si marcaste algo.
  const day = localDate();
  const [today, setToday] = useState<Task[]>([]);
  useEffect(() => {
    void listTasks({ today: day }).then(setToday).catch(toastError);
  }, [version, day]);
  const listed = new Set([...working, ...delivered].map((c) => c.task.id));
  const [allToday, setAllToday] = useState(false);
  const forToday = today.filter((t) => !listed.has(t.id) && t.status !== "done" && t.status !== "archived");

  useFlip(list, [working.map((c) => c.task.id).join(), delivered.map((c) => c.task.id).join(), forToday.map((t) => t.id).join()]);
  return (
    <section className="ini-side" ref={list} aria-label="Lo demás">
      <h2 className="ini-h">
        Trabajando {working.length > 0 && <span className="n">{working.length}</span>}
      </h2>
      {working.length === 0 && <p className="ini-none">{combo("Nada trabajando. Ctrl+K para empezar algo.")}</p>}
      {working.map((c) => {
        const run = c.run;
        const line = c.st === "queue" ? "en cola" : run && ACTIVE_STATES.has(run.state) ? runLine(run) : null;
        return (
          <ConvLine key={c.task.id} c={c} project={projectOf[c.task.projectId]} time={run && c.st === "work" ? minutes(Date.now() - (run.startedAt ?? run.createdAt)) : ""}>
            {line && ` · ${line}`}
            {c.extra && <b className={c.quiet ? "quiet" : undefined}> · {c.extra}</b>}
          </ConvLine>
        );
      })}
      {delivered.length > 0 && (
        <>
          <h2 className="ini-h">
            Entregó mientras no estabas <span className="n">{delivered.length}</span>
            <button type="button" className="linkbtn" onClick={() => delivered.forEach((c) => markSeen(c.task.id))}>
              Marcar vistas
            </button>
          </h2>
          {delivered.map((c) => {
            const f = changed[c.run!.id];
            return (
              <ConvLine key={c.task.id} c={c} project={projectOf[c.task.projectId]} time={fmtAgo(c.run!.endedAt ?? c.at)} focus="delivery">
                {!!f?.n && (
                  <>
                    {` · ${f.n === 1 ? "1 archivo" : `${f.n} archivos`} `}
                    <span className="lines-delta">
                      <span className="plus">+{f.added}</span>
                      <span className="minus">−{f.removed}</span>
                    </span>
                  </>
                )}
              </ConvLine>
            );
          })}
        </>
      )}
      {forToday.length > 0 && (
        <>
          <h2 className="ini-h">
            Para hoy <span className="n">{forToday.length}</span>
          </h2>
          {(allToday ? forToday : forToday.slice(0, 5)).map((t) => (
            <button key={t.id} type="button" className="now-row" data-flip={t.id} title={t.title} onClick={() => navigate({ kind: "task", id: t.id })}>
              <StateIcon st={t.status === "next" ? "next" : t.status === "backlog" ? "todo" : "doing"} />
              <span className="now-t">{t.title}</span>
              <span className="now-tm">{t.dueDate ? fmtDue(t.dueDate, day).text : ""}</span>
              <span className="now-s">{projectOf[t.projectId]?.name ?? "General"}</span>
            </button>
          ))}
          {forToday.length > 5 && (
            <button type="button" className="linkbtn ini-more" aria-expanded={allToday} onClick={() => setAllToday((v) => !v)}>
              {allToday ? "Ver menos" : `${forToday.length - 5} más`}
            </button>
          )}
        </>
      )}
    </section>
  );
}

// ─────────────────────── Inicio ───────────────────────

const inField = (el: Element | null) => !!el && ((el as HTMLElement).isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

export function HomeView({ convs }: { convs: Conversations }) {
  const inbox = useWork((s) => s.inbox);
  const tasks = useWork((s) => s.tasks);
  const projects = useWork((s) => s.projects);
  const attention = useWork((s) => s.attention);
  useEffect(() => {
    void ensureTasks(inbox.map((i) => i.taskId));
  }, [inbox]);

  // Resultado en su lugar y cierre: una ficha por cierre (un Deshacer que llega antes la cancela).
  const fxs = useRef(new Map<string, Fx>());
  const [fxVersion, bump] = useReducer((n: number) => n + 1, 0);
  const setFx = useCallback((id: string, fx: Fx | null) => {
    if (fx) fxs.current.set(id, fx);
    else fxs.current.delete(id);
    bump();
  }, []);
  const [flashes, setFlashes] = useState<Record<string, number>>({});
  const flash = useCallback((id: string) => setFlashes((f) => ({ ...f, [id]: (f[id] ?? 0) + 1 })), []);
  const scroll = useRef<HTMLDivElement>(null);

  // Lo que ya se quitó y lo que vuelve: se limpia cuando la lista de Rust lo confirma.
  useEffect(() => {
    const ids = new Set(inbox.map((i) => i.id));
    let changed = false;
    for (const [id, fx] of fxs.current) {
      if ((fx.phase === "back" && ids.has(id)) || (fx.phase === "hidden" && !ids.has(id))) {
        fxs.current.delete(id);
        changed = true;
      }
    }
    if (changed) bump();
  }, [inbox]);

  // Lo nuevo entra arriba de su grupo, abriéndose y resaltado (no al abrir Inicio).
  const seen = useRef<Set<string> | null>(null);
  const entering = useRef(new Set<string>());
  const displayed = useMemo(() => {
    const ids = new Set(inbox.map((i) => i.id));
    // Un turno terminado es una entrega, no algo «para revisar»: Rust ya no crea esos avisos; si llegara uno
    // viejo, Inicio no lo muestra (se ve en la conversación y en «Entregó mientras no estabas»).
    const list = inbox.filter((i) => i.kind !== "review" && fxs.current.get(i.id)?.phase !== "hidden");
    for (const fx of fxs.current.values()) if (!ids.has(fx.item.id) && fx.phase !== "hidden") list.push(fx.item);
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inbox, fxVersion]);
  if (seen.current === null) seen.current = new Set(displayed.map((i) => i.id));
  for (const i of displayed) {
    if (!seen.current.has(i.id)) {
      seen.current.add(i.id);
      entering.current.add(i.id);
    }
  }
  useEffect(() => {
    if (!entering.current.size) return;
    const ids = [...entering.current];
    entering.current.clear();
    setFlashes((f) => {
      const n = { ...f };
      for (const id of ids) n[id] = (n[id] ?? 0) + 1;
      return n;
    });
  });
  // Al quitarse de la vista, se puede volver a anunciar si regresa.
  useEffect(() => {
    const shown = new Set(displayed.map((i) => i.id));
    for (const id of [...(seen.current ?? [])]) if (!shown.has(id)) seen.current!.delete(id);
  }, [displayed]);

  // Grupos en el orden del menú (General primero y luego los proyectos); dentro, lo más nuevo arriba.
  const groups = useMemo(() => {
    const order = new Map(projects.map((p, i) => [p.id, i]));
    const m = new Map<string, InboxItem[]>();
    for (const i of [...displayed].sort((a, b) => b.createdAt - a.createdAt)) {
      const k = i.projectId ?? GENERAL;
      m.set(k, [...(m.get(k) ?? []), i]);
    }
    return [...m.entries()].sort(([a], [b]) => (order.get(a) ?? 999) - (order.get(b) ?? 999));
  }, [displayed, projects]);
  const projectOf = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p])), [projects]);
  const models = useMemo(() => {
    const m: Record<string, Model> = {};
    for (const i of displayed) m[i.id] = describe(i, i.taskId ? tasks[i.taskId] : undefined);
    return m;
  }, [displayed, tasks]);
  const total = inbox.filter((i) => i.kind !== "review").length - [...fxs.current.values()].filter((f) => f.phase !== "back" && f.item.kind !== "review" && inbox.some((i) => i.id === f.item.id)).length;

  const order = () => [...(scroll.current?.querySelectorAll<HTMLElement>(".att-card:not(.gone)") ?? [])].map((c) => c.dataset.id!);
  const focusCard = useCallback((id: string | null | undefined) => {
    if (!id) return;
    const box = scroll.current?.querySelector<HTMLElement>(`.att-card[data-id="${CSS.escape(id)}"] .att-box`);
    if (!box) return;
    box.focus({ preventScroll: true });
    const sc = scroll.current!.getBoundingClientRect();
    const r = box.getBoundingClientRect();
    const d = r.top < sc.top + 12 ? r.top - sc.top - 12 : r.bottom > sc.bottom - 12 ? r.bottom - sc.bottom + 12 : 0;
    if (d) scroll.current!.scrollBy({ top: d, behavior: reducedMotion() ? "auto" : "smooth" });
  }, []);
  /** A cuál le toca el foco cuando se vaya la que atendiste: con la lista ya sin ella, para medir dónde queda. */
  const upNext = useRef<string | null>(null);
  useLayoutEffect(() => {
    focusCard(upNext.current);
    upNext.current = null;
  }, [displayed, focusCard]);

  const resolve: Resolve = useCallback(
    async (item, key, perform, opts = {}) => {
      if (fxs.current.get(item.id)?.outcome) return false;
      const token = {};
      const live = () => fxs.current.get(item.id)?.token === token;
      const ids = order();
      const pos = ids.indexOf(item.id);
      const next = ids[pos + 1] ?? ids[pos - 1] ?? null;
      const hadFocus = !!document.activeElement?.closest(`.att-card[data-id="${CSS.escape(item.id)}"]`) || document.activeElement === document.body;
      const t0 = performance.now();
      if (!opts.after) setFx(item.id, { item, outcome: key, label: opts.label, phase: "outcome", token });
      try {
        await perform();
      } catch (e) {
        if (live() || opts.after) setFx(item.id, null);
        toastError(e);
        return false;
      }
      if (opts.after) setFx(item.id, { item, outcome: key, label: opts.label, phase: "outcome", token });
      else if (!live()) return true;
      const undo = opts.undo;
      notify(opts.text ?? OUTCOME[key][2], {
        undo: undo
          ? () => {
              const cur = fxs.current.get(item.id);
              // Si la tarjeta aún no se cierra, se cancela ahí mismo; si ya se cerró, vuelve a su lugar.
              setFx(item.id, { item, outcome: null, phase: "back", token: {} });
              if (cur?.phase !== "outcome" && cur?.phase !== "gone") entering.current.add(item.id);
              flash(item.id);
              undo()
                .then(() => notify("Volvió a Inicio."))
                .catch((e) => {
                  setFx(item.id, null);
                  toastError(e);
                });
            }
          : undefined,
      });
      const quick = reducedMotion();
      window.setTimeout(
        () => {
          if (!live()) return;
          setFx(item.id, { ...fxs.current.get(item.id)!, phase: "gone" });
          window.setTimeout(
            () => {
              if (!live()) return;
              if (hadFocus) upNext.current = next;
              setFx(item.id, { ...fxs.current.get(item.id)!, phase: "hidden" });
              // Por si Rust nunca lo quita (no debería): vuelve a mostrarse en 10 s.
              window.setTimeout(() => live() && setFx(item.id, null), 10_000);
            },
            quick ? 0 : 260,
          );
        },
        Math.max(0, (quick ? 450 : 750) - (opts.after ? 0 : performance.now() - t0)),
      );
      return true;
    },
    [setFx, flash, focusCard],
  );

  const ctx: Ctx = useMemo(
    () => ({
      resolve,
      dismiss: (item) =>
        void resolve(item, "dismiss", () => resolveInbox(item.id, "archivado"), {
          text: item.kind === "routine" ? "Quitado de Inicio." : "Quitado de Inicio. La tarea sigue en su proyecto.",
          undo: () => reopenInbox(item.id),
        }),
      open: (item, focus) => openTask(item, focus),
    }),
    [resolve],
  );

  // Llegaste con un clic en el aviso de Windows (F2.5): se trae a la vista y se resalta.
  useEffect(() => {
    if (!attention?.itemId) return;
    const id = attention.itemId;
    requestAnimationFrame(() => {
      const card = scroll.current?.querySelector<HTMLElement>(`.att-card[data-id="${CSS.escape(id)}"]`);
      card?.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
      flash(id);
    });
  }, [attention?.seq, attention?.itemId, flash]);

  // Teclado: ↑/↓ (o J/K) entre avisos, Enter abre, Supr quita, Esc suelta el foco. Ctrl+Z lo atiende el aviso de abajo.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const active = document.activeElement as HTMLElement | null;
      // Con la caja vacía, ↓ baja a los avisos (y ↑ desde el primero regresa a ella).
      const start = scroll.current?.querySelector<HTMLTextAreaElement>(".start-box textarea");
      if ((inField(active) && !(active === start && !start?.value && e.key === "ArrowDown")) || busyLayer()) return;
      const ids = order();
      if (!ids.length) return;
      const onCard = active?.dataset?.card;
      const within = active?.closest?.<HTMLElement>(".att-box")?.dataset.card;
      const cur = within ? ids.indexOf(within) : -1;
      const k = e.key;
      if (k === "ArrowDown" || k === "j") {
        e.preventDefault();
        focusCard(cur < 0 ? ids[0] : ids[Math.min(ids.length - 1, cur + 1)]);
      } else if (k === "ArrowUp" || k === "k") {
        e.preventDefault();
        if (k === "ArrowUp" && cur === 0 && start) start.focus();
        else focusCard(cur < 0 ? ids[0] : ids[Math.max(0, cur - 1)]);
      } else if (onCard && k === "Enter") {
        e.preventDefault();
        const item = displayedRef.current.find((i) => i.id === onCard);
        if (item) openTask(item);
      } else if (onCard && (k === "Delete" || k === "Backspace")) {
        e.preventDefault();
        const item = displayedRef.current.find((i) => i.id === onCard);
        if (item) ctxRef.current.dismiss(item);
      } else if (onCard && k === "Escape") {
        (document.activeElement as HTMLElement).blur();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [focusCard]);
  const displayedRef = useRef(displayed);
  displayedRef.current = displayed;
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;

  return (
    <div className="inicio lienzo">
      <div className="scroll" ref={scroll}>
        <div className="ini-in">
          <NoProviderNotice />
          <ImportNotice />
          <StartBox />
          <div className="ini-cols">
            <section className="ini-turn" aria-label="Tu turno">
              <h1 className="ini-h">
                Tu turno {total > 0 && <Counter value={total} />}
              </h1>
              {groups.length ? (
                <>
                  {groups.map(([pid, items]) => (
                    <section key={pid} className="att-group">
                      <GroupLabel project={projectOf[pid]} count={items.filter((i) => !fxs.current.get(i.id)?.outcome).length} />
                      <div className="att-cards">
                        {items.map((i) => (
                          <AttCard key={i.id} item={i} model={models[i.id]} fx={fxs.current.get(i.id)} entering={entering.current.has(i.id)} flashSeq={flashes[i.id] ?? 0} ctx={ctx} project={projectOf[pid]} />
                        ))}
                      </div>
                    </section>
                  ))}
                  <p className="kb-hint">
                    <kbd>↑</kbd>
                    <kbd>↓</kbd> para moverte · <kbd>{kbd("Enter")}</kbd> abre · <kbd>{kbd("Supr")}</kbd> quita · <kbd>{kbd("Ctrl Z")}</kbd> deshace · <kbd>{kbd("Ctrl J")}</kbd> siguiente que te espera
                  </p>
                </>
              ) : (
                <AllClear />
              )}
            </section>
            <ErrorBoundary name="Trabajando">
              <Side convs={convs} projectOf={projectOf} />
            </ErrorBoundary>
          </div>
        </div>
      </div>
    </div>
  );
}

function AllClear(): ReactNode {
  return (
    <div className="allclear">
      <Icon name="check" drawn />
      <b>Todo al día</b>
      <span>Nada te necesita. Lo que termine o pregunte aparecerá aquí.</span>
    </div>
  );
}
