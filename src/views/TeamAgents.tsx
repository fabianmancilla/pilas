/**
 * Equipo › Agentes (docs/UX-EQUIPO.md, maqueta `pilas-diseno\Equipo v1.html`): la lista, «Agente nuevo»
 * (borrador con el modelo predeterminado) y cada agente en dos columnas: Definición | Probar (con poco ancho, dos
 * pestañas). Cada uno se reconoce por su figura (work/figures.ts), que se cambia junto al nombre.
 * Los agentes son los `.md` de pi-subagents (src-tauri/src/agents.rs); probar corre el agente en una
 * copia con hasta 3 modelos (engine/scripts/agent-test.mjs).
 */
import { errText } from "./localFormat";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import { Markdown } from "../components/Markdown";
import { fmtSince } from "../components/ui";
import { currentRoute, navigate } from "../nav";
import { filterModels } from "../pi/bridge";
import { cantRead, Empty, AgentFigure, Button, Fold, Icon, leaves, notify, rovingKeys, Segmented, Select, tabStop, useFlip, ViewBody, ViewTabs, Tag, useTall } from "../ui";
import { describeTool } from "../ui/work/describe";
import { MoreMenu } from "../ui/work/Work";
import {
  agentDelete,
  agentDraft,
  agentRestore,
  agentSave,
  agentTest,
  agentTestActive,
  agentTestStatus,
  agentTests,
  needsRestart,
  type AgentCaps,
  type AgentDef,
  type AgentItem,
  type ModelTestRun,
  type PastTest,
  type TestResult,
  type TestRun,
} from "../work/api";
import { useModels } from "../work/catalog";
import { drafts as typed, useDraft } from "../work/drafts";
import { BUILTIN_FACE, figureOf, figureText, freshFigure, HUE_NAME, SHAPE_NAME, SHAPES, type Figure } from "../work/figures";
import { useWork } from "../work/store";
import { agentsNeedRestart, CLI_PROVIDERS, modelName, reloadAgents, useAgentList, useAgentsError } from "../work/workers";
import { providerName } from "../work/providers";
import { BUILTINS, customize, type Builtin } from "./agentBuiltins";
import { modKey, QUIT_FROM } from "../ui/keys";

const CAPS: Record<AgentCaps, [string, string]> = {
  mirar: ["Solo mirar", "Leer, buscar y comandos que no cambian nada. Lo demás se le niega sin preguntarte."],
  editar: ["Editar archivos", "Además cambia archivos y corre comandos; lo que tus permisos marquen te lo pregunta."],
  todo: ["Todo", "Todas sus herramientas y, además, sus propios subagentes."],
};
const TOOLS: [string, string][] = [
  ["read", "leer"],
  ["grep", "buscar en archivos"],
  ["find", "buscar archivos"],
  ["ls", "listar"],
  ["bash", "comandos"],
  ["edit", "editar"],
  ["write", "escribir"],
];
const CAP_TOOLS: Record<AgentCaps, string[]> = { mirar: ["read", "grep", "find", "ls", "bash"], editar: ["read", "grep", "find", "ls", "bash", "edit", "write"], todo: [] };
const THINK = ["no", "bajo", "medio", "alto"];

const dur = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const blank = (): AgentDef => ({
  name: "",
  label: "",
  description: "",
  instructions: "",
  model: null,
  thinking: "medio",
  caps: "mirar",
  tools: [],
  maxTurns: 30,
  projectId: null,
  builtin: null,
  promptMode: null,
  path: null,
});
/** Lo que se edita: comparar con lo guardado (sin campos de solo lectura). */
const shape = (d: AgentDef) => JSON.stringify([d.label, d.description, d.instructions, d.model, d.thinking, d.caps, d.tools, d.maxTurns, d.projectId, d.figure ?? null]);

/** Lo que suma un agente al prompt de TODAS las tareas: pi-subagents lo lista dos veces (herramientas
 *  Agent y SubagentWorkflow) como «- nombre: cuándo usarlo (Tools: …)». Medido (11 dic, glm-5-turbo): un
 *  agente de 238 caracteres por línea sumó 109 tokens → ~4.3 caracteres por token. */
const listingTokens = (d: AgentDef) => {
  const tools = d.tools.length ? d.tools : CAP_TOOLS[d.caps];
  const line = `- ${d.name || "agente"}: ${d.description} (Tools: ${tools.length ? tools.join(", ") : "*"})\n`;
  return Math.round((2 * line.length) / 4.3);
};

/** Borradores y tareas de prueba sin guardar: sobreviven a cambiar de vista (sin preguntas al salir).
 *  Los agentes nuevos tienen cada uno su id (`nuevo-…`): empezar otro no pisa uno sin guardar. */
const drafts = new Map<string, { def: AgentDef; testTask: string }>();
const isDraftId = (id: string) => id.startsWith("nuevo");

