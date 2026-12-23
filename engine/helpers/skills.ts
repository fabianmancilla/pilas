/**
 * Crear o mejorar un skill desde la UI (Proyecto › Notas y skills, Ajustes) con un borrador de la
 * retrospectiva, con las mismas reglas que dentro de Pi (engine/lib/skills-store.ts): validación,
 * sin secretos y respaldo en .trash al mejorar. Es lo que hacía `/pilas-skill-apply`, sin necesitar
 * un proceso de Pi vivo.
 *
 *   echo '{"candidate":{…},"project":"C:\\ruta\\del\\proyecto"|null,"source":"…"}' | node engine/helpers/skills.ts
 *   → {"ok":true,"action":"created"|"patched","name":"…","file":"…"}   ó   {"error":"…"}
 *
 * Lo lanza Rust (src-tauri/src/knowledge.rs) con PI_CODING_AGENT_DIR = carpeta del agente de Pilas.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSkill, SkillStore } from "../lib/skills-store.ts";
import { pilasDir } from "../lib/pilas-home.ts";
import { leave } from "../lib/helper-exit.ts";

type Candidate = { action?: "create" | "patch"; name?: string; description?: string; body?: string; scope?: "global" | "project" };

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const input = JSON.parse((await readStdin()) || "{}") as { candidate?: Candidate; project?: string | null; source?: string | null };
  const c = input.candidate;
  if (!c?.name || !c?.body) throw new Error("borrador incompleto");
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(pilasDir(), "agent");
  const store = new SkillStore(join(agentDir, "skills"));
  const project = input.project ?? null;

  const existing = store.find(c.name, project);
  if (existing) {
    const current = parseSkill(readFileSync(existing.file, "utf8")).body;
    const r = store.patch({ name: c.name, project, old: current, new: c.body, description: c.description || undefined });
    return { ok: true, action: "patched", name: r.skill.name, file: r.skill.file };
  }
  const s = store.create({
    name: c.name,
    description: c.description ?? "",
    body: c.body,
    scope: c.scope === "project" ? "project" : "global",
    project,
    source: input.source ?? null,
  });
  return { ok: true, action: "created", name: s.name, file: s.file };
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
