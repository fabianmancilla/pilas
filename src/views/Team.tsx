/**
 * Equipo (docs/UX-EQUIPO.md, maqueta `pilas-diseno\Equipo v1.html`): quién hace el trabajo.
 * Pestaña Modelos: cuáles aparecen en los selectores (`enabledModels`), el predeterminado y el barato,
 * cuánto se usó cada uno y «Conectar» otros proveedores. Pestaña Agentes: views/TeamAgents.tsx.
 */
import { Fragment, useEffect, useMemo, useState } from "react";
import { filterModels } from "../pi/bridge";
import { Button, Icon, notify, type IconName, rovingKeys, tabStop } from "../ui";
import {
  CHEAP_MODEL_KEY,
  getSetting,
  modelsUsage,
  needsRestart,
  providerForget,
  providerKey,
  providersWithKey,
  setDefaultModel,
  setEnabledModels,
  setSetting,
  type ModelInfo,
  type ModelUsage,
} from "../work/api";
import { navigate } from "../nav";
import { reloadModels, useModels } from "../work/models";
import { CLI_PROVIDERS } from "../work/workers";
import { AgentsTab } from "./TeamAgents";
import { ctxLabel, EnrollPage, LocalGroup, LocalModelPage, useLocal } from "./TeamLocal";
import { openUrl } from "@tauri-apps/plugin-opener";
import "./Team.css";
import "./TeamAgents.css";

const DAY = 86_400_000;

/** Cómo se llama cada proveedor y qué ícono lleva su grupo. */
const PROVIDERS: Record<string, { title: string; icon: IconName; note?: string }> = {
  zai: { title: "z.ai · Coding Plan", icon: "cloud" },
  "claude-code": {
    title: "Claude Code · tu suscripción",
    icon: "cloud",
    note: "Elegido como quien hace una tarea, la hace entera el CLI oficial de Claude Code: sus herramientas, tus permisos de Pilas y sus cambios en Resultados. No usa la memoria ni los skills de Pilas.",
  },
  "codex-cli": {
    title: "Codex · tu cuenta de ChatGPT",
    icon: "cloud",
    note: "Elegido como quien hace una tarea, la hace entera el CLI oficial de Codex con tus permisos de Pilas y, además, su sandbox: solo escribe dentro de la carpeta del proyecto y sin internet (en «auto» con internet); en «solo mirar» no escribe nada. No usa la memoria ni los skills de Pilas. Inicia sesión una vez con `codex login` en una terminal.",
  },
  lmstudio: { title: "LM Studio", icon: "chip", note: "Solo funcionan con LM Studio abierto." },
  ollama: { title: "Ollama", icon: "chip" },
};
/** Para «Conectar»: id de Pi, nombre, para qué sirve y dónde se saca la llave (página oficial). */
const MORE: { id: string; name: string; sub?: string; keys?: string }[] = [
  { id: "anthropic", name: "Anthropic", sub: "Claude, con llave de API", keys: "https://console.anthropic.com/settings/keys" },
  { id: "openai", name: "OpenAI", sub: "GPT y la serie o", keys: "https://platform.openai.com/api-keys" },
  { id: "google", name: "Google", sub: "Gemini", keys: "https://aistudio.google.com/apikey" },
  { id: "openrouter", name: "OpenRouter", sub: "cientos de modelos con una sola llave", keys: "https://openrouter.ai/settings/keys" },
  { id: "zai", name: "z.ai", sub: "GLM · Coding Plan", keys: "https://z.ai/manage-apikey/apikey-list" },
  { id: "deepseek", name: "DeepSeek", keys: "https://platform.deepseek.com/api_keys" },
  { id: "moonshotai", name: "Moonshot AI", sub: "Kimi", keys: "https://platform.moonshot.ai/console/api-keys" },
  { id: "mistral", name: "Mistral", keys: "https://console.mistral.ai/api-keys" },
  { id: "xai", name: "xAI", sub: "Grok", keys: "https://console.x.ai" },
  { id: "groq", name: "Groq", keys: "https://console.groq.com/keys" },
];

const key = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
const errText = (e: unknown) => String(e).replace(/^Error: /, "");

export function TeamView({ tab = "agents", agent, model }: { tab?: "agents" | "models"; agent?: string; model?: string }) {
  const tabs: [typeof tab, string][] = [
    ["agents", "Agentes"],
    ["models", "Modelos"],
  ];
  return (
    <div className="team">
      <section className="panel team-panel" aria-labelledby="team-title">
        {/* Con un agente o un modelo abierto, su encabezado (con «Agentes ›» o «Modelos ›») ocupa este lugar. */}
        {!(tab === "agents" && agent) && !(tab === "models" && model) && (
          <>
            <div className="team-head">
              <div className="team-title">
                <h1 id="team-title">Equipo</h1>
              </div>
              <div className="team-sub">Quién hace el trabajo: los agentes que el modelo principal puede llamar y los modelos que usan tus tareas.</div>
            </div>
            <div className="team-tabs" role="tablist" onKeyDown={rovingKeys}>
              {tabs.map(([k, label]) => (
                <button key={k} type="button" className="team-tab" role="tab" aria-selected={tab === k} tabIndex={tabStop(tab === k)} onClick={() => navigate({ kind: "team", tab: k })}>
                  {label}
                </button>
              ))}
            </div>
          </>
        )}
        {tab === "agents" ? <AgentsTab open={agent} /> : model === "@alta" ? <EnrollPage /> : model ? <LocalModelPage id={model} /> : <ModelsTab />}
      </section>
    </div>
  );
}

