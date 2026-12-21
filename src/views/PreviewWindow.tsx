/**
 * «Ventana aparte» (docs/UX-VISTA-PREVIA.md §13): un archivo o una app de una tarea en su propia ventana,
 * para tenerlo en otro monitor o junto al editor. La abre preview.rs › preview_window con
 * `#vista?run=…&rel=…&kind=…&task=…`; main.tsx la monta en vez de la app. Se vuelve a cargar sola cuando
 * el archivo cambia (Preview › useOutsideChange) y lo que pides desde aquí («Pedir que lo arregle»,
 * «Señalar») va a tu mensaje en esa tarea, en la ventana principal.
 */
import { useMemo } from "react";
import { Preview } from "./Preview";
import { previewToMain } from "../work/api";
import { ToastHost, notify } from "../ui";
import type { Creation, CreationKind } from "../ui/work/creations";

// La ventana no se desplaza: el lienzo de adentro sí.
document.documentElement.style.overflow = "hidden";

export function PreviewWindow() {
  const q = useMemo(() => new URLSearchParams(window.location.hash.replace(/^#vista\?/, "")), []);
  const runId = q.get("run") ?? "";
  const task = q.get("task") ?? "";
  const kind = (q.get("kind") ?? "page") as CreationKind;
  const rel = q.get("rel") ?? "";
  const creation = useMemo<Creation>(
    () => (kind === "app" ? { rel, kind, url: `http://${rel.replace(/^localhost/, "localhost")}`, at: Date.now(), toolId: "ventana" } : { rel, kind, at: Date.now(), toolId: "ventana" }),
    [rel, kind],
  );
  const ask = (text: string) => {
    if (!task) return notify("Esta ventana no sabe de qué tarea es", { tone: "error" });
    void previewToMain(task, text).catch((e) => notify(String(e), { tone: "error" }));
  };
  return (
    <div className="pv-window">
      <Preview runId={runId} creations={[creation]} selected={null} onSelect={() => undefined} onAsk={ask} onAppend={ask} onClose={() => undefined} modal standalone />
      <ToastHost />
    </div>
  );
}
