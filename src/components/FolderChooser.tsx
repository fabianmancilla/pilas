/**
 * Elegir una carpeta sin salir de Pilas (F5): las sugeridas (donde trabajaste hace poco) y un explorador
 * del equipo, en línea. Lo usan «Nuevo proyecto» (abrir una que ya tienes, o dónde hacer la nueva) y el
 * proyecto («Cambiar carpeta…»). No decide nada: avisa con `onPick` la ruta elegida.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { listFolders, needsRestart, suggestedFolders, type FolderEntry, type FolderListing } from "../work/api";
import { Button, Empty, Icon, Tag, useRetry } from "../ui";
import "./FolderChooser.css";
import { TRAY } from "../ui/keys";

/** Lo que sirve para decidir: de qué proyecto ya es (o si es la de este) y si es un repositorio. */
export function FolderFacts({ f, here }: { f: Pick<FolderEntry, "git" | "project">; here?: string }) {
  const p = f.project;
  return (
    <>
      {p && (
        <Tag small tone="accent" title={p.id === here ? "Este proyecto ya trabaja aquí" : `La usa el proyecto «${p.name}»`}>
          {p.id === here ? "la de ahora" : `ya es «${p.name}»${p.archived ? " (archivado)" : ""}`}
        </Tag>
      )}
      {f.git && (
        <Tag small icon="branch" title="Repositorio git">
          git
        </Tag>
      )}
    </>
  );
}

/** Zona para soltar una carpeta del Explorador; se resalta mientras arrastras (`.app.is-dropping`). */
export function FolderDropZone({ children }: { children: ReactNode }) {
  return (
    <div className="fc-drop">
      <Icon name="folderOpen" />
      <span>{children}</span>
    </div>
  );
}

const RESTART = `Para elegir carpetas, reinicia Pilas: en ${TRAY}, Salir, y ábrela otra vez.`;

/** El último tramo de una ruta: «C:\Users\usuario\dev» → «dev». */
export const folderLeaf = (path: string) => last(path.split(/[\\/]/).filter(Boolean)) ?? path;

/** La misma carpeta aunque cambien mayúsculas, el tipo de barra o la barra final (Windows). */
export const sameFolder = (a: string, b: string) => folderKey(a) === folderKey(b);
const folderKey = (p: string) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

const last = <T,>(xs: T[]): T | undefined => xs[xs.length - 1];

type View = { kind: "suggested" } | { kind: "dir"; path: string | null };

