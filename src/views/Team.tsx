/**
 * Equipo (docs/UX-EQUIPO.md, maqueta `pilas-diseno\Equipo v1.html`): quién hace el trabajo.
 * Pestaña Modelos: cuáles aparecen en los selectores (`enabledModels`), el predeterminado y el barato,
 * cuánto se usó cada uno y «Conectar» otros proveedores. Pestaña Agentes: views/TeamAgents.tsx.
 */
import { Fragment, useEffect, useMemo, useState } from "react";
import { filterModels } from "../pi/bridge";
import { Button, cantRead, Empty, Icon, notify, type IconName, Select, ViewPanel, ViewTabs } from "../ui";
import { ProviderRow, useProviderConnect } from "../components/ProviderConnect";
import {
  CHEAP_MODEL_KEY,
  claudeModelsRefresh,
  getSetting,
  modelsUsage,
  needsRestart,
  providerForget,
  providersSignedIn,
  providersWithKey,
  setDefaultModel,
  setEnabledModels,
  setModelThinking,
  setSetting,
  type ModelInfo,
  type ModelUsage,
} from "../work/api";
import { navigate } from "../nav";
import { reloadModels, useModels, useModelsError } from "../work/catalog";
import { thinkingLabel } from "../work/models";
import { claudeModelName, CLI_PROVIDERS } from "../work/workers";
import { runClaudeUpdate, useClaudeUpdate } from "../work/claude-update";
import { claudeUpdateNotice } from "../work/claude-update-text";
import { CONNECTABLE as MORE, HIGHSPEED, isConnected } from "../work/providers";
import { AgentsTab } from "./TeamAgents";
import { ctxLabel, EnrollPage, LocalGroup, LocalModelPage, useLocal } from "./TeamLocal";
import "./Team.css";
import "./TeamAgents.css";

const DAY = 86_400_000;

/** Cómo se llama cada proveedor y qué ícono lleva su grupo. */
const PROVIDERS: Record<string, { title: string; icon: IconName; note?: string }> = {
  zai: { title: "z.ai · Coding Plan", icon: "cloud", note: HIGHSPEED },
  "zai-coding-cn": { title: "z.ai · Coding Plan (China)", icon: "cloud" },
  "openai-codex": { title: "ChatGPT · Codex · tu plan", icon: "cloud" },
  "github-copilot": { title: "GitHub Copilot", icon: "cloud" },
  "kimi-coding": { title: "Kimi Code", icon: "cloud" },
  "claude-code": {
    title: "Claude Code · tu suscripción",
    icon: "cloud",
    note: "Elegido como quien hace una tarea, la hace entera el CLI oficial de Claude Code: sus herramientas, tus permisos de Pilas y sus cambios en Resultados. Usa la memoria y los skills de Pilas.",
  },
  "codex-cli": {
    title: "Codex · tu cuenta de ChatGPT",
    icon: "cloud",
    note: "Elegido como quien hace una tarea, la hace entera el CLI oficial de Codex con tus permisos de Pilas y, además, su sandbox: solo escribe dentro de la carpeta del proyecto y sin internet (en «auto» con internet); en «solo mirar» no escribe nada. No usa la memoria ni los skills de Pilas. Inicia sesión una vez con `codex login` en una terminal.",
  },
  lmstudio: { title: "LM Studio", icon: "chip", note: "Solo funcionan con LM Studio abierto." },
  ollama: { title: "Ollama", icon: "chip" },
};
const key = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
/** Como se lee: «Opus 5.6» en Claude Code; en los demás, su id. */
const nameOf = (m: { provider: string; id: string }) => (m.provider === "claude-code" ? claudeModelName(m.id) : m.id);
const errText = (e: unknown) => String(e).replace(/^Error: /, "");

