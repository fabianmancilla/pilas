// Memoria M6 sin modelo (docs/UX-MEMORIA.md §20): cuaderno por proyecto, vigencia sin refuerzo,
// evidencia verificada, el cuidado en ratos libres (con un modelo falso) y aplicar sus propuestas.
// Uso: node engine/scripts/memory-m6-test.ts
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { citedPaths, citedScripts, clearEvidenceCache, missingEvidence, showPath } from "../lib/memory-evidence.ts";
import { DAY_MS, type Engine, ENGINE_TAG, NOTEBOOK_CAP, recallable, stale, STALE_DAYS } from "../lib/memory-rules.ts";
import { MemoryStore, SCHEMA_VERSION } from "../lib/memory-store.ts";
import { applySuggestion, tend, undoSuggestion, type CoreIO } from "../lib/memory-tend.ts";
import { areDistinct, lostIn } from "../lib/memory-tidy.ts";
import { runRetro, type Complete } from "../lib/retro-core.ts";
import { SkillStore } from "../lib/skills-store.ts";
import { fakeEmbedder } from "./fixtures/fake-embedder.ts";

let failed = 0;
const fails: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}`);
  if (!ok) (failed++, fails.push(what));
};

const dir = join(tmpdir(), `pilas-memory-m6-${process.pid}`);
rmSync(dir, { recursive: true, force: true });
const repo = join(dir, "tienda");
const other = join(dir, "acme");
mkdirSync(join(repo, "src"), { recursive: true });
mkdirSync(other, { recursive: true });
writeFileSync(join(repo, "src", "deploy.ts"), "// prueba\n");
writeFileSync(join(repo, "vercel.json"), "{}\n");

// ── Migración v2 → v3 ──
const oldPath = join(dir, "v2.db");
{
  const db = new DatabaseSync(oldPath);
  db.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, project TEXT, text TEXT NOT NULL, source TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0, last_used INTEGER, embedding BLOB, embed_model TEXT,
    helpful INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'active', origin TEXT, useful INTEGER NOT NULL DEFAULT 0, not_useful INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0, tags TEXT, expires_at INTEGER, archived_at INTEGER);
    CREATE TABLE note_events (id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, session TEXT, detail TEXT);
    INSERT INTO notes (id, kind, scope, project, text, created_at, updated_at, useful) VALUES ('v1', 'lesson', 'global', NULL, 'Una regla vieja', 1000, 2000, 1);
    INSERT INTO note_events (note_id, at, kind, detail) VALUES ('v1', 5000, 'rated', '{"verdict":"useful","by":"retro"}');
    PRAGMA user_version = 2;`);
  db.close();
}
const migrated = new MemoryStore(oldPath, fakeEmbedder());
check(migrated.get("v1")!.reinforcedAt === 5000 && migrated.get("v1")!.notebookOff === false, "v2 → v3: el último refuerzo sale de su último «ayudó»");
check(existsSync(`${oldPath}.antes-v${SCHEMA_VERSION}.bak`), "v2 → v3: respaldo antes de migrar");
migrated.db.close();

// ── Evidencia ──
const cited = citedPaths("Publica con `vercel.json` y revisa src/deploy.ts; ignora src/no-existe.ts, Node.js y https://vercel.com/docs.", repo);
check(cited.length === 2 && cited.every((p) => p.startsWith(repo)), "evidencia: solo las rutas que existen (relativas al proyecto y entre comillas invertidas)");
check(citedPaths("La config está en vercel.json, no en otro.json.", repo).length === 1, "evidencia: un nombre de archivo suelto cuenta si existe en la raíz del proyecto");
check(citedPaths(`El motor vive en ${join(repo, "src")}`, null).length === 1 && citedPaths("revisa src/deploy.ts", null).length === 0, "evidencia: sin proyecto, solo rutas absolutas");

// Comandos: los scripts de package.json que la nota manda correr (y que existen).
writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { build: "vite build", "db:generate": "prisma generate", test: "vitest" } }));
const sc = citedScripts("Antes de publicar corre `npm run build` y luego pnpm db:generate; npm test al final. npm install, npm run nada y yarn add x no cuentan.", repo);
check(sc.length === 3 && sc.every((s) => s.startsWith("script:")), "evidencia: los scripts de package.json que cita (npm run, pnpm directo, npm test)");
check(citedScripts("npm run build", null).length === 0 && citedScripts("npm run build", other).length === 0, "evidencia: sin proyecto o sin package.json, ningún script");
check(citedScripts("Usa npm build para compilar.", repo).length === 0, "evidencia: «npm build» sin run no es el script build");
check(showPath(sc[0], repo) === "package.json › build", "evidencia: un script se muestra como package.json › build");
writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { "db:generate": "prisma generate", test: "vitest" } }));
clearEvidenceCache();
const gone = missingEvidence({ evidence: sc });
check(gone.length === 1 && gone[0].endsWith("#build"), "evidencia: si el script desaparece de package.json, falta ese y solo ese");
writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { build: "vite build", "db:generate": "prisma generate", test: "vitest" } }));
clearEvidenceCache();

