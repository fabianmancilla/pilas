/**
 * Pruebas sin modelo de engine/lib/subagent-prompt.ts (el prompt heredado por un subagente, sin las
 * herramientas que no tiene). Usa un prompt real capturado (fixtures/subagent-prompt.json).
 *   node engine/scripts/subagent-prompt-test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mainPromptTools, rememberMainPrompt, withoutForeignTools } from "../lib/subagent-prompt.ts";

const fx = JSON.parse(readFileSync(new URL("./fixtures/subagent-prompt.json", import.meta.url), "utf8"));
let ok = 0;
const test = (name: string, fn: () => void) => {
  fn();
  ok++;
  console.log(`✓ ${name}`);
};

const before: string = fx.sub.prompt;
assert.equal(withoutForeignTools(before, fx.sub.selectedTools, mainPromptTools(), fx.sub.toolGuidelines), before, "sin lo del principal no se toca");
rememberMainPrompt(fx.main);
const after = withoutForeignTools(before, fx.sub.selectedTools, mainPromptTools(), fx.sub.toolGuidelines);

test("quita las herramientas que el subagente no tiene", () => {
  for (const gone of ["- claude_code:", "- memory_search:", "- memory_save:", "- skill_manage:", "- SubagentWorkflow:"]) {
    assert.ok(before.includes(gone), `el prompt capturado trae ${gone}`);
    assert.ok(!after.includes(gone), `quedó ${gone}`);
  }
});

test("quita sus reglas (también las que no nombran la herramienta)", () => {
  for (const gone of ["Use claude_code for", "Use memory_save when", "call task_plan", "with skill_manage", "Prefer `pipeline`", "A workflow runs in the background"]) {
    assert.ok(before.includes(gone) && !after.includes(gone), gone);
  }
});

test("deja lo suyo y el resto del prompt", () => {
  for (const kept of [
    "- read: Read file contents",
    "- Agent: Launch autonomous sub-agents",
    "- get_subagent_result:",
    "- steer_subagent:",
    "Use read to examine files",
    // regla de `bash` (suya) que también es de `powershell` (ajena): se queda
    "You can inspect PI_* environment variables",
    "Use Agent with specialized agents",
    "Each edits[].oldText must exactly",
    "Additional tools may be available.",
    "<docs>",
    "<sub_agent_context>",
    '<active_agent name="general-purpose"/>',
    "You are already the dedicated agent",
    "<skills>",
    "<cwd>",
  ]) {
    assert.ok(after.includes(kept), `se perdió: ${kept}`);
  }
  // Solo se van renglones enteros: lo que queda es el original sin esos renglones.
  const lines = new Set(after.split("\n"));
  const removed = before.split("\n").filter((l) => !lines.has(l));
  assert.equal(removed.length, 11, removed.join("\n"));
  assert.ok(removed.every((l) => l.startsWith("- ")), removed.join("\n"));
  assert.ok(!after.includes("\n\n\n"), "no deja huecos");
});

test("idempotente: limpiar otra vez no cambia nada", () => {
  assert.equal(withoutForeignTools(after, fx.sub.selectedTools, mainPromptTools(), fx.sub.toolGuidelines), after);
});

test("solo renglones idénticos: si Pi cambia el formato no quita nada", () => {
  const changed = before.replace("- claude_code: Delegate", "- claude_code — Delegate").replace("- Use claude_code for substantial", "* Use claude_code for substantial");
  const out = withoutForeignTools(changed, fx.sub.selectedTools, mainPromptTools(), fx.sub.toolGuidelines);
  assert.ok(out.includes("- claude_code — Delegate") && out.includes("* Use claude_code for substantial"));
  // un renglón que solo empieza igual tampoco se toca
  const longer = before.replace("- memory_save: Save a durable lesson, fact or episode to long-term memory", "- memory_save: Save a durable lesson, fact or episode to long-term memory (beta)");
  assert.ok(withoutForeignTools(longer, fx.sub.selectedTools, mainPromptTools(), fx.sub.toolGuidelines).includes("(beta)"));
});

test("un subagente con todas las herramientas del principal queda igual", () => {
  const all = [...Object.keys(fx.main.toolSnippets), ...Object.keys(fx.main.toolGuidelines)];
  assert.equal(withoutForeignTools(before, all, mainPromptTools(), {}), before);
});

const saved = before.length - after.length;
console.log(`\n${ok} pruebas OK · el subagente general-purpose deja de leer ${saved} caracteres (~${Math.round(saved / 4)} tokens) por llamada`);
