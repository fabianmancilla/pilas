/**
 * Micrófono de las cajas donde le escribes al agente (docs/DICTADO.md). Va en su propio componente para
 * ponerlo en la barra de acciones de cualquier caja, junto a los demás botones:
 *
 *   <DictadoBoton target={ref} value={text} onChange={setText} />
 *
 * Clic (o Ctrl+Mayús+M; en Mac ⇧⌘M) empieza; otro clic para y transcribe; Esc tira lo grabado o cierra su aviso. El texto
 * entra donde estaba el cursor, sin borrar lo escrito, y no se envía: lo revisas tú.
 */
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button } from "./Button";
import { usePanel } from "./focus";
import { Icon } from "./icons";
import { MAC } from "./keys";
import { leaves, useLeave } from "./motion";
import {
  atajoLabel,
  clock,
  Dictador,
  dictadoCancelar,
  dictadoDescargar,
  dictadoEstado,
  INICIAL,
  insertAt,
  isDictadoKey,
  pickMic,
  webDeps,
  type DictadoEstado,
  type Mic,
  type Vista,
} from "../work/dictado";
import "./dictado.css";

type Box = HTMLTextAreaElement | HTMLInputElement;

// Los micrófonos montados (para el atajo): uno solo escucha el teclado por toda la ventana.
const mics = new Map<number, Mic & { toggle: () => void; cancel: () => void; /** Su aviso está abierto y nada lo tapa. */ told: () => boolean }>();
let nextId = 1;
let keysOn = false;
function installKeys() {
  if (keysOn) return;
  keysOn = true;
  // En captura: Esc mientras graba no debe cerrar el diálogo o la paleta donde está la caja.
  window.addEventListener(
    "keydown",
    (e) => {
      const list = [...mics.values()];
      if (e.key === "Escape") {
        const busy = list.find((m) => m.busy() || m.told());
        if (busy) {
          e.preventDefault();
          e.stopPropagation();
          busy.cancel();
        }
        return;
      }
      if (!isDictadoKey(e, MAC)) return;
      const m = pickMic(list, document.activeElement) as (typeof list)[number] | null;
      if (!m) return;
      e.preventDefault();
      e.stopPropagation();
      m.toggle();
    },
    true,
  );
}

