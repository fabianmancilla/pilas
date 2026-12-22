/**
 * Ajustes (F1.13): lo que vale para todos los proyectos, una sección a la vez con su índice a la izquierda:
 * General (cuántas tareas a la vez, avisos, salir), Permisos, Modelos y gasto, Skills, Conectores, Bloques, Escritorio
 * (arranque, atajo y, en macOS, el control de la pantalla) y Motor. La memoria tiene su propia
 * sección (views/Memory.tsx). Cada proyecto puede cambiar modelo y permisos en su Ficha.
 */
import { BlockCatalog } from "./BlockCatalog";
import { ConnectorsSection } from "./Connectors";
import { PiSection } from "./PiSection";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { PERM_HELP, type PermMode } from "../components/chat";
import { Section, toast, toastError } from "../components/ui";
import { Select } from "../ui/Select";
import { Button, Segmented, useMarker, ViewBody, ViewPanel } from "../ui";
import { setLook, useLook, type Look } from "../ui/look";
import { showShortcuts } from "../ui/ShortcutSheet";
import { navigate, type SettingsSection } from "../nav";
import {
  getSetting,
  setAutostart,
  setShortcut,
  systemSettings,
  type SystemSettings,
  platformInfo,
  type PlatformInfo,
  desktopPermissions,
  desktopOpenSettings,
  knowledgeGlobal,
  notifyTest,
  permissionsGlobal,
  quitApp,
  setGlobalPermissions,
  setSetting,
  setMaxActive,
  setTurnCaps,
  costsByProject,
  fmtUsd,
  monthStart,
  type ProjectCost,
  MAX_ACTIVE_KEY,
  NOTIFY_KEY,
  TURN_CAPS_KEY,
} from "../work/api";
import { SkillsSection, useKnowledge } from "./Knowledge";
import { desktopGuide, type DesktopPermissions } from "../work/desktop-perms";
import { usePrices } from "../work/billing";
import { useModels } from "../work/catalog";
import { AUTOCLOSE_DAYS, AUTOCLOSE_DEFAULT, AUTOCLOSE_KEY, readDays } from "../work/autoclose";
import { useWork } from "../work/store";

/** Con cuántas arranca z.ai (broker.rs › AUTO_START): el punto de partida si prefieres un número fijo. */
const ZAI_START = 5;

/** Ajustes › Pilas habla del sistema donde corre (system.rs hace lo mismo en macOS con un LaunchAgent). */
const MAC = /Macintosh|Mac OS X/.test(navigator.userAgent);
const SYSTEM = MAC ? "macOS" : "Windows";
const TRAY = MAC ? "la barra de menús" : "la bandeja";
/** Cómo se llaman las teclas: en Mac, Control, Opción y Cmd. */
const KEY_NAMES: Record<string, string> = MAC
  ? { ctrl: "Control", alt: "Opción", "mayús": "Mayús", win: "Cmd" }
  : { ctrl: "Ctrl", alt: "Alt", "mayús": "Mayús", win: "Win" };

/** «control+alt+Space» (como lo guarda Rust) → «Ctrl + Alt + Espacio» (en Mac, «Cmd + Mayús + Espacio»). */
export function showShortcut(s: string): string {
  if (!s.trim()) return "";
  const order = ["ctrl", "alt", "mayús", "win"];
  const parts = s.split("+").map((p) => {
    const l = p.trim().toLowerCase();
    if (l === "control" || l === "ctrl") return "ctrl";
    if (l === "shift") return "mayús";
    if (l === "super" || l === "meta" || l === "win") return "win";
    return l === "alt" ? "alt" : p.trim();
  });
  const mods = order.filter((m) => parts.includes(m)).map((m) => KEY_NAMES[m]!);
  const key = parts.filter((p) => !order.includes(p)).map((k) => (/^space$/i.test(k) ? "Espacio" : k.replace(/^(Key|Digit)/, "")));
  return [...mods, ...key].join(" + ");
}

/** La tecla presionada → el atajo para Rust («control+alt+KeyK»). Solo modificadores = aún no. */
function comboOf(e: React.KeyboardEvent): { text: string; done: boolean } {
  const mods = [e.ctrlKey && "control", e.altKey && "alt", e.shiftKey && "shift", e.metaKey && "super"].filter(Boolean) as string[];
  const isMod = ["Control", "Alt", "Shift", "Meta", "AltGraph"].includes(e.key);
  return { text: [...mods, ...(isMod ? [] : [e.code])].join("+"), done: !isMod };
}

