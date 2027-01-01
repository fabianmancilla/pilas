/**
 * Ajustes › Telegram: escribirle a Pilas desde el celular. Aquí se conecta el bot (su token no se vuelve a mostrar), se
 * empareja tu cuenta con un código y se ve qué chats tienen acceso. Quien lee los mensajes es src-tauri/src/telegram.rs.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Section, toastError } from "../components/ui";
import { Button, notify, SettingRow, Switch, useFlip } from "../ui";
import {
  setSetting,
  telegramClearToken,
  telegramForget,
  telegramPair,
  telegramSetToken,
  telegramStatus,
  telegramTest,
  TELEGRAM_ALERTS_KEY,
  TELEGRAM_AWAY_KEY,
  type TelegramChat,
  type TelegramStatus,
} from "../work/api";
import { errText } from "./localFormat";
import "./Connectors.css";
import "./Telegram.css";

/** Cada cuánto se pregunta si ya mandaste el código. */
const POLL_MS = 3000;
const STATE = {
  polling: { label: "Leyendo mensajes", pill: "st-done" },
  error: { label: "Sin conexión", pill: "run-failed" },
  off: { label: "Sin configurar", pill: "" },
};
const timeOf = (ms: number) => new Date(ms).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" });
const dateOf = (ms: number) => new Date(ms).toLocaleDateString("es-MX", { day: "numeric", month: "short", year: "numeric" });
/** El mismo chat emparejado otra vez cuenta como nuevo. */
const chatKey = (c: TelegramChat) => `${c.chatId}:${c.createdAt}`;

