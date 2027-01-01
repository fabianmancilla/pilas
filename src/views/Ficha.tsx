/**
 * La Ficha de una tarea (la orilla derecha; docs/DESIGN.md › La Ficha). Se lee de arriba abajo: lo que corre, solo
 * si algo corre; los datos de la tarea, alineados y editables en su lugar; lo que hizo, un renglón por cosa que se
 * abre ahí mismo; y al pie, el intento. Lo que no hay no se anuncia. Se guarda con Ctrl+Alt+B.
 */
import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { DateField, Filo, Fold, Icon, IconButton, replay, Select, Tag, glide } from "../ui";
import { leaf } from "../ui/work/describe";
import { agentInfos, useFace, type AgentInfo } from "../ui/work/Agents";
import { isAgentCall, type ToolItem } from "../ui/work/group";
import { revealItem } from "../ui/work/reveal";
import { clock, span, whenAt, whenRange, num, atTime } from "../ui/work/time";
import { mainNow, type MainNow } from "../ui/work/now";
import { RunningList } from "../ui/work/Running";
import { useTick } from "../ui/work/tick";
import { combo } from "../ui/keys";
import { fmtTokens } from "../components/chat";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { EditableText, toastError } from "../components/ui";
import { doneOf } from "../ui/work/Work";
import type { State as RunView } from "../pi/store";
import { fmtUsd, GENERAL, ownCost, ownTokens, planOf, type FileChange, type Project, type Run, type Task } from "../work/api";
import { usePrices } from "../work/billing";
import { updateTaskNoted, useWork } from "../work/store";
import { workerLabel } from "../work/workers";
import { MemoryFold } from "./FichaMemory";
import { MilestoneSelect } from "./Roadmap";
import "./Ficha.css";

const ACTIVE = new Set(["queued", "starting", "working", "waiting", "needs_you"]);
/** De «Ver lista»: cuántos se pintan antes de «N más». */
const LIST = 40;

type Props = {
  task: Task;
  projects: Project[];
  /** El intento que se muestra y todos los de la tarea. */
  run: Run | null;
  runs: Run[];
  view: RunView | null;
  files: FileChange[] | null;
  /** Se pasó de su fecha. */
  late: boolean;
  onPickRun: (id: string) => void;
  onOpenResults: () => void;
};

export function Ficha(p: Props) {
  const { task, run, view } = p;
  return (
    <div className="ficha">
      <Now run={run} view={view} title={task.title} />
      <Data {...p} />
      {run && <Did {...p} run={run} />}
      {run && <Attempt {...p} run={run} />}
    </div>
  );
}

function Part({ title, end, children }: { title: string; end?: ReactNode; children: ReactNode }) {
  return (
    <section className="ficha-part">
      <h3>
        {title}
        {end && <span>{end}</span>}
      </h3>
      {children}
    </section>
  );
}

/** Un dato: su nombre y su valor, siempre en la misma columna. */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="ficha-row">
      <span className="ficha-l">{label}</span>
      <div className="ficha-v">{children}</div>
    </div>
  );
}

// ── Lo que corre y en qué paso va ─────────────────────────────────────────────