/** Ajustes › Pilas en Windows (F3.5, F3.6): arrancar con Windows y el atajo de la captura rápida. En macOS, lo mismo. */
function WindowsSection() {
  const [s, setS] = useState<SystemSettings | null>(null);
  const [missing, setMissing] = useState(false);
  const [recording, setRecording] = useState<string | null>(null);
  useEffect(() => {
    void systemSettings()
      .then(setS)
      .catch(() => setMissing(true)); // ventana nueva con el backend de antes: hasta reiniciar Pilas
  }, []);
  async function saveShortcut(text: string) {
    try {
      const r = await setShortcut(text);
      setS(r);
      if (r.shortcutError) toast(r.shortcutError, "error");
      else toast(r.shortcut ? `Atajo: ${showShortcut(r.shortcut)}` : "Sin atajo global");
    } catch (e) {
      toastError(e);
    }
  }
  if (missing)
    return (
      <Section title={`Pilas en ${SYSTEM}`}>
        <p className="muted small">Disponible al reiniciar Pilas ({MAC ? "barra de menús" : "bandeja"} › Salir y ábrela otra vez).</p>
      </Section>
    );
  if (!s) return null;
  return (
    <Section title={`Pilas en ${SYSTEM}`}>
      <label className="setting-row">
        <span>Arrancar con {SYSTEM}</span>
        <input
          type="checkbox"
          checked={s.autostart}
          onChange={(e) =>
            void setAutostart(e.target.checked)
              .then((r) => {
                setS(r);
                toast(r.autostart ? `Pilas arrancará con ${SYSTEM}, oculta en ${TRAY}` : `Pilas ya no arranca con ${SYSTEM}`);
              })
              .catch(toastError)
          }
        />
      </label>
      <p className="muted small">
        Arranca oculta en {TRAY} al iniciar sesión, para que las rutinas corran a su hora sin que la abras. Al abrirla, «Mientras no estabas» cuenta lo
        que hicieron.
        {s.devBuild && " Esta es la Pilas de desarrollo: su ventana necesita Vite (npm run dev); las rutinas corren aunque no esté."}
      </p>
      <div className="setting-row">
        <span>Atajo de la captura rápida</span>
        <span className="shortcut-edit">
          <input
            className={`well shortcut-input${recording !== null ? " rec" : ""}`}
            readOnly
            value={recording !== null ? showShortcut(recording) || "Presiona el atajo…" : showShortcut(s.shortcut) || "sin atajo"}
            onFocus={() => setRecording("")}
            onBlur={() => setRecording(null)}
            onKeyDown={(e) => {
              if (e.key === "Tab") return;
              e.preventDefault();
              if (e.key === "Escape") return (e.target as HTMLInputElement).blur();
              const c = comboOf(e);
              setRecording(c.text);
              if (c.done) {
                (e.target as HTMLInputElement).blur();
                void saveShortcut(c.text);
              }
            }}
            title="Haz clic y presiona la combinación (Esc cancela)"
          />
          {s.shortcut ? (
            <button type="button" className="linkbtn" onClick={() => void saveShortcut("")}>
              quitar
            </button>
          ) : (
            <button type="button" className="linkbtn" onClick={() => void saveShortcut(s.shortcutDefault)}>
              usar {showShortcut(s.shortcutDefault)}
            </button>
          )}
        </span>
      </div>
      {s.shortcutError ? (
        <p className="small err-text">{s.shortcutError}</p>
      ) : (
        <p className="muted small">Abre la captura rápida desde cualquier app, aunque Pilas esté oculta en {TRAY}. Dentro de Pilas sigue siendo {MAC ? "Cmd+K" : "Ctrl+K"}.</p>
      )}
    </Section>
  );
}

/** Ajustes › Gasto (F2.9): cuánto lleva cada proyecto este mes y en total, solo de lo que se paga
 *  por uso (work/billing.ts). Con planes o modelos locales la sección no aparece. */
