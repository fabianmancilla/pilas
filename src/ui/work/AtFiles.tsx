/**
 * Mencionar archivos con `@` en una caja de escribir (la de la conversación y la de empezar): al escribirlo sale
 * la lista de la carpeta; ↑ ↓ eligen, Enter o Tab lo ponen, Esc la cierra. El foco nunca sale de la caja.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { projectFiles } from "../../work/api";
import { atQuery, insertAt, leafAt, rankFiles, type AtQuery } from "../../work/at";
import { Icon } from "../icons";
import { leaves } from "../motion";
import { place } from "../place";

/** La lista de cada carpeta, un rato: escribir no la vuelve a pedir, y lo que crea el agente aparece pronto. */
const FRESH = 15_000;
const cache = new Map<string, { at: number; files: Promise<string[]> }>();
function filesOf(cwd: string): Promise<string[]> {
  const had = cache.get(cwd);
  if (had && Date.now() - had.at < FRESH) return had.files;
  const files = projectFiles(cwd).catch(() => [] as string[]);
  cache.set(cwd, { at: Date.now(), files });
  return files;
}

export function useAtFiles({ box, value, onChange, cwd, recent }: {
  box: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (v: string) => void;
  /** Sin carpeta no hay lista. */
  cwd: string | null | undefined;
  /** Los que cambió esta tarea: van primero. */
  recent?: string[];
}): {
  menu: ReactNode;
  /** Para la caja; van junto a los suyos. */
  boxProps: { onSelect: () => void; onBlur: () => void; "aria-controls"?: string; "aria-activedescendant"?: string };
  /** `true`: la tecla era de la lista. */
  onKey: (e: KeyboardEvent) => boolean;
} {
  const id = useId();
  const [at, setAt] = useState<AtQuery | null>(null);
  const [got, setGot] = useState<{ cwd: string; files: string[] } | null>(null);
  const [pick, setPick] = useState(0);
  /** El `@` que cerraste con Esc: no vuelve a abrirse solo. */
  const quit = useRef<number | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const menu = useCallback((el: HTMLDivElement | null) => {
    const gone = leaves((list.current = el));
    return () => ((list.current = null), gone?.());
  }, []);

  const look = () => {
    const el = box.current;
    const q = el && document.activeElement === el && el.selectionStart === el.selectionEnd ? atQuery(el.value, el.selectionStart) : null;
    if (!q || q.from !== quit.current) quit.current = null;
    setAt((old) => (!q || quit.current !== null ? null : old?.from === q.from && old.q === q.q ? old : q));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(look, [value]);

  const open = !!at && !!cwd;
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void filesOf(cwd!).then((files) => alive && setGot((g) => (g?.files === files ? g : { cwd: cwd!, files })));
    return () => {
      alive = false;
    };
  }, [open, cwd, at?.q]);

  const files = got && got.cwd === cwd ? got.files : null;
  const rows = useMemo(() => (open && files ? rankFiles(files, at!.q, recent) : []), [open, files, at?.q, recent]);
  useEffect(() => setPick(0), [at?.q, at?.from]);
  useLayoutEffect(() => {
    if (!list.current) return;
    list.current.removeAttribute("style");
    place(list.current, false);
  }, [rows]);

  // Con una carpeta vacía no hay nada que ofrecer; si nada coincide, se dice.
  const shown = open && !!files?.length;
  const on = Math.min(pick, rows.length - 1);
  // Con llaves: en Chrome nuevo devuelve una promesa, y React la tomaría como función de limpieza.
  useEffect(() => {
    list.current?.querySelector(".is-on")?.scrollIntoView({ block: "nearest" });
  }, [on, rows]);
  const choose = (path: string) => {
    const next = insertAt(value, at!, path);
    setAt(null);
    onChange(next.text);
    requestAnimationFrame(() => {
      box.current?.focus({ preventScroll: true });
      box.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  return {
    boxProps: { onSelect: look, onBlur: () => setAt(null), ...(shown ? { "aria-controls": id, "aria-activedescendant": rows.length ? `${id}-${on}` : undefined } : {}) },
    onKey: (e) => {
      if (!shown || e.nativeEvent.isComposing) return false;
      const plain = !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
      if (e.key === "Escape") {
        quit.current = at!.from;
        setAt(null);
      } else if (rows.length && plain && (e.key === "ArrowDown" || e.key === "ArrowUp")) setPick((on + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
      else if (rows.length && plain && (e.key === "Enter" || e.key === "Tab")) choose(rows[on]);
      else return false;
      e.preventDefault();
      e.stopPropagation();
      return true;
    },
    menu: shown ? (
      <div ref={menu} id={id} className="pop-menu is-list is-start at-menu" role="listbox" aria-label="Archivos de la carpeta">
        {rows.length === 0 && <div className="pop-empty">Ningún archivo con «{at!.q}».</div>}
        {rows.map((path, i) => {
          const folder = path.endsWith("/");
          const leaf = leafAt(path);
          const dir = path.slice(0, path.length - leaf.length - (folder ? 1 : 0)).replace(/\/$/, "");
          return (
            <button key={path} id={`${id}-${i}`} type="button" role="option" tabIndex={-1} aria-selected={i === on} className={i === on ? "is-on" : undefined} onPointerMove={() => setPick(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(path)}>
              <Icon name={folder ? "folder" : "file"} small />
              <b>{leaf}</b>
              {dir && <small>{dir}</small>}
            </button>
          );
        })}
      </div>
    ) : null,
  };
}
