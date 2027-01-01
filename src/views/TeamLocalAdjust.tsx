/** «Ajustar a mano» un modelo local: en su página, sin ventana encima; cada opción con lo que se
 * midió al lado (local_adjust.rs arma las opciones; aquí solo se elige). */
import { useState } from "react";
import { Button, Icon, rovingKeys, Select, tabStop } from "../ui";
import { notify } from "../ui/toast";
import { localAdjust, type LocalAdjusted, type LocalEditor } from "../work/api";
import { ctxLabel, errText, gb, tps } from "./localFormat";

export function saved(name: string, r: LocalAdjusted) {
  notify(r.aplica === "al_terminar" ? `Guardado: ${name} cambia cuando termine «${r.tarea ?? "la tarea que lo usa"}»` : `Guardado: la próxima tarea con ${name} ya lo usa así`);
}

const TEXT: Record<string, string> = {
  referencia: "la referencia",
  identico: "mismo texto",
  empate: "mismo texto salvo casi empates",
  cambia: "escribe distinto",
};

const THINK_LABEL: Record<string, string> = {
  qwen: "formato Qwen",
  enable_thinking: "enable_thinking",
  reasoning_effort: "reasoning_effort",
  ninguno: "no razona",
};

const num = (x: number | null) => (x == null ? "" : String(x));

/** Avisos de lo elegido, contra lo medido. */
export function adjustWarnings(ed: LocalEditor, ctx: number, acc: string): string[] {
  const c = ed.contextos.find((x) => x.tokens === ctx);
  const a = ed.aceleraciones.find((x) => x.clave === acc);
  const measured = ed.contextos.filter((x) => x.estado === "medido").map((x) => x.tokens);
  const warns: string[] = [];
  if (c?.estado === "no_cabe") warns.push(`Con ${ctxLabel(ctx)} no cabía al medirlo (pedía ${c.memoriaMb ? gb(c.memoriaMb) : "más de lo que hay"}): el modelo puede no cargar.`);
  else if (c?.estado === "sin_medir" && measured.length && ctx > Math.max(...measured)) warns.push(`${ctxLabel(ctx)} no se midió: si no cabe en la GPU, el modelo no carga y la tarea lo dice.`);
  if (a?.texto === "cambia") warns.push(`${a.nombre} escribe distinto que sin acelerar: puede bajar la calidad.`);
  else if (a && !a.texto) warns.push(`${a.nombre} no se midió con este modelo.`);
  return warns;
}

