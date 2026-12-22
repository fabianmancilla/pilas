// La carga de una conversación y seguir en una nueva (src/work/load.ts, src/pi/store.ts).
// node scripts/ui/carga-test.ts
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { HANDOFF_ASK, handoffMessage, handoffOf, loadFrom, loadOf, tokensText, windowFrom } = await import("../../src/work/load.ts");
const { initialState, reducer } = await import("../../src/pi/store.ts");

let bad = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(extra)}`}`);
};
const said = (usage: object, more = {}) => ({ role: "assistant", content: [{ type: "text", text: "x" }], stopReason: "stop", usage, ...more });

check("lo que leyó, con caché, más lo que escribió", loadOf(said({ input: 2, cacheRead: 800_000, cacheWrite: 29_000, output: 521 }))?.tokens === 829_523);
check("un error sin consumo no la borra", loadFrom([said({ input: 100 }), said({}, { stopReason: "error" })])?.tokens === 100);
check("lo tuyo y los resultados no cuentan", loadOf({ role: "user", usage: { input: 5 } }) === null);
check("con Codex no se inventa", loadOf(said({ input: 9_000_000 }, { provider: "codex-cli" })) === null);
const l = loadFrom([said({ input: 10, contextWindow: 200_000 }), said({ input: 20, contextWindow: 1_000_000 }), said({ input: 30 })]);
check("si un turno no dice el tope, vale el último que se supo", l?.tokens === 30 && l?.window === 1_000_000, l);
check("el catálogo dice cuánto cabe", windowFrom("1M") === 1_000_000 && windowFrom("272K") === 272_000 && windowFrom("1.5M") === 1_500_000 && windowFrom("") === null && windowFrom(undefined) === null);
check("en palabras", [999, 1000, 829_523, 999_400, 999_600, 1_240_000, 2_000_000].map(tokensText).join("|") === "999|1 mil|830 mil|999 mil|1 millón|1.2 millones|2 millones", [999, 1000, 829_523, 999_400, 999_600, 1_240_000, 2_000_000].map(tokensText));

// En vivo: la tienda.
const ev = (data: unknown) => ({ type: "bridge" as const, ev: { kind: "event" as const, data: data as never } });
let st = reducer(initialState, { type: "hydrate", messages: [said({ input: 5, cacheRead: 967_000, contextWindow: 1_000_000 })] } as any);
check("al abrir una guardada ya se sabe", st.load?.tokens === 967_005 && st.load?.window === 1_000_000, st.load);
st = reducer(st, ev({ type: "compaction_start", reason: "auto" }));
st = reducer(st, ev({ type: "compaction_end", reason: "auto", aborted: false, result: { tokensBefore: 967_005, tokensAfter: 177_000 } }));
const notes = st.items.filter((x: any) => x.kind === "notice") as any[];
check("resumió lo anterior: lo dice una vez, con el antes y el después", notes.length === 1 && notes[0].text === "Se llenó: resumió lo anterior para seguir (iba en 967 mil, quedó en 177 mil).", notes);
check("y la carga baja", st.load?.tokens === 177_000 && st.load?.window === 1_000_000, st.load);
const pi = reducer(st, ev({ type: "compaction_end", reason: "threshold", aborted: false, result: { tokensBefore: 200_000 } }));
check("si el motor no dice cuánto quedó, no se inventa", pi.load === null, pi.load);
check("si se canceló, nada cambia", reducer(st, ev({ type: "compaction_end", reason: "manual", aborted: true })).load === st.load);
check("otra conversación empieza vacía", reducer(st, { type: "clear" } as any).load === null);

// El resumen para seguir en otra.
const user = (text: string) => ({ kind: "user", id: "u", text, at: 1 }) as any;
const pilas = (text: string, more = {}) => ({ kind: "assistant", id: "a", at: 1, text, thinking: "", streaming: false, ...more }) as any;
check("lo que contesta a eso es el resumen", handoffOf([user("hola"), pilas("x"), user(HANDOFF_ASK), pilas("Falta A."), pilas("Rama b.")]) === "Falta A.\n\nRama b.");
check("mientras lo escribe, o si falló, no", handoffOf([user(HANDOFF_ASK), pilas("Fal", { streaming: true })]) === null && handoffOf([user(HANDOFF_ASK), pilas("", { error: "x" })]) === null && handoffOf([user(HANDOFF_ASK)]) === null);
check("si seguiste hablando aquí, tampoco", handoffOf([user(HANDOFF_ASK), pilas("Falta A."), user("mejor sigue aquí"), pilas("va")]) === null);
check("la nueva recibe el resumen entero y la orden de comprobarlo", handoffMessage("Falta A.").includes("\n\nFalta A.\n\n") && /Compruébalo/.test(handoffMessage("x")));

if (bad) process.exit(1);
