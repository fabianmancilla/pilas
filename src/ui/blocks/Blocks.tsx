/**
 * Cómo se ve cada bloque del catálogo (spec.ts) con el sistema de diseño. El modelo no elige colores,
 * tamaños ni íconos: solo el tipo y el contenido.
 */
import type { ReactNode } from "react";
import { Button } from "../Button";
import { Icon, type IconName } from "../icons";
import { notify } from "../toast";
import { CATALOG, parseBlock, type BlockProps, type BlockType, type Segment } from "./spec";
import "./blocks.css";

/** `código` (con botón para copiarlo si `copy`) y **negritas**. */
function Rich({ text, copy }: { text: string; copy?: boolean }) {
  const out: ReactNode[] = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) {
      const c = m[1];
      out.push(
        copy ? (
          <span key={m.index} className="copy">
            <code>{c}</code>
            <button
              type="button"
              className="iconbtn"
              title="Copiar"
              aria-label={`Copiar ${c}`}
              onClick={() => void navigator.clipboard?.writeText(c).then(() => notify("Copiado."))}
            >
              <Icon name="copy" small />
            </button>
          </span>
        ) : (
          <code key={m.index}>{c}</code>
        ),
      );
    } else out.push(<b key={m.index}>{m[2]}</b>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}

function Head({ icon, children }: { icon: IconName; children: ReactNode }) {
  return (
    <div className="blk-head">
      <Icon name={icon} />
      <span className="grow">{children}</span>
    </div>
  );
}

function Result({ p }: { p: BlockProps["resultado"] }) {
  return (
    <div className="blk blk-res">
      <Head icon="check">
        <Rich text={p.title} />
      </Head>
      {p.facts.length > 0 && (
        <ul className="blk-facts">
          {p.facts.map((f, i) => (
            <li key={i}>
              <Rich text={f} />
            </li>
          ))}
        </ul>
      )}
      {p.check && (
        <div className="blk-check">
          <b>Para comprobarlo:</b>
          <span>
            <Rich text={p.check} copy />
          </span>
        </div>
      )}
    </div>
  );
}

/**
 * La pregunta con opciones. Con `onChoose` (la última respuesta, sin contestar) las opciones son botones;
 * con `chosen`, queda «Elegiste …». La recomendada es el botón principal.
 */
function Options({ p, onChoose, chosen }: { p: BlockProps["opciones"]; onChoose?: (label: string) => void; chosen?: string }) {
  if (chosen !== undefined) {
    const match = p.opts.find((o) => o.label.toLowerCase() === chosen.trim().toLowerCase());
    return (
      <div className="blk blk-opt is-answered">
        <Head icon="ask">
          <Rich text={p.q} />
        </Head>
        <div className="chosen">
          <Icon name={match ? "check" : "send"} small />
          <span>
            {match ? "Elegiste" : "Respondiste"} <b>{match ? match.label : chosen.length > 80 ? `${chosen.slice(0, 79)}…` : chosen}</b>
          </span>
        </div>
      </div>
    );
  }
  return (
    <div className="blk blk-opt" data-need={onChoose ? "question" : undefined}>
      <Head icon="ask">
        <Rich text={p.q} />
      </Head>
      <div className="opts">
        {p.opts.map((o) => (
          <div key={o.label} className="opt">
            <Button variant={o.rec ? "primary" : "secondary"} disabled={!onChoose} onClick={() => onChoose?.(o.label)}>
              {o.label}
            </Button>
            {(o.hint || o.rec) && (
              <small>
                <Rich text={o.hint} />
                {o.rec && (
                  <>
                    {o.hint ? " · " : ""}
                    <b>recomendada</b>
                  </>
                )}
              </small>
            )}
          </div>
        ))}
      </div>
      {onChoose && <div className="opt-or">O escribe otra cosa abajo.</div>}
    </div>
  );
}

