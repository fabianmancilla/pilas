/**
 * Llevar y traer memoria (docs/UX-MEMORIA.md §15.2 y §15.3), en línea dentro de Memoria (sin modales).
 *
 * Llevar: lo que estás viendo (o lo elegido, o un tema del mapa) → paquete de Pilas, Markdown para
 * otros asistentes (AGENTS.md, CLAUDE.md, ChatGPT, Claude) o JSONL de memoria MCP. Antes de guardar
 * revisa: lo que parece llave se queda fuera, avisa correos y teléfonos y si mezcla proyectos.
 *
 * Traer: un archivo (o soltarlo, o pegar texto) → vista previa con lo nuevo, lo que ya sabe y lo
 * riesgoso → eliges a dónde va cada parte → entra como «nueva» (lo riesgoso, en espera) → Deshacer.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Icon, IconButton, notify, Segmented, Select, StateBadge, glide } from "../ui";
import { cantRead, Empty, useRetry } from "../ui/Empty";
import { usePanel } from "../ui/focus";
import { toastError } from "../components/ui";
import { navigate } from "../nav";
import {
  memoryExport,
  memoryImportApply,
  memoryImportPreview,
  memoryImportUndo,
  memoryReveal,
  type ExportFormat,
  type ExportResult,
  type ImportApplied,
  type ImportPreview,
  type MemOverview,
} from "../work/memory";
import { useDraft } from "../work/drafts";
import { destinations, GLOBAL_NAME, inScope, normKey, scopeName } from "./Memory";
import { errText } from "./localFormat";


const FORMATS: Array<{ value: ExportFormat; label: string; hint: string }> = [
  { value: "pilas", label: "Otra Pilas", hint: "Todo: tipos, etiquetas, alcances y cuánto ayudó cada nota. Se trae con «Traer…»." },
  { value: "markdown", label: "Otros asistentes", hint: "Markdown legible: pégalo en AGENTS.md, CLAUDE.md, las instrucciones de un GPT o la memoria de Claude." },
  { value: "mcp", label: "Memoria MCP", hint: "JSONL del servidor de memoria de MCP (Claude Desktop, Cursor, VS Code…): una entidad por proyecto." },
];

// ─────────────────────────────── Llevar ───────────────────────────────

export function CarryPanel({ data, ids, title: initialTitle, onClose }: { data: MemOverview; ids: string[]; title?: string; onClose: () => void }) {
  const notes = useMemo(() => ids.map((id) => data.notes.find((n) => n.id === id)).filter((n): n is NonNullable<typeof n> => !!n), [data, ids]);
  const scopes = useMemo(() => [...new Set(notes.map((n) => scopeName(n, data)))], [notes, data]);
  const [title, setTitle] = useState(initialTitle ?? (scopes.length === 1 ? `Memoria · ${scopes[0]}` : "Memoria de Pilas"));
  const [format, setFormat] = useState<ExportFormat>("pilas");
  const [anonymize, setAnonymize] = useState(true);
  const [withCore, setWithCore] = useState(false);
  const [include, setInclude] = useState<string[]>([]);
  const [check, setCheck] = useState<ExportResult | null>(null);
  const look = useRetry();
  const [saved, setSaved] = useState<ExportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  usePanel(ref, onClose);
  // Llaves: en Chromium nuevo scrollIntoView devuelve una promesa, y un efecto no puede devolver eso.
  useEffect(() => {
    void ref.current?.scrollIntoView({ block: "nearest", behavior: glide() });
  }, []);
  // Revisión previa (sin escribir nada): qué se queda fuera y qué avisar.
  useEffect(() => {
    let alive = true;
    setSaved(null);
    memoryExport({ ids, format, title, anonymize, include, withCore, dry: true }).then(
      (r) => alive && (setCheck(r), look.setError(null)),
      (e) => alive && (setCheck(null), look.setError(cantRead("qué se llevaría", e))),
    );
    return () => {
      alive = false;
    };
  }, [ids, format, anonymize, include, withCore, title, look.n]);
  const byId = new Map(notes.map((n) => [n.id, n]));
  const save = async (inline: boolean) => {
    setBusy(true);
    try {
      const r = await memoryExport({ ids, format, title, anonymize, include, withCore, inline });
      if (inline && r.content !== undefined) {
        await navigator.clipboard.writeText(r.content);
        notify(`Copiado: ${r.count} ${r.count === 1 ? "nota" : "notas"} listas para pegar`);
      } else {
        setSaved(r);
      }
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  const fmt = FORMATS.find((f) => f.value === format)!;

  return (
    <div className="surface mm-card mm-carry" data-flip="carry" ref={ref} tabIndex={-1} role="region" aria-label="Llevar memoria">
      <div className="mm-card-head">
        <Icon name="upload" small />
        <h3>
          Llevar {notes.length} {notes.length === 1 ? "nota" : "notas"}
        </h3>
        <span className="mm-why">{scopes.join(" · ")}</span>
        <span className="rule" />
        <IconButton icon="x" label="Cerrar" onClick={onClose} />
      </div>
      <div className="mm-carry-grid">
        <label className="mm-field">
          <span>Nombre</span>
          <input className="well" data-first value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Nombre del archivo" />
        </label>
        <div className="mm-field">
          <span>Para</span>
          <Segmented label="Formato" value={format} onChange={setFormat} options={FORMATS.map((f) => ({ value: f.value, label: f.label }))} />
        </div>
      </div>
      <p className="mm-hint">{fmt.hint}</p>
      <div className="mm-opts">
        <label className="mm-opt">
          <input type="checkbox" checked={anonymize} onChange={(e) => setAnonymize(e.target.checked)} />
          Cambiar las rutas de tu usuario por ~
        </label>
        {format !== "mcp" && data.core.text.trim() && (
          <label className="mm-opt">
            <input type="checkbox" checked={withCore} onChange={(e) => setWithCore(e.target.checked)} />
            Incluir lo que siempre va
          </label>
        )}
      </div>
      {check && (check.skipped.length > 0 || check.personal.length > 0 || check.projects > 1) && (
        <div className="mm-checks">
          {check.skipped.map((s) => (
            <div key={s.id} className="mm-check-line is-bad">
              <Icon name="lock" small />
              <span>
                Se queda fuera: <q>{clip(byId.get(s.id)?.text)}</q> parece tener {s.flags.map((f) => f.label).join(", ")}.
              </span>
              <button type="button" className="linkbtn" onClick={() => setInclude((v) => [...v, s.id])}>
                llevarla igual
              </button>
            </div>
          ))}
          {include.length > 0 && (
            <div className="mm-check-line">
              <Icon name="alert" small />
              <span>
                {include.length === 1 ? "Una nota con posible llave va" : `${include.length} notas con posibles llaves van`} porque lo pediste.
              </span>
              <button type="button" className="linkbtn" onClick={() => setInclude([])}>
                dejarlas fuera
              </button>
            </div>
          )}
          {check.personal.length > 0 && (
            <div className="mm-check-line">
              <Icon name="alert" small />
              <span>
                {check.personal.length === 1 ? "Una nota lleva" : `${check.personal.length} notas llevan`} correos o teléfonos: revisa antes de compartir.
              </span>
            </div>
          )}
          {check.projects > 1 && (
            <div className="mm-check-line">
              <Icon name="alert" small />
              <span>Mezcla {check.projects} proyectos: si son de clientes distintos, mejor uno por archivo.</span>
            </div>
          )}
        </div>
      )}
      {saved ? (
        <div className="mm-done">
          <Icon name="check" small />
          <span>
            Guardado en Descargas: <strong>{saved.filename}</strong> ({saved.count} {saved.count === 1 ? "nota" : "notas"})
          </span>
          <span className="rule" />
          <Button size="sm" icon="folder" onClick={() => void memoryReveal(saved.path).catch(toastError)}>
            Mostrar
          </Button>
        </div>
      ) : (
        <div className="mm-row-actions">
          {look.error ? <Empty line error={look.error} onRetry={look.retry} /> : <span className="mm-hint">{check ? `${check.count} de ${notes.length} van` : "Revisando…"}</span>}
          {format === "markdown" && (
            <Button size="sm" icon="copy" disabled={!check?.count || busy} onClick={() => void save(true)}>
              Copiar
            </Button>
          )}
          <Button size="sm" variant="primary" icon="upload" sending={busy} disabled={!check?.count} onClick={() => void save(false)}>
            Guardar en Descargas
          </Button>
        </div>
      )}
    </div>
  );
}

const clip = (t?: string, n = 60) => (!t ? "" : t.length > n ? `${t.slice(0, n)}…` : t);

// ─────────────────────────────── Traer ───────────────────────────────

/** Lo que conviene pedirle a otro asistente para traer su memoria (formato que Pilas reconoce). */
const ASK_OTHER = `Escribe todo lo que recuerdas de mí y de mis proyectos: datos, preferencias, cómo me gusta trabajar, herramientas y correcciones que te he hecho. Una idea por línea, en una lista con viñetas, agrupada con un título por proyecto. Sin comentarios antes ni después.`;

