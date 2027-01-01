/**
 * Buscar en esta conversación (Ctrl+F) y su índice, en el mismo panel: sin escribir nada están todos sus
 * turnos; al escribir, cada lugar donde aparece, bajo su turno. Mientras escribes la conversación no se
 * mueve: te lleva Enter (y cada Enter, a la que sigue) o un clic. Al llevarte se recoge a una línea, para no
 * tapar lo que fuiste a ver; la lista vuelve con las flechas, al escribir o con un clic en la cuenta.
 */
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Item } from "../../pi/store";
import { shortWithAttachments } from "../../work/attachments";
import { IconButton } from "../Button";
import { Icon } from "../icons";
import { useLeave } from "../motion";
import { findIn, firstFrom, MAX_HITS, type Hit } from "./find";
import { span, whenAt } from "./time";
import type { TurnSpan } from "./turns";

const WHO = { me: "Tú", pilas: "Pilas", step: "Paso" } as const;

export function ConvFind({ items, turns, reading, focus, onTurn, onHit, onQuery, onClose }: {
  items: Item[];
  turns: TurnSpan[];
  /** El turno que se está leyendo. */
  reading: string | null;
  /** Cambia cada vez que se pide buscar: vuelve al campo con lo escrito seleccionado. */
  focus: number;
  onTurn: (id: string) => void;
  onHit: (hit: Hit, query: string) => void;
  /** Lo que se busca, para marcarlo en la conversación. */
  onQuery: (query: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const query = useDeferredValue(text).trim();
  const hits = useMemo(() => findIn(items, turns, query), [items, turns, query]);
  // El renglón marcado y si ya te llevó ahí: el primer Enter va al marcado; los demás, al que sigue.
  const [cur, setCur] = useState({ i: 0, went: false });
  const [shown, setList] = useState(true);
  const bar = useRef<HTMLDivElement>(null);
  useLeave(bar);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
    setList(true);
  }, [focus]);
  // Al cambiar lo que buscas, el marcado es el primero desde donde lees; sin buscar, el turno que lees.
  // (No al llegar mensajes nuevos ni al desplazarte: perderías el lugar.)
  useLayoutEffect(() => {
    onQuery(query);
    setCur({ i: query ? firstFrom(hits, turns, reading) : Math.max(0, turns.findIndex((t) => t.id === reading)), went: false });
    setList(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);
  useEffect(() => () => onQuery(""), [onQuery]);

  const count = query ? hits.length : turns.length;
  const at = Math.min(cur.i, Math.max(0, count - 1));
  useLayoutEffect(() => {
    list.current?.querySelector(".is-at")?.scrollIntoView({ block: "nearest" });
  }, [at, query, shown]);

  const go = (i: number) => {
    if (!count) return;
    const n = (i + count) % count;
    setCur({ i: n, went: true });
    setList(false);
    if (query) onHit(hits[n], query);
    else onTurn(turns[n].id);
  };
  const step = (by: 1 | -1) => go(cur.went ? at + by : at);
  const onKey = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "Enter" && e.target === input.current) {
      e.preventDefault();
      step(e.shiftKey ? -1 : 1);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setList(true);
      if (count && shown) setCur({ i: (at + (e.key === "ArrowDown" ? 1 : -1) + count) % count, went: false });
    }
  };

  const row = (i: number) => ({ id: `find-${i}`, role: "option", "aria-selected": i === at, className: `find-row${i === at ? " is-at" : ""}`, onClick: () => go(i) });
  const byId = useMemo(() => new Map(turns.map((t) => [t.id, t])), [turns]);
  const said = (t: TurnSpan) => shortWithAttachments(t.text);
  const total = hits.length >= MAX_HITS ? `${MAX_HITS}+` : hits.length;

  return (
    <div className="find" ref={bar} role="search" aria-label="Buscar en esta conversación" onKeyDown={onKey}>
      <div className="find-top">
        <Icon name="search" small />
        <input
          ref={input}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Buscar en esta conversación"
          aria-label="Buscar en esta conversación"
          role="combobox"
          aria-expanded={shown}
          aria-controls="find-list"
          aria-activedescendant={count ? `find-${at}` : undefined}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="button" className="find-n" aria-expanded={shown} title={shown ? "Recoger la lista" : "Ver la lista"} onClick={() => setList((v) => !v)}>
          <span role="status">{!count ? "Nada" : query ? `${at + 1} de ${total}` : cur.went ? `Turno ${at + 1} de ${count}` : count === 1 ? "1 turno" : `${count} turnos`}</span>
          <Icon name="chev" small />
        </button>
        <span className="find-go">
          <IconButton icon="chev" label="Anterior" kbd="Mayús Enter" disabled={!count} onClick={() => step(-1)} />
          <IconButton icon="chev" label="Siguiente" kbd="Enter" disabled={!count} onClick={() => step(1)} />
        </span>
        <IconButton icon="x" label="Cerrar" kbd="Esc" onClick={onClose} />
      </div>
      <div className={`find-fold${shown ? "" : " is-shut"}`} inert={!shown}>
      <div className="find-list" id="find-list" role="listbox" aria-label={query ? "Dónde aparece" : "Turnos"} ref={list}>
        {!query &&
          turns.map((t, i) => (
            <div key={t.id} {...row(i)}>
              <span className="find-i">{t.n}</span>
              <span className="find-t">{said(t)}</span>
              <span className="find-d">
                {t.at > 0 && whenAt(t.at)}
                {t.open ? <i>en curso</i> : t.at > 0 && t.end > t.at && <i>{span(t.end - t.at)}</i>}
              </span>
            </div>
          ))}
        {query &&
          hits.map((h, i) => {
            const t = h.turnId ? byId.get(h.turnId) : undefined;
            return (
              <div key={`${h.itemId}:${h.nth}`} role="presentation">
                {(i === 0 || hits[i - 1].turnId !== h.turnId) && (
                  <div className="find-turn" role="presentation">
                    {t ? `Turno ${t.n}` : "Al empezar"}
                    {t && t.at > 0 && <span>{whenAt(t.at)}</span>}
                  </div>
                )}
                <div {...row(i)}>
                  <span className="find-i">{WHO[h.who]}</span>
                  <span className="find-t">
                    {h.before}
                    <mark>{h.match}</mark>
                    {h.after}
                  </span>
                </div>
              </div>
            );
          })}
        {query && !hits.length && <p className="find-none">No aparece en lo que escribiste, en lo que Pilas contestó ni en sus pasos.</p>}
      </div>
      </div>
    </div>
  );
}
