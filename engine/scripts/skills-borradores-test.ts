// Los borradores de skills y el cuidado que los escribe (docs/UX-SKILLS.md §2), con un modelo falso que a veces se
// porta mal. Sin red ni gasto.
//   node engine/scripts/skills-borradores-test.ts
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { care, cutOf, ideasOf, piecesFor, takeIdeas } from "../lib/skill-care.ts";
import { DraftStore } from "../lib/skill-drafts.ts";
import { parseSkill, SkillStore } from "../lib/skills-store.ts";

let failed = 0;
const check = (what: string, ok: unknown, extra?: unknown) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}${ok || extra === undefined ? "" : `  → ${JSON.stringify(extra).slice(0, 600)}`}`);
  if (!ok) failed++;
};
const root = realpathSync(mkdtempSync(join(tmpdir(), "pilas-borradores-José-")));
const agent = join(root, "agent");
const project = join(root, "tienda");
const general = join(root, "General");
for (const d of [join(project, ".git"), general, join(agent, "memory"), join(agent, "skills")]) mkdirSync(d, { recursive: true });
const store = new SkillStore(join(agent, "skills"));
const drafts = new DraftStore(agent);

const steps = Array.from({ length: 12 }, (_, i) => `${i + 1}. Paso número ${i + 1}: corre \`comando-${i + 1}\` y revisa su salida.`).join("\n");
store.create({ name: "publicar-pagina", description: "Úsalo cuando haya que publicar la página. No para el blog.", body: `# Publicar\n\n${steps}\n\n## Trampas\n\n- El caché tarda.`, scope: "global", project: null });

// Conversaciones y lo que propuso su repaso (lo que hay en memory.db).
const talk = (name: string, cwd: string, said: string) => {
  const f = join(root, `${name}.jsonl`);
  const lines = [{ type: "session", version: 3, id: name, cwd }, { type: "message", id: "1", message: { role: "user", content: said } }, { type: "message", id: "2", message: { role: "assistant", content: [{ type: "text", text: "Listo, quedó." }] } }];
  writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n"));
  return f;
};
const S = {
  a: talk("a", project, "publica la página y dime si el caché se limpió con comando-13"),
  b: talk("b", project, "cuenta el inventario de la tienda"),
  c: talk("c", general, "respalda mis fotos en el disco"),
  d: talk("d", project, "borra la rama vieja"),
};
const db = new DatabaseSync(join(agent, "memory", "memory.db"));
db.exec("CREATE TABLE retros (session_file TEXT PRIMARY KEY, at INTEGER, model TEXT, result TEXT)");
const put = db.prepare("INSERT INTO retros VALUES (?, ?, 'glm', ?)");
put.run(S.a, 1, JSON.stringify({ skills: [{ action: "patch", name: "publicar-pagina", why: "Faltaba limpiar el caché", body: "# Publicar\n\nVersión corta que perdió todos los pasos." }] }));
put.run(S.b, 2, JSON.stringify({ skills: [{ action: "create", name: "contar-inventario", why: "Se repite cada mes", body: "pasos", scope: "project" }] }));
put.run(S.c, 3, JSON.stringify({ skills: [{ action: "create", name: "respaldar-fotos", why: "Se repite", body: "pasos", scope: "project" }] }));
put.run(S.d, 4, JSON.stringify({ skills: [{ action: "create", name: "borrar-rama", why: "Se hizo una vez", body: "pasos" }] }));
put.run("otra", 5, JSON.stringify({ lessons: [], skills: [] }));
db.close();
const ideas = ideasOf(join(agent, "memory", "memory.db"));
check("lee las ideas de los repasos sin tocar la memoria", ideas.length === 4 && !ideasOf(join(agent, "nada.db")).length);