function ModelsTab() {
  const c = useModels();
  const [cheap, setCheap] = useState("");
  const [usage, setUsage] = useState<ModelUsage[] | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  // Lo que apagaste o encendiste aquí se queda en su lugar hasta salir de la vista (nada brinca).
  const [touched, setTouched] = useState<Set<string>>(new Set());
  // «Conectar»: la fila abierta, lo que se pegó, si se está probando y qué falló.
  const [joining, setJoining] = useState<string | null>(null);
  const [keyText, setKeyText] = useState("");
  const [testing, setTesting] = useState(false);
  const [joinError, setJoinError] = useState("");
  const [withKey, setWithKey] = useState<Set<string>>(new Set());
  const [forgetting, setForgetting] = useState<string | null>(null);
  const [old, setOld] = useState(false);
  const local = useLocal();

  useEffect(() => {
    void providersWithKey().then((l) => setWithKey(new Set(l))).catch(() => undefined);
  }, [c]);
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

  if (!c) return <p className="team-loading">Leyendo los modelos…</p>;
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
      notify(on ? `${m.id} vuelve a los selectores` : `${m.id} ya no aparece en los selectores (ni para los subagentes)`, {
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
  function openJoin(id: string | null) {
    setJoining(id);
    setKeyText("");
    setJoinError("");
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
  async function forget(id: string, name: string) {
    if (forgetting !== id) return setForgetting(id); // primer clic: pide confirmar en el mismo lugar
    setForgetting(null);
    if (c!.defaultModel?.startsWith(`${id}/`)) {
      notify(`${name} tiene el modelo para tareas nuevas: elige otro arriba antes de quitar su llave.`);
      return;
    }
    try {
      await providerForget(id);
      await reloadModels(true);
      notify(`Se quitó la llave de ${name} de esta PC (sigue válida en ${name} hasta que la borres allá).`);
    } catch (e) {
      notify(errText(e), { tone: "error" });
    }
  }

  // Predeterminado y barato son de Pi (settings.json, títulos, retrospectivas): Claude Code no entra.
  const options = c.models.filter((m) => !CLI_PROVIDERS.includes(m.provider) && (shown.has(key(m)) || key(m) === c.defaultModel || key(m) === cheapModel));
  const select = (value: string, onChange: (v: string) => void, id: string) => (
    <select className="well team-select" id={id} value={value} onChange={(e) => void onChange(e.target.value)}>
      {!options.some((m) => key(m) === value) && <option value={value}>{value || (options.length ? "Elige un modelo" : "Conecta un proveedor abajo")}</option>}
      {options.map((m) => (
        <option key={key(m)} value={key(m)}>
          {m.provider} / {m.id}
        </option>
      ))}
    </select>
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
            {MORE.filter((x) => !connected.has(x.id)).map((x) => (
              <div key={x.id}>
                <div className="prov-row">
                  <span>
                    <b>{x.name}</b>
                    {x.sub && <small>{x.sub}</small>}
                  </span>
                  {joining !== x.id && (
                    <Button size="sm" onClick={() => openJoin(x.id)}>
                      Conectar
                    </Button>
                  )}
                </div>
                {joining === x.id && (
                  <div className="prov-join" onKeyDown={(e) => e.key === "Escape" && !testing && openJoin(null)}>
                    <input
                      className="well"
                      type="password"
                      autoFocus
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={`Llave de API de ${x.name}`}
                      placeholder={`Pega tu llave de ${x.name}`}
                      value={keyText}
                      disabled={testing}
                      onChange={(e) => {
                        setKeyText(e.target.value);
                        setJoinError("");
                      }}
                      onKeyDown={(e) => e.key === "Enter" && void connect(x.id, x.name)}
                    />
                    <Button size="sm" variant="primary" disabled={!keyText.trim() || testing} onClick={() => void connect(x.id, x.name)}>
                      {testing ? "Probando…" : "Conectar"}
                    </Button>
                    <Button size="sm" disabled={testing} onClick={() => openJoin(null)}>
                      Cancelar
                    </Button>
                    <p className={`prov-hint${joinError ? " is-err" : ""}`} role={joinError ? "alert" : undefined}>
                      {joinError ||
                        `Se guarda solo en esta PC (como lo hace Pi) y se prueba con una respuesta de una palabra. Sus modelos llegan ocultos: enciende los que quieras usar.`}
                      {!joinError && x.keys && (
                        <>
                          {" "}
                          <button type="button" className="linkbtn" onClick={() => void openUrl(x.keys!)}>
                            ¿Dónde consigo la llave?
                          </button>
                        </>
                      )}
                    </p>
                  </div>
                )}
              </div>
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
                <span className="team-side">{off > 0 && !showHidden ? `${off} ocultos` : "conectado"}</span>
                {withKey.has(provider) && (
                  <button type="button" className={`linkbtn team-forget${forgetting === provider ? " is-armed" : ""}`} onClick={() => void forget(provider, p.title)} onBlur={() => setForgetting(null)}>
                    {forgetting === provider ? "¿Quitar la llave? Clic otra vez" : "Quitar llave"}
                  </button>
                )}
              </div>
              <div className="team-card">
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
                        aria-label={`Mostrar ${m.id} en los selectores`}
                        title={on ? "Aparece en los selectores (clic: ocultar)" : "Oculto (clic: mostrar en los selectores)"}
                        onClick={() => void toggle(m)}
                      />
                      <span className="m-name">
                        <b>
                          <span>{m.id}</span>
                          {role && <span className="m-role">{role}</span>}
                          {m.images && <span className="m-fact">imágenes</span>}
                        </b>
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
