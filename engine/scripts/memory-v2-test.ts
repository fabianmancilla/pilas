// Memoria v2 sin modelo (docs/UX-MEMORIA.md §16): estados, calificaciones, Papelera, eventos,
// etiquetas, vigencia y la migración de una base de antes. Usa un embedder falso (bolsa de palabras):
// rápido y sin descargas, para `npm test` y la CI.
// Uso: node engine/scripts/memory-v2-test.ts
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterRating, normalizeTags, recallable } from "../lib/memory-rules.ts";
import { MemoryStore, SCHEMA_VERSION } from "../lib/memory-store.ts";
import { fakeEmbedder } from "./fixtures/fake-embedder.ts";

let failed = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}`);
  if (!ok) failed++;
};

const dir = join(tmpdir(), `pilas-memory-v2-${process.pid}`);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

// ── Reglas puras ──
check(afterRating({ state: "new", useful: 0, notUseful: 0, pinned: false }, "useful").state === "active", "«ayudó» confirma una nueva");
const twice = afterRating(afterRating({ state: "active", useful: 0, notUseful: 0, pinned: false }, "irrelevant") as any, "irrelevant");
check(twice.state === "doubt" && twice.notUseful === 2, "dos «no venía al caso» sin ningún «ayudó» → en duda");
check(afterRating({ state: "active", useful: 5, notUseful: 1, pinned: false }, "irrelevant").state === "active", "una que ayuda seguido no cae por un «no»");
check(afterRating({ state: "active", useful: 0, notUseful: 4, pinned: true }, "irrelevant").state === "active", "fijada no cambia sola");
check(afterRating({ state: "active", useful: 3, notUseful: 0, pinned: true }, "wrong").state === "doubt", "«incorrecta» la pone en duda aunque esté fijada");
check(JSON.stringify(normalizeTags(["#Voz de marca", "voz-de-marca", "SEO!", "", 3])) === JSON.stringify(["voz-de-marca", "seo"]), "etiquetas normalizadas y sin repetir");
check(!recallable({ state: "active", expiresAt: Date.now() - 1 }) && recallable({ state: "new", expiresAt: null }) && !recallable({ state: "doubt", expiresAt: null }), "qué entra solo a una tarea");

// ── Migración de una base de antes (esquema v1, con calificación neta) ──
const oldPath = join(dir, "vieja.db");
{
  const db = new DatabaseSync(oldPath);
  db.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL, project TEXT, text TEXT NOT NULL, source TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0, last_used INTEGER, embedding BLOB, embed_model TEXT,
    helpful INTEGER NOT NULL DEFAULT 0);
    INSERT INTO notes (id, kind, scope, project, text, created_at, updated_at, helpful) VALUES
      ('a1', 'lesson', 'global', NULL, 'Usa npm en los proyectos del usuario', 1, 1, 3),
      ('a2', 'lesson', 'global', NULL, 'Rutas absolutas en los comandos', 2, 2, -2);`);
  db.close();
}
const migrated = new MemoryStore(oldPath, fakeEmbedder());
const a1 = migrated.get("a1")!;
const a2 = migrated.get("a2")!;
check(a1.useful === 3 && a1.notUseful === 0 && a1.state === "active", "v1 → v2: +3 pasa a 3 «ayudó», activa");
check(a2.useful === 0 && a2.notUseful === 2 && a2.helpful === -2, "v1 → v2: −2 pasa a 2 «no»; helpful sigue igual para una Pilas anterior");
check(existsSync(`${oldPath}.antes-v${SCHEMA_VERSION}.bak`), "respaldo antes de migrar");
const again = new MemoryStore(oldPath, fakeEmbedder()); // segunda apertura: no repite nada
check(again.get("a1")!.useful === 3, "abrir de nuevo no vuelve a migrar");
migrated.db.close();
again.db.close();

// ── Ciclo de vida ──
const store = new MemoryStore(join(dir, "memory.db"), fakeEmbedder());
const proj = "C:\\proyectos\\tienda";
const s1 = await store.save({ text: "La tienda publica con vercel deploy --prod desde la rama main.", kind: "fact", scope: "project", project: proj, source: "s1.jsonl", origin: "tool" });
check(s1.status === "saved" && s1.note.state === "new" && s1.note.origin === "tool", "lo que guarda Pilas nace «nueva»");
const mine = await store.save({ text: "El tono de la marca es cercano, sin tecnicismos.", kind: "fact", scope: "global", project: null, source: null, origin: "user", tags: ["voz"] });
check(mine.note.state === "active" && mine.note.tags[0] === "voz", "lo que enseñas tú nace activa y con etiquetas");
const dup = await store.save({ text: "La tienda publica con vercel deploy --prod desde la rama main.", kind: "fact", scope: "project", project: proj, source: "s2.jsonl" });
check(dup.status === "similar", "el mismo texto se reconoce como repetido");

