/**
 * Ajustes (F1.13): lo que vale para todos los proyectos, una sección a la vez con su índice a la izquierda:
 * General (cuántas tareas a la vez, avisos, salir), Permisos, Modelos y gasto, Skills, Conectores, Telegram, Bloques, Escritorio
 * (arranque, atajo y, en macOS, el control de la pantalla) y Motor. La memoria tiene su propia
 * sección (views/Memory.tsx). Cada proyecto puede cambiar modelo y permisos en su Ficha.
 */
import { BlockCatalog } from "./BlockCatalog";
import { ConnectorsSection } from "./Connectors";
import { PiSection } from "./PiSection";
import { TelegramSection } from "./Telegram";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { PERM_HELP, type PermMode } from "../components/permissions";
import { Section, toast, toastError } from "../components/ui";
import { Select } from "../ui/Select";
import { cantRead, Choices, Empty, Button, Icon, Segmented, SettingRow, Switch, useMarker, useRetry, ViewBody, ViewPanel } from "../ui";
import { setLook, useLook, type Look } from "../ui/look";
import { showShortcuts } from "../ui/ShortcutSheet";
import { navigate, SETTINGS_SECTIONS, type SettingsSection } from "../nav";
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
import { desktopGuide, type DesktopPermissions } from "../work/desktop-perms";
import { usePrices } from "../work/billing";
import { useModels } from "../work/catalog";
import { AUTOCLOSE_DAYS, AUTOCLOSE_KEY, readDays } from "../work/autoclose";
import { useWork } from "../work/store";
import { MAC, TRAY } from "../ui/keys";

/** Con cuántas arranca z.ai (broker.rs › AUTO_START): el punto de partida si prefieres un número fijo. */
const ZAI_START = 5;

