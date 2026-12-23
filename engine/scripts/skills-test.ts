// node engine/scripts/skills-test.ts  — prueba el almacén de skills en una carpeta temporal.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillStore, parseSkill } from "../lib/skills-store.ts";

const root = mkdtempSync(join(tmpdir(), "pilas-skills-José-")); // con acento: así puede llamarse tu usuario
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
check("rechaza descripción larga", throws(() => store.create({ name: "x-largo", description: "a".repeat(300), body, scope: "global", project: null }), /pasa de/) === true);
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
check("skill de proyecto en .pi/skills", existsSync(join(proj, ".pi", "skills", "convenciones-repo", "SKILL.md")) && store.list(proj).length === 2 && store.list(null).length === 1);

store.markUsed("publicar-pilas");
store.markUsed("publicar-pilas");
check("cuenta usos", store.find("publicar-pilas", null)?.uses === 2);
check("reconoce SKILL.md leído", store.skillOfFile(s.file, null) === "publicar-pilas");

const bk = store.delete("publicar-pilas", null);
check("delete borra y deja respaldo completo", !existsSync(s.dir) && ["SKILL.md", "references/firmas.md", "scripts/build.ps1"].every((f) => existsSync(join(bk, f))));
check(".trash no se lista como skill", store.list(null).length === 0 && readdirSync(join(root, "global")).includes(".trash"));

rmSync(root, { recursive: true, force: true });
console.log(fail ? `\n${fail} fallas` : "\ntodo OK");
process.exit(fail ? 1 : 0);
