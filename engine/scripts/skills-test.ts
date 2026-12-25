// node engine/scripts/skills-test.ts  — prueba el almacén de skills en una carpeta temporal.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdits, SkillStore, parseSkill } from "../lib/skills-store.ts";
import { guardSkillFile, skillOfFile } from "../lib/skills-turn.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pilas-skills-José-"))); // con acento: así puede llamarse tu usuario
const proj = join(root, "proyecto");
const store = new SkillStore(join(root, "global"));
let fail = 0;
const check = (name: string, ok: boolean, extra = "") => {
  if (!ok) fail++;
  console.log(`${ok ? "ok   " : "FALLA"} ${name}${extra ? `  (${extra})` : ""}`);
};
const throws = (fn: () => unknown, re: RegExp) => {
  try {
    fn();
    return "no lanzó";
  } catch (e) {
    return re.test(String(e)) ? true : String(e);
  }
};

const body = "# Publicar Pilas\n\n1. `npm run tauri build`\n2. Verifica que no abre consola.\n3. Copia el instalador de src-tauri/target/release/bundle.";
const desc = "Úsalo cuando haya que generar el instalador de Pilas. Compila release y verifica que no abra consola.";

const s = store.create({ name: "publicar-pilas", description: desc, body, scope: "global", project: null, source: "sesion.jsonl" });
const parsed = parseSkill(readFileSync(s.file, "utf8"));
check("crea SKILL.md con frontmatter válido", parsed.meta.name === "publicar-pilas" && parsed.meta.description === desc && parsed.meta["metadata.author"] === "pilas");
check("lista el skill", store.list(null).length === 1 && store.list(null)[0].author === "pilas");
check("rechaza duplicado", throws(() => store.create({ name: "publicar-pilas", description: desc, body, scope: "global", project: null }), /ya existe/) === true);
check("rechaza nombre inválido", throws(() => store.create({ name: "Mal Nombre", description: desc, body, scope: "global", project: null }), /nombre inválido/) === true);
check("rechaza descripción larga", throws(() => store.create({ name: "x-largo", description: "a".repeat(301), body, scope: "global", project: null }), /pasa de/) === true);
check("rechaza contenido trivial", throws(() => store.create({ name: "x-corto", description: desc, body: "hola", scope: "global", project: null }), /muy corto/) === true);
check(
  "rechaza secretos",
  throws(() => store.create({ name: "x-secreto", description: desc, body: `${body}\napi_key = "abcdEFGH1234ijklMNOP5678"`, scope: "global", project: null }), /secreto/) === true,
);
check("scope project requiere proyecto", throws(() => store.create({ name: "x-p", description: desc, body, scope: "project", project: null }), /requiere/) === true);

const p = store.patch({ name: "publicar-pilas", project: null, old: "3. Copia", new: "3. Firma y copia" });
check("patch aplica y respalda", readFileSync(p.skill.file, "utf8").includes("3. Firma y copia") && existsSync(p.backup));
check("patch conserva autor", parseSkill(readFileSync(p.skill.file, "utf8")).meta["metadata.author"] === "pilas");
check("patch exige texto existente", throws(() => store.patch({ name: "publicar-pilas", project: null, old: "no existe", new: "x" }), /no encontré/) === true);

const w = store.writeFile({ name: "publicar-pilas", project: null, path: "references/firmas.md", content: "# Firmas\nDetalles." });
check("write_file en references", existsSync(w.file) && !w.isScript);
check("write_file en scripts marca script", store.writeFile({ name: "publicar-pilas", project: null, path: "scripts/build.ps1", content: "npm run tauri build" }).isScript);
check("write_file bloquea escapar con ..", throws(() => store.writeFile({ name: "publicar-pilas", project: null, path: "../../evil.md", content: "x" }), /no permitida/) === true);
check("write_file bloquea carpetas no previstas", throws(() => store.writeFile({ name: "publicar-pilas", project: null, path: "SKILL.md", content: "x" }), /no permitida/) === true);

