/**
 * Rutinas (F3): lo que Pilas hace sola a su hora, sin supervisión, aunque la ventana esté cerrada.
 * Lista + editor: qué hace, cuándo (una frase en español → horario, con las próximas fechas), qué
 * puede hacer sin supervisión, dónde deja el resultado y qué pasa si la PC estaba apagada.
 * *Probar ahora*, historial de corridas y permisos dados con «Permitir y repetir».
 * Global (barra lateral › Rutinas) y por proyecto (Proyecto › Rutinas).
 */
import { Icon, type IconName } from "../ui/icons";
import { Button, IconButton, Segmented, Select, StateBadge, Tag, ViewBody, ViewPanel } from "../ui";
import "./Routines.css";
import { useEffect, useMemo, useState } from "react";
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

const DAYS = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

/** «hoy 08:00» · «mañana 09:30» · «jue 11 dic 08:00». */
export function fmtWhen(ms: number): string {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const day0 = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day0(d) - day0(new Date())) / 86_400_000);
  if (diff === 0) return `hoy ${hm}`;
  if (diff === 1) return `mañana ${hm}`;
  if (diff === -1) return `ayer ${hm}`;
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${hm}`;
}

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
    <div className="rt-suggest">
      <span className="routine-icon">
        <Icon name="loop" />
      </span>
      <span className="rt-main">
        <span className="rt-title">
          Revisión semanal{" "}
          <Tag small tone="accent">
            sugerida
          </Tag>
        </span>
        <span className="rt-sub">vie 17:00 · todos los proyectos: qué subir a Ahora y qué archivar</span>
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

/** Horarios de ejemplo (un clic los pone en «¿Cuándo?»). */
const EXAMPLES = ["todos los días a las 9", "de lunes a viernes a las 8:30", "cada lunes a las 9", "cada hora de 9 a 18", "el día 1 de cada mes a las 9"];

// ─── Selector de respaldo (F3.2): arma la frase en vez de escribirla ───

export type WhenPick = {
  kind: "daily" | "days" | "every" | "monthly";
  /** 0 = domingo … 6 = sábado. */
  days: number[];
  /** «HH:MM» (input type=time). */
  time: string;
  every: number;
  unit: "h" | "m";
  from: number;
  to: number;
  weekdays: boolean;
  day: number | "last";
};
export const DEFAULT_PICK: WhenPick = { kind: "days", days: [1, 2, 3, 4, 5], time: "09:00", every: 2, unit: "h", from: 9, to: 18, weekdays: false, day: 1 };
const DAY_NAME = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
/** Lunes primero, como se dice. */
const WEEK = [1, 2, 3, 4, 5, 6, 0];
const DAY_LETTER: Record<number, string> = { 1: "L", 2: "M", 3: "M", 4: "J", 5: "V", 6: "S", 0: "D" };

/** La frase que arma el selector: siempre una que schedule.rs entiende sin dudas (hora de 24 h). */
export function pickPhrase(p: WhenPick): string {
  const [h, m] = p.time.split(":").map((x) => Number(x) || 0);
  const at = `a las ${h}:${String(m).padStart(2, "0")}`;
  switch (p.kind) {
    case "daily":
      return `todos los días ${at}`;
    case "days": {
      const d = WEEK.filter((x) => p.days.includes(x));
      if (d.length === 0 || d.length === 7) return `todos los días ${at}`;
      if (d.join() === "1,2,3,4,5") return `de lunes a viernes ${at}`;
      if (d.join() === "6,0") return `fines de semana ${at}`;
      if (d.length === 1) return `cada ${DAY_NAME[d[0]]} ${at}`;
      const names = d.map((x) => DAY_NAME[x]);
      return `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]} ${at}`;
    }
    case "every": {
      const unit = p.unit === "h" ? (p.every === 1 ? "cada hora" : `cada ${p.every} horas`) : `cada ${p.every} minutos`;
      const win = p.from === 0 && p.to === 23 ? "" : ` de ${p.from} a ${p.to}`;
      return `${unit}${win}${p.weekdays ? " de lunes a viernes" : ""}`;
    }
    case "monthly":
      return p.day === "last" ? `el último día del mes ${at}` : `el día ${p.day} de cada mes ${at}`;
  }
}

function WhenPicker({ onPick }: { onPick: (phrase: string) => void }) {
  const [p, setP] = useState<WhenPick>(DEFAULT_PICK);
  const set = (patch: Partial<WhenPick>) => {
    const next = { ...p, ...patch };
    if (next.to <= next.from) next.to = Math.min(23, next.from + 1);
    setP(next);
    onPick(pickPhrase(next));
  };
  const hours = Array.from({ length: 24 }, (_, i) => i);
  return (
    <div className="rt-picker">
      <Segmented
        label="Frecuencia"
        value={p.kind}
        onChange={(k) => set({ kind: k })}
        options={[
          { value: "daily", label: "Cada día" },
          { value: "days", label: "Ciertos días" },
          { value: "every", label: "Cada tanto" },
          { value: "monthly", label: "Cada mes" },
        ]}
      />
      <div className="rt-picker-row">
        {p.kind === "days" && (
          <span className="rt-days" role="group" aria-label="Días">
            {WEEK.map((d) => (
              <button
                key={d}
                type="button"
                className={p.days.includes(d) ? "is-on" : undefined}
                aria-pressed={p.days.includes(d)}
                title={DAY_NAME[d]}
                onClick={() => set({ days: p.days.includes(d) ? p.days.filter((x) => x !== d) : [...p.days, d] })}
              >
                {DAY_LETTER[d]}
              </button>
            ))}
          </span>
        )}
        {p.kind === "monthly" && (
          <label>
            el día{" "}
            <Select variant="quiet" ariaLabel="Día del mes" value={String(p.day)} onChange={(v) => set({ day: v === "last" ? "last" : Number(v) })} options={[...Array.from({ length: 28 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) })), { value: "last", label: "último" }]} />
          </label>
        )}
        {p.kind !== "every" && (
          <label>
            a las <input type="time" className="well rt-time" value={p.time} onChange={(e) => e.target.value && set({ time: e.target.value })} />
          </label>
        )}
        {p.kind === "every" && (
          <>
            <label>
              cada{" "}
              <Select
                variant="quiet"
                ariaLabel="Cada cuánto"
                value={`${p.every}${p.unit}`}
                onChange={(v) => set({ every: parseInt(v, 10), unit: v.endsWith("m") ? "m" : "h" })}
                options={["15m", "30m", "1h", "2h", "3h", "4h", "6h", "8h", "12h"].map((v) => ({ value: v, label: v.endsWith("m") ? `${parseInt(v, 10)} minutos` : v === "1h" ? "hora" : `${parseInt(v, 10)} horas` }))}
              />
            </label>
            <label>
              de{" "}
              <Select variant="quiet" ariaLabel="Desde las" value={String(p.from)} onChange={(v) => set({ from: Number(v) })} options={hours.slice(0, 23).map((h) => ({ value: String(h), label: `${h}:00` }))} />{" "}
              a{" "}
              <Select variant="quiet" ariaLabel="Hasta las" value={String(p.to)} onChange={(v) => set({ to: Number(v) })} options={hours.filter((h) => h > p.from).map((h) => ({ value: String(h), label: `${h}:00` }))} />
            </label>
            <label className="rt-check">
              <input type="checkbox" checked={p.weekdays} onChange={(e) => set({ weekdays: e.target.checked })} /> solo de lunes a viernes
            </label>
          </>
        )}
      </div>
    </div>
  );
}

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
        .catch(() => undefined);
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
      sub="Lo que Pilas hace sola a su hora, aunque la ventana esté cerrada (Pilas sigue en la bandeja)."
      actions={
        <Button
          size="sm"
          icon={paused ? "play" : undefined}
          onClick={() =>
            void setRoutinesPaused(!paused)
              .then(() => bumpRoutines(!paused))
              .catch(toastError)
          }
          title={paused ? "Vuelven a correr a su hora (las que se perdieron en la pausa no se ponen al día)" : "Ninguna corre a su hora hasta que las reanudes (también desde la bandeja)"}
        >
          {paused ? "Reanudar todas" : "Pausar todas"}
        </Button>
      }
    >
      <ViewBody wide>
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
  const [paused, setPaused] = useState(false);
  useTick(30_000);
  useEffect(() => {
    let alive = true;
    void listRoutines(projectId)
      .then((r) => {
        if (!alive) return;
        setList(r.routines);
        setPaused(r.paused);
      })
      .catch(toastError);
    return () => {
      alive = false;
    };
  }, [projectId, rev]);
  const projectOf = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p])), [projects]);

  if (!list) return <p className="rt-empty">Cargando…</p>;
  const current = selected && selected !== "new" ? list.find((r) => r.id === selected) : !selected ? list[0] : undefined;
  const creating = selected === "new" || list.length === 0 || !current;

  return (
    <div className="rt">
      <div className="rt-list">
        <Button size="sm" icon="plus" className={creating ? "is-pressed rt-new" : "rt-new"} aria-pressed={creating} onClick={() => onSelect("new")}>
          Nueva rutina
        </Button>
        {paused && (
          <div className="rt-paused" role="status">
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
          <RoutineRow key={r.id} r={r} on={!creating && current?.id === r.id} project={projectId ? undefined : projectOf[r.projectId]?.name} onClick={() => onSelect(r.id)} />
        ))}
        {!projectId && !list.some((r) => r.kind === "review") && <ReviewSuggestion onEnabled={(r) => onSelect(r.id)} />}
        {list.length === 0 && (
          <p className="rt-empty">
            Una rutina hace algo sola a su hora: «cada lunes a las 9 revisa las dependencias con vulnerabilidades», «de lunes a viernes a las 8:30 resume lo
            pendiente». Corre sin supervisión y solo mira, salvo que le des permiso.
          </p>
        )}
      </div>
      <div className="rt-detail">
        {creating ? (
          <RoutineEditor
            key={`new:${projectId ?? newProjectId ?? ""}:${prompt ?? ""}`}
            projectId={projectId ?? newProjectId}
            prompt={prompt}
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
  const status: string[] = [];
  if (!r.enabled) status.push("en pausa");
  if (r.last) {
    const o = outcomeOf(r.last);
    status.push(r.running ? "corriendo…" : `última: ${fmtWhen(r.last.createdAt)} · ${o.label}`);
  } else if (r.running) status.push("corriendo…");
  if (r.enabled && r.next[0]) status.push(`próxima: ${fmtWhen(r.next[0])}`);
  return (
    <button type="button" className={`rt-row${on ? " is-on" : ""}${r.enabled ? "" : " is-off"}`} onClick={onClick} aria-current={on ? "true" : undefined}>
      <span className="routine-icon">
        <Icon name="loop" />
      </span>
      <span className="rt-main">
        <span className="rt-title">{r.title}</span>
        <span className="rt-sub">
          {r.scheduleText || r.schedule}
          {r.kind === "review" ? " · todos los proyectos" : project && project !== "General" ? ` · ${project}` : ""}
        </span>
        <span className={`rt-sub ${r.last ? `o-${outcomeOf(r.last).cls}` : ""}`}>{status.join(" · ")}</span>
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

function RoutineEditor({
  routine,
  projectId,
  prompt,
  onSaved,
  onDeleted,
}: {
  routine?: RoutineView;
  projectId?: string;
  prompt?: string;
  onSaved: (r: RoutineView) => void;
  onDeleted?: () => void;
}) {
  const projects = useWork((s) => s.projects);
  const initial = (): Form => ({
    title: routine?.title ?? "",
    prompt: routine?.prompt ?? prompt ?? "",
    when: routine ? routine.scheduleText || routine.schedule : "",
    projectId: routine?.projectId ?? projectId ?? GENERAL,
    permission: routine?.permission ?? "mirar",
    output: routine?.output ?? "inbox",
    missed: routine?.missed ?? "once",
    model: routine?.model ?? "",
    thinking: routine?.thinking ?? "",
  });
  const [form, setForm] = useState<Form>(initial);
  const catalog = useModels();
  const saved = useMemo(initial, [routine?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = !routine || JSON.stringify(form) !== JSON.stringify(saved);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [picking, setPicking] = useState(false);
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
      bumpRoutines();
      toast(`Eliminé «${routine!.title}» (sus corridas siguen en Inicio y en sus tareas).`);
      onDeleted?.();
    });

  return (
    <div className="rt-editor">
      <div className="rt-editor-head">
        <h2>{routine ? routine.title : "Nueva rutina"}</h2>
        {routine && (routine.running ? <StateBadge tone="run">corriendo</StateBadge> : <StateBadge tone={routine.enabled ? "ok" : "queued"}>{routine.enabled ? "Activa" : "En pausa"}</StateBadge>)}
        {routine && routine.enabled && routine.next[0] && <span className="rt-next">próxima: {fmtWhen(routine.next[0])}</span>}
      </div>

      <label className="rt-field">
        <span>¿Qué hago?</span>
        <textarea
          className="well rt-area"
          rows={4}
          value={form.prompt}
          placeholder="Revisa las dependencias con vulnerabilidades y dime cuáles conviene actualizar."
          onChange={(e) => set("prompt", e.target.value)}
          autoFocus={!routine}
        />
      </label>
      {routine?.kind === "review" && (
        <p className="rt-hint">
          Pilas le agrega lo que pasó en la semana en cada proyecto con ruta o con movimiento (tareas cerradas, resúmenes de las conversaciones, lo que no se
          mueve) y su ruta. Lo que proponga llega a la Ruta de cada uno y a Inicio, y tú decides qué aplicar.
        </p>
      )}

      <label className="rt-field">
        <span>¿Cuándo?</span>
        <input className="well" value={form.when} placeholder="cada lunes a las 9 · de lunes a viernes 8:30 · cada 2 horas · el día 1 de cada mes" onChange={(e) => set("when", e.target.value)} />
      </label>
      <SchedulePreviewLine p={preview} empty={!form.when.trim()} />
      <div className="rt-examples" aria-label="Horarios de ejemplo">
        {EXAMPLES.map((e) => (
          <button key={e} type="button" className={`rt-example${form.when === e ? " is-on" : ""}`} aria-pressed={form.when === e} onClick={() => set("when", e)}>
            {e}
          </button>
        ))}
        <button
          type="button"
          className={`linkbtn${!picking && !!preview?.error ? " is-attn" : ""}`}
          onClick={() => {
            // Lo que muestra el selector al abrirse ya cuenta, salvo que haya una frase que sí entiendo.
            if (!picking && (!form.when.trim() || preview?.error)) set("when", pickPhrase(DEFAULT_PICK));
            setPicking((v) => !v);
          }}
          title="Elige días y hora y Pilas escribe la frase"
          aria-expanded={picking}
        >
          {picking ? "Ocultar selector" : preview?.error ? "¿No la entiendo? Elígelo" : "Elegir en lugar de escribir"}
        </button>
      </div>
      {picking && <WhenPicker onPick={(w) => set("when", w)} />}

      <div className="rt-grid">
        <label className="rt-field">
          <span>Nombre</span>
          <input className="well" value={form.title} placeholder={defaultTitle(form.prompt) || "Sale de lo que hace"} onChange={(e) => set("title", e.target.value)} />
        </label>
        {routine?.kind === "review" ? (
          <div className="rt-field">
            <span>Proyectos</span>
            <span className="rt-static">Todos los que tienen ruta o movimiento</span>
          </div>
        ) : (
          <label className="rt-field">
            <span>Proyecto</span>
            <Select variant="button" ariaLabel="Proyecto" value={form.projectId} onChange={(v) => set("projectId", v)} options={projects.map((p) => ({ value: p.id, label: p.id === GENERAL ? "General (sin proyecto)" : p.name }))} />
          </label>
        )}
        <label className="rt-field">
          <span>Sin supervisión puede</span>
          <Select variant="button" ariaLabel="Sin supervisión puede" value={form.permission} onChange={(v) => set("permission", v as Form["permission"])} options={[{ value: "mirar", label: "Solo mirar (leer, buscar)", icon: "eye" }, { value: "seguro", label: "Cambiar archivos del proyecto", icon: "lock" }]} />
        </label>
        <label className="rt-field">
          <span>Resultado</span>
          <Select variant="button" ariaLabel="Resultado" value={form.output} onChange={(v) => set("output", v as Form["output"])} options={[{ value: "inbox", label: "Aviso en Inicio", icon: "tray" }, { value: "file", label: "Aviso y archivo en Rutinas/", icon: "file" }]} />
        </label>
        <label className="rt-field">
          <span>Si la PC estaba apagada</span>
          <Select variant="button" ariaLabel="Si la PC estaba apagada" value={form.missed} onChange={(v) => set("missed", v as Form["missed"])} options={[{ value: "once", label: "Correr una vez al abrir Pilas" }, { value: "skip", label: "Saltar esa vez" }]} />
        </label>
        <label className="rt-field">
          <span>Quién lo hace</span>
          <ModelSelect value={form.model} onChange={(v) => setForm((f) => ({ ...f, model: v, thinking: "" }))} fallback={project?.defaultModel} clearable projectId={project?.id} />
        </label>
        {thinkingFor(catalog, effModel) && (
          <label className="rt-field">
            <span>Razonamiento</span>
            {/* Sin elegir: el del proyecto si usa su modelo (db.rs › run_create), si no el del modelo. */}
            <ThinkingSelect
              model={effModel}
              value={form.thinking || projectThinking}
              onChange={(v) => set("thinking", v === "" && projectThinking ? (thinkingFor(catalog, effModel)?.start ?? "") : v)}
              compact
              below
            />
          </label>
        )}
      </div>
      <p className="rt-hint">
        {form.permission === "mirar"
          ? "Nadie la supervisa: lee, busca y corre comandos que no cambian nada. Si necesita más, no lo hace y te deja el permiso pendiente en Inicio («Permitir y repetir»)."
          : "Nadie la supervisa: puede cambiar archivos dentro del proyecto. Lo delicado (borrar en masa, git push, instalar, fuera del proyecto) queda pendiente en Inicio."}
        {form.output === "file" && ` El resultado también queda en ${project?.folder ?? "la carpeta del proyecto"}${project?.folder?.includes("\\") ? "\\" : "/"}Rutinas.`}
      </p>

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
            <Button size="sm" variant="primary" disabled={!dirty || !canSave} onClick={() => void save()}>
              Guardar cambios
            </Button>
          </>
        ) : (
          <>
            <span className="rt-actions-gap" />
            <Button size="sm" icon="play" disabled={!canSave} onClick={() => void tryNow()} title="La guarda en pausa y la corre ya: ves el resultado antes de activarla">
              Probar ahora
            </Button>
            <Button size="sm" variant="primary" disabled={!canSave} onClick={() => void save()}>
              Guardar
            </Button>
          </>
        )}
      </div>

      {routine && <RoutineRuns routine={routine} />}
    </div>
  );
}

function SchedulePreviewLine({ p, empty }: { p: SchedulePreview | null; empty: boolean }) {
  if (empty) return <div className="rt-when is-muted">Escríbelo como lo dirías; abajo hay ejemplos.</div>;
  if (!p) return <div className="rt-when is-muted">…</div>;
  if (p.error) return <div className="rt-when is-err">{p.error}</div>;
  return (
    <div className="rt-when">
      <span>
        <strong>{p.text}</strong>
        {p.next.length > 0 && <span className="rt-when-next"> → {p.next.map(fmtWhen).join(" · ")}</span>}
      </span>
      {p.hint && <span className="rt-when-hint">{p.hint}</span>}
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
  if (runs.length === 0) return <p className="rt-empty">Todavía no ha corrido. «Probar ahora» la corre una vez y el resultado llega a Inicio.</p>;
  const [last, ...rest] = runs;
  return (
    <div className="rt-runs">
      <LastRun run={last} />
      {rest.length > 0 && (
        <details className="rt-older">
          <summary>Corridas anteriores ({rest.length})</summary>
          {rest.map((r) => (
            <RunLine key={r.id} run={r} />
          ))}
        </details>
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
