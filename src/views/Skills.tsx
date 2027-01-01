/**
 * Skills (docs/UX-SKILLS.md): los procedimientos que Pilas sigue paso a paso, los mismos con cualquier modelo.
 * Un solo lugar para decidir: lo que propone crear, mejorar o retirar espera en «Por revisar», y lo decidido se
 * puede deshacer. Proyecto › Skills enseña los suyos con las mismas piezas.
 */
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import { Markdown } from "../components/Markdown";
import { fmtAgo, fmtSince, once, toastError } from "../components/ui";
import { navigate } from "../nav";
import { Button, cantRead, Empty, IconButton, notify, Select, Tag, useFlip, useRetry, ViewBody, ViewPanel, ViewSection, ViewTabs } from "../ui";
import { Icon } from "../ui/icons";
import { GENERAL, type Project } from "../work/api";
import { useWork } from "../work/store";
import {
  draftApply,
  draftDiscard,
  draftFile,
  draftUndo,
  editLines,
  skillAdopt,
  skillDelete,
  skillPlace,
  skillRestore,
  skillsCareNow,
  useSkills,
  type GoneSkill,
  type Skill,
  type SkillDraft,
  type SkillsOverview,
} from "../work/skills";
import { BringSkills, TakeSkills } from "./SkillsCarry";
import "./Skills.css";

export type SkillsTab = "review" | "have" | "decided";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const placeOf = (d: { scope: "global" | "project"; place?: { name: string }; project?: { name: string } }) => (d.scope === "global" ? "Para todo" : (d.place?.name ?? d.project?.name ?? "Un proyecto"));

/** Hace algo, avisa y vuelve a leer. */
async function act(run: () => Promise<unknown>, reload: () => Promise<void>, text: string, undo?: () => Promise<unknown>) {
  try {
    await run();
    await reload();
    notify(text, undo ? { undo: () => void undo().then(reload, toastError) } : undefined);
  } catch (e) {
    toastError(e);
    void reload();
  }
}

