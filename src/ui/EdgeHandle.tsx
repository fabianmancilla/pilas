/**
 * Asa de un panel de orilla: un clic lo saca o lo recoge; también se jala. El panel sigue al puntero (el
 * puntero fija --side-k / --now-k) y, al soltarlo, se queda afuera o se recoge según dónde quedó o hacia
 * dónde lo aventaste; CSS termina el viaje desde ahí.
 */
import { useEffect, useRef } from "react";
import { EdgeIcon } from "./icons";
import { replay } from "./motion";
import { isPanelOpen, setPanel, togglePanel, usePanels, type PanelId } from "./panels";

type Drag = { x0: number; k0: number; k: number; w: number; moved: boolean; lx: number; lt: number; v: number; app: HTMLElement };

export function EdgeHandle({
  panel,
  controls,
  label,
  tip,
  kbd,
  count = 0,
  waiting = 0,
}: {
  panel: PanelId;
  controls: string;
  label: string;
  tip: string;
  kbd: string;
  /** Pestaña de «Ahora»: lo que corre (azul) o espera tu permiso (ámbar). */
  count?: number;
  waiting?: number;
}) {
  const s = usePanels();
  const open = isPanelOpen(panel, s);
  const ref = useRef<HTMLButtonElement>(null);
  const drag = useRef<Drag | null>(null);
  const swallowClick = useRef(false);

  // Algo se detuvo a pedir permiso con «Ahora» guardado: la pestaña se asoma una vez.
  const lastWaiting = useRef(waiting);
  useEffect(() => {
    if (waiting > lastWaiting.current && !open) replay(ref.current, "nudge");
    lastWaiting.current = waiting;
  }, [waiting, open]);

  const end = () => {
    const d = drag.current;
    drag.current = null;
    if (!d?.moved) return;
    const out = Math.abs(d.v) > 0.6 ? d.v > 0 : d.k > 0.5;
    setPanel(panel, out);
    // En el mismo cuadro: sin arrastre y sin el valor del puntero, así CSS termina el viaje desde donde quedó.
    d.app.classList.remove("dragging");
    d.app.style.removeProperty(`--${panel}-k`);
    swallowClick.current = true;
    setTimeout(() => (swallowClick.current = false), 0);
  };

  return (
    <button
      ref={ref}
      type="button"
      className={`edge-handle ${panel === "side" ? "l" : "r"}`}
      id={`handle-${panel}`}
      aria-controls={controls}
      aria-expanded={open}
      aria-label={label}
      title={tip}
      data-kbd={kbd}
      onClick={() => {
        if (!swallowClick.current) togglePanel(panel);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const app = e.currentTarget.closest<HTMLElement>(".app");
        if (!app) return;
        const cs = getComputedStyle(app);
        // Recorrido en pantalla: «Ahora» entra entero; el menú va de sus íconos a completo.
        const w =
          panel === "side"
            ? parseFloat(cs.getPropertyValue("--side-w")) - parseFloat(cs.getPropertyValue("--rail"))
            : (document.getElementById(controls)?.getBoundingClientRect().width ?? 300);
        drag.current = { x0: e.clientX, k0: open ? 1 : 0, k: open ? 1 : 0, w: Math.max(40, w), moved: false, lx: e.clientX, lt: e.timeStamp, v: 0, app };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        const dx = e.clientX - d.x0;
        const dir = panel === "side" ? 1 : -1;
        if (!d.moved) {
          if (Math.abs(dx) < 5) return;
          d.moved = true;
          d.app.classList.add("dragging");
        }
        d.k = Math.max(0, Math.min(1, d.k0 + (dir * dx) / d.w));
        d.v = (dir * (e.clientX - d.lx)) / Math.max(1, e.timeStamp - d.lt);
        d.lx = e.clientX;
        d.lt = e.timeStamp;
        d.app.style.setProperty(`--${panel}-k`, String(d.k));
      }}
      onPointerUp={end}
      onPointerCancel={end}
    >
      <EdgeIcon side={panel === "side" ? "l" : "r"} />
      {panel === "now" && count > 0 && <span className={`counter edge-count${waiting ? "" : " counter--run"}`}>{count}</span>}
    </button>
  );
}