const store = new MemoryStore(join(dir, "memory.db"), fakeEmbedder());
const fact = (text: string, extra: Record<string, unknown> = {}) =>
  store.save({ text, kind: "fact", scope: "project", project: repo, source: "s.jsonl", origin: "tool", force: true, ...extra } as any);

// ── Cuaderno ──
const taught = await store.save({ text: "La tienda se publica desde main con vercel deploy --prod.", kind: "fact", scope: "project", project: repo, source: null, origin: "user" });
const proven = await fact("El catálogo vive en la hoja Productos; los precios incluyen IVA.");
store.judge(proven.note.id, "useful");
const unproven = await fact("Las fotos de producto van en formato cuadrado de 1080 px.");
const pinned = await fact("Nunca subas cambios a producción en viernes.");
await store.update(pinned.note.id, { pinned: true });
const global = await store.save({ text: "El usuario prefiere respuestas cortas.", kind: "fact", scope: "global", project: null, source: null, origin: "user" });
let nb = store.notebook(repo);
const ids = nb.notes.map((n) => n.id);
check(ids[0] === pinned.note.id, "cuaderno: lo fijado va primero");
check(ids.includes(taught.note.id) && ids.includes(proven.note.id), "cuaderno: entra lo que enseñaste y lo que ya ayudó");
check(!ids.includes(unproven.note.id) && !ids.includes(global.note.id), "cuaderno: no entra lo no probado ni lo «para todo» (eso es Siempre presente)");
await store.update(proven.note.id, { notebookOff: true });
check(!store.notebook(repo).notes.some((n) => n.id === proven.note.id), "cuaderno: lo que sacas no vuelve a entrar solo");
await store.update(proven.note.id, { notebookOff: false });
const long = await store.save({ text: "x".repeat(NOTEBOOK_CAP * 4), kind: "fact", scope: "project", project: repo, source: null, origin: "user" });
nb = store.notebook(repo);
check(nb.left.some((n) => n.id === long.note.id) && nb.tokens <= NOTEBOOK_CAP, "cuaderno: lo que no cabe queda aparte, sin pasar el tope");
store.archive([long.note.id]);
store.judge(taught.note.id, "wrong");
check(!store.notebook(repo).notes.some((n) => n.id === taught.note.id), "cuaderno: lo que está en duda sale");
store.restore([taught.note.id]);

// ── Vigencia sin refuerzo ──
const old = Date.now() - (STALE_DAYS + 1) * DAY_MS;
const aged = await fact("La API de envíos usa la versión 2 del SDK.");
store.db.prepare("UPDATE notes SET reinforced_at = ? WHERE id = ?").run(old, aged.note.id);
check(stale(store.get(aged.note.id)!) && !recallable(store.get(aged.note.id)!), "90 días sin refuerzo: ya no entra sola");
check(!(await store.search("api de envíos sdk", { project: repo, kinds: ["fact"], limit: 5 })).some((h) => h.id === aged.note.id), "…y la búsqueda de cada turno no la trae");
store.markUsed([aged.note.id], "s9.jsonl");
check(stale(store.get(aged.note.id)!), "usarla no la renueva");
store.judge(aged.note.id, "useful");
check(!stale(store.get(aged.note.id)!), "un «ayudó» sí la renueva");
store.db.prepare("UPDATE notes SET reinforced_at = ? WHERE id IN (?, ?)").run(old, taught.note.id, pinned.note.id);
check(!stale(store.get(taught.note.id)!) && !stale(store.get(pinned.note.id)!), "lo que enseñaste y lo fijado no vence");

