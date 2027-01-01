/**
 * Asistente de primera vez (views/Welcome.tsx): cuándo se abre solo, qué dice cada cosa que ya está en esta
 * computadora y qué dice el pie. Lógica pura (sin React ni llamadas a Rust): scripts/ui/primera-vez-test.ts.
 *
 * Por qué hace falta un modelo de Pi aunque haya Claude Code o Codex: el modelo para tareas nuevas es el de
 * Pi (`defaultProvider`/`defaultModel` de settings.json; pi.rs › models_set_default) y una tarea sin elección
 * lo usa (pool.rs › worker_of); títulos y retrospectivas usan el barato, que por defecto es ese mismo
 * (titles.rs › cheap_model). Los CLIs solo hacen la tarea cuando los eliges en «Quién lo hace».
 */
import type { ClaudeStatus, CodexStatus, LocalModels, ModelCatalog } from "./api";
import { CLI_PROVIDERS } from "./workers";

/** Hay al menos un modelo de Pi (no un CLI): la misma condición del aviso de Inicio. */
export const hasPiModel = (c: ModelCatalog) => c.models.some((m) => !CLI_PROVIDERS.includes(m.provider));
export const needsPiModel = (c: ModelCatalog | null) => !!c && !hasPiModel(c);

// «Ahora no» dura hasta cerrar Pilas (no se guarda en disco); se revisa una sola vez por arranque.
let dismissed = false;
let checked = false;
export const dismissOnboarding = () => {
  dismissed = true;
};
export const onboardingDismissed = () => dismissed;
export const markOnboardingChecked = () => {
  checked = true;
};
export const onboardingChecked = () => checked;

/** Al arrancar: se abre sola si no hay ningún modelo de Pi, estás en Inicio y no dijiste «Ahora no». */
export function shouldAutoOpen(c: ModelCatalog | null, routeKind: string, state: { dismissed: boolean; checked: boolean }) {
  return !!c && !state.checked && !state.dismissed && routeKind === "home" && needsPiModel(c);
}

// ── «Ya lo tienes en esta computadora» ──

/**
 * `checking`: buscando · `ready`: listo para usarse · `login`: instalado sin sesión · `installed`: instalado,
 * sin saber si hay sesión · `missing`: no está · `unknown`: no se pudo revisar · `engine`: falta el motor ·
 * `enroll`: hay GGUF sin dar de alta · `unavailable`: no hay motor para esta computadora (Mac con Intel).
 */
export type FoundState = "checking" | "ready" | "login" | "installed" | "missing" | "unknown" | "engine" | "enroll" | "unavailable";
export type FoundRow = {
  id: "claude-code" | "codex-cli" | "local";
  name: string;
  sub: string;
  state: FoundState;
  /** Qué hacer (instalar, iniciar sesión), en una línea. */
  hint?: string;
  link?: { label: string; url: string };
};

export const CLAUDE_INSTALL = "https://code.claude.com/docs/en/setup";
export const CODEX_INSTALL = "https://github.com/openai/codex";

const PLAN: Record<string, string> = { pro: "Pro", max: "Max", team: "Team", enterprise: "Enterprise" };

/** `undefined`: todavía buscando; `null`: no se pudo preguntar (p. ej. un Rust de antes). */
export function claudeRow(s: ClaudeStatus | null | undefined): FoundRow {
  const base = { id: "claude-code" as const, name: "Claude Code" };
  if (s === undefined) return { ...base, sub: "Buscando…", state: "checking" };
  if (s === null) return { ...base, sub: "No pude revisar si está instalado.", state: "unknown" };
  if (!s.installed)
    return {
      ...base,
      sub: "No está instalado. Con Claude Pro o Max, Pilas lo usa para hacer tareas.",
      state: "missing",
      hint: "Instálalo y toca «Buscar otra vez».",
      link: { label: "Cómo instalarlo", url: CLAUDE_INSTALL },
    };
  const v = s.version ? `CLI ${s.version}` : "CLI";
  if (s.loggedIn === true) {
    const plan = s.plan ? PLAN[s.plan.toLowerCase()] ?? s.plan : null;
    return { ...base, sub: `${v} · sesión iniciada${s.account ? ` como ${s.account}` : ""}${plan ? ` · plan ${plan}` : ""}`, state: "ready" };
  }
  if (s.loggedIn === false)
    return { ...base, sub: `${v} · sin sesión`, state: "login", hint: "Abre una terminal, escribe claude e inicia sesión; luego toca «Buscar otra vez»." };
  return { ...base, sub: `${v} · instalado`, state: "installed", hint: "La primera tarea que le des te pedirá iniciar sesión si hace falta." };
}

