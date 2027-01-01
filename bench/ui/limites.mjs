// Hasta dónde puede llegar cada cifra. El cambio que mejora algo, baja aquí su límite: así el siguiente no lo deshace. De dónde sale
// cada uno: LEEME.md.
import { TOPES } from "../../vite.config.ts";

/** Lo que suma cada vista al pedirla, en KB. */
const vistas = { Task: [480, 55], Project: [390, 50], Team: [340, 27], Memory: [320, 22], Settings: [290, 9], Skills: [235, 5], CommandPalette: [70, 0], Running: [50, 6], Routines: [35, 13], Welcome: [20, 16], NewProject: [20, 7], NewTask: [20, 6] };

// Dos cifras: [JS, CSS] en vistas; [a 900 px, a 1280] en desbordes; [menú, Ficha] en cuadro y anchos; [la de en medio, la peor] en lo demás.
export const LIMITES = {
  peso: { ...TOPES, letras: 70, todo: 2050, vistas },
  contraste: { bajos: 0, decima: 29 },
  desbordes: { con: [0, 0], sin: 0 },
  teclas: { fallan: 0 },
  movimiento: { cuadro: [5, 5], anchos: [1, 1], brinco: [30, 85], turno: 300, renglon: [2, 20], renglonReducido: [2, 2], renglonOtros: [2, 15], empuje: 25, pesadas: 0, quietas: 0, fallas: 0 },
};