function Compare({ p }: { p: BlockProps["comparar"] }) {
  const cell = (c: string) =>
    /^(sí|si)$/i.test(c) ? (
      <>
        <Icon name="check" small className="yes" />
        <span className="sr">sí</span>
      </>
    ) : /^no$/i.test(c) ? (
      <>
        <Icon name="x" small className="no" />
        <span className="sr">no</span>
      </>
    ) : (
      <Rich text={c} />
    );
  const rec = (i: number) => (i === p.rec ? "is-rec" : undefined);
  return (
    <div className="blk blk-cmp">
      <Head icon="table">
        <Rich text={p.title} />
      </Head>
      <div className="cmp-wrap">
        <table className="cmp">
          <thead>
            <tr>
              {p.head.map((h, i) =>
                i === 0 ? (
                  <th key={i} />
                ) : (
                  <th key={i} className={rec(i)}>
                    <Rich text={h} />
                    {i === p.rec && <span className="rec-tag">Recomendada</span>}
                  </th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {p.rows.map((r, j) => (
              <tr key={j}>
                {p.head.map((_, i) =>
                  i === 0 ? (
                    <th key={i}>
                      <Rich text={r[0] ?? ""} />
                    </th>
                  ) : (
                    <td key={i} className={rec(i)}>
                      {cell(r[i] ?? "")}
                    </td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {p.why && p.rec !== null && (
        <div className="why-rec">
          <b>{p.head[p.rec]}:</b> <Rich text={p.why} />
        </div>
      )}
    </div>
  );
}

function Note({ p }: { p: BlockProps["aviso"] }) {
  // Una o dos frases; si el modelo puso viñetas, se respetan.
  const lines = p.text.split("\n").map((l) => l.trim()).filter(Boolean);
  const bullets = lines.length > 1 && lines.every((l) => /^[-•*]\s+/.test(l));
  return (
    <div className={`note-blk tone-${p.tone}`} role="note">
      <Icon name={p.tone === "nota" ? "info" : p.tone === "error" ? "fail" : "alert"} />
      {bullets ? (
        <ul>
          {lines.map((l, i) => (
            <li key={i}>
              <Rich text={l.replace(/^[-•*]\s+/, "")} />
            </li>
          ))}
        </ul>
      ) : (
        <div>
          {lines.map((l, i) => (
            <p key={i}>
              <Rich text={l} />
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

function Steps({ p }: { p: BlockProps["pasos"] }) {
  return (
    <div className="blk blk-steps">
      <Head icon="list">
        <Rich text={p.title} />
      </Head>
      <ol className="blk-todo">
        {p.steps.map((s, i) => (
          <li key={i}>
            <span>
              <Rich text={s} copy />
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Data({ p }: { p: BlockProps["datos"] }) {
  return (
    <div className="blk blk-data">
      {p.title && (
        <Head icon="data">
          <Rich text={p.title} />
        </Head>
      )}
      <div className="kv">
        {p.kv.map((x) => (
          <div key={x.k}>
            <span>{x.k}</span>
            <b>
              <Rich text={x.v} />
            </b>
          </div>
        ))}
      </div>
    </div>
  );
}

const ICON: Record<BlockType, IconName> = { resultado: "check", opciones: "ask", comparar: "table", aviso: "alert", pasos: "list", datos: "data" };

/**
 * Un bloque del texto del modelo. Llegando (sin cerrar): lo que ya valida se pinta y, si aún no, el
 * esqueleto de su tarjeta. Cerrado y sin validar: su texto, tal cual.
 */
export function Block({ seg, onChoose, chosen }: { seg: Extract<Segment, { kind: "block" }>; onChoose?: (label: string) => void; chosen?: string }) {
  const parsed = parseBlock(seg);
  if (!seg.closed) {
    const type = seg.type as BlockType;
    return (
      <div className="blk is-arriving">
        <Head icon={ICON[type] ?? "doc"}>{parsed && "title" in parsed.props && parsed.props.title ? <Rich text={parsed.props.title} /> : (CATALOG[type]?.label ?? "…")}</Head>
        <div className="writing" />
      </div>
    );
  }
  if (!parsed) return <p className="blk-raw">{seg.lines.join("\n").trim() || seg.title}</p>;
  switch (parsed.type) {
    case "resultado":
      return <Result p={parsed.props} />;
    case "opciones":
      return <Options p={parsed.props} onChoose={onChoose} chosen={chosen} />;
    case "comparar":
      return <Compare p={parsed.props} />;
    case "aviso":
      return <Note p={parsed.props} />;
    case "pasos":
      return <Steps p={parsed.props} />;
    case "datos":
      return <Data p={parsed.props} />;
  }
}
