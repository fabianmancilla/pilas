/**
 * Primera vez (docs/PLAN-MACOS.md C1; boceto elegido: «una sola pantalla»): con qué va a trabajar Pilas.
 * Lo que ya está en esta computadora (Claude Code, Codex y modelos locales) se busca solo al abrir, sin
 * gastar nada; las suscripciones y las llaves se conectan en su misma fila (components/ProviderConnect.tsx,
 * lo mismo que Equipo). Se abre sola al arrancar sin ningún modelo de Pi (work/onboarding.ts) y desde el
 * aviso de Inicio. Por qué Claude Code solo no basta: work/onboarding.ts.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { filterModels } from "../pi/bridge";
import { Button, Icon, notify, Select, StateBadge, Tag } from "../ui";
import { BrandMark, BrandWord } from "../ui/Brand";
import { ProviderRow, useProviderConnect } from "../components/ProviderConnect";
import {
  claudeStatus,
  codexStatus,
  localFound,
  localModels,
  setDefaultModel,
  type ClaudeStatus,
  type CodexStatus,
  type LocalModels,
} from "../work/api";
import { reloadModels, useModels } from "../work/catalog";
import { isConnected, onboardingGroups, providerName } from "../work/providers";
import { claudeRow, cliNote, codexRow, dismissOnboarding, footState, hasPiModel, localRow, type FoundRow } from "../work/onboarding";
import { CLI_PROVIDERS, modelName } from "../work/workers";
import { navigate } from "../nav";
import { openUrl } from "@tauri-apps/plugin-opener";
import { errText } from "./localFormat";
import "./Team.css";
import "./Welcome.css";

const key = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;

/** Lo que va a la derecha de una fila de «Ya lo tienes…». */
function FoundAction({ row }: { row: FoundRow }) {
  switch (row.state) {
    case "checking":
      return <span className="spin" aria-label="Buscando" />;
    case "ready":
      return (
        <StateBadge tone="ok" icon="check">
          Listo
        </StateBadge>
      );
    case "login":
      return (
        <StateBadge tone="need" icon="alert">
          Falta iniciar sesión
        </StateBadge>
      );
    case "installed":
      return <Tag>Instalado</Tag>;
    case "unavailable":
      return <Tag>No disponible aquí</Tag>;
    case "missing":
      return row.link ? (
        <Button size="sm" onClick={() => void openUrl(row.link!.url)}>
          {row.link.label}
        </Button>
      ) : null;
    case "engine":
      return (
        <Button size="sm" onClick={() => navigate({ kind: "team", tab: "models" })}>
          Bajar el motor
        </Button>
      );
    case "enroll":
      return (
        <Button size="sm" onClick={() => navigate({ kind: "team", tab: "models", model: "@alta" })}>
          Dar de alta
        </Button>
      );
    default:
      return null;
  }
}

