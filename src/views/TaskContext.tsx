/**
 * «Contexto» de una tarea (F5.3a, docs/UX-CONVERSACION.md §6 variante B): el panel de la orilla derecha,
 * en el lugar de «Ahora» en Inicio. Plan, archivos que cambiaron, lo que corre en paralelo y la memoria
 * que usó. Se guarda con su asa (Ctrl+Alt+B) y entonces la conversación ocupa todo el ancho.
 */
import { useState } from "react";
import { Counter, Icon } from "../ui";
import { leaf } from "../ui/work/describe";
import { RecallBlock, SubagentCard } from "../components/chat";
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
  onOpenResults,
}: {
  taskId: string;
  projectId: string;
  kind: string;
  run: Run | null;
  view: RunView | null;
  files: FileChange[] | null;
  onOpenResults: () => void;
}) {
  const [showLog, setShowLog] = useState(false);
  const plan = planOf(run);
  const active = !!run && ACTIVE.has(run.state);
  const subagents = view?.subagents?.agents ?? [];
  const busySub = subagents.filter((a) => a.status === "running" || a.status === "queued").length;
  return (
    <>
      <ErrorBoundary name="Propuesta">
        <TaskProposals taskId={taskId} planning={kind === "planning"} review={kind === "review"} />
      </ErrorBoundary>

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
            {files.map((f) => (
              <div key={f.key} className="ctx-file" title={f.path}>
                <Icon name={f.created ? "filePlus" : "edit"} small />
                <span className="ctx-n">{leaf(f.path)}</span>
                <span className="lines-delta">
                  <span className="plus">+{f.added}</span>
                  <span className="minus">−{f.removed}</span>
                </span>
              </div>
            ))}
            <button type="button" className="linkbtn ctx-more" onClick={onOpenResults}>
              Revisar en Resultados
            </button>
          </>
        ) : (
          <div className="now-hint">Todavía no cambió archivos.</div>
        )}
      </section>

      <section className="now-sec">
        <div className="now-head">
          <h4>En paralelo</h4>
          <Counter tone="run" value={busySub} />
        </div>
        {subagents.length ? (
          <div className="subagents">
            {subagents.map((a) => (
              <ErrorBoundary key={a.id} name="subagente">
                <SubagentCard a={a} onError={toastError} />
              </ErrorBoundary>
            ))}
          </div>
        ) : (
          <div className="now-hint">Nada más corre aquí.</div>
        )}
      </section>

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