// Qué contesta el modelo a cada idea, en orden; guarda lo que se le preguntó.
const asked: Record<string, string[]> = {};
const answers: Record<string, Array<unknown>> = {};
const complete = async (_s: string, prompt: string) => {
  const name = /IDEA \((?:mejorar|crear) «([^»]+)»/.exec(prompt)![1];
  (asked[name] ??= []).push(prompt);
  const a = answers[name].shift();
  if (a instanceof Error) throw a;
  return { text: typeof a === "string" ? a : JSON.stringify(a), model: "falso/m" };
};
const good = (name: string, over: object = {}) => ({ decision: "create", name, description: `Úsalo cuando haya que ${name.replace(/-/g, " ")}. Lo hace y lo comprueba. No para otra cosa.`, body: `# Pasos\n\n${steps}`, scope: "project", why: "Te ahorra volver a buscar los pasos.", ...over });

answers["publicar-pagina"] = [
  // 1: vacía el skill; 2: un texto que no está; 3: bien.
  { decision: "improve", name: "publicar-pagina", edits: [{ old: steps, new: "1. Publica todo de una vez con el comando de siempre y avisa cuando termine, sin revisar cada salida." }], description: null, why: "x" },
  { decision: "improve", name: "publicar-pagina", edits: [{ old: "- El caché dura mucho.", new: "- x" }], description: null, why: "x" },
  { decision: "improve", name: "publicar-pagina", edits: [{ old: "- El caché tarda.", new: "- El caché tarda: límpialo con \`comando-13\`." }], description: null, why: "Faltaba cómo limpiar el caché." },
];
// Saltos de línea sin escapar, como los manda a veces un modelo; antes, una descripción enorme.
answers["contar-inventario"] = [good("contar-inventario", { description: "Úsalo ".repeat(80) }), `Claro:\n${JSON.stringify(good("contar-inventario")).replace("# Pasos\\n\\n1.", "# Pasos\n\n1.")}`];
answers["respaldar-fotos"] = [good("respaldar-fotos")];
answers["borrar-rama"] = [{ decision: "no", why: "Fue de una sola vez." }];

const deps = { store, drafts, complete, loose: [general] };
const r = await care(deps, ideas);
const by = (name: string) => drafts.list().find((d) => d.name === name)!;
check("de cada idea, un borrador o un motivo", r.ideas === 4 && r.proposed === 3 && r.dropped === 1 && r.failed === 0 && r.calls === 7, r);
const imp = by("publicar-pagina");
check("mejorar son cambios puntuales: ni vaciarlo ni inventar texto pasa", imp.state === "open" && imp.action === "improve" && imp.edits?.length === 1 && !imp.body && /quitan el \d+ %/.test(asked["publicar-pagina"][1]) && /no encontré ese texto/.test(asked["publicar-pagina"][2]), asked["publicar-pagina"].map((p) => p.slice(-200)));
check("para mejorar, el modelo ve el skill completo y la conversación", /TEXTO ACTUAL COMPLETO:[\s\S]*Paso número 12[\s\S]*CONVERSACIÓN[\s\S]*comando-13/.test(asked["publicar-pagina"][0]));
check("uno nuevo que no cumple se corrige, y el JSON con saltos crudos se entiende", by("contar-inventario").state === "open" && /pasa de 300/.test(asked["contar-inventario"][1]) && by("contar-inventario").body!.includes("\n\n1. Paso"));
check("el de un proyecto queda en su proyecto; lo de General, para todo", by("contar-inventario").project === project && by("contar-inventario").scope === "project" && by("respaldar-fotos").scope === "global" && by("respaldar-fotos").project === null);
check("lo de una sola vez no se propone, y se dice por qué", by("borrar-rama").state === "dropped" && by("borrar-rama").problem === "Fue de una sola vez.");
check("sabe lo que ya espera", /BORRADORES QUE YA ESPERAN:\n- publicar-pagina \(mejora\)/.test(asked["contar-inventario"][0]) && /BORRADORES QUE YA ESPERAN:\n[\s\S]*contar-inventario/.test(asked["borrar-rama"][0]));
const calls = Object.values(asked).flat().length;
check("la siguiente pasada no repite nada", (await care(deps, ideas)).calls === 0 && Object.values(asked).flat().length === calls);

// ── Decidir y deshacer ──
const text = () => readFileSync(store.find("publicar-pagina", null)!.file, "utf8");
const original = text();
const view = drafts.view(imp, store);
check("enseña cómo está y cómo quedaría", /El caché tarda\.$/m.test(view.before!) && /comando-13/.test(view.after!) && !view.stale);
drafts.apply(imp.id, store);
check("aplicar la mejora conserva todos los pasos", /comando-13/.test(text()) && Array.from({ length: 12 }, (_, i) => `comando-${i + 1}\``).every((c) => text().includes(c)) && !store.list(null).some((s) => s.name !== "publicar-pagina"));
let again = "";
try {
  drafts.apply(imp.id, store);
} catch (e) {
  again = String(e);
}
check("no se aplica dos veces", /ya se decidió/.test(again));
drafts.undo(imp.id, store);
check("deshacer lo deja letra por letra como estaba", text() === original && drafts.get(imp.id)?.state === "open");
store.edit({ name: "publicar-pagina", project: null, edits: [{ old: "- El caché tarda.", new: "- El caché tarda 5 minutos." }] });
check("si el skill cambió después, lo dice y no lo aplica", drafts.view(drafts.get(imp.id)!, store).stale === "el skill cambió después de proponer esto");

const inv = by("contar-inventario");
drafts.apply(inv.id, store);
const made = store.find("contar-inventario", project);
check("crear lo guarda en Pilas, con su origen", made?.scope === "project" && made.place === "pilas" && !existsSync(join(project, ".pi")) && parseSkill(readFileSync(made!.file, "utf8")).meta["metadata.source"] === S.b);
drafts.undo(inv.id, store);
check("deshacer lo quita, y queda recuperable", !store.find("contar-inventario", project) && store.gone(project).some((g) => g.name === "contar-inventario" && g.why === "undone"));
drafts.discard(inv.id);
check("lo descartado no vuelve solo", takeIdeas(drafts, ideas) === 0 && drafts.get(inv.id)?.state === "discarded");
drafts.undo(inv.id, store);
check("pero se puede volver a pensar", drafts.get(inv.id)?.state === "open");

// ── Cuando el modelo falla ──
const more = [{ session: S.d, at: 9, skill: { action: "create" as const, name: "sin-respuesta", why: "x" } }];
answers["sin-respuesta"] = [new Error("sin conexión"), new Error("sin conexión"), new Error("sin conexión"), good("sin-respuesta")];
const tries = [await care(deps, more), await care(deps, more), await care(deps, more), await care(deps, more)];
check("sin respuesta lo vuelve a intentar, tres veces", tries.map((t) => t.failed).join() === "1,1,1,0" && by("sin-respuesta").state === "dropped" && by("sin-respuesta").problem === "sin conexión", tries);
answers["mucho"] = [];
const none = await care({ ...deps, complete: undefined }, [{ session: S.d, at: 9, skill: { action: "create", name: "mucho", why: "x" } }]);
check("sin modelo con cuenta, las ideas esperan", none.left === 1 && by("mucho").state === "raw");

// ── Conversaciones largas ──
const long = Array.from({ length: 4000 }, (_, i) => (i === 700 ? "ASISTENTE: el inventario se cuenta con contador --todo" : `ASISTENTE: renglón cualquiera número ${i}`)).join("\n");
const pick = piecesFor(long, "contar inventario con contador --todo", 20_000);
check("de una conversación larga lee lo que habla de la idea y el final", pick.length <= 21_000 && pick.includes("contador --todo") && pick.includes("número 3999") && pick.includes("[…]"));
check("agregar a un renglón no cuenta como quitarlo", cutOf("a uno\nb dos", "a uno y más\nb dos") === 0 && cutOf("aaaa\nbbbb", "bbbb") === 0.5);

// ── El ayudante, como lo llama la ventana ──
const helper = (input: object) => {
  const p = spawnSync(process.execPath, [fileURLToPath(new URL("../helpers/skills.ts", import.meta.url))], { input: JSON.stringify({ projects: [{ id: "general", name: "General", folder: general }, { id: "p1", name: "Tienda", folder: project }], ...input }), encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: agent } });
  return JSON.parse(p.stdout.trim().split("\n").pop() || "{}");
};
const o = helper({ op: "overview" });
check("la ventana ve skills, borradores con su lugar y lo que viene con Pilas", o.skills.length === 1 && o.drafts.find((d: any) => d.name === "contar-inventario").place.name === "Tienda" && o.shipped.some((s: any) => s.name === "office") && o.waiting === 1 && o.tokens.general > 0 && o.gone[0].project.name === "Tienda", o);
check("aplicar, quitar y recuperar", helper({ op: "apply", id: inv.id }).state === "applied" && !!helper({ op: "delete", name: "contar-inventario", project: "p1" }).backup && helper({ op: "restore", backup: helper({ op: "overview" }).gone[0].dir, project: "p1" }).name === "contar-inventario");
check("los errores vuelven en palabras", /ya se decidió/.test(helper({ op: "apply", id: inv.id }).error) && /ya no está/.test(helper({ op: "apply", id: "../../x" }).error) && /desconocida/.test(helper({ op: "borrar-todo" }).error) && /ya no existe/.test(helper({ op: "delete", name: "x", project: "p9" }).error));
check("sin nada que hacer, el cuidado no busca modelo", helper({ op: "care", noModel: true }).calls === 0);

const other = join(root, "Tienda Nueva José");
mkdirSync(other, { recursive: true });
check("al cambiar la carpeta del proyecto, sus skills y borradores lo siguen", helper({ op: "move-project", from: project, to: other }).moved === 1 && store.find("contar-inventario", other)?.place === "pilas" && !existsSync(store.projectHome(project)) && drafts.list().filter((d) => d.project === other).length > 0 && !drafts.list().some((d) => d.project === project));
check("la misma ruta escrita distinto es el mismo proyecto", store.projectHome(other.normalize("NFD")) === store.projectHome(other.normalize("NFC")) && (process.platform === "linux" || store.projectHome(other.toUpperCase()) === store.projectHome(other)));

rmSync(root, { recursive: true, force: true, maxRetries: 5 });
console.log(failed ? `\n${failed} FALLA(S)` : "\ntodo bien");
process.exit(failed ? 1 : 0);
