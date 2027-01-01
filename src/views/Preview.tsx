/**
 * Vista previa (docs/UX-VISTA-PREVIA.md, fase 1): lo que crea la tarea, funcionando, junto a la
 * conversación. La página corre en un iframe aislado (sin `allow-same-origin`: no llega a Pilas) y se
 * sirve desde la carpeta de la tarea por `pilas-vista` (preview.rs), cada una en su propio proceso para que
 * trabarse no congele Pilas (SafeFrame.tsx). Mientras el modelo la escribe se pinta lo que va llegando. Sus errores de consola llegan por `postMessage` y se pueden mandar al modelo.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button, IconButton, PopMenu } from "../ui/Button";
import { Segmented, type SegmentedOption } from "../ui/View";
import { Icon, type IconName } from "../ui/icons";
import { rovingKeys, tabStop } from "../ui/roving";
import { notify } from "../ui/toast";
import { Markdown } from "../components/Markdown";
import { previewOffice, previewOpen, previewProbe, previewReveal, previewStat, previewVersions, previewWindow, type PreviewVersion } from "../work/api";
import { MAC } from "../ui/keys";
import { SafeFrame, type FrameState } from "../components/SafeFrame";
import { previewBase, previewUrl, type Creation } from "../ui/work/creations";
import { useMarker } from "../ui/motion";
import { setNowWidth } from "../ui/panels";
import { hm } from "../ui/work/time";
import "./Preview.css";

type Dev = "fit" | "390" | "820" | "1280";
const VIEW_OPTS: SegmentedOption<"vista" | "codigo">[] = [
  { value: "vista", label: "Vista" },
  { value: "codigo", label: "Código" },
];
const DEVS: [Dev, string, IconName][] = [
  ["fit", "Ajustar al panel", "fit"],
  ["390", "Teléfono · 390", "phone"],
  ["820", "Tableta · 820", "tablet"],
  ["1280", "Escritorio · 1280", "monitor"],
];
const WIDTH_KEY = "pilas.vista.ancho";
const KIND_ICON: Record<Creation["kind"], IconName> = { page: "doc", image: "file", doc: "doc", office: "doc", pdf: "doc", video: "play", app: "browser" };
const KIND_LABEL: Record<Creation["kind"], string> = { page: "Página", image: "Imagen", doc: "Documento", office: "Office", pdf: "PDF", video: "Video", app: "App" };
/** Lo que tiene texto (pestaña Código) y versiones en el diario de cambios. */
const TEXTUAL = new Set<Creation["kind"]>(["page", "image", "doc"]);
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
/** Lo que se señaló en la página (el espía de preview.rs lo manda al hacer clic). */
type Picked = { sel: string; tag: string; text: string };

const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
const leafOf = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1);
const dirOf = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/") + 1) : "");

/** Los archivos que caben como pestaña en un renglón de `w` px (letra de 13 px); los demás, en «N más». El que
 *  se ve siempre está. */
function fitTabs(list: Creation[], cur: Creation, w: number): Creation[] {
  const size = (c: Creation) => (leafOf(c.rel) || "archivo nuevo").length * 7.2 + 18;
  let left = w - 64 - size(cur);
  const fit = new Set([cur]);
  for (const c of list) {
    if (c === cur) continue;
    if ((left -= size(c)) < 0) break;
    fit.add(c);
  }
  return list.filter((c) => fit.has(c));
}

/** Ancho automático: la mitad de lo que queda junto al menú. */
function autoWidth(): number {
  const rail = document.querySelector<HTMLElement>(".nav-panel")?.offsetWidth ?? 56;
  return Math.round(Math.max(400, Math.min(860, (window.innerWidth - rail) * 0.5)));
}

/** Un archivo de Office: el Office instalado lo dibuja en páginas (preview.rs › preview_office, con caché).
 *  En macOS sin Office (o si falla), Quick Look: `html` con todo el documento o una página, y `note`.
 *  `stamp`: cambió por fuera (se vuelve a dibujar). */