export function TelegramSection() {
  const [status, setStatus] = useState<TelegramStatus | null>(null);
  const [loadError, setLoadError] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [sure, setSure] = useState(false);
  /** En qué acabó el último código. */
  const [outcome, setOutcome] = useState<"paired" | "gone" | null>(null);
  const alive = useRef(true);
  /** Los chats que ya estaban al pedir el código. */
  const known = useRef(new Set<string>());
  /** Sube con cada acción: lo que se preguntó antes de ella ya no vale. */
  const turn = useRef(0);
  const acting = useRef(false);

  const load = useCallback(async () => {
    setLoadError("");
    try {
      const s = await telegramStatus();
      if (!alive.current) return;
      known.current = new Set(s.chats.map(chatKey));
      setStatus(s);
    } catch (e) {
      if (alive.current) setLoadError(errText(e));
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  const pairing = status?.pairing ?? null;
  const code = pairing?.code;
  const expiresAt = pairing?.expiresAt ?? 0;
  useEffect(() => {
    if (!code) return;
    let asking = false;
    let stopped = false;
    const timer = setInterval(async () => {
      if (asking || acting.current) return;
      asking = true;
      const asked = turn.current;
      const s = await telegramStatus().catch(() => null); // sin respuesta: se vuelve a preguntar
      asking = false;
      if (stopped || asked !== turn.current) return;
      const paired = !!s?.chats.some((c) => !known.current.has(chatKey(c)));
      const gone = Date.now() >= expiresAt || (!!s && !s.pairing);
      if (paired || gone) setOutcome(paired ? "paired" : "gone");
      setStatus((old) => {
        const next = s ?? old;
        return next && (paired || gone) ? { ...next, pairing: null } : next;
      });
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [code, expiresAt]);

  /** Una acción a la vez; si falla, lo dice y todo queda como estaba. */
  async function act(name: string, run: () => Promise<void>) {
    if (acting.current) return;
    acting.current = true;
    turn.current++;
    setBusy(name);
    try {
      await run();
    } catch (e) {
      toastError(e);
    } finally {
      acting.current = false;
      if (alive.current) setBusy(null);
    }
  }
  const save = () =>
    act("save", async () => {
      setStatus(await telegramSetToken(token.trim()));
      setToken("");
      setOutcome(null);
    });
  const test = () =>
    act("test", async () => {
      await telegramTest(null);
      notify("Mensaje de prueba enviado.");
    });
  function clear() {
    if (!sure) return setSure(true); // primer clic: pide confirmar en el mismo lugar
    setSure(false);
    void act("clear", async () => {
      setStatus(await telegramClearToken());
      setOutcome(null);
      notify("Se quitó el bot de Pilas.");
    });
  }
  const pair = () =>
    act("pair", async () => {
      const p = await telegramPair();
      known.current = new Set(status?.chats.map(chatKey));
      setOutcome(null);
      setStatus((s) => s && { ...s, pairing: p });
    });
  const forget = (c: TelegramChat) =>
    act(`forget:${c.chatId}`, async () => {
      setStatus(await telegramForget(c.chatId));
      setOutcome(null);
    });
  const toggle = (field: "alerts" | "awayOnly", key: string, on: boolean) =>
    act(field, async () => {
      setStatus((s) => s && { ...s, [field]: on });
      try {
        await setSetting(key, on ? "1" : "0");
      } catch (e) {
        setStatus((s) => s && { ...s, [field]: !on });
        throw e;
      }
    });

  const box = useRef<HTMLDivElement>(null);
  useFlip(box, [status?.chats.length], { ready: !!status });
  if (!status) {
    if (!loadError) return null;
    return (
      <Section title="Telegram" extra={<Button size="sm" onClick={() => void load()}>Reintentar</Button>}>
        <p className="con-err" role="alert">
          {loadError}
        </p>
      </Section>
    );
  }
  const st = STATE[status.configured ? status.state : "off"];
  return (
    <div className="set-group" ref={box}>
      <Section title="Telegram" extra={<span className={`pill ${st.pill}`}>{st.label}</span>}>
        <p className="muted small">
          Escríbele a Pilas desde Telegram: pides algo, respondes preguntas y das permisos sin abrir la Mac. Cada chat tiene un proyecto y una conversación, igual que en la ventana.
        </p>
        {status.configured ? (
          <div className="con-card">
            <div className="con-row">
              <span className="con-what">
                <b>{status.bot ? `Conectado como ${status.bot}` : "Bot guardado"}</b>
                <small role="status">
                  {status.state === "polling" ? "Leyendo mensajes." : status.state === "error" ? "Sin conexión: por ahora no lee mensajes." : "Apagado: no lee mensajes."}
                </small>
              </span>
              <span className="con-end">
                <Button size="sm" sending={busy === "test"} disabled={!!busy || !status.chats.length} title={status.chats.length ? undefined : "Primero empareja tu Telegram"} onClick={() => void test()}>
                  Mensaje de prueba
                </Button>
                <Button size="sm" variant={sure ? "danger" : "ghost"} sending={busy === "clear"} disabled={!!busy} onClick={clear} onBlur={() => setSure(false)}>
                  {sure ? "¿Quitar el bot? Clic otra vez" : "Quitar bot"}
                </Button>
              </span>
            </div>
          </div>
        ) : (
          <>
            <ol className="tg-steps">
              <li>
                En Telegram, háblale a @BotFather y mándale <code>/newbot</code>; ponle nombre y usuario.
              </li>
              <li>
                Pega aquí el token que te dé.
                <div className="tg-token">
                  <input
                    className="well"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label="Token del bot de Telegram"
                    placeholder="Pega el token del bot"
                    value={token}
                    disabled={busy === "save"}
                    onChange={(e) => setToken(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && token.trim() && void save()}
                  />
                  <Button size="sm" variant="primary" sending={busy === "save"} disabled={!token.trim() || !!busy} onClick={() => void save()}>
                    Guardar
                  </Button>
                </div>
              </li>
            </ol>
            <p className="muted small">Solo quien emparejes su cuenta puede usarlo: el bot ejecuta un agente con shell en tu computadora.</p>
          </>
        )}
        {status.error && (
          <p className="con-err" role="alert">
            {status.error}
          </p>
        )}
      </Section>

      {status.configured && (
        <Section title="Emparejar">
          {pairing ? (
            <div className="tg-pair">
              <span className="tg-code">{pairing.code}</span>
              <p>
                Mándale esto al bot: <code>/start {pairing.code}</code>
              </p>
              <p className="muted small" role="status">
                Vale hasta {timeOf(pairing.expiresAt)} · Esperando…
              </p>
            </div>
          ) : (
            <>
              {outcome && (
                <p className={outcome === "paired" ? "tg-paired" : "con-none"} role="status">
                  {outcome === "paired" ? "Emparejado ✓" : "Ese código ya no vale. Pide otro."}
                </p>
              )}
              <div>
                <Button size="sm" sending={busy === "pair"} disabled={!!busy} onClick={() => void pair()}>
                  Emparejar mi Telegram
                </Button>
              </div>
            </>
          )}
        </Section>
      )}

      <Section title="Chats con acceso">
        {status.chats.length ? (
          <div className="con-card">
            {status.chats.map((c) => (
              <div key={c.chatId} className="con-row" data-flip={String(c.chatId)}>
                <span className="con-what">
                  <b>{c.firstName}</b>
                  <small>
                    Proyecto: {c.projectName} · desde el {dateOf(c.createdAt)}
                  </small>
                </span>
                <span className="con-end">
                  <Button size="sm" variant="ghost" sending={busy === `forget:${c.chatId}`} disabled={!!busy} aria-label={`Olvidar el chat de ${c.firstName}`} onClick={() => void forget(c)}>
                    Olvidar
                  </Button>
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="con-none">Todavía ningún chat. Empareja el tuyo para empezar.</p>
        )}
      </Section>

      <Section title="Avisos por Telegram">
        <SettingRow
          label="Avisar de las tareas de la Mac"
          htmlFor="tg-alerts"
          help="Los permisos y preguntas que detienen una tarea arrancada en la Mac llegan con botones para responder. También sus fallas."
        >
          <Switch id="tg-alerts" checked={status.alerts} disabled={!!busy} onChange={(on) => void toggle("alerts", TELEGRAM_ALERTS_KEY, on)} />
        </SettingRow>
        {status.alerts && (
          <SettingRow
            label="Solo cuando no estoy en la computadora"
            htmlFor="tg-away"
            help="Esperan mientras la uses y llegan si pasas 2 minutos sin tocarla y nadie los atendió. Lo de tus conversaciones de Telegram llega siempre."
          >
            <Switch id="tg-away" checked={status.awayOnly} disabled={!!busy} onChange={(on) => void toggle("awayOnly", TELEGRAM_AWAY_KEY, on)} />
          </SettingRow>
        )}
      </Section>

      <Section title="Lo que puedes mandarle">
        <ul className="tg-can">
          <li>Texto libre: un pedido en el proyecto del chat. El siguiente mensaje continúa la conversación.</li>
          <li>
            Fotos, documentos, stickers y videos (hasta 20 MB) llegan como adjuntos de la conversación; varios mandados juntos, en un solo mensaje.
          </li>
          <li>Notas de voz: las transcribe el dictado de Pilas y el texto entra como tu mensaje (te muestra lo que entendió).</li>
          <li>«Mándame el archivo»: el agente te manda ahí documentos, imágenes y videos (hasta 50 MB), también desde una conversación de la ventana.</li>
          <li>Si una tarea falla, el aviso trae «Reintentar».</li>
          <li>
            <code>/proyecto</code>: elige el proyecto con botones, o escribe <code>/proyecto Nombre</code>.
          </li>
          <li>
            <code>/nueva</code>: empieza otra conversación.
          </li>
          <li>
            <code>/estado</code>: qué trabaja en Pilas y qué te espera.
          </li>
          <li>
            <code>/parar</code>: detiene la conversación de este chat (y te ofrece detener las demás).
          </li>
          <li>
            <code>/cancelar</code>: cancela la pregunta de texto que te hizo.
          </li>
          <li>
            <code>/ayuda</code>: esta lista.
          </li>
        </ul>
        <p className="muted small tg-note">Las respuestas del agente pasan por los servidores de Telegram. Los grupos no se atienden. Para las notas de voz hace falta el motor de dictado, que se baja la primera vez que usas el micrófono de la caja de escribir.</p>
      </Section>
    </div>
  );
}
