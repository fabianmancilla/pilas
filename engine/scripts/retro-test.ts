// Retrospectiva sin modelo (F2.4 y F2.10): retro-core con un `complete` falso sobre una memoria temporal.
// Uso: node engine/scripts/retro-test.ts
// Verifica: digest/omitidas (subagente, pocos turnos), episodio + lección + calificación en la
// memoria, «al día» si la sesión no cambió, el reclamo entre procesos (uno solo a la vez, caduca),
// que otro proceso ve las notas nuevas de inmediato (vectores leídos de la base), y §24: una larga se lee
// completa y por partes, sigue donde se quedó, solo repasa lo nuevo, y lo que falla queda anotado; y §25: una
// lección que se parece a otra no nace repetida.
import { appendFileSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Embedder } from "../lib/embedder.ts";
import { MemoryStore } from "../lib/memory-store.ts";
import { frictionsOf } from "../lib/friction.ts";
import { areDistinct } from "../lib/memory-tidy.ts";
import { cuts, digest, needsRetro, PART_CHARS, readSessionFile, retroSessionFile, type Complete } from "../lib/retro-core.ts";
import { SkillStore } from "../lib/skills-store.ts";
import { fakeEmbedder } from "./fixtures/fake-embedder.ts";

const dir = join(tmpdir(), `pilas-retro-test-${process.pid}`);
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, "skills"), { recursive: true });
const project = join(dir, "repo");
mkdirSync(join(project, ".git"), { recursive: true });

