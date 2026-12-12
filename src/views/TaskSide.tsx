/**
 * La orilla derecha de una tarea: «Contexto» y, cuando la tarea creó algo que se puede ver, la
 * «Vista previa» (docs/UX-VISTA-PREVIA.md §4). Las dos en el mismo lugar, como pestañas: a la vez
 * dejarían la conversación muy angosta. Sin creaciones se ve como siempre (solo Contexto).
 */
import type { ReactNode } from "react";
import { Icon } from "../ui/icons";

export type SideTab = "preview" | "context";

export function TaskSide({ tab, onTab, live, hasPreview, preview, context }: {
  tab: SideTab;
  onTab: (t: SideTab) => void;
  /** Algo se está escribiendo ahora (late el punto de la pestaña). */
  live: boolean;
  hasPreview: boolean;
  preview: ReactNode;
  context: ReactNode;
}) {
  const showPreview = hasPreview && tab === "preview";
  return (
    <>
      {hasPreview ? (
        <div className="side-tabs" role="tablist" aria-label="Orilla de la tarea">
          <button type="button" role="tab" className="side-tab" aria-selected={showPreview} onClick={() => onTab("preview")}>
            <Icon name="preview" small />
            Vista previa
            {live && <i className="pv-dot" title="Se está escribiendo" />}
          </button>
          <button type="button" role="tab" className="side-tab" aria-selected={!showPreview} onClick={() => onTab("context")}>
            <Icon name="ctx" small />
            Contexto
          </button>
        </div>
      ) : (
        <div className="col-head">
          <h1>Contexto</h1>
        </div>
      )}
      {showPreview ? preview : <div className="scroll">{context}</div>}
    </>
  );
}
