/**
 * El turno (docs/DESIGN.md › Conversación): de tu instrucción hasta lo que Pilas entregó. Los últimos se ven
 * completos: una línea quieta arriba (cuándo, cuánto tardó, cuánto trabajó) y, al terminar, la entrega con los
 * archivos que cambió. Los de antes son un renglón (`TurnLine`): qué pediste y cuánto tardó. Un clic en la
 * línea o en el renglón pasa de uno a otro.
 */
import { memo, type ReactNode } from "react";
import { saidShort } from "../../work/said";
import { Icon } from "../icons";
import { span, whenAt, whenRange } from "./time";

export function base(p: string): string {
  const i = p.lastIndexOf("/");
  return i >= 0 ? p.slice(i + 1) : p;
}

export function Turn({
  id,
  n,
  start,
  end,
  steps,
  files,
  proof,
  delivered,
  onOpenResults,
  onFold,
  children,
}: {
  id: string;
  n: number;
  start: number;
  /** Cuándo terminó el turno; `null` si sigue abierto (algo todavía corre o escribe). */
  end: number | null;
  steps: number;
  files: string[];
  proof: Proof;
  delivered: boolean;
  onOpenResults?: () => void;
  onFold: (id: string, open: boolean) => void;
  children: ReactNode;
}) {
  // Sin hora de fin conocida (0 en conversaciones sin marca de tiempo) cuenta como abierto: con `end && …`
  // React pintaba un «0» suelto en la línea y debajo del turno.
  const done = !!end && end > 0;
  return (
    <section className="turn open" data-turn={id}>
      <button type="button" className="turn-cap" onClick={() => onFold(id, false)} aria-expanded="true" title="Dejarlo en un renglón">
        <Icon name="chev" small className="chev" />
        <b>Turno {n}</b>
        {start > 0 && (
          <span>
            {done ? whenRange(start, end!) : whenAt(start)}
          </span>
        )}
        {done && start > 0 && <span>{span(end! - start)}</span>}
        {steps > 0 && <span>{steps === 1 ? "1 paso" : `${steps} pasos`}</span>}
        {files.length > 0 && <span>{`${files.length} archivo${files.length > 1 ? "s" : ""}`}</span>}
        <span className="rule" />
      </button>
      <div className="turn-body">
        {children}
        {done && (steps > 0 || files.length > 0) && <Delivery steps={steps} files={files} proof={proof} delivered={delivered} onOpenResults={onOpenResults} />}
      </div>
    </section>
  );
}

/** Qué se sabe de las pruebas al entregar: si corrieron después del último cambio y cómo salieron. Sale de los pasos, nunca de
 *  lo que dice el modelo. `null`: no cambió archivos, o los cambió alguien más (un subagente) y no se sabe. */
export type Proof = { ok: boolean; passed: number; failed: number } | "untested" | null;
function proofText(p: Exclude<Proof, null>): string {
  if (p === "untested") return "Sin probar desde el último cambio";
  if (!p.ok) return p.failed ? `Después del último cambio ${p.failed === 1 ? "falló 1 prueba" : `fallaron ${p.failed} pruebas`}` : "La última prueba falló";
  return `Probado después del último cambio${p.passed ? `: ${p.passed === 1 ? "1 prueba pasó" : `${p.passed} pruebas pasaron`}` : ""}`;
}

/** Un turno pasado, en un renglón: su número, lo que pediste, cuándo y cuánto tardó. */
export const TurnLine = memo(function TurnLine({ id, n, text, at, ms, onFold }: { id: string; n: number; text: string; /** Cuándo lo pediste; 0 = no se sabe. */ at: number; /** Lo que duró; 0 = no se sabe. */ ms: number; onFold: (id: string, open: boolean) => void }) {
  return (
    <button type="button" className="acta" data-turn={id} aria-expanded="false" aria-label={`Turno ${n}: ${text}`} onClick={() => onFold(id, true)}>
      <span className="acta-n">{n}</span>
      <span className="acta-t">{saidShort(text)}</span>
      <span className="acta-d">
        {at > 0 && whenAt(at)}
        {ms > 0 && <i>{span(ms)}</i>}
      </span>
    </button>
  );
});

/** La entrega: cierra un turno terminado con lo que quedó. Plana: una línea, no otra tarjeta. Si terminó preguntando, falló o la
 *  paraste, no entregó: dice lo que alcanzó a hacer. */
function Delivery({ steps, files, proof, delivered, onOpenResults }: { steps: number; files: string[]; proof: Proof; delivered: boolean; onOpenResults?: () => void }) {
  return (
    <div className="deliver" role="group" aria-label={delivered ? "Entrega" : "Lo que hizo"}>
      {delivered && <Icon name="check" small className="ok" />}
      <span className="lbl">{delivered ? "Entregó" : "Hizo"}</span>
      <span className="sum">{steps > 0 ? (steps === 1 ? "1 paso" : `${steps} pasos`) : ""}</span>
      {files.slice(0, 4).map((f) => (
        <code key={f} title={f}>
          {base(f)}
        </code>
      ))}
      {files.length > 4 && <span className="muted">+{files.length - 4}</span>}
      {onOpenResults && files.length > 0 && (
        <button type="button" className="linkbtn" onClick={onOpenResults}>
          Ver cambios
        </button>
      )}
      {proof && <p className={`proof${proof !== "untested" && !proof.ok ? " is-fail" : ""}`}>{proofText(proof)}</p>}
    </div>
  );
}
