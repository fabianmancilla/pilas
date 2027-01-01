/**
 * Equipo › Modelos › «En este equipo» (docs/UX-EQUIPO.md › Propuesta para «En este equipo», maqueta
 * `pilas-diseno\Modelos locales v1.html`): los modelos que corre Pilas con sus propios motores,
 * llama.cpp y Splash o Strata (src-tauri/src/local.rs). «Ahora» dice qué está cargado y cuánta memoria usa; cada
 * modelo abre su página con lo medido y de dónde vienen sus archivos.
 */
import { useCallback, useEffect, useState } from "react";
import { Button, cantRead, Empty, Icon, StateBadge, ViewBody, Tag, useRetry } from "../ui";
import { notify } from "../ui/toast";
import { MoreMenu } from "../ui/work/Work";
import { navigate } from "../nav";
import {
  localAdd,
  localAdjustReset,
  localEnroll,
  localEnrollAccept,
  localEnrollAnswer,
  localEnrollStatus,
  localEnrollStop,
  localEngineDownload,
  localEngineStatus,
  localEnginesCheck,
  localEngineRollback,
  localEngineUpdate,
  localFound,
  localLive,
  localModels,
  localRecommended,
  localRecommendedDownload,
  localRecommendedStop,
  localRemove,
  localReveal,
  localUnload,
  needsRestart,
  type EngineDownload,
  type EnrollJob,
  type LocalFoundList,
  type LocalLive,
  type LocalModelView,
  type LocalModels,
  type LocalNuevo,
  type LocalPublisher,
  type LocalRecommended,
  type LocalTrial,
  type ModelInfo,
} from "../work/api";
import { reloadModels } from "../work/catalog";

import { ctxLabel, engineBuild, engineOrg, errText, gb, ownEngine, size, tps } from "./localFormat";
import { AdjustCard, saved } from "./TeamLocalAdjust";
import { dayShort } from "../ui/work/time";

export { ctxLabel };
const fileName = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** Registro y estado del motor (al abrir y tras cada cambio) + «Ahora» cada 3 s mientras se ve. */
export function useLocal() {
  const [data, setData] = useState<LocalModels | null>(null);
  const [live, setLive] = useState<LocalLive | null>(null);
  const [old, setOld] = useState(false);
  const { error, setError } = useRetry();
  const reload = useCallback(async () => {
    try {
      setData(await localModels());
      setError(null);
    } catch (e) {
      if (needsRestart(e)) setOld(true);
      setError(cantRead("los modelos de esta computadora", e));
    }
  }, [setError]);
  const poll = useCallback(async () => {
    try {
      setLive(await localLive());
    } catch {
      /* Rust de antes: sin «Ahora» */
    }
  }, []);
  useEffect(() => {
    void reload();
    void poll();
    const t = window.setInterval(() => void poll(), 3000);
    return () => window.clearInterval(t);
  }, [reload, poll]);
  return { data, live, old, error, reload, poll };
}

/** Un modelo que ya puede correr y que los selectores no conocen (acaba de llegar su motor): se vuelve a leer el
 *  catálogo, para poder elegirlo sin reabrir Pilas. */
function useListed(data: LocalModels | null, catalog: ModelInfo[]) {
  const o = data?.overview;
  const runs = o?.status.estado === "listo" || !!o?.waiting?.length;
  const missing = runs && !!data?.models.some((v) => !v.problema && !catalog.some((m) => m.provider === "local" && m.id === v.id));
  useEffect(() => {
    if (missing) void reloadModels(true);
  }, [missing]);
}

/** El modelo cargado ahora (o cargándose) según el router. */
function current(live: LocalLive | null) {
  const m = live?.models.find((x) => x.status === "loaded" || x.status === "loading");
  return m ? { id: m.id, loading: m.status === "loading" } : null;
}

