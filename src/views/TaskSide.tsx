/**
 * La orilla derecha de una tarea: «Actividad» (lo que corre en todas partes) y «Contexto» de esta
 * conversación, como pestañas del mismo panel. Lo que la tarea creó se ve en el visor (modal, `Viewer`).
 */
import type { ReactNode } from "react";
import { Icon } from "../ui/icons";
import { Counter } from "../ui/Badge";

export type SideTab = "activity" | "context";

export function TaskSide({ tab, onTab, context, activity, needs }: {
  tab: SideTab;
  onTab: (t: SideTab) => void;
  /** «Actividad»: lo que corre en todas partes (la misma orilla de las demás vistas). */
  activity: ReactNode;
  /** Cuántas cosas te necesitan: el contador ámbar de la pestaña. */
  needs: number;
  context: ReactNode;
}) {
  return (
    <>
      <div className="side-tabs" role="tablist" aria-label="Orilla de la tarea">
        <button type="button" role="tab" className="side-tab" aria-selected={tab === "activity"} onClick={() => onTab("activity")}>
          <Icon name="pulse" small />
          Actividad
          {needs > 0 && <Counter tone="warn" value={needs} />}
        </button>
        <button type="button" role="tab" className="side-tab" aria-selected={tab === "context"} onClick={() => onTab("context")}>
          <Icon name="ctx" small />
          Contexto
        </button>
      </div>
      {tab === "activity" ? activity : <div className="scroll">{context}</div>}
    </>
  );
}
