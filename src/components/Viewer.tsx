/**
 * Visor (fase 4, docs/DESIGN.md › Visor): lo que creó la tarea o lo que mencionó, a lo grande. Un modal,
 * a todo lo grande; «Al lado» lo pasa al panel junto a la conversación (views/Task.tsx). Documentos con miniaturas al costado (clic = ir a la hoja,
 * ←/→ pasan hoja) y zoom (− · ajustar · +, o ⌘/Ctrl + rueda); imágenes con zoom y paneo (arrastrar).
 * Esc cierra. Lo que se ve sigue siendo `Preview` (páginas en vivo, PDF, Office, imágenes, código).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Preview, useOfficePages } from "../views/Preview";
import { previewUrl, type Creation } from "../ui/work/creations";
import { Button, IconButton } from "../ui/Button";
import { Icon } from "../ui/icons";
import { kbd } from "../ui/keys";
import { useFogOut, useGrow, glide } from "../ui/motion";
import { Over } from "../ui/Over";
import "./Viewer.css";
import { onTop, useModal } from "../ui/Dialog";

const STEPS = [1, 1.25, 1.5, 2, 3, 4];
const fitLabel = (z: number | null) => (z === null ? "Ajustar" : `${Math.round(z * 100)} %`);

export function Viewer({ runId, taskId, creations, selected, onSelect, onAsk, onAppend, onSide, onClose }: {
  runId: string;
  /** Para «Ventana aparte» (sus pedidos vuelven a tu mensaje en esta tarea). */
  taskId?: string;
  creations: Creation[];
  selected: string | null;
  onSelect: (rel: string | null) => void;
  onAsk: (text: string) => void;
  /** «Señalar»: se suma a lo que estés escribiendo. */
  onAppend?: (text: string) => void;
  /** «Al lado»: pasarlo al panel, junto a la conversación. */
  onSide?: () => void;
  onClose: () => void;
}) {
  const cur = useMemo(() => creations.find((c) => c.rel === selected) ?? creations[0], [creations, selected]);
  const office = useOfficePages(runId, cur);
  const pages = cur?.kind === "office" ? (office.pages ?? null) : null;
  // null = ajustar · >1 = tantas veces como se ve ajustada
  const [zoom, setZoom] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const stage = () => frame.current?.querySelector<HTMLElement>(".pv-stage") ?? null;
  /** Qué tan ancha sale ajustada: de ahí parte el zoom. Del ancho del visor, una foto alta brincaba cinco veces. */
  const [fit, setFit] = useState(0);
  /** El punto que se queda quieto al acercar o alejar: el del ratón (con la rueda) o el centro de lo que ves. */
  const still = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const zoomable = cur?.kind === "image" || !!pages;

  useEffect(() => {
    setZoom(null);
    setPage(1);
  }, [cur?.rel]);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (!cur || !onTop(box)) return; // con ⌘K encima, un «+» es de lo que escribes ahí
      if ((e.metaKey || e.ctrlKey) && (e.key === "+" || e.key === "=" || e.key === "-")) {
        e.preventDefault();
        zoomBy(e.key === "-");
      } else if (e.key === "+" || e.key === "=" || e.key === "-") {
        if (!zoomable) return;
        e.preventDefault();
        zoomBy(e.key === "-");
      } else if (e.key === "0" && zoomable) {
        e.preventDefault();
        setZoom(null);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        if (!pages) return;
        e.preventDefault();
        go(page + (e.key === "ArrowRight" ? 1 : -1));
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur?.rel, page, pages?.length, zoomable]);

  function nudge(z: number | null, down: boolean): number | null {
    const curStep = z === null ? 1 : z;
    const i = STEPS.findIndex((s) => s >= curStep);
    const at = i === -1 ? STEPS.length - 1 : STEPS[i] === curStep ? i : i;
    const next = STEPS[Math.max(0, Math.min(STEPS.length - 1, at + (down ? -1 : 1)))];
    return next <= 1 ? null : next;
  }
  function zoomBy(down: boolean, at?: { clientX: number; clientY: number }) {
    const s = stage();
    if (!s) return;
    if (!s.closest(".is-zoomed")) setFit(s.querySelector<HTMLElement>(".pv-img, .pv-page")?.offsetWidth ?? 0);
    const b = s.getBoundingClientRect();
    const px = at ? at.clientX - b.left : b.width / 2, py = at ? at.clientY - b.top : b.height / 2;
    still.current ??= { x: (s.scrollLeft + px) / s.scrollWidth, y: (s.scrollTop + py) / s.scrollHeight, px, py };
    setZoom((z) => nudge(z, down));
  }
  useLayoutEffect(() => {
    const s = stage(), at = still.current;
    still.current = null;
    if (s && at) s.scrollTo({ left: at.x * s.scrollWidth - at.px, top: at.y * s.scrollHeight - at.py, behavior: "instant" });
  }, [zoom]);
  function go(n: number) {
    if (!pages) return;
    const el = frame.current?.querySelectorAll<HTMLElement>(".pv-page")[n - 1];
    el?.scrollIntoView({ block: "start", behavior: glide() });
    setPage(n);
  }
  // La hoja a la vista manda (al desplazarse con la rueda).
  useEffect(() => {
    if (!pages) return;
    const els = [...(frame.current?.querySelectorAll<HTMLElement>(".pv-page") ?? [])];
    if (!els.length) return;
    const io = new IntersectionObserver((entries) => {
      const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (vis) setPage(els.indexOf(vis.target as HTMLElement) + 1);
    }, { root: stage(), threshold: 0.55 });
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [pages, cur?.rel]);

  // Paneo con el ratón cuando hay zoom: arrastra el escenario (su scroll), como en un mapa.
  const drag = useRef<{ x: number; y: number; l: number; t: number } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    if (zoom === null) return;
    const s = stage();
    if (!s) return;
    drag.current = { x: e.clientX, y: e.clientY, l: s.scrollLeft, t: s.scrollTop };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    const s = stage();
    if (!s) return;
    s.scrollLeft = drag.current.l - (e.clientX - drag.current.x);
    s.scrollTop = drag.current.t - (e.clientY - drag.current.y);
  };
  const onUp = () => (drag.current = null);
  // ⌘/Ctrl + rueda también acerca o aleja (la rueda sola desplaza).
  useEffect(() => {
    const el = frame.current;
    if (!el || !zoomable) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      zoomBy(e.deltaY > 0, e);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoomable, cur?.rel]);

  // Nace en la miniatura (o el botón) que tocaste y se va empañándose.
  const veil = useRef<HTMLDivElement>(null);
  useGrow(box);
  useFogOut(veil);
  useModal(box, onClose);

  if (!cur) return null;
  return (
    <Over>
    <div ref={veil} className="viewer-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={box} className={`viewer${zoom !== null ? " is-zoomed" : ""}`} role="dialog" aria-modal="true" tabIndex={-1} aria-label={`Visor de ${cur.rel}`} style={{ "--fit": fit ? `${fit}px` : "100%" } as React.CSSProperties}>
        <div className="viewer-bar">
          <span className="viewer-title" title={cur.path ?? cur.rel}>
            <Icon name={cur.kind === "image" ? "file" : cur.kind === "video" ? "play" : cur.kind === "app" ? "browser" : "doc"} small />
            <b>{cur.rel.slice(cur.rel.lastIndexOf("/") + 1)}</b>
          </span>
          <span className="grow" />
          {pages && (
            <span className="viewer-page">
              <IconButton icon="chevl" label="Hoja anterior (←)" onClick={() => go(page - 1)} disabled={page <= 1} />
              <span className="viewer-page-n">{page} / {pages.length}</span>
              <IconButton icon="chevr" label="Hoja siguiente (→)" onClick={() => go(page + 1)} disabled={page >= pages.length} />
            </span>
          )}
          {zoomable && (
            <span className="viewer-zoom" role="group" aria-label="Zoom">
              <IconButton icon="minus" label="Alejar (−)" onClick={() => zoomBy(true)} disabled={zoom === null} />
              <button type="button" className="viewer-zoom-v" title="Ajustar (0)" onClick={() => setZoom(null)}>
                {fitLabel(zoom)}
              </button>
              <IconButton icon="plus" label="Acercar (+)" onClick={() => zoomBy(false)} />
            </span>
          )}
          {onSide && (
            <Button size="sm" variant="ghost" title="Verlo junto a la conversación" onClick={onSide}>
              Al lado
            </Button>
          )}
          <IconButton icon="x" label="Cerrar el visor (Esc)" onClick={onClose} />
        </div>
        <div className="viewer-body">
          {pages && pages.length > 1 && (
            <aside className="viewer-thumbs" aria-label="Hojas">
              {pages.map((p, i) => (
                <button key={p} type="button" className={`viewer-thumb${page === i + 1 ? " is-on" : ""}`} onClick={() => go(i + 1)} aria-label={`Hoja ${i + 1}`} aria-current={page === i + 1}>
                  <img alt="" src={previewUrl(runId, p)} loading="lazy" />
                  <span>{i + 1}</span>
                </button>
              ))}
            </aside>
          )}
          <div className={`viewer-stage${zoom !== null ? " is-pan" : ""}`} ref={frame} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp}>
            <Preview runId={runId} taskId={taskId} creations={creations} selected={cur.rel === creations[0].rel ? null : cur.rel} onSelect={onSelect} onAsk={onAsk} onAppend={onAppend} onClose={onClose} modal zoom={zoom} />
          </div>
        </div>
        <div className="viewer-foot">
          <span><kbd>Esc</kbd> cerrar</span>
          {pages && <span><kbd>←</kbd><kbd>→</kbd> hoja</span>}
          {zoomable && <span><kbd>+</kbd><kbd>−</kbd> zoom · <kbd>0</kbd> ajustar · arrastra para moverte</span>}
          <span className="grow" />
          {zoomable && <span className="muted">{kbd("Ctrl")} + rueda también acerca</span>}
        </div>
      </div>
    </div>
    </Over>
  );
}
