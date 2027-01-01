/**
 * Rutinas (F3): lo que Pilas hace sola a su hora, sin supervisión, aunque la ventana esté cerrada.
 * Lista + editor: qué hace, cuándo (dibujado, `RoutineWhen.tsx`, o en una frase), qué puede hacer sin
 * supervisión, qué deja al terminar y qué pasa si la computadora estaba apagada.
 * *Probar ahora*, historial de corridas y permisos dados con «Permitir y repetir».
 * Global (barra lateral › Rutinas) y por proyecto (Proyecto › Rutinas).
 */
import { Icon, type IconName } from "../ui/icons";
import { cantRead, Empty, Fold, useFlip, useRetry, Button, IconButton, Segmented, Select, StateBadge, Tag, ViewBody, ViewPanel, glide } from "../ui";
import "./Routines.css";
import { useEffect, useMemo, useState, type ReactNode, useRef } from "react";
import { navigate } from "../nav";
import {
  allowAndRetry,
  deleteRoutine,
  disallowRoutine,
  fmtUsd,
  GENERAL,
  getRoutine,
  listRoutines,
  ownCost,
  permissionLabel,
  promoteRoutineRun,
  reviewEnable,
  reviewGet,
  routinePreview,
  routineRuns,
  runRoutineNow,
  saveRoutine,
  setRoutineEnabled,
  setRoutinesPaused,
  type ReviewState,
  type Run,
  type RoutineSave,
  type RoutineView,
  type SchedulePreview,
  type Task,
} from "../work/api";
import { ACTIVE_STATES } from "../pi/runViews";
import { bumpRoutines, noteTask, useWork } from "../work/store";
import { useModels } from "../work/catalog";
import { ModelSelect, ThinkingSelect, thinkingFor } from "../work/models";
import { usePrices } from "../work/billing";
import { fmtAgo, toast, toastError, useTick } from "../components/ui";
import { DEFAULTS, phraseOf } from "../work/schedule";
import { fmtWhen } from "../ui/work/time";
import { MiniWhen, WhenEditor } from "./RoutineWhen";
import { focusHere } from "../ui/focus";
import { modKey, TRAY } from "../ui/keys";

// ─────────────────────────── Revisión semanal (F4.4) ───────────────────────────

/** La rutina de la revisión semanal (si existe) y si dijiste «Ahora no»; se recarga con las rutinas. */
export function useReview(): [ReviewState | null, () => void] {
  const rev = useWork((s) => s.routines.rev);
  const [state, setState] = useState<ReviewState | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    void reviewGet()
      .then((s) => alive && setState(s))
      .catch(() => alive && setState(null));
    return () => {
      alive = false;
    };
  }, [rev, n]);
  return [state, () => setN((x) => x + 1)];
}

/** «Activar»: la crea (viernes 17:00, solo mirar) o la reanuda, y dice cuándo llega la primera. */
export async function enableReview(): Promise<RoutineView> {
  const r = await reviewEnable();
  bumpRoutines();
  toast(r.next[0] ? `Revisión semanal activa: la primera llega a Inicio el ${fmtWhen(r.next[0])}.` : "Revisión semanal activa.", "info", {
    label: "Ver la rutina",
    run: () => navigate({ kind: "routines", id: r.id }),
  });
  return r;
}

/** En la lista global, mientras no exista: la sugerencia, que se activa con un clic. */
function ReviewSuggestion({ onEnabled }: { onEnabled: (r: RoutineView) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="rt-suggest" data-flip="sugerencia" title="Cada viernes repasa todos los proyectos y propone qué subir a Ahora y qué archivar">
      <span className="rt-main">
        <span className="rt-title">
          Revisión semanal
        </span>
        <MiniWhen cron="0 17 * * 5" text="cada viernes a las 17:00" />
      </span>
      <Button
        size="sm"
        variant="primary"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void enableReview()
            .then(onEnabled)
            .catch(toastError)
            .finally(() => setBusy(false));
        }}
      >
        Activar
      </Button>
    </div>
  );
}

