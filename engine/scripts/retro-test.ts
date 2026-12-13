// Retrospectiva sin modelo (F2.4 y F2.10): retro-core con un `complete` falso sobre una memoria temporal.
// Uso: node engine/scripts/retro-test.ts
// Verifica: digest/omitidas (subagente, pocos turnos), episodio + lección + calificación en la
// memoria, «al día» si la sesión no cambió, el reclamo entre procesos (uno solo a la vez, caduca),
// y que otro proceso ve las notas nuevas de inmediato (vectores leídos de la base).
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Embedder } from "../lib/embedder.ts";
import { MemoryStore } from "../lib/memory-store.ts";
import { digest, needsRetro, retroSessionFile, type Complete } from "../lib/retro-core.ts";
import { SkillStore } from "../lib/skills-store.ts";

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
const complete: Complete = async (_system, prompt) => {
  calls++;
  check(prompt.includes("FRICCIÓN error_herramienta") && prompt.includes(used.note.id), "el prompt lleva la fricción y la nota usada");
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
// La sesión siguió (se modificó 2 min después): toca otra vez, y el episodio se actualiza (no se duplica).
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
check(again.outcome?.lessons[0].status.startsWith("reforzada"), "la misma lección: reforzada, no duplicada");

// 5. Otro proceso (otra instancia sobre la misma base) ve la lección con su vector: la encuentra.
const other = new MemoryStore(join(dir, "memory.db"), embedder);
const late = await store.save({ text: "El servicio de embeddings compartido escucha solo en 127.0.0.1 y exige el token de Pilas.", kind: "fact", scope: "global", project: null, source: "test" });
const hits = await other.search("¿en qué dirección escucha el servicio de embeddings?", { project: null, kinds: ["fact"], limit: 3 });
check(hits[0]?.id === late.note.id, "una nota guardada por otro proceso se encuentra");
check((other as any).vectors.has(late.note.id), "…con su vector leído de la base (no solo por palabras)");

other.db.close();
store.db.close();
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FALLAS` : "\ntodo OK");
process.exit(failed ? 1 : 0);