let hits = await store.search("cómo publica la tienda con vercel", { project: proj, kinds: ["fact"], limit: 5 });
check(hits.some((h) => h.id === s1.note.id), "una nueva sí se recuerda");

store.markUsed([s1.note.id], "s3.jsonl");
check(store.get(s1.note.id)!.uses === 1 && store.events(s1.note.id).some((e) => e.kind === "used" && e.session === "s3.jsonl"), "usarla suma y deja la conversación en su historia");

store.judge(s1.note.id, "irrelevant");
store.judge(s1.note.id, "irrelevant");
check(store.get(s1.note.id)!.state === "doubt", "dos «no venía al caso» la ponen en duda");
hits = await store.search("cómo publica la tienda con vercel", { project: proj, kinds: ["fact"], limit: 5 });
check(!hits.some((h) => h.id === s1.note.id), "en duda ya no entra sola a una tarea");
const live = await store.search("vercel", { project: proj, kinds: ["fact"], limit: 5, states: ["pending", "new", "active", "doubt"] });
check(live.some((h) => h.id === s1.note.id), "pero sí se encuentra al buscar en todo");
store.judge(s1.note.id, "useful");
check(store.get(s1.note.id)!.state === "active", "si después ayuda, vuelve a activa");

const edited = await store.update(mine.note.id, { text: "El tono de la marca es cercano y claro, sin tecnicismos.", tags: ["voz", "estilo"], pinned: true });
const ev = store.events(mine.note.id);
check(edited.pinned && edited.tags.length === 2 && ev.some((e) => e.kind === "edited" && (e.detail as any).before.includes("cercano, sin")), "editar guarda el texto de antes en la historia");
await store.update(mine.note.id, { scope: "project", project: proj });
check(store.get(mine.note.id)!.scope === "project" && store.get(mine.note.id)!.project === proj, "moverla a un proyecto");

const promo = await store.save({ text: "La promoción de invierno da 20% de descuento.", kind: "fact", scope: "global", project: null, source: null, origin: "user", expiresAt: Date.now() - 1000 });
hits = await store.search("descuento promoción invierno", { project: null, kinds: ["fact"], limit: 5 });
check(!hits.some((h) => h.id === promo.note.id), "vencida ya no entra sola");

// Papelera
store.archive([promo.note.id]);
check(store.get(promo.note.id)!.state === "archived" && store.count().fact === 2, "archivar la saca de la cuenta");
check(!store.all().some((n) => n.id === promo.note.id) && store.all({ archived: true }).some((n) => n.id === promo.note.id), "la Papelera se ve aparte");
store.restore([promo.note.id]);
check(store.get(promo.note.id)!.state === "active" && store.get(promo.note.id)!.archivedAt === null, "restaurar la regresa");
store.archive([promo.note.id]);
store.db.prepare("UPDATE notes SET archived_at = ? WHERE id = ?").run(Date.now() - 31 * 86_400_000, promo.note.id);
check(store.purgeTrash() === 1 && !store.get(promo.note.id) && store.events(promo.note.id).length === 0, "a los 30 días se borra de verdad, con su historia");

// Compatibilidad: rate(−1) ya no borra
const old = await store.save({ text: "Una regla que estorba siempre en estas pruebas.", kind: "lesson", scope: "global", project: null, source: null, force: true });
for (let i = 0; i < 4; i++) store.rate(old.note.id, -1);
check(!!store.get(old.note.id) && store.get(old.note.id)!.state === "doubt", "calificar mal ya no borra: queda en duda");

// Corregir una archivada la regresa
store.archive([old.note.id]);
await store.save({ text: "Una regla corregida para estas pruebas.", kind: "lesson", scope: "global", project: null, source: "s9.jsonl", replaces: old.note.id, origin: "retro" });
check(store.get(old.note.id)!.state === "new", "corregirla la saca de la Papelera como nueva");

// Importación: se puede deshacer entera
const imp = await store.save({ text: "Los correos de la campaña salen los martes a las 10.", kind: "fact", scope: "global", project: null, source: null, origin: "import", detail: { import: "imp1" } });
store.recordImport({ id: "imp1", at: Date.now(), title: "Prueba", format: "pilas", count: 1, source: "prueba.json" });
check(store.importedBy("imp1")[0] === imp.note.id && store.imports()[0].title === "Prueba", "una importación sabe qué notas trajo");

// Episodios: no pasan por «Por revisar»
const ep = await store.save({ text: "Se arregló el deploy de la tienda.", kind: "episode", scope: "project", project: proj, source: "s4.jsonl", origin: "retro", force: true });
check(ep.note.state === "active", "un resumen de conversación nace activo");

store.db.close();
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FALLA(S)` : "\ntodo bien");
process.exit(failed ? 1 : 0);