export function AdjustCard({ name, id, contexto, ed, own, onClose }: { name: string; id: string; contexto: number; ed: LocalEditor; /** Corre en Splash o en Strata: su aceleración no se elige y no hay argumentos de llama-server. */ own: string | null; onClose: (changed: boolean) => void }) {
  const [ctx, setCtx] = useState(contexto);
  const [acc, setAcc] = useState(ed.aceleracion);
  const [samp, setSamp] = useState<Record<string, string>>(() => Object.fromEntries(ed.muestreo.map((s) => [s.clave, num(s.valor)])));
  const [think, setThink] = useState(ed.pensamiento);
  const [others, setOthers] = useState(ed.otros);
  const [err, setErr] = useState<{ where: "otros" | "todo"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const changed =
    ctx !== contexto || acc !== ed.aceleracion || think !== ed.pensamiento || others.trim() !== ed.otros.trim() || ed.muestreo.some((s) => (samp[s.clave] ?? "").trim() !== num(s.valor));
  const warns = adjustWarnings(own ? { ...ed, aceleraciones: [] } : ed, ctx, acc);

  async function save() {
    setErr(null);
    const muestreo: Record<string, number | null> = {};
    for (const s of ed.muestreo) {
      const t = (samp[s.clave] ?? "").trim().replace(",", ".");
      const n = t === "" ? null : Number(t);
      if (n != null && !Number.isFinite(n)) {
        setErr({ where: "todo", text: `${s.etiqueta}: «${t}» no es un número` });
        return;
      }
      muestreo[s.clave] = n;
    }
    setBusy(true);
    try {
      saved(name, await localAdjust(id, { contexto: ctx, aceleracion: acc, muestreo, pensamiento: think, otros: others }));
      onClose(true);
    } catch (e) {
      const text = errText(e);
      setErr({ where: text.startsWith("línea") ? "otros" : "todo", text });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="team-group">
      <div className="team-ghead">
        <Icon name="gear" />
        <h2 className="team-gtitle">Ajustar a mano</h2>
        <span className="rule" />
        <span className="team-side">{ed.medidoCon ? `lo medido era ${ed.medidoCon}` : "al lado de cada opción, lo que se midió"}</span>
      </div>
      <div className="surface team-card lm-adj">
        <div className="form-field">
          <div className="ag-lbl">
            <label>Contexto</label>
            {ed.contextoMax && <span>aprendió con {ctxLabel(ed.contextoMax)}</span>}
          </div>
          <div className="lm-ctx" role="radiogroup" onKeyDown={rovingKeys} aria-label="Contexto">
            {ed.contextos.map((o) => (
              <button key={o.tokens} type="button" role="radio" aria-checked={ctx === o.tokens} tabIndex={tabStop(ctx === o.tokens)} className={o.estado === "no_cabe" ? "no" : ""} onClick={() => setCtx(o.tokens)}>
                <b>{ctxLabel(o.tokens)}</b>
                <small>{o.estado === "no_cabe" ? "no cabe" : o.memoriaMb ? gb(o.memoriaMb) : "sin medir"}</small>
              </button>
            ))}
          </div>
        </div>

        {!own && <div className="form-field">
          <div className="ag-lbl">
            <label>Aceleración</label>
            <span>comparada con escribir sin acelerar</span>
          </div>
          <div className="ag-caps lm-accs" role="radiogroup" onKeyDown={rovingKeys} aria-label="Aceleración">
            {ed.aceleraciones.map((o) => (
              <button key={o.clave} type="button" role="radio" className="surface ag-cap" aria-checked={acc === o.clave} tabIndex={tabStop(acc === o.clave)} onClick={() => setAcc(o.clave)}>
                <span className="dot" />
                <b>
                  {o.nombre}
                  {o.clave === ed.aceleracion && <em> · la de ahora</em>}
                </b>
                <small className={o.texto === "cambia" ? "lm-err" : ""}>{[o.escribe ? tps(o.escribe) : null, o.texto ? (TEXT[o.texto] ?? o.texto) : "sin medir"].filter(Boolean).join(" · ")}</small>
              </button>
            ))}
          </div>
        </div>}

        <div className="form-field">
          <div className="ag-lbl">
            <label>Muestreo</label>
            <span>vacío = lo que pida la tarea (o el de {own ?? "llama.cpp"})</span>
          </div>
          <div className="lm-samp">
            {ed.muestreo.map((s) => (
              <div key={s.clave} className="form-field">
                <label htmlFor={`s-${s.clave}`}>{s.etiqueta}</label>
                <input className="well" id={`s-${s.clave}`} inputMode="decimal" placeholder="sin fijar" value={samp[s.clave] ?? ""} onChange={(e) => setSamp({ ...samp, [s.clave]: e.target.value })} />
                {s.recomendado != null && String(s.recomendado) !== (samp[s.clave] ?? "").trim() && (
                  <button type="button" className="linkbtn lm-rec" onClick={() => setSamp({ ...samp, [s.clave]: String(s.recomendado) })} title="Lo que trae el archivo (general.sampling)">
                    el archivo dice {s.recomendado}
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>

        <div className="ag-two">
          <div className="form-field">
            <label htmlFor="f-think">Razonamiento</label>
            <Select
              id="f-think"
              variant="button"
              className="team-model"
              ariaLabel="Razonamiento"
              value={think}
              onChange={setThink}
              options={[
                { value: "auto", label: `Como dice su plantilla (${THINK_LABEL[ed.plantilla] ?? ed.plantilla})` },
                { value: "ninguno", label: "Sin razonamiento aparte" },
                ...(["qwen", "enable_thinking", "reasoning_effort"] as const).map((t) => ({ value: t, label: `Forzar ${THINK_LABEL[t]}` })),
              ]}
            />
            <span className="ag-hint">Cómo le pide Pilas que razone cuando la tarea lo pide.</span>
          </div>
          {!own && <div className="form-field">
            <label htmlFor="f-others">Otros argumentos de llama-server</label>
            <textarea className="well ag-area lm-mono" id="f-others" rows={2} spellCheck={false} placeholder="cache-reuse = 256" value={others} onChange={(e) => setOthers(e.target.value)} />
            {err?.where === "otros" ? <span className="ag-hint lm-err">{err.text}</span> : <span className="ag-hint">Uno por línea, «clave = valor». Contexto, archivos y puerto los pone Pilas.</span>}
          </div>}
        </div>

        {(warns.length > 0 || err?.where === "todo") && (
          <div className="lm-warns" role="status">
            {warns.map((w) => (
              <p key={w}>
                <Icon name="alert" /> {w}
              </p>
            ))}
            {err?.where === "todo" && <p className="lm-err">{err.text}</p>}
          </div>
        )}
        <div className="acts">
          <Button variant="ghost" onClick={() => onClose(false)}>
            Cancelar
          </Button>
          <Button variant="primary" disabled={!changed || busy} onClick={() => void save()}>
            {busy ? "Guardando…" : "Guardar"}
          </Button>
        </div>
      </div>
    </div>
  );
}
