/** La hoja de atajos (⌘/ o Ajustes › General): todos, por dónde sirven. La lista vive en shortcuts.ts. */
import { useEffect, useState } from "react";
import { IconButton } from "./Button";
import { Dialog } from "./Dialog";
import { kbd } from "./keys";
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
  return (
    <Dialog label="Atajos de teclado" className="keys-sheet" onClose={onClose}>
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
    </Dialog>
  );
}
