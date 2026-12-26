/**
 * Turnos (F2.1): antes de cada llamada al modelo, y antes de usar el escritorio, el guardián pide
 * turno a Pilas. Rust (src-tauri/src/broker.rs) reparte entre TODOS los procesos: cupo por modelo
 * remoto, un modelo local a la vez y un dueño del escritorio.
 *
 * Protocolo (probado en bench/turnos): diálogo `input` titulado "pilas:turno" con
 * `{lease, resource, who}`; Rust responde "ok" cuando hay lugar (o un JSON `{ok:true, …}` con datos:
 * p. ej. quién cambió un archivo por última vez). Se suelta con el widget "pilas:turno"
 * `{release, why, change?}`. Los subagentes piden por la UI de la sesión principal.
 *
 * Consultas (`queryPilas`): diálogo `input` titulado "pilas:consulta" con `{kind, …}`; Rust
 * responde un JSON (p. ej. los cambios sin aceptar de otras tareas en un repositorio).
 *
 * Solo con PILAS_TURNS=1 (lo pone el pool de Pilas): sin él (smoke, bench, Pi a mano) nadie espera.
 */
import { randomUUID } from "node:crypto";

export const TURN_KEY = "pilas:turno";
export const QUERY_KEY = "pilas:consulta";

export type TurnUI = {
  input: (title: string, placeholder?: string, opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
  setWidget: (key: string, lines: string[] | undefined) => void;
};

/** El turno (`info`: lo que Pilas agrega al concederlo); `skip` = no hace falta esperar (sin
 *  repartidor); `aborted` = se canceló esperando. */
export type TurnResult = { lease: string; info?: Record<string, any> } | { skip: true } | { aborted: true };

const UI_KEY = Symbol.for("pilas.turns.ui");
const g = globalThis as Record<symbol, unknown>;

export const turnsEnabled = (env: NodeJS.ProcessEnv = process.env) => env.PILAS_TURNS === "1";

/** La cola de cambios por archivo (turnos `file:` y consultas) necesita un Pilas que la entienda: solo
 *  el pool que la trae pone PILAS_CHANGES_DIR. Uno anterior trataría la consulta como una pregunta al
 *  usuario (el motor se carga del repo aunque la Pilas abierta sea de antes). */
export const changesEnabled = (env: NodeJS.ProcessEnv = process.env) => turnsEnabled(env) && !!env.PILAS_CHANGES_DIR;

/** La sesión principal registra su UI (los subagentes no tienen). */
export function setTurnUI(ui: TurnUI | undefined) {
  g[UI_KEY] = ui;
}

const currentUI = () => g[UI_KEY] as TurnUI | undefined;

/** `model:zai/glm-5.4` o `local:lmstudio/qwen3` (lo que entiende broker.rs). */
export function modelResource(m: { provider: string; id: string }, local: boolean): string {
  return `${local ? "local" : "model"}:${m.provider}/${m.id}`;
}

export async function acquireTurn(resource: string, who: string, signal?: AbortSignal, ui: TurnUI | undefined = currentUI()): Promise<TurnResult> {
  if (!turnsEnabled() || !ui) return { skip: true };
  // Con el signal ya abortado Pi ni siquiera emitiría el pedido.
  if (signal?.aborted) return { aborted: true };
  const lease = randomUUID();
  const answer = await ui.input(TURN_KEY, JSON.stringify({ lease, resource, who }), { signal });
  if (answer === "ok") return { lease };
  if (answer?.startsWith("{")) {
    try {
      const info = JSON.parse(answer);
      if (info?.ok === true) return { lease, info };
    } catch {
      // respuesta rara: se trata como «no concedido» (abajo)
    }
  }
  // Pi no le avisa a Rust que el diálogo se cerró: sin esto el pedido quedaría en la fila.
  const aborted = signal?.aborted === true;
  ui.setWidget(TURN_KEY, [JSON.stringify({ release: lease, why: aborted ? "abandonado" : `respuesta ${answer ?? "vacía"}` })]);
  return aborted ? { aborted: true } : { skip: true };
}

/** Suelta el turno; `extra` viaja con la liberación (p. ej. `{change}`: lo que se escribió con él). */
export function releaseTurn(lease: string | undefined, why: string, ui: TurnUI | undefined = currentUI(), extra?: Record<string, unknown>) {
  if (lease) ui?.setWidget(TURN_KEY, [JSON.stringify({ release: lease, why, ...extra })]);
}

/** Pregunta algo a Pilas (`{kind, …}`). `undefined` sin Pilas, cancelado o respuesta rara. */
export async function queryPilas(query: Record<string, unknown>, signal?: AbortSignal, ui: TurnUI | undefined = currentUI()): Promise<any> {
  if (!changesEnabled() || !ui || signal?.aborted) return undefined;
  const answer = await ui.input(QUERY_KEY, JSON.stringify(query), { signal });
  try {
    return answer ? JSON.parse(answer) : undefined;
  } catch {
    return undefined;
  }
}