// ── Evidencia verificada justo antes de usar ──
const cites = await store.save({ text: "El despliegue lo arma src/deploy.ts con la config de vercel.json.", kind: "lesson", scope: "project", project: repo, source: null, origin: "user" });
check(store.get(cites.note.id)!.evidence.length === 2, "al guardar, la nota recuerda en qué archivos se apoya");
check(store.notebook(repo).notes.some((n) => n.id === cites.note.id), "con sus archivos en su lugar, entra al cuaderno");
rmSync(join(repo, "src", "deploy.ts"));
clearEvidenceCache(); // en uso, lo que se sabe de un archivo dura 30 s
const book = store.notebook(repo);
const why = store.events(cites.note.id).find((e) => e.kind === "state");
check(!book.notes.some((n) => n.id === cites.note.id) && store.get(cites.note.id)!.state === "doubt", "falta un archivo que cita: sale y queda en duda");
check(why?.detail?.reason === "evidence" && (why.detail.missing as string[])[0].endsWith("deploy.ts"), "…con el motivo: qué archivo ya no existe");

// ── Cuidado en ratos libres ──
let coreText = "- Escribe en español.";
const core: CoreIO = { cap: 150, read: () => coreText, write: (t) => (coreText = t) };
const prefs = await store.save({ text: "Prefiere tablas comparativas para decidir.", kind: "fact", scope: "global", project: null, source: null, origin: "tool", force: true });
for (let i = 0; i < 6; i++) store.judge(prefs.note.id, "useful");
const dupA = await store.save({ text: "Para publicar la tienda usa vercel deploy prod desde main revisa variables entorno antes subir cambios grandes viernes", kind: "lesson", scope: "project", project: repo, source: null, origin: "tool", force: true });
const dupB = await store.save({ text: "Para publicar la tienda usa vercel deploy prod desde main revisa variables entorno antes subir cambios urgentes lunes", kind: "lesson", scope: "project", project: repo, source: null, origin: "tool", force: true });
const crossA = await store.save({ text: "Los reportes semanales se mandan los lunes antes de las diez con la plantilla azul del equipo", kind: "lesson", scope: "project", project: repo, source: null, origin: "tool", force: true });
const crossB = await store.save({ text: "Los reportes semanales se mandan los lunes antes de las diez con la plantilla azul de la agencia", kind: "lesson", scope: "project", project: other, source: null, origin: "tool", force: true });
const doubtful = await fact("Algo que nadie confirmó.");
store.setState([doubtful.note.id], "doubt", { by: "retro" });
store.db.prepare("UPDATE note_events SET at = ? WHERE note_id = ? AND kind = 'state'").run(Date.now() - 31 * DAY_MS, doubtful.note.id);
for (let i = 0; i < 3; i++) await store.save({ text: `Conversación ${i}: se arregló el deploy; otra vez faltaba VITE_API_URL en .env.production.`, kind: "episode", scope: "project", project: repo, source: `e${i}.jsonl`, origin: "retro", force: true });

// Parecidas pero distintas; y tres «para todo» que no lo son, una que sí y una que enseñaste tú.
const photoA = await store.save({ text: "Las fotos nuevas de producto se suben cuadradas a la carpeta catálogo antes de cada campaña grande con fondo blanco", kind: "lesson", scope: "project", project: repo, source: null, origin: "tool", force: true });
const photoB = await store.save({ text: "Las fotos nuevas de producto se suben cuadradas a la carpeta catálogo antes de cada campaña grande con marca discreta", kind: "lesson", scope: "project", project: repo, source: null, origin: "tool", force: true });
const wide = (text: string, extra: Record<string, unknown> = {}) => store.save({ text, kind: "lesson", scope: "global", project: null, source: null, origin: "retro", force: true, ...extra } as any);
// Con acento y «~1», como las carpetas de usuario en Windows (`C:\Users\RUNNER~1`).
const blog = join(dir, "Añil~1", "blog");
mkdirSync(join(blog, ".git"), { recursive: true });
const ofShop = await wide("El catálogo de la tienda se regenera de noche.");
const ofBlog = await wide(`El blog compila desde ${join(blog, "no-existe-todavia", "x.ts")}.`);
const ofClaude = await wide("Para esperar un despliegue usa la herramienta Monitor.");
const gone2 = await wide("El teclado estaba agotado el martes.");
const stays = await wide("Docker necesita estar abierto antes de compilar imágenes.");
const mine = await wide("Yo digo que el catálogo vale para todo.", { origin: "user" });
const placeFor = (l: string) =>
  l.includes("catálogo") ? { place: "project", project: "tienda", engine: null, why: "habla de la tienda" }
  : l.includes("blog") ? { place: "project", project: "blog", why: "habla del blog" }
  : l.includes("Monitor") ? { place: "engine", engine: "claude", why: "herramienta de Claude Code" }
  : l.includes("teclado") ? { place: "old", why: "existencias de un día" }
  : { place: "all", why: "" };