/** Los pasos del plan; con `onPick`, tocar uno es para decirle algo de ese paso. */
export function Steps({ run, onPick }: { run: Run | null; onPick?: (n: number, step: string) => void }) {
  const plan = planOf(run);
  if (!plan) return null;
  const active = !!run && ACTIVE.has(run.state);
  return (
    <ol className="ctx-plan">
      {plan.steps.map((s, i) => {
        const st = i < plan.done ? "done" : i === plan.done && active ? "now" : "todo";
        return (
          <li key={i} className={`is-${st}`}>
            {st === "now" ? onPick ? <i className="spin" aria-hidden="true" /> : <Filo st="work" /> : <Icon name={st === "done" ? "check" : "circle"} small />}
            {onPick ? (
              <button type="button" onClick={() => onPick(i + 1, s)}>
                {s}
              </button>
            ) : (
              <span>{s}</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Now({ run, view, title }: { run: Run | null; view: RunView | null; title: string }) {
  // Lo vivo sale de «En marcha» (Rust), no de los mensajes: así está aunque el que lo lanzó ya no esté
  // cargado, y trae su «Detener».
  const alive = useWork((s) => s.background[run?.id ?? ""])?.length ?? 0;
  const main = mainNow(view?.items ?? [], run?.state);
  const plan = planOf(run);
  return (
    <>
      {(main.length > 0 || alive > 0) && (
        <Part title="Corriendo ahora" end={(main.length ? 1 : 0) + alive}>
          <div className="ag-list">
            {main.map((m, i) => (
              <MainRow key={i} m={m} />
            ))}
            {run && alive > 0 && (
              <ErrorBoundary name="En marcha">
                <RunningList run={run} title={title} className="ctx-running" />
              </ErrorBoundary>
            )}
          </div>
        </Part>
      )}
      {plan && plan.done < plan.steps.length && (
        <Part title="Plan" end={doneOf(plan)}>
          <Steps run={run} />
        </Part>
      )}
    </>
  );
}

// ── Los datos de la tarea ─────────────────────────────────────────────────────

function Data({ task, projects, late }: Props) {
  const save = (patch: Parameters<typeof updateTaskNoted>[1]) => updateTaskNoted(task.id, patch).catch(toastError);
  return (
    <Part title="La tarea">
      <Row label="Proyecto">
        <Select variant="quiet" align="start" ariaLabel="Proyecto de la tarea" value={task.projectId} title="Mover la tarea a otro proyecto" onChange={(v) => void save({ projectId: v })} options={projects.map((p) => ({ value: p.id, label: p.id === GENERAL ? "General" : p.name }))} />
      </Row>
      <MilestoneSelect task={task} wrap={(select) => <Row label="Hito">{select}</Row>} />
      <Row label="Para cuándo">
        <DateField label="Para cuándo" value={task.dueDate ?? ""} onChange={(v) => void save({ dueDate: v })} />
        {late && (
          <Tag small tone="warn">
            vencida
          </Tag>
        )}
        <IconButton icon="sun" className={`ficha-today${task.today ? " is-on" : ""}`} label={task.today ? "Quitar de «Para hoy»" : "Ponerla en «Para hoy»"} aria-pressed={task.today} onClick={() => void save({ today: !task.today })} />
      </Row>
      <Row label="Hecho cuando">
        <EditableText value={task.doneWhen} title={task.doneWhen ? "Clic para editar" : "Cómo sabremos que está hecha"} placeholder="Agregar" onSave={(v) => updateTaskNoted(task.id, { doneWhen: v })} />
      </Row>
      <div className={`ficha-row${task.notes ? " is-wide" : ""}`}>
        <span className="ficha-l">Notas</span>
        <div className="ficha-v">
          <EditableText multiline value={task.notes} title={combo("Clic para editar (Ctrl+Enter guarda)")} placeholder="Agregar" onSave={(v) => updateTaskNoted(task.id, { notes: v })} />
        </div>
      </div>
    </Part>
  );
}

// ── Lo que hizo ───────────────────────────────────────────────────────────────

/** Cuánto se agregó y cuánto se quitó, a escala. */
function DeltaBar({ added, removed }: { added: number; removed: number }) {
  if (!added && !removed) return null;
  return (
    <span className="ficha-delta" aria-hidden="true">
      <i style={{ flexGrow: added }} />
      <i style={{ flexGrow: removed }} />
    </span>
  );
}

const TALL = (ms: number) => Math.round(4 + 10 * Math.sqrt(Math.min(1, Math.max(0, ms) / 900_000)));
/** Una raya por subagente, tan alta como lo que tardó; las que fallaron se ven sin abrir la lista. */
function AgentBars({ agents }: { agents: AgentInfo[] }) {
  return (
    <span className={`ficha-bars${agents.length > 200 ? " is-many" : ""}`} aria-hidden="true">
      {agents.map((a) => (
        <i key={a.key} className={`is-${a.state}`} style={{ "--h": `${TALL(a.end ? a.end - a.start : 0)}px` } as CSSProperties} />
      ))}
    </span>
  );
}

function More<T>({ of, children }: { of: T[]; children: (x: T) => ReactNode }) {
  const [all, setAll] = useState(false);
  return (
    <>
      {(all ? of : of.slice(0, LIST)).map(children)}
      {!all && of.length > LIST && (
        <button type="button" className="linkbtn ficha-more" onClick={() => setAll(true)}>
          {of.length - LIST} más
        </button>
      )}
    </>
  );
}

function Did({ task, run, view, files, onOpenResults }: Props & { run: Run }) {
  const agents = useMemo(() => {
    const live = view?.subagents?.agents ?? [];
    const tools = (view?.items ?? []).filter((it): it is ToolItem => it.kind === "tool" && isAgentCall(it));
    const infos = agentInfos(tools, live, view?.records ?? {});
    // Los que no salieron de una llamada a Agent (flujos de trabajo) también cuentan.
    const known = new Set(infos.map((a) => a.id));
    for (const v of live) if (!known.has(v.id)) infos.push(...agentInfos([{ kind: "tool", id: `v:${v.id}`, callId: "", name: "Agent", args: { description: v.description, subagent_type: v.type }, status: "running", output: "", startedAt: v.startedAt ?? 0, details: { agentId: v.id } }], live, {}));
    return infos;
  }, [view?.items, view?.subagents, view?.records]);
  const finished = agents.filter((a) => a.state !== "run" && a.state !== "wait");
  const failed = finished.filter((a) => a.state === "fail").length;
  // En la lista, lo que falló primero: es lo que se busca al abrirla.
  const listed = failed ? [...finished].sort((a, b) => Number(b.state === "fail") - Number(a.state === "fail")) : finished;
  const plan = planOf(run);
  const added = files?.reduce((n, f) => n + f.added, 0) ?? 0;
  const removed = files?.reduce((n, f) => n + f.removed, 0) ?? 0;
  return (
    <Part title="Lo que hizo">
      {!!files?.length && (
        <Fold
          label="Archivos"
          value={
            <>
              <b>{files.length}</b> <span className="plus">+{num(added)}</span> <span className="minus">−{num(removed)}</span>
            </>
          }
          strip={<DeltaBar added={added} removed={removed} />}
        >
          <button type="button" className="linkbtn ficha-go" onClick={onOpenResults}>
            Ver los cambios
          </button>
          <More of={files}>
            {(f) => (
              <div key={f.key} className="ficha-file" title={f.path}>
                <Icon name={f.created ? "filePlus" : "edit"} small />
                <span>{leaf(f.path)}</span>
                <span className="plus">+{num(f.added)}</span>
                <span className="minus">−{num(f.removed)}</span>
              </div>
            )}
          </More>
        </Fold>
      )}
      {finished.length > 0 && (
        <Fold
          label="Subagentes"
          value={
            <>
              <b>{finished.length}</b>
              {failed > 0 && <span className="minus"> · {failed === 1 ? "1 falló" : `${failed} fallaron`}</span>}
            </>
          }
          strip={finished.length > 5 && <AgentBars agents={finished} />}
        >
          <div className="ag-list">
            <More of={listed}>
              {(a) => (
                <ErrorBoundary key={a.key} name="subagente">
                  <AgentRow a={a} />
                </ErrorBoundary>
              )}
            </More>
          </div>
        </Fold>
      )}
      {plan && plan.done >= plan.steps.length && (
        <Fold label="Plan" value={`completo, ${plan.steps.length === 1 ? "un paso" : `${plan.steps.length} pasos`}`}>
          <Steps run={run} />
        </Fold>
      )}
      <ErrorBoundary name="Memoria">
        <MemoryFold mem={view?.memory ?? null} retro={view?.retro ?? null} projectId={task.projectId} runId={run.id} sessionFile={run.sessionFile ?? null} onError={toastError} />
      </ErrorBoundary>
    </Part>
  );
}

// ── El intento ────────────────────────────────────────────────────────────────

const home = (p: string) => p.replace(/^(\/(Users|home)\/[^/]+|[A-Z]:\\Users\\[^\\]+)/i, "~");

function Attempt({ run, runs, view, onPickRun }: Props & { run: Run }) {
  const prices = usePrices();
  const start = run.startedAt ?? run.createdAt;
  const end = run.endedAt;
  const t = ownTokens(run);
  const priced = prices.pays(run.model);
  const cost = ownCost(run);
  const why = ["Tokens de este intento."];
  if (run.tokensInBase > 0) why.push("No incluye lo que ya llevaba la conversación que continúa.");
  if (priced && run.extraCost > 0) why.push(`Modelo ${fmtUsd(cost - run.extraCost)} + Claude Code y subagentes ${fmtUsd(run.extraCost)}.`);
  return (
    <Part
      title={runs.length > 1 ? "Intentos" : "Este intento"}
      end={
        runs.length > 1 && (
          <Select
            variant="quiet"
            ariaLabel="Intento que se muestra"
            value={run.id}
            onChange={onPickRun}
            title="Intentos de esta tarea"
            options={runs.map((r) => ({ value: r.id, short: `${r.attempt} de ${runs.length}`, label: `Intento ${r.attempt} de ${runs.length}${r.via === "claude_code" ? " · Claude Code" : r.model ? ` · ${workerLabel(r.model, undefined, true)}` : ""}` }))}
          />
        )
      }
    >
      {!!start && (
        <Row label="Cuándo">
          <span title={end ? whenRange(start, end) : `Empezó ${atTime(start)}`}>
            {end ? whenRange(start, end) : `desde ${whenAt(start)}`}
            {end && <small>{span(end - start)}</small>}
          </span>
        </Row>
      )}
      {(t.in > 0 || t.out > 0) && (
        <Row label="Tokens">
          <span title={why.join("\n")}>
            {fmtTokens(t.in)} leídos, {fmtTokens(t.out)} escritos
          </span>
        </Row>
      )}
      {priced && (
        <Row label="Costo">
          <span>
            {fmtUsd(cost)}
            {runs.length > 1 && <small>{fmtUsd(runs.filter((r) => prices.pays(r.model)).reduce((a, r) => a + ownCost(r), 0))} toda la tarea</small>}
          </span>
        </Row>
      )}
      <Row label="Carpeta">
        <span title={run.cwd}>{home(run.cwd).split(/(?<=[/\\])/).map((s, i) => (i ? [<wbr key={i} />, s] : s))}</span>
      </Row>
      {!!view?.log.length && (
        <Fold label="Registro del motor" value={view.log.length}>
          <pre className="out ctx-log">{view.log.slice(-150).join("\n")}</pre>
        </Fold>
      )}
    </Part>
  );
}

/** El agente principal en «Corriendo ahora»: qué hace y cuánto lleva (sin reloj si espera turno o a ti). */
function MainRow({ m }: { m: MainNow }) {
  useTick(m.running && m.since > 0);
  return (
    <div className={`ctx-ag ${m.running ? "ag-run" : "ag-wait"}`}>
      <span className="ag-dot"><Filo st={m.running ? "work" : "turn"} /></span>
      <span className="ag-txt">
        <b>Agente principal</b>
        <small>{m.text}</small>
      </span>
      <span className="ag-t">{m.since > 0 ? clock(Date.now() - m.since) : ""}</span>
    </div>
  );
}

/** Un subagente que terminó: qué se le encargó y cuánto tardó; clic = ir a su tarjeta en la conversación. */
function AgentRow({ a }: { a: AgentInfo }) {
  const { name } = useFace(a);
  const go = async () => {
    await revealItem(a.key);
    const card = document.querySelector<HTMLElement>(`.sa[data-item="${CSS.escape(a.key)}"]`);
    const scroller = card?.closest<HTMLElement>(".conv-scroll");
    if (!card || !scroller) return;
    const top = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 72;
    scroller.scrollTo({ top, behavior: glide() });
    replay(card, "is-flash");
  };
  return (
    <button type="button" className={`ctx-ag ag-${a.state}`} onClick={() => void go()} title={a.desc}>
      <span className="ag-dot" />
      <span className="ag-txt">
        <b>{a.desc || name}</b>
        <small>
          {a.desc ? name : ""}
          {a.state !== "done" && <em>{a.state === "fail" ? "falló" : "detenido"}</em>}
        </small>
      </span>
      <span className="ag-t">{a.end ? span(a.end - a.start) : ""}</span>
    </button>
  );
}