/** Cómo terminó una corrida (lista e historial). */
function outcomeOf(run: Run): { icon: IconName; label: string; cls: string } {
  if (ACTIVE_STATES.has(run.state)) return { icon: "pulse", label: "corriendo", cls: "running" };
  if (run.error) return { icon: "fail", label: "falló", cls: "failed" };
  if (run.denied?.length) return { icon: "alert", label: "le faltó un permiso", cls: "denied" };
  if (!run.summary) return { icon: "stop", label: "detenida", cls: "stopped" };
  return { icon: "check", label: "terminó", cls: "ok" };
}

/** Para empezar sin escribir: qué hace y cuándo. Un clic la pone en el editor. */
const STARTERS = [
  { title: "Pendientes del día", prompt: "Resume lo que quedó pendiente en mis proyectos y dime por dónde conviene empezar hoy.", when: "de lunes a viernes a las 8:30", cron: "30 8 * * 1-5" },
  { title: "Dependencias con fallas", prompt: "Revisa las dependencias con vulnerabilidades y dime cuáles conviene actualizar.", when: "cada lunes a las 9:00", cron: "0 9 * * 1" },
  { title: "Cierre de mes", prompt: "Resume lo que se terminó este mes en el proyecto y lo que se quedó a medias.", when: "el último día de cada mes a las 17:00", cron: "0 17 L * *" },
];

/** Lo que se puede volver a interpretar: un cron escrito a mano se dice «según el cron «…»», y eso ya no es una frase. */
const whenOf = (r: RoutineView) => (!r.scheduleText || r.scheduleText.startsWith("según el cron") ? r.schedule : r.scheduleText);

