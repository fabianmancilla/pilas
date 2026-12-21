/**
 * Aviso de Claude Code en Equipo › Modelos (src/work/claude-update-text.ts): cuándo aparece «Actualizar
 * Claude Code», qué dice mientras actualiza, al terminar y si falla.
 *   node scripts/ui/claude-actualizar-test.ts
 */
import assert from "node:assert/strict";
import type { ClaudeUpdateInfo, ClaudeUpdateResult } from "../../src/work/api.ts";
import { claudeUpdateNotice } from "../../src/work/claude-update-text.ts";

const info = (p: Partial<ClaudeUpdateInfo>): ClaudeUpdateInfo => ({ installed: true, version: "2.1.319", latest: "2.1.346", available: true, ...p });
const idle = { state: "idle" } as const;
const done = (p: Partial<ClaudeUpdateResult>) => ({ state: "done", result: { before: "2.1.319", after: "2.1.346", output: "", info: info({ available: false }), ...p } }) as const;

// Hay una más nueva: el aviso con las dos versiones y el botón.
const n = claudeUpdateNotice(info({}), idle);
assert.equal(n?.text, "Hay una versión nueva de Claude Code (2.1.346; tienes 2.1.319). Los modelos nuevos ya los tienes sin actualizar.");
assert.equal(n?.button, "Actualizar Claude Code");
assert.equal(n?.tone, "info");

// Sin versión nueva, sin red (no se sabe la última), sin Claude Code o con un Rust de antes: nada.
assert.equal(claudeUpdateNotice(info({ available: false, latest: "2.1.319" }), idle), null);
assert.equal(claudeUpdateNotice(info({ latest: null, available: false }), idle), null);
assert.equal(claudeUpdateNotice(info({ installed: false, version: null }), idle), null);
assert.equal(claudeUpdateNotice(null, idle), null);

// Mientras corre `claude update`: botón ocupado (no se lanza dos veces).
const busy = claudeUpdateNotice(info({}), { state: "running" });
assert.equal(busy?.busy, true);
assert.match(busy!.text, /^Actualizando Claude Code/);

// Terminó: la versión nueva; o «no había nada» con lo que dijo el CLI.
assert.match(claudeUpdateNotice(info({ available: false }), done({}))!.text, /se actualizó a la 2\.1\.346 \(tenías la 2\.1\.319\)/);
const same = claudeUpdateNotice(info({}), done({ after: "2.1.319", output: "Claude Code is up to date (2.1.319)" }));
assert.match(same!.text, /sigue en la 2\.1\.319/);
assert.equal(same!.detail, "Claude Code is up to date (2.1.319)");
assert.equal(same!.button, undefined);

// Falló: la primera línea como texto, lo que dijo el CLI aparte y «Reintentar».
const err = claudeUpdateNotice(info({}), { state: "error", error: "No se pudo actualizar Claude Code (código 1).\nError: permission denied" });
assert.equal(err?.tone, "error");
assert.equal(err?.text, "No se pudo actualizar Claude Code (código 1).");
assert.equal(err?.detail, "Error: permission denied");
assert.equal(err?.button, "Reintentar");

console.log("✔ aviso de Claude Code: 6 casos");