function NowStrip({ live, views, onChanged }: { live: LocalLive | null; views: LocalModelView[]; onChanged: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const cur = current(live);
  const users = live?.users ?? [];
  useEffect(() => {
    if (!users.length) setConfirm(false);
  }, [users.length]);
  if (!live) return null;
  const name = (id: string) => views.find((v) => v.id === id)?.nombre ?? id;
  const mem =
    live.usedMb != null && cur ? (
      <span className="mem">
        {live.totalMb ? (
          <span className="lm-mem" aria-hidden="true">
            <i style={{ width: `${Math.min(100, Math.round((live.usedMb / live.totalMb) * 100))}%` }} />
          </span>
        ) : null}
        {gb(live.usedMb)}
        {live.totalMb ? ` de ${gb(live.totalMb)}` : ""}
      </span>
    ) : null;
  if (live.measuring)
    return (
      <div className="lm-now">
        <span className="spin" aria-hidden="true" />
        <span className="txt">
          <b>Midiendo {live.measuring}</b> para darlo de alta <span className="sep">·</span> mientras, ningún otro modelo local corre
        </span>
        <Button size="sm" variant="ghost" onClick={() => navigate({ kind: "team", tab: "models", model: "@alta" })}>
          Ver
        </Button>
      </div>
    );
  // Solo Splash guarda lo que ya leyó; llama.cpp, dormido, vuelve a empezar.
  const paused = live.models.find((x) => x.status === "sleeping" && views.find((v) => v.id === x.id)?.motor === "splash");
  const broken = live.models.find((x) => x.failed);
  if (!cur && broken)
    return (
      <div className="lm-now">
        <Icon name="alert" small />
        <span className="txt">
          <b>{name(broken.id)} no pudo cargar</b> la última vez. Puedes medirlo otra vez o ajustarlo a mano.
        </span>
        <Button size="sm" onClick={() => navigate({ kind: "team", tab: "models", model: broken.id })}>
          Ver
        </Button>
      </div>
    );
  if (!cur)
    return (
      <div className="lm-now quiet">
        <Icon name="circle" small />
        <span className="txt">{paused ? `${name(paused.id)} en pausa: soltó la memoria y retoma en segundos.` : live.running ? "Ningún modelo cargado: la memoria de la GPU está libre." : "El motor está apagado: arranca solo cuando una tarea usa un modelo de aquí."}</span>
      </div>
    );
  const who = users[0];
  async function unload(stopRuns: boolean) {
    setBusy(true);
    try {
      const freed = live!.usedMb;
      await localUnload(stopRuns);
      setConfirm(false);
      notify(`${name(cur!.id)} ya no ocupa memoria${freed ? `: ${gb(freed)} libres` : ""}${stopRuns && who ? ` · «${who.title}» quedó para continuar después` : ""}`);
      onChanged();
    } catch (e) {
      if (!stopRuns && users.length) setConfirm(true);
      else notify(needsRestart(e) ? "Reinicia Pilas para poder liberar la memoria desde aquí" : errText(e), { tone: "error" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="lm-now">
        {cur.loading ? <span className="spin" aria-hidden="true" /> : <span className="live lm-live" aria-hidden="true" />}
        <span className="txt">
          <b>
            {cur.loading ? "Cargando " : ""}
            {name(cur.id)}
          </b>{" "}
          {who ? (
            <>
              {cur.loading ? "para" : "trabajando en"} «{who.title}»{users.length > 1 ? ` y ${users.length - 1} más` : ""}
            </>
          ) : live.agentTest ? (
            "en una prueba de agente"
          ) : cur.loading ? (
            ""
          ) : (
            <>
              cargado, sin tareas <span className="sep">·</span> sale de la memoria tras 10 min sin uso
            </>
          )}
        </span>
        {mem}
        {!cur.loading && (
          <Button size="sm" disabled={busy} aria-expanded={confirm} onClick={() => (users.length ? setConfirm((v) => !v) : void unload(false))}>
            Liberar memoria
          </Button>
        )}
      </div>
      {confirm && who && (
        <div className="lm-confirm">
          <span>
            «{who.title}» lo está usando{users.length > 1 ? ` (y ${users.length - 1} más)` : ""}: se detiene y queda para continuar después.
          </span>
          <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
            Cancelar
          </Button>
          <Button size="sm" variant="danger" sending={busy} onClick={() => void unload(true)}>
            Detener {users.length > 1 ? "las tareas" : "la tarea"} y liberar memoria
          </Button>
        </div>
      )}
    </>
  );
}

function personal(p: LocalPublisher | undefined) {
  return p?.tipo === "cuenta" ? (
    <Tag small tone="attn" title={`Cuenta personal de Hugging Face${p.desde ? ` desde ${p.desde}` : ""}${p.modelos ? `, ${p.modelos} ${p.modelos === 1 ? "modelo publicado" : "modelos publicados"}` : ""}: no hay una organización que responda por sus archivos`}>
      cuenta personal
    </Tag>
  ) : null;
}

/** «Falta el motor»: de dónde viene y «Descargar» (el clic es el permiso); avance hasta «listo». `waiting`: los únicos modelos que lo esperan. */
function EngineRow({ overview, waiting, onReady }: { overview: LocalModels["overview"]; waiting: string[]; onReady: () => void }) {
  const [dl, setDl] = useState<EngineDownload | null>(null);
  const status = overview.status;
  const org = engineOrg(overview.engineUrl);
  const which = waiting.length > 0 ? "Strata" : "motor";
  useEffect(() => {
    if (!dl || dl.estado === "listo" || dl.estado === "error") return;
    const t = window.setInterval(() => {
      void localEngineStatus().then((d) => {
        setDl(d);
        if (d?.estado === "listo") {
          notify(d.detalle);
          onReady();
        }
      });
    }, 700);
    return () => window.clearInterval(t);
  }, [dl, onReady]);
  const busy = dl && (dl.estado === "bajando" || dl.estado === "verificando");
  async function start() {
    try {
      await localEngineDownload();
      setDl({ estado: "bajando", detalle: "Empezando…", hechoMb: 0, totalMb: null });
    } catch (e) {
      notify(needsRestart(e) ? "Reinicia Pilas para poder descargar el motor" : errText(e), { tone: "error" });
    }
  }
  return (
    <div className="lm-engine">
      {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="alert" />}
      <b>
        {status.estado !== "falta"
          ? `El ${which} que hay no es el esperado: Pilas no lo usa`
          : waiting.length > 0
            ? `Falta Strata, el motor de ${waiting.join(" y ")}`
            : "Falta el motor para correr estos modelos"}
      </b>
      {busy || !org ? (
        <span />
      ) : (
        <Button size="sm" variant="primary" icon="arrowDown" onClick={() => void start()}>
          {dl?.estado === "error" ? "Intentar otra vez" : "Descargar"}
        </Button>
      )}
      <small className={dl?.estado === "error" ? "lm-err" : ""}>
        {dl ? (
          <>
            {dl.detalle}
            {dl.estado === "bajando" && dl.hechoMb > 0 ? ` ${dl.hechoMb}${dl.totalMb ? ` de ${dl.totalMb}` : ""} MB` : ""}
          </>
        ) : org === "Niko1221" ? (
          <>
            Strata {overview.strata}, de <b>Niko1221</b> en GitHub (código abierto de una cuenta personal), porque en este equipo rinde más con {waiting.length > 1 ? "esos modelos" : "ese modelo"}; los demás siguen funcionando. Pilas comprueba sus huellas SHA-256 fijas, lo revisa con Defender antes de usarlo y no lo deja actualizarse solo.
          </>
        ) : org === "lemonade-sdk" && overview.strata ? (
          <>
            {overview.engine}, de <b>lemonade-sdk</b> (proyecto de AMD), y Strata {overview.strata}, de <b>Niko1221</b> (una cuenta personal), para los modelos que rinden más con él. Los dos vienen de GitHub; Pilas comprueba sus huellas SHA-256 fijas y los revisa con Defender antes de usarlos; no instala nada en Windows.
          </>
        ) : org === "lemonade-sdk" ? (
          <>
            {overview.engine}, de <b>lemonade-sdk</b> (proyecto de AMD en GitHub). Pilas comprueba su huella SHA-256 fija y lo revisa con Defender antes de usarlo; no instala nada en Windows.
          </>
        ) : (org === "ggml-org" || org === "incoai") && overview.splash ? (
          <>
            Splash {overview.splash}, de incoai, para los modelos recomendados, y {overview.engine} para los demás. Los dos vienen de GitHub; Pilas comprueba sus huellas SHA-256 fijas y no instala nada en tu Mac.
          </>
        ) : org === "ggml-org" ? (
          <>
            {overview.engine}, de <b>ggml-org</b> (la organización oficial de llama.cpp en GitHub), con Metal. Pilas comprueba su huella SHA-256 fija antes de usarlo y solo le quita la cuarentena de macOS a lo verificado; no instala nada en tu Mac.
          </>
        ) : org ? (
          <>
            {overview.engine}, de <b>{org}</b> en GitHub. Pilas comprueba su huella SHA-256 fija antes de usarlo.
          </>
        ) : (
          <>Pilas todavía no tiene motor para esta computadora: en Mac, los modelos locales necesitan Apple Silicon.</>
        )}
      </small>
      {dl?.estado === "bajando" && dl.totalMb ? (
        <div className="lm-bar">
          <i style={{ transform: `translateX(${Math.min(0, (dl.hechoMb / dl.totalMb - 1) * 100)}%)` }} />
        </div>
      ) : null}
    </div>
  );
}

/** Una vez por sesión se pregunta si salió versión nueva de los motores (Rust pregunta a lo más una vez al día). Si
 * cambió algo, cada «En este equipo» que esté abierto se vuelve a leer. */
let enginesChecked: Promise<void> | null = null;
const enginesListeners = new Set<() => void>();
function checkEngines() {
  enginesChecked ??= localEnginesCheck()
    .then((o) => {
      if (o) enginesListeners.forEach((l) => l());
    })
    .catch(() => undefined);
  return enginesChecked;
}

/** «Volver a la versión de antes»: mientras siga instalada, también cuando ya actualizaste (que es cuando hace falta). */
function EngineBack({ grupo, said, disabled, onDone }: { grupo: LocalNuevo["grupo"]; said: string; disabled?: boolean; onDone: () => void }) {
  const [sending, setSending] = useState(false);
  const go = () => {
    setSending(true);
    void localEngineRollback(grupo)
      .then(() => (notify(said), onDone()), (e) => notify(errText(e), { tone: "error" }))
      .finally(() => setSending(false));
  };
  return (
    <Button size="sm" variant="secondary" sending={sending} disabled={disabled || sending} onClick={go}>
      Volver a la versión de antes
    </Button>
  );
}

/** «Hay motor nuevo»: de dónde sale y «Actualizar» (el clic es el permiso); avance hasta «listo». Si la versión de
 * antes sigue instalada, se puede volver a ella. */
function EngineUpdateRow({ nuevo, puedeVolver, onDone }: { nuevo: LocalNuevo; puedeVolver: boolean; onDone: () => void }) {
  const [dl, setDl] = useState<EngineDownload | null>(null);
  // Al llegar: si ya se estaba actualizando (se salió y se volvió), se retoma el avance; si falló, lo dice.
  useEffect(() => {
    void localEngineStatus().then((d) => {
      if (d && d.estado !== "listo") setDl(d);
    });
  }, []);
  useEffect(() => {
    if (!dl || dl.estado === "listo" || dl.estado === "error") return;
    const t = window.setInterval(() => {
      void localEngineStatus().then((d) => {
        setDl(d);
        if (d?.estado === "listo") {
          notify(d.detalle);
          onDone();
        }
      });
    }, 700);
    return () => window.clearInterval(t);
  }, [dl, onDone]);
  const busy = dl?.estado === "bajando" || dl?.estado === "verificando";
  async function start() {
    try {
      await localEngineUpdate(nuevo.ids);
      setDl({ estado: "bajando", detalle: "Empezando…", hechoMb: 0, totalMb: null });
    } catch (e) {
      notify(errText(e), { tone: "error" });
    }
  }
  return (
    <div className="lm-engine lm-new" role="status">
      {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="info" />}
      <b>
        Hay motor nuevo: {nuevo.nombre}
        {nuevo.masNueva ? "" : " (otra versión)"}
      </b>
      <span className="lm-acts">
        {puedeVolver && <EngineBack grupo={nuevo.grupo} said={`${nuevo.actual} otra vez en uso.`} disabled={busy} onDone={() => (setDl(null), onDone())} />}
        <Button size="sm" variant="primary" icon="arrowDown" disabled={busy} onClick={() => void start()}>
          {dl?.estado === "error" ? "Intentar otra vez" : "Actualizar"}
        </Button>
      </span>
      <small className={dl?.estado === "error" ? "lm-err" : ""}>
        {dl ? (
          <>
            {dl.detalle}
            {dl.estado === "bajando" && dl.hechoMb > 0 ? ` ${dl.hechoMb}${dl.totalMb ? ` de ${dl.totalMb}` : ""} MB` : ""}
          </>
        ) : (
          <>
            Tienes {nuevo.actual}.{nuevo.bytes > 0 ? ` Baja ${size(nuevo.bytes)}.` : ""} Pilas comprueba sus huellas SHA-256, lo revisa y lo prueba con tus modelos antes de usarlo; la versión de antes se queda para
            volver.
          </>
        )}
      </small>
      {dl?.estado === "bajando" && dl.totalMb ? (
        <div className="lm-bar">
          <i style={{ transform: `translateX(${Math.min(0, (dl.hechoMb / dl.totalMb - 1) * 100)}%)` }} />
        </div>
      ) : null}
    </div>
  );
}

/** «faltan 12 min»: redondeado, porque la red cambia. */
export function timeLeft(bytes: number, perSecond: number | null | undefined) {
  if (!perSecond || bytes <= 0) return null;
  const min = Math.ceil(bytes / perSecond / 60);
  if (min <= 1) return "falta un minuto";
  if (min < 60) return `faltan ${min} min`;
  const h = Math.floor(min / 60);
  const m = Math.round((min % 60) / 10) * 10;
  return `faltan ${h} h${m ? ` ${m} min` : ""}`;
}

const downloading = (r: LocalRecommended) => r.descarga?.estado === "bajando" || r.descarga?.estado === "verificando";

/** Los modelos recomendados para este equipo que faltan por dar de alta. */
export function RecommendedRows({ engineReady, onPaths }: { engineReady: boolean; onPaths?: (rutas: string[]) => void }) {
  const [recs, setRecs] = useState<LocalRecommended[]>([]);
  const busy = recs.some(downloading);
  const load = useCallback(async () => {
    try {
      const r = await localRecommended();
      setRecs(r);
      onPaths?.(r.map((x) => x.ruta));
    } catch {
      /* Rust de antes: sin recomendados */
    }
  }, [onPaths]);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), busy ? 1000 : 5000);
    return () => window.clearInterval(t);
  }, [load, busy]);
  return recs.map((r) => <RecommendedRow key={r.ruta} rec={r} engineReady={engineReady} wait={busy && !downloading(r)} load={load} />);
}

