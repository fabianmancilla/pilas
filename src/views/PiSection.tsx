/**
 * Ajustes › Pi: la versión de Pi con la que trabajan las tareas. Una nueva se prueba aparte antes de
 * usarla (instalar en otra carpeta, arrancar, conversación con las extensiones de Pilas, editar un
 * archivo con permiso) y se puede volver a la anterior en un clic. Ver src-tauri/src/pi_update.rs.
 */
import { useCallback, useEffect, useState } from "react";
import { Markdown } from "../components/Markdown";
import { Section, toast, toastError } from "../components/ui";
import { Button } from "../ui";
import { piCheck, piNewer, piStatus, piTry, piUse, type PiCheck, type PiStatus, type PiTest } from "../work/api";

const STEPS: [string, string][] = [
  ["install", "Instalar aparte"],
  ["start", "Arranca"],
  ["chat", "Conversación y extensiones"],
  ["tools", "Herramientas y permisos"],
];

const fmtDate = (d: string | null | undefined) => (d ? new Date(d).toLocaleDateString("es-MX", { day: "numeric", month: "short" }) : "");
function ago(ms: number) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 2) return "hace un momento";
  if (m < 60) return `hace ${m} min`;
  const h = Math.round(m / 60);
  return h < 24 ? `hace ${h} h` : `hace ${Math.round(h / 24)} d`;
}

