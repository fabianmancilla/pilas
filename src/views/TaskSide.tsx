/**
 * La orilla derecha de una tarea: «Contexto» y, cuando la tarea creó algo que se puede ver, la
 * «Vista previa» (docs/UX-VISTA-PREVIA.md §4). Las dos en el mismo lugar, como pestañas: a la vez
 * dejarían la conversación muy angosta. Sin creaciones se ve como siempre (solo Contexto).
 */
import type { ReactNode } from "react";
import { Icon } from "../ui/icons";
import { Counter } from "../ui/Badge";

export type SideTab = "activity" | "preview" | "context";

export function TaskSide({ tab, onTab, live, hasPreview, preview, context, activity, needs }: {
  tab: SideTab;
  onTab: (t: SideTab) => void;
  /** Algo se está escribiendo ahora (late el punto de la pestaña). */
  live: boolean;
  hasPreview: boolean;
  preview: ReactNode;
  context: ReactNode;
  /** «Actividad»: lo que corre en todas partes (la misma orilla de las demás vistas). */
  activity: ReactNode;
  /** Cuántas cosas te necesitan: el contador ámbar de la pestaña. */
  needs: number;
}) {
  const showPreview = hasPreview && tab === "preview";
  return (
    <>
      <div className="side-tabs" role="tablist" aria-label="Orilla de la tarea">
        <button type="button" role="tab" className="side-tab" aria-selected={tab === "activity"} onClick={() => onTab("activity")}>
          <Icon name="pulse" small />
          Actividad
          {needs > 0 && <Counter tone="warn" value={needs} />}
        </button>
        {hasPreview && (
          <button type="button" role="tab" className="side-tab side-tab--icon" aria-label="Vista previa" title="Vista previa" aria-selected={showPreview} onClick={() => onTab("preview")}>
            <Icon name="preview" small />
            {live && <i className="pv-dot" title="Se está escribiendo" />}
          </button>
        )}
        <button type="button" role="tab" className="side-tab" aria-selected={tab === "context"} onClick={() => onTab("context")}>
          <Icon name="ctx" small />
          Contexto
        </button>
      </div>
      {tab === "activity" ? activity : showPreview ? preview : <div className="scroll">{context}</div>}
    </>
  );
}