let failed = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}`);
  if (!ok) failed++;
};

const embedder = new Embedder();
const store = new MemoryStore(join(dir, "memory.db"), embedder);
const skills = new SkillStore(join(dir, "skills"));

// Una nota que la sesión "usó" (pilas-recall) y que la retrospectiva calificará.
const used = await store.save({ text: "Para compilar Pilas en pruebas usa cargo build --target-dir target/prueba.", kind: "lesson", scope: "global", project: null, source: "test", force: true });

const line = (o: unknown) => JSON.stringify(o);
function session(name: string, opts: { turns: number; subagent?: boolean }) {
  const f = join(dir, `${name}.jsonl`);
  const rows: unknown[] = [{ type: "session", cwd: project, ...(opts.subagent ? { parentSession: "x" } : {}) }];
  for (let i = 0; i < opts.turns; i++) {
    rows.push({ type: "message", message: { role: "user", content: `Paso ${i + 1}: arregla la prueba del pool` } });
    rows.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Listo." }, { type: "toolCall", name: "bash", arguments: { command: "cargo test" } }] } });
  }
  rows.push({ type: "custom", customType: "pilas-friction", data: { kind: "error_herramienta", detail: "bash cargo test → database is locked" } });
  rows.push({ type: "custom", customType: "pilas-recall", data: { ids: [used.note.id] } });
  writeFileSync(f, rows.map(line).join("\n") + "\n");
  return f;
}

let calls = 0;
let lastPrompt = "";
const complete: Complete = async (_system, prompt) => {
  calls++;
  lastPrompt = prompt;
  if (calls === 1) check(prompt.includes("FRICCIÓN error_herramienta") && prompt.includes(used.note.id), "el prompt lleva la fricción y la nota usada");
  return {
    model: "falso/m1",
    text: JSON.stringify({
      episode: "Se pidió arreglar la prueba del pool; se arregló el candado de la memoria. Queda medir la RAM.",
      lessons: [{ text: "Varios procesos Pi abriendo memory.db a la vez daban «database is locked»: se arregla con busy_timeout en la apertura y la migración en BEGIN IMMEDIATE.", scope: "project", replaces: null, evidence: "fricción" }],
      feedback: [{ id: used.note.id, verdict: "useful", fix: null }],
      skill_candidates: [],
    }),
  };
};
const deps = { store, skills, complete, model: "falso/m1" };

// 1. Omitidas: subagente y pocos turnos (sin llamar al modelo).
const sub = session("sub", { turns: 3, subagent: true });
const short = session("corta", { turns: 1 });
check((await retroSessionFile(deps, sub, "a")).status === "omitida", "sesión de subagente: omitida");
check((await retroSessionFile(deps, short, "a")).status === "omitida", "sesión de 1 turno: omitida");
check(calls === 0, "las omitidas no llaman al modelo");
check(digest([]).userTurns === 0, "digest vacío");

// 2. La de verdad: episodio, lección y calificación.
const real = session("real", { turns: 3 });
await embedder.ready(30_000);
const r = await retroSessionFile(deps, real, "a");
check(r.status === "hecha" && calls === 1, `retrospectiva hecha (${r.status}${r.reason ? `: ${r.reason}` : ""})`);
const ep = store.findBySource(real, "episode");
check(!!ep && ep.project === project && ep.scope === "project", "el episodio quedó en el proyecto, con la sesión como fuente");
check(r.outcome?.lessons.length === 1 && r.outcome.lessons[0].status === "saved", "una lección nueva");
check(store.get(used.note.id)!.helpful === 1, "la nota usada quedó calificada como útil");

// 3. Sin cambios en la sesión: al día (no se repite).
check((await retroSessionFile(deps, real, "b")).status === "al día", "otra vez sin cambios: al día");
check(calls === 1, "no se volvió a llamar al modelo");
// La sesión siguió (un turno más, 2 min después): toca otra vez, y el episodio se actualiza (no se duplica).
appendFileSync(real, `${line({ type: "message", message: { role: "user", content: "Ahora mide la RAM" } })}\n`);
const later = new Date(Date.now() + 120_000);
utimesSync(real, later, later);
check(needsRetro(store, real), "la sesión siguió: necesita retrospectiva");

// 4. Reclamo: si otro proceso la tiene, «ocupada»; caduca a los 15 min; el dueño la puede retomar.
check(store.claimRetro(real, "otro"), "otro proceso toma el reclamo");
check((await retroSessionFile(deps, real, "b")).status === "ocupada", "con el reclamo de otro: ocupada");
check(!store.claimRetro(real, "b"), "no se puede tomar el reclamo de otro");
check(store.claimRetro(real, "otro"), "el dueño puede volver a tomarlo");
// Con TTL 0 caduca lo anterior a «ahora»: en una máquina rápida los dos reclamos caen en el mismo milisegundo.
await new Promise((r) => setTimeout(r, 5));
check(store.claimRetro(real, "b", 0), "un reclamo viejo (de un proceso que murió) se puede retomar");
store.releaseRetro(real, "b");
const again = await retroSessionFile(deps, real, "b");
check(again.status === "hecha" && calls === 2, "liberado: se hace");
const episodes = (store.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE kind = 'episode' AND source = ?").get(real) as any).n;
check(episodes === 1, `un solo episodio por sesión (${episodes})`);
check(again.outcome?.lessons.length === 1 && store.get(again.outcome.lessons[0].id!)!.useful === 0, "la misma lección en la misma conversación: ni se duplica ni cuenta como confirmada");
const shown = lastPrompt.slice(lastPrompt.indexOf("SESIÓN:"));
check(shown.includes("Ahora mide la RAM") && !shown.includes("Paso 1") && lastPrompt.includes("RESUMEN HASTA AQUÍ"), "solo se repasa lo nuevo, con el resumen de lo de antes");
check(store.get(used.note.id)!.useful === 1, "la nota ya calificada no se califica otra vez");

// 5. Otro proceso (otra instancia sobre la misma base) ve la lección con su vector: la encuentra.
const other = new MemoryStore(join(dir, "memory.db"), embedder);
const late = await store.save({ text: "El servicio de embeddings compartido escucha solo en 127.0.0.1 y exige el token de Pilas.", kind: "fact", scope: "global", project: null, source: "test" });
const hits = await other.search("¿en qué dirección escucha el servicio de embeddings?", { project: null, kinds: ["fact"], limit: 3 });
check(hits[0]?.id === late.note.id, "una nota guardada por otro proceso se encuentra");
check((other as any).vectors.has(late.note.id), "…con su vector leído de la base (no solo por palabras)");

// 6. Una larga: se lee completa, por partes que empiezan en un mensaje tuyo, y cada cosa una sola vez.
const TURNS = 60;
const chunk = Math.ceil((PART_CHARS * 2.6) / TURNS / 1500);
const long = join(dir, "larga.jsonl");
const rows: any[] = [{ type: "session", id: "s0", cwd: project }];
for (let i = 1; i <= TURNS; i++) {
  rows.push({ type: "message", id: `u${i}`, message: { role: "user", content: `Turno-${i}: ${"detalle del pedido ".repeat(90)}` } });
  for (let k = 0; k < chunk; k++) rows.push({ type: "message", id: `a${i}-${k}`, message: { role: "assistant", content: [{ type: "text", text: `Respuesta ${i}. ${"avance ".repeat(120)}` }, { type: "toolCall", id: `t${i}-${k}`, name: "bash", arguments: { command: "npm test" } }] } });
  if (i % 20 === 1) rows.push({ type: "custom", id: `r${i}`, customType: "pilas-recall", data: { ids: [used.note.id] } });
}
writeFileSync(long, rows.map(line).join("\n") + "\n");
const ends = cuts(rows);
check(ends.length >= 2 && ends[ends.length - 1] === rows.length && ends.slice(0, -1).every((e) => rows[e].message?.role === "user"), `partes que empiezan en un mensaje tuyo (${ends.length})`);
const prompts: string[] = [];
let failAt = 2;
const byParts: Complete = async (_s, prompt) => {
  if (prompts.length + 1 === failAt) throw new Error("429 rate limit");
  prompts.push(prompt.slice(prompt.indexOf("\n\nSESIÓN")));
  return { model: "falso/m1", text: JSON.stringify({ episode: `Resumen hasta la parte ${prompts.length}.`, lessons: [], feedback: [{ id: used.note.id, verdict: "useful" }], skill_candidates: [{ name: `skill-${prompts.length}`, why: "se repite" }] }) };
};
const partDeps = { ...deps, complete: byParts };
const before = store.get(used.note.id)!.useful;
const cut = await retroSessionFile(partDeps, long, "a");
check(cut.status === "error" && store.retroFailures().some((f) => f.sessionFile === long && f.tries === 1 && f.error.includes("429")), "si falla, queda anotado con su motivo");
check((store.retro(long)?.result as any)?.more === true && needsRetro(store, long), "lo ya leído queda guardado y sigue pendiente");
await retroSessionFile(partDeps, long, "a");
check(store.retroFailures()[0]?.tries === 2, "otro intento fallido: cuenta 2");
failAt = 0;
const slice = await retroSessionFile(partDeps, long, "a", { budgetMs: -1 });
check(ends.length === 2 ? slice.status === "hecha" : slice.status === "sigue" && prompts.length === 2, `se acabó su tiempo: sigue la próxima vez (${slice.status})`);
const rest = await retroSessionFile(partDeps, long, "a");
check(rest.status === "hecha" || ends.length === 2, "termina las que faltaban");
const heard = prompts.join("\n");
check(Array.from({ length: TURNS }, (_, i) => heard.split(`Turno-${i + 1}:`).length - 1).every((n) => n === 1), "leyó todos los mensajes, cada uno una sola vez, aunque falló a la mitad");
// Al retomar se vuelve a repartir lo que falta: puede salir una parte más, nunca otra vez lo ya leído.
check(prompts.length <= ends.length + 1, `una llamada por parte (${prompts.length} de ${ends.length})`);
check(store.retroFailures().length === 0 && !needsRetro(store, long), "al salir se quita el fallo y queda al día");
check(store.get(used.note.id)!.useful === before + 1, "la nota que salió en varias partes se califica una vez");
check((store.retro(long)?.result as any).skills.length <= 2 && store.findBySource(long, "episode")!.text === `Resumen hasta la parte ${prompts.length}.`, "un resumen de toda la conversación y a lo más 2 skills propuestos");

// 7. El modelo contesta algo que no es JSON: se le pregunta una vez más.
let bad = 0;
const odd = session("rara", { turns: 2 });
const r7 = await retroSessionFile({ ...deps, complete: async () => ({ model: "falso/m1", text: bad++ ? '{"episode":"Quedó."}' : "Claro, aquí va:" }) }, odd, "a");
check(r7.status === "hecha" && bad === 2, `respuesta rota: se pregunta otra vez (${r7.status})`);

// 8. De antes de leer por partes: la corta solo se marca; la larga se vuelve a leer completa.
const legacy = (f: string) => store.saveRetro({ sessionFile: f, at: Date.now(), model: "falso/m1", result: { lessons: [], feedback: [], skills: [] } });
const asked = calls;
legacy(odd);
check(needsRetro(store, odd) && (await retroSessionFile(deps, odd, "a")).status === "al día" && calls === asked && !needsRetro(store, odd), "corta: ya se había leído completa, no llama al modelo");
legacy(long);
prompts.length = 0;
await retroSessionFile(partDeps, long, "a");
check(prompts.length === ends.length, "larga: se lee completa");

// 9. Quien tenía el reclamo ya no existe (Pilas se cerró a media retrospectiva): no se esperan los 15 min.
check(store.claimRetro(odd, "pilas-999999999") && store.claimRetro(odd, "b"), "reclamo de un proceso muerto: se retoma ya");
store.releaseRetro(odd, "b");
check(store.claimRetro(odd, `pilas-${process.pid}`) && !store.claimRetro(odd, "b"), "reclamo de un proceso vivo: se respeta");

// 10. Con Claude Code o Codex, de antes de que anotaran sus errores: salen de las herramientas que fallaron.
const toolRows = [
  { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "x1", name: "bash", arguments: { command: "psql -c x" } }] } },
  { type: "message", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "toolResult", toolCallId: "x1", toolName: "bash", isError: true, content: [{ type: "text", text: "psql: error: Connection refused" }] } },
  { type: "message", message: { role: "toolResult", toolCallId: "x2", toolName: "bash", isError: true, content: [{ type: "text", text: "(interrumpido)" }], timestamp: 5 } },
  { type: "message", message: { role: "toolResult", toolCallId: "x3", toolName: "bash", isError: true, content: [{ type: "text", text: "The user doesn't want to proceed with this tool use. The tool use was rejected" }], timestamp: 6 } },
];
const f10 = frictionsOf(toolRows);
check(f10.length === 1 && f10[0].at === Date.parse("2026-12-01T10:00:00.000Z") && f10[0].detail.startsWith('bash {"command":"psql -c x"} → psql: error'), "errores sacados de la conversación (sin contar lo que tú detuviste)");
check(frictionsOf([...toolRows, { type: "custom", customType: "pilas-friction", data: { kind: "error_herramienta", detail: "y", at: 9 } }]).length === 1, "si ya los anota, no se cuentan dos veces");
check(readSessionFile(long).entries.length === rows.length, "la sesión no se toca");

// 11. Nace una lección que se parece a otra (§25): se decide aquí si es la misma, si la corrige o si es distinta.
// Con el modelo falso de palabras: con el de verdad estas frases son casi iguales (≥ 0.90) y no hay qué decidir.
const nest = new MemoryStore(join(dir, "nace.db"), fakeEmbedder());
const say = (tail: string) => `Para publicar la tienda usa vercel deploy prod desde main revisa variables entorno antes subir cambios ${tail}`;
const seed = async (tail: string, extra: Record<string, unknown> = {}) => (await nest.save({ text: say(tail), kind: "lesson", scope: "project", project, source: "otra.jsonl", origin: "retro", force: true, ...extra } as any)).note.id;
let verdict: "same" | "corrects" | "distinct" | "error" = "same";
let judged = 0;
const judge: Complete = async (_s, prompt) => {
  judged++;
  if (verdict === "error") throw new Error("sin conexión");
  const ids = [...prompt.matchAll(/^- \[(\w+)\]/gm)].map((m) => m[1]);
  return { model: "falso/grande", text: JSON.stringify({ groups: verdict === "distinct" ? [] : [{ ids, relation: verdict, text: "La que debe quedar, con lo de las dos." }] }) };
};
const born = async (name: string, lesson: Record<string, unknown>) => {
  const f = session(name, { turns: 2 });
  const r = await retroSessionFile({ ...deps, store: nest, judge, complete: async () => ({ model: "falso/m1", text: JSON.stringify({ episode: "Quedó.", lessons: [{ scope: "project", evidence: "se vio", ...lesson }] }) }) }, f, "a");
  return r.outcome!.lessons[0];
};
const alive = () => nest.all().filter((n) => n.kind === "lesson" && n.text.startsWith("Para publicar la tienda")).length;
const first = await seed("grandes viernes");
let n0 = alive();
const same = await born("nace-1", { text: say("urgentes lunes") });
check(judged === 1 && same.id === first && alive() === n0 && nest.get(first)!.text === say("grandes viernes") && nest.get(first)!.useful === 1, "la misma, de otra conversación: no nace otra, la que está no cambia y cuenta como confirmada");
verdict = "corrects";
const fixed = await born("nace-2", { text: say("urgentes martes") });
check(fixed.id === first && fixed.status === "updated" && nest.get(first)!.text.startsWith("La que debe quedar"), "una que corrige a la otra: queda una sola, corregida");
const second = await seed("grandes jueves");
verdict = "distinct";
n0 = alive();
const apart = await born("nace-3", { text: say("chicos sábado") });
check(apart.id !== second && alive() === n0 + 1 && areDistinct(nest, nest.get(second)!, nest.get(apart.id!)!), "distintas: se guardan las dos y no se vuelve a preguntar");
nest.archive([second, apart.id!]);
const yours = await seed("grandes domingo", { origin: "user" });
judged = 0;
verdict = "corrects";
const beside = await born("nace-4", { text: say("urgentes domingos") });
check(judged === 0 && beside.id !== yours && nest.get(yours)!.text === say("grandes domingo"), "lo que enseñaste tú no se toca: entra aparte y se te propone después");
nest.archive([yours, beside.id!]);
const third = await seed("grandes enero");
verdict = "error";
const kept = await born("nace-5", { text: say("urgentes febrero") });
check(kept.status === "saved" && kept.id !== third, "si el modelo no contesta, no se pierde la lección");

nest.archive([third, kept.id!]);

// Corregir no puede vaciar una nota que ya sirve, ni apagarla.
const rich = await seed("grandes marzo", { text: "La causa es el almacén de ~/Library/pnpm/store/v10: borrar node_modules/.pnpm no libera nada; se arregla con --prune-store en scripts/limpiar.mjs." });
verdict = "corrects";
judged = 0;
const emptied = await born("nace-7", { text: "Lo del almacén ya quedó implementado.", replaces: rich });
check(judged >= 1 && emptied.id === rich && nest.get(rich)!.text.startsWith("La que debe quedar"), "una corrección que pierde varios nombres se decide con las dos a la vista");
verdict = "distinct";
const rich2 = await seed("grandes abril", { text: "La causa es el almacén de ~/Library/yarn/store/v7: borrar node_modules/.yarn no libera nada; se arregla con --prune-cache en scripts/vaciar.mjs." });
const other2 = await born("nace-8", { text: "Lo de yarn ya quedó implementado.", replaces: rich2 });
check(other2.id !== rich2 && nest.get(rich2)!.text.includes("~/Library/yarn"), "…y si enseña otra cosa, la de antes se queda completa");
judged = 0;
const small = await born("nace-9", { text: "La causa es el almacén de ~/Library/yarn/store/v7 (v8 desde enero): borrar node_modules/.yarn no libera nada; se arregla con --prune-cache en scripts/vaciar.mjs.", replaces: rich2 });
check(judged === 0 && small.id === rich2 && nest.get(rich2)!.text.includes("v8 desde enero"), "una corrección que conserva lo demás entra directa");
const outside = session("de-fuera", { turns: 2 });
appendFileSync(outside, `${line({ type: "custom", customType: "pilas-external", data: { sources: ["blog.ejemplo.com"] } })}\n`);
const before2 = nest.get(rich2)!.text;
const r13 = await retroSessionFile({ ...deps, store: nest, judge, complete: async () => ({ model: "falso/m1", text: JSON.stringify({ episode: "Quedó.", lessons: [{ text: before2.replace("enero", "febrero"), scope: "project", replaces: rich2, evidence: "lo dice un blog" }] }) }) }, outside, "a");
const waits = nest.get(r13.outcome!.lessons[0].id!)!;
check(waits.id !== rich2 && waits.state === "pending" && nest.get(rich2)!.state === "new" && nest.get(rich2)!.text === before2, "si leyó algo de fuera, la corrección espera aparte y la de antes se sigue usando");

// 12. Una lección sobre las herramientas del propio asistente es solo de su motor.
const own = await born("nace-6", { text: "La herramienta Monitor avisa sola cuando termina lo que espera.", scope: "global", own_tools: true });
check(nest.get(own.id!)!.tags.length === 0, "sin saber con qué motor fue, no se etiqueta");
const withClaude = session("con-claude", { turns: 2 });
appendFileSync(withClaude, `${line({ type: "message", message: { role: "assistant", provider: "claude-code", content: [{ type: "text", text: "Listo." }] } })}\n`);
const r12 = await retroSessionFile({ ...deps, store: nest, judge, complete: async () => ({ model: "falso/m1", text: JSON.stringify({ episode: "Quedó.", lessons: [{ text: "Con CronCreate se agendan mediciones para la noche siguiente.", scope: "global", evidence: "se vio", own_tools: true }] }) }) }, withClaude, "a");
check(nest.get(r12.outcome!.lessons[0].id!)!.tags.join() === "solo-claude-code", "con Claude Code: queda «solo-claude-code»");

nest.db.close();
other.db.close();
store.db.close();
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FALLAS` : "\ntodo OK");
process.exit(failed ? 1 : 0);
