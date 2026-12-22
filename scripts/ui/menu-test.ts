// El menú de conversaciones por proyecto (src/work/menu.ts): de quién es el turno, el orden y ⌘J.
// node scripts/ui/menu-test.ts
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const M = await import("../../src/work/menu.ts");

let bad = 0;
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(extra)}`}`);
};
const NOW = 1_800_000_000_000;
const MIN = 60_000;
const task = (id: string, projectId = "p1", updatedAt = NOW - 60 * MIN) => ({ id, title: id, projectId, updatedAt, status: "review" }) as any;
const run = (id: string, state: string, more: Record<string, unknown> = {}) => ({ id: `r-${id}`, state, startedAt: NOW - 30 * MIN, endedAt: null, planJson: null, ...more }) as any;
const agent = (more: Record<string, unknown> = {}) => ({ id: "a", kind: "agent", type: "Explore", description: "a", model: null, status: "running", startedAt: NOW - 9 * MIN, lastAt: NOW, now: null, tail: null, ...more }) as any;
const ctx = (more: Record<string, unknown> = {}) => ({ needs: new Map(), seenAt: () => NOW - 20 * MIN, background: {}, now: NOW, ...more }) as any;
const conv = (id: string, state: string | null, more = {}, c = {}) => M.convOf(task(id), state ? run(id, state, more) : null, ctx(c));

// En qué va
check("espera tu respuesta: tu turno", conv("a", "needs_you").st === "turn" && conv("a", "needs_you").what === "tu turno");
check("el avance es del plan; sin plan, no se inventa", conv("a", "working", { planJson: JSON.stringify({ steps: ["1", "2", "3", "4"], done: 1 }) }).k === 0.25 && conv("a", "working").k === null && conv("a", "needs_you").k === null);
check("un permiso pendiente también, aunque la ejecución diga que trabaja", conv("a", "working", {}, { needs: new Map([["a", "permission"]]) }).st === "turn");
check("falló", conv("a", "failed").st === "fail" && conv("a", "review", {}, { needs: new Map([["a", "failure"]]) }).st === "fail");
const plan = JSON.stringify({ steps: ["1", "2", "3"], done: 1 });
check("trabaja: dice en qué paso va", conv("a", "working", { planJson: plan }).what === "paso 2 de 3", conv("a", "working", { planJson: plan }).what);
check("sin plan, o con uno ilegible: trabajando", conv("a", "working").what === "trabajando" && conv("a", "working", { planJson: "{" }).what === "trabajando");
check("en cola no es trabajando", conv("a", "queued").st === "queue");
check("entregó y no la has visto", conv("a", "review", { endedAt: NOW - 5 * MIN }).st === "new");
check("ya la viste: nada pendiente", conv("a", "review", { endedAt: NOW - 25 * MIN }).st === "idle" && conv("a", "review", { endedAt: NOW - 25 * MIN }).what === null);

// Lo que corre de fondo
const alive = conv("a", "review", { endedAt: NOW - 25 * MIN }, { background: { "r-a": [agent(), agent({ id: "b" })] } });
check("entregó pero dejó dos corriendo: sigue como trabajando", alive.st === "work" && alive.what === "2 en marcha", alive.what);
const quiet = conv("a", "working", { planJson: plan }, { background: { "r-a": [agent({ lastAt: NOW - 6 * MIN })] } });
check("un callado se dice después del paso", quiet.quiet && quiet.what === "paso 2 de 3 · 1 sin novedad", quiet.what);
check("si la tarea espera tu respuesta, sus subagentes no cuentan como callados", !conv("a", "needs_you", {}, { background: { "r-a": [agent({ lastAt: NOW - 6 * MIN })] } }).quiet);

// Orden
const st = (id: string, s: string, at: number) => ({ task: task(id), run: null, st: s, what: null, extra: null, quiet: false, at }) as any;
const ids = (l: any[]) => l.map((c) => c.task.id).join();
const list = [st("vista", "idle", NOW), st("cola", "queue", NOW), st("trabaja", "work", NOW - MIN), st("entregó", "new", NOW), st("falla", "fail", NOW - 9 * MIN), st("turno", "turn", NOW - 2 * MIN)];
check("lo pendiente arriba: tu turno y fallas, trabajando, en cola, entregó, vistas", ids(M.sortConvs(list)) === "turno,falla,trabaja,cola,entregó,vista", ids(M.sortConvs(list)));
const many = M.sortConvs([...list, st("v2", "idle", NOW - MIN), st("v3", "idle", NOW - 2 * MIN)]);
check("todo lo pendiente se ve aunque pase de tres", M.visibleConvs(many, false, null).shown.length === 5 && M.visibleConvs(many, false, null).more === 3, M.visibleConvs(many, false, null));
const idle = ["a", "b", "c", "d", "e"].map((id, i) => st(id, "idle", NOW - i * MIN));
check("sin nada pendiente, tres y «2 más»", ids(M.visibleConvs(idle, false, null).shown) === "a,b,c" && M.visibleConvs(idle, false, null).more === 2);
check("la abierta se ve aunque sea la última", ids(M.visibleConvs(idle, false, "e").shown) === "a,b,c,e" && M.visibleConvs(idle, false, "e").more === 1);
const next = [idle[2], idle[0], st("nueva", "turn", NOW)];
check("con el cursor encima nadie cambia de lugar; lo nuevo va al final", ids(M.steadyConvs(["a", "b", "c"], next, true)) === "a,c,nueva", ids(M.steadyConvs(["a", "b", "c"], next, true)));
check("al salir, el orden de verdad", ids(M.steadyConvs(["a", "b", "c"], next, false)) === "c,a,nueva");
const groups = M.menuGroups([{ id: "general" }, { id: "p1" }] as any, [st("x", "idle", NOW)], "general");
check("General al final y los proyectos vacíos también salen", groups.map((g: any) => g.project.id).join() === "p1,general" && groups[1].convs.length === 0);

// ⌘J: la siguiente que te espera
const g = [{ project: { id: "p1" }, convs: M.sortConvs(list) }, { project: { id: "p2" }, convs: [st("otra", "turn", NOW)] }] as any;
const j = (from: string | null) => M.nextWaiting(g, from)?.task.id ?? null;
check("⌘J recorre las que esperan y da la vuelta", j(null) === "turno" && j("turno") === "falla" && j("falla") === "otra" && j("otra") === "turno", [j(null), j("turno"), j("falla"), j("otra")]);
check("si la única que espera es la abierta, no hay a dónde ir", M.nextWaiting([{ project: {}, convs: [st("sola", "turn", NOW)] }] as any, "sola") === null);

if (bad) process.exit(1);
