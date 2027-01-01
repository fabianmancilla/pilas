/** Cierra solas las quietas (autoclose.ts): un rato después de abrir Pilas y luego cada tanto. */
import { useEffect, useRef } from "react";
import { notify } from "../ui/toast";
import { getSetting, runAccept, runReopen, type Run } from "./api";
import { AUTOCLOSE_KEY, closedText, quietOnes, readDays } from "./autoclose";
import type { Conv } from "./menu";
import { seenAt } from "./seen";
import { noteRun } from "./store";

const FIRST = 6_000;
const EVERY = 10 * 60_000;

export function useAutoClose(convs: Conv[], ready: boolean, open: (string | null)[]) {
  const now = useRef({ convs, open });
  now.current = { convs, open };
  useEffect(() => {
    if (!ready) return;
    let busy = false;
    const go = async () => {
      if (busy || !document.hasFocus()) return;
      busy = true;
      try {
        const days = readDays(await getSetting(AUTOCLOSE_KEY));
        const closed: { run: Run; title: string; position: number }[] = [];
        for (const c of quietOnes(now.current.convs, days, Date.now(), seenAt, new Set(now.current.open.filter((x): x is string => !!x)))) {
          // Si una no se deja cerrar (empezó a moverse), las demás sí.
          const r = await runAccept(c.run!.id).catch(() => null);
          if (!r) continue;
          noteRun(r.run, r.task);
          closed.push({ run: r.run, title: r.task.title, position: c.task.position });
        }
        if (!closed.length) return;
        notify(closedText(closed.map((c) => c.title), days), {
          ms: 15_000,
          undo: () =>
            void (async () => {
              const failed: string[] = [];
              for (const c of closed) await runReopen(c.run.id, c.position).then((r) => noteRun(r.run, r.task), (e) => failed.push(`«${c.title}»: ${e}`));
              if (failed.length) notify(`No se pudo reabrir ${failed.join(" · ")}`, { tone: "error" });
            })(),
        });
      } catch {
        /* sin ajustes legibles no se cierra nada */
      } finally {
        busy = false;
      }
    };
    const first = setTimeout(() => void go(), FIRST);
    const again = setInterval(() => void go(), EVERY);
    return () => {
      clearTimeout(first);
      clearInterval(again);
    };
  }, [ready]);
}