export function TeamView({ tab = "agents", agent, model }: { tab?: "agents" | "models"; agent?: string; model?: string }) {
  const tabs: [typeof tab, string][] = [
    ["agents", "Agentes"],
    ["models", "Modelos"],
  ];
  // Con un agente o un modelo abierto, su encabezado (con «Agentes ›» o «Modelos ›») ocupa este lugar.
  const inner = (tab === "agents" && agent) || (tab === "models" && model);
  return (
    <ViewPanel
      id="team"
      title={inner ? undefined : "Equipo"}
      sub="Quién hace el trabajo: los agentes que el modelo principal puede llamar y los modelos que usan tus tareas."
      tabs={inner ? undefined : <ViewTabs label="Secciones de Equipo" tabs={tabs.map(([key, label]) => ({ key, label }))} value={tab} onPick={(k) => navigate({ kind: "team", tab: k })} />}
    >
      {tab === "agents" ? <AgentsTab open={agent} /> : model === "@alta" ? <EnrollPage /> : model ? <LocalModelPage id={model} /> : <ModelsTab />}
    </ViewPanel>
  );
}

function ModelsTab() {
  const c = useModels();
  const failed = useModelsError();
  const [cheap, setCheap] = useState("");
  const [usage, setUsage] = useState<ModelUsage[] | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  // Lo que apagaste o encendiste aquí se queda en su lugar hasta salir de la vista (nada brinca).
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [withKey, setWithKey] = useState<Set<string>>(new Set());
  // «Conectar» (components/ProviderConnect.tsx) y con qué cuenta quedó cada uno.
  const pc = useProviderConnect();
  const [signed, setSigned] = useState<Map<string, string | null>>(new Map());
  const [forgetting, setForgetting] = useState<string | null>(null);
  const [old, setOld] = useState(false);
  const local = useLocal();

  useEffect(() => {
    void providersWithKey().then((l) => setWithKey(new Set(l))).catch(() => undefined);
    void providersSignedIn()
      .then((l) => setSigned(new Map(l.map((x) => [x.provider, x.account]))))
      .catch(() => undefined);
  }, [c]);
  // Los de Claude, de hace menos de 10 minutos; si llegó uno nuevo, la lista se repinta sola.
  useEffect(() => void claudeModelsRefresh().catch(() => undefined), []);
  useEffect(() => {
    void getSetting(CHEAP_MODEL_KEY).then((v) => setCheap(v ?? "")).catch(() => undefined);
    void modelsUsage(Date.now() - 30 * DAY)
      .then(setUsage)
      .catch((e) => {
        if (needsRestart(e)) setOld(true);
        setUsage([]);
      });
  }, []);

  const shown = useMemo(() => new Set((c ? filterModels(c.models, c.enabledPatterns) : []).map(key)), [c]);
  const groups = useMemo(() => {
    const g = new Map<string, ModelInfo[]>();
    for (const m of c?.models ?? []) g.set(m.provider, [...(g.get(m.provider) ?? []), m]);
    // El del modelo predeterminado primero, luego Claude Code, los de la nube y al final los locales.
    const mine = c?.defaultModel?.split("/")[0];
    const rank = (p: string) => (p === mine ? 0 : p === "claude-code" || p === "codex-cli" ? 0.5 : PROVIDERS[p]?.icon === "chip" ? 2 : 1);
    return [...g.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]));
  }, [c]);
  // Los locales de Pilas van en su propio grupo («En este equipo»), entre la nube y LM Studio/Ollama.
  const localOwn = !!local.data;
  const isChip = (p: string) => PROVIDERS[p]?.icon === "chip";
  const tasksOf = useMemo(() => {
    const map = new Map<string, number>();
    for (const u of usage ?? []) {
      const k = u.model || c?.defaultModel || "";
      map.set(k, (map.get(k) ?? 0) + u.tasks);
    }
    return map;
  }, [usage, c?.defaultModel]);

  if (!c)
    return (
      <Empty loading error={failed && cantRead("los modelos", failed)} onRetry={() => void reloadModels()}>
        Leyendo los modelos…
      </Empty>
    );
  // Sin ajuste, el barato es el predeterminado (titles.rs › cheap_model).
  const cheapModel = cheap || c.defaultModel || "";
  const hiddenCount = c.models.filter((m) => !shown.has(key(m))).length;
  const connected = new Set(c.models.map((m) => m.provider));

  async function toggle(m: ModelInfo) {
    const k = key(m);
    const on = !shown.has(k);
    if (!on && (k === c!.defaultModel || k === cheapModel)) {
      notify(`${m.id} es el modelo ${k === c!.defaultModel ? "para tareas nuevas" : "barato"}: elige otro arriba antes de ocultarlo.`);
      return;
    }
    const next = c!.models.map(key).filter((x) => (x === k ? on : shown.has(x)));
    try {
      await setEnabledModels(next);
      setTouched((t) => new Set(t).add(k));
      await reloadModels();
      notify(on ? `${nameOf(m)} vuelve a los selectores` : `${nameOf(m)} ya no aparece en los selectores (ni para los subagentes)`, {
        undo: () => void setEnabledModels([...shown]).then(() => reloadModels()),
      });
    } catch (e) {
      notify(needsRestart(e) ? "Reinicia Pilas para poder ocultar modelos" : errText(e), { tone: "error" });
    }
  }
  async function hideAll(keys: string[], label: string) {
    const next = c!.models.map(key).filter((x) => shown.has(x) && !keys.includes(x));
    try {
      await setEnabledModels(next);
      await reloadModels();
      notify(`${keys.length} ${label} ocultos`, { undo: () => void setEnabledModels([...shown]).then(() => reloadModels()) });
    } catch (e) {
      notify(errText(e), { tone: "error" });
    }
  }
  const useText = (k: string) => {
    const n = tasksOf.get(k) ?? 0;
    return { text: usage === null ? "" : n ? `${n} ${n === 1 ? "tarea" : "tareas"} en 30 días` : "sin uso en 30 días", idle: !n };
  };
  async function pickDefault(v: string) {
    try {
      await setDefaultModel(v);
      await reloadModels();
      notify(`Tareas nuevas: ${v}`);
    } catch (e) {
      notify(errText(e), { tone: "error" });
    }
  }
  async function pickCheap(v: string) {
    try {
      await setSetting(CHEAP_MODEL_KEY, v);
      setCheap(v);
      notify(`Modelo barato: ${v}`);
    } catch (e) {
      notify(errText(e), { tone: "error" });
    }
  }
  async function forget(id: string, name: string) {
    if (forgetting !== id) return setForgetting(id); // primer clic: pide confirmar en el mismo lugar
    setForgetting(null);
    const session = signed.has(id);
    if (c!.defaultModel?.startsWith(`${id}/`)) {
      notify(`${name} tiene el modelo para tareas nuevas: elige otro arriba antes de ${session ? "cerrar su sesión" : "quitar su llave"}.`);
      return;
    }
    try {
      // Cerrar sesión y quitar llave son lo mismo para Pi: borrar la credencial del proveedor en auth.json.
      await providerForget(id);
      await reloadModels(true);
      notify(
        session
          ? `Se cerró la sesión de ${name} en esta PC.`
          : `Se quitó la llave de ${name} de esta PC (sigue válida en ${name} hasta que la borres allá).`,
      );
    } catch (e) {
      notify(errText(e), { tone: "error" });
    }
  }

  // Predeterminado y barato son de Pi (settings.json, títulos, retrospectivas): Claude Code no entra.
  const options = c.models.filter((m) => !CLI_PROVIDERS.includes(m.provider) && (shown.has(key(m)) || key(m) === c.defaultModel || key(m) === cheapModel));
  const select = (value: string, onChange: (v: string) => void, id: string) => (
    <Select
      variant="button"
      className="team-model"
      ariaLabel={id}
      value={value}
      onChange={(v) => void onChange(v)}
      options={[
        ...(!options.some((m) => key(m) === value) ? [{ value, label: value || (options.length ? "Elige un modelo" : "Conecta un proveedor abajo") }] : []),
        ...options.map((m) => ({ value: key(m), label: `${m.provider} / ${m.id}` })),
      ]}
    />
  );

  // Sin ningún proveedor de la nube conectado (primera vez), conectar va arriba.
  const hasCloud = [...connected].some((p) => !CLI_PROVIDERS.includes(p) && !isChip(p) && p !== "local");
  const providersBlock = (
        <div className="team-group">
          <div className="team-ghead">
            <Icon name="cloud" />
            <h2 className="team-gtitle">{hasCloud ? "Otros proveedores" : "Conecta un proveedor"}</h2>
            <span className="rule" />
            <span className="team-side">sin conectar</span>
          </div>
          <div className="team-card">
            {MORE.filter((x) => !isConnected(x.id, connected)).map((x) => (
              <ProviderRow key={x.id} x={x} pc={pc} />
            ))}
          </div>
        </div>
  );

  return (
    <div className="scroll team-scroll">
      <div className="team-inner">
        {old && <p className="team-restart">Reinicia Pilas (bandeja › Salir y ábrela otra vez) para ocultar modelos y ver cuánto se usan.</p>}
        <div className="team-card team-roles">
          <div className="form-field">
            <label htmlFor="r-def">Para tareas nuevas</label>
            {select(c.defaultModel ?? "", pickDefault, "r-def")}
          </div>
          <div className="form-field">
            <label htmlFor="r-cheap">Barato: títulos y retrospectivas</label>
            {select(cheapModel, pickCheap, "r-cheap")}
          </div>
          <div className="team-count">
            <span>{shown.size} en los selectores</span>
            {hiddenCount > 0 && (
              <button type="button" className="linkbtn" onClick={() => setShowHidden((v) => !v)}>
                {showHidden ? "Esconder ocultos" : `Ver ocultos (${hiddenCount})`}
              </button>
            )}
          </div>
        </div>

        {!hasCloud && providersBlock}
        {groups.map(([provider, models], gi) => {
          if (provider === "local" && localOwn) return null;
          const before =
            localOwn && isChip(provider) && !groups.slice(0, gi).some(([pv]) => isChip(pv) && pv !== "local") ? (
              <LocalGroup key="local-own" local={local} catalog={c.models} shown={shown} onToggle={(m) => void toggle(m)} useText={useText} />
            ) : null;
          const dups = provider === "lmstudio" ? (local.data?.lmstudioDuplicates ?? []).filter((k) => shown.has(k)) : [];
          const p = PROVIDERS[provider] ?? { title: MORE.find((x) => x.id === provider)?.name ?? provider, icon: "cloud" as IconName };
          const rows = models.filter((m) => showHidden || shown.has(key(m)) || touched.has(key(m)));
          const off = models.length - models.filter((m) => shown.has(key(m))).length;
          return (
            <Fragment key={provider}>
              {before}
            <div className="team-group" key={provider}>
              <div className="team-ghead">
                <Icon name={p.icon} />
                <h2 className="team-gtitle">{p.title}</h2>
                <span className="rule" />
                <span className="team-side">
                  {[signed.has(provider) ? (signed.get(provider) ? `conectado como ${signed.get(provider)}` : "sesión iniciada") : "", off > 0 && !showHidden ? `${off} ocultos` : ""]
                    .filter(Boolean)
                    .join(" · ") || "conectado"}
                </span>
                {(withKey.has(provider) || signed.has(provider)) && (
                  <button type="button" className={`linkbtn team-forget${forgetting === provider ? " is-armed" : ""}`} onClick={() => void forget(provider, p.title)} onBlur={() => setForgetting(null)}>
                    {signed.has(provider)
                      ? forgetting === provider
                        ? "¿Cerrar sesión? Clic otra vez"
                        : "Cerrar sesión"
                      : forgetting === provider
                        ? "¿Quitar la llave? Clic otra vez"
                        : "Quitar llave"}
                  </button>
                )}
              </div>
              <div className="team-card">
                {provider === "claude-code" && <ClaudeUpdateRow />}
                {dups.length > 0 && (
                  <div className="lm-now quiet">
                    <Icon name="info" small />
                    <span className="txt">
                      {dups.length === models.length ? `Los ${dups.length} son` : `${dups.length} son`} los mismos modelos que ya corren arriba sin LM Studio; estos solo funcionan con LM Studio abierto.
                    </span>
                    <Button size="sm" onClick={() => void hideAll(dups, dups.length === 1 ? "repetido" : "repetidos")}>
                      Ocultar {dups.length === 1 ? "el repetido" : `los ${dups.length}`}
                    </Button>
                  </div>
                )}
                {rows.map((m) => {
                  const k = key(m);
                  const on = shown.has(k);
                  const n = tasksOf.get(k) ?? 0;
                  const role = k === c.defaultModel ? "predeterminado" : k === cheapModel ? "barato" : null;
                  return (
                    <div className={`m-row${on ? "" : " off"}`} key={k}>
                      <button
                        type="button"
                        className="sw"
                        role="switch"
                        aria-checked={on}
                        aria-label={`Mostrar ${nameOf(m)} en los selectores`}
                        title={on ? "Aparece en los selectores (clic: ocultar)" : "Oculto (clic: mostrar en los selectores)"}
                        onClick={() => void toggle(m)}
                      />
                      <span className="m-name">
                        <b>
                          <span title={provider === "claude-code" ? m.id : undefined}>{nameOf(m)}</span>
                          {role && <span className="m-role">{role}</span>}
                          {m.images && <span className="m-fact">imágenes</span>}
                        </b>
                        {m.thinking && m.thinking.levels.length > 1 && <ModelThinking m={m} />}
                      </span>
                      <span className="m-num">
                        {ctxLabel(m.context)}
                        <small>contexto</small>
                      </span>
                      <span className={`m-use${n ? "" : " idle"}`}>{usage === null ? "" : n ? `${n} ${n === 1 ? "tarea" : "tareas"} en 30 días` : "sin uso en 30 días"}</span>
                    </div>
                  );
                })}
                {rows.length === 0 && <div className="team-note">Todos ocultos. «Ver ocultos» para encender alguno.</div>}
                {p.note && <div className="team-note">{p.note}</div>}
              </div>
            </div>
            </Fragment>
          );
        })}
        {localOwn && !groups.some(([pv]) => isChip(pv) && pv !== "local") && (
          <LocalGroup local={local} catalog={c.models} shown={shown} onToggle={(m) => void toggle(m)} useText={useText} />
        )}
        {hasCloud && providersBlock}

      </div>
    </div>
  );
}

