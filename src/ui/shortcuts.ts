/**
 * Todos los atajos, para la hoja de ⌘/ (ShortcutSheet.tsx). Se escriben como en Windows (keys.ts los traduce).
 * `node scripts/ui/hoja-atajos-test.ts` revisa que ninguna tecla que anuncia un botón falte aquí.
 */
export type Shortcut = { keys: string[]; what: string };
export type ShortcutGroup = { title: string; items: Shortcut[] };

export const SHORTCUTS: ShortcutGroup[] = [
  {
    title: "En todas partes",
    items: [
      { keys: ["Ctrl K"], what: "Nueva tarea o buscar" },
      { keys: ["Ctrl J"], what: "Ir a la siguiente que te espera" },
      { keys: ["Ctrl B"], what: "Menú completo o solo íconos" },
      { keys: ["Alt ←", "Alt →"], what: "Atrás y adelante" },
      { keys: ["Ctrl Z"], what: "Deshacer lo del último aviso" },
      { keys: ["Ctrl /"], what: "Esta hoja" },
    ],
  },
  {
    title: "En una conversación",
    items: [
      { keys: ["Ctrl F"], what: "Buscar en ella y ver sus turnos" },
      { keys: ["Ctrl Alt B"], what: "Abrir o guardar la Ficha" },
      { keys: ["Ctrl Shift Enter"], what: "Cerrarla (queda en Hechas)" },
      { keys: ["1–9"], what: "Elegir una respuesta cuando te pregunta" },
      { keys: ["Ctrl clic"], what: "En el menú: abrirla al lado" },
      { keys: ["Ctrl 1", "Ctrl 2"], what: "Con dos al lado: ir a la izquierda o a la derecha" },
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
      { keys: ["Enter"], what: "Abrir" },
      { keys: ["E"], what: "Marcar hecha" },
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
