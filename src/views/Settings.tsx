/**
 * Ajustes (F1.13): lo que vale para todos los proyectos. Modelos (para tareas nuevas y el barato de
 * títulos y retrospectivas), permisos, memoria global con su núcleo, skills globales, las últimas
 * retrospectivas y salir de Pilas. Cada proyecto puede cambiar modelo y permisos en su encabezado.
 */
import { useEffect, useState } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import { PERM_HELP, type PermMode } from "../components/chat";
import { Section, toast, toastError } from "../components/ui";
import { navigate } from "../nav";
import { ModelSelect, reloadModels, useModels } from "../work/models";
import {
  getSetting,
  knowledgeGlobal,
  notifyTest,
  permissionsGlobal,
  quitApp,
  setDefaultModel,
  setGlobalPermissions,
  setSetting,
  setMaxActive,
  setTurnCaps,
  costsByProject,
  fmtUsd,
  monthStart,
  type ProjectCost,
  CHEAP_MODEL_KEY,
  MAX_ACTIVE_KEY,
  NOTIFY_KEY,
  TURN_CAPS_KEY,
} from "../work/api";
import { NotesSection, RetrosSection, SkillsSection, useKnowledge } from "./Knowledge";

const DEFAULT_CHEAP = "zai/glm-5-turbo";
/** broker.rs: z.ai aceptó 6 peticiones a la vez por modelo y la 7.ª falló; 5 deja margen. */
const DEFAULT_ZAI_CAP = 5;

