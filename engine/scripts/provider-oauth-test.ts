// Iniciar sesión con OAuth desde Pilas (engine/lib/provider-oauth.ts y engine/helpers/provider-oauth.ts),
// sin red ni logins reales: el flujo del proveedor se sustituye por uno falso y auth.json va a una carpeta temporal.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { accountOf, Answers, createInteraction, loginWithOAuth, oauthError, oauthProblem, type OAuthEvent, signedIn, webUrl } from "../lib/provider-oauth.ts";

const ENGINE = join(fileURLToPath(import.meta.url), "..", "..");
const jwt = (payload: object) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`;
let n = 0;
const ok = (cond: unknown, msg: string) => {
  assert.ok(cond, msg);
  n++;
};

// ── Puras ──
ok(webUrl("https://github.com/login/device") === "https://github.com/login/device", "URL web");
ok(webUrl("javascript:alert(1)") === undefined && webUrl("file:///etc/passwd") === undefined && webUrl(3) === undefined, "solo http(s)");
ok(accountOf({ access: jwt({ email: "ana@ejemplo.mx" }) }) === "ana@ejemplo.mx", "correo del token");
ok(accountOf({ access: jwt({ "https://api.openai.com/profile": { email: "beto@ejemplo.mx" } }) }) === "beto@ejemplo.mx", "correo de OpenAI");
ok(accountOf({ access: "no-es-jwt", enterpriseUrl: "empresa.ghe.com" }) === "empresa.ghe.com", "GitHub Enterprise");
ok(accountOf({ access: "opaco" }) === null && accountOf(undefined) === null, "sin cuenta a la vista");
const status = signedIn({ zai: { type: "api_key", key: "secreta" }, xai: { type: "oauth", access: jwt({ email: "c@d.mx" }) }, "openai-codex": { type: "oauth", access: "t" } });
ok(JSON.stringify(status) === JSON.stringify([{ provider: "openai-codex", account: null }, { provider: "xai", account: "c@d.mx" }]), "status: solo OAuth, sin llaves");
ok(!JSON.stringify(status).includes("secreta"), "status no saca llaves");
ok(/Claude Code/.test(oauthProblem("anthropic", { auth: { oauth: {} } }) ?? ""), "Anthropic: fuera a propósito, dice por qué");
ok(/no conoce/.test(oauthProblem("nope", undefined) ?? ""), "proveedor desconocido");
ok(/llave de API/.test(oauthProblem("zai", { auth: {} }) ?? ""), "proveedor sin OAuth");
ok(oauthProblem("xai", { auth: { oauth: {} } }) === null, "xai sí");
ok(oauthError(new Error("Login cancelled")) === "Se canceló el inicio de sesión", "cancelado en español");
ok(/puerto/.test(oauthError(new Error("Port 1455 is in use, probably by …"))), "puerto ocupado");

// ── Respuestas del flujo ──
{
  const events: OAuthEvent[] = [];
  const answers = new Answers();
  const ctrl = new AbortController();
  const ia = createInteraction({ signal: ctrl.signal, emit: (e) => events.push(e), answers, domain: "" });
  const opts = [
    { id: "browser", label: "Browser login (default)" },
    { id: "device_code", label: "Device code login (headless)" },
  ];
  ok((await ia.prompt({ type: "select", message: "m", options: opts })) === "browser", "navegador primero");
  const dev = createInteraction({ signal: ctrl.signal, emit: () => undefined, answers, method: "device" });
  ok((await dev.prompt({ type: "select", message: "m", options: opts })) === "device_code", "código si se pide");
  ok((await ia.prompt({ type: "text", message: "GitHub Enterprise URL/domain" })) === "", "GitHub: github.com");
  const pasted = ia.prompt({ type: "manual_code", message: "m", placeholder: "http://127.0.0.1:1455/auth/callback" });
  answers.push("http://127.0.0.1:1455/auth/callback?code=abc");
  ok((await pasted) === "http://127.0.0.1:1455/auth/callback?code=abc", "pegar la dirección final");
  ok(events.some((e) => e.event === "manual"), "la UI se entera de que puede pegar");
  ia.notify({ type: "auth_url", url: "https://auth.openai.com/oauth/authorize?x=1" });
  ia.notify({ type: "auth_url", url: "file:///malo" });
  ia.notify({ type: "device_code", userCode: "ABCD-1234", verificationUri: "https://github.com/login/device", expiresInSeconds: 900 });
  ok(events.filter((e) => e.event === "auth_url").length === 1, "URL no web: no se manda a abrir");
  ok(events.some((e) => e.event === "device_code" && e.userCode === "ABCD-1234"), "código de dispositivo");
  // Cancelar con una respuesta pendiente: el prompt se rechaza.
  const waiting = ia.prompt({ type: "manual_code", message: "m" });
  ctrl.abort();
  await assert.rejects(waiting, /Login cancelled/);
  n++;
  await assert.rejects(ia.prompt({ type: "secret", message: "m" }), /pi auth login/);
  n++;
}

// ── Con el ModelRuntime real de Pi y un auth.json temporal (el flujo del proveedor, falso) ──
const dir = mkdtempSync(join(tmpdir(), "pilas-oauth-"));
try {
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ zai: { type: "api_key", key: "llave-de-prueba" } }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json"), refreshOnCreate: false });
  const oauth = runtime.getProvider("xai")?.auth.oauth as any;
  assert.ok(oauth, "Pi trae OAuth para xai");
  oauth.login = async (ia: any) => {
    ia.notify({ type: "device_code", userCode: "WXYZ-0000", verificationUri: "https://accounts.x.ai/device" });
    return { type: "oauth", access: jwt({ email: "prueba@ejemplo.mx" }), refresh: "r", expires: Date.now() + 3_600_000 };
  };
  const events: OAuthEvent[] = [];
  const r = await loginWithOAuth(runtime, "xai", { signal: new AbortController().signal, emit: (e) => events.push(e), answers: new Answers(), network: false });
  ok(r.ok && r.provider === "xai" && r.account === "prueba@ejemplo.mx", "login: resultado con la cuenta");
  ok(events.some((e) => e.event === "device_code"), "login: el código llega antes de terminar");
  const auth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
  ok(auth.xai?.type === "oauth" && auth.zai?.key === "llave-de-prueba", "auth.json: credencial de Pi, sin tocar las otras");

  // Cancelar mientras el flujo espera al navegador.
  oauth.login = (ia: any) => new Promise((_, reject) => ia.signal.addEventListener("abort", () => reject(new Error("Login cancelled"))));
  const ctrl = new AbortController();
  const pending = loginWithOAuth(runtime, "xai", { signal: ctrl.signal, emit: () => undefined, answers: new Answers(), network: false });
  setTimeout(() => ctrl.abort(), 20);
  await assert.rejects(pending, /Se canceló/);
  n++;
  await runtime.settleCredentialWrites();

  // El ayudante de verdad (como lo lanza Rust): status, errores claros y cerrar sesión.
  const helper = (input: object) => {
    const p = spawnSync(process.execPath, [join(ENGINE, "helpers", "provider-oauth.ts")], {
      cwd: ENGINE,
      input: JSON.stringify(input),
      encoding: "utf8",
      env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_SKIP_VERSION_CHECK: "1" },
      windowsHide: true,
    });
    const last = p.stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop() ?? "{}";
    return JSON.parse(last);
  };
  const st = helper({ op: "status" });
  ok(JSON.stringify(st.signedIn) === JSON.stringify([{ provider: "xai", account: "prueba@ejemplo.mx" }]), "ayudante: status");
  ok(/no conoce/.test(helper({ op: "login", provider: "no-existe" }).error), "ayudante: proveedor desconocido");
  ok(/Claude Code/.test(helper({ op: "login", provider: "anthropic" }).error), "ayudante: Anthropic fuera");
  ok(/llave de API/.test(helper({ op: "login", provider: "zai" }).error), "ayudante: z.ai va con llave");
  ok(/inválido/.test(helper({ op: "login", provider: "../x" }).error), "ayudante: id inválido");
  ok(helper({ op: "logout", provider: "xai" }).ok === true, "ayudante: cerrar sesión");
  const after = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"));
  ok(!after.xai && after.zai?.key === "llave-de-prueba", "cerrar sesión quita solo esa credencial");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`ok: ${n} casos`);