/** Uno: descargarlo (se puede detener y continuar) y darlo de alta. `wait`: se está descargando otro. */
function RecommendedRow({ rec, engineReady, wait, load }: { rec: LocalRecommended; engineReady: boolean; wait: boolean; load: () => Promise<void> }) {
  const [asking, setAsking] = useState(false);
  const state = rec.descarga?.estado;
  const busy = asking || downloading(rec);
  const left = rec.bytes - rec.hecho;
  const pct = Math.min(100, (rec.hecho / rec.bytes) * 100);
  const started = rec.hecho > 0;
  async function run(what: () => Promise<unknown>) {
    setAsking(true);
    try {
      await what();
      await load();
    } catch (e) {
      notify(needsRestart(e) ? "Reinicia Pilas para poder descargar modelos" : errText(e), { tone: "error" });
    } finally {
      setAsking(false);
    }
  }
  const progress = [`${size(rec.hecho)} de ${size(rec.bytes)}`, rec.descarga?.porSegundo ? `${size(rec.descarga.porSegundo)} por segundo` : null, timeLeft(left, rec.descarga?.porSegundo)];
  return (
    <div className="lm-engine lm-get">
      {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="chip" />}
      <b>
        {rec.nombre}
        <Tag small>recomendado para este equipo</Tag>
      </b>
      {rec.descargado ? (
        <Button size="sm" variant="primary" disabled={!engineReady} title={engineReady ? undefined : "Primero el motor"} onClick={() => void run(async () => { await localEnroll(rec.ruta); navigate({ kind: "team", tab: "models", model: "@alta" }); })}>
          Dar de alta
        </Button>
      ) : busy ? (
        <Button size="sm" variant="ghost" onClick={() => void run(localRecommendedStop)}>
          Detener
        </Button>
      ) : (
        <Button size="sm" variant={engineReady ? "primary" : "secondary"} icon="arrowDown" disabled={wait} title={wait ? "Se está descargando otro modelo" : undefined} onClick={() => void run(() => localRecommendedDownload(rec.ruta))}>
          {started ? "Continuar" : `Descargar ${size(rec.bytes)}`}
        </Button>
      )}
      <small>
        {rec.descargado
          ? "Ya está en tu disco. Al darlo de alta, Pilas lo mide aquí unos minutos y queda en los selectores."
          : started || busy
            ? progress.filter(Boolean).join(" · ")
            : `${rec.paraQue}. Usa unos ${rec.memoriaGb} GB cuando está cargado. Lo publica ${rec.publicador} (${rec.cuantizacion}); Pilas comprueba su huella y puedes detener la descarga y continuarla después.`}
      </small>
      {rec.descarga?.detalle && !rec.descargado && <small className={state === "error" ? "lm-err" : ""}>{rec.descarga.detalle}</small>}
      {!rec.descargado && (started || busy) && (
        <div className="lm-bar" role="progressbar" aria-label={`Descarga de ${rec.nombre}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
          <i style={{ transform: `translateX(${pct - 100}%)` }} />
        </div>
      )}
    </div>
  );
}

function facts(v: LocalModelView, pubs?: Record<string, LocalPublisher>) {
  const own = ownEngine(v.motor);
  return (
    <>
      {v.imagenes && <Tag small>imágenes</Tag>}
      {v.aceleracion && (
        <Tag small tone="on" title={own ? `La aceleración de ${own}` : "Aceleración que no cambia lo que escribe (medida)"}>
          {v.aceleracion}
        </Tag>
      )}
      {v.adaptador && (
        <Tag small tone="on" title="Adaptador (LoRA) cargado encima del modelo">
          adaptador
        </Tag>
      )}
      {v.publicador && personal(pubs?.[v.publicador])}
    </>
  );
}

/** El grupo «En este equipo» dentro de Equipo › Modelos. */
export function LocalGroup({
  local,
  catalog,
  shown,
  onToggle,
  useText,
}: {
  local: ReturnType<typeof useLocal>;
  catalog: ModelInfo[];
  shown: Set<string>;
  onToggle: (m: ModelInfo) => void;
  useText: (key: string) => { text: string; idle: boolean };
}) {
  const { data, live, poll, reload } = local;
  const [recommended, setRecommended] = useState<string[]>([]);
  useListed(data, catalog);
  useEffect(() => {
    const l = () => void reload();
    enginesListeners.add(l);
    void checkEngines();
    return () => {
      enginesListeners.delete(l);
    };
  }, [reload]);
  if (!data) return null;
  const status = data.overview.status;
  const cur = current(live);
  const { splash, strata } = data.overview;
  const other = splash ? `Splash ${splash} y ` : strata ? `Strata ${strata} y ` : "";
  const waiting = (data.overview.waiting ?? []).map((id) => data.models.find((m) => m.id === id)?.nombre ?? id);
  const ready = status.estado === "listo" || waiting.length > 0;
  const which = waiting.length > 0 ? "Strata" : "el motor";
  const side = status.estado === "listo" ? `${other}llama.cpp ${engineBuild(data.overview.engine) ?? ""} · ${other ? "listos" : "listo"} · uno cargado a la vez` : status.estado === "falta" ? `falta ${which}` : `${which} no coincide con el esperado`;
  return (
    <>
    <div className="team-group">
      <div className="team-ghead">
        <Icon name="chip" />
        <h2 className="team-gtitle">En este equipo</h2>
        <span className="rule" />
        <span className={`team-side${status.estado === "listo" ? "" : " lm-err"}`}>{side}</span>
      </div>
      <div className="surface team-card">
        {ready && <NowStrip live={live} views={data.models} onChanged={() => void poll()} />}
        {ready &&
          (data.overview.nuevos ?? []).map((n) => (
            <EngineUpdateRow key={n.grupo} nuevo={n} puedeVolver={(data.overview.anteriores ?? []).includes(n.grupo)} onDone={reload} />
          ))}
        {ready &&
          (data.overview.anteriores ?? [])
            .filter((g) => !(data.overview.nuevos ?? []).some((n) => n.grupo === g))
            .map((g) => (
              <div key={g} className="lm-engine">
                <Icon name="check" />
                <b>Motor al día</b>
                <span className="lm-acts">
                  <EngineBack grupo={g} said="La versión de antes está otra vez en uso." onDone={reload} />
                </span>
                <small>{g === "splash" ? `Splash ${splash}` : g === "strata" ? `Strata ${strata}` : `llama.cpp ${engineBuild(data.overview.engine) ?? ""}`}. La de antes sigue instalada por si esta te da problemas.</small>
              </div>
            ))}
        {status.estado !== "listo" && <EngineRow overview={data.overview} waiting={waiting} onReady={reload} />}
        <RecommendedRows engineReady={ready} onPaths={setRecommended} />
        {data.models.map((v) => {
          const key = `local/${v.id}`;
          const info = catalog.find((m) => m.provider === "local" && m.id === v.id);
          const on = shown.has(key);
          const loaded = cur?.id === v.id && !cur.loading;
          const use = useText(key);
          const speed = tps(v.medicion?.escribe);
          return (
            <div className={`m-row lm-row${on && !v.problema ? "" : " off"}`} key={v.id}>
              {info && !v.problema ? (
                <button
                  type="button"
                  className="sw"
                  role="switch"
                  aria-checked={on}
                  aria-label={`Mostrar ${v.nombre} en los selectores`}
                  title={on ? "Aparece en los selectores (clic: ocultar)" : "Oculto (clic: mostrar en los selectores)"}
                  onClick={() => onToggle(info)}
                />
              ) : (
                <span />
              )}
              <button type="button" className="lm-open" title="Qué se midió y de dónde vienen sus archivos" onClick={() => navigate({ kind: "team", tab: "models", model: v.id })}>
                <span className="m-name">
                  <b>
                    <span>{v.nombre}</span>
                    {loaded && <span className="live lm-live" title="Cargado ahora" />}
                    {facts(v, data.publishers)}
                  </b>
                  {v.problema ? (
                    <small className="lm-err">{v.problema}</small>
                  ) : (
                    <small>{[v.publicador, v.cuantizacion, v.bytes ? size(v.bytes) : null].filter(Boolean).join(" · ")}</small>
                  )}
                </span>
              </button>
              <span className="m-num ctx">
                {ctxLabel(v.contexto)}
                <small>contexto</small>
              </span>
              <span className="m-num speed">
                {speed ? <b>{speed}</b> : "—"}
                <small>{v.memoriaMb ? `${gb(v.memoriaMb)} de memoria` : "escribe"}</small>
              </span>
              <span className={`m-use${use.idle ? " idle" : ""}`}>{use.text}</span>
              <span className="lm-chev">
                <Icon name="chevr" />
              </span>
            </div>
          );
        })}
        {data.models.length === 0 && <div className="team-note">Todavía no hay modelos dados de alta.</div>}
        <div className="team-note">
          Pilas los arranca cuando una tarea los usa y los saca de la memoria tras 10 min sin uso; si eliges otro, el anterior sale primero. No hace falta LM Studio.
        </div>
      </div>
    </div>
    <FoundGroup engineReady={ready} onEnrolled={reload} hide={recommended} />
    </>
  );
}

const ROLE: Record<string, string> = {
  modelo: "Modelo",
  parte: "Modelo, otra parte",
  imagenes: "Lector de imágenes",
  adaptador: "Adaptador (LoRA)",
  borrador: "Borrador para acelerar",
};
const TEXT: Record<string, string> = {
  referencia: "la referencia",
  sin_comparar: "sin comparar",
  identico: "idéntico",
  empate: "idéntico salvo casi empates",
  cambia: "cambia",
  no_cabe: "no cabe",
  no_hay: "—",
};

/** Página de un modelo dado de alta: Equipo › Modelos › <modelo>. */
export function LocalModelPage({ id }: { id: string }) {
  const local = useLocal();
  const { data, live } = local;
  const [editing, setEditing] = useState(false);
  const v = data?.models.find((m) => m.id === id);
  if (!data)
    return (
      <Empty loading error={local.error} onRetry={() => void local.reload()}>
        Leyendo el modelo…
      </Empty>
    );
  if (!v)
    return (
      <div className="lm-page">
        <Head title="Ese modelo ya no está dado de alta" sub="" />
      </div>
    );
  const cur = current(live);
  const loaded = cur?.id === v.id;
  const me = v.medicion;
  async function remove() {
    try {
      const removed = await localRemove(v!.id);
      await reloadModels(true);
      navigate({ kind: "team", tab: "models" });
      notify(`${v!.nombre} ya no está en Pilas (sus archivos siguen en tu disco)`, {
        undo: () => void localAdd(removed).then(() => reloadModels(true)),
      });
    } catch (e) {
      notify(needsRestart(e) ? "Reinicia Pilas para poder quitar modelos" : errText(e), { tone: "error" });
    }
  }
  async function remeasure() {
    try {
      await localEnroll(null, v!.id);
      navigate({ kind: "team", tab: "models", model: "@alta" });
    } catch (e) {
      notify(needsRestart(e) ? "Reinicia Pilas para poder medir modelos" : errText(e), { tone: "error" });
    }
  }
  async function backToMeasured() {
    try {
      saved(v!.nombre, await localAdjustReset(v!.id));
      await local.reload();
    } catch (e) {
      notify(errText(e), { tone: "error" });
    }
  }
  const ed = v.editor;
  const own = ownEngine(v.motor);
  const sub = (
    <>
      {[v.publicador, v.cuantizacion, size(v.bytes)].filter(Boolean).join(" · ")}
      {v.publicador && personal(data.publishers?.[v.publicador])}
      {v.alta && (
        <>
          <span className="sep">·</span>dado de alta el {fmtDate(v.alta)}
        </>
      )}
      {loaded && <StateBadge tone="run">{cur!.loading ? "cargando" : "cargado"}</StateBadge>}
    </>
  );
  return (
    <div className="lm-page">
      <Head
        title={v.nombre}
        sub={sub}
        acts={
          <>
            {!editing && (
              <Button variant="ghost" onClick={() => setEditing(true)} title="Contexto, aceleración, muestreo y razonamiento, con lo medido al lado de cada opción">
                Ajustar a mano
              </Button>
            )}
            <Button onClick={() => void remeasure()} title={own ? `Vuelve a medir memoria y rapidez con ${own} (uno o dos minutos; mientras, ningún otro modelo local corre)` : "Vuelve a medir contexto y aceleraciones con el motor actual (unos minutos; mientras, ningún otro modelo local corre)"}>
              Medir otra vez
            </Button>
            <MoreMenu below label="Más acciones del modelo" options={[{ key: "quitar", label: "Quitar de Pilas", hint: "sus archivos se quedan; se puede deshacer", onSelect: () => void remove() }]} />
          </>
        }
      />
      <ViewBody>
        {v.problema ? (
          <p className="team-restart">No se puede usar: {v.problema}</p>
        ) : (
          !loaded && live?.models.some((x) => x.id === v.id && x.failed) && <p className="team-restart">No pudo cargar la última vez. Mídelo otra vez o ajústalo a mano.</p>
        )}
        {editing && (
          <AdjustCard
            name={v.nombre}
            id={v.id}
            contexto={v.contexto}
            ed={ed}
            own={own}
            onClose={async (changed) => {
              if (changed) await local.reload();
              setEditing(false);
            }}
          />
        )}
        <div className="team-group">
          <div className="team-ghead">
            <Icon name="data" />
            <h2 className="team-gtitle">Queda así</h2>
            <span className="rule" />
            <span className="team-side">
              {ed.ajustado ? (
                <>
                  ajustado a mano el {fmtDate(ed.ajustado)} <span className="sep">·</span>
                  <button type="button" className="linkbtn" onClick={() => void backToMeasured()} title={ed.medidoCon ? `Lo medido: ${ed.medidoCon}` : undefined}>
                    Volver a lo medido
                  </button>
                </>
              ) : me ? (
                `medido el ${fmtDate(me.fecha)} con ${me.motor.replace(/^llama\.cpp /, "llama.cpp ")}`
              ) : (
                "sin medición"
              )}
            </span>
          </div>
          <div className="surface team-card lm-sum">
            <div className="lm-facts">
              <Fact value={tps(me?.escribe) ?? "—"} label="escribe" />
              <Fact value={tps(me?.lee) ?? "—"} label="lee lo que le mandas" />
              <Fact value={v.memoriaMb ? gb(v.memoriaMb) : "—"} label={live?.totalMb ? `de ${gb(live.totalMb)} de la GPU` : "de memoria de la GPU"} />
              <Fact value={ctxLabel(v.contexto)} label="de contexto" />
            </div>
            {(me?.resumen || v.medido) && (
              <p>
                {v.aceleracion && <b>Aceleración: {v.aceleracion}. </b>}
                {me?.resumen ?? v.medido}
              </p>
            )}
            {ed.ajustado && ed.medidoCon && <p className="lm-hint">Las cifras son de lo medido ({ed.medidoCon}); con el ajuste a mano pueden cambiar.</p>}
            {!v.memoriaMb && <p className="lm-hint">La memoria aparece la primera vez que el modelo se carga.</p>}
          </div>
        </div>

        {me && me.pruebas.length > 0 && (
          <div className="team-group">
            <div className="team-ghead">
              <Icon name="table" />
              <h2 className="team-gtitle">Lo que se midió</h2>
              <span className="rule" />
              <span className="team-side">{own ? `tal como corre en ${own}` : "el texto se compara con el de «sin acelerar»"}</span>
            </div>
            <div className="surface team-card">
              <TrialsTable pruebas={me.pruebas} />
            </div>
          </div>
        )}

        <div className="team-group">
          <div className="team-ghead">
            <Icon name="file" />
            <h2 className="team-gtitle">Archivos y de dónde vienen</h2>
            <span className="rule" />
          </div>
          <div className="surface team-card">
            {v.archivos.map((f) => (
              <div className="lm-file" key={f.ruta}>
                <Icon name={f.rol === "imagenes" ? "eye" : "file"} />
                <b>{ROLE[f.rol] ?? f.rol}</b>
                <button type="button" className="linkbtn" onClick={() => void localReveal(f.ruta).catch((e) => notify(errText(e), { tone: "error" }))}>
                  Abrir carpeta
                </button>
                <small>
                  <span>
                    {f.publicador ? `${f.publicador}${f.repo ? ` / ${f.repo}` : ""}` : "origen sin anotar"} · {size(f.bytes)}
                  </span>
                  <code>{fileName(f.ruta)}</code>
                </small>
              </div>
            ))}
          </div>
        </div>

        <div className="team-group">
          <div className="team-ghead">
            <Icon name="gear" />
            <h2 className="team-gtitle">Cómo lo usa</h2>
            <span className="rule" />
          </div>
          <div className="surface team-card">
            <div className="lm-kv">
              {v.muestreo.map(([k, val]) => (
                <div key={k}>
                  <span>{k}</span>
                  <b>{val}</b>
                </div>
              ))}
              <div>
                <span>Razonamiento</span>
                <b>{v.siempreRazona ? "siempre; la tarea elige cuánto" : v.razona ? "lo pide la tarea" : "no razona aparte"}</b>
              </div>
              <div>
                <span>Imágenes</span>
                <b>{v.imagenes ? "las lee" : "no"}</b>
              </div>
              <div>
                <span>En los selectores</span>
                <b>
                  <code>local/{v.id}</code>
                </b>
              </div>
            </div>
          </div>
        </div>
      </ViewBody>
    </div>
  );
}

function Head({ title, sub, acts }: { title: string; sub: React.ReactNode; acts?: React.ReactNode }) {
  return (
    <div className="ag-head">
      <div className="ag-crumb">
        <button type="button" onClick={() => navigate({ kind: "team", tab: "models" })}>
          Modelos
        </button>
        <Icon name="chevr" small />
      </div>
      <div className="ag-titlerow">
        <h1 className="lm-h1">{title}</h1>
        {acts}
      </div>
      {sub && <div className="ag-sub lm-sub">{sub}</div>}
    </div>
  );
}

function Fact({ value, label }: { value: string; label: string }) {
  return (
    <div className="lm-fact">
      <b>{value}</b>
      <small>{label}</small>
    </div>
  );
}

/** «2026-12-16», sin hora: el mediodía, para que ningún huso lo cambie de día. */
const fmtDate = (d: string) => dayShort(Date.parse(`${d}T12:00`));

function TrialsTable({ pruebas }: { pruebas: LocalTrial[] }) {
  return (
    <table className="lm-table">
      <thead>
        <tr>
          <th>Cómo corre</th>
          <th>Escribe</th>
          <th className="hide-n">Memoria</th>
          <th>Lo que escribe</th>
        </tr>
      </thead>
      <tbody>
        {pruebas.map((p) => (
          <tr key={p.nombre} className={p.elegida ? "lm-pick" : p.texto === "cambia" || p.texto === "no_cabe" || p.texto === "no_hay" ? "lm-no" : ""}>
            <td>
              {p.nombre}
              {p.elegida && <small>elegida</small>}
              {p.nota && <small>{p.nota}</small>}
            </td>
            <td>{tps(p.escribe) ?? "—"}</td>
            <td className="hide-n">{p.memoriaMb ? gb(p.memoriaMb) : "—"}</td>
            <td>
              {p.texto === "identico" || p.texto === "empate" ? (
                <span className="same">
                  <Icon name="check" small />
                  {TEXT[p.texto]}
                </span>
              ) : (
                <span className={p.texto === "cambia" ? "diff" : ""}>{TEXT[p.texto] ?? p.texto}</span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** «En tu disco, sin dar de alta». */
export function FoundGroup({ engineReady, onEnrolled, hide }: { engineReady: boolean; onEnrolled?: () => void; /** Los recomendados: ya tienen su lugar arriba. */ hide?: string[] }) {
  const [list, setList] = useState<LocalFoundList | null>(null);
  const [job, setJob] = useState<EnrollJob | null>(null);
  const [scanning, setScanning] = useState(false);
  const scan = useCallback(async () => {
    setScanning(true);
    try {
      setList(await localFound());
    } catch {
      /* Rust de antes */
    } finally {
      setScanning(false);
    }
  }, []);
  useEffect(() => {
    void scan();
    const poll = () => void localEnrollStatus().then(setJob, () => undefined);
    poll();
    const t = window.setInterval(poll, 1500);
    return () => window.clearInterval(t);
  }, [scan]);
  const prevState = job?.estado;
  useEffect(() => {
    if (prevState === "listo") onEnrolled?.();
  }, [prevState, onEnrolled]);
  if (!list) return null;
  const models = list.models.filter((f) => !hide?.includes(f.ruta));
  async function enroll(ruta: string) {
    try {
      await localEnroll(ruta);
      navigate({ kind: "team", tab: "models", model: "@alta" });
    } catch (e) {
      notify(needsRestart(e) ? "Reinicia Pilas para poder dar de alta modelos" : errText(e), { tone: "error" });
    }
  }
  const where = list.folders.filter((f) => f.existe).map((f) => f.ruta.replace(/^C:\\Users\\[^\\]+/i, "~").replace(/\\/g, "/"));
  return (
    <div className="team-group">
      <div className="team-ghead">
        <Icon name="search" />
        <h2 className="team-gtitle">En tu disco, sin dar de alta</h2>
        {models.length > 0 && <Tag small>{models.length}</Tag>}
        <span className="rule" />
        <span className="team-side">
          <button type="button" className="linkbtn" disabled={scanning} onClick={() => void scan()}>
            {scanning ? "Buscando…" : "Buscar otra vez"}
          </button>
        </span>
      </div>
      <div className="surface team-card">
        {models.map((f) => {
          const mine = job && job.ruta.replace(/\//g, "\\").toLowerCase() === f.ruta.replace(/\//g, "\\").toLowerCase() && !job.remide ? job : null;
          const pub = f.publicador ? list.publishers[f.publicador] : undefined;
          return (
            <div className="m-row lm-row found" key={f.ruta}>
              <span />
              <span className="m-name">
                <b>
                  <span>{f.nombre}</span>
                  {f.proyector && <Tag small>imágenes</Tag>}
                  {f.mtp && (
                    <Tag small title="Trae capas MTP: se puede acelerar sin borrador">
                      MTP
                    </Tag>
                  )}
                  {personal(pub)}
                </b>
                <small className={f.problema ? "lm-err" : ""}>{f.problema ?? [f.publicador, f.cuantizacion, size(f.bytes), f.contexto ? `aprendió con ${ctxLabel(f.contexto)}` : null].filter(Boolean).join(" · ")}</small>
              </span>
              <span className="m-act">
                {mine ? (
                  <>
                    {(mine.estado === "corriendo" || mine.estado === "pregunta") && <span className="spin" aria-hidden="true" />}
                    <span className={mine.estado === "error" ? "lm-err" : ""}>
                      {mine.estado === "corriendo"
                        ? `midiendo · paso ${mine.pasos.findIndex((p) => p.estado === "corriendo") + 1} de ${mine.pasos.length}`
                        : mine.estado === "pregunta"
                          ? "espera tu respuesta"
                          : mine.estado === "listo"
                            ? "medido"
                            : mine.estado === "error"
                              ? "no se pudo"
                              : "detenido"}
                    </span>
                    <Button size="sm" variant={mine.estado === "listo" ? "primary" : "secondary"} onClick={() => navigate({ kind: "team", tab: "models", model: "@alta" })}>
                      {mine.estado === "listo" ? "Ver cómo queda" : "Ver"}
                    </Button>
                  </>
                ) : (
                  <Button size="sm" disabled={!engineReady || !!f.problema || job?.estado === "corriendo" || job?.estado === "pregunta"} title={!engineReady ? "Primero el motor" : job?.estado === "corriendo" ? "Se está midiendo otro modelo" : undefined} onClick={() => void enroll(f.ruta)}>
                    Dar de alta
                  </Button>
                )}
              </span>
            </div>
          );
        })}
        {models.length === 0 && <div className="team-note">No hay otros modelos en tus carpetas: todo lo que encontré ya está dado de alta.</div>}
        <div className="team-note">
          Al darlo de alta Pilas revisa quién lo publicó y su huella, lee el archivo y mide en tu equipo cuánto contexto cabe y qué aceleración rinde <b>sin cambiar ni una palabra</b> de lo que escribe. Unos minutos; mientras, ningún otro modelo local corre. Busca en{" "}
          {where.map((w, i) => (
            <span key={w}>
              {i > 0 && " · "}
              <code>{w}</code>
            </span>
          ))}
          .
        </div>
      </div>
    </div>
  );
}

/** Dar de alta (o medir otra vez): los cinco pasos y «Queda así». Equipo › Modelos › @alta. */
export function EnrollPage() {
  const [job, setJob] = useState<EnrollJob | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    const poll = () => void localEnrollStatus().then((j) => alive && (setJob(j), setError(null)), (e) => alive && setError(cantRead("la medición", e)));
    poll();
    const t = window.setInterval(poll, 700);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, []);
  if (job === undefined) return <Empty loading error={error} />;
  if (!job)
    return (
      <div className="lm-page">
        <Head title="No hay nada midiéndose" sub="Elige un modelo en «En tu disco» y presiona «Dar de alta»." />
      </div>
    );
  const running = job.estado === "corriendo" || job.estado === "pregunta";
  const re = !!job.remide;
  async function accept() {
    setSaving(true);
    try {
      const id = await localEnrollAccept();
      await reloadModels(true);
      navigate({ kind: "team", tab: "models", model: id });
      notify(re ? `Medición guardada: ${job!.nombre}` : `${job!.nombre} dado de alta: ya aparece en los selectores como local/${id}`);
    } catch (e) {
      notify(errText(e), { tone: "error" });
    } finally {
      setSaving(false);
    }
  }
  async function stop() {
    await localEnrollStop().catch(() => undefined);
    if (!running) navigate({ kind: "team", tab: "models" });
  }
  const p = job.propuesta;
  const me = p?.medicion ?? null;
  const sub = (
    <>
      {fileName(job.ruta)}
      <span className="sep">·</span>
      {job.estado === "listo" ? (re ? "medido de nuevo" : "listo para dar de alta") : job.estado === "error" ? "no se pudo" : job.estado === "pregunta" ? "espera tu respuesta" : job.estado === "detenido" ? "detenido" : re ? "midiendo otra vez" : "dándolo de alta"}
    </>
  );
  return (
    <div className="lm-page">
      <Head
        title={job.nombre}
        sub={sub}
        acts={
          running ? (
            <Button variant="ghost" onClick={() => void stop()}>
              Detener
            </Button>
          ) : job.estado !== "listo" ? (
            <Button variant="ghost" onClick={() => void stop()}>
              Cerrar
            </Button>
          ) : null
        }
      />
      <ViewBody>
        <div className="team-group">
          <div className="team-ghead">
            <Icon name="list" />
            <h2 className="team-gtitle">{re ? "Medirlo otra vez" : "Darlo de alta"}</h2>
            <span className="rule" />
            <span className="team-side">{running ? "puedes salir de aquí: sigue solo" : ""}</span>
          </div>
          <div className="surface team-card">
            {job.pasos.map((s, i) => (
              <div className={`lm-step ${s.estado}`} key={s.titulo}>
                <span className="st">
                  {s.estado === "corriendo" ? (
                    <span className="spin" aria-hidden="true" />
                  ) : s.estado === "ok" ? (
                    <Icon name="check" />
                  ) : s.estado === "error" ? (
                    <Icon name="fail" />
                  ) : s.estado === "aviso" || s.estado === "pregunta" ? (
                    <Icon name="alert" />
                  ) : (
                    <Icon name="circle" small />
                  )}
                </span>
                <b>{s.titulo}</b>
                {(s.detalle || (i === 3 && job.pruebas.length > 0)) && (
                  <div className="d">
                    {s.estado === "pregunta" ? (
                      <div className="lm-ask">
                        <span>{s.detalle}</span>
                        <div className="acts">
                          <Button size="sm" onClick={() => void localEnrollAnswer(true)}>
                            Seguir de todos modos
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => void localEnrollAnswer(false)}>
                            Mejor no
                          </Button>
                        </div>
                      </div>
                    ) : (
                      s.detalle
                    )}
                    {i === 3 && job.pruebas.length > 0 && <TrialsTable pruebas={job.pruebas} />}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
        {job.estado === "listo" && p && (
          <div className="team-group">
            <div className="team-ghead">
              <Icon name="data" />
              <h2 className="team-gtitle">Queda así</h2>
              <span className="rule" />
            </div>
            <div className="surface team-card lm-sum">
              <div className="lm-facts">
                <Fact value={tps(me?.escribe) ?? "—"} label="escribe" />
                <Fact value={tps(me?.lee) ?? "—"} label="lee lo que le mandas" />
                <Fact value={me?.memoriaMb ? gb(me.memoriaMb) : "—"} label="de memoria de la GPU" />
                <Fact value={ctxLabel(p.contexto)} label="de contexto" />
              </div>
              {me?.resumen && <p>{me.resumen}</p>}
              <div className="acts">
                <Button variant="ghost" onClick={() => void stop()}>
                  Descartar
                </Button>
                <Button variant="primary" sending={saving} onClick={() => void accept()}>
                  {re ? "Guardar la medición" : "Dar de alta"}
                </Button>
              </div>
            </div>
          </div>
        )}
      </ViewBody>
    </div>
  );
}
