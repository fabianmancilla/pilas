/**
 * Notas y skills (F1.13): lo que Pilas recuerda y sabe hacer, leído del disco por Rust (sin depender
 * de que haya un proceso de Pi vivo). Proyecto › Notas y skills muestra lo del proyecto; Ajustes, lo
 * global. Olvidar una nota, borrar un skill (con respaldo) y aplicar un borrador de la retrospectiva.
 */
import { Icon } from "../ui/icons";
import { rovingKeys, tabStop } from "../ui";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import { Markdown } from "../components/Markdown";
import { KIND_LABEL } from "../components/chat";
import { Section, fmtAgo, toast, toastError } from "../components/ui";
import { navigate } from "../nav";
import {
  knowledgeProject,
  memoryForget,
  skillApply,
  skillDelete,
  type Knowledge,
  type NoteView,
  type Project,
  type RetroView,
  type SkillCandidate,
  type SkillInfo,
} from "../work/api";

const VERDICT: Record<string, string> = { useful: "útil", irrelevant: "irrelevante", wrong: "incorrecta" };
const KINDS: Array<[string, string]> = [
  ["all", "Todas"],
  ["lesson", "Lecciones"],
  ["fact", "Datos"],
  ["episode", "Episodios"],
];
/** Arriba de esto las descripciones de skills ya pesan en cada prompt (igual que engine/extensions/skills.ts). */
const SKILL_TOKENS_WARN = 1500;

/** Carga (y recarga tras un cambio) lo que sabe Pilas de un ámbito. */
export function useKnowledge(load: () => Promise<Knowledge>, key: string) {
  const [k, setK] = useState<Knowledge | null>(null);
  const [error, setError] = useState<string | null>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reload = useCallback(() => load().then((v) => (setK(v), setError(null)), (e) => setError(String(e))), [key]);
  useEffect(() => {
    setK(null);
    void reload();
  }, [reload]);
  return { k, error, reload };
}

const openFile = (file: string) => void openPath(file).catch(toastError);

export function NotesSection({ title, notes, error, empty, onChanged, footer }: { title: string; notes: NoteView[]; error?: string | null; empty: string; onChanged: () => void; footer?: ReactNode }) {
  const [kind, setKind] = useState("all");
  const [all, setAll] = useState(false);
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: notes.length };
    for (const n of notes) c[n.kind] = (c[n.kind] ?? 0) + 1;
    return c;
  }, [notes]);
  const filtered = kind === "all" ? notes : notes.filter((n) => n.kind === kind);
  const shown = all ? filtered : filtered.slice(0, 25);

  async function forget(n: NoteView) {
    const short = n.text.length > 80 ? `${n.text.slice(0, 80)}…` : n.text;
    if (!window.confirm(`¿Olvidar esta nota?\n\n«${short}»\n\nPilas dejará de usarla en todas las conversaciones.`)) return;
    try {
      await memoryForget(n.id);
      toast("Nota olvidada");
      onChanged();
    } catch (e) {
      toastError(e);
    }
  }

  return (
    <Section
      title={title}
      count={notes.length}
      extra={
        notes.length > 0 && (
          <div className="seg small" role="tablist" onKeyDown={rovingKeys} aria-label="Tipo de nota">
            {KINDS.filter(([k]) => k === "all" || counts[k]).map(([k, label]) => (
              <button key={k} role="tab" aria-selected={kind === k} tabIndex={tabStop(kind === k)} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>
                {label} {counts[k] ?? 0}
              </button>
            ))}
          </div>
        )
      }
    >
      {error && <p className="empty-note">{error}</p>}
      {!error && notes.length === 0 && <p className="empty-note">{empty}</p>}
      <div className="note-list">
        {shown.map((n) => (
          <div key={n.id} className="note-row">
            <span className={`kind-tag k-${n.kind}`}>{KIND_LABEL[n.kind] ?? n.kind}</span>
            <div className="note-main">
              <div className="note-text">{n.text}</div>
              <div className="note-meta">
                {n.uses > 0 ? `usada ${n.uses}×` : "sin usar"}
                {n.helpful !== 0 && ` · ${n.helpful > 0 ? "útil" : "dudosa"} (${n.helpful > 0 ? "+" : ""}${n.helpful})`}
                {` · ${fmtAgo(n.updatedAt)}`}
              </div>
            </div>
            <button className="mem-x" title="Olvidar esta nota" aria-label="Olvidar" onClick={() => void forget(n)}>
              ×
            </button>
          </div>
        ))}
      </div>
      {filtered.length > shown.length && (
        <button className="link small" onClick={() => setAll(true)}>
          ver las {filtered.length}
        </button>
      )}
      {footer}
    </Section>
  );
}

