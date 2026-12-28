/**
 * ¿Se trabó un prototipo? (docs/UX-VISTA-PREVIA.md §15). Cada `BEAT` se le manda un latido al marco y él
 * contesta desde su propio hilo: si está en un bucle, no puede. Aquí, solo la cuenta; el marco y los
 * mensajes son de components/SafeFrame.tsx.
 *
 * Con la ventana tapada o en segundo plano el sistema pausa los marcos (y a veces los relojes de la propia
 * ventana): ese silencio no cuenta, y al volver se empieza de cero.
 */

/** Cada cuánto se pregunta. */
export const BEAT = 500;
/** Cuántos latidos seguidos sin respuesta (3 s) para decir que se trabó. */
export const MISSES = 6;

export class FrameWatch {
  private last: number | null = null;
  private answered = true;
  private misses = 0;
  /** Un `alert` de la página la detiene, pero espera a la persona. */
  private waiting = false;
  stuck = false;

  /** Contestó: si se había dado por trabada, ya no. */
  pong() {
    this.answered = true;
    this.misses = 0;
    this.stuck = false;
  }

  wait(on: boolean) {
    this.waiting = on;
    this.pong();
  }

  /** Un latido más. `active`: la ventana se ve y tiene el foco. Devuelve si está trabada. */
  beat(now: number, active: boolean): boolean {
    const late = this.last !== null && now - this.last > BEAT * 1.8;
    this.last = now;
    if (!active || late || this.waiting) this.misses = 0;
    else if (!this.answered && ++this.misses >= MISSES) this.stuck = true;
    this.answered = false;
    return this.stuck;
  }
}

/** Cuántos vistazos seguidos sin ratón para volver a cargar la ventana (cada uno espera más de un segundo). */
export const BLOCKED = 3;

/** ¿La ventana se quedó sin ratón? (work/rescue.ts). Un clic lento o un menú abierto no cuentan: tienen que ser seguidos. */
export class MouseWatch {
  private seen = 0;
  /** Lo que contestó un vistazo. Devuelve si ya no hay duda. */
  saw(answer: "ok" | "blocked" | "unknown"): boolean {
    this.seen = answer === "blocked" ? this.seen + 1 : 0;
    return this.seen >= BLOCKED;
  }
}

/**
 * Cuánto se detiene la página al quitar un marco con el que se puede usar el ratón. WebKit entrega los eventos de
 * uno en uno: si el marco se va con uno sin contestar, no llega ninguno más a la ventana. En ese rato termina
 * de contestarlo. Medido en macOS 27.2 con el ratón encima: sin pausa se bloquea 5 de 25 veces; con 15 y con 40 ms,
 * ninguna de 45. A un marco que tarda más lo cubre el rescate.
 */
export const GOODBYE = 40;

/**
 * Los marcos cargan de uno en uno. En macOS, con un proceso por marco, los que piden archivos por
 * `pilas-vista` al mismo tiempo se estorban y algunos se quedan sin cargar (medido: de cinco a la vez cargan
 * dos o tres; de uno en uno, los cinco). Uno que no termina (se trabó al cargar) cede el turno a los `limit` ms.
 */
export class Turns {
  private line: Array<() => void> = [];
  private busy = false;
  private limit: number;
  constructor(limit = 2500) {
    this.limit = limit;
  }

  /** `start` corre cuando le toca. Devuelve con qué ceder el turno (o dejar la fila); llamarla de más no hace nada. */
  take(start: () => void): () => void {
    let state: "waiting" | "mine" | "done" = "waiting";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      state = "mine";
      this.busy = true;
      timer = setTimeout(leave, this.limit);
      start();
    };
    const leave = () => {
      if (state === "done") return;
      const mine = state === "mine";
      state = "done";
      clearTimeout(timer);
      if (!mine) {
        this.line = this.line.filter((r) => r !== run);
        return;
      }
      this.busy = false;
      this.line.shift()?.();
    };
    if (this.busy) this.line.push(run);
    else run();
    return leave;
  }
}
