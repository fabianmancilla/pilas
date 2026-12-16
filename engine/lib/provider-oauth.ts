/**
 * Iniciar sesión con la cuenta de un proveedor (OAuth de Pi) desde Pilas, sin consola. Lo usa
 * engine/helpers/provider-oauth.ts; aquí va lo que se prueba sin red (engine/scripts/provider-oauth-test.ts).
 *
 * Pi trae el flujo de cada proveedor (servidor de callback local o código de dispositivo) y guarda la
 * credencial en auth.json con su candado (`ModelRuntime.login`). Este módulo solo responde las preguntas
 * del flujo como lo haría `pi auth login` y avisa a la UI de lo que tiene que mostrar.
 */
import type { AuthEvent, AuthInteraction, AuthPrompt } from "@earendil-works/pi-ai";

/** Proveedores con OAuth que Pilas ofrece (verificado contra Pi 1.8.0: `getProviders()` con `auth.oauth`). */
export const OAUTH_PROVIDERS = ["openai-codex", "openai", "github-copilot", "kimi-coding", "xai", "openrouter", "meta"] as const;

/** Fuera a propósito (docs/DESARROLLO.md): Claude con suscripción va por el CLI de Claude Code. */
export const OUT_OF_SCOPE: Record<string, string> = {
  anthropic: "Pilas no inicia sesión de Claude dentro de Pi: con Claude Pro o Max, elige Claude Code como quien hace la tarea (usa su propio login). Aquí solo va la llave de API de Anthropic.",
  radius: "Radius necesita un gateway propio: conéctalo con `pi auth login radius` en una terminal.",
};

/** Lo que el ayudante le manda a la UI mientras dura el inicio de sesión (una línea JSON cada uno). */
export type OAuthEvent =
  | { event: "auth_url"; url: string }
  | { event: "device_code"; userCode: string; url: string; expiresInSeconds?: number }
  | { event: "manual"; placeholder?: string }
  | { event: "progress"; message: string };

/** Solo URL web: el flujo trae URLs del servidor y la UI las abre con el navegador del sistema. */
export function webUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const u = new URL(value);
  return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined;
}

/** Respuestas que manda la UI (pegar la dirección final si el navegador no volvió) o el fin de stdin. */
export class Answers {
  private queue: string[] = [];
  private waiting: ((v: string) => void) | null = null;
  push(text: string) {
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w(text);
    } else this.queue.push(text);
  }
  next(signal: AbortSignal): Promise<string> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.waiting = null;
        reject(new Error("Login cancelled"));
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiting = (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      };
    });
  }
}

export type InteractionOptions = {
  signal: AbortSignal;
  emit: (e: OAuthEvent) => void;
  answers: Answers;
  /** GitHub Enterprise (vacío = github.com). */
  domain?: string;
  /** `device` = código de dispositivo cuando el proveedor deja elegir (ChatGPT/Codex). */
  method?: "browser" | "device";
};

/**
 * Responde como `pi auth login`: el método del navegador primero (o el código si se pidió), dominio de
 * GitHub vacío y, si el flujo ofrece pegar la dirección final, se lo pregunta a la UI sin cortar la espera
 * del navegador (el callback la cancela al llegar).
 */
export function createInteraction(o: InteractionOptions): AuthInteraction {
  return {
    signal: o.signal,
    async prompt(p: AuthPrompt): Promise<string> {
      const signal = p.signal ? AbortSignal.any([o.signal, p.signal]) : o.signal;
      if (p.type === "select") {
        const first = p.options[0];
        if (!first) throw new Error("el proveedor no ofreció cómo iniciar sesión");
        if (o.method === "device") return (p.options.find((x) => /device/i.test(`${x.id} ${x.label}`)) ?? first).id;
        return first.id;
      }
      if (p.type === "text") return o.domain ?? "";
      if (p.type === "manual_code") {
        o.emit({ event: "manual", ...(p.placeholder ? { placeholder: p.placeholder } : {}) });
        return o.answers.next(signal);
      }
      throw new Error("este proveedor pide datos que Pilas no sabe pedir: conéctalo con `pi auth login` en una terminal");
    },
    notify(e: AuthEvent) {
      if (e.type === "auth_url") {
        const url = webUrl(e.url);
        if (url) o.emit({ event: "auth_url", url });
      } else if (e.type === "device_code") {
        const url = webUrl(e.verificationUri);
        if (url) o.emit({ event: "device_code", userCode: e.userCode, url, ...(e.expiresInSeconds ? { expiresInSeconds: e.expiresInSeconds } : {}) });
      } else {
        o.emit({ event: "progress", message: e.message });
      }
    },
  };
}

/** ¿Se puede iniciar sesión con este proveedor desde Pilas? Devuelve el error en español o null. */
export function oauthProblem(provider: string, p: { auth?: { oauth?: unknown } } | undefined): string | null {
  if (OUT_OF_SCOPE[provider]) return OUT_OF_SCOPE[provider];
  if (!p) return `Pi no conoce el proveedor «${provider}»`;
  if (!p.auth?.oauth) return `«${provider}» no tiene inicio de sesión con cuenta: conéctalo con su llave de API`;
  return null;
}

