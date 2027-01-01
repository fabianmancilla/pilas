/**
 * Tarea › Cambios › Git: del cambio al PR sin salir de aquí. Un renglón por repo (casi siempre uno) con su rama,
 * cómo está y lo que sigue: commit, subir, abrir el PR; debajo, el PR con su CI. Todo lo hace el git y el gh del
 * usuario (src-tauri/src/git.rs). No mergea: eso se hace en GitHub.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { gitCommit, gitGithub, gitPrCreate, gitPush, gitState } from "../work/api";
import { ciLine, fixCi, repoLine, shared, slugBranch, steps, type Github, type Repo, type Step } from "../work/git";
import { drafts, useDraft } from "../work/drafts";
import { useWork } from "../work/store";
import { Button, Icon, IconButton, Segmented, Select } from "../ui";
import { usePanel } from "../ui/focus";
import { openLink } from "../ui/link";
import "./GitSection.css";

/** Con algo corriendo, cada cuánto se vuelve a preguntar; y cuánto se espera a que aparezca tras subir. */
const POLL = 15_000;
const APPEAR = 90_000;

type Ask = (text: string) => void;

export function GitSection({ runId, title, active, onAsk }: { runId: string; title: string; active: boolean; /** Sumar un pedido a tu mensaje; sin caja, no se ofrece. */ onAsk?: Ask }) {
  const rev = useWork((s) => s.changesRev[runId] ?? 0);
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const load = useCallback(() => gitState(runId).then(setRepos, () => setRepos((r) => r ?? [])), [runId]);
  useEffect(() => {
    // Mientras trabaja llegan muchos avisos seguidos: se pregunta una vez.
    const t = setTimeout(() => void load(), rev ? 500 : 0);
    window.addEventListener("focus", load);
    return () => {
      clearTimeout(t);
      window.removeEventListener("focus", load);
    };
  }, [load, rev, active]);
  if (!repos?.length) return null;
  return (
    <section className="surface surface--line git-card" aria-label="Git">
      {repos.map((r) => (
        <RepoRow key={r.root} r={r} many={repos.length > 1} runId={runId} title={title} active={active} reload={load} onAsk={onAsk} />
      ))}
    </section>
  );
}

