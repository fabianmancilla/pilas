/**
 * El banco, al pie del menú: los lugares para tareas a la vez (Ajustes › Pilas), cuáles están ocupados y
 * cuánto llevan. Cuenta tareas, no subagentes (esos van en «En marcha»), y vale igual para Claude Code y GLM.
 */
import type { CSSProperties } from "react";
import { navigate } from "../nav";
import { kbd } from "../ui/keys";
import { useTick } from "../ui/work/tick";
import { clock } from "../ui/work/time";
import { countRunning } from "../work/running";
import { turnsTitle, useWork, waitingTurns } from "../work/store";
import type { Conv } from "../work/menu";

const BUSY = new Set(["starting", "working", "waiting", "needs_you"]);

/** Lo que lleva, en lo que cabe en un lugar: «12 min», «3 h». Completo, al pasar el cursor. */
const short = (ms: number) => (ms < 3_600_000 ? `${Math.max(1, Math.floor(ms / 60_000))} min` : `${Math.floor(ms / 3_600_000)} h`);

/** Cuántos subagentes callados hay en total (se dice aquí aunque no estés en su tarea). */
function useQuietCount(): number {
  const runs = useWork((s) => s.runs);
  const background = useWork((s) => s.background);
  useTick(Object.keys(background).length > 0);
  const now = Date.now();
  return Object.entries(background).reduce((n, [id, items]) => n + countRunning(items, now, runs[id]?.run.state === "needs_you").quiet, 0);
}

export function Bank({ convs, open, onOpen, onNext }: { convs: Conv[]; /** «En marcha» abierta. */ open: boolean; onOpen: () => void; /** Ir a la siguiente que te espera. */ onNext: () => void }) {
  const pool = useWork((s) => s.pool);
  const quiet = useQuietCount();
  const busy = convs.filter((c) => c.run && BUSY.has(c.run.state)).sort((a, b) => (a.run!.startedAt ?? 0) - (b.run!.startedAt ?? 0));
  // La misma cuenta que «Tu turno» en Inicio y en el menú.
  const waiting = useWork((s) => s.inbox.filter((i) => i.kind !== "review" && !i.resolvedAt).length);
  const turns = waitingTurns(pool.turns);
  useTick(busy.length > 0);
  const now = Date.now();
  // Más ocupados que lugares pasa un instante al bajar el límite en Ajustes: se ven todos.
  const slots = Array.from({ length: Math.max(pool.maxActive, busy.length) }, (_, i) => busy[i] ?? null);
  const text = [`${pool.active} de ${pool.maxActive} tareas`, pool.queued > 0 && `${pool.queued} en cola`].filter(Boolean).join(" · ");
  return (
    <div className={`bank${quiet > 0 ? " is-quiet" : ""}`}>
      <div className="bank-slots">
        {slots.map((c, i) => {
          // Ocupado, pero su tarea aún no llega a esta ventana (un instante al abrir).
          if (!c) return <span key={i} className={`bank-slot${i < pool.active ? " is-on is-open" : ""}`}><i aria-hidden="true" /><span>{i < pool.active ? "en uso" : "libre"}</span></span>;
          const ms = now - (c.run!.startedAt ?? c.run!.createdAt);
          const ask = c.st === "turn" || c.st === "fail";
          return (
            <button key={c.task.id} type="button" className={`bank-slot is-on${ask || c.quiet ? " is-ask" : c.k == null ? " is-open" : ""}`} style={c.k == null ? undefined : ({ "--k": Math.max(0.08, c.k) } as CSSProperties)} title={`${c.task.title}\n${c.what ?? "trabajando"} · ${clock(ms)}`} aria-label={`${c.task.title}: ${c.what ?? "trabajando"}`} onClick={() => navigate({ kind: "task", id: c.task.id })}>
              <i aria-hidden="true" />
              <span>{short(ms)}</span>
            </button>
          );
        })}
      </div>
      <div className="bank-cap">
        <button
          type="button"
          className="pool-meter"
          aria-expanded={open}
          onClick={onOpen}
          title={["Ver todo lo que corre y detenerlo", `Hasta ${pool.maxActive} tareas trabajando a la vez (Ajustes)`, turns > 0 && `${turns} esperando turno`, turnsTitle(pool.turns)].filter(Boolean).join("\n")}
        >
          <span className="full">{text}</span>
          <span className="mini" aria-hidden="true">
            {pool.active}/{pool.maxActive}
          </span>
        </button>
        {quiet > 0 && (
          <button type="button" className="bank-warn" onClick={onOpen} title={quiet === 1 ? "Un subagente lleva rato sin señales" : `${quiet} subagentes llevan rato sin señales`}>
            {quiet} sin novedad
          </button>
        )}
        {waiting > 0 && (
          <button type="button" className="bank-warn is-next" onClick={onNext} title={`Ir a la siguiente que te espera (${kbd("Ctrl J")})`}>
            {waiting} te {waiting === 1 ? "espera" : "esperan"}
          </button>
        )}
      </div>
    </div>
  );
}
