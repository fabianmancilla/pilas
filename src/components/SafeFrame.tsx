/**
 * El marco donde corre un prototipo o una app (docs/UX-VISTA-PREVIA.md §15). Cada uno tiene su propia
 * dirección, y con ella su propio proceso: si se traba, Pilas sigue. Primero carga una página vacía en esa
 * dirección (para anotar su proceso) y luego el prototipo. Mientras se ve, se le pregunta si contesta; si
 * no, se ofrece detenerlo. Al quitarlo se termina su proceso, que trabado seguiría usando la CPU.
 *
 * Quien lo usa lo monta de nuevo (`key`) para volver a cargarlo.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type IframeHTMLAttributes, type RefObject } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Button } from "../ui/Button";
import { previewDraft, previewEnd, previewPulse } from "../work/api";
import { frameUrl, startUrl } from "../ui/work/creations";
import { checkMouse, isStopped, letRun } from "../work/rescue";
import { MAC } from "../ui/keys";
import { BEAT, FrameWatch, GOODBYE, Turns } from "../ui/work/frameWatch";
import "./SafeFrame.css";

export type FrameState = "ok" | "stuck" | "stopped";

/** Cada cuánto se le pregunta al sistema por una app de localhost (no lleva el espía de preview.rs). */
const APP_BEAT = 2000;

/** ¿La ventana tiene el foco? Lo dice el sistema: con el foco dentro de un marco, la página no siempre lo sabe. */
let focused = true;
let watching = false;
function watchFocus() {
  if (watching) return;
  watching = true;
  try {
    const w = getCurrentWindow();
    void w.isFocused().then((f) => (focused = f)).catch(() => undefined);
    void w.onFocusChanged((e) => (focused = e.payload)).catch(() => undefined);
  } catch {
    // Fuera de Tauri (pruebas en un navegador): siempre cuenta.
  }
}
const active = () => focused && document.visibilityState === "visible";