const FORMAT_NAME: Record<string, string> = { pilas: "Paquete de Pilas", mcp: "Memoria MCP", json: "Lista JSON", markdown: "Markdown", text: "Texto" };
const STATUS: Record<string, [Parameters<typeof StateBadge>[0]["tone"], string]> = {
  new: ["ok", "Nueva"],
  known: ["routine", "Ya la sabe"],
  similar: ["review", "Se parece"],
};

export function BringPanel({ data, scope, onClose, onDone }: { data: MemOverview | null; scope: string; onClose: () => void; onDone: () => void }) {
  const [source, setSource] = useState<{ content: string; name?: string } | null>(null);
  const [paste, setPaste] = useDraft("traer");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dest, setDest] = useState<Record<string, string | null>>({});
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [title, setTitle] = useState("");
  const [applied, setApplied] = useState<ImportApplied | null>(null);
  const [drag, setDrag] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  usePanel(ref, onClose);
  // Llaves: en Chromium nuevo scrollIntoView devuelve una promesa, y un efecto no puede devolver eso.
  useEffect(() => {
    void ref.current?.scrollIntoView({ block: "nearest", behavior: glide() });
  }, []);
  const here = scope !== "all" && scope !== "global" && scope !== "trash" ? (data?.places.find((p) => normKey(p.key) === normKey(scope))?.key ?? scope) : null;

  const review = async (content: string, name?: string) => {
    setBusy(true);
    setError(null);
    try {
      const p = await memoryImportPreview(content, name);
      setSource({ content, name });
      setPreview(p);
      setTitle(p.title);
      setChecked(new Set(p.candidates.filter((c) => c.status !== "known").map((c) => c.key)));
      const d: Record<string, string | null> = {};
      for (const s of p.scopes) d[s.id] = s.kind === "global" ? null : (s.suggest ?? here ?? null);
      setDest(d);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const readFile = (f: File) => {
    if (f.size > 5 * 1024 * 1024) {
      setError("Es demasiado grande (más de 5 MB).");
      return;
    }
    f.text().then((t) => void review(t, f.name), (e) => setError(errText(e)));
  };
  const apply = async () => {
    if (!source || !preview) return;
    setBusy(true);
    try {
      const skip = preview.candidates.filter((c) => !checked.has(c.key)).map((c) => c.key);
      const choices: Record<string, "import"> = {};
      for (const c of preview.candidates) if (c.status === "known" && checked.has(c.key)) choices[c.key] = "import";
      const r = await memoryImportApply({ ...source, title, scopes: dest, skip, choices });
      setPaste("");
      setApplied(r);
      onDone();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  const undo = async () => {
    if (!applied) return;
    try {
      const r = await memoryImportUndo(applied.importId);
      notify(`Deshecho: ${r.changed.length} ${r.changed.length === 1 ? "nota" : "notas"} a la Papelera`);
      onDone();
      onClose();
    } catch (e) {
      toastError(e);
    }
  };
  const dests = destinations(data);
  const n = checked.size;
  const risky = preview ? preview.candidates.filter((c) => checked.has(c.key) && c.flags.length).length : 0;

  return (
    <div
      className={`surface mm-card mm-bring${drag ? " is-drag" : ""}`}
      ref={ref}
      tabIndex={-1}
      role="region"
      aria-label="Traer memoria"
      onDragOver={(e) => {
        if (applied) return;
        e.preventDefault();
        setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        const f = e.dataTransfer.files[0];
        if (f && !applied) readFile(f);
      }}
    >
      <div className="mm-card-head">
        <Icon name="download" small />
        <h3>Traer memoria</h3>
        {preview && !applied && (
          <span className="mm-why">
            {FORMAT_NAME[preview.format]}
            {source?.name ? ` · ${source.name}` : ""}
          </span>
        )}
        <span className="rule" />
        {preview && !applied && (
          <button
            type="button"
            className="linkbtn"
            onClick={() => {
              setPreview(null);
              setSource(null);
            }}
          >
            elegir otro
          </button>
        )}
        <IconButton icon="x" label="Cerrar" onClick={onClose} />
      </div>

      {applied ? (
        <>
          <div className="mm-done">
            <Icon name="check" small />
            <span>
              Trajiste {applied.imported} {applied.imported === 1 ? "nota" : "notas"} de «{applied.title}».{" "}
              {applied.pending > 0
                ? `${applied.pending} ${applied.pending === 1 ? "espera" : "esperan"} tu visto bueno en «Por revisar»${applied.imported - applied.pending > 0 ? "; las demás ya se usan y aparecen como nuevas." : "."}`
                : applied.imported === 1
                  ? "Ya se usa y aparece como nueva."
                  : "Ya se usan y aparecen como nuevas."}
            </span>
          </div>
          <div className="mm-row-actions">
            <Button size="sm" variant="ghost" icon="undo" onClick={() => void undo()}>
              Deshacer
            </Button>
            <Button size="sm" variant="primary" onClick={onClose}>
              Listo
            </Button>
          </div>
        </>
      ) : !preview ? (
        <>
          <div className="mm-drop">
            <p>
              Suelta aquí un archivo o{" "}
              <button type="button" className="linkbtn" onClick={() => fileRef.current?.click()}>
                elígelo
              </button>
              : un paquete de otra Pilas, un AGENTS.md o CLAUDE.md, una memoria MCP (.jsonl) o una lista JSON.
            </p>
            <input
              ref={fileRef}
              type="file"
              hidden
              accept=".json,.jsonl,.md,.markdown,.txt,application/json,text/markdown,text/plain"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) readFile(f);
                e.target.value = "";
              }}
            />
          </div>
          <textarea
            className="well mm-textarea"
            data-first
            rows={4}
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
            placeholder="…o pega aquí lo que te dio otro asistente (ChatGPT, Claude, Gemini): una idea por línea."
            aria-label="Pegar memoria"
          />
          <div className="mm-ask">
            <span className="mm-hint">Para sacar la memoria de otro asistente, pídele:</span>
            <q className="mm-ask-q">{ASK_OTHER}</q>
            <button type="button" className="linkbtn" onClick={() => void navigator.clipboard.writeText(ASK_OTHER).then(() => notify("Copiado"))}>
              copiar
            </button>
          </div>
          {error && (
            <p className="mm-error">
              <Icon name="alert" small /> {error}
            </p>
          )}
          <div className="mm-row-actions">
            <Button size="sm" variant="primary" sending={busy} disabled={!paste.trim()} onClick={() => void review(paste, undefined)}>
              Revisar
            </Button>
          </div>
        </>
      ) : (
        <>
          <label className="mm-field">
            <span>Se va a llamar</span>
            <input className="well" value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Nombre de la importación" />
          </label>
          {preview.description && <p className="mm-hint">{preview.description}</p>}
          <p className="mm-summary">
            {preview.counts.total} {preview.counts.total === 1 ? "nota" : "notas"}: {preview.counts.new} {preview.counts.new === 1 ? "nueva" : "nuevas"}
            {preview.counts.known > 0 && ` · ${preview.counts.known} ya las sabe`}
            {preview.counts.similar > 0 && ` · ${preview.counts.similar} ${preview.counts.similar === 1 ? "se parece a otra" : "se parecen a otras"}`}
            {preview.counts.risky > 0 && ` · ${preview.counts.risky} ${preview.counts.risky === 1 ? "esperará" : "esperarán"} tu visto bueno`}
            {preview.errors.includes("max") && " · solo las primeras 2000"}
            {preview.errors.includes("version") && " · viene de una Pilas más nueva"}
          </p>
          {preview.core && (
            <p className="mm-hint">
              Trae también un «siempre presente»; ese no se cambia solo:{" "}
              <button type="button" className="linkbtn" onClick={() => void navigator.clipboard.writeText(preview.core!).then(() => notify("Copiado: pégalo en «Siempre presente» si lo quieres"))}>
                copiarlo
              </button>
            </p>
          )}
          {preview.scopes.map((s) => {
            const items = preview.candidates.filter((c) => c.scope === s.id);
            const on = items.filter((c) => checked.has(c.key)).length;
            return (
              <div key={s.id} className="mm-bring-group">
                <div className="mm-bring-head">
                  <input
                    type="checkbox"
                    checked={on === items.length}
                    ref={(el) => {
                      if (el) el.indeterminate = on > 0 && on < items.length;
                    }}
                    onChange={(e) =>
                      setChecked((v) => {
                        const next = new Set(v);
                        for (const c of items) e.target.checked ? next.add(c.key) : next.delete(c.key);
                        return next;
                      })
                    }
                    aria-label={`Todas de ${s.name}`}
                  />
                  <strong>{s.kind === "global" ? GLOBAL_NAME : s.name}</strong>
                  <span className="mm-why">
                    {on} de {items.length}
                  </span>
                  <span className="rule" />
                  <span className="mm-why">van a</span>
                  <Select
                    size="sm"
                    variant="quiet"
                    ariaLabel={`Destino de ${s.name}`}
                    value={dest[s.id] ?? "*"}
                    onChange={(v) => setDest((d) => ({ ...d, [s.id]: v === "*" ? null : v }))}
                    below
                    options={dests.map((d) => ({ value: d.key ?? "*", label: d.key ? d.name : `${GLOBAL_NAME} (todos los proyectos)`, icon: d.key ? ("folder" as const) : ("tray" as const) }))}
                  />
                </div>
                <div className="mm-bring-list">
                  {items.map((c) => (
                    <label key={c.key} className={`mm-bring-row${checked.has(c.key) ? "" : " is-off"}`}>
                      <input
                        type="checkbox"
                        checked={checked.has(c.key)}
                        onChange={() =>
                          setChecked((v) => {
                            const next = new Set(v);
                            next.has(c.key) ? next.delete(c.key) : next.add(c.key);
                            return next;
                          })
                        }
                      />
                      <span className="mm-bring-text">
                        {c.text}
                        {c.match && c.status !== "new" && (
                          <span className="mm-bring-match">
                            {c.status === "known" ? "Ya sabe: " : "Se parece a: "}
                            <q>{clip(c.match.text, 90)}</q>
                          </span>
                        )}
                        {c.truncated && <span className="mm-bring-match">Es muy larga: se guarda hasta aquí.</span>}
                        {c.flags.length > 0 && (
                          <span className="mm-bring-flag">
                            <Icon name="alert" small /> {c.flags.map((f) => f.label).join(", ")}: esperará tu visto bueno
                          </span>
                        )}
                      </span>
                      <span className="mm-bring-meta">
                        <StateBadge tone={c.flags.length ? "need" : STATUS[c.status][0]}>{c.flags.length ? "Riesgosa" : STATUS[c.status][1]}</StateBadge>
                        <span className="mm-why">{c.kind === "lesson" ? "Lección" : "Dato"}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            );
          })}
          <div className="mm-row-actions">
            <span className="mm-hint">
              Entran como nuevas: se usan desde ya y las ves en «Por revisar».{risky > 0 ? ` ${risky} riesgosa${risky === 1 ? "" : "s"} no se ${risky === 1 ? "usará" : "usarán"} hasta que digas.` : ""}
            </span>
            <Button size="sm" variant="primary" icon="download" sending={busy} disabled={!n} onClick={() => void apply()}>
              Traer {n}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/** Para abrir Traer desde fuera (Ctrl+K, el menú de un proyecto). */
export const openBring = (scope = "all") => navigate({ kind: "memory", tab: "know", scope, bring: true });

export { inScope };