function RepoRow({ r, many, runId, title, active, reload, onAsk }: { r: Repo; many: boolean; runId: string; title: string; active: boolean; reload: () => Promise<void>; onAsk?: Ask }) {
  const [gh, setGh] = useState<Github | null>(null);
  const [form, setForm] = useState<Step | null>(null);
  const [busy, setBusy] = useState<Step | null>(null);
  const [err, setErr] = useState<string | null>(null);
  /** Hasta cuándo se espera a que GitHub empiece el CI de lo que subiste. */
  const until = useRef(0);
  const [tick, setTick] = useState(0);
  const again = useCallback(() => setTick((x) => x + 1), []);

  useEffect(() => {
    if (!r.github || !r.upstream) return setGh(null);
    let alive = true;
    let t: ReturnType<typeof setTimeout> | undefined;
    gitGithub(runId, r.root).then(
      (g) => {
        if (!alive) return;
        setGh(g);
        const running = g.checks.some((c) => c.state === "run");
        if (running || (!g.checks.length && Date.now() < until.current)) t = setTimeout(again, POLL);
      },
      // Sin gh o sin sesión: el resto sirve igual, y al abrir el PR se dice.
      () => alive && setGh(null),
    );
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [runId, r.root, r.github, r.upstream, r.branch, r.head, r.ahead, tick, again]);

  const errBox = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (err) errBox.current?.scrollIntoView({ block: "nearest" });
  }, [err]);

  const can = steps(r, gh);
  // Sin aviso aparte: el renglón cambia ahí mismo y dice cómo quedó.
  const act = async (step: Step, run: () => Promise<unknown>) => {
    setBusy(step);
    setErr(null);
    try {
      await run();
      for (const box of step === "commit" ? ["commit"] : step === "pr" ? ["pr", "pr-dice"] : []) drafts.delete(`${box}:${r.root}`);
      if (step !== "commit") until.current = Date.now() + APPEAR;
      // La forma se cierra cuando el renglón ya dice cómo quedó: un cambio, no dos.
      await reload();
      setForm(null);
      again();
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(null);
    }
  };
  const push = () => act("push", () => gitPush(runId, r.root));
  const LABEL: Record<Step, string> = { commit: "Commit", push: shared(r) ? `Subir a ${r.branch}` : "Subir", pr: "Abrir PR" };
  const start = (s: Step) => {
    setErr(null);
    if (s === "push" && !shared(r)) return void push();
    setForm(form === s ? null : s);
  };
  const pr = gh?.pr ?? null;
  const ci = ciLine(gh?.checks ?? []);
  const bad = gh?.checks.find((c) => c.state === "fail");
  const ciUrl = (bad ?? gh?.checks.find((c) => c.state === "run") ?? gh?.checks[0])?.url;
  return (
    <div className="git-repo">
      <div className="git-row">
        <Icon name="branch" small />
        <span className="git-where">
          {many && <span className="git-name">{r.name}</span>}
          <span className="mono">{r.branch ?? "sin rama"}</span>
        </span>
        <span className="git-line" role="status">{repoLine(r)}</span>
        <span className="git-acts">
          {can.map((s, i) => (
            <Button key={s} size="sm" variant={i === 0 && !form && (s !== "commit" || r.mine > 0) ? "secondary" : "ghost"} sending={busy === s} disabled={!!busy || (s === "commit" && active)} title={s === "commit" && active ? "Está trabajando: espera a que termine" : undefined} aria-expanded={s === "push" && !shared(r) ? undefined : form === s} onClick={() => start(s)}>
              {LABEL[s]}
            </Button>
          ))}
        </span>
      </div>
      {form === "commit" && can.includes("commit") && <CommitForm r={r} title={title} busy={busy === "commit"} onCancel={() => setForm(null)} onDone={(message, all, branch) => void act("commit", () => gitCommit(runId, r.root, message, all, branch))} />}
      {form === "push" && can.includes("push") && <PushAsk r={r} busy={busy === "push"} onCancel={() => setForm(null)} onDone={() => void push()} />}
      {form === "pr" && can.includes("pr") && <PrForm r={r} title={title} busy={busy === "pr"} onCancel={() => setForm(null)} onDone={(x) => void act("pr", () => gitPrCreate(runId, r.root, x))} />}
      {err && (
        <pre ref={errBox} className="git-err" role="alert">
          {err}
        </pre>
      )}
      {(pr || ci) && (
        <div className="git-row is-hub">
          {pr && (
            <button type="button" className="linkbtn" onClick={() => openLink(pr.url)} title="Abrir en GitHub">
              PR #{pr.number}
            </button>
          )}
          {pr && <span className="git-line">{pr.state === "MERGED" ? `mergeado a ${pr.base}` : pr.state === "CLOSED" ? "cerrado" : `${pr.draft ? "borrador" : "abierto"} hacia ${pr.base}`}</span>}
          {ci && (
            <span className={`git-ci is-${ci.tone}`} role="status">
              <Icon name={ci.tone === "ok" ? "check" : ci.tone === "fail" ? "alert" : "clock"} small />
              CI: {ci.text}
            </span>
          )}
          <span className="git-acts">
            {ci?.tone === "fail" && onAsk && (
              <Button size="sm" onClick={() => onAsk(fixCi(gh!.checks, pr, r.branch))}>
                Pedir que lo arregle
              </Button>
            )}
            {ci && ciUrl && (
              <Button size="sm" variant="ghost" onClick={() => openLink(ciUrl)}>
                Ver CI
              </Button>
            )}
            <IconButton icon="loop" label="Actualizar" onClick={() => (void reload(), again())} />
          </span>
        </div>
      )}
    </div>
  );
}