export function useOfficePages(runId: string, cur: Creation | undefined, stamp: number | null = null) {
  const [st, setSt] = useState<{ key: string; pages?: string[]; html?: string; note?: string; error?: string }>({ key: "" });
  const key = cur?.kind === "office" ? `${runId}|${cur.rel}|${cur.at}|${stamp ?? ""}` : "";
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

/** Fase 2 (docs/UX-VISTA-PREVIA.md §13): el archivo cambió por fuera (un comando, otro programa, tú). Se
 *  mira cada 1.5 s mientras la ventana se ve; `stamp` cambia cuando cambia (para volver a cargarlo) y
 *  `gone` si ya no existe. El primer vistazo solo toma la referencia: abrirlo no lo recarga. */
function useOutsideChange(runId: string, cur: Creation | undefined): { stamp: number | null; gone: boolean } {
  const key = cur?.rel && cur.live === undefined && cur.kind !== "app" ? `${runId}\n${cur.rel}\n${cur.at}` : "";
  const [st, setSt] = useState<{ key: string; stamp: number | null; gone: boolean }>({ key: "", stamp: null, gone: false });
  useEffect(() => {
    if (!key || !cur) return;
    let off = false;
    let base: string | undefined;
    setSt({ key, stamp: null, gone: false });
    const tick = async () => {
      if (document.visibilityState !== "visible") return;
      const s = await previewStat(runId, cur.rel).catch(() => undefined);
      if (off || s === undefined) return;
      if (s === null) return setSt((x) => (x.gone ? x : { ...x, key, gone: true }));
      const sig = `${s.at}:${s.size}`;
      if (base === undefined || base === sig) {
        base = sig;
        return setSt((x) => (x.gone ? { ...x, gone: false } : x));
      }
      base = sig;
      setSt({ key, stamp: s.at, gone: false });
    };
    void tick();
    const t = setInterval(() => void tick(), 1500);
    return () => {
      off = true;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return st.key === key ? st : { stamp: null, gone: false };
}

/** Las versiones del archivo según el diario de cambios (preview.rs › preview_versions). */
function useVersions(runId: string, cur: Creation | undefined, stamp: number | null): PreviewVersion[] {
  const key = cur?.rel && cur.live === undefined && TEXTUAL.has(cur.kind) ? `${runId}\n${cur.rel}\n${cur.at}\n${stamp ?? ""}` : "";
  const [st, setSt] = useState<{ key: string; list: PreviewVersion[] }>({ key: "", list: [] });
  useEffect(() => {
    if (!key || !cur) return;
    let off = false;
    previewVersions(runId, cur.rel)
      .then((list) => !off && setSt({ key, list }))
      .catch(() => !off && setSt({ key, list: [] }));
    return () => {
      off = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return st.key === key ? st.list : [];
}

/** Fase 3: ¿responde la app en su puerto? Se pregunta cada 3 s mientras se ve (`null` = todavía no se sabe). */
function useProbe(cur: Creation | undefined, again: number): boolean | null {
  const port = cur?.kind === "app" && cur.url ? Number(new URL(cur.url).port) : 0;
  const [up, setUp] = useState<{ port: number; up: boolean | null }>({ port: 0, up: null });
  useEffect(() => {
    if (!port) return;
    let off = false;
    setUp({ port, up: null });
    const tick = () => document.visibilityState === "visible" && void previewProbe(port).then((ok) => !off && setUp((x) => (x.port === port && x.up === ok ? x : { port, up: ok })));
    tick();
    const t = setInterval(tick, 3000);
    return () => {
      off = true;
      clearInterval(t);
    };
  }, [port, again]);
  return up.port === port ? up.up : null;
}

/** «v3 · 14:32 · Tienda web» */
function versionLabel(v: PreviewVersion, n: number): string {
  const who = v.current && v.outside ? "cambió por fuera" : v.outside ? "antes de las tareas" : v.title;
  return `v${n} · ${hm(v.at)}${who ? ` · ${who}` : ""}`;
}

/** Un PDF, en el visor del propio webview. En Mac se le entrega desde la ventana (`blob:`): por su dirección
 *  quedaría en otro proceso (vista_macos.rs), donde ese visor no está probado. */
function Pdf({ url, title }: { url: string; title: string }) {
  const [src, setSrc] = useState(MAC ? "" : url);
  useEffect(() => {
    if (!MAC) return setSrc(url);
    let off = false;
    let made = "";
    fetch(url)
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((b) => {
        if (off) return;
        made = URL.createObjectURL(b);
        setSrc(made);
      })
      .catch(() => !off && setSrc(url));
    return () => {
      off = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [url]);
  // Sin `sandbox`, que lo bloquea. El protocolo lo entrega como application/pdf con nosniff (no se
  // interpreta como página).
  return src ? <iframe className="pv-pdf" title={title} src={src} /> : null;
}

/** Un lado de «Comparar»: la versión tal cual (página, imagen, documento o su código). */
function ComparePane({ url, kind, code, label, side }: { url: string; kind: Creation["kind"]; code: boolean; label: string; side: "antes" | "ahora" }) {
  const [text, setText] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  const wantsText = code || kind === "doc";
  useEffect(() => {
    if (!wantsText) return;
    let off = false;
    setText(null);
    fetch(`${url}${url.includes("?") ? "&" : "?"}raw=1`)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((t) => !off && setText(t))
      .catch(() => !off && setText(""));
    return () => {
      off = true;
    };
  }, [url, wantsText]);
  return (
    <section className={`pv-cpane is-${side}`} aria-label={label}>
      <header className="pv-cpane-head">{label}</header>
      <div className={`pv-cpane-body${code ? " is-code" : ""}`}>
        {code ? (
          <pre className="pv-code">
            {(text ?? "").replace(/\n$/, "").split("\n").map((l, i) => (
              <span key={i} className="ln">
                <i>{i + 1}</i>
                {l || " "}
              </span>
            ))}
          </pre>
        ) : kind === "page" ? (
          <SafeFrame key={`${url}#${again}`} title={label} sandbox="allow-scripts allow-forms allow-modals" url={url} onReload={() => setAgain((n) => n + 1)} />
        ) : kind === "image" ? (
          <img className="pv-img" alt={label} src={url} />
        ) : (
          <div className="pv-doc say">
            <Markdown text={text ?? ""} />
          </div>
        )}
      </div>
    </section>
  );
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

export function Preview({ runId, creations, selected, onSelect, onAsk, onAppend, onClose, onBig, modal = false, zoom = null, taskId, standalone = false }: {
  runId: string;
  creations: Creation[];
  selected: string | null;
  onSelect: (rel: string | null) => void;
  /** Mandar al modelo (en tu caja de mensaje) lo que la página marca como error. */
  onAsk: (text: string) => void;
  /** «Señalar»: se SUMA a lo que estés escribiendo (sin él, como `onAsk`). */
  onAppend?: (text: string) => void;
  onClose: () => void;
  /** «En grande»: lo mismo, en el visor. */
  onBig?: () => void;
  /** Dentro del visor (modal): sin el borde que ensancha la orilla ni su ancho recordado. */
  modal?: boolean;
  /** Zoom del visor: null = ajustar · 0 = tamaño real · >1 = relativo a ajustar (imágenes y hojas). */
  zoom?: number | null;
  /** La tarea: con ella, «Ventana aparte» (sus pedidos vuelven a tu mensaje en esa tarea). */
  taskId?: string;
  /** Es la ventana aparte (views/PreviewWindow.tsx): sin el botón de ventana ni Esc para cerrar. */
  standalone?: boolean;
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
  const tabBox = useRef<HTMLDivElement>(null);
  useMarker(tabBox, '[aria-selected="true"]');
  const live = cur?.live;
  // Fase 2: cambios hechos por fuera y versiones del diario (‹ ›, comparar con la anterior).
  const outside = useOutsideChange(runId, cur);
  const versions = useVersions(runId, cur, outside.stamp);
  const [verSel, setVerSel] = useState<string | null>(null);
  const [compare, setCompare] = useState(false);
  useEffect(() => {
    setVerSel(null);
    setCompare(false);
  }, [cur?.rel]);
  const curIdx = versions.findIndex((v) => v.current);
  const found = verSel ? versions.findIndex((v) => v.hash === verSel) : -1;
  const vi = found >= 0 ? found : curIdx >= 0 ? curIdx : versions.length - 1;
  const shownVer = vi >= 0 ? versions[vi] : undefined;
  const oldVer = shownVer && !shownVer.current ? shownVer : undefined;
  const prevVer = vi > 0 ? versions[vi - 1] : undefined;
  const stamp = outside.stamp ?? cur?.at;
  const verUrl = (v: PreviewVersion) => (v.current ? previewUrl(runId, cur?.rel ?? "", stamp) : previewUrl(runId, cur?.rel ?? "", undefined, v.hash));
  const url = cur?.rel && cur.kind !== "app" ? (oldVer ? previewUrl(runId, cur.rel, undefined, oldVer.hash) : previewUrl(runId, cur.rel, stamp)) : "";
  const office = useOfficePages(runId, cur, outside.stamp);
  const app = cur?.kind === "office" ? officeOf(cur.rel) : undefined;
  // Fase 3: una app en localhost (¿responde?; «Recargar» vuelve a pedirla). También vuelve a cargar una página.
  const [again, setAgain] = useState(0);
  // ¿Se trabó lo que se ve? (SafeFrame.tsx).
  const [frame, setFrame] = useState<FrameState>("ok");
  const reload = () => setAgain((n) => n + 1);
  const up = useProbe(cur, again);
  // Fase 4: «Señalar» un elemento de la página y escribir qué cambiar (va a tu mensaje con su selector).
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [what, setWhat] = useState("");
  // Cuántas cosas señalaste que ya van en tu mensaje (se puede seguir señalando).
  const [noted, setNoted] = useState(0);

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
    setPicking(false);
    setPicked(null);
    setWhat("");
  }, [url, view, compare]);
  useEffect(() => setNoted(0), [cur?.rel]);
  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage({ pilasSenalar: picking }, "*");
    if (!picking) return;
    // Esc deja de señalar aunque el foco siga en la barra: antes cerraba Artifacts.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setPicking(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [picking]);
  useEffect(() => {
    const on = (e: MessageEvent) => {
      if (!e.data || !(e.data as { pilasVista?: number }).pilasVista) return;
      if (e.source !== frameRef.current?.contentWindow || live !== undefined) return; // a medias da errores falsos
      const d = e.data as { picked?: Picked; pickEnd?: number };
      if (d.picked) {
        setPicked(d.picked);
        setPicking(false);
        return;
      }
      if (d.pickEnd) return setPicking(false);
      const { msg, line } = e.data as Partial<ConsoleError>;
      if (msg === undefined || line === undefined) return; // los latidos (SafeFrame.tsx)
      setErrors((xs) => (xs.some((x) => x.msg === msg && x.line === line) ? xs : [...xs, { msg, line }]));
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [live]);

  // El texto (pestaña Código, Markdown): lo que llega en vivo o el archivo.
  const [text, setText] = useState("");
  useEffect(() => {
    if (!cur || (cur.kind !== "page" && cur.kind !== "doc")) return;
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
      setLiveDoc(live);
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
    document.querySelector(".app")?.classList.add("pv-dragging");
  };
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current) return;
    setNowWidth(Math.max(360, Math.min(window.innerWidth - 520, drag.current.w + (drag.current.x - e.clientX))));
  };
  const onUp = () => {
    if (!drag.current) return;
    drag.current = null;
    document.querySelector(".app")?.classList.remove("pv-dragging");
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
  const askStuck = () => {
    if (!cur) return;
    onAsk(
      cur.kind === "app"
        ? `La app en ${cur.rel} se trabó: la página dejó de responder. Suele ser un bucle que no termina o un cálculo muy largo en el hilo principal. Encuéntralo y arréglalo.`
        : `La página ${cur.rel} se trabó: dejó de responder. Suele ser un bucle que no termina o un cálculo muy largo en el hilo principal. Encuéntralo y arréglalo.`,
    );
  };
  const lines = useMemo(() => (text ? text.replace(/\n$/, "").split("\n") : []), [text]);

  const pick = (c: Creation) => {
    onSelect(c.rel === creations[0].rel ? null : c.rel);
    setMenu(false);
  };
  const menuItems = (list: Creation[], align: "start" | "end") => (
    <PopMenu
      below
      listbox
      align={align}
      onClose={() => setMenu(false)}
      options={list.map((c) => ({
        key: c.rel,
        icon: KIND_ICON[c.kind],
        label: leafOf(c.rel) || "archivo nuevo",
        hint: [labelOf(c), c.live !== undefined ? "escribiéndose" : hm(c.at)].filter(Boolean).join(" · "),
        selected: c.rel === cur.rel,
        onSelect: () => pick(c),
      }))}
    />
  );
  // Al lado de la conversación, una pestaña por archivo.
  const tabs = modal || !cur ? [] : fitTabs(creations, cur, box.w);
  const rest = creations.filter((c) => !tabs.includes(c));
  // En el visor, el selector de archivo va en la barra.
  const picker = cur && (
        <span className="pv-pick-wrap">
      <button type="button" className="pv-pick" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)} disabled={creations.length < 2} title={creations.length < 2 ? shownPath(cur) : "Otro archivo de la tarea"}>
        <Icon name={KIND_ICON[cur.kind]} small />
        <FilePath rel={shownPath(cur)} />
        {creations.length > 1 && <Icon name="chev" small className="chev" />}
      </button>
      {menu && menuItems(creations, "start")}
    </span>
  );

  if (!cur) {
    return (
      <div className="pv pv--empty">
        <p>Cuando la tarea cree algo que se pueda ver (una página, un SVG, una imagen, un documento, un video o un archivo de Office), o levante una app en localhost, aparece aquí funcionando, mientras se escribe. Lo que menciona en la conversación se abre aquí con un clic en su miniatura.</p>
      </div>
    );
  }

  const codeable = cur.kind === "page" || cur.kind === "doc";
  const sized = (view === "vista" && cur.kind === "page") || cur.kind === "app";
  const canPoint = cur.kind === "page" && view === "vista" && live === undefined && !compare && frame === "ok";
  const officeErr = cur.kind === "office" && !!office.error;
  const point = (e?: { preventDefault(): void }) => {
    e?.preventDefault();
    if (!picked || !what.trim()) return;
    const where = `\`${picked.sel}\`${picked.text ? ` («${picked.text}»)` : ""}`;
    (onAppend ?? onAsk)(`En ${cur.rel}, ${where}: ${what.trim()}`);
    setPicked(null);
    setWhat("");
    setNoted((n) => n + 1);
  };
  const openOutside = () =>
    void (cur.kind === "app" && cur.url ? openUrl(cur.url) : previewOpen(runId, cur.rel)).catch((e) => notify(String(e), { tone: "error" }));
  const toWindow = () =>
    void previewWindow(runId, cur.rel, cur.kind, taskId ?? "", leafOf(cur.rel) || cur.rel)
      .then(onClose)
      .catch((e) => notify(String(e), { tone: "error" }));
  const segView = codeable && <Segmented size="sm" label="Qué ver" value={view} onChange={setView} options={VIEW_OPTS} />;
  const pointBtn = cur.kind === "page" && (
    <Button
      size="sm"
      variant="ghost"
      icon="pin"
      className={picking ? "is-pressed" : undefined}
      aria-pressed={picking}
      disabled={!canPoint}
      title={canPoint ? "Haz clic en algo de la página y escribe qué cambiar: va a tu mensaje con su selector (Esc cancela)" : "Señalar funciona en la Vista de la versión que se ve, cuando terminó de escribirse"}
      onClick={() => {
        setPicked(null);
        setPicking((p) => !p);
      }}
    >
      Señalar
    </Button>
  );
  const showFoot = !modal || standalone || errors.length > 0 || officeErr || !!picked || picking || noted > 0 || !!oldVer || outside.stamp !== null || outside.gone || cur.kind === "app";

  return (
    <div className={`pv${modal ? "" : " pv--side"}`} onKeyDown={(e) => !standalone && e.key === "Escape" && (e.stopPropagation(), onClose())}>
      {!modal && <div className="pv-resize" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onDoubleClick={resetWidth} title="Arrastra para cambiar el ancho · doble clic: automático" aria-hidden="true" />}
      {/* En el visor, el nombre y el cierre van en su barra. */}
      {!modal && (
        <>
          <div className="pv-head">
            <h2>Artifacts</h2>
            <span className="grow" />
            {onBig && (
              <Button size="sm" variant="ghost" title="Verlo en grande" data-grow onClick={onBig}>
                En grande
              </Button>
            )}
            {taskId && live === undefined && (
              <Button size="sm" variant="ghost" title="En su propia ventana (otro monitor, junto al editor)" onClick={toWindow}>
                Ventana aparte
              </Button>
            )}
            <IconButton icon="x" label="Cerrar Artifacts (Esc)" onClick={onClose} />
          </div>
          <div className="pv-tabs">
            <div ref={tabBox} className="pv-tablist" role="tablist" aria-label="Archivos de la conversación" onKeyDown={rovingKeys}>
              <i className="ind" aria-hidden="true" />
              {tabs.map((c) => (
                <button key={c.rel || c.toolId} type="button" role="tab" className="pv-tab" aria-selected={c === cur} tabIndex={tabStop(c === cur)} title={`${labelOf(c)} · ${shownPath(c) || "archivo nuevo"}`} onClick={() => pick(c)}>
                  {leafOf(c.rel) || "archivo nuevo"}
                  {c.live !== undefined && <i className="pv-dot" />}
                </button>
              ))}
            </div>
            {rest.length > 0 && (
              <span className="pv-pick-wrap">
                <button type="button" className="linkbtn" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
                  {rest.length} más
                </button>
                {menu && menuItems(rest, "end")}
              </span>
            )}
          </div>
        </>
      )}
      <div className="pv-bar">
        {modal && creations.length > 1 && picker}
        {segView}
        {sized ? (
          <Segmented size="sm" label="Ancho del lienzo" value={dev} onChange={setDev} options={DEVS.map(([d, label, icon]) => ({ value: d, icon, ariaLabel: label }))} />
        ) : (
          <span className="pv-hint">
            {cur.kind === "image" || cur.kind === "pdf" || cur.kind === "video"
              ? KIND_LABEL[cur.kind]
              : cur.kind === "office"
                ? office.html
                  ? `${labelOf(cur)} · vista de macOS`
                  : office.pages
                    ? `${labelOf(cur)} · ${office.pages.length} ${app?.unit[office.pages.length === 1 ? 0 : 1] ?? "páginas"}`
                    : labelOf(cur)
                : `${lines.length} ${lines.length === 1 ? "línea" : "líneas"} · ${kb(text.length)}`}
          </span>
        )}
        <span className="grow" />
        {versions.length > 1 && (
          <span className="pv-vers" role="group" aria-label="Versiones del archivo">
            <IconButton icon="chevl" label="Versión anterior" disabled={vi <= 0} onClick={() => setVerSel(versions[vi - 1].hash)} />
            <span className={`pv-vers-n${oldVer ? " is-old" : ""}`} title={shownVer ? versionLabel(shownVer, vi + 1) : undefined}>
              v{vi + 1} de {versions.length}
            </span>
            <IconButton icon="chevr" label="Versión siguiente" disabled={vi >= versions.length - 1} onClick={() => setVerSel(versions[vi + 1].current ? null : versions[vi + 1].hash)} />
            <Button size="sm" variant="ghost" className={compare ? "is-pressed" : undefined} aria-pressed={compare} disabled={!prevVer} title={prevVer ? `Lado a lado con v${vi} (${hm(prevVer.at)})` : "Es la primera versión"} onClick={() => setCompare((c) => !c)}>
              Comparar
            </Button>
          </span>
        )}
        {modal && pointBtn}
        {cur.kind === "app" && <IconButton icon="loop" label="Recargar" onClick={reload} />}
        {modal && !standalone && taskId && live === undefined && <IconButton icon="open" label="Abrir en ventana aparte" onClick={toWindow} />}
        <IconButton
          icon="browser"
          label={app ? `Abrir en ${app.app}` : cur.kind === "page" || cur.kind === "app" ? "Abrir en el navegador" : "Abrir con la app del sistema"}
          disabled={live !== undefined}
          onClick={openOutside}
        />
        <IconButton icon="folderOpen" label={REVEAL} disabled={live !== undefined || !cur.rel || cur.kind === "app"} onClick={() => void previewReveal(runId, cur.rel).catch((e) => notify(String(e), { tone: "error" }))} />
      </div>
      <div className={`pv-stage${compare && prevVer ? " is-compare" : view === "codigo" ? " is-code" : ""}${cur.kind !== "page" && cur.kind !== "pdf" && cur.kind !== "app" ? " is-flow" : ""}`} ref={stageRef}>
        {compare && prevVer && shownVer ? (
          <div className="pv-compare">
            <ComparePane url={verUrl(prevVer)} kind={cur.kind} code={view === "codigo"} label={`Antes · ${versionLabel(prevVer, vi)}`} side="antes" />
            <ComparePane url={verUrl(shownVer)} kind={cur.kind} code={view === "codigo"} label={`${shownVer.current ? "Ahora" : "Esta"} · ${versionLabel(shownVer, vi + 1)}`} side="ahora" />
          </div>
        ) : view === "codigo" ? (
          <pre className="pv-code">
            {lines.map((l, i) => (
              <span key={i} className="ln">
                <i>{i + 1}</i>
                {l || " "}
              </span>
            ))}
            {live !== undefined && <span className="caret" aria-hidden="true" />}
          </pre>
        ) : cur.kind === "app" ? (
          up === false ? (
            <div className="pv-app-down">
              <Icon name="alert" />
              <p>
                <b>{cur.rel} no responde.</b> El servidor no está corriendo: se cerró o todavía está arrancando.
              </p>
              <Button size="sm" variant="secondary" icon="loop" onClick={reload}>
                Probar otra vez
              </Button>
            </div>
          ) : (
            <div className={`pv-frame${dev !== "fit" ? " is-device" : ""}`} style={{ width: devW * k, height: box.h }} data-k={k < 1 ? `${Math.round(k * 100)} %` : ""}>
              {/* Una app de verdad (su propio origen en localhost, nunca el de Pilas): con allow-same-origin para
                  que sus llamadas a su servidor funcionen; no llega a Pilas porque es otro origen. */}
              <SafeFrame
                key={`${cur.url}#${again}`}
                app
                title={`App en ${cur.rel}`}
                sandbox="allow-scripts allow-forms allow-modals allow-same-origin"
                url={cur.url ?? ""}
                onState={setFrame}
                onFix={askStuck}
                onReload={reload}
                style={{ width: devW, height: k ? box.h / k : box.h, transform: k < 1 ? `scale(${k})` : undefined }}
              />
            </div>
          )
        ) : cur.kind === "page" ? (
          <div className={`pv-frame${dev !== "fit" ? " is-device" : ""}${picking ? " is-pointing" : ""}`} style={{ width: devW * k, height: box.h }} data-k={k < 1 ? `${Math.round(k * 100)} %` : ""}>
            <SafeFrame
              frameRef={frameRef}
              key={`${live !== undefined ? "vivo" : url}#${again}`}
              title={`Vista previa de ${cur.rel}`}
              sandbox="allow-scripts allow-forms allow-modals"
              onLoad={() => setPicking(false)}
              onState={setFrame}
              onFix={askStuck}
              onReload={reload}
              url={live !== undefined ? previewUrl(runId, cur.rel || "nuevo.html") : url}
              draft={live !== undefined ? liveDoc : undefined}
              style={{ width: devW, height: k ? box.h / k : box.h, transform: k < 1 ? `scale(${k})` : undefined }}
            />
          </div>
        ) : cur.kind === "pdf" ? (
          <Pdf title={`PDF ${cur.rel}`} url={url} />
        ) : cur.kind === "video" ? (
          // Por partes (preview.rs › ranged): se puede adelantar sin leer todo el archivo.
          <video className="pv-video" controls preload="metadata" src={url} aria-label={`Video ${cur.rel}`} />
        ) : cur.kind === "office" ? (
          office.html ? (
            // Quick Look (macOS sin Office): su HTML, con su propio JS (las pestañas de las hojas de Excel).
            <div className="pv-ql">
              {office.note && <p className="pv-ql-note">{office.note}</p>}
              <iframe title={`Vista de macOS de ${cur.rel}`} sandbox="allow-scripts" src={previewUrl(runId, office.html)} />
            </div>
          ) : office.pages ? (
            <div className="pv-pages" style={zoom ? { width: `calc(var(--fit) * ${zoom})`, margin: "0 auto" } : undefined}>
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
            <img className="pv-img" alt={cur.rel} src={url} style={zoom ? { maxWidth: "none", width: `calc(var(--fit) * ${zoom})`, margin: "auto" } : undefined} />
          )
        ) : (
          <div className="pv-doc say">
            <Markdown text={text} base={cur.rel ? previewBase(runId, cur.rel) : undefined} />
          </div>
        )}
      </div>
      {showFoot && (
      <div className="pv-foot">
        {picked ? (
          // Señalar: qué cambiar en lo que elegiste; va a tu mensaje (no se manda solo).
          <form className="pv-point" onSubmit={point} onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setPicked(null))}>
            <Icon name="pin" small />
            <span className="pv-point-what" title={picked.sel}>
              <code>{picked.sel.split(" > ").slice(-2).join(" › ")}</code>
              {picked.text && <span className="pv-point-text">«{picked.text}»</span>}
            </span>
            <input className="well pv-point-in" autoFocus aria-label="Qué cambiar en lo que señalaste" placeholder="Qué cambiar aquí" value={what} onChange={(e) => setWhat(e.target.value)} />
            <Button size="sm" variant="primary" disabled={!what.trim()} title="Se suma a tu mensaje (Enter)" onClick={() => point()}>
              A mi mensaje
            </Button>
            <IconButton icon="x" label="Cancelar (Esc)" onClick={() => setPicked(null)} />
          </form>
        ) : picking ? (
          <span className="pv-state is-live">
            <Icon name="pin" small />
            Haz clic en lo que quieres cambiar · <kbd>Esc</kbd> cancela
          </span>
        ) : frame !== "ok" && view === "vista" && !compare && sized ? (
          <span className={`pv-state${frame === "stuck" ? " is-err" : ""}`}>
            <Icon name={frame === "stuck" ? "alert" : "stop"} small />
            {frame === "stuck" ? "Dejó de responder" : cur.kind === "app" ? "Detenida" : "Detenido"}
          </span>
        ) : live !== undefined ? (
          <span className="pv-state is-live">
            <i className="pv-dot" />
            Escribiendo… {lines.length} {lines.length === 1 ? "línea" : "líneas"} · {kb(live.length)}
          </span>
        ) : cur.kind === "app" ? (
          <span className={`pv-state${up === false ? " is-err" : up ? "" : " is-live"}`}>
            <Icon name={up === false ? "alert" : up ? "check" : "clock"} small />
            {up === null ? `Probando ${cur.rel}…` : up ? `${cur.rel} responde` : `${cur.rel} no responde`}
          </span>
        ) : outside.gone ? (
          <span className="pv-state is-err">
            <Icon name="alert" small />
            Ya no existe: se borró o se movió
          </span>
        ) : officeErr ? (
          <span className="pv-state is-err" title={office.error}>
            <Icon name="alert" small />
            No se pudo abrir
          </span>
        ) : oldVer ? (
          <>
            <span className="pv-state is-old">
              <Icon name="clock" small />
              Viendo {versionLabel(oldVer, vi + 1)}: no es lo que hay ahora
            </span>
            <Button size="sm" variant="secondary" onClick={() => setVerSel(null)}>
              Ver la actual
            </Button>
          </>
        ) : noted > 0 && !errors.length ? (
          <>
            <span className="pv-state">
              <Icon name="check" small />
              {noted === 1 ? "Va en tu mensaje" : `${noted} cosas van en tu mensaje`}: envíalo cuando termines
            </span>
            <Button size="sm" variant="secondary" icon="pin" onClick={() => setPicking(true)}>
              Señalar otra
            </Button>
          </>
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
            {outside.stamp !== null ? `Cambió por fuera · ${hm(outside.stamp)}` : `Lista · ${hm(cur.at)}`}
          </span>
        )}
        {/* Al lado, «Señalar» va aquí (la barra es angosta); en el visor, en la barra. */}
        {!modal && !picked && !picking && !oldVer && !noted && !errors.length && frame === "ok" && pointBtn}
      </div>
      )}
    </div>
  );
}
