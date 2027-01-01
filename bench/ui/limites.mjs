// Hasta dónde puede llegar cada cifra. El cambio que mejora algo, baja aquí su límite: así el siguiente no lo deshace. De dónde sale
// cada uno: LEEME.md.
import { TOPES } from "../../vite.config.ts";

/** Lo que suma cada vista al pedirla, en KB. */
const vistas = { Task: [480, 55], Project: [390, 50], Team: [340, 27], Memory: [320, 22], Settings: [290, 9], Skills: [235, 5], CommandPalette: [70, 0], Running: [50, 6], Routines: [35, 13], Welcome: [20, 16], NewProject: [20, 7], NewTask: [20, 6] };

/** Lo más que puede brincar cada cosa (movimiento.mjs › PLIEGUES), en px: lo peor de diez corridas de hoy, llevado a 60 Hz, y un poco más. */
const brincos = {
  "conversación: grupo de pasos": 8, "conversación: un paso": 20, "conversación: abrir un turno": 300, "Ficha: un renglón": 20, "Cambios: un archivo": 40,
  "menú: N más": 50, "proyecto: N más": 15, "proyecto: cerrar una": 15, "proyecto: nueva tarea": 40, "ruta: un hito": 85, "tablero: mover": 20,
  "memoria: abrir una nota": 60, "memoria: confirmar": 10, "memoria: archivar": 15, "memoria: enseñar": 45, "memoria: traer": 100,
  "skills: los pasos": 45, "skills: descartar": 50, "conectores: herramientas": 20,
};

// Dos cifras: [JS, CSS] en vistas; [tal cual, con el ratón encima] en contraste; [a 900 px, a 1280] en desbordes; [menú, Ficha] en cuadro y anchos; [la de en medio, la peor] en lo demás.
export const LIMITES = {
  peso: { ...TOPES, letras: 70, todo: 2050, vistas },
  contraste: { bajos: [0, 0], decima: [26, 25] },
  desbordes: { con: [0, 0], sin: 0 },
  teclas: { fallan: 0 },
  movimiento: { cuadro: [5, 5], anchos: [1, 1], brincos, pasados: 0, renglon: [2, 20], renglonReducido: [2, 2], renglonOtros: [2, 15], mientras: 2, empuje: 25, pesadas: 0, quietas: 0, fallas: 0 },
};
