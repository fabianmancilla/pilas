/**
 * La pila de turnos, a la derecha de la conversación: una barra por turno, tan alta como lo que duró, para
 * ver de un vistazo cuánto llevan y saltar a cualquiera. Es un atajo del ratón; con el teclado se llega a lo
 * mismo por los renglones de la conversación.
 */
import { memo, type PointerEvent } from "react";
import { reducedMotion } from "../motion";
import { shortWithAttachments } from "../../work/attachments";
import { sameDay, span, whenAt } from "./time";
import { barHeight, type TurnSpan } from "./turns";

/** Como bajo una lupa: la barra bajo el cursor crece y las vecinas la acompañan. */
function lens(e: PointerEvent<HTMLDivElement>) {
  const off = e.type === "pointerleave" || reducedMotion();
  for (const b of e.currentTarget.children as HTMLCollectionOf<HTMLElement>) {
    const r = b.getBoundingClientRect();
    const near = off ? 0 : Math.max(0, 1 - Math.abs(e.clientY - (r.top + r.height / 2)) / 46);
    if (near) b.style.setProperty("--l", near.toFixed(2));
    else b.style.removeProperty("--l");
  }
}

export const TurnPile = memo(function TurnPile({ turns, at, onGo }: { turns: TurnSpan[]; /** El que se está leyendo. */ at: string | null; onGo: (id: string) => void }) {
  if (turns.length < 2) return null;
  return (
    <div className={`pile${turns.length > 220 ? " is-huge" : turns.length > 90 ? " is-many" : ""}`} aria-hidden="true" onPointerMove={lens} onPointerLeave={lens}>
      {turns.map((t, i) => {
        const ms = t.end - t.at;
        const day = i > 0 && t.at > 0 && !sameDay(t.at, turns[i - 1].at);
        const said = shortWithAttachments(t.text);
        const when = [`Turno ${t.n}`, t.at > 0 && whenAt(t.at), t.open ? "en curso" : t.at > 0 && span(ms)].filter(Boolean).join(" · ");
        return (
          <button
            key={t.id}
            type="button"
            tabIndex={-1}
            className={`${t.id === at ? "is-at" : ""}${t.open ? " is-live" : ""}${day ? " is-day" : ""}`}
            style={{ flexBasis: barHeight(ms) }}
            title={`${when}\n${said.length > 140 ? `${said.slice(0, 140)}…` : said}`}
            onClick={() => onGo(t.id)}
          />
        );
      })}
    </div>
  );
});
