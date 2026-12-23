/**
 * Memoria › Cómo lo aprendió (docs/UX-MEMORIA.md §6.3): de dónde salió cada cosa, en orden de tiempo.
 * Retrospectivas (resumen, lecciones, notas que calificó, skills propuestos), importaciones (con
 * «Deshacer») y lo que corregiste tú. En un proyecto, solo lo que toca a ese proyecto.
 */
import { useMemo, useState } from "react";
import { Button, Icon, notify, StateBadge, type StateTone } from "../ui";
import { fmtAgo, toastError } from "../components/ui";
import { Markdown } from "../components/Markdown";
import { navigate } from "../nav";
import { retroNow, skillApply, type SkillCandidate } from "../work/api";
import { memoryImportUndo, retroWhy, type MemImport, type MemOverview, type MemRetro, type RetroFailure } from "../work/memory";
import { useWork } from "../work/store";
import { inScope, KIND_NAME, normKey } from "./Memory";

const VERDICT: Record<string, [StateTone, string]> = {
  useful: ["ok", "ayudó"],
  irrelevant: ["routine", "no venía al caso"],
  wrong: ["fail", "incorrecta"],
};
const LESSON: Record<string, string> = { saved: "Aprendió", updated: "Corrigió", duplicate: "Ya la sabía", similar: "Ya la sabía" };

type Item = { at: number; key: string } & ({ type: "retro"; r: MemRetro } | { type: "import"; i: MemImport });

function dayLabel(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Hoy";
  if (d.toDateString() === y.toDateString()) return "Ayer";
  return d.toLocaleDateString("es-MX", { weekday: "long", day: "numeric", month: "long" });
}

export function LearnedTab({ data, scope, onChanged }: { data: MemOverview; scope: string; onChanged: () => void }) {
  const tasks = useWork((s) => s.tasks);
  const [limit, setLimit] = useState(30);
  const byId = useMemo(() => new Map(data.notes.map((n) => [n.id, n])), [data]);
  const project = useMemo(() => {
    if (scope === "all" || scope === "global" || scope === "trash") return null;
    return data.places.find((p) => normKey(p.key) === normKey(scope)) ?? null;
  }, [data, scope]);

  // Qué notas trajo cada importación (sus eventos «imported»).
  const importNotes = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const e of data.events) if (e.kind === "imported" && typeof e.detail?.import === "string") m.set(e.detail.import, [...(m.get(e.detail.import) ?? []), e.noteId]);
    return m;
  }, [data]);

  const items = useMemo(() => {
    const touches = (ids: Array<string | undefined>) => ids.some((id) => {
      const n = id ? byId.get(id) : undefined;
      return !!n && inScope(n, scope === "trash" ? "all" : scope) ;
    });
    const out: Item[] = [];
    for (const r of data.retros) {
      if (!r.result || r.result.skipped) continue;
      if (scope !== "all") {
        const taskProject = r.task ? tasks[r.task.id]?.projectId : undefined;
        const mine = project?.id && taskProject === project.id;
        const ids = [...(r.result.lessons ?? []).map((l) => l.id), ...(r.result.feedback ?? []).map((f) => f.id)];
        if (!mine && !touches(ids)) continue;
      }
      out.push({ type: "retro", r, at: r.at, key: `r:${r.sessionFile}:${r.at}` });
    }
    for (const i of data.imports) {
      if (scope !== "all" && !touches(importNotes.get(i.id) ?? [])) continue;
      out.push({ type: "import", i, at: i.at, key: `i:${i.id}` });
    }
    return out.sort((a, b) => b.at - a.at);
  }, [data, scope, tasks, project, byId, importNotes]);

  // Lo que corregiste tú en los últimos 90 días (por nota, el más reciente).
  const edits = useMemo(() => {
    const seen = new Set<string>();
    return data.events
      .filter((e) => e.kind === "edited" && e.detail?.by === "user")
      .filter((e) => {
        const n = byId.get(e.noteId);
        if (!n || seen.has(e.noteId) || !inScope(n, scope === "trash" ? "all" : scope)) return false;
        seen.add(e.noteId);
        return true;
      })
      .slice(0, 8);
  }, [data, byId, scope]);

  const shown = items.slice(0, limit);
  let lastDay = "";
  return (
    <div className="mm-scroll scroll">
      <div className="mm-inner">
        <p className="mm-hint">
          Al terminar una conversación, Pilas la revisa: guarda un resumen, aprende lecciones, califica las notas que usó y, si algo se repite, propone un skill.
          {data.skippedRetros > 0 && ` ${data.skippedRetros} ${data.skippedRetros === 1 ? "conversación fue muy corta" : "conversaciones fueron muy cortas"} para revisar.`}
        </p>
        <Failures list={data.retroFailures ?? []} />
        {edits.length > 0 && (
          <section className="mm-sec" aria-labelledby="mm-edits-h">
            <div className="mm-sec-head">
              <h2 id="mm-edits-h">Lo que corregiste</h2>
              <span className="mm-count">{edits.length}</span>
              <span className="rule" />
            </div>
            {edits.map((e) => {
              const n = byId.get(e.noteId)!;
              return (
                <button key={e.id} type="button" className="mm-tl-line" onClick={() => navigate({ kind: "memory", tab: "know", scope, note: n.id })}>
                  <span className="mm-tl-when">{fmtAgo(e.at)}</span>
                  <span className="mm-tl-text">{n.text}</span>
                </button>
              );
            })}
          </section>
        )}
        {items.length === 0 ? (
          <p className="mm-empty">{scope === "all" ? "Todavía no hay conversaciones revisadas ni importaciones." : "Nada de lo aprendido toca a este alcance todavía."}</p>
        ) : (
          <ol className="mm-tl">
            {shown.map((it) => {
              const day = dayLabel(it.at);
              const head = day !== lastDay ? (lastDay = day) : null;
              return (
                <li key={it.key}>
                  {head && <h3 className="mm-tl-day">{head}</h3>}
                  {it.type === "retro" ? (
                    <RetroEntry r={it.r} data={data} projectId={it.r.task ? tasks[it.r.task.id]?.projectId : undefined} onChanged={onChanged} />
                  ) : (
                    <ImportEntry i={it.i} notes={importNotes.get(it.i.id) ?? []} data={data} onChanged={onChanged} />
                  )}
                </li>
              );
            })}
          </ol>
        )}
        {items.length > limit && (
          <button type="button" className="linkbtn mm-more" onClick={() => setLimit((l) => l + 60)}>
            ver más ({items.length - limit})
          </button>
        )}
      </div>
    </div>
  );
}