export function SkillsView({ tab = "review" }: { tab?: SkillsTab }) {
  const { data, error, reload } = useSkills();
  const [busy, setBusy] = useState(false);
  const review = async () => {
    setBusy(true);
    try {
      const r = await skillsCareNow();
      await reload();
      notify(r.proposed ? `${plural(r.proposed, "borrador nuevo", "borradores nuevos")} por revisar` : r.left ? "Faltan ideas por escribir: sigue en un rato" : "No hay nada nuevo que proponer");
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ViewPanel
      id="sk"
      title="Skills"
      sub="Los procedimientos que Pilas sigue paso a paso, los mismos con cualquier modelo. Tú decides cuáles se quedan."
      actions={
        <Button size="sm" icon="loop" sending={busy} onClick={() => void review()} title="Busca ahora qué procedimientos valen la pena en lo que ya terminaste">
          Revisar ahora
        </Button>
      }
      tabs={
        <ViewTabs
          label="Secciones de Skills"
          value={tab}
          onPick={(t) => navigate({ kind: "skills", tab: t })}
          tabs={[
            { key: "review", label: "Por revisar", count: data?.drafts.length, countTitle: "Esperan que decidas" },
            { key: "have", label: "Los que hay" },
            { key: "decided", label: "Lo decidido" },
          ]}
        />
      }
    >
      {/* Otra pestaña es otra lista: empieza arriba. */}
      <ViewBody key={tab}>
        {(error || !data) && <Empty line={!!data} loading error={error && cantRead("los skills", error)} onRetry={() => void reload()} />}
        {data && tab === "review" && <Review data={data} reload={reload} />}
        {data && tab === "have" && <Have data={data} reload={reload} />}
        {data && tab === "decided" && <Decided data={data} reload={reload} />}
      </ViewBody>
    </ViewPanel>
  );
}

// ─────────────────────────────── Por revisar ───────────────────────────────

function Review({ data, reload }: { data: SkillsOverview; reload: () => Promise<void> }) {
  const box = useRef<HTMLDivElement>(null);
  useFlip(box, [data]);
  return (
    <div className="sk-list" ref={box}>
      {data.drafts.length === 0 && (
        <p className="sk-hint">
          {data.waiting
            ? `Hay ${plural(data.waiting, "idea", "ideas")} de tus conversaciones sin escribir todavía. Pilas las prepara cuando no hay nada trabajando, o con «Revisar ahora».`
            : "Nada por decidir. Cuando una conversación resuelve algo que se va a repetir, Pilas propone guardarlo aquí."}
        </p>
      )}
      {data.drafts.map((d) => (
        <DraftCard key={d.id} d={d} reload={reload} />
      ))}
      {data.drafts.length > 0 && data.waiting > 0 && <p className="sk-hint" data-flip="espera">{plural(data.waiting, "idea más espera", "ideas más esperan")} a que Pilas la escriba.</p>}
    </div>
  );
}

const KIND: Record<SkillDraft["action"], { tag: string; button: string; done: (d: SkillDraft) => string }> = {
  create: { tag: "Nuevo", button: "Crear", done: (d) => `Skill «${d.name}» creado: se usa desde la próxima conversación` },
  improve: { tag: "Mejora", button: "Aplicar", done: (d) => `Skill «${d.name}» mejorado` },
  retire: { tag: "Retirar", button: "Retirar", done: (d) => `Skill «${d.name}» retirado` },
};

export function DraftCard({ d, reload }: { d: SkillDraft; reload: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const kind = KIND[d.action];
  const decide = async (accept: boolean) => {
    setBusy(true);
    await act(
      () => (accept ? draftApply(d.id) : draftDiscard(d.id)),
      reload,
      accept ? kind.done(d) : `«${d.name}» descartado: no se vuelve a proponer`,
      () => draftUndo(d.id),
    );
    setBusy(false);
  };
  const newDescription = d.action === "improve" && d.description && d.description !== d.beforeDescription ? d.description : null;
  const show = open ? "Ocultar" : d.action === "create" ? "Ver los pasos" : "Ver qué cambia";
  return (
    <article className="surface sk-card is-calm" data-flip={d.id} aria-label={`${kind.tag}: ${d.name}`}>
      <header className="sk-card-head">
        <span className="sk-kind">{kind.tag}</span>
        <h3>{d.name}</h3>
        <span className="sk-place">{placeOf(d)}</span>
      </header>
      <p className="sk-why">
        {d.why}
        {d.from.title && <span className="muted"> De «{d.from.title}».</span>}
      </p>
      {d.action === "create" && d.description && <p className="sk-desc">{d.description}</p>}
      {d.flags && d.flags.length > 0 && (
        <p className="sk-stale">
          <Icon name="alert" small /> Léelo antes de aceptarlo: {d.flags.join(", ")}.
        </p>
      )}
      {d.lost && d.lost.length > 0 && (
        <p className="sk-stale">
          <Icon name="alert" small />
          <span>
            Ya no diría{" "}
            {d.lost.slice(0, 4).map((c, i) => (
              <Fragment key={c}>
                {i > 0 && ", "}
                <code>{c}</code>
              </Fragment>
            ))}
            {d.lost.length > 4 && ` y ${d.lost.length - 4} más`}.
          </span>
        </p>
      )}
      {d.stale && (
        <p className="sk-stale">
          <Icon name="alert" small /> Ya no se puede aplicar: {d.stale}.
        </p>
      )}
      {open && (
        <div className="sk-body">
          {d.action === "create" && d.body && <Markdown text={d.body} />}
          {d.files?.map((f) => (
            <FileText key={f.path} id={d.id} path={f.path} />
          ))}
          {newDescription && (
            <Diff title="Cuándo se usa">
              <DiffLines lines={editLines({ old: d.beforeDescription ?? "", new: newDescription })} />
            </Diff>
          )}
          {d.edits?.map((e, i) => (
            <Diff key={i} title={(d.edits?.length ?? 0) > 1 ? `Cambio ${i + 1}` : "Qué cambia"}>
              <DiffLines lines={editLines(e)} />
            </Diff>
          ))}
        </div>
      )}
      <footer className="sk-card-foot">
        {d.action !== "retire" && (
          <button type="button" className="linkbtn" aria-expanded={open} aria-label={`${show}: ${d.name}`} onClick={() => setOpen((v) => !v)}>
            {show}
          </button>
        )}
        <span className="sk-gap" />
        <Button size="sm" variant="ghost" disabled={busy} aria-label={`Descartar: ${d.name}`} onClick={() => void decide(false)}>
          Descartar
        </Button>
        {!d.stale && (
          <Button size="sm" variant="primary" sending={busy} aria-label={`${kind.button}: ${d.name}`} onClick={() => void decide(true)}>
            {kind.button}
          </Button>
        )}
      </footer>
    </article>
  );
}

/** Un archivo que trae el borrador: se lee antes de aceptar, sobre todo si es un script. */
function FileText({ id, path }: { id: string; path: string }) {
  const [text, setText] = useState<string | null>();
  const fail = useRetry();
  useEffect(() => void draftFile(id, path).then((r) => (setText(r.text), fail.setError(null)), (e) => fail.setError(cantRead("este archivo", e))), [id, path, fail.n]); // eslint-disable-line react-hooks/exhaustive-deps
  if (fail.error) return <Diff title={path}><Empty line error={fail.error} onRetry={fail.retry} /></Diff>;
  return (
    <Diff title={path}>
      <pre className="sk-file">{text === undefined ? "Leyendo…" : (text ?? "No es un archivo de texto.")}</pre>
    </Diff>
  );
}

function Diff({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="sk-diff">
      <h4>{title}</h4>
      {children}
    </div>
  );
}
function DiffLines({ lines }: { lines: ReturnType<typeof editLines> }) {
  return (
    <div className="sk-lines">
      {lines.map((l, i) => (
        <div key={i} className={`sk-line is-${l.kind}`} role={l.kind === "add" ? "insertion" : l.kind === "del" ? "deletion" : undefined}>
          <span aria-hidden="true">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}</span>
          <span>{l.text || " "}</span>
        </div>
      ))}
    </div>
  );
}

// ─────────────────────────────── Los que hay ───────────────────────────────

/** Con una sola vez no hay nada que promediar. */
const helpText = (s: Skill) => (s.judged && s.judged > 1 ? ` · ayudó en ${s.helped} de ${s.judged} conversaciones` : "");
const usedText = (s: Skill) => (s.uses ? `${s.uses === 1 ? "usado una vez" : `usado ${s.uses} veces${s.lastUsed ? ", la última" : ""}`}${s.lastUsed ? `${s.uses === 1 ? "," : ""} ${fmtSince(s.lastUsed)}` : ""}` : "sin usar todavía");

export function SkillRow({ s, reload }: { s: Skill; reload: () => Promise<void> }) {
  const project = s.project?.id;
  const remove = async () => {
    let backup = "";
    await act(
      async () => void (backup = (await skillDelete(s.name, project)).backup),
      reload,
      `Skill «${s.name}» quitado`,
      () => skillRestore(backup, project),
    );
  };
  const all = useWork((w) => w.projects);
  const places = all.filter((p) => p.id !== GENERAL && p.id !== project).map((p) => ({ id: p.id, name: p.name }));
  if (s.project?.id) places.push({ id: s.project.id, name: s.project.name });
  places.sort((a, b) => a.name.localeCompare(b.name));
  const move = (to: string | undefined) =>
    void act(
      () => skillPlace(s.name, project, to),
      reload,
      to ? `«${s.name}» ahora es de «${places.find((p) => p.id === to)?.name}»` : `«${s.name}» ahora vale para todo`,
      () => skillPlace(s.name, to, project),
    );
  return (
    <div className="sk-row" data-flip={s.file}>
      <div className="sk-row-main">
        <div className="sk-row-name">
          <span>{s.name}</span>
          {s.place === "repo" && <Tag title={s.shared ? "Está en el git del proyecto: es de todos los que trabajan ahí" : "Está en la carpeta del proyecto: podría subirse a su git sin querer"}>{s.shared ? "del equipo" : "en su carpeta"}</Tag>}
        </div>
        <p className="sk-desc">{s.description}</p>
        <p className="sk-meta">
          {s.author === "pilas" ? "lo escribió Pilas" : "tuyo"} · {usedText(s)}
          {helpText(s)}
        </p>
      </div>
      <div className="sk-row-end">
        {s.place === "repo" && !s.shared && project && (
          <Button size="sm" variant="ghost" title="Lo guarda en Pilas y lo quita de la carpeta del proyecto" onClick={() => void act(() => skillAdopt(s.name, project), reload, `«${s.name}» ya vive en Pilas, fuera de la carpeta del proyecto`)}>
            Sacar de la carpeta
          </Button>
        )}
        {s.place === "pilas" && (
          <Select
            size="sm"
            variant="quiet"
            ariaLabel={`Para qué vale: ${s.name}`}
            title="Para qué vale: todos tus proyectos o solo uno"
            value={project ?? "*"}
            onChange={(v) => move(v === "*" ? undefined : v)}
            below
            options={[{ value: "*", label: "Para todo (todos los proyectos)", short: "Para todo", icon: "tray" as const }, ...places.map((p) => ({ value: p.id, label: p.name, short: "Solo aquí", icon: "folder" as const }))]}
          />
        )}
        <IconButton icon="open" label="Abrir el archivo" aria-label={`Abrir el archivo: ${s.name}`} onClick={() => void openPath(s.file).catch(toastError)} />
        {!s.shared && <IconButton icon="x" label="Quitar" aria-label={`Quitar: ${s.name}`} onClick={() => void once(`quita:${s.file}`, remove)} />}
      </div>
    </div>
  );
}

/** Un grupo de skills que se puede llevar a un archivo. */
function Group({ title, project, skills, end, empty, reload }: { title: string; project?: string; skills: Skill[]; end?: ReactNode; empty?: string; reload: () => Promise<void> }) {
  const [take, setTake] = useState(false);
  return (
    <ViewSection
      title={title}
      count={skills.length}
      end={
        <span className="sk-end">
          {end}
          {skills.length > 0 && (
            <Button size="sm" variant="ghost" icon="upload" aria-expanded={take} className={take ? "is-pressed" : undefined} title="Los guarda en un archivo para otra persona u otra computadora" onClick={() => setTake((v) => !v)}>
              Llevar
            </Button>
          )}
        </span>
      }
    >
      {take && <TakeSkills title={title} project={project} onClose={() => setTake(false)} />}
      {skills.length === 0 && empty && <p className="sk-hint">{empty}</p>}
      {skills.map((s) => (
        <SkillRow key={s.file} s={s} reload={reload} />
      ))}
    </ViewSection>
  );
}

/** Lo que pesan en cada mensaje. `own`: en este proyecto, contando los que valen para todo. */
function Cost({ n, own }: { n?: number; own?: boolean }) {
  if (!n) return null;
  return (
    <span className="sk-hint" title={`Nombre y descripción de cada uno van en todos los mensajes${own ? " de este proyecto, y también los que valen para todo" : ""}; los pasos, solo cuando hacen falta`}>
      unos {n} tokens por mensaje{own && ", con los de todo"}
    </span>
  );
}

function Have({ data, reload }: { data: SkillsOverview; reload: () => Promise<void> }) {
  const general = data.skills.filter((s) => s.scope === "global");
  const projects = new Map<string, Skill[]>();
  for (const s of data.skills) if (s.project) projects.set(s.project.name, [...(projects.get(s.project.name) ?? []), s]);
  const box = useRef<HTMLDivElement>(null);
  useFlip(box, [data]);
  return (
    <div className="sk-groups" ref={box}>
      <Group
        title="Para todo"
        skills={general}
        reload={reload}
        empty="Ninguno todavía. Pídele a Pilas «guarda esto como skill» cuando algo salga bien."
        end={
          <>
            <Cost n={data.tokens.general} />
            <BringSkills onDone={reload} />
          </>
        }
      />
      {[...projects].sort(([a], [b]) => a.localeCompare(b)).map(([name, list]) => (
        <Group key={name} title={name} project={list[0].project?.id} skills={list} reload={reload} end={<Cost n={data.tokens.projects[list[0].project?.id ?? ""]} own />} />
      ))}
      <ViewSection title="Vienen con Pilas" count={data.shipped.length}>
        {data.shipped.map((s) => (
          <div key={s.name} className="sk-row">
            <div className="sk-row-main">
              <div className="sk-row-name">
                <span>{s.name}</span>
              </div>
              <p className="sk-desc">{s.description}</p>
            </div>
            <div className="sk-row-end">
              <IconButton icon="open" label="Abrir el archivo" aria-label={`Abrir el archivo: ${s.name}`} onClick={() => void openPath(s.file).catch(toastError)} />
            </div>
          </div>
        ))}
      </ViewSection>
    </div>
  );
}

// ─────────────────────────────── Lo decidido ───────────────────────────────

const DECIDED: Record<string, string> = { "applied:create": "Creado", "applied:improve": "Mejorado", "applied:retire": "Retirado", discarded: "Descartado", dropped: "No se propuso" };
const GONE: Record<string, string> = { deleted: "lo quitaste", retired: "se retiró", undone: "deshiciste su creación" };

function Decided({ data, reload }: { data: SkillsOverview; reload: () => Promise<void> }) {
  const box = useRef<HTMLDivElement>(null);
  useFlip(box, [data]);
  return (
    <div className="sk-groups" ref={box}>
      {data.gone.length > 0 && (
        <ViewSection title="Se pueden recuperar" count={data.gone.length}>
          {data.gone.map((g) => (
            <GoneRow key={g.dir} g={g} reload={reload} />
          ))}
        </ViewSection>
      )}
      <ViewSection title="Lo que se propuso" count={data.decided.length}>
        {data.decided.length === 0 && <p className="sk-hint">Aquí queda lo que aceptaste, lo que descartaste y lo que Pilas prefirió no proponerte, con su porqué.</p>}
        {data.decided.map((d) => (
          <div key={d.id} className="sk-row" data-flip={d.id}>
            <div className="sk-row-main">
              <div className="sk-row-name">
                <span>{d.name}</span>
                <span className="sk-place">{DECIDED[d.state === "applied" ? `applied:${d.action}` : d.state]}</span>
              </div>
              <p className="sk-desc">{d.state === "dropped" ? (d.tries ? `Pilas no logró escribirlo: ${d.problem}` : d.problem) : d.why}</p>
              <p className="sk-meta">
                {placeOf(d)} · {fmtAgo(d.decidedAt ?? d.at)}
              </p>
            </div>
            <div className="sk-row-end">
              {d.state !== "dropped" && (
                <Button size="sm" variant="ghost" icon="undo" onClick={() => void act(() => draftUndo(d.id), reload, `«${d.name}» vuelve a Por revisar`)}>
                  Deshacer
                </Button>
              )}
            </div>
          </div>
        ))}
      </ViewSection>
    </div>
  );
}

function GoneRow({ g, reload }: { g: GoneSkill; reload: () => Promise<void> }) {
  return (
    <div className="sk-row" data-flip={g.dir}>
      <div className="sk-row-main">
        <div className="sk-row-name">
          <span>{g.name}</span>
        </div>
        <p className="sk-meta">
          {placeOf({ scope: g.scope, project: g.project })} · {GONE[g.why] ?? "ya no está"} {fmtSince(g.at)}
        </p>
      </div>
      <div className="sk-row-end">
        <Button size="sm" variant="ghost" icon="undo" onClick={() => void act(() => skillRestore(g.dir, g.project?.id), reload, `Skill «${g.name}» recuperado`)}>
          Recuperar
        </Button>
      </div>
    </div>
  );
}

// ─────────────────────────────── Proyecto › Skills ───────────────────────────────

export function ProjectSkills({ project }: { project: Project }) {
  const { data, error, reload } = useSkills();
  if (!data) return <Empty loading error={error && cantRead("los skills", error)} onRetry={() => void reload()} />;
  const mine = data.skills.filter((s) => s.project?.id === project.id);
  const drafts = data.drafts.filter((d) => d.scope === "project" && d.place?.id === project.id);
  const general = data.skills.filter((s) => s.scope === "global").length + data.shipped.length;
  return (
    <div className="sk-groups sk-in-project">
      {drafts.length > 0 && (
        <ViewSection title="Por revisar" count={drafts.length}>
          <div className="sk-list">
            {drafts.map((d) => (
              <DraftCard key={d.id} d={d} reload={reload} />
            ))}
          </div>
        </ViewSection>
      )}
      <Group
        title={project.name}
        project={project.id}
        skills={mine}
        reload={reload}
        empty="Ninguno propio. Un skill es un procedimiento que Pilas sigue paso a paso; los de un proyecto solo se usan en él y se guardan fuera de su carpeta."
        end={
          <>
            <button type="button" className="linkbtn" onClick={() => navigate({ kind: "skills", tab: "have" })}>
              y {plural(general, "que vale para todo", "que valen para todo")}
            </button>
            <BringSkills project={project.id} onDone={reload} />
          </>
        }
      />
    </div>
  );
}
