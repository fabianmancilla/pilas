/**
 * «Conectar» un proveedor en su misma fila: «Iniciar sesión» (OAuth de Pi, el navegador lo abre la UI) y
 * «Pegar llave» (se prueba con una respuesta de una palabra). Lo usan Equipo › Modelos y el asistente de
 * primera vez; la lista es `work/providers.ts`.
 */
import { useState } from "react";
import { Button, notify, rovingKeys, StateBadge, tabStop } from "../ui";
import { needsRestart, providerKey, providerOAuth, providerOAuthAnswer, providerOAuthCancel } from "../work/api";
import { reloadModels } from "../work/models";
import { HIGHSPEED, ZAI_REGIONS, type Connectable, type ZaiRegion } from "../work/providers";
import { openUrl } from "@tauri-apps/plugin-opener";
import "./ProviderConnect.css";

/** Inicio de sesión en curso en una fila de «Conectar». */
type Signing = { id: string; name: string; url?: string; code?: string; manual?: boolean; paste?: boolean; finishing?: boolean; error?: string };

const errText = (e: unknown) => String(e).replace(/^Error: /, "");

/** Estado y acciones de «Conectar»: una sola fila abierta a la vez. */
export function useProviderConnect() {
  // La fila abierta, lo que se pegó, si se está probando y qué falló.
  const [joining, setJoining] = useState<string | null>(null);
  const [keyText, setKeyText] = useState("");
  const [testing, setTesting] = useState(false);
  const [joinError, setJoinError] = useState("");
  const [zaiRegion, setZaiRegion] = useState<ZaiRegion>("zai");
  // «Iniciar sesión»: la fila con el navegador abierto y lo que mostró el proveedor.
  const [signing, setSigning] = useState<Signing | null>(null);
  const [pasteText, setPasteText] = useState("");

  function openJoin(id: string | null) {
    setJoining(id);
    setKeyText("");
    setJoinError("");
    if (id) setSigning((s) => (s?.error ? null : s));
  }
  const signingLive = !!signing && !signing.error;
  async function signIn(id: string, name: string) {
    if (signingLive) return;
    openJoin(null);
    setPasteText("");
    setSigning({ id, name });
    const patch = (p: Partial<Signing>) => setSigning((s) => (s?.id === id ? { ...s, ...p } : s));
    try {
      // El navegador lo abre la UI (opener de Tauri), no el ayudante: así sirve igual en Windows y macOS.
      const r = await providerOAuth(id, (e) => {
        if (e.event === "auth_url") {
          patch({ url: e.url });
          void openUrl(e.url).catch(() => undefined);
        } else if (e.event === "device_code") {
          patch({ url: e.url, code: e.userCode });
          void openUrl(e.url).catch(() => undefined);
        } else if (e.event === "manual") patch({ manual: true });
        // Un aviso antes de la página (OpenRouter: «escuchando en…») no es «terminando».
        else setSigning((s) => (s?.id === id && (s.url || s.code) ? { ...s, finishing: true } : s));
      });
      setSigning(null);
      await reloadModels(true);
      const who = r.account ? ` como ${r.account}` : "";
      notify(
        r.becameDefault
          ? `Sesión iniciada en ${name}${who}. Tus tareas nuevas usarán ${r.model}; los demás modelos quedan ocultos: enciende los que quieras.`
          : `Sesión iniciada en ${name}${who}: ${r.models} modelo${r.models === 1 ? "" : "s"}, ocultos. Enciende los que quieras usar.`,
      );
    } catch (e) {
      const msg = needsRestart(e) ? "Reinicia Pilas (bandeja › Salir) para iniciar sesión desde aquí." : errText(e);
      // Cancelar (botón o Esc) no es un error que mostrar.
      if (/^Se canceló/.test(msg)) setSigning((s) => (s?.id === id ? null : s));
      else patch({ error: msg, finishing: false });
    }
  }
  function cancelSignIn() {
    if (!signing) return;
    if (signing.error) setSigning(null);
    else void providerOAuthCancel(signing.id).catch(() => setSigning(null));
  }
  async function sendPaste() {
    if (!signing || !pasteText.trim()) return;
    try {
      await providerOAuthAnswer(signing.id, pasteText.trim());
      setPasteText("");
      setSigning((s) => (s ? { ...s, paste: false, finishing: true } : s));
    } catch (e) {
      setSigning((s) => (s ? { ...s, error: errText(e) } : s));
    }
  }
  async function connect(id: string, name: string) {
    if (!keyText.trim() || testing) return;
    setTesting(true);
    setJoinError("");
    try {
      const r = await providerKey(id, keyText.trim());
      setKeyText("");
      setJoining(null);
      await reloadModels(true);
      notify(
        (r.becameDefault
          ? `${name} conectado. Tus tareas nuevas usarán ${r.model}; los demás modelos de ${name} quedan ocultos: enciende los que quieras.`
          : `${name} conectado: ${r.models} modelo${r.models === 1 ? "" : "s"}, ocultos. Enciende los que quieras usar.`) + (r.warning ? ` Ojo: ${r.warning}.` : ""),
        r.warning ? { tone: "error" } : {},
      );
    } catch (e) {
      setJoinError(needsRestart(e) ? "Reinicia Pilas (bandeja › Salir) para conectar proveedores desde aquí." : errText(e));
    } finally {
      setTesting(false);
    }
  }
  return {
    joining,
    keyText,
    setKeyText,
    testing,
    joinError,
    setJoinError,
    zaiRegion,
    setZaiRegion,
    signing,
    setSigning,
    pasteText,
    setPasteText,
    signingLive,
    openJoin,
    signIn,
    cancelSignIn,
    sendPaste,
    connect,
  };
}

