/**
 * Ajustes › Conectores: herramientas de otros servicios (servidores MCP). Una lista para todos los que hacen tareas, con
 * una sola sesión (engine/lib/conectores.ts). Cada renglón dice si funciona y en qué proyectos vale; al tocarlo, qué
 * herramientas trae.
 */
import { errText } from "./localFormat";
import { useCallback, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Section, toastError } from "../components/ui";
import { cantRead, Empty, Button, Icon, notify, Segmented, SelectMany, useFlip, useRetry, type MenuOption } from "../ui";
import { MoreMenu } from "../ui/work/Work";
import { addConnector, bringConnectors, cancelConnectorLogin, checkConnectors, enableConnector, foundConnectors, listConnectors, loginConnector, logoutConnector, removeConnector, scopeConnector, GENERAL } from "../work/api";
import { connectorLabel, projectAt, readEnv, toggleWhere, whereLabel, whereNames, type Connector, type ConnectorCheck, type FoundConnector } from "../work/connectors";
import { useWork } from "../work/store";
import { usePanel } from "../ui/focus";
import { openLink } from "../ui/link";
import "./Connectors.css";

const ALL = "*";
/** Dónde vale un conector: en todos, o solo en los proyectos marcados. General es uno más. */
function Where({ projects, onChange, of, align }: { projects?: string[]; onChange: (projects?: string[]) => void; of?: string; align?: "start" | "end" }) {
  const all = useWork((w) => w.projects);
  const places = [...all].filter((p) => !p.archivedAt || projects?.includes(p.id)).sort((a, b) => Number(b.id === GENERAL) - Number(a.id === GENERAL) || a.name.localeCompare(b.name));
  return (
    <SelectMany
      below
      align={align}
      icon={projects ? "folder" : "tray"}
      label={whereLabel(projects, places)}
      ariaLabel={of ? `Dónde vale ${of}` : "Dónde vale"}
      title={whereNames(projects, places).length ? `Se puede usar en: ${whereNames(projects, places).join(", ")}` : "En qué proyectos se puede usar"}
      onToggle={(v) => onChange(toggleWhere(projects, v === ALL ? null : v))}
      options={[{ value: ALL, label: "En todos", icon: "tray" as const, selected: !projects }, ...places.map((p) => ({ value: p.id, label: p.name, icon: "folder" as const, group: "Solo en", selected: !!projects?.includes(p.id) }))]}
    />
  );
}


