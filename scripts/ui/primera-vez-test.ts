/**
 * Pruebas sin modelo del asistente de primera vez: cuándo se abre, qué dice cada cosa encontrada, el pie,
 * la lista de proveedores y la carpeta de estado (`PILAS_HOME`) del engine.
 *   node scripts/ui/primera-vez-test.ts
 */
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";
import type { ClaudeStatus, CodexStatus, LocalModels, ModelCatalog } from "../../src/work/api.ts";
import { CONNECTABLE, isConnected, KEYS_SHOWN, onboardingGroups, SUBSCRIPTIONS } from "../../src/work/providers.ts";
import { pilasDir } from "../../engine/lib/pilas-home.ts";

// onboarding.ts importa sin extensión (como Vite): se resuelve con «.ts» solo para esta prueba.
registerHooks({ resolve: resolveTs });
const o = await import("../../src/work/onboarding.ts");
const lf = await import("../../src/views/localFormat.ts");

let n = 0;
function caso(nombre: string, fn: () => void) {
  try {
    fn();
    n++;
  } catch (e) {
    console.error(`✗ ${nombre}`);
    throw e;
  }
}

const model = (provider: string, id = "m") => ({ provider, id, context: "", reasoning: false, images: false });
const cat = (...providers: string[]): ModelCatalog => ({ models: providers.map((p) => model(p)), defaultModel: null, enabledPatterns: [] });
const claude = (p: Partial<ClaudeStatus>): ClaudeStatus => ({ installed: true, path: "/x/claude", version: "2.1.319", loggedIn: null, method: null, account: null, plan: null, error: null, ...p });
const codex = (p: Partial<CodexStatus>): CodexStatus => ({ installed: true, path: "/x/codex", version: "0.147.0", loggedIn: false, login: null, error: null, ...p });
const local = (models: number, estado: "listo" | "falta"): LocalModels =>
  ({
    overview: { engine: "llama.cpp", engineUrl: "https://github.com/ggml-org/llama.cpp/releases/download/b13146/x.tar.gz", engineSha256: "", status: estado === "listo" ? { estado, exe: "x" } : { estado, carpeta: "x" }, models: [], skipped: [], port: 0, running: false },
    models: Array.from({ length: models }, (_, i) => ({ id: `m${i}` })),
    lmstudioDuplicates: [],
  }) as unknown as LocalModels;

caso("hace falta un modelo de Pi: los CLIs no cuentan", () => {
  assert.equal(o.needsPiModel(null), false); // sin catálogo todavía: no se sabe
  assert.equal(o.needsPiModel(cat()), true);
  assert.equal(o.needsPiModel(cat("claude-code", "codex-cli")), true);
  assert.equal(o.needsPiModel(cat("claude-code", "zai")), false);
  assert.equal(o.needsPiModel(cat("local")), false);
});

caso("se abre sola una vez, en Inicio, sin «Ahora no»", () => {
  const free = { dismissed: false, checked: false };
  assert.equal(o.shouldAutoOpen(cat(), "home", free), true);
  assert.equal(o.shouldAutoOpen(cat("claude-code"), "home", free), true);
  assert.equal(o.shouldAutoOpen(null, "home", free), false);
  assert.equal(o.shouldAutoOpen(cat("openai-codex"), "home", free), false);
  assert.equal(o.shouldAutoOpen(cat(), "task", free), false);
  assert.equal(o.shouldAutoOpen(cat(), "home", { dismissed: true, checked: false }), false);
  assert.equal(o.shouldAutoOpen(cat(), "home", { dismissed: false, checked: true }), false);
});

caso("«Ahora no» y la revisión duran lo que dura el arranque (en memoria)", () => {
  assert.equal(o.onboardingDismissed(), false);
  o.dismissOnboarding();
  assert.equal(o.onboardingDismissed(), true);
  assert.equal(o.onboardingChecked(), false);
  o.markOnboardingChecked();
  assert.equal(o.onboardingChecked(), true);
});

caso("Claude Code: cada estado dice qué hacer, sin errores", () => {
  assert.equal(o.claudeRow(undefined).state, "checking");
  assert.equal(o.claudeRow(null).state, "unknown");
  const missing = o.claudeRow({ ...claude({}), installed: false, version: null, path: null });
  assert.equal(missing.state, "missing");
  assert.equal(missing.link?.url, o.CLAUDE_INSTALL);
  const ready = o.claudeRow(claude({ loggedIn: true, account: "ana@ejemplo.mx", plan: "max" }));
  assert.equal(ready.state, "ready");
  assert.equal(ready.sub, "CLI 2.1.319 · sesión iniciada como ana@ejemplo.mx · plan Max");
  assert.equal(o.claudeRow(claude({ loggedIn: false })).state, "login");
  // Versión sin `auth status`: instalado, la primera tarea pedirá iniciar sesión.
  const unknown = o.claudeRow(claude({ loggedIn: null }));
  assert.equal(unknown.state, "installed");
  assert.match(unknown.hint ?? "", /primera tarea/);
});

