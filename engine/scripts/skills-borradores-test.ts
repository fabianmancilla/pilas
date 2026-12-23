// Los borradores de skills y el cuidado que los escribe (docs/UX-SKILLS.md §2), con un modelo falso que a veces se
// porta mal. Sin red ni gasto.
//   node engine/scripts/skills-borradores-test.ts
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { care, cutOf, lostCode, piecesFor, reviewedOf, takeIdeas } from "../lib/skill-care.ts";
import { DraftStore } from "../lib/skill-drafts.ts";
import { retireReason, SkillUses } from "../lib/skill-uses.ts";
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
const ideas = reviewedOf(join(agent, "memory", "memory.db"));
check("lee las ideas de los repasos sin tocar la memoria", ideas.length === 5 && ideas.flatMap((r) => r.skills).length === 4 && !reviewedOf(join(agent, "nada.db")).length);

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

// ── Los que se abren cuando no toca: otra descripción ──
store.create({ name: "regar-plantas", description: "Todo sobre las plantas de la tienda.", body: `# Regar\n\n${steps}`, scope: "project", project });
const told: string[] = [];
const wrongly = (id: string, why: string) => {
  const u = new SkillUses(drafts.dir);
  u.add("regar-plantas", { session: id, at: Date.now() + 60_000, verdict: "unneeded", why });
  u.save();
};
const when = [{ description: "Úsalo cuando toque regar.", why: "x" }, { description: "Úsalo cuando toque regar las plantas de la tienda. Dice cuánta agua lleva cada una. No para comprar plantas.", why: "Solo se abre cuando toca regar." }];
const tuning = { ...deps, projects: [project], complete: async (_s: string, p: string) => (told.push(p), { text: JSON.stringify(when.shift()), model: "falso/m" }) };
const t0 = await care(tuning, ideas);
wrongly("x1", "Se pedía comprar plantas.");
check("una descripción incompleta no se toca, ni con un solo caso de más", t0.calls === 0 && (await care(tuning, ideas)).calls === 0 && !by("regar-plantas"), t0);
wrongly("x2", "Se pedía vender una planta.");
const t1 = await care(tuning, ideas);
const tuned = by("regar-plantas");
check("al segundo se propone otra descripción, sin cambiar el skill", t1.tuned === 1 && t1.calls === 2 && tuned.state === "open" && tuned.edits?.length === 0 && /No para comprar/.test(tuned.description!) && store.find("regar-plantas", project)?.description === "Todo sobre las plantas de la tienda." && /debe terminar con «No para/.test(told[1]) && /OTROS SKILLS:\n- publicar-pagina/.test(told[0]), t1);
check("y no se vuelve a proponer, ni si la descartas", (await care(tuning, ideas)).calls === 0 && !!drafts.discard(tuned.id) && (await care(tuning, ideas)).calls === 0);
drafts.undo(tuned.id, store);
drafts.apply(tuned.id, store);
check("al aplicarla cambia la descripción y nada más", /^Úsalo cuando toque regar las plantas/.test(store.find("regar-plantas", project)!.description) && readFileSync(store.find("regar-plantas", project)!.file, "utf8").includes(steps));
store.delete("regar-plantas", project);
rmSync(join(store.projectHome(project), ".trash"), { recursive: true });

// ── Decidir y deshacer ──
const text = () => readFileSync(store.find("publicar-pagina", null)!.file, "utf8");
const original = text();
const view = drafts.view(imp, store);
check("enseña cómo está y cómo quedaría", /El caché tarda\.$/m.test(view.before!) && /comando-13/.test(view.after!) && !view.stale);
drafts.apply(imp.id, store);
check("aplicar la mejora conserva todos los pasos", /comando-13/.test(text()) && Array.from({ length: 12 }, (_, i) => `comando-${i + 1}\``).every((c) => text().includes(c)));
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
const more = [{ session: S.d, at: 9, skills: [{ action: "create" as const, name: "sin-respuesta", why: "x" }] }];
answers["sin-respuesta"] = [new Error("sin conexión"), new Error("sin conexión"), new Error("sin conexión"), good("sin-respuesta")];
const tries = [await care(deps, more), await care(deps, more), await care(deps, more), await care(deps, more)];
check("sin respuesta lo vuelve a intentar, tres veces", tries.map((t) => t.failed).join() === "1,1,1,0" && by("sin-respuesta").state === "dropped" && by("sin-respuesta").problem === "sin conexión", tries);
answers["mucho"] = [];
const none = await care({ ...deps, complete: undefined }, [{ session: S.d, at: 9, skills: [{ action: "create", name: "mucho", why: "x" }] }]);
check("sin modelo con cuenta, las ideas esperan", none.left === 1 && by("mucho").state === "raw");
drafts.remove(by("mucho").id);