export function ConnectorsSection() {
  const [list, setList] = useState<Connector[] | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const fail = useRetry();
  const [checks, setChecks] = useState<Record<string, ConnectorCheck | undefined>>({});
  const [found, setFound] = useState<FoundConnector[]>([]);
  const [adding, setAdding] = useState(false);
  const [signing, setSigning] = useState<{ name: string; url?: string } | null>(null);
  const alive = useRef(true);
  const places = useWork((w) => w.projects);
  /** Cada cambio espera al anterior: escriben el mismo archivo. */
  const saving = useRef<Promise<unknown>>(Promise.resolve());

  /** Si no se pudo probar ninguno, lo dice cada uno con su «Reintentar» en vez de quedarse en «probando…». */
  const names = useRef<string[]>([]);
  const check = useCallback(async (name?: string) => {
    setChecks((c) => (name ? { ...c, [name]: undefined } : {}));
    try {
      const got = await checkConnectors(name);
      if (alive.current) setChecks((c) => ({ ...c, ...Object.fromEntries(got.map((x) => [x.name, x])) }));
    } catch (e) {
      const why = errText(e);
      if (alive.current) setChecks((c) => ({ ...c, ...Object.fromEntries((name ? [name] : names.current).map((n) => [n, { name: n, state: "error" as const, tools: [], error: why }])) }));
    }
  }, []);
  const load = useCallback(async () => {
    const r = await listConnectors();
    if (!alive.current) return;
    setList(r.servers);
    names.current = r.servers.map((c) => c.name);
    setErrors(r.errors);
    void foundConnectors().then((f) => alive.current && setFound(f), () => undefined);
  }, []);
  useEffect(() => {
    alive.current = true;
    load().then(() => check(), (e) => alive.current && fail.setError(cantRead("los conectores", e)));
    return () => {
      alive.current = false;
      void cancelConnectorLogin().catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, check, fail.n]);

  const act = (run: () => Promise<unknown>, name?: string) => async () => {
    try {
      await run();
      await load();
      if (name) await check(name);
    } catch (e) {
      toastError(e);
    }
  };
  async function signIn(name: string) {
    setSigning({ name });
    try {
      const r = await loginConnector(name, (url) => {
        setSigning({ name, url });
        void openUrl(url).catch(() => undefined);
      });
      notify(`${connectorLabel(name)} quedó conectado, con ${r.tools} ${r.tools === 1 ? "herramienta" : "herramientas"}.`);
      void check(name);
    } catch (e) {
      if (!/Se canceló/.test(errText(e))) toastError(e);
    } finally {
      setSigning((s) => (s?.name === name ? null : s));
    }
  }
  /** Se ve al momento; si no se pudo guardar, vuelve a lo que quedó. */
  function scope(name: string, projects?: string[]) {
    setList((l) => l && l.map((c) => (c.name === name ? { ...c, projects } : c)));
    saving.current = saving.current.then(() => scopeConnector(name, projects)).catch((e) => (toastError(e), load().catch(() => undefined)));
  }
  const bring = (which: FoundConnector[]) =>
    void act(async () => {
      // El de un solo proyecto sigue siendo solo de ese: el que está en la misma carpeta, o ninguno hasta que lo elijas.
      const own = which.filter((f) => f.project).map((f) => [f.name, [projectAt(f.folder, places)?.id].filter((id) => id !== undefined)] as const);
      const brought = await bringConnectors(which.map((f) => f.name), Object.fromEntries(own));
      await load();
      brought.forEach((n) => void check(n));
    })();

  const box = useRef<HTMLDivElement>(null);
  useFlip(box, [list?.map((c) => c.name).join(), found, adding], { ready: !!list });
  if (!list)
    return (
      <Section title="Conectores">
        <Empty line loading error={fail.error} onRetry={fail.retry} />
      </Section>
    );
  const usable = found.filter((f) => !f.why);
  return (
    <div className="set-group" ref={box}>
      <Section title="Conectores" extra={
          <Button size="sm" aria-expanded={adding} className={adding ? "is-pressed" : undefined} onClick={() => setAdding((v) => !v)}>
            Agregar
          </Button>
        }
      >
        <p className="muted small">Herramientas de otros servicios para tus tareas, iguales con cualquier modelo. Tú eliges en qué proyectos se puede usar cada uno.</p>
        {adding && (
          <AddForm
            onCancel={() => setAdding(false)}
            onDone={async (name) => {
              setAdding(false);
              await load();
              void check(name);
            }}
          />
        )}
        {errors.map((e) => (
          <p key={e} className="con-err" role="alert">
            {e}
          </p>
        ))}
        {list.length > 0 && (
          <div className="surface surface--line">
            {list.map((c) => (
              <Row
                key={c.name}
                c={c}
                check={checks[c.name]}
                signing={signing?.name === c.name ? signing : null}
                busy={!!signing}
                onSignIn={() => void signIn(c.name)}
                onCancel={() => void cancelConnectorLogin()}
                onToggle={(on) => void act(() => enableConnector(c.name, on), c.name)()}
                onScope={(p) => scope(c.name, p)}
                onCheck={() => void check(c.name)}
                onLogout={act(() => logoutConnector(c.name), c.name)}
                onRemove={act(() => removeConnector(c.name))}
              />
            ))}
          </div>
        )}
        {!list.length && !adding && !errors.length && <Empty line>Aún no hay ninguno.</Empty>}
      </Section>
      {found.length > 0 && (
        <Section title="Los que ya tienes en otros programas" extra={usable.length > 1 && <Button size="sm" variant="ghost" onClick={() => bring(usable)}>Traer todos</Button>}>
          <p className="muted small">Se copian a Pilas con sus llaves; allá no cambia nada. El que allá es de un solo proyecto, aquí también. La sesión se inicia otra vez aquí.</p>
          <div className="surface surface--line">
            {found.map((f) => (
              <div key={f.name} className="con-row is-found" data-flip={`f:${f.name}`}>
                <span className="con-what">
                  <b>{connectorLabel(f.name)}</b>
                  <small>
                    {f.from}
                    {f.project && `, solo en ${f.project}`}
                    {f.project && !f.why && !projectAt(f.folder, places) && " (no está en Pilas: al traerlo, elige dónde)"} · {f.why ?? <span className="mono">{f.where}</span>}
                  </small>
                </span>
                {!f.why && (
                  <Button size="sm" onClick={() => bring([f])}>
                    Traer
                  </Button>
                )}
              </div>
            ))}
          </div>
        </Section>
      )}
    </div>
  );
}

function Row({ c, check, signing, busy, onSignIn, onCancel, onToggle, onScope, onCheck, onLogout, onRemove }: {
  c: Connector;
  /** Sin él, se está probando. */
  check?: ConnectorCheck;
  signing: { url?: string } | null;
  busy: boolean;
  onSignIn: () => void;
  onCancel: () => void;
  onToggle: (on: boolean) => void;
  onScope: (projects?: string[]) => void;
  onCheck: () => void;
  onLogout: () => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [sure, setSure] = useState(false);
  const label = connectorLabel(c.name);
  const st = !c.enabled ? "off" : (check?.state ?? "wait");
  const n = check?.tools.length ?? 0;
  const options: MenuOption[] = [
    ...(c.enabled ? [{ key: "check", label: "Probar otra vez", onSelect: onCheck }] : []),
    { key: "toggle", label: c.enabled ? "Apagar" : "Encender", onSelect: () => onToggle(!c.enabled) },
    ...(check?.signedIn ? [{ key: "logout", label: "Cerrar sesión", onSelect: onLogout }] : []),
    { key: "remove", label: "Quitar…", onSelect: () => setSure(true) },
  ];
  return (
    <div className={`con-row is-${st}`} data-flip={c.name}>
      <span className="con-what">
        <b>{label}</b>
        <small className="mono" title={c.where}>
          {c.where}
        </small>
      </span>
      {sure ? (
        <span className="con-end">
          <span className="con-st">¿Quitarlo, con su sesión y sus llaves?</span>
          <Button size="sm" variant="danger" onClick={onRemove}>
            Sí, quitar
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSure(false)}>
            No
          </Button>
        </span>
      ) : signing ? (
        <span className="con-end">
          <span className="con-st" role="status">
            {signing.url ? "Autoriza en tu navegador" : "Abriendo el navegador…"}
          </span>
          {signing.url && (
            <Button size="sm" variant="ghost" onClick={() => openLink(signing.url!)}>
              Abrir otra vez
            </Button>
          )}
          <Button size="sm" onClick={onCancel}>
            Cancelar
          </Button>
        </span>
      ) : (
        <span className="con-end">
          {st === "ok" && n > 0 ? (
            <button type="button" className="con-tools" aria-expanded={open} onClick={() => setOpen(!open)}>
              {n} {n === 1 ? "herramienta" : "herramientas"} <Icon name="chev" small />
            </button>
          ) : (
            <span className="con-st" role="status">
              {st === "ok" ? "conectado, sin herramientas" : st === "auth" ? "pide iniciar sesión" : st === "error" ? "no se conectó" : st === "off" ? "apagado" : "probando…"}
            </span>
          )}
          {st === "auth" && (
            <Button size="sm" variant="secondary" disabled={busy} aria-label={`Iniciar sesión en ${c.name}`} onClick={onSignIn}>
              Iniciar sesión
            </Button>
          )}
          {st === "error" && (
            <Button size="sm" onClick={onCheck}>
              Reintentar
            </Button>
          )}
          <Where of={label} projects={c.projects} onChange={onScope} />
          <MoreMenu below label={`Más acciones de ${label}`} options={options} />
        </span>
      )}
      {st === "error" && check?.error && <pre className="con-why">{check.error}</pre>}
      {open && st === "ok" && (
        <ul className="con-list">
          {check!.tools.map((t) => (
            <li key={t.name}>
              <span>{t.title}</span>
              <small>{t.about || "sin descripción"}</small>
              <small>{t.readOnly ? "solo lee" : "pide permiso"}</small>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AddForm({ onCancel, onDone }: { onCancel: () => void; onDone: (name: string) => Promise<void> }) {
  const [kind, setKind] = useState<"web" | "local">("web");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [command, setCommand] = useState("");
  const [vars, setVars] = useState("");
  const [projects, setProjects] = useState<string[]>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const box = useRef<HTMLFormElement>(null);
  usePanel(box, onCancel);
  const ready = !!name.trim() && !!(kind === "web" ? url : command).trim();
  async function submit() {
    if (busy || !ready) return;
    const env = readEnv(vars);
    if (kind === "local" && typeof env === "string") return setErr(env);
    setBusy(true);
    setErr("");
    try {
      await onDone(await addConnector(kind === "web" ? { name, url, token, projects } : { name, command, env: env as Record<string, string>, projects }));
    } catch (x) {
      setErr(errText(x));
      setBusy(false);
    }
  }
  return (
    <form ref={box} className="surface surface--line con-form" onSubmit={(e) => e.preventDefault()} onKeyDown={(e) => e.key === "Enter" && e.target instanceof HTMLInputElement && (e.preventDefault(), void submit())}>
      <Segmented
        size="sm"
        label="Qué tipo de conector"
        value={kind}
        onChange={setKind}
        options={[
          { value: "web", label: "Un servicio en internet" },
          { value: "local", label: "Un programa en esta computadora" },
        ]}
      />
      <label className="form-field">
        <span>Nombre</span>
        <input className="well" data-first value={name} placeholder="Linear" onChange={(e) => setName(e.target.value)} />
      </label>
      {kind === "web" ? (
        <>
          <label className="form-field">
            <span>Dirección</span>
            <input className="well mono" value={url} placeholder="https://mcp.linear.app/mcp" onChange={(e) => setUrl(e.target.value)} />
          </label>
          <label className="form-field">
            <span>Llave, si no usa inicio de sesión</span>
            <input className="well" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
          </label>
        </>
      ) : (
        <>
          <label className="form-field">
            <span>Comando que lo arranca</span>
            <input className="well mono" value={command} placeholder="npx -y @modelcontextprotocol/server-postgres" onChange={(e) => setCommand(e.target.value)} />
          </label>
          <label className="form-field">
            <span>Variables, si pide (NOMBRE=valor, una por renglón)</span>
            <textarea className="well mono" rows={2} value={vars} onChange={(e) => setVars(e.target.value)} />
          </label>
        </>
      )}
      <div className="form-field">
        <span>Dónde se puede usar</span>
        <Where align="start" projects={projects} onChange={setProjects} />
      </div>
      {err && (
        <p className="con-err" role="alert">
          {err}
        </p>
      )}
      <div className="con-form-end">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
        <Button size="sm" variant="secondary" sending={busy} disabled={!ready} onClick={() => void submit()}>
          Agregar
        </Button>
      </div>
    </form>
  );
}