/** El aviso que pregunta algo toma el foco; al cerrarse, regresa a la caja. */
function Ask({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  usePanel(box, onClose);
  useLeave(box);
  return (
    <div ref={box} className="dictado-pop" role="dialog" aria-label="Dictado local" tabIndex={-1}>
      {children}
    </div>
  );
}

export function DictadoBoton({ target, value, onChange, disabled, className }: { target: RefObject<Box | null>; value: string; onChange: (v: string) => void; disabled?: boolean; className?: string }) {
  const [vista, setVista] = useState<Vista>(INICIAL);
  const [estado, setEstado] = useState<DictadoEstado | null>(null);
  const [aviso, setAviso] = useState(false);
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  const focusedAt = useRef(0);
  const touched = useRef(false);
  const root = useRef<HTMLDivElement>(null);

  const insert = (texto: string) => {
    const el = target.current;
    const v = latest.current.value;
    // Sin haber tocado la caja, al final; si no, donde quedó el cursor (lo recuerda aunque pierda el foco).
    const [s, e] = el && touched.current ? [el.selectionStart ?? v.length, el.selectionEnd ?? v.length] : [v.length, v.length];
    const r = insertAt(v, s, e, texto);
    latest.current.onChange(r.value);
    requestAnimationFrame(() => {
      const box = target.current;
      if (!box) return;
      box.focus({ preventScroll: true });
      box.setSelectionRange(r.caret, r.caret);
    });
  };

  const dictador = useRef<Dictador | null>(null);
  // Rust dijo que falta la descarga (alguien borró el modelo): el aviso, con el estado de nuevo.
  const falta = useRef(() => {});
  if (!dictador.current) dictador.current = new Dictador(webDeps(), setVista, (t) => insert(t), () => falta.current(), MAC);

  const refresh = () =>
    dictadoEstado()
      .then((e) => {
        setEstado(e);
        return e;
      })
      .catch(() => null);

  const toggle = async () => {
    const d = dictador.current!;
    if (d.fase === "grabando" || d.fase === "preparando") return void d.stop();
    if (d.fase === "transcribiendo") return;
    d.clear();
    const e = estado?.listo ? estado : await refresh();
    if (!e?.listo) {
      setAviso(true);
      return;
    }
    setAviso(false);
    void d.start();
  };

  falta.current = () => {
    setEstado(null);
    setAviso(true);
    void refresh();
  };

  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  const told = useRef(false);
  told.current = aviso || vista.fase === "error";

  // Registro para el atajo, y la caja: cuándo tuvo el foco.
  useEffect(() => {
    installKeys();
    const id = nextId++;
    mics.set(id, {
      id,
      owns: (el) => !!el && el === target.current,
      busy: () => ["preparando", "grabando", "transcribiendo"].includes(dictador.current!.fase),
      lastFocus: () => focusedAt.current,
      toggle: () => void toggleRef.current(),
      told: () => told.current && (document.activeElement === document.body || document.activeElement === target.current || !!root.current?.contains(document.activeElement)),
      cancel: () => {
        dictador.current!.cancel();
        setAviso(false);
      },
    });
    const el = target.current;
    const onFocus = () => {
      focusedAt.current = performance.now();
      touched.current = true;
    };
    el?.addEventListener("focus", onFocus);
    if (el && document.activeElement === el) onFocus();
    return () => {
      mics.delete(id);
      el?.removeEventListener("focus", onFocus);
      dictador.current?.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  // Mientras baja: el avance cada medio segundo; al terminar, listo para dictar.
  const bajando = estado?.descarga?.estado === "bajando" || estado?.descarga?.estado === "verificando";
  useEffect(() => {
    if (!bajando) return;
    const t = setInterval(() => void refresh(), 500);
    return () => clearInterval(t);
  }, [bajando]);

  const f = vista.fase;
  const on = f === "grabando" || f === "preparando";
  const label = on ? "Parar y escribir lo dictado" : f === "transcribiendo" ? "Transcribiendo…" : "Dictar";
  const d = estado?.descarga;
  return (
    <div ref={root} className={["dictado", className].filter(Boolean).join(" ")} data-fase={f}>
      {on && (
        <span className="dictado-rec" aria-live="polite">
          <span className="dictado-nivel" style={{ transform: `scaleX(${0.08 + vista.nivel * 0.92})` }} />
          <span className="dictado-reloj">{clock(vista.segundos)}</span>
        </span>
      )}
      {f === "transcribiendo" && (
        <span className="dictado-rec" aria-live="polite">
          <span className="spin" />
          <span className="dictado-reloj">Transcribiendo…</span>
        </span>
      )}
      <button
        type="button"
        className={["iconbtn", "cbtn", "dictado-btn", on && "is-on"].filter(Boolean).join(" ")}
        title={label}
        aria-label={label}
        aria-pressed={on}
        data-kbd={on ? "Esc" : atajoLabel(MAC)}
        disabled={disabled || f === "transcribiendo"}
        onMouseDown={(e) => e.preventDefault() /* la caja conserva el foco y el cursor */}
        onClick={() => void toggle()}
      >
        <Icon name="mic" />
      </button>
      {f === "error" && vista.error && (
        <div ref={leaves} className="dictado-pop" role="alert">
          <p>{vista.error}</p>
          <div className="dictado-acc">
            <Button size="sm" variant="ghost" onClick={() => dictador.current!.clear()}>
              Cerrar
            </Button>
          </div>
        </div>
      )}
      {aviso && f !== "error" && (
        <Ask onClose={() => setAviso(false)}>
          {!estado ? (
            <p>Revisando el dictado…</p>
          ) : !estado.disponible ? (
            <>
              <p>El dictado necesita una Mac con Apple Silicon o Windows.</p>
              <div className="dictado-acc">
                <Button size="sm" variant="ghost" onClick={() => setAviso(false)}>
                  Cerrar
                </Button>
              </div>
            </>
          ) : estado.listo ? (
            <>
              <p>Listo para dictar. Pulsa el micrófono o {atajoLabel(MAC)}, habla y vuelve a pulsarlo.</p>
              <div className="dictado-acc">
                <Button size="sm" variant="primary" onClick={() => void toggle()}>
                  Dictar
                </Button>
              </div>
            </>
          ) : bajando && d ? (
            <>
              <p>{d.detalle}</p>
              <div className="dictado-barra" aria-hidden="true">
                <span style={{ transform: `translateX(${d.totalMb ? Math.min(0, (d.hechoMb / d.totalMb - 1) * 100) : -100}%)` }} />
              </div>
              <div className="dictado-acc">
                <span className="muted small">{d.totalMb ? `${d.hechoMb} de ${d.totalMb} MB` : ""}</span>
                <Button size="sm" variant="ghost" onClick={() => void dictadoCancelar().then(refresh)}>
                  Cancelar
                </Button>
              </div>
            </>
          ) : (
            <>
              <p>
                Para dictar, Pilas baja una vez el modelo {estado.modelo} y su motor: <b>{estado.faltaMb} MB</b>. Tu voz se convierte en texto en esta computadora y no sale de ella.
              </p>
              {d && (d.estado === "error" || d.estado === "cancelada") && <p className={d.estado === "error" ? "dictado-err" : "muted"}>{d.detalle}</p>}
              <div className="dictado-acc">
                <Button size="sm" variant="ghost" onClick={() => setAviso(false)}>
                  Ahora no
                </Button>
                <Button size="sm" variant="primary" onClick={() => void dictadoDescargar().then(refresh)}>
                  Descargar
                </Button>
              </div>
            </>
          )}
        </Ask>
      )}
    </div>
  );
}
