/**
 * Iniciar o cerrar sesión con la cuenta de un proveedor (OAuth de Pi) desde Equipo › Modelos, en Windows
 * y macOS. Sustituye a `login.cmd <proveedor> account`. La lógica va en engine/lib/provider-oauth.ts.
 *
 * Protocolo (una línea JSON por stdin y por stdout):
 *   → {"op":"login","provider":"openai-codex","method?":"device","domain?":"empresa.ghe.com"}
 *   ← {"event":"auth_url","url":"https://…"}                       la UI abre el navegador del sistema
 *   ← {"event":"device_code","userCode":"ABCD-1234","url":"https://…"}  la UI muestra el código
 *   ← {"event":"manual"}   el flujo acepta pegar la dirección final si el navegador no volvió
 *   → {"answer":"http://127.0.0.1:1455/auth/callback?code=…"}       (opcional, desde la UI)
 *   → {"cancel":true}  o cerrar stdin                               cancela
 *   ← {"ok":true,"provider":"…","account":"tú@correo"|null,"model":"proveedor/id","models":12}  ó {"error":"…"}
 *
 *   → {"op":"status"}                 ← {"ok":true,"signedIn":[{"provider":"openai-codex","account":"…"}]}
 *   → {"op":"logout","provider":"…"}  ← {"ok":true,"provider":"…"}
 *
 * Lo lanza Rust (pi.rs › provider_oauth, providers_signed_in) con PI_CODING_AGENT_DIR. No imprime tokens.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { getAgentDir, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Answers, loginWithOAuth, type OAuthEvent, signedIn } from "../lib/provider-oauth.ts";
import { leave } from "../lib/helper-exit.ts";

/** Más que lo que dura un código de dispositivo (GitHub: 15 min); Rust corta un poco después. */
const LOGIN_TIMEOUT_MS = 15 * 60_000;

const reply = (v: unknown) => process.stdout.write(`${JSON.stringify(v)}\n`);

async function main() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const it = lines[Symbol.asyncIterator]();
  const first = await it.next();
  const input = JSON.parse((first.done ? "" : first.value) || "{}") as { op?: string; provider?: string; method?: string; domain?: string };
  const dir = getAgentDir();

  if (input.op === "status") {
    let auth: unknown = {};
    try {
      auth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
    } catch {
      /* sin auth.json: nadie con sesión */
    }
    return reply({ ok: true, signedIn: signedIn(auth) });
  }

  const provider = String(input.provider ?? "");
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(provider)) throw new Error("proveedor inválido");
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });

  if (input.op === "logout") {
    await runtime.logout(provider);
    await runtime.settleCredentialWrites();
    return reply({ ok: true, provider });
  }
  if (input.op !== "login") throw new Error("operación inválida");

  // Cancelar: {"cancel":true} o que Rust cierre stdin (Cancelar en la UI, la app se cierra).
  const ctrl = new AbortController();
  const answers = new Answers();
  void (async () => {
    for (;;) {
      const r = await it.next();
      if (r.done) break;
      try {
        const m = JSON.parse(r.value) as { answer?: unknown; cancel?: unknown };
        if (m.cancel) break;
        if (typeof m.answer === "string") answers.push(m.answer);
      } catch {
        /* línea que no es JSON: se ignora */
      }
    }
    ctrl.abort();
  })();

  // ChatGPT (proveedor `openai`) pide un id estable de esta instalación: el mismo de Pi (settings.json).
  let settings: SettingsManager | undefined;
  const getDeviceId = () => (settings ??= SettingsManager.create(process.cwd(), dir)).getOrCreateDeviceId();

  const r = await loginWithOAuth(runtime, provider, {
    signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(LOGIN_TIMEOUT_MS)]),
    emit: (e: OAuthEvent) => reply(e),
    answers,
    method: input.method === "device" ? "device" : "browser",
    domain: typeof input.domain === "string" ? input.domain : "",
    network: true,
    getDeviceId,
  });
  await settings?.flush();
  reply(r);
}

main().then(
  () => leave(0),
  (err) => {
    reply({ error: err instanceof Error ? err.message : String(err) });
    leave(1);
  },
);
