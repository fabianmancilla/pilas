/**
 * «En marcha» (docs/UX-EN-MARCHA.md): lo que corre de fondo, siempre a la mano y con «Detener».
 *
 * - `RunningTray`: la bandeja sobre la caja de escribir. No depende del mensaje que lanzó el subagente: sigue
 *   ahí aunque la conversación avance o leas el primer turno.
 * - `RunningPanel`: lo mismo de todas las tareas, desde cualquier pantalla (se abre en el pie del menú).
 * - `RunningRow`: el renglón de un subagente o comando, igual para Claude Code y para GLM.
 *
 * «Detener» no se cree la respuesta del motor: Rust confirma que dejó de correr. Si no, el renglón ofrece
 * «Forzar», que reinicia solo el motor de esa tarea.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { navigate } from "../../nav";
import { runForce, runRpc, runStop, type Run } from "../../work/api";
import { ACTIVE_STATES } from "../../pi/runViews";
import { workingSince } from "../../work/since";
import { countRunning, countText, isCommand, minutes, runningName, runningNow, runningState, runningWhen, steadyOrder, type BackgroundItem } from "../../work/running";
import { stopBackground, useWork, waitBackground, type RunEntry } from "../../work/store";
import { workerLabel } from "../../work/workers";
import { Filo, type FiloState } from "../Badge";
import { Button, IconButton } from "../Button";
import { isField } from "../focus";
import { Icon } from "../icons";
import { reflow, useBump, useFlip, useLeave } from "../motion";
import { notify } from "../toast";
import { stepsOf, Steer } from "./Agents";
import { useSubagentSteps } from "./subagentSteps";
import { useTick } from "./tick";
import { clock } from "./time";
import { StepRow } from "./Work";
import "./running.css";
import { Inline } from "../Inline";

const NONE: BackgroundItem[] = [];
const errorText = (e: unknown) => String((e as { message?: string })?.message ?? e);

/** Reinicia el motor de una tarea y lo dice. */
async function force(runId: string, title: string) {
  try {
    await runForce(runId);
    notify(`Se reinició el motor de «${title}». La conversación sigue: escríbele para continuar.`);
  } catch (e) {
    notify(`No pude reiniciar el motor de «${title}»: ${errorText(e)}`, { tone: "error" });
  }
}

const FILO: Record<ReturnType<typeof runningState>, FiloState> = { run: "work", quiet: "turn", queued: "queue", ended: "done" };

/** Los últimos pasos de un subagente, o lo último que escribió un comando. */
function Detail({ it }: { it: BackgroundItem }) {
  const data = useSubagentSteps(isCommand(it) ? null : it.sessionFile, it.status === "running", it.lastAt ?? undefined);
  const steps = useMemo(() => stepsOf(data?.items ?? []).slice(-6), [data]);
  const onView = () => undefined;
  if (isCommand(it)) return <pre className="mr-out">{it.tail ?? "Todavía no escribe nada."}</pre>;
  return (
    <div className="mr-steps">
      {steps.map((s) => (
        <StepRow key={s.id} step={s} onView={onView} />
      ))}
      {!steps.length && <p>{data?.error ? `No pude leer sus pasos: ${data.error}` : it.status === "queued" ? "Empieza cuando se libere un lugar." : "Todavía no usa ninguna herramienta."}</p>}
    </div>
  );
}

export function RunningRow({ it, run, title, asking }: { it: BackgroundItem; run: Run; title: string; asking: boolean }) {
  const [open, setOpen] = useState(false);
  const [steering, setSteering] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const stop = useWork((s) => s.stopping[`${run.id}/${it.id}`]);
  const [forcing, setForcing] = useState(false);
  const now = Date.now();
  const st = runningState(it, now, asking);
  const name = runningName(it);
  return (
    <div ref={row} className={`mr-row is-${st}`} data-flip={it.id} data-running={it.id}>
      <div className="mr-line">
        <button type="button" className="mr-main" aria-expanded={open} onClick={() => setOpen((o) => !o)} title={open ? "Ocultar" : "Ver qué está haciendo"}>
          <Filo st={FILO[st]} />
          <span className="mr-txt">
            <span className="mr-name">{name}</span>
            {st !== "ended" && <small>{runningNow(it)}</small>}
          </span>
        </button>
        <span className="mr-model">{isCommand(it) ? "comando" : it.model ? workerLabel(it.model, undefined, true) : ""}</span>
        <span className="mr-when" title={it.lastAt ? `Su última señal fue hace ${minutes(now - it.lastAt)}` : undefined}>
          {runningWhen(it, now, asking)}
        </span>
        <span className="mr-act">
          {st === "ended" ? null : stop === "asking" ? (
            <span className="mr-wait">Deteniendo…</span>
          ) : (
            <>
              {it.canSteer !== false && !isCommand(it) && !steering && (
                <button type="button" className="linkbtn" aria-label={`Corregir: ${name}`} onClick={() => reflow(row.current, () => setSteering(true))}>
                  Corregir
                </button>
              )}
              <button type="button" className="linkbtn danger" aria-label={`Detener: ${name}`} onClick={() => void stopBackground(run.id, it)}>
                Detener
              </button>
            </>
          )}
        </span>
      </div>
      {steering && st !== "ended" && <Steer name={name} send={(text) => runRpc(run.id, { type: "prompt", message: `/pilas-steer ${it.id} ${text}` })} onDone={() => reflow(row.current, () => setSteering(false))} />}
      {stop === "stuck" && st !== "ended" && (
        <div className="mr-force" role="alert">
          <span>
            <b>No contesta.</b> Forzar reinicia solo el motor de esta tarea: también se detiene lo demás que corre en ella. La conversación se conserva.
          </span>
          <Button size="sm" variant="ghost" onClick={() => waitBackground(run.id, it.id)}>
            Esperar
          </Button>
          <Button size="sm" variant="danger" sending={forcing} disabled={forcing} onClick={() => (setForcing(true), void force(run.id, title).finally(() => setForcing(false)))}>
            Forzar
          </Button>
        </div>
      )}
      {open && (
        <div className="mr-detail">
          <Detail it={it} />
        </div>
      )}
    </div>
  );
}

