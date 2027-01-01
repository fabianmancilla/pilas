// Hasta dónde puede llegar cada cifra. `hoy`: lo que no se puede empeorar mientras se lleva la propuesta al repo; cada paso que
// mejora algo, baja aquí su límite. `final`: adonde se llega (`medir.mjs … --final`). De dónde sale cada uno: LEEME.md.
import { META, TOPES } from "../../vite.config.ts";

/** Lo que suma cada vista cuando va aparte, en KB. Mientras todo venga al abrir, no se usa. */
const vistas = { Task: [480, 55], Project: [390, 50], Team: [340, 27], Memory: [320, 22], Settings: [290, 9], Skills: [235, 5], CommandPalette: [70, 0], Running: [50, 6], Routines: [35, 13], Welcome: [20, 16], NewProject: [20, 7], NewTask: [20, 6] };

/** Los guiones de teclas que la interfaz de hoy no pasa: cosas que llegan con la propuesta. El paso que trae una, quita aquí su renglón. */
const todavia = [
  "⌘Enter permite, pero no con la paleta abierta",
  "V no marca nada si no tocaste un archivo",
  "marcar como no vista te saca y la deja como nueva",
  "con dos al lado, marcar una como no vista deja la otra",
  "pasar varias a otro proyecto se deshace con todo y su hito",
  "el marcador del menú llega de una vez con el teclado y viaja con el ratón",
  "los botones de Skills dicen de cuál son",
  "un subagente de un modelo por plan no enseña precio",
  "una ruta larga en Cambios cabe en su renglón",
];

// Dos cifras: [JS, CSS] en vistas; [a 900 px, a 1280] en desbordes; [menú, Ficha] en cuadro y anchos; [la de en medio, la peor] en lo demás.
// `fallas` de hoy es lo que todavía no existe: mover en el tablero sin arrastrar, y el plan (dos veces). `brinco` cuenta desde aquí la nota de
// Memoria que se abre: la lista quedó 30 px más arriba y el renglón que salta ya cae dentro de la ventana.
export const LIMITES = {
  hoy: {
    peso: { ...TOPES, letras: 70, todo: 2050, vistas },
    contraste: { bajos: 136, decima: 350 },
    desbordes: { con: [1, 0], sin: 0 },
    teclas: { todavia },
    movimiento: { cuadro: [20, 18], anchos: [22, 30], brinco: [145, 400], turno: 1450, renglon: [260, 550], renglonReducido: [300, 650], renglonOtros: [10, 285], empuje: 120, pesadas: 100, quietas: 2, fallas: 3 },
  },
  final: {
    peso: { ...META, letras: 70, todo: 2050, vistas },
    contraste: { bajos: 0, decima: 29 },
    desbordes: { con: [0, 0], sin: 0 },
    teclas: { todavia: [] },
    movimiento: { cuadro: [5, 5], anchos: [1, 1], brinco: [30, 85], turno: 300, renglon: [2, 20], renglonReducido: [2, 2], renglonOtros: [2, 15], empuje: 25, pesadas: 0, quietas: 0, fallas: 0 },
  },
};
