/**
 * Ajustes › Conectores: herramientas de otros servicios (servidores MCP). Una lista para Claude Code y para GLM, con
 * una sola sesión (engine/lib/conectores.ts). Cada renglón dice si funciona; al tocarlo, qué herramientas trae.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Section, toastError } from "../components/ui";
import { Button, Icon, notify, Segmented, type MenuOption } from "../ui";
import { MoreMenu } from "../ui/work/Work";
import { addConnector, bringConnectors, cancelConnectorLogin, checkConnectors, enableConnector, foundConnectors, listConnectors, loginConnector, logoutConnector, removeConnector } from "../work/api";
import { connectorLabel, readEnv, type Connector, type ConnectorCheck, type FoundConnector } from "../work/connectors";
import "./Connectors.css";

const errText = (e: unknown) => String(e).replace(/^Error: /, "");

export function ConnectorsSection() {
  const [list, setList] = useState<Connector[] | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [checks, setChecks] = useState<Record<string, ConnectorCheck | undefined>>({});
  const [found, setFound] = useState<FoundConnector[]>([]);
  const [adding, setAdding] = useState(false);
  const [signing, setSigning] = useState<{ name: string; url?: string } | null>(null);
  const alive = useRef(true);

  const check = useCallback(async (name?: string) => {
    setChecks((c) => (name ? { ...c, [name]: undefined } : {}));
    try {
      const got = await checkConnectors(name);
      if (alive.current) setChecks((c) => ({ ...c, ...Object.fromEntries(got.map((x) => [x.name, x])) }));
    } catch (e) {
      if (name && alive.current) setChecks((c) => ({ ...c, [name]: { name, state: "error", tools: [], error: errText(e) } }));
      else toastError(e);
    }
  }, []);
  const load = useCallback(async () => {
    const r = await listConnectors();
    if (!alive.current) return;
    setList(r.servers);
    setErrors(r.errors);
    void foundConnectors().then((f) => alive.current && setFound(f), () => undefined);
  }, []);
  useEffect(() => {
    alive.current = true;
    load().then(() => check(), (e) => (setList([]), setErrors([errText(e)])));
    return () => {
      alive.current = false;
      void cancelConnectorLogin().catch(() => undefined);
    };
  }, [load, check]);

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
  const bring = (names: string[]) =>
    void act(async () => {
      const brought = await bringConnectors(names);
      await load();
      brought.forEach((n) => void check(n));
    })();

  if (!list) return null;
  // Los de un solo proyecto se traen de uno en uno: aquí valdrían en todos (una base de producción, por ejemplo).
  const usable = found.filter((f) => !f.why && !f.project);
  return (
    <>
      <Section title="Conectores" extra={!adding && <Button size="sm" onClick={() => setAdding(true)}>Agregar</Button>}>
        <p className="muted small">Herramientas de otros servicios para tus tareas. Los usan igual Claude Code y GLM, con los mismos permisos; Codex todavía no.</p>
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
          <div className="con-card">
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
                onCheck={() => void check(c.name)}
                onLogout={act(() => logoutConnector(c.name), c.name)}
                onRemove={act(() => removeConnector(c.name))}
              />
            ))}
          </div>
        )}
        {!list.length && !adding && !errors.length && <p className="con-none">Aún no hay ninguno.</p>}
      </Section>
      {found.length > 0 && (
        <Section title="Los que ya tienes en otros programas" extra={usable.length > 1 && <Button size="sm" variant="ghost" onClick={() => bring(usable.map((f) => f.name))}>Traer todos</Button>}>
          <p className="muted small">Se copian a Pilas con sus llaves y valen en todos tus proyectos; allá no cambia nada. La sesión se inicia otra vez aquí.</p>
          <div className="con-card">
            {found.map((f) => (
              <div key={f.name} className="con-row is-found">
                <span className="con-what">
                  <b>{connectorLabel(f.name)}</b>
                  <small>
                    {f.from}
                    {f.project && `, solo en ${f.project}`} · {f.why ?? <span className="mono">{f.where}</span>}
                  </small>
                </span>
                {!f.why && (
                  <Button size="sm" onClick={() => bring([f.name])}>
                    Traer
                  </Button>
                )}
              </div>
            ))}
          </div>
        </Section>
      )}
    </>
  );
}

function Row({ c, check, signing, busy, onSignIn, onCancel, onToggle, onCheck, onLogout, onRemove }: {
  c: Connector;
  /** Sin él, se está probando. */
  check?: ConnectorCheck;
  signing: { url?: string } | null;
  busy: boolean;
  onSignIn: () => void;
  onCancel: () => void;
  onToggle: (on: boolean) => void;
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
    <div className={`con-row is-${st}`}>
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
            <Button size="sm" variant="ghost" onClick={() => void openUrl(signing.url!)}>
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
            <Button size="sm" variant="secondary" disabled={busy} onClick={onSignIn}>
              Iniciar sesión
            </Button>
          )}
          {st === "error" && (
            <Button size="sm" onClick={onCheck}>
              Reintentar
            </Button>
          )}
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
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus({ preventScroll: true }), []);
  const ready = !!name.trim() && !!(kind === "web" ? url : command).trim();
  async function submit() {
    if (busy || !ready) return;
    const env = readEnv(vars);
    if (kind === "local" && typeof env === "string") return setErr(env);
    setBusy(true);
    setErr("");
    try {
      await onDone(await addConnector(kind === "web" ? { name, url, token } : { name, command, env: env as Record<string, string> }));
    } catch (x) {
      setErr(errText(x));
      setBusy(false);
    }
  }
  return (
    <form
      className="con-form"
      onSubmit={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === "Escape") (e.stopPropagation(), onCancel());
        else if (e.key === "Enter" && e.target instanceof HTMLInputElement) (e.preventDefault(), void submit());
      }}
    >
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
      <label className="field">
        <span>Nombre</span>
        <input ref={first} value={name} placeholder="Linear" onChange={(e) => setName(e.target.value)} />
      </label>
      {kind === "web" ? (
        <>
          <label className="field">
            <span>Dirección</span>
            <input className="mono" value={url} placeholder="https://mcp.linear.app/mcp" onChange={(e) => setUrl(e.target.value)} />
          </label>
          <label className="field">
            <span>Llave, si no usa inicio de sesión</span>
            <input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
          </label>
        </>
      ) : (
        <>
          <label className="field">
            <span>Comando que lo arranca</span>
            <input className="mono" value={command} placeholder="npx -y @modelcontextprotocol/server-postgres" onChange={(e) => setCommand(e.target.value)} />
          </label>
          <label className="field">
            <span>Variables, si pide (NOMBRE=valor, una por renglón)</span>
            <textarea className="mono" rows={2} value={vars} onChange={(e) => setVars(e.target.value)} />
          </label>
        </>
      )}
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