store.create({ name: "convenciones-repo", description: "Úsalo al editar este repo: convenciones de commits y estructura de carpetas del proyecto.", body, scope: "project", project: proj });
const home = store.projectHome(proj);
check("el de un proyecto se guarda en Pilas, fuera de su carpeta", existsSync(join(home, "convenciones-repo", "SKILL.md")) && !existsSync(join(proj, ".pi")) && store.list(proj).length === 2 && store.list(null).length === 1);
check("y se sabe de qué proyecto es", JSON.parse(readFileSync(join(home, "project.json"), "utf8")).path === proj);

store.markUsed("publicar-pilas");
store.markUsed("publicar-pilas");
check("cuenta usos", store.find("publicar-pilas", null)?.uses === 2);
check("reconoce SKILL.md leído", skillOfFile(store, null, s.file) === "publicar-pilas");

// Para qué vale: de un proyecto a todos, y de vuelta.
const all = store.place("convenciones-repo", proj, null);
check("uno de un proyecto pasa a valer para todos, con sus archivos", all.scope === "global" && store.find("convenciones-repo", null)?.dir === all.dir && !existsSync(join(home, "convenciones-repo")));
store.markUsed("convenciones-repo");
check("y de vuelta, sin perder sus usos", store.place("convenciones-repo", null, proj).scope === "project" && store.find("convenciones-repo", proj)?.uses === 1 && !store.find("convenciones-repo", null));
check("no tapa a otro con el mismo nombre", (() => {
  const otro = join(root, "otro-proyecto");
  store.create({ name: "convenciones-repo", description: "Úsalo al editar el otro repo: convenciones de commits y carpetas.", body, scope: "project", project: otro });
  const r = throws(() => store.place("convenciones-repo", proj, otro), /ya hay otro/);
  store.delete("convenciones-repo", otro);
  return r === true;
})());
check("solo mueve el que está ahí", throws(() => store.place("no-existe", proj, null), /no existe/) === true);

const bk = store.delete("publicar-pilas", null);
check("delete borra y deja respaldo completo", !existsSync(s.dir) && ["SKILL.md", "references/firmas.md", "scripts/build.ps1"].every((f) => existsSync(join(bk, f))));
check(".trash no se lista como skill", store.list(null).length === 0 && readdirSync(join(root, "global")).includes(".trash"));

const back = store.restore(bk, null);
check("recuperar uno borrado lo regresa completo", back.name === "publicar-pilas" && existsSync(join(back.dir, "references", "firmas.md")) && store.gone(null).length === 0);
check("solo se recupera un respaldo de verdad", throws(() => store.restore(join(root, "otra", ".trash", "x"), null), /ya no está/) === true && throws(() => store.restore(join(root, "global", "publicar-pilas"), null), /ya no está/) === true);

// ── Mejorar sin dañar ──
const old = "---\nname: de-otro\ndescription: >-\n  Úsalo cuando haya que pasar\n  un texto a otro formato.\nlicense: MIT\ncompatibility: node 22\nmetadata:\n  author: ana\n---\n\n# Pasos\n\n1. Abre el archivo con el programa.\n2. Guárdalo en el formato nuevo.\n3. Compara los dos antes de borrar nada.\n";
mkdirSync(join(root, "global", "de-otro"), { recursive: true });
writeFileSync(join(root, "global", "de-otro", "SKILL.md"), old);
check("lee una descripción de varias líneas", store.find("de-otro", null)?.description === "Úsalo cuando haya que pasar un texto a otro formato.");
const e = store.edit({ name: "de-otro", project: null, edits: [{ old: "2. Guárdalo", new: "2. Revisa los acentos.\n3. Guárdalo" }, { old: "3. Compara", new: "4. Compara" }] });
const now = readFileSync(e.skill.file, "utf8");
check("varios cambios de una vez, sin tocar lo demás del encabezado", /2\. Revisa los acentos\.\n3\. Guárdalo/.test(now) && /4\. Compara/.test(now) && /license: MIT\ncompatibility: node 22/.test(now) && /description: >-\n  Úsalo/.test(now) && parseSkill(now).meta["metadata.author"] === "ana" && !!parseSkill(now).meta["metadata.updated"], now);
store.edit({ name: "de-otro", project: null, description: "Úsalo cuando haya que convertir un texto. No para hojas de cálculo." });
const again = parseSkill(readFileSync(e.skill.file, "utf8"));
check("cambiar solo la descripción", again.meta.description === "Úsalo cuando haya que convertir un texto. No para hojas de cálculo." && again.meta.license === "MIT" && /Revisa los acentos/.test(again.body));
check("si un cambio no cabe, no se hace ninguno", throws(() => store.edit({ name: "de-otro", project: null, edits: [{ old: "1. Abre", new: "1. Cierra" }, { old: "no está", new: "x" }] }), /no encontré.*cambio 2/) === true && /1\. Abre/.test(readFileSync(e.skill.file, "utf8")));
check("un texto repetido se rechaza, y uno con $ se respeta", throws(() => applyEdits("a a", [{ old: "a", new: "b" }]), /2 veces/) === true && applyEdits("x", [{ old: "x", new: "$& $1" }]) === "$& $1");
check("dejarlo igual no cuenta como mejora", throws(() => store.edit({ name: "de-otro", project: null, edits: [] }), /queda igual/) === true);