/** Errores de Pi en una frase para la fila de Equipo. */
export function oauthError(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err);
  if (/Login cancelled|aborted/i.test(m)) return "Se canceló el inicio de sesión";
  if (/timed? ?out|expired/i.test(m)) return "Se acabó el tiempo para iniciar sesión: vuelve a intentarlo";
  if (/Port (\d+) is in use|EADDRINUSE/i.test(m)) {
    return "El puerto del inicio de sesión está ocupado (¿otro inicio de sesión abierto, o el de Codex CLI?). Ciérralo y vuelve a intentar";
  }
  if (/denied|access_denied/i.test(m)) return "El proveedor no autorizó el inicio de sesión";
  return m.slice(0, 300);
}

/** El payload de un JWT (sin validar: solo para mostrar con qué cuenta se entró). */
function jwtPayload(token: unknown): Record<string, any> | null {
  if (typeof token !== "string") return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const o = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return o && typeof o === "object" ? o : null;
  } catch {
    return null;
  }
}

/** Con qué cuenta se entró, si la credencial lo dice (correo del token o el GitHub Enterprise). Nunca el token. */
export function accountOf(cred: Record<string, unknown> | undefined): string | null {
  if (!cred) return null;
  for (const t of [cred.idToken, cred.access]) {
    const p = jwtPayload(t);
    const email = p?.email ?? p?.["https://api.openai.com/profile"]?.email ?? p?.preferred_username;
    if (typeof email === "string" && email.includes("@")) return email.slice(0, 120);
  }
  if (typeof cred.enterpriseUrl === "string" && cred.enterpriseUrl) return cred.enterpriseUrl.slice(0, 120);
  return null;
}

/** Proveedores con sesión iniciada en auth.json (type oauth) y su cuenta. Solo nombres y correo. */
export function signedIn(auth: unknown): { provider: string; account: string | null }[] {
  if (!auth || typeof auth !== "object") return [];
  return Object.entries(auth as Record<string, any>)
    .filter(([, v]) => v && typeof v === "object" && v.type === "oauth")
    .map(([provider, v]) => ({ provider, account: accountOf(v) }))
    .sort((a, b) => a.provider.localeCompare(b.provider));
}

/** El modelo para la prueba / el predeterminado: uno que no sea el más caro del proveedor. */
export function pickModel<T extends { id: string }>(models: readonly T[]): T | undefined {
  return models.find((m) => !/opus|pro\b|ultra|reason/i.test(m.id)) ?? models[0];
}

/** Lo que usa de `ModelRuntime` (así la prueba pasa uno real con el flujo del proveedor sustituido). */
type Runtime = {
  getProvider(id: string): { auth?: { oauth?: unknown } } | undefined;
  login(id: string, type: "oauth", interaction: AuthInteraction, options?: { getDeviceId?: () => string }): Promise<unknown>;
  settleCredentialWrites(): Promise<void>;
  refresh(o: { providers: string[]; signal?: AbortSignal; allowNetwork?: boolean }): Promise<unknown>;
  getAvailable(id: string): Promise<readonly { provider: string; id: string }[]>;
};

export type OAuthResult = { ok: true; provider: string; account: string | null; model: string; models: number };

/**
 * Inicia sesión y deja la credencial en auth.json (lo hace Pi). Luego trae el catálogo del proveedor
 * (los dinámicos llegan vacíos hasta el primer refresh con sesión, como hace `pi auth login`); sin red,
 * se salta y Pi lo trae al arrancar.
 */
export async function loginWithOAuth(
  runtime: Runtime,
  provider: string,
  o: InteractionOptions & { network: boolean; getDeviceId?: () => string },
): Promise<OAuthResult> {
  const problem = oauthProblem(provider, runtime.getProvider(provider));
  if (problem) throw new Error(problem);
  let cred: unknown;
  try {
    // Sin `agentName`: OpenAI recibe el `originator` de Pi, el que ya conoce.
    cred = await runtime.login(provider, "oauth", createInteraction(o), { getDeviceId: o.getDeviceId });
  } catch (e) {
    throw new Error(oauthError(e));
  }
  await runtime.settleCredentialWrites();
  if (o.network) {
    o.emit({ event: "progress", message: "Trayendo los modelos…" });
    await runtime.refresh({ providers: [provider], signal: AbortSignal.timeout(15_000), allowNetwork: true }).catch(() => undefined);
  }
  const models = (await runtime.getAvailable(provider).catch(() => [])).filter((m) => m.provider === provider);
  const m = pickModel(models);
  return { ok: true, provider, account: accountOf(cred as Record<string, unknown>), model: m ? `${m.provider}/${m.id}` : "", models: models.length };
}
