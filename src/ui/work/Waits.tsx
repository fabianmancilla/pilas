/**
 * Lo que escribiste mientras trabaja y todavía no lee (docs/UX-CONVERSACION.md §8): un renglón por mensaje, pegado a la caja.
 * «Su siguiente pausa» es el fin del paso en que va (Claude Code) o el del turno (Codex y los modelos de Pi).
 * Se ve qué espera, y se puede adelantar, corregir o quitar.
 */
import { useRef } from "react";
import { shortWithAttachments } from "../../work/attachments";
import { Button, IconButton } from "../Button";
import { Icon } from "../icons";
import { useFlip } from "../motion";

export function Waits({ texts, disabled, onNow, onEdit, onDrop }: { texts: string[]; disabled?: boolean; onNow: (i: number) => void; onEdit: (i: number) => void; onDrop: (i: number) => void }) {
  const box = useRef<HTMLUListElement>(null);
  useFlip(box, [texts.join("\n")], { own: true });
  if (!texts.length) return null;
  // Dos iguales son dos: cuenta cuál es.
  const keyOf = (t: string, i: number) => `${texts.slice(0, i).filter((x) => x === t).length}:${t}`;
  return (
    <ul ref={box} className="waits" aria-label="Lo que falta que lea">
      {texts.map((t, i) => (
        <li key={keyOf(t, i)} data-flip={keyOf(t, i)}>
          <Icon name="clock" small />
          <span className="t">{shortWithAttachments(t)}</span>
          <small>{i ? "después" : "lo lee en su siguiente pausa"}</small>
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => onNow(i)} title="Deja lo que está haciendo, lee esto y sigue">
            Que lo lea ya
          </Button>
          <IconButton icon="edit" label="Corregirlo en la caja" disabled={disabled} onClick={() => onEdit(i)} />
          <IconButton icon="x" label="Quitarlo" disabled={disabled} onClick={() => onDrop(i)} />
        </li>
      ))}
    </ul>
  );
}