const prompts: string[] = [];
const complete: Complete = async (system, prompt) => {
  prompts.push(prompt);
  const ids = [...prompt.matchAll(/^- \[(\w+)\]/gm)].map((m) => m[1]);
  // Las que sobran juntas: todas las que le enseñan, menos las que hablan de fotos (parecidas, pero distintas).
  if (system.startsWith("Ordenas")) return { text: JSON.stringify({ groups: prompt.includes("fotos") ? [] : [{ ids, relation: "same", text: "Texto unido por el modelo con vercel.json." }] }), model: "falso/m" };
  if (system.startsWith("Revisas")) return { text: JSON.stringify({ notes: ids.map((id) => ({ id, ...placeFor(prompt.split("\n").find((l) => l.includes(`[${id}]`))!) })) }), model: "falso/m" };
  return { text: '["Antes de publicar, revisa que VITE_API_URL esté en .env.production."]', model: "falso/m" };
};
// Una nota de antes de que contaran los scripts: la pasada los suma una vez, sin tocar sus archivos.
const oldNote = await fact("Para revisar la tienda corre npm run build antes de subir.");
store.setEvidence(oldNote.note.id, []);
const r1 = await tend(store, { complete, model: "falso/m", core });
check(store.get(oldNote.note.id)!.evidence.some((e) => e.endsWith("#build")) && !!store.meta("evidence.scripts"), "la pasada diaria suma una vez los scripts que citan las notas de antes");
check(r1.archived >= 1 && store.get(doubtful.note.id)!.state === "archived", "lo que lleva 30 días en duda pasa a la Papelera");
check(r1.proposed.core === 1, "propone pasar a Siempre presente lo «para todo» que ayudó muchas veces");
check(r1.proposed.merge >= 1 && r1.proposed.global === 1, "propone unir lo parecido y volver «para todo» lo repetido en dos proyectos");
check(r1.proposed.lesson === 1 && prompts.some((p) => p.includes("RESÚMENES")), "propone una lección de lo que se repite en los resúmenes");
check(store.get(dupA.note.id)!.text.includes("viernes"), "nada cambia sin ti: las notas siguen igual");
const r2 = await tend(store, { complete, model: "falso/m", core });
check(r2.calls === 0 && Object.values(r2.proposed).every((n) => n === 0), "la siguiente pasada no repite propuestas ni gasta llamadas");

// ── Aplicar propuestas ──
const sug = store.suggestions();
const merge = sug.find((s) => s.kind === "merge" && s.notes.includes(dupA.note.id))!;
const applied = await applySuggestion(store, merge.id, { text: "Publica la tienda con vercel deploy --prod desde main; revisa las variables antes." });
check(applied.note!.text.startsWith("Publica") && store.get(dupB.note.id)!.state === "archived" && store.suggestion(merge.id)!.status === "applied", "unir: queda una nota con tu texto y la otra en la Papelera");
const glob = sug.find((s) => s.kind === "global")!;
const g = await applySuggestion(store, glob.id);
check(g.note!.scope === "global" && [crossA.note.id, crossB.note.id].filter((id) => store.get(id)!.state === "archived").length === 1, "para todo: una sola nota, ya sin proyecto");