// Agregar un paso al principio renumera los demás: no es borrarlos.
const shiftedSteps = steps.split("\n").map((l, i) => l.replace(/^\d+\./, `${i + 2}.`)).join("\n");
const addFirst = (kept: string, why: string) => ({ decision: "improve", name: "publicar-pagina", edits: [{ old: steps, new: `1. Antes de nada corre \`cerrar-dia\`.\n${kept}` }], description: null, why });
const fixAt = (n: number) => [{ session: S.c, at: n, skills: [{ action: "patch" as const, name: "publicar-pagina", why: "Falta un paso al principio" }] }];
const again2 = () => drafts.list().filter((d) => d.name === "publicar-pagina" && d.from.session === S.c).forEach((d) => drafts.remove(d.id));
answers["publicar-pagina"] = [addFirst(shiftedSteps, "Faltaba cerrar el día.")];
const ins = await care(deps, fixAt(11));
const inserted = drafts.list(["open"]).find((d) => d.from.session === S.c && d.name === "publicar-pagina");
check("agregar un paso al principio pasa a la primera, sin perder ninguno", ins.calls === 1 && ins.proposed === 1 && !inserted?.lost, [ins, inserted?.problem]);
again2();
// Se le cae un comando: lo ve y lo regresa. Si insiste, pasa, y la tarjeta lo dice.
const dropped = shiftedSteps.replace("corre `comando-7`", "corre lo de siempre");
answers["publicar-pagina"] = [addFirst(dropped, "x"), addFirst(shiftedSteps, "x")];
asked["publicar-pagina"] = [];
const back = await care(deps, fixAt(12));
const fixedUp = drafts.list(["open"]).find((d) => d.from.session === S.c && d.name === "publicar-pagina");
check("si un comando desaparece, el modelo ve cómo queda y lo puede regresar", back.calls === 2 && !fixedUp?.lost && /Ya no dice: `comando-7`/.test(asked["publicar-pagina"][1]) && /quedaría así:[\s\S]*Antes de nada corre/.test(asked["publicar-pagina"][1]), [back, fixedUp?.lost]);
again2();
answers["publicar-pagina"] = [addFirst(dropped, "x"), addFirst(dropped, "x")];
await care(deps, fixAt(13));
check("si lo confirma, se propone y se dice qué ya no estaría", drafts.list(["open"]).find((d) => d.from.session === S.c && d.name === "publicar-pagina")?.lost?.join() === "comando-7");
again2();

// Con poco tiempo, primero lo que corrige un skill que ya usas.
answers["publicar-pagina"] = [{ decision: "no", why: "Ya lo dice." }];
const few = [{ session: S.b, at: 20, skills: [{ action: "create" as const, name: "idea-vieja", why: "x" }] }, { session: S.c, at: 30, skills: [{ action: "patch" as const, name: "publicar-pagina", why: "Un paso está mal" }] }];
const short = await care({ ...deps, maxCalls: 1 }, few);
check("con poco tiempo, corregir va antes que crear", short.calls === 1 && by("idea-vieja").state === "raw" && drafts.list(["dropped"]).some((d) => d.name === "publicar-pagina"), short);
drafts.remove(by("idea-vieja").id);