/** Subir a la rama que comparte el equipo se confirma aquí mismo. */
function PushAsk({ r, busy, onCancel, onDone }: { r: Repo; busy: boolean; onCancel: () => void; onDone: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  usePanel(box, onCancel);
  return (
    <div ref={box} className="git-form is-ask">
      <span>
        {r.ahead === 1 ? "Un commit irá" : `${r.ahead} commits irán`} directo a <span className="mono">{r.branch}</span>, sin PR.
      </span>
      <Button size="sm" variant="ghost" data-first onClick={onCancel}>
        Cancelar
      </Button>
      <Button size="sm" sending={busy} onClick={onDone}>
        Sí, subir
      </Button>
    </div>
  );
}

function CommitForm({ r, title, busy, onCancel, onDone }: { r: Repo; title: string; busy: boolean; onCancel: () => void; onDone: (message: string, all: boolean, branch: string | null) => void }) {
  const [message, setMessage] = useDraft(`commit:${r.root}`, title);
  const [all, setAll] = useState(r.mine === 0);
  const [fresh, setFresh] = useState(!r.branch);
  const [branch, setBranch] = useState(() => slugBranch(title));
  const box = useRef<HTMLFormElement>(null);
  usePanel(box, onCancel);
  useEffect(() => box.current?.querySelector("textarea")?.select(), []);
  const some = r.mine > 0 && r.mine < r.dirtyTotal;
  const files = all ? r.dirty : r.dirty.filter((d) => d.mine);
  const total = all ? r.dirtyTotal : r.mine;
  const ready = !!message.trim() && (!fresh || !!branch.trim());
  const done = () => ready && !busy && onDone(message.trim(), all, fresh ? branch.trim() : null);
  return (
    <form ref={box} className="git-form" onSubmit={(e) => (e.preventDefault(), done())} onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && (e.preventDefault(), done())}>
      <label className="form-field">
        <span>Mensaje</span>
        <textarea className="well" data-first rows={2} value={message} onChange={(e) => setMessage(e.target.value)} />
      </label>
      <div className="git-opts">
        {some && (
          <Segmented
            size="sm"
            label="Qué entra"
            value={all ? "all" : "mine"}
            onChange={(v) => setAll(v === "all")}
            options={[
              { value: "mine", label: `Lo de esta tarea (${r.mine})` },
              { value: "all", label: `Todo (${r.dirtyTotal})` },
            ]}
          />
        )}
        {r.branch && (
          <Segmented
            size="sm"
            label="En qué rama"
            value={fresh ? "new" : "here"}
            onChange={(v) => setFresh(v === "new")}
            options={[
              { value: "here", label: `En ${r.branch}` },
              { value: "new", label: "En una rama nueva" },
            ]}
          />
        )}
        {fresh && <input className="well mono" value={branch} aria-label="Nombre de la rama nueva" onChange={(e) => setBranch(e.target.value.replace(/\s/g, "-"))} />}
      </div>
      {!all && r.mine === 0 ? null : (
        <p className="git-files">
          {files.slice(0, 6).map((d) => (
            <span key={d.path} className={`mono is-${d.kind}`} title={d.path}>
              {d.path.split("/").pop()}
            </span>
          ))}
          {total > 6 && <span>y {total - Math.min(6, files.length)} más</span>}
        </p>
      )}
      {all && some && <p className="git-note">Incluye {r.dirtyTotal - r.mine} que no cambió esta tarea.</p>}
      <div className="git-end">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
        <Button size="sm" kbd="Ctrl Enter" sending={busy} disabled={!ready} onClick={done}>
          Hacer commit
        </Button>
      </div>
    </form>
  );
}

function PrForm({ r, title, busy, onCancel, onDone }: { r: Repo; title: string; busy: boolean; onCancel: () => void; onDone: (pr: { title: string; body: string; base: string; draft: boolean }) => void }) {
  const [name, setName] = useDraft(`pr:${r.root}`, r.commits.length === 1 ? r.commits[0] : title);
  const [body, setBody] = useDraft(`pr-dice:${r.root}`, r.commits.length > 1 ? [...r.commits].reverse().map((c) => `- ${c}`).join("\n") : "");
  const [base, setBase] = useState(r.bases.includes("develop") ? "develop" : r.bases[0]);
  const [draft, setDraft] = useState(false);
  const box = useRef<HTMLFormElement>(null);
  usePanel(box, onCancel);
  return (
    <form ref={box} className="git-form" onSubmit={(e) => e.preventDefault()}>
      <label className="form-field">
        <span>Título</span>
        <input className="well" data-first value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="form-field">
        <span>Descripción</span>
        <textarea className="well" rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
      </label>
      <div className="git-opts">
        <Select ariaLabel="Hacia qué rama" title="Hacia qué rama" value={base} onChange={setBase} options={r.bases.map((b) => ({ value: b, label: `Hacia ${b}` }))} />
        <Segmented
          size="sm"
          label="Cómo se abre"
          value={draft ? "draft" : "open"}
          onChange={(v) => setDraft(v === "draft")}
          options={[
            { value: "open", label: "Listo para revisar" },
            { value: "draft", label: "Borrador" },
          ]}
        />
      </div>
      <div className="git-end">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
        <Button size="sm" sending={busy} disabled={!name.trim()} onClick={() => onDone({ title: name.trim(), body, base, draft })}>
          Abrir PR
        </Button>
      </div>
    </form>
  );
}
