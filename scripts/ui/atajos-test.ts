/**
 * Cómo se escriben los atajos en cada sistema (src/ui/keys.ts): en Windows igual que siempre; en Mac, con Cmd.
 *   node scripts/ui/atajos-test.ts
 */
import assert from "node:assert/strict";
import { combo, kbd, modKey } from "../../src/ui/keys.ts";

// Windows: nada cambia.
for (const t of ["Ctrl K", "Ctrl Z", "Ctrl B", "Ctrl Alt B", "Esc", "Enter", "Supr"]) assert.equal(kbd(t, false), t);
assert.equal(combo("Nada trabajando. Ctrl+K para empezar algo.", false), "Nada trabajando. Ctrl+K para empezar algo.");
assert.equal(combo("Enter: al backlog · Ctrl+Enter: a Siguiente · Alt+Enter: empieza ya", false), "Enter: al backlog · Ctrl+Enter: a Siguiente · Alt+Enter: empieza ya");
assert.equal(modKey({ ctrlKey: true, metaKey: false }, false), true);
assert.equal(modKey({ ctrlKey: false, metaKey: true }, false), false, "en Windows la tecla Win no cuenta como Ctrl");

// Mac: símbolos en las teclas, en el orden de Apple (⌥ antes de ⌘).
assert.equal(kbd("Ctrl K", true), "⌘K");
assert.equal(kbd("Ctrl Z", true), "⌘Z");
assert.equal(kbd("Ctrl Alt B", true), "⌥⌘B");
assert.equal(kbd("Ctrl Enter", true), "⌘↩");
assert.equal(kbd("Enter", true), "↩");
assert.equal(kbd("Supr", true), "⌫");
assert.equal(kbd("Esc", true), "Esc");
// En el texto corrido, con palabras (como Ajustes: «Cmd+K»).
assert.equal(combo("Nada trabajando. Ctrl+K para empezar algo.", true), "Nada trabajando. Cmd+K para empezar algo.");
assert.equal(combo("Enter: al backlog · Ctrl+Enter: a Siguiente · Alt+Enter: empieza ya", true), "Enter: al backlog · Cmd+Enter: a Siguiente · Opción+Enter: empieza ya");
assert.equal(modKey({ ctrlKey: false, metaKey: true }, true), true);
assert.equal(modKey({ ctrlKey: true, metaKey: false }, true), true, "Control sigue funcionando en Mac");
assert.equal(modKey({ ctrlKey: false, metaKey: false }, true), false);

console.log("✔ atajos: 21 casos");
