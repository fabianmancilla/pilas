/**
 * Skills desde la ventana (docs/UX-SKILLS.md): el único camino para que Pilas (Rust, src-tauri/src/skills.rs) vea y
 * cambie los skills y sus borradores. Una operación por llamada, con las mismas reglas que dentro de una
 * conversación (engine/lib/skills-store.ts).
 *
 *   echo '{"op":"overview","projects":[{"id":"…","name":"…","folder":"…"}]}' | node engine/helpers/skills.ts
 *   → {"skills":[…],"drafts":[…],…}   ó   {"error":"…"}
 *
 * Operaciones: overview · apply · discard · undo (un borrador, `id`) · delete · restore · adopt (un skill) ·
 * place (un skill: de `project` a `to`; `null` = para todo) ·
 * care (escribe los borradores pendientes; `noModel`: solo recoge las ideas) · move-project (`from`, `to`) ·
 * export (`dry`: solo revisar) · import (`content`) · file (un archivo de un borrador, para leerlo).
 * `projects` lo pone Rust desde la base; la ventana solo manda `project` (su id). Con PI_CODING_AGENT_DIR = la
 * carpeta del agente.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { leave } from "../lib/helper-exit.ts";
import { writeFileAtomic } from "../lib/json-file.ts";
import { pilasDir } from "../lib/pilas-home.ts";
import { projectRoot } from "../lib/project.ts";
import { care, type CareReport, reviewedOf, toTune } from "../lib/skill-care.ts";
import { draftId, DraftStore } from "../lib/skill-drafts.ts";
import { packSkills, unpackSkills } from "../lib/skill-package.ts";
import { SkillUses } from "../lib/skill-uses.ts";
import { parseSkill, type SkillInfo, SkillStore } from "../lib/skills-store.ts";
import { BUILTIN_SKILLS, skillSet } from "../lib/skills-turn.ts";

type Project = { id: string; name: string; folder: string; archived?: boolean };
type Input = Record<string, any> & { op?: string; projects?: Project[] };

const GENERAL = "general"; // src-tauri/src/db.rs › GENERAL
const agentDir = () => process.env.PI_CODING_AGENT_DIR?.trim() || join(pilasDir(), "agent");

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const input = JSON.parse((await readStdin()) || "{}") as Input;
const dir = agentDir();
const store = new SkillStore(join(dir, "skills"));
const drafts = new DraftStore(dir);
const CARE = join(drafts.dir, "care.json");
/** Los proyectos con la clave que usan los skills (la raíz de su repositorio). General no es uno. */
const projects = (input.projects ?? []).map((p) => ({ ...p, key: projectRoot(p.folder) }));
const real = projects.filter((p) => p.id !== GENERAL);
/** La carpeta del proyecto que pide la ventana (por id), o `null` = general. */
function keyOf(id: unknown): string | null {
  if (id === undefined || id === null) return null;
  const p = real.find((x) => x.id === id);
  if (!p) throw new Error("ese proyecto ya no existe");
  return p.key;
}

/** Lo que cuesta tenerlos a la vista en cada mensaje: nombre, descripción y ruta (estimado). */
const tokensOf = (list: Array<{ name: string; description: string; file: string }>) => Math.round(list.reduce((n, s) => n + s.name.length + s.description.length + s.file.length + 30, 0) / 3.5);

function overview() {
  const uses = new SkillUses(drafts.dir);
  const nameOf = (key: string | null) => (key ? real.find((p) => p.key === key) : undefined);
  const view = (s: SkillInfo, key: string | null) => {
    const p = nameOf(key);
    const judged = uses.of(s.name);
    return { ...s, dir: undefined, ...(judged.length ? { judged: judged.length, helped: judged.filter((u) => u.verdict === "helped").length } : {}), ...(p ? { project: { id: p.id, name: p.name } } : {}), ...(s.place === "repo" ? { shared: store.tracked(s) } : {}) };
  };
  const general = store.list(null);
  const keys = [...new Set(real.map((p) => p.key))];
  const own = keys.map((key) => ({ key, list: store.list(key).filter((s) => s.scope === "project") }));
  const shipped = skillSet(new SkillStore(join(dir, "ninguno")), null, BUILTIN_SKILLS).map((s) => ({ name: s.name, file: s.file, description: parseSkill(readFileSync(s.file, "utf8")).meta.description ?? "" }));
  const base = tokensOf([...general, ...shipped]);
  const place = (project: string | null) => {
    const p = nameOf(project);
    return p ? { id: p.id, name: p.name } : project ? { name: project.split(/[\\/]/).pop() } : undefined;
  };
  const all = drafts.list();
  return {
    skills: [...general.map((s) => view(s, null)), ...own.flatMap(({ key, list }) => list.map((s) => view(s, key)))],
    shipped,
    drafts: all.filter((d) => d.state === "open").map((d) => ({ ...drafts.view(d, store), place: place(d.project) })),
    decided: all
      .filter((d) => d.decidedAt || d.state === "dropped")
      .sort((a, b) => (b.decidedAt ?? b.at) - (a.decidedAt ?? a.at))
      .slice(0, 60)
      .map(({ body: _b, edits: _e, ...d }) => ({ ...d, place: place(d.project) })),
    waiting: all.filter((d) => d.state === "raw").length,
    gone: [...store.gone(null).map((g) => ({ ...g, project: undefined })), ...keys.flatMap((key) => store.gone(key).filter((g) => g.scope === "project").map((g) => ({ ...g, project: place(key) })))],
    tokens: { general: base, projects: Object.fromEntries(own.filter((o) => o.list.length).map((o) => [nameOf(o.key)!.id, base + tokensOf(o.list)])) },
    care: existsSync(CARE) ? JSON.parse(readFileSync(CARE, "utf8")) : null,
  };
}

