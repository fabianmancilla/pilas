/**
 * Vista previa (docs/UX-VISTA-PREVIA.md, fase 1): lo que crea la tarea, funcionando, junto a la
 * conversación. La página corre en un iframe aislado (sin `allow-same-origin`: no llega a Pilas) y se
 * sirve desde la carpeta de la tarea por `pilas-vista` (preview.rs). Mientras el modelo la escribe se
 * pinta lo que va llegando. Sus errores de consola llegan por `postMessage` y se pueden mandar al modelo.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "../ui/Button";
import { Icon, type IconName } from "../ui/icons";
import { notify } from "../ui/toast";
import { Markdown } from "../components/Markdown";
import { previewOffice, previewOpen, previewReveal } from "../work/api";
import { MAC } from "../ui/keys";
import { previewBase, previewUrl, withBase, type Creation } from "../ui/work/creations";
import { setNowWidth } from "../ui/panels";
import { hm } from "../ui/work/time";
import "./Preview.css";

type Dev = "fit" | "390" | "820" | "1280";
const DEVS: [Dev, string, IconName][] = [
  ["fit", "Ajustar al panel", "fit"],
  ["390", "Teléfono · 390", "phone"],
  ["820", "Tableta · 820", "tablet"],
  ["1280", "Escritorio · 1280", "monitor"],
];
const WIDTH_KEY = "pilas.vista.ancho";
const KIND_ICON: Record<Creation["kind"], IconName> = { page: "doc", image: "file", doc: "doc", office: "doc", pdf: "doc" };
const KIND_LABEL: Record<Creation["kind"], string> = { page: "Página", image: "Imagen", doc: "Documento", office: "Office", pdf: "PDF" };
/** Lo que se muestra de un archivo: su ruta completa si vino de la conversación (visor), o la de la tarea. */
const shownPath = (c: Creation) => (c.path ?? c.rel).replace(/\\/g, "/");
const REVEAL = MAC ? "Mostrar en Finder" : "Mostrar en el Explorador";
const OFFICE: Record<string, { label: string; app: string; unit: [string, string] }> = {
  pptx: { label: "Presentación", app: "PowerPoint", unit: ["diapositiva", "diapositivas"] },
  xlsx: { label: "Hoja de cálculo", app: "Excel", unit: ["página", "páginas"] },
  docx: { label: "Word", app: "Word", unit: ["página", "páginas"] },
};
const officeOf = (rel: string) => OFFICE[(/\.([a-z]+)$/i.exec(rel)?.[1] ?? "").toLowerCase()];
const labelOf = (c: Creation) => (c.kind === "office" ? (officeOf(c.rel)?.label ?? "Office") : KIND_LABEL[c.kind]);
type ConsoleError = { msg: string; line: number };

const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
const leafOf = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1);
const dirOf = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/") + 1) : "");

/** Ancho automático: casi la mitad de lo que queda junto al menú. */
function autoWidth(): number {
  const rail = document.querySelector<HTMLElement>(".nav-panel")?.offsetWidth ?? 56;
  return Math.round(Math.max(400, Math.min(760, (window.innerWidth - rail) * 0.42)));
}

/** Un archivo de Office: el Office instalado lo dibuja en páginas (preview.rs › preview_office, con caché).
 *  En macOS sin Office (o si falla), Quick Look: `html` con todo el documento o una página, y `note`. */
export function useOfficePages(runId: string, cur: Creation | undefined) {
  const [st, setSt] = useState<{ key: string; pages?: string[]; html?: string; note?: string; error?: string }>({ key: "" });
  const key = cur?.kind === "office" ? `${runId}|${cur.rel}|${cur.at}` : "";
  useEffect(() => {
    if (!key || !cur) return;
    let off = false;
    setSt({ key });
    previewOffice(runId, cur.rel)
      .then((r) => !off && setSt({ key, pages: r.pages, html: r.html ?? undefined, note: r.note ?? undefined }))
      .catch((e) => !off && setSt({ key, error: String(e) }));
    return () => {
      off = true;
    };
  }, [key]);
  return st.key === key ? st : { key };
}

