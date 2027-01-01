/**
 * Cómo se escriben los atajos según el sistema. En el código se escriben como en Windows («Ctrl K»,
 * «Ctrl+Enter») y los manejadores aceptan Ctrl o Cmd; en Mac se muestran con Cmd: en las teclas de las
 * ayudas, con sus símbolos («⌘K», «⌥⌘B»), y en el texto corrido, con la palabra («Cmd+Enter», como
 * Ajustes). En Windows no cambia nada.
 */
export const MAC = /Macintosh|Mac OS X/.test(navigator.userAgent);

/** Dónde queda Pilas con la ventana cerrada, y cómo salir de verdad. */
export const TRAY = MAC ? "la barra de menús" : "la bandeja";
export const QUIT_FROM = `${MAC ? "barra de menús" : "bandeja"} › Salir`;

const SYMBOL: Record<string, string> = { Ctrl: "⌘", Alt: "⌥", "Mayús": "⇧", Shift: "⇧" };
/** El orden de los modificadores en Mac: ⌃ ⌥ ⇧ ⌘. */
const ORDER = ["⌥", "⇧", "⌘"];

/** Teclas que en Mac se llaman distinto: «Supr» es la de borrar (⌫; los manejadores aceptan las dos). */
const KEY: Record<string, string> = { Enter: "↩", Supr: "⌫" };

/** «Ctrl K» → «⌘K», «Ctrl Alt B» → «⌥⌘B», «Ctrl Enter» → «⌘↩», «Supr» → «⌫»; «Esc» y todo en Windows, igual. */
export function kbd(text: string, mac = MAC): string {
  if (!mac) return text;
  const parts = text.split(" ").filter(Boolean);
  const mods = parts.filter((p) => SYMBOL[p]).map((p) => SYMBOL[p]);
  if (!mods.length) return KEY[text] ?? text;
  mods.sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  const key = parts.filter((p) => !SYMBOL[p]).map((p) => KEY[p] ?? p);
  return mods.join("") + key.join("");
}

/** En texto corrido: «(Ctrl+Enter guarda)» → en Mac «(Cmd+Enter guarda)»; «Alt+» → «Opción+». */
export function combo(text: string, mac = MAC): string {
  return mac ? text.replace(/\bCtrl\+/g, "Cmd+").replace(/\bAlt\+/g, "Opción+") : text;
}

/** La tecla de «Ctrl+…» de los textos: Ctrl en Windows; en Mac, Cmd (y Control, que también funciona). */
export function modKey(e: { ctrlKey: boolean; metaKey: boolean }, mac = MAC): boolean {
  return e.ctrlKey || (mac && e.metaKey);
}