/** Un agente nuevo nace con una figura que no se confunda con las que ya hay. */
const withFigure = (def: AgentDef, list: AgentItem[] | null): AgentDef => ({
  ...def,
  figure: figureText(freshFigure([...Object.values(BUILTIN_FACE).map((b) => b.figure), ...(list ?? []).map(figureOf), ...[...drafts].filter(([k]) => isDraftId(k)).map(([, d]) => figureOf(d.def))])),
});

/** Abre un agente nuevo con `entry` (su propio borrador). */
function openNewDraft(entry: { def: AgentDef; testTask: string }) {
  const id = `nuevo-${Date.now().toString(36)}`;
  drafts.set(id, entry);
  navigate({ kind: "team", tab: "agents", agent: id });
}

/** La lista compartida con los selectores de «quién lo hace» (work/workers.ts); al entrar, al día. */
function useAgents() {
  const list = useAgentList();
  const error = useAgentsError();
  useEffect(() => {
    void reloadAgents();
  }, []);
  return { list, error: error && cantRead("los agentes", error), reload: reloadAgents, old: agentsNeedRestart() };
}

// ─────────────────────────── Lista ───────────────────────────

export function AgentsTab({ open }: { open?: string }) {
  const { list, error, reload, old } = useAgents();
  if (open) return <AgentDetail key={open} id={open} list={list} error={error} reload={reload} />;
  return <AgentList list={list} error={error} reload={reload} old={old} />;
}

function AgentList({ list, error, reload, old }: { list: AgentItem[] | null; error: string | null; reload: () => void; old: boolean }) {
  const [text, setText] = useDraft("agente-nuevo");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useTall(ref, text);
  const projects = useWork((s) => s.projects);
  const mine = list ?? [];
  const overridden = new Set(mine.map((a) => a.builtin).filter(Boolean));
  // Agentes nuevos sin guardar (se ven: empezar otro no los pisa).
  const pending = [...drafts.entries()].filter(([k, p]) => isDraftId(k) && (p.def.label.trim() || p.def.instructions.trim() || p.def.description.trim()));

  async function draft() {
    const t = text.trim();
    if (!t) {
      ref.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const d = await agentDraft(t);
      const entry = {
        def: withFigure({ ...blank(), label: d.label, description: d.description, instructions: d.instructions, caps: d.caps, thinking: d.thinking, maxTurns: d.maxTurns }, list),
        testTask: d.testTask,
      };
      if (typed.get("agente-nuevo")?.trim() === t) setText("");
      // Tarda: si ya te fuiste de la lista de agentes, no te saca de donde estás.
      const r = currentRoute();
      if (r.kind === "team" && (r.tab ?? "agents") === "agents" && !r.agent) openNewDraft(entry);
      else {
        const id = `nuevo-${Date.now().toString(36)}`;
        drafts.set(id, entry);
        notify(`Borrador listo: ${entry.def.label}.`, { action: { label: "Abrir", run: () => navigate({ kind: "team", tab: "agents", agent: id }) } });
      }
    } catch (e) {
      notify(needsRestart(e) ? "Reinicia Pilas para crear agentes" : `No salió el borrador: ${errText(e)}`, { tone: "error" });
    } finally {
      setBusy(false);
    }
  }

  /** `state`: si ya se probó; `where`: si solo vale en un proyecto. */
  const row = (key: string, figure: Figure, label: string, desc: string, model: string, caps: AgentCaps, state: ReactNode, where: string | null, onOpen: () => void) => (
    <button type="button" className="ag-row" key={key} data-flip={key} onClick={onOpen}>
      <AgentFigure figure={figure} />
      <span className="ag-main">
        <span className="ag-name">{label}</span>
        <span className="ag-desc" title={desc}>
          {desc || "sin «cuándo usarlo»"}
        </span>
      </span>
      <span className="ag-meta">
        <span className="ag-how">
          <span title={model}>{model}</span>
          <span>{CAPS[caps][0]}</span>
        </span>
        <span className="ag-state">
          <span>{state}</span>
          {where && <span title={where}>{where}</span>}
        </span>
      </span>
      <Icon name="chevr" small className="ag-chev" />
    </button>
  );
  const where = (a: AgentItem) => (a.projectId ? `solo en ${projects.find((p) => p.id === a.projectId)?.name ?? "un proyecto"}` : null);

  const box = useRef<HTMLDivElement>(null);
  useFlip(box, [list, pending.length], { ready: list !== null });
  return (
    <ViewBody ref={box}>
      {old && <p className="team-restart">Reinicia Pilas ({QUIT_FROM} y ábrela otra vez) para crear y probar agentes.</p>}
      <div className="surface team-card ag-new">
        <h2>Agente nuevo</h2>
        <p>
          Dile en una frase qué necesitas. El modelo para tareas nuevas escribe un borrador —nombre, cuándo usarlo, instrucciones, permisos— y una tarea para
          probarlo; lo ajustas y lo pruebas antes de guardarlo.
        </p>
        <div className="reply-box">
          <textarea
            ref={ref}
            rows={1}
            value={text}
            disabled={busy}
            aria-label="Qué necesitas de este agente"
            placeholder="p. ej. «que revise que mis pantallas se vean bien a 1040 y 1670 px»"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void draft();
              }
            }}
          />
          <Button variant="primary" sending={busy} onClick={() => void draft()}>
            {busy ? "Escribiendo…" : "Escribir borrador"}
          </Button>
        </div>
        <div className="ag-alt">
          <button
            type="button"
            className="linkbtn"
            onClick={() => openNewDraft({ def: withFigure(blank(), list), testTask: "" })}
          >
            Empezar en blanco
          </button>
          <span className="ag-opt">· Se guarda como archivo en la carpeta de agentes de Pilas (o en la del proyecto, si solo vale ahí).</span>
        </div>
      </div>

      <div className="team-group" data-flip="tuyos">
        <div className="team-ghead">
          <Icon name="agent" />
          <h2 className="team-gtitle">Tuyos</h2>
          <span className="team-n">{mine.length}</span>
          <span className="rule" />
          <span className="team-side ag-opt">el modelo principal los llama cuando la tarea lo pide</span>
        </div>
        <div className="surface team-card">
          {list === null && <div className="team-note"><Empty line loading error={error} onRetry={reload} /></div>}
          {list !== null && mine.length === 0 && pending.length === 0 && <div className="team-note">Todavía no tienes agentes. Empieza con una frase arriba.</div>}
          {pending.map(([pid, p]) =>
            row(
              pid,
              figureOf(p.def),
              p.def.label || "Agente nuevo",
              p.def.description,
              p.def.model ? modelName(p.def.model) : "el de la tarea",
              p.def.caps,
              "borrador sin guardar",
              null,
              () => navigate({ kind: "team", tab: "agents", agent: pid }),
            ),
          )}
          {mine.map((a) =>
            row(
              a.path ?? a.name,
              figureOf(a),
              a.label,
              a.description,
              a.model ? modelName(a.model) : "el de la tarea",
              a.caps,
              a.lastTest ? (
                <>
                  <span className={a.lastTest.ok === a.lastTest.of ? "ok" : "bad"}>
                    <Icon name={a.lastTest.ok === a.lastTest.of ? "check" : "alert"} small />
                  </span>
                  probado {fmtSince(a.lastTest.at)}
                </>
              ) : (
                "sin probar"
              ),
              where(a),
              () => navigate({ kind: "team", tab: "agents", agent: a.path ?? a.name }),
            ),
          )}
        </div>
      </div>

      <div className="team-group" data-flip="serie">
        <div className="team-ghead">
          <Icon name="agent" />
          <h2 className="team-gtitle">De serie</h2>
          <span className="team-n">{BUILTINS.length}</span>
          <span className="rule" />
          <span className="team-side ag-opt">personalízalos para cambiar su modelo o sus instrucciones</span>
        </div>
        <div className="surface team-card">
          {BUILTINS.map((b) =>
            row(
              b.type,
              BUILTIN_FACE[b.type].figure,
              b.label,
              b.summary,
              "el de la tarea",
              b.caps,
              overridden.has(b.type) ? "personalizado" : "de serie",
              null,
              () => navigate({ kind: "team", tab: "agents", agent: `serie:${b.type}` }),
            ),
          )}
        </div>
      </div>
    </ViewBody>
  );
}