export function FolderChooser({
  onPick,
  useLabel = (name) => `Usar «${name}»`,
  exploreOnly,
  from = "~",
  here,
  onCancel,
}: {
  /** La carpeta elegida (una sugerida o la abierta en el explorador). */
  onPick: (path: string) => void;
  /** El botón de la carpeta abierta en el explorador. */
  useLabel?: (name: string) => string;
  /** Sin sugeridas: directo al explorador (p. ej. dónde hacer una carpeta nueva). */
  exploreOnly?: boolean;
  /** Dónde abre el explorador; `~` = tu carpeta. */
  from?: string;
  /** El proyecto que elige: su carpeta se marca «la de ahora». */
  here?: string;
  onCancel?: () => void;
}) {
  const [view, setView] = useState<View>(exploreOnly ? { kind: "dir", path: from } : { kind: "suggested" });
  const [suggested, setSuggested] = useState<FolderEntry[] | null>(null);
  const [listing, setListing] = useState<FolderListing | null>(null);
  const { error, setError, n, retry } = useRetry();
  const [loading, setLoading] = useState(false);
  const dirs = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // Entraste a una carpeta desde el teclado o con el ratón: el foco sigue en la lista, no se pierde.
  const keepFocus = useRef(false);

  useEffect(() => {
    if (view.kind !== "suggested" || suggested) return;
    let off = false;
    suggestedFolders()
      .then((s) => !off && setSuggested(s))
      .catch((e) => {
        if (!off) setError(needsRestart(e) ? RESTART : `No pude ver dónde trabajaste: ${String(e).replace(/^Error: /, "")}`);
      });
    return () => {
      off = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, suggested, n]);

  useEffect(() => {
    if (view.kind !== "dir") return;
    let off = false;
    setLoading(true);
    listFolders(view.path)
      .then((l) => {
        if (off) return;
        setListing(l);
        setError(null);
        dirs.current?.scrollTo({ top: 0 });
        if (keepFocus.current) {
          keepFocus.current = false;
          requestAnimationFrame(() => (dirs.current?.querySelector<HTMLElement>(".fc-dir") ?? root.current?.querySelector<HTMLElement>(".fc-acts .btn"))?.focus({ preventScroll: true }));
        }
      })
      .catch((e) => !off && setError(needsRestart(e) ? RESTART : `No pude abrir la carpeta: ${String(e).replace(/^Error: /, "")}`))
      .finally(() => !off && setLoading(false));
    return () => {
      off = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, n]);

  const go = (path: string | null) => {
    keepFocus.current = !!root.current?.contains(document.activeElement);
    setView({ kind: "dir", path });
  };

  if (view.kind === "suggested") {
    return (
      <div ref={root} className="fc">
        {error ? (
          <Empty line error={error} onRetry={retry} />
        ) : suggested === null ? (
          <p className="fc-empty">Buscando dónde trabajaste hace poco…</p>
        ) : suggested.length > 0 ? (
          <div className="fc-sugs" role="group" aria-label="Carpetas sugeridas">
            <h5>Sugeridas</h5>
            {suggested.map((f) => (
              <button key={f.path} type="button" className="fc-sug" onClick={() => onPick(f.path)}>
                <Icon name="folder" />
                <span className="n">{f.name}</span>
                <span className="facts">
                  <FolderFacts f={f} here={here} />
                </span>
                <span className="m">{f.path}</span>
              </button>
            ))}
          </div>
        ) : (
          <p className="fc-empty">Aún no tengo sugerencias: busca la carpeta en tu equipo.</p>
        )}
        <div className="fc-acts left">
          <Button size="sm" icon="folder" onClick={() => go("~")}>
            Elegir otra carpeta…
          </Button>
        </div>
      </div>
    );
  }

  const current = listing?.path ? last(listing.crumbs) : undefined;
  // ↑/↓ entre carpetas; Retroceso sube un nivel.
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const rows = [...(dirs.current?.querySelectorAll<HTMLButtonElement>(".fc-dir") ?? [])];
    const i = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
    } else if (e.key === "Backspace" && listing) {
      e.preventDefault();
      const up = listing.crumbs[listing.crumbs.length - 2];
      go(up ? up.path : null);
    }
  };
  return (
    <div ref={root} className="fc fc-browser" aria-busy={loading || undefined}>
      <nav className="fc-crumbs" aria-label="Dónde estás">
        <button type="button" onClick={() => go(null)}>
          Este equipo
        </button>
        {listing?.crumbs.map((c) => (
          <span key={c.path} className="fc-crumb">
            <span className="sep" aria-hidden="true">
              ›
            </span>
            <button type="button" onClick={() => go(c.path)}>
              {c.name}
            </button>
          </span>
        ))}
      </nav>
      {error && <Empty line error={error} onRetry={retry} />}
      <div ref={dirs} className="fc-dirs" role="group" aria-label={current ? `Carpetas en ${current.name}` : "Este equipo"} onKeyDown={onKey}>
        {listing?.folders.map((f) => (
          <button key={f.path} type="button" className="fc-dir" onClick={() => go(f.path)}>
            <Icon name={f.drive ? "drive" : "folder"} />
            <span className="n">
              {f.name}
              {f.hint && <small>{f.hint}</small>}
            </span>
            <span className="facts">
              <FolderFacts f={f} here={here} />
            </span>
            <Icon name="chevr" small />
          </button>
        ))}
        {listing && !listing.folders.length && <p className="fc-empty">No tiene más carpetas adentro.</p>}
        {!!listing?.more && <p className="fc-empty">Y {listing.more === 1 ? "una carpeta más que no cabe" : `${listing.more} carpetas más que no caben`} aquí.</p>}
      </div>
      <div className="fc-acts">
        {!exploreOnly && (
          <Button variant="ghost" size="sm" onClick={() => setView({ kind: "suggested" })}>
            Volver a sugeridas
          </Button>
        )}
        {exploreOnly && onCancel && (
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Cancelar
          </Button>
        )}
        {current && listing?.path && (
          <Button size="sm" onClick={() => onPick(listing.path!)}>
            {useLabel(current.name)}
          </Button>
        )}
      </div>
    </div>
  );
}