/** Los renglones de una tarea, con las filas quietas mientras el cursor está encima. */
export function RunningList({ run, title, className }: { run: Run; title: string; className?: string }) {
  const items = useWork((s) => s.background[run.id]) ?? NONE;
  const asking = run.state === "needs_you";
  const [hold, setHold] = useState(false);
  const shown = useRef<BackgroundItem[]>([]);
  const box = useRef<HTMLDivElement>(null);
  const rows = steadyOrder(shown.current, items, Date.now(), hold, asking);
  useLayoutEffect(() => {
    shown.current = rows;
  });
  useFlip(box, [rows.map((r) => r.id).join()]);
  if (!rows.length) return null;
  return (
    <div
      ref={box}
      className={["mr-list", className].filter(Boolean).join(" ")}
      onPointerEnter={() => {
        // Una fila que todavía se desliza llega ya: si no, el clic caería en la vecina.
        box.current?.querySelectorAll("[data-flip]").forEach((e) => e.getAnimations().forEach((a) => a.finish()));
        setHold(true);
      }}
      onPointerLeave={() => setHold(false)}
    >
      {rows.map((it) => (
        <RunningRow key={it.id} it={it} run={run} title={title} asking={asking} />
      ))}
    </div>
  );
}

/** Abre la bandeja de una tarea desde otra parte (Contexto, la tarjeta del mensaje). */
const OPEN = "pilas:en-marcha";
export const openTray = (runId: string) => window.dispatchEvent(new CustomEvent(OPEN, { detail: runId }));

export function RunningTray({ run, title }: { run: Run; title: string }) {
  const items = useWork((s) => s.background[run.id]) ?? NONE;
  const [open, setOpen] = useState(false);
  const asking = run.state === "needs_you";
  const n = countRunning(items, Date.now(), asking);
  const count = useBump<HTMLSpanElement>(n.alive);
  useTick(n.alive > 0);
  useEffect(() => {
    const on = (e: Event) => (e as CustomEvent<string>).detail === run.id && setOpen(true);
    window.addEventListener(OPEN, on);
    return () => window.removeEventListener(OPEN, on);
  }, [run.id]);
  // Se acabó lo que corría: la próxima vez empieza plegada.
  useEffect(() => {
    if (!n.alive) setOpen(false);
  }, [n.alive]);
  // La conversación deja libre lo que mide la bandeja; si estabas al final, ahí te quedas.
  const box = useRef<HTMLElement>(null);
  const shows = n.alive > 0;
  useLayoutEffect(() => {
    const el = box.current;
    const task = el?.closest<HTMLElement>(".task");
    if (!shows || !el || !task) return;
    const fit = (px: number) => {
      const sc = task.querySelector<HTMLElement>(".conv-scroll");
      const atEnd = !!sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 24;
      if (px) task.style.setProperty("--tray-h", `${px}px`);
      else task.style.removeProperty("--tray-h");
      if (sc && atEnd) sc.scrollTop = sc.scrollHeight;
    };
    const ro = new ResizeObserver(() => fit(Math.ceil(el.getBoundingClientRect().height) + 8));
    ro.observe(el);
    return () => {
      ro.disconnect();
      fit(0);
    };
  }, [shows]);
  if (!n.alive) return null;
  const now = Date.now();
  const quiet = n.quiet ? steadyOrder([], items, now, false, asking)[0] : null;
  const toggle = () => setOpen((o) => !o);
  return (
    <section ref={box} className={`mr-tray${quiet ? " is-quiet" : ""}`} aria-label="En marcha">
      <header>
        <button type="button" className="mr-head" aria-expanded={open} onClick={toggle}>
          <Filo st={quiet ? "turn" : n.run ? "work" : "queue"} />
          <b>
            En marcha <span ref={count}>{n.alive}</span>
          </b>
          <span className="mr-sum">{quiet && !open ? `${runningName(quiet)}: ${runningWhen(quiet, now, asking)}` : countText(n)}</span>
        </button>
        <button type="button" className="linkbtn" aria-expanded={open} onClick={toggle}>
          {open ? "Plegar" : "Ver"}
        </button>
      </header>
      {open && (
        <div className="mr-body">
          <RunningList run={run} title={title} />
        </div>
      )}
    </section>
  );
}

