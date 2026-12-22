/**
 * «Contexto» de una tarea (F5.3a, docs/UX-CONVERSACION.md §6 variante B): el panel de la orilla derecha,
 * en el lugar de «Ahora» en Inicio. Arriba lo que corre AHORA (el agente principal, sus subagentes y los
 * comandos en segundo plano); luego el plan, los archivos que cambiaron (plegados a un resumen: el detalle
 * está en Resultados), los agentes que ya terminaron y la memoria que usó. Se guarda con su asa
 * (Ctrl+Alt+B) y entonces la conversación ocupa todo el ancho.
 */
import { useMemo, useState } from "react";
import { Counter, Icon, replay } from "../ui";
import { leaf } from "../ui/work/describe";
import { agentInfos, useAgentNow, type AgentInfo } from "../ui/work/Agents";
import { isAgentCall, type ToolItem } from "../ui/work/group";
import { span } from "../ui/work/time";
import { mainNow, type MainNow } from "../ui/work/now";
import { RunningList } from "../ui/work/Running";
import { useWork } from "../work/store";
import { clock, useTick } from "../ui/work/Work";
import { RecallBlock } from "../components/chat";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { toastError } from "../components/ui";
import type { State as RunView } from "../pi/store";
import { planOf, type FileChange, type Run } from "../work/api";
import { TaskProposals } from "./Proposal";
import "./Task.css";

const ACTIVE = new Set(["queued", "starting", "working", "waiting", "needs_you"]);

export function TaskContext({
  taskId,
  projectId,
  kind,
  run,
  view,
  files,
  title,
  onOpenResults,
}: {
  taskId: string;
  projectId: string;
  kind: string;
  run: Run | null;
  view: RunView | null;
  files: FileChange[] | null;
  title: string;
  onOpenResults: () => void;
}) {
  const [showLog, setShowLog] = useState(false);
  const [showFiles, setShowFiles] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const plan = planOf(run);
  const active = !!run && ACTIVE.has(run.state);
  const agents = useMemo(() => {
    const live = view?.subagents?.agents ?? [];
    const tools = (view?.items ?? []).filter((it): it is ToolItem => it.kind === "tool" && isAgentCall(it));
    const infos = agentInfos(tools, live, view?.records ?? {});
    // Los que no salieron de una llamada a Agent (flujos de trabajo) también cuentan.
    const known = new Set(infos.map((a) => a.id));
    for (const v of live) if (!known.has(v.id)) infos.push(...agentInfos([{ kind: "tool", id: `v:${v.id}`, callId: "", name: "Agent", args: { description: v.description, subagent_type: v.type }, status: "running", output: "", startedAt: v.startedAt ?? 0, details: { agentId: v.id } }], live, {}));
    return infos;
  }, [view?.items, view?.subagents, view?.records]);
  // Lo vivo sale de «En marcha» (Rust), no de los mensajes: así está aunque el que lo lanzó ya no esté
  // cargado, y trae su «Detener».
  const alive = useWork((s) => s.background[run?.id ?? ""])?.length ?? 0;
  const finished = agents.filter((a) => a.state !== "run" && a.state !== "wait");
  const main = mainNow(view?.items ?? [], run?.state);
  const added = files?.reduce((n, f) => n + f.added, 0) ?? 0;
  const removed = files?.reduce((n, f) => n + f.removed, 0) ?? 0;
  return (
    <>
      <ErrorBoundary name="Propuesta">
        <TaskProposals taskId={taskId} planning={kind === "planning"} review={kind === "review"} />
      </ErrorBoundary>

      <section className="now-sec">
        <div className="now-head">
          <h4>Corriendo ahora</h4>
          <Counter tone={main.length + alive ? "run" : "calm"} value={(main.length ? 1 : 0) + alive} />
        </div>
        {main.length || alive ? (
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
        ) : (
          <div className="now-hint">Nada corre ahora.</div>
        )}
      </section>

      <section className="now-sec">
        <div className="now-head">
          <h4>Plan</h4>
          {plan && <span className="ctx-count">{plan.done >= plan.steps.length ? "completo" : `${plan.done}/${plan.steps.length}`}</span>}
        </div>
        {plan ? (
          <ol className="ctx-plan">
            {plan.steps.map((s, i) => {
              const st = i < plan.done ? "done" : i === plan.done && active ? "now" : "todo";
              return (
                <li key={i} className={`is-${st}`}>
                  {st === "now" ? <span className="spin" /> : <Icon name={st === "done" ? "check" : "circle"} small />}
                  <span>{s}</span>
                </li>
              );
            })}
          </ol>
        ) : (
          <div className="now-hint">Cuando la tarea tiene varios pasos, aquí se ve en cuál va.</div>
        )}
      </section>

      <section className="now-sec">
        <div className="now-head">
          <h4>Archivos</h4>
          <Counter tone="calm" value={files?.length ?? 0} />
        </div>
        {files && files.length > 0 ? (
          <>
            <div className="ctx-file ctx-files-sum">
              <Icon name="edit" small />
              <span className="ctx-n">{files.length === 1 ? "1 archivo cambió" : `${files.length} archivos cambiaron`}</span>
              <span className="lines-delta">
                <span className="plus">+{added}</span>
                <span className="minus">−{removed}</span>
              </span>
            </div>
            {showFiles &&
              files.map((f) => (
                <div key={f.key} className="ctx-file" title={f.path}>
                  <Icon name={f.created ? "filePlus" : "edit"} small />
                  <span className="ctx-n">{leaf(f.path)}</span>
                  <span className="lines-delta">
                    <span className="plus">+{f.added}</span>
                    <span className="minus">−{f.removed}</span>
                  </span>
                </div>
              ))}
            <div className="ctx-actions">
              <button type="button" className="linkbtn ctx-more" onClick={() => setShowFiles((v) => !v)} aria-expanded={showFiles}>
                {showFiles ? "Ocultar lista" : "Ver lista"}
              </button>
              <button type="button" className="linkbtn ctx-more" onClick={onOpenResults}>
                Revisar en Resultados
              </button>
            </div>
          </>
        ) : (
          <div className="now-hint">Todavía no cambió archivos.</div>
        )}
      </section>

      {finished.length > 0 && (
        <section className="now-sec">
          <div className="now-head">
            <h4>Agentes que terminaron</h4>
            <Counter tone="calm" value={finished.length} />
          </div>
          {showDone && (
            <div className="ag-list">
              {finished.map((a) => (
                <ErrorBoundary key={a.key} name="subagente">
                  <AgentRow a={a} />
                </ErrorBoundary>
              ))}
            </div>
          )}
          <button type="button" className="linkbtn ctx-more" onClick={() => setShowDone((v) => !v)} aria-expanded={showDone}>
            {showDone ? "Ocultar" : "Ver cuáles"}
          </button>
        </section>
      )}

      <section className="now-sec ctx-mem-sec">
        <ErrorBoundary name="Memoria">
          <RecallBlock
            mem={view?.memory ?? null}
            retro={view?.retro ?? null}
            projectId={projectId}
            runId={run?.id ?? null}
            sessionFile={run?.sessionFile ?? null}
            canRetro={!!run?.sessionFile}
            onError={toastError}
          />
        </ErrorBoundary>
      </section>

      {view && (
        <section className="now-sec">
          <button type="button" className="linkbtn ctx-more" onClick={() => setShowLog((v) => !v)}>
            {showLog ? "Ocultar" : "Ver"} registro del motor ({view.log.length})
          </button>
          {showLog && <pre className="out ctx-log">{view.log.slice(-150).join("\n")}</pre>}
        </section>
      )}
    </>
  );
}