export function WelcomeView() {
  const c = useModels();
  const pc = useProviderConnect();
  // `undefined`: buscando; `null`: no se pudo preguntar.
  const [claude, setClaude] = useState<ClaudeStatus | null | undefined>(undefined);
  const [codex, setCodex] = useState<CodexStatus | null | undefined>(undefined);
  const [local, setLocal] = useState<{ data: LocalModels | null; found: number } | null>(null);
  const [showMore, setShowMore] = useState(false);

  // Solo pregunta si están instalados y con sesión: nunca les manda un mensaje (gastaría tu suscripción).
  const scan = useCallback(() => {
    setClaude(undefined);
    setCodex(undefined);
    void claudeStatus().then(setClaude, () => setClaude(null));
    void codexStatus().then(setCodex, () => setCodex(null));
    void Promise.all([localModels().catch(() => null), localFound().then((f) => f.models.length, () => 0)]).then(([data, found]) => setLocal({ data, found }));
    // Un CLI recién instalado entra al catálogo (y a «Quién lo hace») al volver a leerlo.
    void reloadModels();
  }, []);
  useEffect(scan, [scan]);

  const rows = useMemo(() => {
    const l = local ? localRow(local.data, local.found) : null;
    return [claudeRow(claude), codexRow(codex), ...(l ? [l] : [])];
  }, [claude, codex, local]);
  const scanning = claude === undefined || codex === undefined || local === null;
  const groups = useMemo(() => onboardingGroups(), []);
  const connected = useMemo(() => new Set((c?.models ?? []).map((m) => m.provider)), [c]);
  const foot = footState(c, rows);
  const note = cliNote(rows, !!c && hasPiModel(c));

  // El predeterminado es de Pi (como en Equipo): solo modelos, no los CLIs.
  const shown = useMemo(() => new Set((c ? filterModels(c.models, c.enabledPatterns) : []).map(key)), [c]);
  const options = (c?.models ?? []).filter((m) => !CLI_PROVIDERS.includes(m.provider) && (shown.has(key(m)) || key(m) === c?.defaultModel));
  async function pickDefault(v: string) {
    try {
      await setDefaultModel(v);
      await reloadModels();
      notify(`Tareas nuevas: ${v}`);
    } catch (e) {
      notify(errText(e), { tone: "error" });
    }
  }
  function later() {
    dismissOnboarding();
    navigate({ kind: "home" });
  }
  const more = groups.more.filter((x) => showMore || pc.joining === x.id || pc.signing?.id === x.id);

  return (
    <div className="view welcome">
      <section className="panel welcome-panel" aria-labelledby="welcome-title">
        <div className="scroll welcome-scroll">
          <div className="welcome-inner">
            <div className="welcome-top">
              <span className="welcome-brand">
                <BrandMark size={28} />
                <BrandWord />
              </span>
              <Button variant="ghost" size="sm" onClick={later}>
                Ahora no
              </Button>
            </div>
            <div className="welcome-head">
              <h1 id="welcome-title">Conecta con qué va a trabajar Pilas</h1>
              <p className="welcome-lead">
                Pilas hace tareas por ti con modelos de IA: le pides algo en un proyecto y lo hace en tu computadora, preguntándote antes de lo delicado. Conecta al menos uno
                para empezar; todo se puede cambiar después en <b>Equipo</b>.
              </p>
            </div>

            <div className="team-group">
              <div className="team-ghead">
                <Icon name="monitor" />
                <h2 className="team-gtitle">Ya lo tienes en esta computadora</h2>
                <span className="rule" />
                {scanning ? (
                  <span className="team-side welcome-scan">
                    <span className="spin" aria-hidden="true" />
                    buscando…
                  </span>
                ) : (
                  <button type="button" className="linkbtn welcome-rescan" onClick={scan}>
                    Buscar otra vez
                  </button>
                )}
              </div>
              <div className="surface team-card">
                {rows.map((r) => (
                  <div key={r.id}>
                    <div className="prov-row">
                      <span>
                        <b>{r.name}</b>
                        <small>{r.sub}</small>
                        {r.hint && <small className="welcome-hint">{r.hint}</small>}
                      </span>
                      <FoundAction row={r} />
                    </div>
                  </div>
                ))}
                {note && <div className="team-note welcome-need">{note}</div>}
              </div>
            </div>

            <div className="team-group">
              <div className="team-ghead">
                <Icon name="cloud" />
                <h2 className="team-gtitle">¿Pagas alguna suscripción?</h2>
                <span className="rule" />
              </div>
              <div className="surface team-card">
                {groups.subs.map((x) => (
                  <ProviderRow key={x.id} x={x} pc={pc} connected={isConnected(x.id, connected)} />
                ))}
                <div>
                  <div className="prov-row">
                    <span>
                      <b>Claude Pro o Max</b>
                      <small>Va por Claude Code (arriba): Pilas no inicia sesión de Claude por su cuenta.</small>
                    </span>
                    <Tag>usa Claude Code</Tag>
                  </div>
                </div>
              </div>
            </div>

            <div className="team-group">
              <div className="team-ghead">
                <Icon name="lock" />
                <h2 className="team-gtitle">¿O tienes una llave de API?</h2>
                <span className="rule" />
              </div>
              <div className="surface team-card">
                {groups.keys.map((x) => (
                  <ProviderRow key={x.id} x={x} pc={pc} connected={isConnected(x.id, connected)} />
                ))}
                {more.map((x) => (
                  <ProviderRow key={x.id} x={x} pc={pc} connected={isConnected(x.id, connected)} />
                ))}
                <div className="welcome-more">
                  <button type="button" className="linkbtn" aria-expanded={showMore} onClick={() => setShowMore((v) => !v)}>
                    {showMore ? "Ver menos" : `Ver los otros ${groups.more.length}`}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="welcome-foot">
          <span className="welcome-count" role="status">
            {foot.text}
          </span>
          {foot.canStart && c && (
            <label className="welcome-default">
              Predeterminado
              <Select
                variant="button"
                className="team-model"
                ariaLabel="Modelo predeterminado"
                value={c.defaultModel ?? ""}
                onChange={(v) => void pickDefault(v)}
                options={[
                  ...(!options.some((m) => key(m) === c.defaultModel) ? [{ value: c.defaultModel ?? "", label: c.defaultModel ? modelName(c.defaultModel) : "Elige un modelo" }] : []),
                  ...options.map((m) => ({ value: key(m), label: modelName(m.id), group: providerName(m.provider) })),
                ]}
              />
            </label>
          )}
          <Button variant="primary" disabled={!foot.canStart} onClick={() => navigate({ kind: "home" })}>
            Empezar a usar Pilas
          </Button>
        </div>
      </section>
    </div>
  );
}