/** Las que no se pudieron repasar: Pilas las vuelve a intentar sola; aquí se ve por qué y se puede pedir ya. */
function Failures({ list }: { list: RetroFailure[] }) {
  const jobs = useWork((s) => s.retro.jobs);
  if (!list.length) return null;
  return (
    <section className="mm-sec" aria-labelledby="mm-fails-h">
      <div className="mm-sec-head">
        <h2 id="mm-fails-h">Sin repasar</h2>
        <span className="mm-count">{list.length}</span>
        <span className="rule" />
      </div>
      <p className="mm-hint">Pilas lo vuelve a intentar sola.</p>
      {list.map((f) => {
        const job = f.runId ? jobs[f.runId] : undefined;
        return (
          <div key={f.sessionFile} className="mm-fail">
            <div className="mm-fail-what">
              {f.task ? (
                <button type="button" className="linkbtn" onClick={() => navigate({ kind: "task", id: f.task!.id })}>
                  {f.task.title}
                </button>
              ) : (
                <span>Conversación sin tarea</span>
              )}
              <span className="mm-why" title={f.error}>
                No se pudo: {retroWhy(f.error)} · {fmtAgo(f.at)}
                {f.tries > 1 && ` · ${f.tries} intentos`}
              </span>
            </div>
            {f.runId && (
              <Button size="sm" disabled={!!job} onClick={() => void retroNow(f.runId!).catch(toastError)}>
                {job ? (job.state === "running" ? "Repasando…" : "En cola") : "Repasar"}
              </Button>
            )}
          </div>
        );
      })}
    </section>
  );
}