const turns = new Turns();
const newKey = () => `p${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

/** El iframe. Se despide antes de irse (`GOODBYE`): React limpia esto justo antes de quitarlo de la página. */
function Frame({ frameRef, mouse, ...rest }: { frameRef: RefObject<HTMLIFrameElement | null>; mouse: boolean } & IframeHTMLAttributes<HTMLIFrameElement>) {
  useLayoutEffect(() => {
    const el = frameRef.current;
    if (!MAC || !mouse || !el) return;
    el.style.pointerEvents = "";
    return () => {
      el.style.pointerEvents = "none"; // lo que siga del ratón ya es de la ventana
      const until = performance.now() + GOODBYE;
      while (performance.now() < until);
    };
  }, []);
  return <iframe ref={frameRef} {...rest} />;
}

export function SafeFrame({ url, draft, app = false, title, sandbox, style, lazy, hidden, frameRef, onLoad, onState, onFix, onReload }: {
  /** La página (de `previewUrl`) o, con `app`, la dirección de localhost. */
  url: string;
  /** Mientras el modelo la escribe: lo que lleva. `url` es entonces la del archivo. */
  draft?: string;
  app?: boolean;
  title: string;
  sandbox: string;
  style?: CSSProperties;
  /** No carga hasta que se ve. */
  lazy?: boolean;
  /** Miniatura: no se enfoca ni se lee, y si se traba se quita sin preguntar (`onState`). */
  hidden?: boolean;
  frameRef?: RefObject<HTMLIFrameElement | null>;
  onLoad?: () => void;
  onState?: (s: FrameState) => void;
  /** «Pedir que lo arregle». */
  onFix?: () => void;
  onReload?: () => void;
}) {
  const [key] = useState(newKey);
  const own = useRef<HTMLIFrameElement>(null);
  const ref = frameRef ?? own;
  const [ready, setReady] = useState(app);
  const [state, setState] = useState<FrameState>(() => (draft === undefined && !hidden && isStopped(url) ? "stopped" : "ok"));
  const wasStuck = useRef(false);
  const stopped = state === "stopped";
  const prefix = app ? `${new URL(url).origin}/` : startUrl(key).replace(/[^/]*$/, "");

  useEffect(() => {
    onState?.(state); // con llaves: lo que devuelva quien escucha no es una limpieza de React
  }, [state]);

  // Al quitarlo (o detenerlo), fuera su proceso: ya no está en la ventana cuando corre esta limpieza.
  useEffect(() => {
    if (stopped) return;
    return () =>
      void previewEnd(key, wasStuck.current)
        .catch(() => undefined)
        .then(() => (hidden ? undefined : checkMouse(wasStuck.current && draft === undefined ? url : undefined)));
  }, [key, stopped]);

  // Trabado y con el ratón encima, la ventana entera deja de recibir clics (también «Detener»): se rescata sola.
  useEffect(() => {
    if (state !== "stuck") return;
    let off = false;
    const look = () => void checkMouse(draft === undefined ? url : undefined, () => !off);
    look();
    const t = setInterval(look, 2000);
    return () => {
      off = true;
      clearInterval(t);
    };
  }, [state]);

  // Espera a verse (`lazy`) y a su turno (frameWatch.ts › Turns). Una app no: no carga por `pilas-vista`.
  const [src, setSrc] = useState(app ? url : undefined);
  const leave = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (app || stopped) return;
    const ask = () => (leave.current = turns.take(() => setSrc(startUrl(key))));
    let io: IntersectionObserver | undefined;
    if (lazy && ref.current) {
      io = new IntersectionObserver((es) => {
        if (!es.some((e) => e.isIntersecting)) return;
        io?.disconnect();
        ask();
      });
      io.observe(ref.current);
    } else ask();
    return () => {
      io?.disconnect();
      leave.current();
    };
  }, [stopped]);

  // El prototipo entra cuando su proceso ya está anotado. `replace`: sin sumar pasos al historial.
  const go = (to: string) => ref.current?.contentWindow?.location.replace(to);
  const started = useRef(false);
  const loaded = async () => {
    if (app) void previewPulse(key, prefix).catch(() => undefined);
    if (!src) return; // el marco vacío, antes de su turno
    if (app || started.current) {
      leave.current();
      return onLoad?.();
    }
    started.current = true;
    await previewPulse(key, prefix).catch(() => undefined);
    setReady(true);
  };
  useEffect(() => {
    if (ready && !app && draft === undefined) go(frameUrl(url, key));
  }, [ready, url, draft === undefined]);
  const turn = useRef(0);
  useEffect(() => {
    if (!ready || !draft) return;
    const n = ++turn.current;
    void previewDraft(key, draft)
      .then(() => n === turn.current && go(`${frameUrl(url, key).split("?")[0]}?borrador=${key}&n=${n}`))
      .catch(() => undefined);
  }, [ready, draft]);

  // El latido.
  useEffect(() => {
    if (!ready || stopped) return;
    watchFocus();
    const watch = new FrameWatch();
    let off = false; // una respuesta que llega tarde no revive lo que ya se detuvo
    const show = () => {
      if (off) return;
      wasStuck.current = watch.stuck;
      setState(watch.stuck ? (hidden ? "stopped" : "stuck") : "ok");
    };
    if (app) {
      let busy = false;
      const t = setInterval(() => {
        if (busy || !active()) return;
        busy = true;
        void previewPulse(key, prefix)
          .then((p) => {
            if (p === "silent" && active()) watch.stuck = true;
            else if (p === "alive") watch.pong();
            show();
          })
          .catch(() => undefined)
          .finally(() => (busy = false));
      }, APP_BEAT);
      return () => {
        off = true;
        clearInterval(t);
      };
    }
    const on = (e: MessageEvent) => {
      const d = e.data as { pilasVista?: number; pulso?: number; espera?: number } | null;
      if (!d?.pilasVista || e.source !== ref.current?.contentWindow) return;
      if (d.espera !== undefined) watch.wait(d.espera === 1);
      else watch.pong();
      show();
    };
    window.addEventListener("message", on);
    const t = setInterval(() => {
      watch.beat(Date.now(), active());
      show();
      ref.current?.contentWindow?.postMessage({ pilasPulso: 1 }, "*");
    }, BEAT);
    return () => {
      off = true;
      window.removeEventListener("message", on);
      clearInterval(t);
    };
  }, [ready, stopped]);

  const what = app ? "Esta app" : "Este prototipo";
  const fix = onFix && draft === undefined && (
    <Button
      size="sm"
      variant="primary"
      onClick={() => {
        setState("stopped");
        onFix();
      }}
    >
      Pedir que lo arregle
    </Button>
  );
  return (
    <>
      {!stopped && (
        <Frame
          frameRef={ref}
          mouse={!hidden}
          title={title}
          sandbox={sandbox}
          src={src}
          onLoad={() => void loaded()}
          style={style}
          {...(hidden ? { tabIndex: -1, "aria-hidden": true } : {})}
        />
      )}
      {!hidden && state !== "ok" && (
        <div className="sf-stuck" role="alert">
          <div className="sf-card">
            <b>{stopped ? `${what} está ${app ? "detenida" : "detenido"}` : `${what} se trabó`}</b>
            <p>{stopped ? "Ya no usa el procesador." : "Dejó de responder. Pilas sigue funcionando: puedes esperar o detenerlo."}</p>
            <div className="sf-acts">
              {stopped ? (
                onReload && (
                  <Button size="sm" variant="secondary" icon="loop" onClick={() => (letRun(url), onReload())}>
                    Volver a cargar
                  </Button>
                )
              ) : (
                <Button size="sm" variant="secondary" onClick={() => setState("stopped")}>
                  Detener
                </Button>
              )}
              {fix}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