/** Ajustes › Pilas habla del sistema donde corre (system.rs hace lo mismo en macOS con un LaunchAgent). */
const SYSTEM = MAC ? "macOS" : "Windows";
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
  const fail = useRetry();
  const [recording, setRecording] = useState<string | null>(null);
  useEffect(() => {
    void systemSettings().then(setS, (e) => fail.setError(cantRead("estos ajustes", e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fail.n]);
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
  if (fail.error)
    return (
      <Section title={`Pilas en ${SYSTEM}`}>
        <Empty line error={fail.error} onRetry={fail.retry} />
      </Section>
    );
  if (!s) return null;
  return (
    <Section title={`Pilas en ${SYSTEM}`}>
      <SettingRow
        label={`Arrancar con ${SYSTEM}`}
        htmlFor="set-autostart"
        help={
          <>
            Arranca oculta en {TRAY} al iniciar sesión, para que las rutinas corran a su hora sin que la abras. Al abrirla, «Mientras no estabas» cuenta lo que
            hicieron.
            {s.devBuild && " Esta es la Pilas de desarrollo: su ventana necesita Vite (npm run dev); las rutinas corren aunque no esté."}
          </>
        }
      >
        <Switch
          id="set-autostart"
          checked={s.autostart}
          onChange={(on) =>
            void setAutostart(on)
              .then((r) => {
                setS(r);
                toast(r.autostart ? `Pilas arrancará con ${SYSTEM}, oculta en ${TRAY}` : `Pilas ya no arranca con ${SYSTEM}`);
              })
              .catch(toastError)
          }
        />
      </SettingRow>
      <SettingRow
        label="Atajo de la captura rápida"
        htmlFor="set-shortcut"
        help={
          s.shortcutError ? (
            <span className="err-text">{s.shortcutError}</span>
          ) : (
            <>
              Abre la captura rápida desde cualquier app, aunque Pilas esté oculta en {TRAY}. Dentro de Pilas sigue siendo {MAC ? "Cmd+K" : "Ctrl+K"}.
            </>
          )
        }
      >
        <span className="shortcut-edit">
          <input
            id="set-shortcut"
            className={`well shortcut-input${recording !== null ? " rec" : ""}`}
            readOnly
            value={recording !== null ? showShortcut(recording) || "Presiona el atajo…" : showShortcut(s.shortcut) || "sin atajo"}
            onFocus={() => setRecording("")}
            onBlur={() => setRecording(null)}
            onKeyDown={(e) => {
              if (e.key === "Tab") return;
              e.preventDefault();
              e.stopPropagation(); // lo que grabas no abre la paleta ni navega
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
      </SettingRow>
    </Section>
  );
}

/** Ajustes › Gasto (F2.9): cuánto lleva cada proyecto este mes y en total, solo de lo que se paga
 *  por uso (work/billing.ts). Con planes o modelos locales la sección no aparece. */
function SpendSection() {
  const prices = usePrices();
  const [rows, setRows] = useState<ProjectCost[] | null>(null);
  const fail = useRetry();
  useEffect(() => {
    if (prices.any) void costsByProject(monthStart()).then(setRows, (e) => fail.setError(cantRead("el gasto", e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prices.any, fail.n]);
  if (!prices.any) return null;
  const month = rows?.reduce((a, r) => a + r.since, 0) ?? 0;
  const total = rows?.reduce((a, r) => a + r.total, 0) ?? 0;
  const monthName = new Date().toLocaleDateString("es-MX", { month: "long" });
  return (
    <Section title="Gasto" extra={rows && rows.length > 0 && <span className="muted small">{fmtUsd(month)} en {monthName} · {fmtUsd(total)} en total</span>}>
      {!rows ? (
        <Empty line loading error={fail.error} onRetry={fail.retry} />
      ) : rows.length === 0 ? (
        <Empty line>Todavía no hay ejecuciones con costo.</Empty>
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
  const [error, setError] = useState<string | null>(null);
  const check = (manual = false) =>
    desktopPermissions().then(
      (r) => {
        setP(r);
        setError(null);
        if (manual) toast(desktopGuide(r).ready ? "Los dos permisos están activados" : "Todavía falta un permiso");
      },
      (e) => setError(cantRead("los permisos del escritorio", e)),
    );
  useEffect(() => {
    void check();
    // Al volver de Ajustes del Sistema, se revisa solo.
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  const g = desktopGuide(p);
  if (!p && error && MAC)
    return (
      <Section title="Control del escritorio">
        <Empty error={error} onRetry={() => void check()} />
      </Section>
    );
  if (!g.show) return null;
  return (
    <Section title="Control del escritorio" extra={<span className="muted small">{g.ready ? "listo" : "faltan permisos"}</span>}>
      <p className="muted small">{g.lines[0]}</p>
      {g.rows.map((r) => (
        <SettingRow key={r.key} label={r.label} help={r.what}>
          {r.ok ? (
            <span className="set-ok" data-perm={r.key} data-ok>
              <Icon name="check" small />
              Activado
            </span>
          ) : (
            <Button size="sm" data-perm={r.key} onClick={() => void desktopOpenSettings(r.key).catch(toastError)}>
              Abrir Ajustes del Sistema
            </Button>
          )}
        </SettingRow>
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

/** Lo guardado, leído de una vez. Hasta tenerlo no se enseña ningún valor: el de fábrica se leería como el tuyo. */
type Saved = { perm: PermMode; caps: Record<string, number>; maxActive: number; notify: boolean; quietDays: number };
/** Lo último que se leyó: al volver a Ajustes sale desde el primer cuadro. */
let lastSaved: Saved | null = null;
async function readSaved(): Promise<Saved> {
  const [days, notify, max, turns, perm] = await Promise.all([getSetting(AUTOCLOSE_KEY), getSetting(NOTIFY_KEY), getSetting(MAX_ACTIVE_KEY), getSetting(TURN_CAPS_KEY), permissionsGlobal()]);
  let caps: Saved["caps"] = {};
  try {
    caps = turns ? JSON.parse(turns) : {};
  } catch {
    /* un valor dañado: como si no hubiera límite */
  }
  return { perm, caps, maxActive: Number(max) || 4, notify: notify !== "0", quietDays: readDays(days) };
}

/** Una sección a la vez, con su índice a la izquierda. `section`: cuál (p. ej. «pi», desde el aviso de versión
 *  nueva en Inicio); cambiar de sección es navegar: Alt+← vuelve. */
export function SettingsView({ section = "general" }: { section?: SettingsSection } = {}) {
  const index = useRef<HTMLElement>(null);
  useMarker(index, "[aria-current]");
  const [saved, setSaved] = useState(lastSaved);
  const { error, setError, n, retry } = useRetry();
  const caps = saved?.caps ?? {};
  // El cupo de z.ai solo tiene sentido con z.ai conectado.
  const hasZai = !!useModels()?.models.some((m) => m.provider === "zai");
  const zaiCap: number | undefined = caps["zai/*"];
  // Lo que ha aprendido de cada modelo en uso: «glm-5.4, hasta 8».
  const zaiNow = useWork((s) => s.pool.turns.filter((t) => t.auto && t.resource.startsWith("model:zai/")).map((t) => `${t.label}, hasta ${t.cap}`).join(" · "));
  /** Ya cambiaste algo: lo que se está leyendo es de antes. */
  const touched = useRef(false);
  useEffect(() => {
    void readSaved().then((s) => touched.current || setSaved(s), (e) => setError(cantRead("tus ajustes", e)));
  }, [n, setError]);
  useEffect(() => void (lastSaved = saved), [saved]);
  const put = (patch: Partial<Saved>) => {
    touched.current = true;
    setSaved((s) => s && { ...s, ...patch });
  };
  /** Se ve al momento; si no se pudo guardar, regresa a como estaba. */
  const keep = (patch: Partial<Saved>, save: Promise<unknown>) => {
    const before = saved;
    put(patch);
    save.catch((e) => (setSaved(before), toastError(e)));
  };
  const unread = <Empty line loading error={error} onRetry={retry} />;

  async function pickMaxActive(n: number) {
    if (!Number.isInteger(n) || n < 1 || n > 8) return;
    try {
      await setMaxActive(n);
      put({ maxActive: n });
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
      put({ caps: next });
      toast(n === null ? "z.ai: el límite se ajusta solo" : `z.ai: ${n} a la vez por modelo`);
    } catch (e) {
      toastError(e);
    }
  }
  async function pickPerm(m: PermMode) {
    try {
      await setGlobalPermissions(m);
      put({ perm: m });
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
        {!saved ? (
          unread
        ) : (
          <>
            <SettingRow
              label="Tareas trabajando a la vez"
              htmlFor="set-active"
              help="Cada una usa ~0.15 GB de RAM mientras trabaja (más ~0.65 GB del modelo de embeddings, uno solo para todas). Las demás esperan en cola y dicen por qué."
            >
              <input
                id="set-active"
                className="well cap-input"
                type="number"
                min={1}
                max={8}
                value={saved.maxActive}
                onChange={(e) => void pickMaxActive(Number(e.target.value))}
                title="Las demás esperan en cola (y dicen por qué)"
              />
            </SettingRow>
            <SettingRow
              label="Cerrar solas las conversaciones quietas"
              help="Solo las que ya viste y no te piden nada. Te avisa al hacerlo, con Deshacer; quedan en Cerradas y las retomas escribiéndoles."
            >
              <Select
                ariaLabel="Cerrar solas las conversaciones quietas"
                value={String(saved.quietDays)}
                onChange={(v) => keep({ quietDays: Number(v) }, setSetting(AUTOCLOSE_KEY, v))}
                options={AUTOCLOSE_DAYS.map((d) => ({ value: String(d), label: d ? `A los ${d} días` : "Nunca" }))}
              />
            </SettingRow>
            <SettingRow
              label={`Avisos de ${SYSTEM}`}
              htmlFor="set-notify"
              help={
                <>
                  Solo cuando una tarea te pregunta algo, pide permiso, falla o tiene un subagente que lleva 10 min sin novedad (lo demás espera en Inicio), y no
                  mientras tienes Pilas al frente. {MAC ? "Lo respondes en Inicio, sin entrar a la tarea." : "Un clic en el aviso abre esa conversación, donde te espera."}{" "}
                  <button type="button" className="linkbtn" disabled={!saved.notify} onClick={() => void notifyTest().catch(toastError)}>
                    Probar
                  </button>
                </>
              }
            >
              <Switch
                id="set-notify"
                checked={saved.notify}
                onChange={(on) => keep({ notify: on }, setSetting(NOTIFY_KEY, on ? "1" : "0"))}
              />
            </SettingRow>
          </>
        )}
        <SettingRow label="Atajos de teclado">
          <Button size="sm" kbd="Ctrl /" onClick={showShortcuts}>
            Ver todos
          </Button>
        </SettingRow>
        <SettingRow
          label="Salir de Pilas"
          help={`Cerrar la ventana no sale: Pilas sigue en ${MAC ? TRAY : "la bandeja de Windows (junto al reloj)"} para terminar lo que esté haciendo.`}
        >
          <Button size="sm" variant="danger" onClick={() => void quitApp(false).catch(toastError)}>
            Salir
          </Button>
        </SettingRow>
      </Section>
      </>
    ),
    permissions: () => (
      <Section title="Permisos">
        <p className="muted small">Para conversaciones nuevas. En cada una lo cambias junto a la caja donde escribes.</p>
        {!saved ? (
          unread
        ) : (
          <Choices<PermMode>
            label="Permisos para conversaciones nuevas"
            value={saved.perm}
            onChange={(v) => void pickPerm(v)}
            options={[
              { value: "seguro", label: "seguro", help: PERM_HELP.seguro },
              { value: "estricto", label: "estricto", help: PERM_HELP.estricto },
              { value: "auto", label: "auto", help: PERM_HELP.auto },
              { value: "mirar", label: "solo mirar", help: PERM_HELP.mirar },
            ]}
          />
        )}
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
          {hasZai && !saved && unread}
          {hasZai && saved && (
            <SettingRow
              id="zai-cap"
              label="Llamadas a la vez a z.ai, por modelo"
              help={
                zaiCap !== undefined
                  ? "Las tareas y subagentes que pasen de este número esperan su turno."
                  : zaiNow
                    ? `Sube mientras z.ai acepte y baja cuando la rechaza. Ahora: ${zaiNow}.`
                    : `Empieza en ${ZAI_START}, sube mientras z.ai acepte y baja cuando la rechaza.`
              }
            >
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
            </SettingRow>
          )}
        </Section>
        <SpendSection />
      </>
    ),
    connectors: () => <ConnectorsSection />,
    telegram: () => <TelegramSection />,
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
    >
      <ViewBody>
        <div className="set-cols">
          <nav ref={index} className="set-index" aria-label="Secciones de Ajustes">
            <i className="ind" aria-hidden="true" />
            {SETTINGS_SECTIONS.map(([key, label]) => (
              <button key={key} type="button" aria-current={key === section ? "page" : undefined} onClick={() => navigate({ kind: "settings", section: key })}>
                {label}
              </button>
            ))}
          </nav>
          <div className="set-page" key={section}>
            {page[section]()}
            <PlatformLine />
          </div>
        </div>
      </ViewBody>
    </ViewPanel>
  );
}

/** Aspecto: cómo se ve Pilas en esta computadora. Cambia al momento; «Sistema» sigue a macOS o Windows. */
function LookSection() {
  const look = useLook();
  const pick = (patch: Partial<Look>) => setLook(patch);
  return (
    <Section title="Aspecto">
      <SettingRow id="look-theme" label="Tema" help={`«Sistema» sigue a ${SYSTEM}.`}>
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
      </SettingRow>
      <SettingRow id="look-glass" label="Vidrio" help="«Sólido» no deja ver a través: más ligero para el equipo.">
        <Segmented
          size="sm"
          labelledBy="look-glass"
          value={look.glass}
          onChange={(glass) => pick({ glass })}
          options={[
            { value: "frost", label: "Esmerilado" },
            { value: "solid", label: "Sólido" },
          ]}
        />
      </SettingRow>
      <SettingRow id="look-motion" label="Movimiento" help="«Reducido» quita los desplazamientos y deja solo los cambios de luz.">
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
      </SettingRow>
    </Section>
  );
}