async function runCare() {
  const reviewed = reviewedOf(join(dir, "memory", "memory.db"));
  const keys = [...new Set(real.map((p) => p.key))];
  const uses = new SkillUses(drafts.dir);
  const tune = [null, ...keys].some((key) => toTune(key, { store, drafts }, uses).length);
  const news = reviewed.some((r) => r.skills.some((s) => !drafts.get(draftId(r.session, s.name))));
  const pending = drafts.list(["raw"]).length > 0 || news || tune || uses.pending(reviewed).length > 0;
  // El modelo principal, y nunca uno local: esto corre sin nadie mirando. Sin nada pendiente ni se busca.
  const { helperModel } = await import("../lib/helper-model.ts");
  const model = pending && !input.noModel ? await helperModel({ model: input.model, remoteOnly: true }) : undefined;
  const loose = projects.filter((p) => p.id === GENERAL).map((p) => p.key);
  const report: CareReport & { model?: string } = { ...(await care({ store, drafts, complete: model?.complete, loose, projects: keys, maxCalls: input.maxCalls }, reviewed)), model: model?.name };
  if (report.ideas || report.calls || report.proposed) writeFileAtomic(CARE, JSON.stringify(report));
  return report;
}

async function main(): Promise<unknown> {
  const id = String(input.id ?? "");
  const name = String(input.name ?? "");
  switch (input.op) {
    case "overview":
      return overview();
    case "apply":
      return drafts.apply(id, store);
    case "discard":
      return drafts.discard(id);
    case "undo":
      return drafts.undo(id, store);
    case "delete":
      return { backup: store.delete(name, keyOf(input.project)) };
    case "restore":
      return store.restore(String(input.backup ?? ""), keyOf(input.project));
    case "adopt":
      return store.adopt(name, keyOf(input.project) ?? "");
    case "place": {
      const from = keyOf(input.project);
      const to = keyOf(input.to);
      // Uno para todo taparía al que otro proyecto tenga con ese nombre.
      const other = to ? undefined : real.find((p) => p.key !== from && store.list(p.key).some((s) => s.name === name && s.scope === "project"));
      if (other) throw new Error(`«${other.name}» tiene otro skill «${name}»: quita o cambia ese primero`);
      return store.place(name, from, to);
    }
    case "export":
      return packSkills(store, { project: keyOf(input.project), title: String(input.title ?? "").trim() || "Pilas", dry: !!input.dry, dir: typeof input.dir === "string" && input.dir ? input.dir : undefined });
    case "import":
      return unpackSkills(store, drafts, { content: String(input.content ?? ""), project: keyOf(input.project) });
    case "file": {
      const f = drafts.get(id)?.files?.find((x) => x.path === input.path);
      if (!f) throw new Error("ese archivo ya no está");
      const data = readFileSync(join(drafts.filesDir(id), f.path));
      return { text: data.includes(0) ? null : data.toString("utf8") };
    }
    case "move-project": {
      // Cambiaste la carpeta de un proyecto (lo pide Rust): lo suyo se va con él.
      const from = String(input.from ?? "");
      const to = String(input.to ?? "");
      if (!from || !to) return { moved: 0 };
      const moved = store.moveProject(from, to);
      for (const d of drafts.list()) if (d.project === from) drafts.put({ ...d, project: to });
      return { moved };
    }
    case "care":
      return runCare();
    default:
      throw new Error(`operación de skills desconocida: ${input.op}`);
  }
}

main().then(
  (out) => {
    process.stdout.write(`${JSON.stringify(out)}\n`);
    leave(0);
  },
  (err) => {
    process.stdout.write(`${JSON.stringify({ error: err instanceof Error ? err.message : String(err) })}\n`);
    leave(1);
  },
);