/** Nombre por defecto (igual que Rust): el principio de lo que hace. */
function defaultTitle(prompt: string): string {
  const first = prompt.trim().split("\n")[0].trim();
  if (first.length <= 48) return first;
  const cut = first.slice(0, 48);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 0 ? cut.lastIndexOf(" ") : 48)}…`;
}

function useSchedulePreview(text: string): SchedulePreview | null {
  const [p, setP] = useState<SchedulePreview | null>(null);
  useEffect(() => {
    if (!text.trim()) {
      setP(null);
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      void routinePreview(text)
        .then((r) => alive && setP(r))
        .catch((e) => alive && setP({ cron: null, text: null, hint: null, error: cantRead("el horario", e), next: [] }));
    }, 180);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [text]);
  return p;
}

// ─────────────────────────── Página y panel ───────────────────────────

/** Barra lateral › Rutinas: todas, con su proyecto. */
export function RoutinesView({ id, prompt, projectId }: { id?: string; prompt?: string; projectId?: string }) {
  const paused = useWork((s) => s.routines.paused);
  return (
    <ViewPanel
      id="routines"
      title="Rutinas"
      sub="Lo que Pilas hace sola, a su hora."
      actions={
        <Button
          size="sm"
          icon={paused ? "play" : undefined}
          onClick={() =>
            void setRoutinesPaused(!paused)
              .then(() => bumpRoutines(!paused))
              .catch(toastError)
          }
          title={paused ? "Vuelven a correr a su hora (las que se perdieron en la pausa no se ponen al día)" : `Ninguna corre a su hora hasta que las reanudes (también desde ${TRAY})`}
        >
          {paused ? "Reanudar todas" : "Pausar todas"}
        </Button>
      }
    >
      <ViewBody>
        <RoutinesPane selected={id} prompt={prompt} newProjectId={projectId} onSelect={(sel) => navigate({ kind: "routines", id: sel })} />
      </ViewBody>
    </ViewPanel>
  );
}

/** Lista + editor. `projectId`: solo las de ese proyecto (y las nuevas van ahí). `newProjectId`: dónde
 *  empieza una nueva en la lista global (Ctrl+K › Programar desde un proyecto). */
export function RoutinesPane({
  projectId,
  selected,
  onSelect,
  prompt,
  newProjectId,
}: {
  projectId?: string;
  selected?: string;
  onSelect: (id?: string) => void;
  prompt?: string;
  newProjectId?: string;
}) {
  const rev = useWork((s) => s.routines.rev);
  const projects = useWork((s) => s.projects);
  const [list, setList] = useState<RoutineView[] | null>(null);
  const fail = useRetry();
  const [paused, setPaused] = useState(false);
  const [starter, setStarter] = useState<(typeof STARTERS)[number] | undefined>();
  useTick(30_000);
  useEffect(() => {
    let alive = true;
    void listRoutines(projectId)
      .then((r) => {
        if (!alive) return;
        setList(r.routines);
        setPaused(r.paused);
        fail.setError(null);
      })
      .catch((e) => alive && fail.setError(cantRead("las rutinas", e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, rev, fail.n]);
  const projectOf = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p])), [projects]);
  // El editor queda debajo de la lista (ventana angosta) o más arriba de lo que ves: al elegir, la vista va a donde empieza.
  const detail = useRef<HTMLDivElement>(null);
  const pick = (id: string) => {
    onSelect(id);
    requestAnimationFrame(() => {
      const el = detail.current;
      const top = el?.getBoundingClientRect().top;
      if (el && (el.previousElementSibling!.getBoundingClientRect().bottom <= top! || top! < el.closest(".vp-scroll")!.getBoundingClientRect().top)) el.scrollIntoView({ block: "start", behavior: glide() });
    });
  };

  const box = useRef<HTMLDivElement>(null);
  useFlip(box, [list?.map((r) => r.id).join(), paused], { ready: !!list });

  if (!list) return <Empty loading error={fail.error} onRetry={fail.retry} />;
  const current = selected && selected !== "new" ? list.find((r) => r.id === selected) : !selected ? list[0] : undefined;
  const creating = selected === "new" || list.length === 0 || !current;

  return (
    <div className="rt">
      <div className="rt-list" ref={box}>
        <Button size="sm" icon="plus" className={creating ? "is-pressed rt-new" : "rt-new"} aria-pressed={creating} onClick={() => (setStarter(undefined), onSelect("new"))}>
          Nueva rutina
        </Button>
        {paused && (
          <div className="rt-paused" role="status" data-flip="pausa">
            En pausa: no corren a su hora.
            <button
              type="button"
              className="linkbtn"
              onClick={() =>
                void setRoutinesPaused(false)
                  .then(() => bumpRoutines(false))
                  .catch(toastError)
              }
            >
              Reanudar
            </button>
          </div>
        )}
        {list.map((r) => (
          <RoutineRow key={r.id} r={r} on={!creating && current?.id === r.id} project={projectId ? undefined : projectOf[r.projectId]?.name} onClick={() => pick(r.id)} />
        ))}
        {!projectId && !list.some((r) => r.kind === "review") && <ReviewSuggestion onEnabled={(r) => onSelect(r.id)} />}
        {creating && !prompt && (
          <div className="rt-starters" data-flip="empezar">
            <span className="rt-label">Para empezar</span>
            {STARTERS.map((s) => (
              <button key={s.title} type="button" className="rt-row" aria-pressed={starter === s} onClick={() => (setStarter(s), pick("new"))}>
                <span className="rt-title">{s.title}</span>
                <MiniWhen cron={s.cron} text={s.when} />
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="rt-detail" ref={detail}>
        {creating ? (
          <RoutineEditor
            key={`new:${projectId ?? newProjectId ?? ""}:${prompt ?? ""}:${starter?.title ?? ""}`}
            projectId={projectId ?? newProjectId}
            prompt={prompt ?? starter?.prompt}
            starter={starter}
            onSaved={(r) => onSelect(r.id)}
          />
        ) : (
          current && <RoutineEditor key={current.id} routine={current} projectId={projectId} onSaved={(r) => onSelect(r.id)} onDeleted={() => onSelect(undefined)} />
        )}
      </div>
    </div>
  );
}

function RoutineRow({ r, on, project, onClick }: { r: RoutineView; on: boolean; project?: string; onClick: () => void }) {
  const o = r.last && !r.running ? outcomeOf(r.last) : null;
  // Un solo dato: lo que falló manda; si no, cuándo vuelve a correr.
  const bad = o && (o.cls === "failed" || o.cls === "denied");
  const status = r.running ? "corriendo…" : bad ? `${o.label} ${fmtWhen(r.last!.createdAt)}` : !r.enabled ? "en pausa" : r.next[0] ? fmtWhen(r.next[0]) : "";
  return (
    <button type="button" className={`rt-row${on ? " is-on" : ""}${r.enabled ? "" : " is-off"}`} data-flip={r.id} onClick={onClick} aria-current={on ? "true" : undefined}>
      <span className="rt-title">{r.title}</span>
      <MiniWhen cron={r.schedule} text={r.scheduleText || r.schedule} />
      <span className="rt-sub">
        {drafts.has(r.id) && !on ? <span className="rt-unsaved">sin guardar</span> : status && <span className={bad ? `o-${o.cls}` : undefined}>{status}</span>}
        {r.kind === "review" ? <span>todos los proyectos</span> : project && project !== "General" && <span>{project}</span>}
      </span>
      {r.running && <span className="live" title="corriendo" />}
    </button>
  );
}

// ─────────────────────────── Editor ───────────────────────────

type Form = {
  title: string;
  prompt: string;
  when: string;
  projectId: string;
  permission: "mirar" | "seguro";
  output: "inbox" | "file";
  missed: "once" | "skip";
  model: string;
  /** Razonamiento de su modelo; "" = el del modelo. */
  thinking: string;
};

/** Lo escrito sin guardar, por rutina: cambiar de rutina o de sección no lo tira (como en Equipo › Agentes). */
const drafts = new Map<string, Form>();

function RoutineEditor({
  routine,
  projectId,
  prompt,
  starter,
  onSaved,
  onDeleted,
}: {
  routine?: RoutineView;
  projectId?: string;
  prompt?: string;
  starter?: (typeof STARTERS)[number];
  onSaved: (r: RoutineView) => void;
  onDeleted?: () => void;
}) {
  const projects = useWork((s) => s.projects);
  const initial = (): Form => ({
    title: routine?.title ?? starter?.title ?? "",
    prompt: routine?.prompt ?? prompt ?? "",
    when: routine ? whenOf(routine) : (starter?.when ?? phraseOf(DEFAULTS.week)),
    projectId: routine?.projectId ?? projectId ?? GENERAL,
    permission: routine?.permission ?? "mirar",
    output: routine?.output ?? "inbox",
    missed: routine?.missed ?? "once",
    model: routine?.model ?? "",
    thinking: routine?.thinking ?? "",
  });
  const slot = routine?.id ?? `nueva:${projectId ?? ""}:${starter?.title ?? prompt ?? ""}`;
  const [form, setForm] = useState<Form>(() => drafts.get(slot) ?? initial());
  const catalog = useModels();
  const saved = useMemo(initial, [routine?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  // Cambió por fuera (una conversación, otra ventana): si no la tocaste, se ve la nueva; lo que acabas de guardar quedó como Rust lo dejó.
  const [base, setBase] = useState(saved);
  const [sent, setSent] = useState<Form | null>(null);
  if (base !== saved) {
    setBase(saved);
    if (form === sent || JSON.stringify(form) === JSON.stringify(base)) setForm(saved);
  }
  const dirty = !routine || JSON.stringify(form) !== JSON.stringify(saved);
  const touched = JSON.stringify(form) !== JSON.stringify(saved);
  useEffect(() => {
    if (touched) drafts.set(slot, form);
    else drafts.delete(slot);
  }, [slot, form, touched]);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const preview = useSchedulePreview(form.when);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));
  const project = projects.find((p) => p.id === form.projectId);
  // Razonamiento (docs/UX-RAZONAMIENTO.md): con el modelo del proyecto, sin elegir, vale el del proyecto.
  const effModel = form.model || project?.defaultModel || catalog?.defaultModel || "";
  const projectThinking = !form.model || form.model === project?.defaultModel ? (project?.defaultThinking ?? "") : "";
  const scheduleOk = !!preview?.cron && !preview.error;
  const canSave = !!form.prompt.trim() && scheduleOk && !busy;

  async function act(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }
  const input = (enabled?: boolean): RoutineSave => ({
    id: routine?.id ?? null,
    projectId: form.projectId,
    title: form.title.trim(),
    prompt: form.prompt,
    when: form.when,
    permission: form.permission,
    output: form.output,
    missed: form.missed,
    model: form.model || null,
    thinking: form.thinking || null,
    ...(enabled === undefined ? {} : { enabled }),
  });

  const save = () =>
    act(async () => {
      const r = await saveRoutine(input(routine ? undefined : true));
      setSent(form);
      drafts.delete(slot);
      bumpRoutines();
      toast(r.enabled && r.next[0] ? `«${r.title}» guardada · próxima: ${fmtWhen(r.next[0])}` : `«${r.title}» guardada`);
      onSaved(r);
    });
  // Nueva: se guarda en pausa y corre ya (ves el resultado antes de activarla). Con cambios sin
  // guardar, primero se guardan.
  const tryNow = () =>
    act(async () => {
      let id = routine?.id;
      if (!routine || dirty) {
        const r = await saveRoutine(input(routine ? undefined : false));
        setSent(form);
        drafts.delete(slot);
        bumpRoutines(); // ya existe, aunque la prueba no arranque
        id = r.id;
        if (!routine) onSaved(r);
      }
      await runRoutineNow(id!);
      bumpRoutines();
      toast(routine ? "Probando la rutina: el resultado llega a Inicio." : "La guardé en pausa y la estoy probando: actívala cuando te guste el resultado.", "info", {
        label: "Ir a Inicio",
        run: () => navigate({ kind: "home" }),
      });
    });
  const toggle = () =>
    act(async () => {
      const r = await setRoutineEnabled(routine!.id, !routine!.enabled);
      bumpRoutines();
      toast(r.enabled ? (r.next[0] ? `Activa · próxima: ${fmtWhen(r.next[0])}` : "Activa") : "En pausa: no corre a su hora");
    });
  const remove = () =>
    act(async () => {
      await deleteRoutine(routine!.id);
      drafts.delete(slot);
      bumpRoutines();
      toast(`Eliminé «${routine!.title}» (sus corridas siguen en Inicio y en sus tareas).`);
      onDeleted?.();
    });

  return (
    <div className="surface rt-editor" onKeyDown={(e) => modKey(e) && e.key === "Enter" && dirty && canSave && (e.preventDefault(), void save())}>
      <div className="rt-editor-head">
        <input className="rt-name" value={form.title} aria-label="Nombre" placeholder={defaultTitle(form.prompt) || "Nueva rutina"} onChange={(e) => set("title", e.target.value)} />
        {routine && (routine.running ? <StateBadge tone="run">corriendo</StateBadge> : <StateBadge tone={routine.enabled ? "ok" : "queued"}>{routine.enabled ? "Activa" : "En pausa"}</StateBadge>)}
      </div>

      <label className="rt-field">
        <span>Qué hace</span>
        <textarea className="well rt-area" rows={3} value={form.prompt} placeholder="Revisa las dependencias con vulnerabilidades y dime cuáles conviene actualizar." onChange={(e) => set("prompt", e.target.value)} ref={!routine && !form.prompt ? focusHere : undefined} />
      </label>

      <div className="rt-field">
        <span>Cuándo</span>
        <WhenEditor value={form.when} onChange={(v) => set("when", v)} preview={preview} />
      </div>

      <div className="rt-set">
        <Line label="Proyecto">
          {routine?.kind === "review" ? (
            <span className="rt-static">Todos los que tienen ruta o movimiento</span>
          ) : (
            <Select align="start" ariaLabel="Proyecto" value={form.projectId} onChange={(v) => set("projectId", v)} options={projects.map((p) => ({ value: p.id, label: p.id === GENERAL ? "General" : p.name }))} />
          )}
        </Line>
        <Line label="Quién la hace">
          <ModelSelect value={form.model} onChange={(v) => setForm((f) => ({ ...f, model: v, thinking: "" }))} fallback={project?.defaultModel} clearable projectId={project?.id} />
          {thinkingFor(catalog, effModel) && (
            // Sin elegir: el del proyecto si usa su modelo (db.rs › run_create), si no el del modelo.
            <ThinkingSelect model={effModel} value={form.thinking || projectThinking} onChange={(v) => set("thinking", v === "" && projectThinking ? (thinkingFor(catalog, effModel)?.start ?? "") : v)} compact />
          )}
        </Line>
        <Line label="Puede">
          <Segmented
            size="sm"
            label="Qué puede hacer sola"
            value={form.permission}
            onChange={(v) => set("permission", v)}
            options={[
              { value: "mirar", label: "Solo mirar", icon: "eye", title: "Lee, busca y corre comandos que no cambian nada. Si necesita más, te lo pide en Inicio" },
              { value: "seguro", label: "Cambiar archivos", icon: "edit", title: "Cambia archivos dentro del proyecto. Lo delicado (borrar en masa, git push, instalar) te lo pide en Inicio" },
            ]}
          />
        </Line>
        <Line label="Al terminar">
          <Segmented
            size="sm"
            label="Qué deja al terminar"
            value={form.output}
            onChange={(v) => set("output", v)}
            options={[
              { value: "inbox", label: "Avisa en Inicio", icon: "tray" },
              { value: "file", label: "Avisa y guarda un archivo", icon: "file", title: `En ${project?.folder ?? "la carpeta del proyecto"}${project?.folder?.includes("\\") ? "\\" : "/"}Rutinas` },
            ]}
          />
        </Line>
        <Line label="Si estaba apagada">
          <Segmented
            size="sm"
            label="Si la computadora estaba apagada a su hora"
            value={form.missed}
            onChange={(v) => set("missed", v)}
            options={[
              { value: "once", label: "Corre al abrir Pilas", icon: "loop", title: "Una sola vez, aunque se haya perdido varias" },
              { value: "skip", label: "Espera a la siguiente", icon: "clock" },
            ]}
          />
        </Line>
      </div>

      {routine && routine.allowed.length > 0 && <AllowedList routine={routine} />}

      <div className="rt-actions">
        {routine ? (
          <>
            {confirmDelete ? (
              <span className="rt-confirm">
                <span>¿Eliminarla?</span>
                <Button size="sm" variant="danger" disabled={busy} onClick={() => void remove()}>
                  Sí, eliminar
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                  No
                </Button>
              </span>
            ) : (
              <button type="button" className="linkbtn rt-delete" onClick={() => setConfirmDelete(true)}>
                Eliminar
              </button>
            )}
            <span className="rt-actions-gap" />
            <Button size="sm" disabled={busy} onClick={() => void toggle()}>
              {routine.enabled ? "Pausar" : "Activar"}
            </Button>
            <Button size="sm" icon="play" disabled={!canSave || routine.running} onClick={() => void tryNow()} title={routine.running ? "Ya está corriendo" : "Correrla ya (no cambia su próxima hora)"}>
              Probar ahora
            </Button>
            {dirty && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setForm(initial())}>
                Descartar cambios
              </Button>
            )}
            <Button size="sm" variant="primary" disabled={!dirty || !canSave} kbd="Ctrl Enter" onClick={() => void save()}>
              Guardar cambios
            </Button>
          </>
        ) : (
          <>
            <span className="rt-actions-gap" />
            <Button size="sm" icon="play" disabled={!canSave} onClick={() => void tryNow()} title="La guarda en pausa y la corre ya: ves el resultado antes de activarla">
              Probar ahora
            </Button>
            <Button size="sm" variant="primary" disabled={!canSave} kbd="Ctrl Enter" onClick={() => void save()}>
              Guardar
            </Button>
          </>
        )}
      </div>

      {routine && <RoutineRuns routine={routine} />}
    </div>
  );
}

/** Un ajuste: su nombre a la izquierda y con qué se cambia. */
function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="rt-line">
      <span>{label}</span>
      <div>{children}</div>
    </div>
  );
}

/** Permisos dados con «Permitir y repetir» (se pueden quitar). */
function AllowedList({ routine }: { routine: RoutineView }) {
  return (
    <div className="rt-allowed">
      <span className="rt-label">Ya le diste permiso para</span>
      {routine.allowed.map((k) => (
        <span key={k} className="rt-allowed-item">
          <Tag small title={k}>
            {permissionLabel(k)}
          </Tag>
          <IconButton
            className="rt-allowed-x"
            icon="x"
            label="Quitar este permiso"
            onClick={() =>
              void disallowRoutine(routine.id, [k])
                .then(() => bumpRoutines())
                .catch(toastError)
            }
          />
        </span>
      ))}
    </div>
  );
}

// ─────────────────────────── Corridas ───────────────────────────

function RoutineRuns({ routine }: { routine: RoutineView }) {
  const rev = useWork((s) => s.routines.rev);
  const [runs, setRuns] = useState<Run[] | null>(null);
  useEffect(() => {
    let alive = true;
    void routineRuns(routine.id, 30)
      .then((r) => alive && setRuns(r))
      .catch(toastError);
    return () => {
      alive = false;
    };
  }, [routine.id, rev]);
  if (!runs) return null;
  if (runs.length === 0) return <p className="rt-empty">Todavía no ha corrido.</p>;
  const [last, ...rest] = runs;
  return (
    <div className="rt-runs">
      <LastRun run={last} />
      {rest.length > 0 && (
        <Fold label="Corridas anteriores" value={rest.length}>
          {rest.map((r) => (
            <RunLine key={r.id} run={r} />
          ))}
        </Fold>
      )}
    </div>
  );
}

function LastRun({ run }: { run: Run }) {
  const o = outcomeOf(run);
  const priced = usePrices().pays(run.model);
  const [busy, setBusy] = useState(false);
  const retry = () => {
    if (busy) return;
    setBusy(true);
    void allowAndRetry(run.id)
      .then((r) => {
        bumpRoutines();
        toast("Le di los permisos y la estoy repitiendo.", "info", { label: "Ver", run: () => navigate({ kind: "task", id: r.taskId }) });
      })
      .catch(toastError)
      .finally(() => setBusy(false));
  };
  return (
    <div className={`rt-last o-${o.cls}`}>
      <div className="rt-last-head">
        <span className="rt-label">Última corrida</span>
        <span className="rt-outcome">
          <Icon name={o.icon} small /> {o.label}
        </span>
        <span className="rt-dim">{fmtAgo(run.createdAt)}</span>
        {priced && !ACTIVE_STATES.has(run.state) && <span className="rt-dim">{fmtUsd(ownCost(run))}</span>}
        <button type="button" className="linkbtn rt-last-open" onClick={() => navigate({ kind: "task", id: run.taskId })}>
          {ACTIVE_STATES.has(run.state) ? "Ver cómo va" : "Ver conversación"}
        </button>
      </div>
      {run.error ? <div className="rt-last-body is-err">{run.error}</div> : run.summary && <div className="rt-last-body">{run.summary}</div>}
      {run.denied?.length > 0 && <Denied run={run} busy={busy} onRetry={retry} />}
    </div>
  );
}

function RunLine({ run }: { run: Run }) {
  const o = outcomeOf(run);
  const priced = usePrices().pays(run.model);
  const line = (run.error ?? run.summary ?? "").split("\n")[0];
  return (
    <button type="button" className="rt-run" onClick={() => navigate({ kind: "task", id: run.taskId })}>
      <span className={`o-icon o-${o.cls}`} title={o.label}>
        <Icon name={o.icon} small />
      </span>
      <span className="rt-main">
        <span className="rt-title">{fmtWhen(run.createdAt)}</span>
        {line && <span className="rt-sub">{line}</span>}
      </span>
      <span className="rt-dim">{priced ? fmtUsd(ownCost(run)) : ""}</span>
    </button>
  );
}

/** Lo que la rutina no pudo hacer sin permiso y «Permitir y repetir». */
function Denied({ run, busy, onRetry }: { run: Run; busy: boolean; onRetry: () => void }) {
  return (
    <div className="rt-denied">
      <span className="rt-label">No se permitió</span>
      <ul>
        {run.denied.map((d) => (
          <li key={d.key}>
            {d.reason} <code>{d.detail}</code>
          </li>
        ))}
      </ul>
      <Button size="sm" variant="primary" disabled={busy} onClick={onRetry} title="Se lo permito a esta rutina desde ahora y la corro otra vez">
        Permitir y repetir
      </Button>
    </div>
  );
}

// ─────────────────────────── En la tarea de una corrida ───────────────────────────

/** Tarea › corrida de una rutina: de dónde viene, lo que no se permitió y cómo pasarla a tus listas. */
export function RoutineRunBanner({ task, run }: { task: Task; run: Run | null }) {
  const routineId = run?.routineId ?? null;
  const [title, setTitle] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setTitle(null);
    if (routineId)
      void getRoutine(routineId)
        .then((r) => setTitle(r.title))
        .catch(() => undefined);
  }, [routineId]);
  if (!run || !routineId) return null;
  const act = (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    void fn()
      .catch(toastError)
      .finally(() => setBusy(false));
  };
  const promote = () =>
    act(async () => {
      const t = await promoteRoutineRun(run.id);
      noteTask(t);
      toast("Ahora es una tarea de Siguiente en su proyecto.");
    });
  const retry = () =>
    act(async () => {
      const r = await allowAndRetry(run.id);
      bumpRoutines();
      toast("Le di los permisos y la estoy repitiendo.", "info", { label: "Ver", run: () => navigate({ kind: "task", id: r.taskId }) });
    });
  return (
    <div className="rt-banner">
      <div>
        <Icon name="loop" small /> Corrida de la rutina{" "}
        <button type="button" className="linkbtn" onClick={() => navigate({ kind: "routines", id: routineId })}>
          «{title ?? "…"}»
        </button>
        <span className="rt-dim">
          {" "}
          · {fmtWhen(run.createdAt)} · {run.unattended ? "sin supervisión" : "atendida"}
          {run.unattended ? ` (${run.permissionMode === "mirar" ? "solo mirar" : "modo seguro"})` : ""}
        </span>
      </div>
      {run.denied?.length > 0 && <Denied run={run} busy={busy} onRetry={retry} />}
      {task.source === "routine" && !ACTIVE_STATES.has(run.state) && (
        <div className="rt-dim">
          No está en tus listas.{" "}
          <button type="button" className="linkbtn" disabled={busy} onClick={promote}>
            Crear tarea
          </button>{" "}
          la pasa a Siguiente; si le escribes abajo para seguir, también.
        </div>
      )}
    </div>
  );
}
