// Hasta dónde puede llegar cada cifra. `hoy`: lo que no se puede empeorar mientras se lleva la propuesta al repo; cada paso que
// mejora algo, baja aquí su límite. `final`: adonde se llega (`medir.mjs … --final`). De dónde sale cada uno: LEEME.md.
import { TOPES } from "../../vite.config.ts";

/** Lo que suma cada vista al pedirla, en KB. */
const vistas = { Task: [480, 55], Project: [390, 50], Team: [340, 27], Memory: [320, 22], Settings: [290, 9], Skills: [235, 5], CommandPalette: [70, 0], Running: [50, 6], Routines: [35, 13], Welcome: [20, 16], NewProject: [20, 7], NewTask: [20, 6] };

/** Los guiones de teclas que la interfaz de hoy no pasa: cosas que llegan con la propuesta. El paso que trae una, quita aquí su renglón. */
const todavia = [
  "⌘Enter permite, pero no con la paleta abierta",
  "V no marca nada si no tocaste un archivo",
  "marcar como no vista te saca y la deja como nueva",
  "con dos al lado, marcar una como no vista deja la otra",
  "pasar varias a otro proyecto se deshace con todo y su hito",
  "los botones de Skills dicen de cuál son",
  "un subagente de un modelo por plan no enseña precio",
  "una ruta larga en Cambios cabe en su renglón",
];

// Dos cifras: [JS, CSS] en vistas; [a 900 px, a 1280] en desbordes; [menú, Ficha] en cuadro y anchos; [la de en medio, la peor] en lo demás.
// `fallas` de hoy es lo que todavía no existe: mover en el tablero sin arrastrar, y el plan (dos veces). Llegan con las pantallas dos
// brincos: «Traer» en Memoria (392 px) y el renglón con «Reducido» en una ventana de 900 px (21 px).
export const LIMITES = {
  hoy: {
    peso: { ...TOPES, letras: 70, todo: 2050, vistas },
    contraste: { bajos: 0, decima: 29 },
    desbordes: { con: [1, 0], sin: 0 },
    teclas: { todavia },
    movimiento: { cuadro: [5, 5], anchos: [1, 1], brinco: [30, 400], turno: 300, renglon: [2, 20], renglonReducido: [2, 25], renglonOtros: [2, 15], empuje: 25, pesadas: 0, quietas: 0, fallas: 3 },
  },
  final: {
    peso: { ...TOPES, letras: 70, todo: 2050, vistas },
    contraste: { bajos: 0, decima: 29 },
    desbordes: { con: [0, 0], sin: 0 },
    teclas: { todavia: [] },
    movimiento: { cuadro: [5, 5], anchos: [1, 1], brinco: [30, 85], turno: 300, renglon: [2, 20], renglonReducido: [2, 2], renglonOtros: [2, 15], empuje: 25, pesadas: 0, quietas: 0, fallas: 0 },
  },
};
