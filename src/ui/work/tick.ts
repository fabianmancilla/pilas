import { useEffect, useState } from "react";

const beats = new Set<() => void>();
let beat: ReturnType<typeof setInterval> | undefined;
/** Vuelve a pintar cada segundo mientras `on` (relojes de lo que corre). Un solo latido para todos: cambian juntos. */
export function useTick(on: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!on) return;
    const f = () => tick((n) => n + 1);
    beats.add(f);
    beat ??= setInterval(() => beats.forEach((b) => b()), 1000);
    return () => {
      beats.delete(f);
      if (beats.size) return;
      clearInterval(beat);
      beat = undefined;
    };
  }, [on]);
}