function SpendSection() {
  const prices = usePrices();
  const [rows, setRows] = useState<ProjectCost[] | null>(null);
  useEffect(() => {
    if (prices.any) void costsByProject(monthStart()).then(setRows).catch(toastError);
  }, [prices.any]);
  if (!prices.any) return null;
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
                  <button type="button" className="linkbtn" onClick={() => navigate({ kind: "project", id: r.projectId })}>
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
        Solo lo que pagas por uso (llaves de API), con el precio de cada modelo. Los planes (z.ai, la suscripción de Claude Code) y los modelos locales no cuentan.
      </p>
    </Section>
  );
}

/** Ajustes › Control del escritorio (solo macOS): los permisos de Accesibilidad y Grabación de pantalla,
 *  leídos sin diálogos, con el panel exacto de Ajustes del Sistema. En Windows no aparece. */
function DesktopSection() {
  const [p, setP] = useState<DesktopPermissions | null>(null);
  const check = (manual = false) =>
    desktopPermissions().then(
      (r) => {
        setP(r);
        if (manual) toast(desktopGuide(r).ready ? "Los dos permisos están activados" : "Todavía falta un permiso");
      },
      () => setP(null), // backend de antes: hasta reiniciar Pilas
    );
  useEffect(() => {
    void check();
    // Al volver de Ajustes del Sistema, se revisa solo.
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  const g = desktopGuide(p);
  if (!g.show) return null;
  return (
    <Section title="Control del escritorio" extra={<span className="muted small">{g.ready ? "listo" : "faltan permisos"}</span>}>
      <p className="muted small">{g.lines[0]}</p>
      {g.rows.map((r) => (
        <div className="setting-row" key={r.key} data-perm={r.key} data-ok={r.ok}>
          <span>
            {r.ok ? "✓" : "✗"} {r.label} <span className="muted small">· {r.what}</span>
          </span>
          {r.ok ? (
            <span className="muted small">activado</span>
          ) : (
            <button type="button" className="linkbtn is-attn" onClick={() => void desktopOpenSettings(r.key).catch(toastError)}>
              Abrir Ajustes del Sistema
            </button>
          )}
        </div>
      ))}
      {g.lines.slice(1).map((l) => (
        <p className="muted small" key={l}>
          {l}
        </p>
      ))}
      <div>
        <button type="button" className="linkbtn" onClick={() => void check(true)}>
          Revisar otra vez
        </button>
      </div>
    </Section>
  );
}

/** Para qué sistema es esta app: cada plataforma compila la suya (`src-tauri/src/platform/`). */
function PlatformLine() {
  const [info, setInfo] = useState<PlatformInfo | null>(null);
  useEffect(() => {
    platformInfo().then(setInfo, () => setInfo(null));
  }, []);
  if (!info) return null;
  return (
    <div className="settings-platform" data-platform={info.name}>
      Pilas para {info.name} · {info.arch}
    </div>
  );
}

/** Las secciones, en el orden del índice. */
const SECTIONS: Array<[SettingsSection, string]> = [
  ["general", "General"],
  ["permissions", "Permisos"],
  ["models", "Modelos y gasto"],
  ["skills", "Skills"],
  ["connectors", "Conectores"],
  ["blocks", "Bloques"],
  ["desktop", "Escritorio"],
  ["pi", "Motor"],
];

/** Una sección a la vez, con su índice a la izquierda. `section`: cuál (p. ej. «pi», desde el aviso de versión
 *  nueva en Inicio); cambiar de sección es navegar: Alt+← vuelve. */
export function SettingsView({ section = "general" }: { section?: SettingsSection } = {}) {
  const index = useRef<HTMLElement>(null);
  useMarker(index, "[aria-current]");
  const { k, reload } = useKnowledge(knowledgeGlobal, "global");
  const [perm, setPerm] = useState<PermMode>("seguro");
  const [caps, setCaps] = useState<Record<string, number>>({});
  // El cupo de z.ai solo tiene sentido con z.ai conectado.
  const hasZai = !!useModels()?.models.some((m) => m.provider === "zai");
  const zaiCap: number | undefined = caps["zai/*"];
  // Lo que ha aprendido de cada modelo en uso: «glm-5.4, hasta 8».
  const zaiNow = useWork((s) => s.pool.turns.filter((t) => t.auto && t.resource.startsWith("model:zai/")).map((t) => `${t.label}, hasta ${t.cap}`).join(" · "));
  const [maxActive, setMaxActiveState] = useState(4);
  const [notify, setNotify] = useState(true);
  const [quietDays, setQuietDays] = useState(AUTOCLOSE_DEFAULT);

  useEffect(() => {
    void getSetting(AUTOCLOSE_KEY)
      .then((v) => setQuietDays(readDays(v)))
      .catch(() => undefined);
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
  /** `null`: que se ajuste solo. */
  async function pickZaiCap(n: number | null) {
    if (n !== null && (!Number.isInteger(n) || n < 1 || n > 20)) return;
    const { "zai/*": _old, ...rest } = caps;
    const next: Record<string, number> = n === null ? rest : { ...rest, "zai/*": n };
    try {
      await setTurnCaps(next);
      setCaps(next);
      toast(n === null ? "z.ai: el límite se ajusta solo" : `z.ai: ${n} a la vez por modelo`);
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

  const page: Record<SettingsSection, () => ReactNode> = {
    general: () => (
      <>
      <LookSection />
      <Section title="Trabajo y avisos">
        <label className="setting-row">
          <span>Tareas trabajando a la vez</span>
          <input
            className="well cap-input"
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
        <div className="setting-row">
          <span>Cerrar solas las conversaciones quietas</span>
          <Select
            ariaLabel="Cerrar solas las conversaciones quietas"
            value={String(quietDays)}
            onChange={(v) => {
              setQuietDays(Number(v));
              void setSetting(AUTOCLOSE_KEY, v).catch(toastError);
            }}
            options={AUTOCLOSE_DAYS.map((d) => ({ value: String(d), label: d ? `A los ${d} días` : "Nunca" }))}
          />
        </div>
        <p className="muted small">Solo las que ya viste y no te piden nada. Te avisa al hacerlo, con Deshacer; quedan en Hechas y las retomas escribiéndoles.</p>
        <div className="setting-row">
          <span>Atajos de teclado</span>
          <Button size="sm" kbd="Ctrl /" onClick={showShortcuts}>
            Ver todos
          </Button>
        </div>
        <label className="setting-row">
          <span>Avisos de {SYSTEM}</span>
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
          Solo cuando una tarea te pregunta algo, pide permiso, falla o tiene un subagente que lleva 10 min sin novedad (lo demás espera en Inicio), y no mientras tienes Pilas al frente. Un clic en el
          aviso abre Inicio, donde lo respondes sin abrir la tarea.{" "}
          <button type="button" className="linkbtn" disabled={!notify} onClick={() => void notifyTest().catch(toastError)}>
            Probar
          </button>
        </p>
        <p className="muted small">Cerrar la ventana no sale: Pilas sigue en {MAC ? TRAY : "la bandeja de Windows (junto al reloj)"} para terminar lo que esté haciendo.</p>
        <div>
          <Button size="sm" variant="danger" onClick={() => void quitApp(false).catch(toastError)}>
            Salir de Pilas
          </Button>
        </div>
      </Section>
      </>
    ),
    permissions: () => (
      <Section title="Permisos">
        <label className="setting-row">
          <span>Para conversaciones nuevas</span>
          <Select
            variant="quiet"
            ariaLabel="Permisos para conversaciones nuevas"
            value={perm}
            onChange={(v) => void pickPerm(v as PermMode)}
            options={[
              { value: "seguro", label: "seguro", icon: "lock" },
              { value: "estricto", label: "estricto", icon: "shield" },
              { value: "auto", label: "auto", icon: "agent" },
              { value: "mirar", label: "solo mirar", icon: "eye" },
            ]}
          />
        </label>
        <p className="muted small">{PERM_HELP[perm]}</p>
      </Section>
    ),
    models: () => (
      <>
        <Section title="Modelos">
          <p className="muted small">
            Cuáles ves, el de las tareas nuevas y el barato están en{" "}
            <button type="button" className="linkbtn" onClick={() => navigate({ kind: "team", tab: "models" })}>
              Equipo › Modelos
            </button>
            .
          </p>
          {hasZai && (
            <>
              <div className="setting-row">
                <span id="zai-cap">Llamadas a la vez a z.ai, por modelo</span>
                <span className="cap-pick">
                  {zaiCap !== undefined && (
                    <input className="well cap-input" type="number" min={1} max={20} value={zaiCap} aria-label="Cuántas a la vez" onChange={(e) => void pickZaiCap(Number(e.target.value))} />
                  )}
                  <Segmented
                    size="sm"
                    labelledBy="zai-cap"
                    value={zaiCap === undefined ? "auto" : "fixed"}
                    onChange={(v) => void pickZaiCap(v === "auto" ? null : (zaiCap ?? ZAI_START))}
                    options={[
                      { value: "auto", label: "Automático" },
                      { value: "fixed", label: "Fijo" },
                    ]}
                  />
                </span>
              </div>
              <p className="muted small">
                {zaiCap !== undefined
                  ? "Las tareas y subagentes que pasen de este número esperan su turno."
                  : zaiNow
                    ? `Sube mientras z.ai acepte y baja cuando la rechaza. Ahora: ${zaiNow}.`
                    : `Empieza en ${ZAI_START}, sube mientras z.ai acepte y baja cuando la rechaza.`}
              </p>
            </>
          )}
        </Section>
        <SpendSection />
      </>
    ),
    skills: () => (
      <SkillsSection
        title="Skills globales"
        skills={k?.skills ?? []}
        tokens={k?.skillTokens ?? 0}
        empty="Ninguno todavía. Pilas los escribe cuando aprende un procedimiento (o pídele «guarda esto como skill»)."
        onChanged={() => void reload()}
      />
    ),
    connectors: () => <ConnectorsSection />,
    blocks: () => (
      <Section title="Bloques de la conversación">
        <BlockCatalog />
      </Section>
    ),
    desktop: () => (
      <>
        <WindowsSection />
        <DesktopSection />
      </>
    ),
    pi: () => <PiSection />,
  };

  return (
    <ViewPanel
      id="settings"
      title="Ajustes"
      sub="Lo que vale para todos los proyectos. Cada proyecto puede usar otro modelo y otros permisos (en su Ficha)."
      meta={<PlatformLine />}
    >
      <ViewBody wide>
        <div className="set-cols">
          <nav ref={index} className="set-index" aria-label="Secciones de Ajustes">
            <i className="ind" aria-hidden="true" />
            {SECTIONS.map(([key, label]) => (
              <button key={key} type="button" aria-current={key === section ? "page" : undefined} onClick={() => navigate({ kind: "settings", section: key })}>
                {label}
              </button>
            ))}
          </nav>
          <div className="set-page" key={section}>
            {page[section]()}
          </div>
        </div>
      </ViewBody>
    </ViewPanel>
  );
}

/** Aspecto: cómo se ve Pilas en esta computadora. Cambia al momento; «Sistema» sigue a macOS o Windows. */
function LookSection() {
  const look = useLook();
  // La luz del tema se abre desde el botón que se tocó.
  const pick = (patch: Partial<Look>) => setLook(patch, document.activeElement);
  return (
    <Section title="Aspecto">
      <div className="setting-row">
        <span id="look-theme">Tema</span>
        <Segmented
          size="sm"
          labelledBy="look-theme"
          value={look.theme}
          onChange={(theme) => pick({ theme })}
          options={[
            { value: "system", label: "Sistema" },
            { value: "day", label: "Día" },
            { value: "night", label: "Noche" },
          ]}
        />
      </div>
      <div className="setting-row">
        <span id="look-glass">Vidrio</span>
        <Segmented
          size="sm"
          labelledBy="look-glass"
          value={look.glass}
          onChange={(glass) => pick({ glass })}
          options={[
            { value: "frost", label: "Esmerilado" },
            { value: "solid", label: "Sólido", title: "Sin ver a través: más ligero para el equipo" },
          ]}
        />
      </div>
      <div className="setting-row">
        <span id="look-motion">Movimiento</span>
        <Segmented
          size="sm"
          labelledBy="look-motion"
          value={look.motion}
          onChange={(motion) => pick({ motion })}
          options={[
            { value: "full", label: "Completo" },
            { value: "reduced", label: "Reducido" },
          ]}
        />
      </div>
    </Section>
  );
}