// ─────────────────────────── Un agente ───────────────────────────

/** La tarea con que lo pruebas, aparte: escribirla no lo deja «sin guardar». */
const tasksOf = new Map<string, string>();

function AgentDetail({ id, list, error, reload }: { id: string; list: AgentItem[] | null; error: string | null; reload: () => Promise<AgentItem[]> }) {
  const builtin = id.startsWith("serie:") ? BUILTINS.find((b) => `serie:${b.type}` === id) : undefined;
  const saved = useMemo(() => (builtin || isDraftId(id) ? null : (list?.find((a) => (a.path ?? a.name) === id) ?? null)), [builtin, id, list]);
  const [def, setDef] = useState<AgentDef | null>(() => drafts.get(id)?.def ?? null);
  const [testTask, setTestTask] = useState(() => drafts.get(id)?.testTask ?? tasksOf.get(id) ?? "");
  const [saving, setSaving] = useState(false);
  /** Con poco ancho no caben lado a lado: cuál se ve. */
  const [part, setPart] = useState<"def" | "test">("def");

  // Lo guardado llega después (la lista carga): parte de ahí si no hay un borrador.
  useEffect(() => {
    if (def || builtin) return;
    if (saved) setDef({ ...saved });
  }, [saved, def, builtin]);
  // Guardar el borrador al salir y en cada cambio (sin preguntas al cambiar de vista).
  // Su archivo cambió por fuera y no lo tocaste: el nuevo.
  const [was, setWas] = useState(saved);
  if (was !== saved) {
    setWas(saved);
    if (saved && was && def && shape(def) === shape(was)) setDef({ ...saved });
  }
  useEffect(() => {
    if (!def) return;
    if (testTask) tasksOf.set(id, testTask);
    else tasksOf.delete(id);
    if (saved && shape(def) === shape(saved)) drafts.delete(id);
    else drafts.set(id, { def, testTask });
  }, [def, testTask, id, saved]);

  if (builtin) return <BuiltinDetail b={builtin} list={list} />;
  if (!def) return list === null ? <Empty loading error={error} onRetry={reload} /> : (
      <Empty icon="agent" title="Ese agente ya no está" action={<Button onClick={() => navigate({ kind: "team", tab: "agents" })}>Ver los que hay</Button>}>
        Se borró o cambió de archivo.
      </Empty>
    );
  const dirty = !saved || shape(def) !== shape(saved);
  const isNew = isDraftId(id);
  const set = (p: Partial<AgentDef>) => setDef((d) => (d ? { ...d, ...p } : d));

  async function save() {
    if (!def) return;
    setSaving(true);
    try {
      const out = await agentSave(def, saved?.path ?? null);
      drafts.delete(id);
      if (testTask) drafts.set(out.path!, { def: out, testTask });
      await reload();
      notify(`Guardado: ${out.label}. Desde la próxima tarea el modelo principal lo puede llamar.`);
      if (out.path !== id) navigate({ kind: "team", tab: "agents", agent: out.path! });
    } catch (e) {
      notify(needsRestart(e) ? "Reinicia Pilas para guardar agentes" : errText(e), { tone: "error" });
    } finally {
      setSaving(false);
    }
  }
  async function remove() {
    if (!saved?.path) return;
    try {
      const r = await agentDelete(saved.path);
      drafts.delete(id);
      await reload();
      navigate({ kind: "team", tab: "agents" });
      // Si un proyecto o una rutina lo tenía como «quién lo hace», fallará hasta restaurarlo: se dice.
      const uses = r.usedBy?.length ? ` Lo usa${r.usedBy.length > 1 ? "n" : ""} ${r.usedBy.join(", ")}: fallará${r.usedBy.length > 1 ? "n" : ""} hasta que lo restaures o elijas otro.` : "";
      notify(`Eliminaste «${saved.label}».${uses}`, {
        ms: uses ? 9000 : undefined,
        undo: () =>
          void agentRestore(r)
            .then(reload)
            .catch((e) => notify(errText(e), { tone: "error" })),
      });
    } catch (e) {
      notify(errText(e), { tone: "error" });
    }
  }
  const more = saved
    ? [
        {
          key: "dup",
          label: "Duplicar",
          hint: "una copia sin guardar para cambiarla",
          onSelect: () => openNewDraft({ def: withFigure({ ...def, label: `${def.label} (copia)`, name: "", path: null, builtin: null }, list), testTask }),
        },
        { key: "open", label: "Abrir el archivo", hint: saved.path ?? "", onSelect: () => void openPath(saved.path!).catch((e) => notify(errText(e), { tone: "error" })) },
        { key: "del", label: "Eliminar", hint: "se puede deshacer unos segundos", onSelect: () => void remove() },
      ]
    : [];

  return (
    <div className="ag-wrap" onKeyDown={(e) => modKey(e) && e.key === "Enter" && dirty && !saving && (e.preventDefault(), void save())}>
      <div className="ag-head">
        <div className="ag-crumb">
          <button type="button" onClick={() => navigate({ kind: "team", tab: "agents" })}>
            Agentes
          </button>
          <Icon name="chevr" small />
        </div>
        <div className="ag-titlerow">
          <FigureButton def={def} onPick={(f) => set({ figure: figureText(f) })} />
          <input className="ag-title" value={def.label} placeholder="Nombre del agente" onChange={(e) => set({ label: e.target.value })} aria-label="Nombre del agente" />
          {dirty && <span className="ag-dirty">{isNew ? "Borrador sin guardar" : "Cambios sin guardar"}</span>}
          {saved && <MoreMenu below options={more} label="Más acciones del agente" />}
          {dirty && saved && (
            <Button variant="ghost" onClick={() => (drafts.delete(id), setDef({ ...saved }))}>
              Descartar<span className="ag-opt"> cambios</span>
            </Button>
          )}
          <Button variant={dirty ? "primary" : "secondary"} disabled={!dirty} kbd="Ctrl Enter" sending={saving} onClick={() => void save()}>
            Guardar
          </Button>
        </div>
        <div className="ag-sub">
          {isNew
            ? "Nadie lo puede llamar hasta que lo guardes."
            : def.builtin
              ? `Personaliza «${BUILTINS.find((b) => b.type === def.builtin)?.label}»: reemplaza al de serie.`
              : `Lo llama el modelo principal como «${saved?.name ?? def.name}».`}
        </div>
      </div>
      <ViewTabs className="ag-parts" label="Partes del agente" value={part} onPick={setPart} tabs={[{ key: "def", label: "Definición" }, { key: "test", label: "Probar" }]} />
      <div className="ag-detail" data-part={part}>
        <div className="ag-col">
          <Definition def={def} set={set} />
        </div>
        <div className="ag-col ag-col--test">
          <Probe def={def} saved={saved} testTask={testTask} setTestTask={setTestTask} onUseModel={(m) => set({ model: m })} />
        </div>
      </div>
    </div>
  );
}