// ── ¿Sirvieron? ──
const DAY = 86_400_000;
const used = (id: string, name: string, said: string) => {
  const f = talk(id, project, said);
  writeFileSync(f, `${readFileSync(f, "utf8")}\n${JSON.stringify({ type: "custom", customType: "pilas-skill-use", data: { name } })}\n`);
  return f;
};
const pub = store.find("publicar-pagina", null)!;
const verdicts: Record<string, object> = {
  bien: { verdict: "helped", why: "Siguió los pasos.", fix: null },
  mal: { verdict: "failed", why: "El paso 3 ya no es así.", fix: "El paso 3 usa comando-3 --nuevo." },
  "de más 1": { verdict: "unneeded", why: "Se pedía revisar el blog.", fix: null },
  "de más 2": { verdict: "unneeded", why: "Se pedía otra página.", fix: null },
  "sin prueba": { verdict: "failed", why: "Falló algo.", fix: null },
};
const said: string[] = [];
const judge = async (system: string, prompt: string) => {
  said.push(prompt);
  if (/di si sirvió/.test(system)) return { text: JSON.stringify(verdicts[Object.keys(verdicts).find((k) => prompt.includes(`caso ${k}.`))!]), model: "falso/m" };
  if (/Escribes la descripción/.test(system)) return { text: JSON.stringify({ description: "Úsalo cuando haya que publicar la página principal. Sube y revisa. No para el blog ni para otras páginas.", why: "Se abría con otras páginas." }), model: "falso/m" };
  return { text: JSON.stringify({ decision: "improve", name: "publicar-pagina", edits: [{ old: "3. Paso número 3: corre \`comando-3\`", new: "3. Paso número 3: corre \`comando-3 --nuevo\`" }], description: null, why: "El paso 3 cambió." }), model: "falso/m" };
};
const deaf = [{ session: used("sordo", "publicar-pagina", "caso bien."), at: Date.now() + 500, skills: [] }];
const lost: number[] = [];
for (let i = 0; i < 5; i++) lost.push((await care({ ...deps, complete: async () => ({ text: "no sé", model: "falso/m" }) }, deaf)).calls);
check("si el modelo no sabe decir si sirvió, a la tercera se deja: no gasta cada media hora", lost.join() === "1,1,1,0,0" && !new SkillUses(drafts.dir).of("publicar-pagina").length, lost);
const later = Date.now() + 1000;
const seen = Object.keys(verdicts).map((k, i) => ({ session: used(`u${i}`, "publicar-pagina", `caso ${k}.`), at: later + i, skills: [] }));
const old1 = { session: used("viejo", "publicar-pagina", "caso bien."), at: Date.now() - 60 * DAY, skills: [] };
const j1 = await care({ ...deps, complete: judge }, [...seen, old1]);
const verdict = new SkillUses(drafts.dir).of("publicar-pagina").map((u) => u.verdict).join();
check("juzga una vez cada uso, y no los de hace mucho", j1.judged === 5 && verdict === "helped,failed,unneeded,unneeded,helped" && (await care({ ...deps, complete: judge }, [...seen, old1])).calls === 0, [j1, verdict]);
const fixed = drafts.list(["open"]).find((d) => d.name === "publicar-pagina" && d.edits?.length && /--nuevo/.test(d.edits[0].new));
check("un paso que falló termina en una corrección propuesta, sin cambiar el skill", !!fixed && fixed.from.session === seen[1].session && !/--nuevo/.test(readFileSync(pub.file, "utf8")) && said.some((x) => /IDEA \(mejorar «publicar-pagina»\): El paso 3 usa/.test(x)));
const precise = drafts.list(["open"]).find((d) => d.name === "publicar-pagina" && /otras páginas/.test(d.description ?? ""));
check("abrirlo dos veces sin venir al caso propone precisar cuándo se usa", !!precise && said.some((x) => /SE ABRIÓ SIN VENIR AL CASO[^\n]*\n- Se pedía revisar el blog\.\n- Se pedía otra página\./.test(x)));