function FilePath({ rel }: { rel: string }) {
  if (!rel) return <span className="fpath"><b>archivo nuevo</b></span>; // la ruta llega al final (algunos modelos)
  const dir = dirOf(rel);
  return (
    <span className="fpath" title={rel}>
      {dir && <span className="fdir">{dir.split("/").filter(Boolean).slice(-2).join("/")}/</span>}
      <b>{leafOf(rel)}</b>
    </span>
  );
}

export function Preview({ runId, creations, selected, onSelect, onAsk, onClose, modal = false, zoom = null }: {
  runId: string;
  creations: Creation[];
  selected: string | null;
  onSelect: (rel: string | null) => void;
  /** Mandar al modelo (en tu caja de mensaje) lo que la página marca como error. */
  onAsk: (text: string) => void;
  onClose: () => void;
  /** Dentro del visor (modal): sin el borde que ensancha la orilla ni su ancho recordado. */
  modal?: boolean;
  /** Zoom del visor: null = ajustar · 0 = tamaño real · >1 = relativo a ajustar (imágenes y hojas). */
  zoom?: number | null;
}) {
  const cur = creations.find((c) => c.rel === selected) ?? creations[0];
  const [view, setView] = useState<"vista" | "codigo">("vista");
  const [dev, setDev] = useState<Dev>("fit");
  const [menu, setMenu] = useState(false);
  // El menú de creaciones se cierra con un clic afuera.
  useEffect(() => {
    if (!menu) return;
    const off = (e: PointerEvent) => !(e.target as HTMLElement).closest(".pv-pick-wrap") && setMenu(false);
    document.addEventListener("pointerdown", off);
    return () => document.removeEventListener("pointerdown", off);
  }, [menu]);
  const [errors, setErrors] = useState<ConsoleError[]>([]);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const live = cur?.live;
  const url = cur?.rel ? previewUrl(runId, cur.rel, cur.at) : "";
  const office = useOfficePages(runId, cur);
  const app = cur?.kind === "office" ? officeOf(cur.rel) : undefined;

  // El ancho de la orilla: el que dejaste (se recuerda) o el automático. En el visor no hay orilla.
  useEffect(() => {
    if (modal) return;
    const saved = Number(localStorage.getItem(WIDTH_KEY)) || 0;
    setNowWidth(saved || autoWidth());
    return () => setNowWidth(null);
  }, [modal]);

  // Los errores son de la página que se ve; al cambiar de página o de versión se empieza de cero.
  useEffect(() => setErrors([]), [url, live === undefined]);
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (!e.data || !(e.data as { pilasVista?: number }).pilasVista) return;
      if (e.source !== frameRef.current?.contentWindow || live !== undefined) return; // a medias da errores falsos
      const { msg, line } = e.data as ConsoleError;
      setErrors((xs) => (xs.some((x) => x.msg === msg && x.line === line) ? xs : [...xs, { msg, line }]));
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [live]);

  // El texto (pestaña Código, Markdown): lo que llega en vivo o el archivo.
  const [text, setText] = useState("");
  useEffect(() => {
    if (!cur || cur.kind === "image" || cur.kind === "office" || cur.kind === "pdf") return;
    if (live !== undefined) return setText(live);
    if (!url) return setText("");
    let off = false;
    fetch(`${url}${url.includes("?") ? "&" : "?"}raw=1`)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((t) => !off && setText(t))
      .catch(() => !off && setText(""));
    return () => {
      off = true;
    };
  }, [url, live, cur?.kind]);

  // Mientras se escribe, la página a medias se vuelve a pintar a lo más cada ~400 ms.
  const [liveDoc, setLiveDoc] = useState("");
  const lastPaint = useRef(0);
  useEffect(() => {
    if (live === undefined || !cur || cur.kind !== "page") return;
    const wait = Math.max(0, 400 - (Date.now() - lastPaint.current));
    const t = setTimeout(() => {
      lastPaint.current = Date.now();
      setLiveDoc(cur.rel ? withBase(live, runId, cur.rel) : live);
    }, wait);
    return () => clearTimeout(t);
  }, [live, cur?.rel, cur?.kind, runId]);

  // El lienzo: al ancho elegido y, si no cabe, escalado.
  const [box, setBox] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth - 28, h: el.clientHeight - 28 }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [view, cur?.kind]);
  const devW = dev === "fit" ? box.w : Number(dev);
  const k = devW > 0 ? Math.min(1, box.w / devW) : 1;

  // Arrastrar el borde: el ancho del panel (doble clic: el automático).
  const drag = useRef<{ x: number; w: number } | null>(null);
  const onDown = (e: React.PointerEvent) => {
    const panel = (e.currentTarget as HTMLElement).closest(".now-panel") as HTMLElement | null;
    drag.current = { x: e.clientX, w: panel?.offsetWidth ?? autoWidth() };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    document.querySelector(".app")?.classList.add("no-anim", "pv-dragging");
  };
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    setNowWidth(Math.max(360, Math.min(window.innerWidth - 520, drag.current.w + (drag.current.x - e.clientX))));
  };
  const onUp = () => {
    if (!drag.current) return;
    drag.current = null;
    document.querySelector(".app")?.classList.remove("no-anim", "pv-dragging");
    const w = (document.querySelector(".now-panel") as HTMLElement | null)?.offsetWidth;
    if (w) localStorage.setItem(WIDTH_KEY, String(w));
  };
  const resetWidth = () => {
    localStorage.removeItem(WIDTH_KEY);
    setNowWidth(autoWidth());
  };

  const ask = useCallback(() => {
    const e = errors[0];
    if (!e || !cur) return;
    onAsk(`La página ${cur.rel} marca ${errors.length === 1 ? "un error" : `${errors.length} errores`} en la consola: ${e.msg}${e.line ? ` (línea ${e.line})` : ""}${errors.length > 1 ? ` y ${errors.length - 1} más` : ""}. Arréglalo.`);
  }, [errors, cur, onAsk]);
  const lines = useMemo(() => (text ? text.replace(/\n$/, "").split("\n") : []), [text]);

  // El selector de archivo: en la orilla va en el renglón de arriba; en el visor, en la barra de abajo.
  const picker = (
        <span className="pv-pick-wrap">
      <button type="button" className="pv-pick" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)} disabled={creations.length < 2} title={creations.length < 2 ? shownPath(cur) : "Otro archivo de la tarea"}>
        <Icon name={KIND_ICON[cur.kind]} small />
        <FilePath rel={shownPath(cur)} />
        {creations.length > 1 && <Icon name="chev" small className="chev" />}
      </button>
      {menu && (
        <div className="pop-menu below pv-menu" role="menu" onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setMenu(false))}>
          {creations.map((c) => (
            <button
              key={c.rel}
              type="button"
              role="menuitem"
              className={`pv-mi${c.rel === cur.rel ? " is-on" : ""}`}
              onClick={() => {
                onSelect(c.rel === creations[0].rel ? null : c.rel);
                setMenu(false);
              }}
            >
              <span className="pv-mi-k">{labelOf(c)}</span>
              <FilePath rel={shownPath(c)} />
              {c.live !== undefined ? <i className="pv-dot" /> : <span />}
              <span className="pv-mi-t">{hm(c.at)}</span>
            </button>
          ))}
        </div>
      )}
    </span>
  );

  if (!cur) {
    return (
      <div className="pv pv--empty">
        <p>Cuando la tarea cree algo que se pueda ver (una página, un SVG, una imagen, un documento o un archivo de Office), aparece aquí funcionando, mientras se escribe. Lo que menciona en la conversación se abre aquí con un clic en su miniatura.</p>
      </div>
    );
  }

  return (
    <div className="pv" onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), onClose())}>
      {!modal && <div className="pv-resize" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onDoubleClick={resetWidth} title="Arrastra para cambiar el ancho · doble clic: automático" aria-hidden="true" />}
      {/* En el visor no hace falta este renglón: el nombre y el cierre van en su barra; el selector de archivo pasa a la barra de abajo. */}
      {!modal && (
      <div className="pv-head">
        {picker}
        <span className="grow" />
        {cur.kind !== "image" && cur.kind !== "office" && cur.kind !== "pdf" && (
          <span className="pv-seg" role="radiogroup" aria-label="Qué ver">
            {(["vista", "codigo"] as const).map((v) => (
              <button key={v} type="button" role="radio" aria-checked={view === v} onClick={() => setView(v)}>
                {v === "vista" ? "Vista" : "Código"}
              </button>
            ))}
          </span>
        )}
        <IconButton icon="x" label="Cerrar la vista previa (Esc)" onClick={onClose} />
      </div>
      )}
      <div className="pv-bar">
        {modal && picker}
        {modal && cur.kind !== "image" && cur.kind !== "office" && cur.kind !== "pdf" && (
          <span className="pv-seg" role="radiogroup" aria-label="Qué ver">
            {(["vista", "codigo"] as const).map((v) => (
              <button key={v} type="button" role="radio" aria-checked={view === v} onClick={() => setView(v)}>
                {v === "vista" ? "Vista" : "Código"}
              </button>
            ))}
          </span>
        )}
        {view === "vista" && cur.kind === "page" ? (
          <span className="pv-seg" role="radiogroup" aria-label="Ancho del lienzo">
            {DEVS.map(([d, label, icon]) => (
              <button key={d} type="button" role="radio" aria-checked={dev === d} title={label} aria-label={label} onClick={() => setDev(d)}>
                <Icon name={icon} small />
              </button>
            ))}
          </span>
        ) : (
          <span className="pv-hint">
            {cur.kind === "image" || cur.kind === "pdf"
              ? KIND_LABEL[cur.kind]
              : cur.kind === "office"
                ? office.html
                  ? `${labelOf(cur)} · vista de macOS`
                  : office.pages
                    ? `${labelOf(cur)} · ${office.pages.length} ${app?.unit[office.pages.length === 1 ? 0 : 1] ?? "páginas"}`
                    : labelOf(cur)
                : `${lines.length} líneas · ${kb(text.length)}`}
          </span>
        )}
        <span className="grow" />
        <IconButton
          icon="browser"
          label={app ? `Abrir en ${app.app}` : cur.kind === "page" ? "Abrir en el navegador" : "Abrir con la app del sistema"}
          disabled={live !== undefined}
          onClick={() => void previewOpen(runId, cur.rel).catch((e) => notify(String(e), { tone: "error" }))}
        />
        <IconButton icon="folderOpen" label={REVEAL} disabled={live !== undefined || !cur.rel} onClick={() => void previewReveal(runId, cur.rel).catch((e) => notify(String(e), { tone: "error" }))} />
      </div>
      <div className={`pv-stage${view === "codigo" ? " is-code" : ""}${cur.kind !== "page" && cur.kind !== "pdf" ? " is-flow" : ""}`} ref={stageRef}>
        {view === "codigo" ? (
          <pre className="pv-code">
            {lines.map((l, i) => (
              <span key={i} className="ln">
                <i>{i + 1}</i>
                {l || " "}
              </span>
            ))}
            {live !== undefined && <span className="caret" aria-hidden="true" />}
          </pre>
        ) : cur.kind === "page" ? (
          <div className={`pv-frame${dev !== "fit" ? " is-device" : ""}`} style={{ width: devW * k, height: box.h }} data-k={k < 1 ? `${Math.round(k * 100)} %` : ""}>
            <iframe
              ref={frameRef}
              key={live !== undefined ? "vivo" : url}
              title={`Vista previa de ${cur.rel}`}
              sandbox="allow-scripts allow-forms allow-modals"
              {...(live !== undefined ? { srcDoc: liveDoc } : { src: url })}
              style={{ width: devW, height: k ? box.h / k : box.h, transform: k < 1 ? `scale(${k})` : undefined }}
            />
          </div>
        ) : cur.kind === "pdf" ? (
          // El visor de PDF del propio webview (WebView2 / WebKit): sin `sandbox`, que lo bloquea. El
          // protocolo lo entrega como application/pdf con nosniff (no se interpreta como página).
          <iframe className="pv-pdf" title={`PDF ${cur.rel}`} src={url} />
        ) : cur.kind === "office" ? (
          office.html ? (
            // Quick Look (macOS sin Office): su HTML, con su propio JS (las pestañas de las hojas de Excel).
            <div className="pv-ql">
              {office.note && <p className="pv-ql-note">{office.note}</p>}
              <iframe title={`Vista de macOS de ${cur.rel}`} sandbox="allow-scripts" src={previewUrl(runId, office.html)} />
            </div>
          ) : office.pages ? (
            <div className="pv-pages" style={zoom ? { width: `${Math.max(1, zoom) * 100}%`, margin: "0 auto" } : undefined}>
              {office.note && <p className="pv-ql-note">{office.note}</p>}
              {office.pages.map((p, i) => (
                <figure key={p} className="pv-page" style={zoom ? { maxWidth: "none" } : undefined}>
                  <img alt={`${app?.unit[0] ?? "página"} ${i + 1}`} src={previewUrl(runId, p)} loading="lazy" />
                  <figcaption>{i + 1}</figcaption>
                </figure>
              ))}
            </div>
          ) : (
            <p className={`pv-office-wait${office.error ? " is-err" : ""}`}>
              {office.error ?? `Abriendo con ${app?.app ?? "Office"}…`}
            </p>
          )
        ) : cur.kind === "image" ? (
          live !== undefined && /\.svg$/i.test(cur.rel) ? (
            <img className="pv-img" alt={cur.rel} src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(live)}`} />
          ) : (
            <img className="pv-img" alt={cur.rel} src={url} style={zoom === null ? undefined : zoom === 0 ? { maxWidth: "none", width: "auto", margin: "0 auto" } : { maxWidth: "none", width: `${zoom * 100}%`, margin: "0 auto" }} />
          )
        ) : (
          <div className="pv-doc say">
            <Markdown text={text} base={cur.rel ? previewBase(runId, cur.rel) : undefined} />
          </div>
        )}
      </div>
      {(!modal || errors.length > 0 || (cur.kind === "office" && !!office.error)) && (
      <div className="pv-foot">
        {live !== undefined ? (
          <span className="pv-state is-live">
            <i className="pv-dot" />
            Escribiendo… {lines.length} líneas · {kb(live.length)}
          </span>
        ) : cur.kind === "office" && office.error ? (
          <span className="pv-state is-err" title={office.error}>
            <Icon name="alert" small />
            No se pudo abrir
          </span>
        ) : errors.length ? (
          <>
            <span className="pv-state is-err" title={errors.map((e) => e.msg).join("\n")}>
              <Icon name="alert" small />
              {errors.length === 1 ? "1 error" : `${errors.length} errores`} en la consola
            </span>
            <button type="button" className="btn btn--sm" onClick={ask}>
              Pedir que lo arregle
            </button>
          </>
        ) : (
          <span className="pv-state">
            <Icon name="check" small />
            Lista · {hm(cur.at)}
          </span>
        )}
      </div>
      )}
    </div>
  );
}