/** Tareas que trabajan o que dejaron algo corriendo; las que tienen a alguien callado, primero. */
export function useRunningTasks(): { entry: RunEntry; items: BackgroundItem[] }[] {
  const runs = useWork((s) => s.runs);
  const background = useWork((s) => s.background);
  return useMemo(() => {
    const now = Date.now();
    return Object.values(runs)
      .map((entry) => ({ entry, items: background[entry.run.id] ?? NONE }))
      .filter(({ entry, items }) => items.length || (ACTIVE_STATES.has(entry.run.state) && entry.run.state !== "queued"))
      .sort(
        (a, b) =>
          Number(countRunning(b.items, now, b.entry.run.state === "needs_you").quiet > 0) - Number(countRunning(a.items, now, a.entry.run.state === "needs_you").quiet > 0) ||
          workingSince(a.entry.run) - workingSince(b.entry.run),
      );
  }, [runs, background]);
}

function TaskBlock({ entry, items, onClose }: { entry: RunEntry; items: BackgroundItem[]; onClose: () => void }) {
  const { run, task } = entry;
  const active = ACTIVE_STATES.has(run.state);
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    setStopping(true);
    try {
      await runStop(run.id);
    } catch (e) {
      notify(`No pude detener «${task.title}»: ${errorText(e)}`, { tone: "error" });
    } finally {
      setStopping(false);
    }
  };
  return (
    <section className="mr-task">
      <div className="mr-thead">
        <button type="button" className="mr-title" onClick={() => (onClose(), navigate({ kind: "task", id: task.id }))}>
          {task.title}
        </button>
        <span className="mr-when">{active ? clock(Date.now() - workingSince(run)) : "Ya contestó"}</span>
        {active && (
          <button type="button" className="linkbtn danger" disabled={stopping} onClick={() => void stop()}>
            {stopping ? "Deteniendo…" : "Detener tarea"}
          </button>
        )}
      </div>
      {active && run.activity && <p className="mr-doing"><Inline text={run.activity} /></p>}
      {items.length > 0 && <RunningList run={run} title={task.title} />}
    </section>
  );
}

export function RunningPanel({ onClose }: { onClose: () => void }) {
  const tasks = useRunningTasks();
  const pool = useWork((s) => s.pool);
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLeave(ref);
  useTick(true);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    ref.current?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      // Lo que se abrió encima (la paleta) y el campo de «Corregir» tienen su propio Esc.
      if (e.key !== "Escape" || document.querySelector("[aria-modal='true']:not(.se-va)") || (isField(e.target) && ref.current?.contains(e.target as Node))) return;
      e.stopPropagation();
      close.current();
    };
    const away = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t && !ref.current?.contains(t) && !t.closest?.(".pool-meter, .toasts")) close.current();
    };
    window.addEventListener("keydown", key, true);
    document.addEventListener("pointerdown", away);
    return () => {
      window.removeEventListener("keydown", key, true);
      document.removeEventListener("pointerdown", away);
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
  // Nace justo encima del banco, mida lo que mida.
  const [up] = useState(() => {
    const top = document.querySelector(".bank")?.getBoundingClientRect().top;
    return top ? window.innerHeight - top + 4 : 112;
  });
  return (
    <div ref={ref} className="mr-panel" style={{ "--up": `${up}px` } as CSSProperties} role="dialog" aria-label="En marcha" tabIndex={-1}>
      <header>
        <h2>En marcha</h2>
        <span className="mr-when">
          {pool.active} de {pool.maxActive} tareas{pool.queued ? ` · ${pool.queued} en cola` : ""}
        </span>
        <IconButton icon="x" label="Cerrar" onClick={onClose} />
      </header>
      <div className="mr-tasks">
        {tasks.map(({ entry, items }) => (
          <TaskBlock key={entry.run.id} entry={entry} items={items} onClose={onClose} />
        ))}
        {!tasks.length && (
          <p className="mr-none">
            <Icon name="check" small /> Nada corre ahora.
          </p>
        )}
      </div>
    </div>
  );
}