// ── Ordenar (§25): dónde va cada «para todo», y parecidas que no son repetidas ──
check(!sug.some((s) => s.notes.includes(photoA.note.id)) && areDistinct(store, store.get(photoA.note.id)!, store.get(photoB.note.id)!), "parecidas pero distintas: no se propone unirlas y se recuerda");
await store.update(photoB.note.id, { text: `${store.get(photoB.note.id)!.text} siempre` });
check(!areDistinct(store, store.get(photoA.note.id)!, store.get(photoB.note.id)!), "…mientras ninguna cambie de texto");
const moveOf = (id: string) => sug.find((s) => s.notes[0] === id && ["scope", "engine", "old"].includes(s.kind));
check(moveOf(ofShop.note.id)?.detail?.project === repo && moveOf(ofBlog.note.id)?.detail?.project === blog, "una «para todo» que es de un proyecto: propone ese (también si solo lo cita)");
check(moveOf(ofClaude.note.id)?.kind === "engine" && moveOf(gone2.note.id)?.kind === "old" && !moveOf(stays.note.id), "de un solo motor, caducada, y la que está bien se queda");
check(!moveOf(mine.note.id) && !prompts.some((p) => p.startsWith("PROYECTOS:") && p.includes("Yo digo que")), "lo que enseñaste tú para todo no se revisa");
await applySuggestion(store, moveOf(ofShop.note.id)!.id);
await applySuggestion(store, moveOf(ofClaude.note.id)!.id);
await applySuggestion(store, moveOf(gone2.note.id)!.id);
check(store.get(ofShop.note.id)!.project === repo && store.get(gone2.note.id)!.state === "archived" && store.get(ofClaude.note.id)!.tags.includes(ENGINE_TAG.claude), "aplicadas: a su proyecto, a la Papelera y con la etiqueta de su motor");
const sees = async (engine: Engine | undefined) => (await store.search("esperar un despliegue con la herramienta Monitor", { project: repo, kinds: ["lesson"], limit: 40, engine })).some((h) => h.id === ofClaude.note.id);
check((await sees("claude")) && !(await sees("pi")) && (await sees(undefined)), "la de Claude Code le llega a Claude Code, no a los demás; la ventana la ve");
await undoSuggestion(store, moveOf(ofShop.note.id)!.id);
await undoSuggestion(store, moveOf(gone2.note.id)!.id);
check(store.get(ofShop.note.id)!.scope === "global" && store.get(gone2.note.id)!.state === "new" && store.suggestion(moveOf(ofShop.note.id)!.id)!.status === "open", "deshacer: vuelven a donde estaban y la propuesta espera otra vez");
const wasA = store.get(crossA.note.id)!, wasB = store.get(crossB.note.id)!;
await undoSuggestion(store, glob.id);
const backA = store.get(crossA.note.id)!, backB = store.get(crossB.note.id)!;
check([backA, backB].every((n) => n.state !== "archived" && n.scope === "project" && n.text.startsWith("Los reportes semanales")) && (wasA.scope === "global" || wasB.scope === "global") && backA.project === repo && backB.project === other, "deshacer una unión: las dos notas como estaban, cada una en su proyecto");
check(lostIn([{ text: "Los logs están en /opt/app/logs/cycle.log y se leen con --tail en 10.0.0.4 (24/7, 90 %)." }], "Los logs están en cycle.log.").join() === "--tail,10.0.0.4", "lo que se pierde al unir: nombres, no cifras sueltas");

const toCore = sug.find((s) => s.kind === "core")!;
await applySuggestion(store, toCore.id, { core });
check(coreText.includes("tablas comparativas") && store.get(prefs.note.id)!.state === "archived", "Siempre presente: la línea se agrega y la nota se archiva (no se repite)");
const lesson = sug.find((s) => s.kind === "lesson")!;
const l = await applySuggestion(store, lesson.id);
check(l.note!.state === "active" && l.note!.project === repo, "lección nueva: entra activa en su proyecto");
const big = store.suggest({ kind: "core", notes: [global.note.id], text: "y".repeat(800), key: "core:prueba" })!;
let tooBig = "";
try {
  await applySuggestion(store, big.id, { core });
} catch (e) {
  tooBig = String(e);
}
check(tooBig.includes("no cabe"), "Siempre presente tiene tope: si no cabe, lo dice y no escribe");

// ── La retrospectiva y el cuaderno ──
const inBook = store.notebook(repo).notes[0];
const entries = [
  { type: "message", message: { role: "user", content: "Arregla el botón de pagar" } },
  { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Listo." }] } },
  { type: "custom", customType: "pilas-notebook", data: { ids: [inBook.id] } },
];
const before = store.get(inBook.id)!;
const retroComplete: Complete = async (_s, prompt) => {
  check(prompt.includes("CUADERNO DEL PROYECTO") && prompt.includes(inBook.id), "la retrospectiva ve el cuaderno de la conversación");
  return { model: "falso/m", text: JSON.stringify({ episode: null, lessons: [], feedback: [{ id: inBook.id, verdict: "irrelevant", fix: null }], skill_candidates: [] }) };
};
await runRetro({ store, skills: new SkillStore(join(dir, "skills")), complete: retroComplete, model: "falso/m" }, { sessionFile: join(dir, "c.jsonl"), entries, cwd: repo }, { force: true });
check(store.get(inBook.id)!.notUseful === before.notUseful, "del cuaderno solo cuenta «incorrecta»: «no venía al caso» no lo desgasta");

store.db.close();
rmSync(dir, { recursive: true, force: true });
// Al final también, porque `npm test` solo muestra las últimas líneas de lo que falla.
console.log(failed ? `\n${failed} FALLA(S):\n${fails.map((f) => `  - ${f}`).join("\n")}` : "\ntodo bien");
process.exit(failed ? 1 : 0);