export function codexRow(s: CodexStatus | null | undefined): FoundRow {
  const base = { id: "codex-cli" as const, name: "Codex CLI" };
  if (s === undefined) return { ...base, sub: "Buscando…", state: "checking" };
  if (s === null) return { ...base, sub: "No pude revisar si está instalado.", state: "unknown" };
  if (!s.installed)
    return {
      ...base,
      sub: "No está instalado. Con ChatGPT Plus o Pro, Pilas lo usa para hacer tareas.",
      state: "missing",
      hint: "Instálalo y toca «Buscar otra vez».",
      link: { label: "Cómo instalarlo", url: CODEX_INSTALL },
    };
  const v = s.version ?? "instalado";
  if (s.loggedIn) return { ...base, sub: `${v} · ${s.login === "api-key" ? "sesión con llave de API (pago por uso)" : "sesión de ChatGPT iniciada"}`, state: "ready" };
  return { ...base, sub: `${v} · sin sesión`, state: "login", hint: "Abre una terminal, escribe codex login y sigue los pasos; luego toca «Buscar otra vez»." };
}

const modelos = (n: number) => `${n} modelo${n === 1 ? "" : "s"}`;
const deAlta = (n: number) => `${modelos(n)} ${n === 1 ? "dado" : "dados"} de alta`;

/**
 * Modelos en esta computadora: los dados de alta (`localModels`) y los GGUF del disco sin dar de alta.
 * Sin ninguno, no hay fila. Mismo flujo en Windows y en Mac con Apple Silicon (el motor es por plataforma).
 */
export function localRow(data: LocalModels | null, found: number): FoundRow | null {
  const enrolled = data?.models.length ?? 0;
  if (enrolled + found === 0) return null;
  const base = { id: "local" as const, name: "Modelos en esta computadora" };
  if (data && !data.overview.engineUrl)
    return { ...base, sub: `${modelos(enrolled + found)} en tu disco · Pilas no tiene motor para esta computadora`, state: "unavailable" };
  if (enrolled > 0) {
    const status = data!.overview.status.estado;
    // Si solo falta el motor de unos cuantos, los demás ya sirven.
    if (status === "listo" || data!.overview.waiting?.length) return { ...base, sub: `${deAlta(enrolled)}, con el motor de Pilas`, state: "ready" };
    return {
      ...base,
      sub: `${deAlta(enrolled)} · ${status === "falta" ? "falta el motor" : "el motor no es el esperado"}`,
      state: "engine",
      hint: "El motor se descarga en Equipo › Modelos, con su huella verificada.",
    };
  }
  return { ...base, sub: `${found} archivo${found === 1 ? "" : "s"} GGUF en tu disco, sin dar de alta`, state: "enroll", hint: "Pilas mide cada uno antes de usarlo." };
}

// ── El pie ──

/** Los CLIs listos que hacen tareas pero no son modelos de Pi. */
export const readyClis = (rows: FoundRow[]) => rows.filter((r) => r.id !== "local" && r.state === "ready").map((r) => r.name);

export function footState(c: ModelCatalog | null, rows: FoundRow[]) {
  const pi = [...new Set((c?.models ?? []).filter((m) => !CLI_PROVIDERS.includes(m.provider)).map((m) => m.provider))];
  const clis = readyClis(rows);
  const count = pi.length + clis.length;
  const canStart = pi.length > 0;
  const text =
    count === 0
      ? "Conecta al menos uno para empezar."
      : !canStart
        ? `${clis.join(" y ")} ${clis.length === 1 ? "está listo" : "están listos"}. Falta un modelo para títulos y memoria.`
        : `${count} conectado${count === 1 ? "" : "s"}.`;
  return { pi, clis, count, canStart, text };
}

/** El aviso bajo «Ya lo tienes…» cuando hay un CLI listo y ningún modelo de Pi. */
export function cliNote(rows: FoundRow[], hasPi: boolean): string | null {
  const clis = readyClis(rows);
  if (!clis.length || hasPi) return null;
  return `${clis.join(" y ")} ${clis.length === 1 ? "hace" : "hacen"} las tareas que le${clis.length === 1 ? "" : "s"} asignes; para títulos y memoria Pilas necesita además un modelo: conecta una suscripción o una llave.`;
}