caso("Codex: instalado, sesión de ChatGPT o de llave, o cómo instalarlo", () => {
  assert.equal(o.codexRow(undefined).state, "checking");
  assert.equal(o.codexRow({ ...codex({}), installed: false }).link?.url, o.CODEX_INSTALL);
  assert.equal(o.codexRow(codex({ loggedIn: true, login: "chatgpt" })).sub, "0.147.0 · sesión de ChatGPT iniciada");
  assert.match(o.codexRow(codex({ loggedIn: true, login: "api-key" })).sub, /pago por uso/);
  assert.match(o.codexRow(codex({ loggedIn: false })).hint ?? "", /codex login/);
});

caso("modelos locales: sin ninguno no hay fila; el flujo de Equipo en Windows y en Mac; sin motor, no disponible", () => {
  assert.equal(o.localRow(null, 0), null);
  assert.equal(o.localRow(local(0, "falta"), 0), null);
  assert.equal(o.localRow(local(2, "listo"), 0)?.state, "ready");
  assert.equal(o.localRow(local(2, "falta"), 0)?.state, "engine");
  assert.equal(o.localRow(local(0, "falta"), 3)?.state, "enroll");
  assert.equal(o.localRow(null, 3)?.state, "enroll", "sin respuesta del motor, igual se ofrece dar de alta");
  const sinMotor = local(1, "falta");
  sinMotor.overview.engineUrl = "";
  assert.equal(o.localRow(sinMotor, 2)?.state, "unavailable", "Mac con Intel: no hay motor");
});

caso("el motor por plataforma: quién lo publica y su build", () => {
  assert.equal(lf.engineOrg("https://github.com/lemonade-sdk/llamacpp-rocm/releases/download/b1404/llama-b1404-windows-rocm-gfx1151-x64.zip"), "lemonade-sdk");
  assert.equal(lf.engineOrg("https://github.com/ggml-org/llama.cpp/releases/download/b13146/llama-b13146-bin-macos-arm64.tar.gz"), "ggml-org");
  assert.equal(lf.engineOrg(""), null);
  assert.equal(lf.engineBuild("llama.cpp ROCm gfx1151 (Lemonade b1404)"), "b1404");
  assert.equal(lf.engineBuild("llama.cpp Metal (ggml-org b13146)"), "b13146");
  assert.equal(lf.engineBuild("sin motor para este equipo"), null);
});

caso("el pie: con solo un CLI no se puede empezar y lo dice", () => {
  const none = o.footState(cat(), [o.claudeRow({ ...claude({}), installed: false }), o.codexRow({ ...codex({}), installed: false })]);
  assert.deepEqual([none.count, none.canStart], [0, false]);
  assert.equal(none.text, "Conecta al menos uno para empezar.");
  const cli = [o.claudeRow(claude({ loggedIn: true })), o.codexRow(codex({ loggedIn: false }))];
  const onlyCli = o.footState(cat("claude-code"), cli);
  assert.deepEqual([onlyCli.count, onlyCli.canStart], [1, false]);
  assert.match(onlyCli.text, /^Claude Code está listo\. Falta un modelo/);
  assert.match(o.cliNote(cli, false) ?? "", /^Claude Code hace las tareas que le asignes; para títulos y memoria/);
  const both = o.footState(cat("claude-code", "zai", "zai"), cli);
  assert.deepEqual([both.count, both.canStart, both.text], [2, true, "2 conectados."]);
  assert.equal(o.cliNote(cli, true), null);
  const two = [o.claudeRow(claude({ loggedIn: true })), o.codexRow(codex({ loggedIn: true }))];
  assert.match(o.footState(cat(), two).text, /^Claude Code y Codex CLI están listos/);
});

caso("una sola lista de proveedores: cada uno en un solo grupo del asistente", () => {
  const g = onboardingGroups();
  assert.deepEqual(g.subs.map((x) => x.id), SUBSCRIPTIONS);
  assert.deepEqual(g.keys.map((x) => x.id), KEYS_SHOWN);
  const all = [...g.subs, ...g.keys, ...g.more].map((x) => x.id).sort();
  assert.deepEqual(all, CONNECTABLE.map((x) => x.id).sort());
  assert.equal(g.more.length, 6);
  assert.ok(isConnected("zai", new Set(["zai-coding-cn"])) && !isConnected("openai", new Set(["openai-codex"])));
});

caso("PILAS_HOME en el engine: la carpeta de estado, o ~/.pilas sin ella", () => {
  assert.equal(pilasDir({}), join(homedir(), ".pilas"));
  assert.equal(pilasDir({ PILAS_HOME: "  " }), join(homedir(), ".pilas"));
  assert.equal(pilasDir({ PILAS_HOME: "prueba-pv" }), resolve("prueba-pv"));
  const abs = join(homedir(), ".pilas-prueba");
  assert.equal(pilasDir({ PILAS_HOME: abs }), abs);
});

console.log(`✓ primera vez: ${n} casos`);