/** La figura junto al nombre: un clic abre las siluetas y los colores; se cambia al momento y se guarda con lo demás. */
function FigureButton({ def, onPick }: { def: AgentDef; onPick: (f: Figure) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const f = figureOf(def);
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
    const away = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);
  return (
    <span
      ref={box}
      className="ag-fig"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        box.current?.querySelector("button")?.focus();
      }}
    >
      <button type="button" className="ag-pic" aria-haspopup="dialog" aria-expanded={open} aria-label={`Cambiar la figura (${SHAPE_NAME[f.shape]}, ${HUE_NAME[f.hue]})`} title="Cambiar la figura" onClick={() => setOpen((v) => !v)}>
        <AgentFigure figure={f} size={36} />
      </button>
      {open && (
        <div ref={leaves} className="fig-pop" role="dialog" aria-label="Figura del agente">
          <h3 id="fig-shape">Silueta</h3>
          <div className="fig-grid" role="radiogroup" aria-labelledby="fig-shape" onKeyDown={rovingKeys}>
            {SHAPES.map((s) => (
              <button key={s} type="button" role="radio" aria-checked={s === f.shape} tabIndex={tabStop(s === f.shape)} aria-label={SHAPE_NAME[s]} title={SHAPE_NAME[s]} onClick={() => onPick({ ...f, shape: s })}>
                <AgentFigure figure={{ ...f, shape: s }} size={24} />
              </button>
            ))}
          </div>
          <h3 id="fig-hue">Color</h3>
          <div className="fig-grid is-hues" role="radiogroup" aria-labelledby="fig-hue" onKeyDown={rovingKeys}>
            {HUE_NAME.map((n, hue) => (
              <button key={n} type="button" role="radio" aria-checked={hue === f.hue} tabIndex={tabStop(hue === f.hue)} aria-label={n} title={n} onClick={() => onPick({ ...f, hue })}>
                <i style={{ "--c": `var(--cat-${hue})` } as CSSProperties} />
              </button>
            ))}
          </div>
        </div>
      )}
    </span>
  );
}

