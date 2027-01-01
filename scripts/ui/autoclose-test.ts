// Cerrar solas las conversaciones quietas (src/work/autoclose.ts).
// node scripts/ui/autoclose-test.ts
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { closedText, quietOnes, readDays } = await import("../../src/work/autoclose.ts");
type Conv = import("../../src/work/menu.ts").Conv;

let bad = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(got)}`}`);
};
const DAY = 86_400_000;
const now = 100 * DAY;
const conv = (id: string, days: number, p: { st?: Conv["st"]; status?: string; state?: string; extra?: string } = {}) =>
  ({ task: { id, title: id, status: p.status ?? "review" }, run: { id: `r-${id}`, state: p.state ?? "review" }, st: p.st ?? "idle", what: null, extra: p.extra ?? null, quiet: false, k: null, at: now - days * DAY }) as unknown as Conv;
const ids = (convs: Conv[], days = 7, seen: Record<string, number> = {}, open: string[] = []) => quietOnes(convs, days, now, (id) => seen[id] ?? 0, new Set(open)).map((c) => c.task.id);

check("solo la que pasó el plazo", ids([conv("a", 8), conv("b", 6)]), ["a"]);
check("la que te espera, falló, trabaja o no has visto, no", ids((["turn", "fail", "work", "queue", "new"] as const).map((st) => conv(st, 60, { st }))), []);
check("con algo de fondo tampoco", ids([conv("a", 60, { extra: "1 en marcha" })]), []);
check("detenida sí; una que nunca corrió no", ids([conv("a", 60, { state: "stopped" }), conv("b", 60, { state: "queued" }), conv("c", 60, { status: "doing" })]), ["a"]);
check("abrirla hace poco cuenta", ids([conv("a", 60)], 7, { a: now - 2 * DAY }), []);
check("la que tienes a la vista no se cierra", ids([conv("a", 60)], 7, {}, ["a"]), []);
check("«Nunca»", ids([conv("a", 600)], 0), []);
check("el ajuste: sin elegir, 7; «0» es nunca; algo raro, 7", [readDays(null), readDays("0"), readDays("30"), readDays("x")], [7, 0, 30, 7]);
check("el aviso", [closedText(["Arreglar typo"], 7), closedText(["a", "b"], 14)], ["Cerré «Arreglar typo»: 7 días sin moverse.", "Cerré 2 conversaciones con más de 14 días sin moverse. Siguen en Cerradas."]);

if (bad) process.exit(1);