/** Ajustes › Gasto (F2.9): cuánto lleva cada proyecto este mes y en total. */
function SpendSection() {
  const [rows, setRows] = useState<ProjectCost[] | null>(null);
  useEffect(() => {
    void costsByProject(monthStart()).then(setRows).catch(toastError);
  }, []);
  const month = rows?.reduce((a, r) => a + r.since, 0) ?? 0;
  const total = rows?.reduce((a, r) => a + r.total, 0) ?? 0;
  const monthName = new Date().toLocaleDateString("es-MX", { month: "long" });
  return (
    <Section title="Gasto" extra={rows && rows.length > 0 && <span className="muted small">{fmtUsd(month)} en {monthName} · {fmtUsd(total)} en total</span>}>
      {!rows ? (
        <p className="muted small">Cargando…</p>
      ) : rows.length === 0 ? (
        <p className="empty-note">Todavía no hay ejecuciones con costo.</p>
      ) : (
        <table className="spend-table">
          <thead>
            <tr>
              <th>Proyecto</th>
              <th className="num">{monthName}</th>
              <th className="num">Total</th>
              <th className="num" title="Ejecuciones (intentos) de sus tareas">Ejecuciones</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.projectId}>
                <td>
                  <button className="link" onClick={() => navigate({ kind: "project", id: r.projectId })}>
                    {r.name}
                  </button>
                </td>
                <td className="num">{fmtUsd(r.since)}</td>
                <td className="num">{fmtUsd(r.total)}</td>
                <td className="num">{r.runs}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted small">
        Modelos, Claude Code y subagentes, con el precio de cada modelo: si pagas una suscripción, es lo que equivaldría, no lo que se te cobra.
      </p>
    </Section>
  );
}

export function SettingsView() {
  const { k, error, reload } = useKnowledge(knowledgeGlobal, "global");
  const catalog = useModels();
  const [cheap, setCheap] = useState("");
  const [perm, setPerm] = useState<PermMode>("seguro");
  const [caps, setCaps] = useState<Record<string, number>>({});
  const [maxActive, setMaxActiveState] = useState(4);
  const [notify, setNotify] = useState(true);

  useEffect(() => {
    void getSetting(CHEAP_MODEL_KEY).then((v) => setCheap(v ?? "")).catch(() => undefined);
    void getSetting(NOTIFY_KEY)
      .then((v) => setNotify(v !== "0"))
      .catch(() => undefined);
    void getSetting(MAX_ACTIVE_KEY)
      .then((v) => v && setMaxActiveState(Number(v) || 4))
      .catch(() => undefined);
    void getSetting(TURN_CAPS_KEY)
      .then((v) => {
        try {
          setCaps(v ? JSON.parse(v) : {});
        } catch {
          setCaps({});
        }
      })
      .catch(() => undefined);
    void permissionsGlobal()
      .then((m) => m && setPerm(m))
      .catch(() => undefined);
  }, []);

  async function pickDefault(v: string) {
    if (!v) return;
    try {
      await setDefaultModel(v);
      await reloadModels();
      toast(`Tareas nuevas: ${v}`);
    } catch (e) {
      toastError(e);
    }
  }
  async function pickCheap(v: string) {
    try {
      await setSetting(CHEAP_MODEL_KEY, v);
      setCheap(v);
      toast(`Modelo barato: ${v || DEFAULT_CHEAP}`);
    } catch (e) {
      toastError(e);
    }
  }
  async function pickMaxActive(n: number) {
    if (!Number.isInteger(n) || n < 1 || n > 8) return;
    try {
      await setMaxActive(n);
      setMaxActiveState(n);
      toast(`Hasta ${n} ${n === 1 ? "tarea" : "tareas"} trabajando a la vez`);
    } catch (e) {
      toastError(e);
    }
  }
  async function pickZaiCap(n: number) {
    if (!Number.isInteger(n) || n < 1 || n > 20) return;
    const next = { ...caps, "zai/*": n };
    try {
      await setTurnCaps(next);
      setCaps(next);
      toast(`z.ai: ${n} a la vez por modelo`);
    } catch (e) {
      toastError(e);
    }
  }
  async function pickPerm(m: PermMode) {
    try {
      await setGlobalPermissions(m);
      setPerm(m);
      toast(`Permisos para conversaciones nuevas: ${m}`);
    } catch (e) {
      toastError(e);
    }
  }

  const core = k?.coreText?.trim();
  return (
    <div className="settings">
      <header className="view-head">
        <div className="view-title">
          <h1>Ajustes</h1>
          <div className="view-sub muted">Lo que vale para todos los proyectos. Cada proyecto puede usar otro modelo y otros permisos (en su encabezado).</div>
        </div>
      </header>
      <div className="knowledge-cols">
        <div>
          <Section title="Modelos">
            <label className="setting-row">
              <span>Para tareas nuevas</span>
              <ModelSelect value={catalog?.defaultModel ?? ""} onChange={(v) => void pickDefault(v)} title="Modelo con el que arrancan las tareas sin modelo propio ni del proyecto" />
            </label>
            <label className="setting-row">
              <span>Barato: títulos y retrospectivas</span>
              <ModelSelect value={cheap} fallback={DEFAULT_CHEAP} clearable onChange={(v) => void pickCheap(v)} title="Pone títulos a las capturas largas y revisa las conversaciones al terminar" />
            </label>
            <label className="setting-row">
              <span>Peticiones a la vez a z.ai (por modelo)</span>
              <input
                className="cap-input"
                type="number"
                min={1}
                max={20}
                value={caps["zai/*"] ?? DEFAULT_ZAI_CAP}
                onChange={(e) => void pickZaiCap(Number(e.target.value))}
                title="Tareas y subagentes se turnan para no pasarse del límite de tu plan (error 1302)"
              />
            </label>
            <p className="muted small">
              Los modelos valen para las conversaciones que empiecen desde ahora. El límite de peticiones vale ya: con más tareas o subagentes a la vez, esperan su turno (tu plan aceptó 6 a la vez por modelo).
            </p>
          </Section>

          <SpendSection />

          <Section title="Permisos">
            <label className="setting-row">
              <span>Para conversaciones nuevas</span>
              <select className="perm-mode" value={perm} onChange={(e) => void pickPerm(e.target.value as PermMode)}>
                <option value="seguro">🔐 seguro</option>
                <option value="estricto">🔒 estricto</option>
                <option value="auto">⚠ auto</option>
              </select>
            </label>
            <p className="muted small">{PERM_HELP[perm]}</p>
          </Section>

          <NotesSection
            title="Memoria global"
            notes={k?.notes ?? []}
            error={error ?? k?.memoryError}
            empty="Sin notas globales todavía. Aquí van las lecciones y datos que sirven en cualquier proyecto."
            onChanged={() => void reload()}
          />

          <Section
            title="Núcleo de la memoria"
            extra={
              k?.corePath && (
                <button className="link" onClick={() => void openPath(k.corePath!).catch(toastError)} title={k.corePath}>
                  editar
                </button>
              )
            }
          >
            <p className="muted small">Va en todas las conversaciones (máx. ~150 tokens): quién eres y cómo te gusta trabajar.</p>
            {core ? <pre className="core-text">{core}</pre> : <p className="empty-note">Vacío. Edítalo para que Pilas siempre lo tenga presente.</p>}
          </Section>

          <Section title="Pilas">
            <label className="setting-row">
              <span>Tareas trabajando a la vez</span>
              <input
                className="cap-input"
                type="number"
                min={1}
                max={8}
                value={maxActive}
                onChange={(e) => void pickMaxActive(Number(e.target.value))}
                title="Las demás esperan en cola (y dicen por qué)"
              />
            </label>
            <p className="muted small">
              Cada una usa ~0.15 GB de RAM mientras trabaja (más ~0.65 GB del modelo de embeddings, uno solo para todas). Las demás esperan en cola y dicen por
              qué.
            </p>
            <label className="setting-row">
              <span>Avisos de Windows</span>
              <input
                type="checkbox"
                checked={notify}
                onChange={(e) => {
                  const on = e.target.checked;
                  setNotify(on);
                  void setSetting(NOTIFY_KEY, on ? "1" : "0").catch(toastError);
                }}
              />
            </label>
            <p className="muted small">
              Solo cuando una tarea te pregunta algo, pide permiso o falla (lo demás espera en Inicio), y no mientras tienes Pilas al frente. Un clic en el
              aviso abre Inicio, donde lo respondes sin abrir la tarea.{" "}
              <button className="link" disabled={!notify} onClick={() => void notifyTest().catch(toastError)}>
                Probar
              </button>
            </p>
            <p className="muted small">Cerrar la ventana no sale: Pilas sigue en la bandeja de Windows (junto al reloj) para terminar lo que esté haciendo.</p>
            <div>
              <button className="danger" onClick={() => void quitApp(false).catch(toastError)}>
                Salir de Pilas
              </button>
            </div>
          </Section>
        </div>
        <div>
          <SkillsSection
            title="Skills globales"
            skills={k?.skills ?? []}
            tokens={k?.skillTokens ?? 0}
            empty="Ninguno todavía. Pilas los escribe cuando aprende un procedimiento (o pídele «guarda esto como skill»)."
            onChanged={() => void reload()}
          />
          <RetrosSection retros={k?.retros ?? []} onChanged={() => void reload()} />
        </div>
      </div>
    </div>
  );
}