export function SkillsSection({ title, skills, tokens, projectId, empty, onChanged }: { title: string; skills: SkillInfo[]; tokens: number; projectId?: string; empty: string; onChanged: () => void }) {
  async function remove(s: SkillInfo) {
    if (!window.confirm(`¿Borrar el skill «${s.name}»?\n\nQueda un respaldo en .trash (se puede recuperar a mano).`)) return;
    try {
      await skillDelete(s.name, s.scope === "project" ? projectId : null);
      toast(`Skill «${s.name}» borrado (respaldo en .trash)`);
      onChanged();
    } catch (e) {
      toastError(e);
    }
  }
  return (
    <Section
      title={title}
      count={skills.length}
      extra={
        <span className={`muted small ${tokens > SKILL_TOKENS_WARN ? "warn" : ""}`} title="Lo que cuestan las descripciones de los skills en cada prompt (globales + de este proyecto)">
          ~{tokens} tokens por prompt{tokens > SKILL_TOKENS_WARN && (<>
            {" "}
            <Icon name="alert" small />
          </>)}
        </span>
      }
    >
      {skills.length === 0 && <p className="empty-note">{empty}</p>}
      <div className="note-list">
        {skills.map((s) => (
          <div key={`${s.scope}:${s.name}`} className="note-row">
            <div className="note-main">
              <div className="skill-name">{s.name}</div>
              <div className="note-text">{s.description}</div>
              <div className="note-meta">
                {s.author === "pilas" ? "lo escribió Pilas" : "tuyo"} · {s.uses > 0 ? `usado ${s.uses}×${s.lastUsed ? `, ${fmtAgo(s.lastUsed)}` : ""}` : "sin usar"} · editado {fmtAgo(s.updated)}
              </div>
            </div>
            <div className="row-actions">
              <button className="link small" onClick={() => openFile(s.file)}>
                abrir
              </button>
              <button className="mem-x" title="Borrar (queda respaldo en .trash)" aria-label="Borrar" onClick={() => void remove(s)}>
                ×
              </button>
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}

/** Borrador de skill propuesto por la retrospectiva: se revisa y se aplica con un clic. */
export function SkillCandidateCard({ c, projectId, source, onApplied }: { c: SkillCandidate; projectId?: string; source: string; onApplied: () => void }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  const patching = c.action === "patch";
  async function apply() {
    try {
      const r = await skillApply(c, c.scope === "project" ? projectId : null, source);
      setDone(true);
      toast(r.action === "patched" ? `Skill «${r.name}» mejorado (respaldo en .trash)` : `Skill «${r.name}» creado: se usa desde la próxima conversación`);
      onApplied();
    } catch (e) {
      toastError(e);
    }
  }
  return (
    <div className="retro-item skill-cand">
      <div>
        <span className="retro-tag">{patching ? "mejorar skill" : "skill nuevo"}</span> <strong>{c.name}</strong>: {c.why}
      </div>
      {c.body && (
        <div className="skill-cand-actions">
          <button className="link" onClick={() => setOpen((v) => !v)}>
            {open ? "ocultar borrador" : "ver borrador"}
          </button>
          <button className="link" disabled={done} onClick={() => void apply()}>
            {done ? "aplicado ✓" : patching ? "aplicar mejora" : "crear skill"}
          </button>
        </div>
      )}
      {open && c.body && (
        <div className="sub-result">
          {c.description && <p className="muted small">{c.description}</p>}
          <Markdown text={c.body} />
        </div>
      )}
    </div>
  );
}

function RetroCard({ r, projectId, onChanged }: { r: RetroView; projectId?: string; onChanged: () => void }) {
  const [full, setFull] = useState(false);
  const res = r.result;
  const lessons = res.lessons ?? [];
  const feedback = res.feedback ?? [];
  const skills = res.skills ?? [];
  const when = new Date(r.at).toLocaleString("es-MX", { dateStyle: "short", timeStyle: "short" });
  return (
    <div className="retro-card">
      <div className="retro-head">
        {r.taskId ? (
          <button className="link" onClick={() => navigate({ kind: "task", id: r.taskId! })}>
            {r.taskTitle}
          </button>
        ) : (
          <span className="muted">conversación sin tarea</span>
        )}
        <span className="muted small">
          {when}
          {res.userTurns !== undefined && ` · ${res.userTurns} turnos`}
          {res.frictions ? ` · ${res.frictions} fricciones` : ""}
        </span>
      </div>
      {res.error ? (
        <div className="notice-error small"><Icon name="alert" small /> {res.error}</div>
      ) : (
        <>
          {res.episode?.text && (
            <div className={`retro-episode ${full ? "" : "clamp"}`} title={full ? undefined : "Clic para ver completo"} onClick={() => setFull((v) => !v)}>
              {res.episode.text}
            </div>
          )}
          {lessons.map((l, i) => (
            <div key={i} className="retro-item">
              <span className="retro-tag">{l.status === "saved" ? "nueva" : l.status === "updated" ? "corregida" : l.status}</span> {l.text}
            </div>
          ))}
          {feedback.length > 0 && (
            <div className="muted small">
              Notas usadas: {feedback.map((f) => `${f.id} ${VERDICT[f.verdict] ?? f.verdict}${f.result === "deleted" || f.result === "borrada" ? " (borrada)" : ""}`).join(" · ")}
            </div>
          )}
          {skills.map((s, i) => (
            <SkillCandidateCard key={`${r.at}-${i}`} c={s} projectId={projectId} source={r.sessionFile} onApplied={onChanged} />
          ))}
          {!lessons.length && !skills.length && !res.episode && <div className="muted small">Sin lecciones nuevas.</div>}
        </>
      )}
    </div>
  );
}

export function RetrosSection({ retros, projectId, onChanged }: { retros: RetroView[]; projectId?: string; onChanged: () => void }) {
  return (
    <Section title="Auto-mejora" count={retros.length}>
      <p className="muted small">Al terminar, Pilas revisa la conversación: guarda un resumen, aprende lecciones, califica las notas que usó y propone skills.</p>
      {retros.length === 0 && <p className="empty-note">Aún no hay retrospectivas aquí.</p>}
      <div className="retro-list">
        {retros.map((r) => (
          <RetroCard key={r.sessionFile} r={r} projectId={projectId} onChanged={onChanged} />
        ))}
      </div>
    </Section>
  );
}

/** Proyecto › Notas y skills. */
export function ProjectKnowledge({ project }: { project: Project }) {
  const { k, error, reload } = useKnowledge(() => knowledgeProject(project.id), project.id);
  if (!k && !error) return <p className="empty-note">Cargando…</p>;
  return (
    <div className="knowledge">
      <p className="muted small knowledge-intro">
        Lo que Pilas recuerda y sabe hacer en este proyecto; lo usa en cada una de sus conversaciones. Lo que vale para todo está en{" "}
        <button className="link" onClick={() => navigate({ kind: "settings" })}>
          Ajustes
        </button>
        .
      </p>
      <div className="knowledge-cols">
        <div>
          <NotesSection
            title="Memoria del proyecto"
            notes={k?.notes ?? []}
            error={error ?? k?.memoryError}
            empty="Sin notas todavía. Pilas guarda aquí datos y lecciones de este proyecto (o pídele «recuerda que…»)."
            onChanged={() => void reload()}
            footer={
              k?.key && (
                <div className="note-meta" title="Clave de memoria: la raíz git de la carpeta del proyecto, o la carpeta">
                  Memoria guardada para <span className="mono">{k.key}</span>
                </div>
              )
            }
          />
        </div>
        <div>
          <SkillsSection
            title="Skills del proyecto"
            skills={k?.skills ?? []}
            tokens={k?.skillTokens ?? 0}
            projectId={project.id}
            empty="Ninguno propio. Los skills son procedimientos que Pilas sigue paso a paso; los de este proyecto viven en .pi/skills de su carpeta."
            onChanged={() => void reload()}
          />
          <RetrosSection retros={k?.retros ?? []} projectId={project.id} onChanged={() => void reload()} />
        </div>
      </div>
    </div>
  );
}