// ── Editar los archivos a mano ──
const sk = store.find("de-otro", null)!;
check("editar un SKILL.md directo se rechaza y dice cómo", /skill_manage/.test(guardSkillFile(store, null, sk.file) ?? "") && /mcp__pilas__skill_manage/.test(guardSkillFile(store, null, sk.file, "mcp__pilas__skill_manage") ?? ""));
const backups = () => readdirSync(join(root, "global", ".trash")).filter((x) => x.startsWith("de-otro-")).length;
const before = backups();
check("otro archivo del skill se deja, con respaldo antes", guardSkillFile(store, null, join(sk.dir, "scripts", "nuevo.sh")) === undefined && backups() === before + 1);
check("lo que no es de un skill ni se mira", guardSkillFile(store, null, join(proj, "SKILL.md")) === undefined && guardSkillFile(store, proj, join(root, "global", "otro", "a.md")) === undefined && backups() === before + 1);

// ── Respaldos ──
for (let i = 0; i < 8; i++) store.backup(sk, "patch");
const trash = join(root, "global", ".trash");
const dated = readdirSync(trash).filter((x) => x.startsWith("de-otro-")).sort();
check("los respaldos recientes se quedan todos", dated.length === before + 9);
for (const d of dated) {
  const past = d.replace(/^de-otro-\d{4}/, "de-otro-2020");
  mkdirSync(join(trash, past), { recursive: true });
  rmSync(join(trash, d), { recursive: true });
}
store.backup(sk, "patch");
check("de los viejos quedan los últimos", readdirSync(trash).filter((x) => x.startsWith("de-otro-")).length === 5, String(readdirSync(trash).length));
const olds = join(trash, "viejo-1797000000000-deleted");
mkdirSync(olds);
writeFileSync(join(olds, "SKILL.md"), old.replace("de-otro", "viejo"));
check("los respaldos de versiones anteriores también se recuperan", store.gone(null).some((g) => g.name === "viejo" && g.why === "deleted" && g.at === 1797000000000));

// ── Los que trae el repositorio ──
const inRepo = (name: string) => {
  mkdirSync(join(proj, ".pi", "skills", name), { recursive: true });
  writeFileSync(join(proj, ".pi", "skills", name, "SKILL.md"), old.replace("de-otro", name));
};
inRepo("suelto");
inRepo("del-equipo");
const git = (...a: string[]) => spawnSync("git", ["-C", proj, ...a], { encoding: "utf8" });
git("init", "-q");
git("add", ".pi/skills/del-equipo");
const repo = store.list(proj).filter((x) => x.place === "repo");
check("se leen los de la carpeta del proyecto y se sabe cuál es del equipo", repo.length === 2 && store.tracked(repo.find((x) => x.name === "del-equipo")!) && !store.tracked(repo.find((x) => x.name === "suelto")!));
store.adopt("suelto", proj);
check("sacar uno de la carpeta lo guarda en Pilas", store.find("suelto", proj)?.place === "pilas" && !existsSync(join(proj, ".pi", "skills", "suelto")) && existsSync(join(proj, ".pi", "skills", "del-equipo")));
check("uno del equipo no se saca", throws(() => store.adopt("del-equipo", proj), /es de todos/) === true && existsSync(join(proj, ".pi", "skills", "del-equipo")));

rmSync(root, { recursive: true, force: true });
console.log(fail ? `\n${fail} fallas` : "\ntodo OK");
process.exit(fail ? 1 : 0);