function BuiltinDetail({ b, list }: { b: Builtin; list: AgentItem[] | null }) {
  const mine = list?.find((a) => a.builtin === b.type);
  return (
    <div className="ag-wrap">
      <div className="ag-head">
        <div className="ag-crumb">
          <button type="button" onClick={() => navigate({ kind: "team", tab: "agents" })}>
            Agentes
          </button>
          <Icon name="chevr" small />
        </div>
        <div className="ag-titlerow">
          <AgentFigure figure={BUILTIN_FACE[b.type].figure} size={36} />
          <h1 className="ag-h1">{b.label}</h1>
          {mine ? (
            <Button variant="primary" onClick={() => navigate({ kind: "team", tab: "agents", agent: mine.path ?? mine.name })}>
              Abrir tu versión
            </Button>
          ) : (
            <Button variant="primary" onClick={() => openNewDraft({ def: customize(b), testTask: "" })}>
              Personalizar
            </Button>
          )}
        </div>
        <div className="ag-sub">De serie (pi-subagents). «Personalizar» crea tu copia con su mismo nombre: la tuya lo reemplaza.</div>
      </div>
      <ViewBody className="ag-builtin">
        <p>{b.summary}</p>
        <div className="form-field">
          <label>Qué puede hacer</label>
          <p className="ag-hint">
            {CAPS[b.caps][0]}: {CAPS[b.caps][1]}
          </p>
        </div>
        <div className="form-field">
          <label>Cuándo usarlo (lo que lee el modelo principal)</label>
          <p className="ag-hint">{b.description}</p>
        </div>
        <div className="form-field">
          <label>Instrucciones</label>
          {b.instructions ? <pre className="ag-pre">{b.instructions}</pre> : <p className="ag-hint">Hereda las del modelo principal (sus reglas y las de tu proyecto).</p>}
        </div>
      </ViewBody>
    </div>
  );
}