/** El agente principal en «Corriendo ahora»: qué hace y cuánto lleva (sin reloj si espera turno o a ti). */
function MainRow({ m }: { m: MainNow }) {
  useTick(m.running && m.since > 0);
  return (
    <div className={`ag-row ${m.running ? "ag-run" : "ag-wait"}`}>
      <span className="ag-dot">{m.running && <span className="spin" />}</span>
      <span className="ag-txt">
        <b>Agente principal</b>
        <small>{m.text}</small>
      </span>
      <span className="ag-t">{m.since > 0 ? clock(Date.now() - m.since) : ""}</span>
    </div>
  );
}

/** Un subagente en Contexto: en qué va, cuánto lleva; clic = ir a su tarjeta en la conversación. */
function AgentRow({ a }: { a: AgentInfo }) {
  const now = useAgentNow(a);
  const go = () => {
    const card = a.id ? document.getElementById(`sa-${a.id}`) : null;
    const scroller = card?.closest<HTMLElement>(".conv-scroll");
    if (!card || !scroller) return;
    const top = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 72;
    scroller.scrollTo({ top, behavior: "smooth" });
    replay(card, "is-flash");
  };
  return (
    <button type="button" className={`ag-row ag-${a.state}`} onClick={go} disabled={!a.id} title={a.desc}>
      <span className="ag-dot">{a.state === "run" && <span className="spin" />}</span>
      <span className="ag-txt">
        <b>{a.label}</b>
        <small>{now}</small>
      </span>
      <span className="ag-t">{a.state === "run" ? clock(Date.now() - a.start) : a.end ? span(a.end - a.start) : ""}</span>
    </button>
  );
}
