/**
 * Un permiso, pegado a la caja (docs/DESIGN.md › Decisión): qué quiere hacer, el comando tal cual y si lo dejas. Está siempre
 * a la vista, sin volver a buscarlo en la conversación; al contestar, ahí queda su renglón.
 *
 * Teclado: con la caja vacía, ⌘Enter permite una vez y Esc dice que no. Con algo escrito, las dos son de lo que escribes. Nada
 * se contesta por accidente: Enter solo nunca lo manda; las teclas valen en la caja, en el comando o sin nada enfocado (en un
 * botón son del botón), sin nada encima; y esperan medio segundo desde que salió o vaciaste la caja, y uno desde que cerraste
 * otra cosa con Esc.
 */
import { useEffect, useLayoutEffect, useRef } from "react";
import type { Dialog } from "../../pi/store";
import { Button, SplitButton, type MenuOption } from "../Button";
import { Icon } from "../icons";
import { busyLayer, isControl } from "../focus";
import { kbd, MAC } from "../keys";
import { useLeave } from "../motion";
import { getPanels } from "../panels";
import { parsePermission, PERM_DENY, PERM_ONCE, PERM_SESSION } from "./permission";
import { useTick } from "./tick";

const GUARD_MS = 500;
/** Hay algo abierto encima: la tecla es suya. */
const covered = () => busyLayer() || !!getPanels().open || !!document.querySelector(".find:not(.se-va), [popover]:popover-open");
/** Lo que contesta esa tecla. */
const answerOf = (e: KeyboardEvent) =>
  e.shiftKey || e.altKey ? null : e.key === "Enter" && (MAC ? e.metaKey : e.ctrlKey) ? PERM_ONCE : e.key === "Escape" && !e.metaKey && !e.ctrlKey ? PERM_DENY : null;

/** Las dos formas de permitir, en la conversación y en Inicio. */
export const allowOptions = (once: () => void, here: () => void): MenuOption[] => [
  { key: "once", label: "Una vez", hint: "Solo este comando", onSelect: once },
  { key: "task", label: "En esta tarea", hint: "Ya no pregunta por lo mismo mientras siga activa", onSelect: here },
];

export function Permit({ d, of, keys, onReply }: { d: Dialog; /** Cuántos hay por contestar. */ of: number; /** Las teclas son del permiso (la caja está vacía). */ keys: boolean; onReply: (id: string, reply: { value: string } | null) => void }) {
  const { what, detail } = parsePermission(d.title ?? "");
  const say = (value: string) => onReply(d.id, { value });
  const now = useRef(say);
  now.current = say;
  useTick(d.timeout !== undefined);
  const left = d.timeout !== undefined ? Math.max(0, Math.ceil((d.at + d.timeout - Date.now()) / 1000)) : undefined;
  useEffect(() => {
    if (left === 0) onReply(d.id, null); // el motor ya lo dio por rechazado: solo se quita
  }, [left, d.id, onReply]);
  const root = useRef<HTMLElement>(null);
  const since = useRef(0);
  useLeave(root);
  useLayoutEffect(() => void (since.current = performance.now()), [d.id, keys]);
  useEffect(() => {
    if (!keys) return;
    /** La última vez que se apretó una de las dos, y si llegó hasta aquí sin que nadie la tomara. */
    let last = { at: -Infinity, free: true }, over = false;
    // Antes que nadie: lo que cierra la búsqueda o tira el dictado no deja pasar su Esc, y otras cosas ya se quitaron al llegar aquí.
    const first = (e: KeyboardEvent) => {
      if (!answerOf(e)) return;
      if (!last.free) since.current = Math.max(since.current, last.at + GUARD_MS);
      last = { at: performance.now(), free: false };
      over = covered();
    };
    const onKey = (e: KeyboardEvent) => {
      const answer = answerOf(e);
      if (!answer || over || e.defaultPrevented || e.repeat) return;
      last.free = true;
      const pane = root.current?.closest(".pane"), t = e.target as HTMLElement;
      if (performance.now() - since.current < GUARD_MS || !pane?.matches(".is-on")) return;
      if (t !== document.body && !(pane.contains(t) && (t.matches(".compose textarea, .permit > .out") || !isControl(t)))) return;
      e.preventDefault();
      now.current(answer);
    };
    window.addEventListener("keydown", first, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", first, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [keys]);
  return (
    <section ref={root} className="surface dec permit" data-need="perm" role="group" aria-label="Permiso">
      <Icon name="lock" small />
      <h3>
        {what.charAt(0).toUpperCase() + what.slice(1)}
        {of > 1 && <small>1 de {of}</small>}
        {left !== undefined && <small title="Si no respondes, se rechaza">{left >= 60 ? `${Math.ceil(left / 60)} min` : `${left} s`}</small>}
      </h3>
      {detail && (
        <pre className="out" tabIndex={0} aria-label="Lo que quiere hacer">
          {detail}
        </pre>
      )}
      <div className="permit-acts">
        <Button onClick={() => say(PERM_DENY)}>
          No permitir
          {keys && <kbd>Esc</kbd>}
        </Button>
        <SplitButton
          label={
            <>
              Permitir
              {keys && <kbd>{kbd("Ctrl Enter")}</kbd>}
            </>
          }
          onClick={() => say(PERM_ONCE)}
          options={allowOptions(() => say(PERM_ONCE), () => say(PERM_SESSION))}
        />
      </div>
    </section>
  );
}