function Checks({ checks, running }: { checks: PiCheck[]; running?: { step: string; detail: string } | null }) {
  const byKey = new Map(checks.map((c) => [c.key, c]));
  const extra = checks.filter((c) => !STEPS.some(([k]) => k === c.key));
  const rows = [...STEPS.map(([key, name]) => byKey.get(key) ?? { key, name, ok: false, detail: "" }), ...extra];
  return (
    <ul className="pi-checks">
      {rows.map((c) => {
        const run = running?.step === c.key;
        const done = byKey.has(c.key);
        const state = run ? "run" : !done ? "wait" : c.ok ? "ok" : "fail";
        return (
          <li key={c.key} className={`pi-check ${state}`}>
            <span className="mark" aria-hidden>
              {state === "ok" ? "✓" : state === "fail" ? "✗" : state === "run" ? "" : "·"}
            </span>
            <span className="name">{c.name}</span>
            <span className="detail" title={run ? running!.detail : c.detail}>
              {run ? running!.detail : c.detail}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function promptLine(t: PiTest) {
  const p = t.prompt;
  if (!p?.before || !p?.after) return null;
  const d = p.after - p.before;
  return `Prompt: ${p.before.toLocaleString("es-MX")} → ${p.after.toLocaleString("es-MX")} tokens (${d === 0 ? "igual" : `${d > 0 ? "+" : "−"}${Math.abs(d)}`})`;
}

export function PiSection() {
  const [s, setS] = useState<PiStatus | null>(null);
  const [missing, setMissing] = useState(false);
  const [checking, setChecking] = useState(false);
  const reload = useCallback(
    () =>
      piStatus()
        .then(setS)
        .catch(() => setMissing(true)), // ventana nueva con el backend de antes
    [],
  );
  useEffect(() => {
    void reload();
  }, [reload]);
  // Mientras prueba, seguir los pasos.
  useEffect(() => {
    if (!s?.busy) return;
    const t = setInterval(() => void reload(), 800);
    return () => clearInterval(t);
  }, [s?.busy, reload]);

  if (missing)
    return (
      <Section title="Pi">
        <p className="muted small">Disponible al reiniciar Pilas (bandeja › Salir y ábrela otra vez).</p>
      </Section>
    );
  if (!s) return null;

  const check = () => {
    setChecking(true);
    void piCheck()
      .then((r) => {
        setS(r);
        if (!r.latest || !r.current || !piNewer(r.latest.latest, r.current)) toast(`Pi ${r.current} es la última versión`);
      })
      .catch(toastError)
      .finally(() => setChecking(false));
  };
  const use = (v: string, note: string) =>
    void piUse(v)
      .then((r) => {
        setS(r);
        toast(note);
      })
      .catch(toastError);
  const tryIt = (v: string) => void piTry(v).then(setS).catch(toastError);

  const current = s.current ?? "?";
  const latest = s.latest?.latest;
  const installedTest = (v: string) => s.installed.find((i) => i.version === v)?.test ?? null;
  // La versión candidata: la última de npm si es más nueva, o una instalada y probada más nueva.
  const candidate =
    s.busy ??
    (latest && piNewer(latest, current) ? latest : null) ??
    s.installed.map((i) => i.version).find((v) => piNewer(v, current)) ??
    null;
  const doneLine = s.progress.find((p) => "done" in p) as (PiTest & { done: true }) | undefined;
  const test: PiTest | null = candidate ? (s.busy === candidate ? null : (doneLine?.version === candidate ? doneLine : null) ?? installedTest(candidate)) : null;
  const liveChecks = s.progress.filter((p): p is { step: string; state: "run" | "ok" | "fail"; detail: string } => "step" in p && p.state !== "run");
  const running = s.busy ? ((s.progress.filter((p) => "step" in p && p.state === "run").pop() as { step: string; detail: string } | undefined) ?? null) : null;
  const notes = candidate ? (s.latest?.notes ?? []).filter((n) => !piNewer(n.version, candidate)) : [];

  return (
    <Section
      title="Pi"
      extra={
        <span className="muted small">
          {s.checkedAt ? `revisado ${ago(s.checkedAt)} · ` : ""}
          <button type="button" className="linkbtn" disabled={checking || !!s.busy} onClick={check}>
            {checking ? "buscando…" : "buscar versión nueva"}
          </button>
        </span>
      }
    >
      <div id="ajustes-pi" className="setting-row">
        <span>Versión en uso</span>
        <span>
          <b>{current}</b>
          {s.current === s.bundled ? <span className="muted"> (la que trae Pilas)</span> : null}
          {s.previous && s.previous !== s.current && s.previous !== candidate && !s.busy && (
            <>
              {" · "}
              <button type="button" className="linkbtn" onClick={() => use(s.previous!, `Las tareas nuevas usan Pi ${s.previous}`)} title="Las tareas que están trabajando terminan con la de ahora">
                volver a {s.previous}
              </button>
            </>
          )}
        </span>
      </div>

      {candidate ? (
        <div className={`pi-new ${test ? (test.ok ? "passed" : "failed") : ""}`}>
          <div className="pi-new-head">
            <b>Pi {candidate}</b>
            {latest === candidate && s.latest?.date && <span className="muted small">{fmtDate(s.latest.date)}</span>}
            <div className="spacer" />
            {s.busy ? (
              <span className="muted small">Probando…</span>
            ) : test?.ok ? (
              <Button size="sm" variant="primary" onClick={() => use(candidate, `Las tareas nuevas usan Pi ${candidate}; las que trabajan terminan con la ${current}`)}>
                Usar {candidate}
              </Button>
            ) : (
              <Button size="sm" variant={test ? "secondary" : "primary"} onClick={() => tryIt(candidate)}>
                {test ? "Probar otra vez" : `Probar ${candidate}`}
              </Button>
            )}
          </div>
          {s.busy || test ? (
            <>
              <Checks checks={s.busy ? liveChecks.map((p) => ({ key: p.step, name: STEPS.find(([k]) => k === p.step)?.[1] ?? p.step, ok: p.state === "ok", detail: p.detail })) : test!.checks} running={running} />
              {test && (
                <p className="muted small">
                  {test.ok
                    ? `Pasó todo con ${test.model}. Las tareas que estén trabajando terminan con la ${current}; puedes volver a ella cuando quieras.`
                    : `No pasó: sigue la ${current}. Puedes probar otra vez (a veces es el modelo) o esperar la siguiente versión.`}
                  {promptLine(test) && <> {promptLine(test)}.</>}
                </p>
              )}
            </>
          ) : (
            <p className="muted small">
              La instala aparte (~150 MB) sin tocar la {current} y la prueba: que arranque, una conversación corta con las extensiones de Pilas y editar un archivo
              con permiso, con el modelo barato. Si pasa, decides si la usas.
            </p>
          )}
          {notes.length > 0 && (
            <details className="pi-notes">
              <summary>Qué cambia (notas de Pi, en inglés)</summary>
              <div className="pi-notes-body">
                {notes.map((n) => (
                  <div key={n.version}>
                    <h4>
                      {n.version} <span className="muted small">{n.date ?? ""}</span>
                    </h4>
                    <Markdown text={n.text} />
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      ) : (
        <p className="muted small">
          Es la última. Pilas revisa una vez al día y avisa en Inicio cuando sale una nueva; la pruebas aquí antes de usarla.
        </p>
      )}
    </Section>
  );
}
