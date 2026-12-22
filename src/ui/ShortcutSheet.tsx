/** La hoja de atajos (⌘/ o Ajustes › General): todos, por dónde sirven. La lista vive en shortcuts.ts. */
import { useEffect, useRef, useState } from "react";
import { IconButton } from "./Button";
import { kbd } from "./keys";
import { useFogOut } from "./motion";
import { Over } from "./Over";
import { SHORTCUTS } from "./shortcuts";

const OPEN = "pilas:atajos";
export const showShortcuts = () => void window.dispatchEvent(new Event(OPEN));

/** Va una vez, en App: abre y cierra con ⌘/ esté donde esté el foco. */
export function ShortcutHost() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = () => setOpen(true);
    const onKey = (e: KeyboardEvent) => {
      // En un teclado en español «/» es Mayús+7: cuenta la letra, con o sin Mayús.
      if (!(e.ctrlKey || e.metaKey) || e.altKey || (e.key !== "/" && e.key !== "?")) return;
      e.preventDefault();
      setOpen((v) => !v);
    };
    window.addEventListener(OPEN, show);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener(OPEN, show);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
  return open ? <Sheet onClose={() => setOpen(false)} /> : null;
}

function Sheet({ onClose }: { onClose: () => void }) {
  const veil = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useFogOut(veil);
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    box.current?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      back?.focus?.({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <Over>
      <div ref={veil} className="palette-overlay" onMouseDown={onClose}>
        <div ref={box} className="dialog keys-sheet" role="dialog" aria-modal="true" aria-label="Atajos de teclado" tabIndex={-1} onMouseDown={(e) => e.stopPropagation()}>
          <header>
            <h2>Atajos</h2>
            <IconButton icon="x" label="Cerrar" kbd="Esc" onClick={onClose} />
          </header>
          <div className="keys-cols">
            {SHORTCUTS.map((g) => (
              <section key={g.title}>
                <h3>{g.title}</h3>
                <dl>
                  {g.items.map((s) => (
                    <div key={s.what}>
                      <dt>{s.what}</dt>
                      <dd>
                        {s.keys.map((k) => (
                          <kbd key={k}>{kbd(k)}</kbd>
                        ))}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            ))}
          </div>
        </div>
      </div>
    </Over>
  );
}