function RetroEntry({ r, data, projectId, onChanged }: { r: MemRetro; data: MemOverview; projectId?: string; onChanged: () => void }) {
  const [full, setFull] = useState(false);
  const res = r.result!;
  const lessons = res.lessons ?? [];
  const feedback = res.feedback ?? [];
  const skills = res.skills ?? [];
  const byId = new Map(data.notes.map((n) => [n.id, n]));
  const open = (id: string) => navigate({ kind: "memory", tab: "know", scope: "all", note: id });
  return (
    <div className="mm-tl-card">
      <div className="mm-tl-head">
        <Icon name="mem" small />
        {r.task ? (
          <button type="button" className="linkbtn" onClick={() => navigate({ kind: "task", id: r.task!.id })}>
            {r.task.title}
          </button>
        ) : (
          <span className="mm-why">Conversación sin tarea</span>
        )}
        <span className="mm-why">
          {new Date(r.at).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" })}
          {res.userTurns !== undefined && ` · ${res.userTurns} turnos`}
          {res.frictions ? ` · ${res.frictions} ${res.frictions === 1 ? "tropiezo" : "tropiezos"}` : ""}
          {res.more && " · le falta una parte"}
        </span>
      </div>
      {res.error ? (
        <p className="mm-error">
          <Icon name="alert" small /> {res.error}
        </p>
      ) : (
        <>
          {res.episode?.text && (
            <button type="button" className={`mm-tl-episode${full ? "" : " is-clamped"}`} onClick={() => setFull((v) => !v)} title={full ? undefined : "Ver completo"}>
              <span>{res.episode.text}</span>
            </button>
          )}
          {lessons.map((l, i) => {
            const n = l.id ? byId.get(l.id) : undefined;
            return (
              <div key={i} className="mm-tl-row">
                <span className="mm-tl-tag">{LESSON[l.status] ?? (l.status.startsWith("reforzada") ? LESSON.similar : l.status)}</span>
                {n ? (
                  <button type="button" className="mm-tl-link" onClick={() => open(n.id)}>
                    {n.text}
                  </button>
                ) : (
                  <span className="mm-tl-gone">{l.text}</span>
                )}
                {n && <span className="mm-why">{KIND_NAME[n.kind]}</span>}
              </div>
            );
          })}
          {feedback.length > 0 && (
            <div className="mm-tl-rated">
              <span className="mm-tl-tag">Calificó</span>
              <span className="mm-tl-rates">
              {feedback.map((f, i) => {
                const n = byId.get(f.id);
                const v = VERDICT[f.verdict] ?? ["routine", f.verdict];
                return (
                  <span key={i} className="mm-tl-rate">
                    <StateBadge tone={v[0]}>{v[1]}</StateBadge>
                    {n ? (
                      <button type="button" className="mm-tl-link" onClick={() => open(n.id)} title={n.text}>
                        {n.text.length > 70 ? `${n.text.slice(0, 70)}…` : n.text}
                      </button>
                    ) : (
                      <span className="mm-tl-gone">una nota que ya no está</span>
                    )}
                  </span>
                );
              })}
              </span>
            </div>
          )}
          {skills.map((c, i) => (
            <SkillDraft key={i} c={c} projectId={projectId} source={r.sessionFile} onApplied={onChanged} />
          ))}
          {!lessons.length && !skills.length && !res.episode && !feedback.length && <p className="mm-hint">Sin nada nuevo que aprender.</p>}
        </>
      )}
    </div>
  );
}

function SkillDraft({ c, projectId, source, onApplied }: { c: SkillCandidate; projectId?: string; source: string; onApplied: () => void }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  const patching = c.action === "patch";
  const apply = async () => {
    try {
      const r = await skillApply(c, c.scope === "project" ? (projectId ?? null) : null, source);
      setDone(true);
      notify(r.action === "patched" ? `Skill «${r.name}» mejorado (respaldo en .trash)` : `Skill «${r.name}» creado: se usa desde la próxima conversación`);
      onApplied();
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <div className="mm-tl-skill">
      <div className="mm-tl-row">
        <span className="mm-tl-tag">{patching ? "Mejorar skill" : "Skill nuevo"}</span>
        <span>
          <strong>{c.name}</strong>: {c.why}
        </span>
      </div>
      {c.body && (
        <div className="mm-row-actions">
          <button type="button" className="linkbtn" onClick={() => setOpen((v) => !v)}>
            {open ? "ocultar borrador" : "ver borrador"}
          </button>
          <Button size="sm" disabled={done || (c.scope === "project" && !projectId)} onClick={() => void apply()} title={c.scope === "project" && !projectId ? "La conversación ya no tiene proyecto" : undefined}>
            {done ? "Aplicado" : patching ? "Aplicar mejora" : "Crear skill"}
          </Button>
        </div>
      )}
      {open && c.body && (
        <div className="mm-tl-draft">
          {c.description && <p className="mm-hint">{c.description}</p>}
          <Markdown text={c.body} />
        </div>
      )}
    </div>
  );
}

const FORMAT: Record<string, string> = { pilas: "paquete de Pilas", markdown: "Markdown", mcp: "memoria MCP", json: "lista JSON", text: "texto" };

function ImportEntry({ i, notes, data, onChanged }: { i: MemImport; notes: string[]; data: MemOverview; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const live = notes.map((id) => data.notes.find((n) => n.id === id)).filter((n) => n && n.state !== "archived");
  const undo = async () => {
    setBusy(true);
    try {
      const r = await memoryImportUndo(i.id);
      onChanged();
      notify(`${r.changed.length} ${r.changed.length === 1 ? "nota" : "notas"} de «${i.title}» a la Papelera`);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mm-tl-card">
      <div className="mm-tl-head">
        <Icon name="download" small />
        <strong>Trajiste «{i.title}»</strong>
        <span className="mm-why">
          {new Date(i.at).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" })} · {FORMAT[i.format] ?? i.format}
          {i.source ? ` · ${i.source}` : ""} · {i.count} {i.count === 1 ? "nota" : "notas"}
        </span>
      </div>
      {live.length > 0 ? (
        <div className="mm-row-actions">
          <button type="button" className="mm-tl-link mm-tl-grow" onClick={() => navigate({ kind: "memory", tab: "know", scope: "all", note: live[0]!.id })}>
            {live.length} {live.length === 1 ? "sigue" : "siguen"} en la memoria
          </button>
          <Button size="sm" variant="ghost" icon="undo" sending={busy} onClick={() => void undo()} title="Manda a la Papelera lo que trajo (30 días para regresarlo)">
            Deshacer
          </Button>
        </div>
      ) : (
        <p className="mm-hint">Ya no queda nada de esta importación (deshecha o archivada).</p>
      )}
    </div>
  );
}