export type ProviderConnect = ReturnType<typeof useProviderConnect>;

/**
 * Una fila de «Conectar»: nombre, para qué sirve y sus botones; abajo, en la misma fila, el inicio de sesión
 * o la llave. `connected`: ya está conectado (el asistente lo deja a la vista con «Conectado»; Equipo no lo
 * pasa porque quita de la lista lo conectado).
 */
export function ProviderRow({ x, pc, connected }: { x: Connectable; pc: ProviderConnect; connected?: boolean }) {
  const { joining, keyText, setKeyText, testing, joinError, setJoinError, zaiRegion, setZaiRegion, signing, setSigning, pasteText, setPasteText, signingLive } = pc;
  const { openJoin, signIn, cancelSignIn, sendPaste, connect } = pc;
  // z.ai: la llave va al proveedor de la región elegida (`zai` o `zai-coding-cn`).
  const region = x.id === "zai" ? ZAI_REGIONS.find((r) => r.id === zaiRegion)! : null;
  const target = region?.id ?? x.id;
  const keysUrl = region?.keys ?? x.keys;
  const sign = signing?.id === x.id ? signing : null;
  return (
    <div>
      <div className="prov-row">
        <span>
          <b>{x.name}</b>
          {x.sub && <small>{x.sub}</small>}
        </span>
        {connected ? (
          <StateBadge tone="ok" icon="check">
            Conectado
          </StateBadge>
        ) : (
          joining !== x.id &&
          !sign && (
            <span className="prov-actions">
              {x.oauth && (
                <Button size="sm" disabled={signingLive} onClick={() => void signIn(x.id, x.name)}>
                  Iniciar sesión
                </Button>
              )}
              {x.oauth !== "only" && (
                <Button size="sm" onClick={() => openJoin(x.id)}>
                  {x.oauth ? "Pegar llave" : "Conectar"}
                </Button>
              )}
            </span>
          )
        )}
      </div>
      {sign && (
        <div className="prov-join" onKeyDown={(e) => e.key === "Escape" && cancelSignIn()}>
          {sign.code && !sign.finishing && !sign.error ? (
            <input
              className="well"
              readOnly
              autoFocus
              aria-label={`Código para ${x.name}`}
              value={sign.code}
              onFocus={(e) => e.currentTarget.select()}
            />
          ) : sign.paste && !sign.finishing && !sign.error ? (
            <input
              className="well"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              aria-label="Dirección final del navegador"
              placeholder="Pega la dirección que quedó en el navegador"
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void sendPaste()}
            />
          ) : (
            <span className="prov-wait">
              {sign.error ? "No se pudo iniciar sesión" : sign.finishing ? "Terminando de conectar…" : sign.url ? "Termina en tu navegador" : "Abriendo tu navegador…"}
            </span>
          )}
          {sign.error ? (
            <Button size="sm" variant="primary" onClick={() => void signIn(x.id, x.name)}>
              Reintentar
            </Button>
          ) : sign.finishing ? (
            <span />
          ) : sign.code ? (
            <Button size="sm" onClick={() => void navigator.clipboard.writeText(sign.code!).then(() => notify("Código copiado"), () => undefined)}>
              Copiar código
            </Button>
          ) : sign.paste ? (
            <Button size="sm" variant="primary" disabled={!pasteText.trim()} onClick={() => void sendPaste()}>
              Enviar
            </Button>
          ) : (
            <span />
          )}
          <Button size="sm" onClick={cancelSignIn}>
            {sign.error ? "Cerrar" : "Cancelar"}
          </Button>
          <p className={`prov-hint${sign.error ? " is-err" : ""}`} role={sign.error ? "alert" : undefined}>
            {sign.error ??
              (sign.code
                ? "Escribe este código en la página que se abrió en tu navegador y autoriza a Pilas."
                : sign.url
                  ? "Inicia sesión y autoriza en la página que se abrió; Pilas sigue solo cuando termines."
                  : "La sesión se guarda solo en esta PC, como lo hace Pi.")}
            {!sign.error && sign.url && (
              <>
                {" "}
                <button type="button" className="linkbtn" onClick={() => void openUrl(sign.url!)}>
                  Abrir la página otra vez
                </button>
              </>
            )}
            {!sign.error && sign.manual && !sign.paste && !sign.code && (
              <>
                {" · "}
                <button type="button" className="linkbtn" onClick={() => setSigning((s) => (s ? { ...s, paste: true } : s))}>
                  ¿El navegador no regresó a Pilas?
                </button>
              </>
            )}
          </p>
        </div>
      )}
      {joining === x.id && (
        <div className="prov-join" onKeyDown={(e) => e.key === "Escape" && !testing && openJoin(null)}>
          {region && (
            <div className="seg small prov-region" role="radiogroup" onKeyDown={rovingKeys} aria-label="Dónde contrataste el plan">
              {ZAI_REGIONS.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  role="radio"
                  aria-checked={zaiRegion === r.id}
                  tabIndex={tabStop(zaiRegion === r.id)}
                  className={zaiRegion === r.id ? "on" : ""}
                  disabled={testing}
                  onClick={() => setZaiRegion(r.id)}
                >
                  {r.label}
                </button>
              ))}
            </div>
          )}
          <input
            className="well"
            type="password"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            aria-label={`Llave de API de ${x.name}`}
            placeholder={region ? "Pega la llave de tu Coding Plan" : `Pega tu llave de ${x.name}`}
            value={keyText}
            disabled={testing}
            onChange={(e) => {
              setKeyText(e.target.value);
              setJoinError("");
            }}
            onKeyDown={(e) => e.key === "Enter" && void connect(target, x.name)}
          />
          <Button size="sm" variant="primary" disabled={!keyText.trim() || testing} onClick={() => void connect(target, x.name)}>
            {testing ? "Probando…" : "Conectar"}
          </Button>
          <Button size="sm" disabled={testing} onClick={() => openJoin(null)}>
            Cancelar
          </Button>
          <p className={`prov-hint${joinError ? " is-err" : ""}`} role={joinError ? "alert" : undefined}>
            {joinError ||
              (region
                ? `Pega la llave de tu Coding Plan, no la de pago por uso. ${HIGHSPEED} `
                : x.note
                  ? `${x.note} `
                  : "") +
                `Se guarda solo en esta PC (como lo hace Pi) y se prueba con una respuesta de una palabra. Sus modelos llegan ocultos: enciende los que quieras usar.`}
            {!joinError && keysUrl && (
              <>
                {" "}
                <button type="button" className="linkbtn" onClick={() => void openUrl(keysUrl)}>
                  ¿Dónde consigo la llave?
                </button>
              </>
            )}
          </p>
        </div>
      )}
    </div>
  );
}