// ── Retirar ──
const base = { ...pub, uses: 0, lastUsed: undefined, created: undefined, updated: Date.now() - 100 * DAY };
const u = (verdict: "helped" | "unneeded" | "failed", at = Date.now()) => ({ session: String(Math.random()), at, verdict, why: "" });
check("sin usarse en tres meses se propone retirarlo; usado hace poco, no", /no se ha usado ni una vez/.test(retireReason(base, []) ?? "") && /Lleva 3 meses/.test(retireReason({ ...base, uses: 4, lastUsed: Date.now() - 95 * DAY }, []) ?? "") && retireReason({ ...base, uses: 4, lastUsed: Date.now() - 5 * DAY }, []) === null && retireReason({ ...base, updated: Date.now() - DAY }, []) === null);
const busy = { ...base, uses: 9, lastUsed: Date.now() };
check("tampoco se queda el que se abre y nunca ayuda; uno corregido empieza de cero", /no ayudó en ninguna/.test(retireReason(busy, [u("unneeded"), u("failed"), u("unneeded")]) ?? "") && retireReason(busy, [u("unneeded"), u("helped"), u("unneeded")]) === null && retireReason({ ...busy, updated: Date.now() }, [u("unneeded", 1), u("unneeded", 2), u("unneeded", 3)]) === null);
store.create({ name: "adornar-navidad", description: "Úsalo cuando toque adornar la tienda. Dice qué va dónde. No para otras fechas.", body: `# Adornar\n\n${steps}`, scope: "project", project });
const adorno = store.find("adornar-navidad", project)!;
const past = new Date(Date.now() - 120 * DAY);
writeFileSync(adorno.file, readFileSync(adorno.file, "utf8").replace(/(created|updated): "[^"]+"/g, `$1: "${past.toISOString().slice(0, 10)}"`));
utimesSync(adorno.file, past, past);
const quiet = { ...deps, projects: [project], complete: undefined };
await care(quiet, []);
const bye = drafts.list(["open"]).find((d) => d.action === "retire")!;
check("la propuesta de retirar no necesita modelo ni quita nada sola", bye?.name === "adornar-navidad" && !!store.find("adornar-navidad", project));
drafts.apply(bye.id, store);
const gone = !store.find("adornar-navidad", project) && store.gone(project).some((g) => g.name === "adornar-navidad" && g.why === "retired");
drafts.undo(bye.id, store);
check("retirarlo se puede deshacer, y si decides que se quede no insiste", gone && !!store.find("adornar-navidad", project) && !!drafts.discard(bye.id) && (await care(quiet, [])).proposed === 0);
store.delete("adornar-navidad", project);
for (const d of [fixed!, precise!]) drafts.remove(d.id);

// ── Conversaciones largas ──
const long = Array.from({ length: 4000 }, (_, i) => (i === 700 ? "ASISTENTE: el inventario se cuenta con contador --todo" : `ASISTENTE: renglón cualquiera número ${i}`)).join("\n");
const pick = piecesFor(long, "contar inventario con contador --todo", 20_000);
check("de una conversación larga lee lo que habla de la idea y el final", pick.length <= 21_000 && pick.includes("contador --todo") && pick.includes("número 3999") && pick.includes("[…]"));
check("agregar a un renglón no cuenta como quitarlo", cutOf("a uno\nb dos", "a uno y más\nb dos") === 0 && cutOf("aaaa\nbbbb", "bbbb") === 0.5 && cutOf("1. uno\n2. dos", "1. cero\n2. uno\n3. dos") === 0);
check("los comandos se comparan también dentro de bloques", lostCode("corre `npm test`\n```sh\nnpm run build\nls\n```\n", "corre `npm test`\n```sh\nls\n```\n").join() === "npm run build");

// ── El ayudante, como lo llama la ventana ──
const helper = (input: object) => {
  const p = spawnSync(process.execPath, [fileURLToPath(new URL("../helpers/skills.ts", import.meta.url))], { input: JSON.stringify({ projects: [{ id: "general", name: "General", folder: general }, { id: "p1", name: "Tienda", folder: project }], ...input }), encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: agent } });
  return JSON.parse(p.stdout.trim().split("\n").pop() || "{}");
};
const o = helper({ op: "overview" });
check("la ventana ve skills, borradores con su lugar y lo que viene con Pilas", o.skills.length === 1 && o.drafts.find((d: any) => d.name === "contar-inventario").place.name === "Tienda" && o.shipped.some((s: any) => s.name === "office") && o.waiting === 0 && o.tokens.general > 0 && o.gone[0].project.name === "Tienda", o);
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
