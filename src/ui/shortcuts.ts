/**
 * Todos los atajos, para la hoja de ⌘/ (ShortcutSheet.tsx). Se escriben como en Windows (keys.ts los traduce).
 * `node scripts/ui/hoja-atajos-test.ts` revisa que ninguna tecla que anuncia un botón falte aquí.
 */
import { MAC } from "./keys.ts";

export type Shortcut = { keys: string[]; what: string };
export type ShortcutGroup = { title: string; items: Shortcut[] };

export const SHORTCUTS: ShortcutGroup[] = [
  {
    title: "En todas partes",
    items: [
      { keys: ["Ctrl K"], what: "Nueva tarea o buscar" },
      { keys: ["Ctrl J"], what: "Ir a la siguiente que te espera" },
      { keys: ["Ctrl B"], what: "Menú completo o solo íconos" },
      ...(MAC
        ? [
            { keys: ["Ctrl Alt ←", "Ctrl Alt →"], what: "Atrás y adelante (también ⌘[ y ⌘])" },
            { keys: ["Alt ←", "Alt →"], what: "Lo mismo, si no estás escribiendo" },
            { keys: ["Alt Tab"], what: "De campo en campo, sin pasar por los botones" },
          ]
        : [{ keys: ["Alt ←", "Alt →"], what: "Atrás y adelante (también Ctrl+[ y Ctrl+])" }]),
      { keys: ["Ctrl 1"], what: "Ir a la caja de escribir" },
      { keys: ["Ctrl Z"], what: "Deshacer lo del último aviso" },
      { keys: ["Ctrl /"], what: "Esta hoja" },
    ],
  },
  {
    title: "En una conversación",
    items: [
      { keys: ["Ctrl F"], what: "Buscar en ella y ver sus turnos" },
      { keys: ["RePág", "AvPág"], what: "Subir y bajar, con la caja vacía" },
      { keys: ["Ctrl Alt B"], what: "Abrir o guardar la Ficha" },
      { keys: ["Ctrl Shift Enter"], what: "Cerrarla (queda en Cerradas)" },
      { keys: ["1–9"], what: "En la caja, elegir una respuesta (Enter la manda)" },
      { keys: ["Ctrl Enter", "Esc"], what: "Permitir una vez o no permitir, con la caja vacía" },
      { keys: ["V"], what: "En Cambios, en el archivo que tocaste: visto, y al que sigue" },
      { keys: ["Ctrl clic"], what: "En el menú: abrirla al lado" },
      { keys: ["Ctrl 2"], what: "Con dos al lado: ir a la de la derecha" },
    ],
  },
  {
    title: "Al escribir",
    items: [
      { keys: ["Enter"], what: "Mandar" },
      { keys: ["Shift Enter"], what: "Otro renglón" },
      { keys: ["@"], what: "Mencionar un archivo" },
      { keys: ["Ctrl Shift M"], what: "Dictar" },
      { keys: ["Ctrl Enter"], what: "En Inicio, guardarla para después; en un formulario, guardar" },
    ],
  },
  {
    title: "Avisos de Inicio",
    items: [
      { keys: ["↑", "↓"], what: "Moverte entre avisos" },
      { keys: ["Enter"], what: "Abrir" },
      { keys: ["Supr"], what: "Quitar de Inicio" },
    ],
  },
  {
    title: "Tareas de un proyecto",
    items: [
      { keys: ["↑", "↓"], what: "Moverte entre tareas" },
      { keys: ["Enter"], what: "Abrir" },
      { keys: ["E"], what: "Cerrarla" },
      { keys: ["X"], what: "Elegir varias" },
    ],
  },
  {
    title: "Rutinas",
    items: [
      { keys: ["←", "→"], what: "Mover la hora 15 min (con Mayús, 5)" },
      { keys: ["Supr"], what: "Quitar la hora" },
    ],
  },
];