function Definition({ def, set }: { def: AgentDef; set: (p: Partial<AgentDef>) => void }) {
  const c = useModels();
  const projects = useWork((s) => s.projects);
  // Un agente corre en Pi (pi-subagents): Claude Code no puede ser su modelo.
  const models = c ? filterModels(c.models, c.enabledPatterns).filter((m) => !CLI_PROVIDERS.includes(m.provider)).map((m) => `${m.provider}/${m.id}`) : [];
  if (def.model && !models.includes(def.model)) models.unshift(def.model);
  const tools = def.tools.length ? def.tools : CAP_TOOLS[def.caps];
  const append = def.promptMode === "append";
  // «no», solo si su modelo se puede apagar (Pi sube los demás al más bajo: GLM-5.4, Qwen4).
  const levels = def.model ? c?.models.find((m) => `${m.provider}/${m.id}` === def.model)?.thinking?.levels : undefined;
  const think = levels && !levels.includes("off") ? THINK.slice(1) : THINK;
  const chosen = def.thinking ?? "medio";
  return (
    <div className="ag-in">
      <h2>Definición</h2>
      <div className="form-field">
        <div className="ag-lbl">
          <label htmlFor="f-desc">Cuándo usarlo</label>
          <span title="pi-subagents lo lista en la herramienta Agent y en la de flujos: va en el prompt de cada tarea">≈ {listingTokens(def)} tokens en cada tarea</span>
        </div>
        <textarea className="well ag-area" id="f-desc" rows={3} value={def.description} onChange={(e) => set({ description: e.target.value })} />
        <span className="ag-hint">Lo lee el modelo principal para decidir si lo llama: corto y concreto.</span>
      </div>
      {!append && (
        <div className="form-field">
          <div className="ag-lbl">
            <label htmlFor="f-instr">Instrucciones</label>
            <span>≈ {Math.round(def.instructions.length / 3.6)} tokens</span>
          </div>
          <textarea className="well ag-area ag-area--tall" id="f-instr" value={def.instructions} onChange={(e) => set({ instructions: e.target.value })} />
          <span className="ag-hint">Son todo su prompt: solo sabe lo que dice aquí y la tarea que le pasen.</span>
        </div>
      )}
      <div className="ag-two">
        <div className="form-field">
          <label htmlFor="f-model">Modelo</label>
          <Select id="f-model" variant="button" className="team-model" ariaLabel="Modelo" value={def.model ?? ""} onChange={(v) => set({ model: v || null })} options={[{ value: "", label: "El de la tarea" }, ...models.map((m) => ({ value: m, label: modelName(m), group: providerName(m.slice(0, m.indexOf("/"))) }))]} />
        </div>
        <div className="form-field">
          <label id="f-think-lbl">Pensamiento</label>
          <Segmented block labelledBy="f-think-lbl" value={think.includes(chosen) ? chosen : think[0]} onChange={(t) => set({ thinking: t })} options={think.map((t) => ({ value: t, label: t }))} />
        </div>
      </div>
      <div className="form-field">
        <label id="f-caps">Qué puede hacer</label>
        <div className="ag-caps" role="radiogroup" aria-labelledby="f-caps" onKeyDown={rovingKeys}>
          {(Object.keys(CAPS) as AgentCaps[]).map((k) => (
            <button key={k} type="button" className="surface ag-cap" role="radio" aria-checked={def.caps === k} tabIndex={tabStop(def.caps === k)} onClick={() => set({ caps: k, tools: [] })}>
              <span className="dot" />
              <b>{CAPS[k][0]}</b>
              <small>{CAPS[k][1]}</small>
            </button>
          ))}
        </div>
        {def.caps !== "todo" && (
          <Fold label="Elegir herramientas una por una" value={`${tools.length} de ${TOOLS.length}`}>
            <div className="ag-tool-grid">
              {TOOLS.map(([k, label]) => (
                <label key={k}>
                  <input
                    type="checkbox"
                    checked={tools.includes(k)}
                    onChange={(e) => {
                      const next = e.target.checked ? [...tools, k] : tools.filter((t) => t !== k);
                      set({ tools: JSON.stringify(next) === JSON.stringify(CAP_TOOLS[def.caps]) ? [] : next });
                    }}
                  />{" "}
                  {label}
                </label>
              ))}
            </div>
          </Fold>
        )}
      </div>
      <div className="ag-two">
        <div className="form-field">
          <label htmlFor="f-turns">Límite de pasos</label>
          <input className="well" id="f-turns" type="number" min={0} max={200} value={def.maxTurns} onChange={(e) => set({ maxTurns: Math.max(0, Math.min(200, Number(e.target.value) || 0)) })} />
          <span className="ag-hint">Al llegar, entrega lo que tenga. 0 = sin límite.</span>
        </div>
        <div className="form-field">
          <label htmlFor="f-scope">Vale en</label>
          <Select id="f-scope" variant="button" className="team-model" ariaLabel="Vale en" value={def.projectId ?? ""} onChange={(v) => set({ projectId: v || null })} options={[{ value: "", label: "Todos los proyectos" }, ...projects.map((p) => ({ value: p.id, label: `Solo en ${p.name}` }))]} />
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────── Probar ───────────────────────────

let lastWhere: string | null = null;

function Probe({
  def,
  saved,
  testTask,
  setTestTask,
  onUseModel,
}: {
  def: AgentDef;
  saved: AgentItem | null;
  testTask: string;
  setTestTask: (s: string) => void;
  onUseModel: (m: string) => void;
}) {
  const c = useModels();
  const projects = useWork((s) => s.projects);
  const visible = c ? filterModels(c.models, c.enabledPatterns).filter((m) => !CLI_PROVIDERS.includes(m.provider)).map((m) => `${m.provider}/${m.id}`) : [];
  const own = def.model ?? c?.defaultModel ?? "";
  const [picked, setPicked] = useState<string[]>(() => (own ? [own] : []));
  // El catálogo llega después: el suyo queda elegido de entrada.
  useEffect(() => {
    if (own) setPicked((p) => (p.length ? p : [own]));
  }, [own]);
  const [where, setWhere] = useState<string>(() => lastWhere ?? def.projectId ?? projects.find((p) => p.id !== "general")?.id ?? "");
  const [run, setRun] = useState<TestRun | null>(null);
  const [starting, setStarting] = useState(false);
  const [past, setPast] = useState<PastTest[]>([]);
  const name = saved?.name ?? "";

  const loadPast = useCallback(() => {
    if (!name) return;
    void agentTests(name)
      .then(setPast)
      .catch(() => setPast([]));
  }, [name]);
  useEffect(loadPast, [loadPast]);
  // La tarea de la última prueba, una sola vez (después se puede vaciar para escribir otra).
  const seeded = useRef(false);
  useEffect(() => {
    if (seeded.current || !past.length) return;
    seeded.current = true;
    if (!testTask && past[0]?.task) setTestTask(past[0].task);
  }, [past, testTask, setTestTask]);
  // Una prueba que sigue corriendo (se cambió de vista o se guardó): se retoma, no se lanza otra encima.
  useEffect(() => {
    if (!name) return;
    void agentTestActive(name)
      .then((r) => r && setRun((cur) => cur ?? r))
      .catch(() => undefined);
  }, [name]);

  // Mientras corre, seguirla.
  useEffect(() => {
    if (!run || run.done) return;
    let misses = 0;
    const t = setInterval(() => {
      void agentTestStatus(run.id)
        .then((r) => {
          misses = 0;
          setRun(r);
          if (r.done) loadPast();
        })
        .catch((e) => {
          if (++misses < 5) return;
          clearInterval(t);
          setRun(null);
          notify(cantRead("cómo va la prueba", e), { tone: "error" });
        });
    }, 800);
    return () => clearInterval(t);
  }, [run, loadPast]);

  const running = !!run && !run.done;
  async function start() {
    if (!testTask.trim()) {
      notify("Escribe una tarea de prueba", { tone: "error" });
      return;
    }
    setStarting(true);
    try {
      lastWhere = where;
      setRun(await agentTest({ ...def, name: def.name || saved?.name || "" }, testTask, picked, where || null));
    } catch (e) {
      notify(needsRestart(e) ? "Reinicia Pilas para probar agentes" : errText(e), { tone: "error" });
    } finally {
      setStarting(false);
    }
  }
  const options = [...new Set([own, ...visible].filter(Boolean))];

  return (
    <div className="ag-in">
      <h2>
        Probar<span className="ag-h2-side">en una copia: tus archivos no cambian</span>
      </h2>
      <div className="surface team-card ag-testbox">
        <div className="form-field">
          <label htmlFor="t-task">Tarea de prueba</label>
          <textarea className="well ag-area" id="t-task" rows={3} value={testTask} placeholder="Algo concreto que este agente debería saber hacer" onChange={(e) => setTestTask(e.target.value)} />
        </div>
        <div className="form-field">
          <label htmlFor="t-where">Dónde</label>
          <Select id="t-where" variant="button" className="team-model" ariaLabel="Dónde" value={where} onChange={setWhere} options={[...projects.map((p) => ({ value: p.id, label: `Copia de ${p.name}` })), { value: "", label: "Carpeta vacía" }]} />
        </div>
        <div className="form-field">
          <label>
            Con qué modelos <span className="optional">(hasta 3, para comparar)</span>
          </label>
          <div className="ag-chips">
            {options.map((m) => (
              <button
                key={m}
                type="button"
                className="ag-chip"
                aria-pressed={picked.includes(m)}
                onClick={() =>
                  setPicked((p) => (p.includes(m) ? p.filter((x) => x !== m) : p.length >= 3 ? (notify("Hasta 3 modelos a la vez"), p) : [...p, m]))
                }
              >
                {modelName(m)}
                {m === own && <span className="k"> · el suyo</span>}
              </button>
            ))}
          </div>
        </div>
        <div className="ag-testacts">
          <Button variant="primary" icon="play" sending={starting} disabled={running || picked.length === 0} onClick={() => void start()}>
            {running ? "Probando…" : picked.length > 1 ? `Probar con ${picked.length} modelos` : "Probar"}
          </Button>
        </div>
      </div>
      {run?.runs.map((r) => (
        <ResultCard key={r.model} r={r} own={own} onUse={onUseModel} />
      ))}
      {past.length > 0 && (
        <Fold label="Pruebas anteriores" value={past.length}>
          <ul className="ag-hist">
            {past.map((p) => (
              <li key={p.id}>
                <span className="ag-hist-runs">
                  {p.runs.map((r) => (
                    <span key={r.model} className={r.ok ? "ok" : "bad"} title={r.error ?? r.text.slice(0, 200)}>
                      <Icon name={r.ok ? "check" : "alert"} small /> {modelName(r.model)} · {dur(r.ms)}
                    </span>
                  ))}
                </span>
                <span className="ag-hist-task" title={p.task}>
                  {p.task}
                </span>
                <span className="when">
                  {fmtSince(p.at)}
                  {p.instructions !== def.instructions && " · instrucciones de antes"}
                </span>
              </li>
            ))}
          </ul>
        </Fold>
      )}
    </div>
  );
}

function ResultCard({ r, own, onUse }: { r: ModelTestRun; own: string; onUse: (m: string) => void }) {
  const [steps, setSteps] = useState(false);
  const res: TestResult | null = r.result;
  const name = modelName(r.model);
  const tools = res?.tools ?? r.tools;
  const blocked = tools.filter((t) => t.blocked);
  if (!res) {
    const last = tools[tools.length - 1];
    return (
      <div className="surface team-card ag-res">
        <div className="ag-res-head">
          <span className="spin" />
          <b>{name}</b>
          <span className="when">{r.waiting ? "espera su turno (un modelo local a la vez)" : r.phase === "copy" ? "preparando la copia…" : `paso ${r.turns || 1}`}</span>
        </div>
        {last && (
          <div className="ag-steps">
            <Step t={last} />
          </div>
        )}
      </div>
    );
  }
  const changes = res.changes ?? [];
  return (
    <div className={`surface team-card ag-res${res.ok ? "" : " is-fail"}`}>
      <div className="ag-res-head">
        <span className={res.ok ? "ok" : "bad"}>
          <Icon name={res.ok ? "check" : "fail"} />
        </span>
        <b>{name}</b>
        <span className="when">{res.where}</span>
      </div>
      <div className="ag-facts">
        <Tag small>{dur(res.ms)}</Tag>
        <Tag small>
          {tools.length} {tools.length === 1 ? "herramienta" : "herramientas"}
        </Tag>
        {res.tokens && <Tag small>{Math.round(res.tokens.total / 1000)}K tokens</Tag>}
        {changes.length > 0 && (
          <Tag small title={changes.map((c) => `${c.status} ${c.path}`).join("\n")}>
            cambió {changes.length} {changes.length === 1 ? "archivo" : "archivos"}
          </Tag>
        )}
      </div>
      {res.error && <div className="ag-err">{res.error}</div>}
      {res.text && (
        <div className="ag-res-body">
          <Markdown text={res.text} />
        </div>
      )}
      {(blocked.length > 0 || res.denied.length > 0) && (
        <div className="ag-warn">
          <Icon name="alert" small />
          <span>
            Intentó lo que no podía:{" "}
            {/* Lo negado por permisos aparece como herramienta bloqueada y como pregunta: una sola vez. */}
            {(blocked.length ? blocked.map((t) => describeTool({ name: t.name, args: t.args, output: "", status: "done" }).title) : res.denied.map((d) => d.slice(0, 120)))
              .slice(0, 4)
              .join(" · ")}
            . Si pasa seguido, dilo en las instrucciones o cambia «Qué puede hacer».
          </span>
        </div>
      )}
      {steps && (
        <div className="ag-steps">
          {tools.map((t) => (
            <Step key={t.id} t={t} />
          ))}
        </div>
      )}
      <div className="ag-res-acts">
        {tools.length > 0 && (
          <Button variant="ghost" size="sm" onClick={() => setSteps((v) => !v)}>
            {steps ? "Ocultar pasos" : `Ver pasos (${tools.length})`}
          </Button>
        )}
        {r.model !== own && res.ok && (
          <Button size="sm" onClick={() => onUse(r.model)}>
            Usar {name}
          </Button>
        )}
      </div>
    </div>
  );
}

function Step({ t }: { t: { name: string; args: Record<string, unknown>; status: string; output: string; blocked?: boolean } }) {
  const info = describeTool({ name: t.name, args: t.args, output: t.output, status: t.status === "running" ? "running" : t.status === "error" ? "error" : "done" });
  return (
    <div className={`ag-step${t.status === "error" ? " is-error" : ""}`} title={t.output.slice(0, 400)}>
      {t.status === "running" ? <span className="spin" /> : <Icon name={t.status === "error" ? "alert" : info.icon} small />}
      <span>{info.title}</span>
    </div>
  );
}