/** Razonamiento con el que arranca este modelo (docs/UX-RAZONAMIENTO.md): `modelThinkingLevels` de Pi, que
 *  lo aplica en cada tarea nueva y al cambiar de modelo; cada tarea puede pedir otro. Solo los niveles que
 *  cambian algo en ESE modelo. En Claude Code y Codex, sin elegir decide el CLI. */
function ModelThinking({ m }: { m: ModelInfo }) {
  const t = m.thinking!;
  const k = `${m.provider}/${m.id}`;
  const who = m.provider === "codex-cli" ? "Codex" : "Claude Code";
  const options = [
    ...(t.cli ? [{ value: "", label: "razonamiento automático", hint: `lo decide ${who}` }] : []),
    ...t.levels.map((l) => ({ value: l, label: thinkingLabel(l, t), hint: t.cli && l === t.cliDefault ? `el de ${who}` : undefined })),
  ];
  async function pick(v: string) {
    try {
      await setModelThinking(k, v || null);
      await reloadModels();
      notify(`${nameOf(m)}: ${v ? thinkingLabel(v, t) : "razonamiento automático"} en las tareas nuevas y al cambiar a este modelo`);
    } catch (e) {
      notify(needsRestart(e) ? "Reinicia Pilas para elegir el razonamiento de cada modelo" : String(e), { tone: "error" });
    }
  }
  return (
    <Select
      variant="quiet"
      size="sm"
      align="start"
      className="m-think"
      ariaLabel={`Razonamiento de ${nameOf(m)}`}
      title="Con cuánto razonamiento empiezan las tareas con este modelo (cada tarea puede cambiarlo junto al modelo)"
      value={t.start ?? ""}
      options={options}
      onChange={(v) => void pick(v)}
    />
  );
}

/** Claude Code: hay versión nueva → «Actualizar Claude Code» (solo al pulsarlo; claude_update.rs). */
function ClaudeUpdateRow() {
  const { info, run } = useClaudeUpdate();
  const n = claudeUpdateNotice(info, run);
  if (!n) return null;
  return (
    <div className={`lm-now cc-update is-${n.tone}`} role={n.tone === "error" ? "alert" : "status"}>
      <Icon name={n.tone === "error" ? "alert" : n.tone === "ok" ? "check" : "info"} small />
      <span className="txt">
        {n.text}
        {n.detail && <small className="cc-detail">{n.detail}</small>}
      </span>
      {n.button && (
        <Button size="sm" variant={n.tone === "info" ? "primary" : "secondary"} sending={n.busy} disabled={n.busy} onClick={() => void runClaudeUpdate()}>
          {n.button}
        </Button>
      )}
    </div>
  );
}
