/**
 * Pilas · skills propios. Pilas escribe y mejora sus propios procedimientos (Agent Skills).
 *
 * - Herramienta `skill_manage` (create | patch | write_file | delete) sobre engine/lib/skills-store.ts:
 *   frontmatter generado, límites de tamaño, sin secretos, respaldo en .trash antes de cambiar.
 * - Antes de crear compara la descripción con los skills existentes (embeddings): si se parece
 *   mucho, pide mejorar el existente en vez de duplicar.
 * - Registra qué skills se usan (cuando el modelo lee un SKILL.md) → contador en la UI y entrada
 *   `pilas-skill-use` en la sesión para que la retrospectiva juzgue si sirvieron.
 * - Permisos (engine/lib/policy.ts): crear/mejorar no pregunta en modo seguro; scripts y borrar sí.
 * - Los skills nuevos entran a la lista del prompt en la próxima sesión (Pi los descubre al arrancar);
 *   en la sesión actual el modelo ya conoce su contenido.
 * Widget "pilas:skills"; comandos /pilas-skills, /pilas-skill-delete <nombre>.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { cosine } from "../lib/embedder.ts";
import { memoryRuntime } from "../lib/memory-runtime.ts";
import { projectRoot } from "../lib/project.ts";
import { MAX_DESC, SkillStore, parseSkill, type Scope } from "../lib/skills-store.ts";

const WIDGET_KEY = "pilas:skills";
const SIMILAR = 0.86; // descripción casi igual a la de otro skill → mejorar ese
const PROMPT_WARN_TOKENS = 1500; // aviso cuando las descripciones ya pesan mucho en cada prompt

type UI = { setWidget: (k: string, l: string[] | undefined) => void; notify: (m: string, t?: "info" | "warning" | "error") => void };

export default function (pi: ExtensionAPI) {
  const store = new SkillStore(join(getAgentDir(), "skills"));
  const { embedder } = memoryRuntime();
  let ui: UI | undefined;
  let cwd = process.cwd();
  let sessionFile: string | null = null;
  const project = () => projectRoot(cwd);

  const publish = () => {
    if (!ui) return;
    const skills = store.list(project());
    const promptTokens = Math.round(skills.reduce((a, s) => a + s.name.length + s.description.length + s.file.length + 30, 0) / 3.5);
    try {
      ui.setWidget(WIDGET_KEY, [
        JSON.stringify({
          v: 1,
          promptTokens,
          warn: promptTokens > PROMPT_WARN_TOKENS,
          skills: skills.map(({ name, description, scope, author, uses, lastUsed, updated, file }) => ({ name, description, scope, author, uses, lastUsed, updated, file })),
        }),
      ]);
    } catch {
      /* UI no lista */
    }
  };

  pi.on("session_start", async (_e, ctx: any) => {
    ui = ctx.ui as UI;
    cwd = ctx.cwd;
    sessionFile = ctx.sessionManager.getSessionFile?.() ?? null;
    publish();
  });

  // Uso: el modelo "carga" un skill leyendo su SKILL.md.
  // (tool_execution_end no trae los argumentos; tool_result sí trae `input`.)
  pi.on("tool_result", async (event: any, ctx: any) => {
    if (event.toolName !== "read" || event.isError) return;
    const path = event.input?.path;
    if (typeof path !== "string" || !/SKILL\.md$/i.test(path)) return;
    const name = store.skillOfFile(resolve(ctx.cwd, path), project());
    if (!name) return;
    store.markUsed(name);
    pi.appendEntry("pilas-skill-use", { name });
    publish();
  });

  async function similarTo(description: string): Promise<{ name: string; score: number } | undefined> {
    const others = store.list(project());
    if (!others.length || !(await embedder.ready(5000))) return undefined;
    const q = await embedder.embedDocument(description);
    let best: { name: string; score: number } | undefined;
    for (const s of others) {
      const score = cosine(q, await embedder.embedDocument(s.description));
      if (!best || score > best.score) best = { name: s.name, score };
    }
    return best && best.score >= SIMILAR ? best : undefined;
  }

  pi.registerTool({
    name: "skill_manage",
    label: "Skills",
    description:
      "Create or improve your own skills (reusable procedures, loaded on demand). create: name + description (one line: what it does and when to use it) + body (markdown steps, pitfalls, verification). patch: exact old→new replacement in SKILL.md and/or new description. write_file: supporting file under references/, scripts/, templates/ or assets/. delete. scope 'project' = only this repo.",
    promptSnippet: "Create or improve reusable skills (procedures) for future sessions",
    promptGuidelines: [
      "After finishing a non-trivial task you would do the same way again, or when the user corrects how something must be done, save or patch the procedure with skill_manage. Patch a skill you used if it was wrong or missing steps. Not for one-off facts (use memory_save).",
    ],
    parameters: Type.Object({
      action: StringEnum(["create", "patch", "write_file", "delete"] as const),
      name: Type.String({ description: "lowercase-with-hyphens" }),
      description: Type.Optional(Type.String({ description: `≤${MAX_DESC} chars, one line` })),
      body: Type.Optional(Type.String()),
      scope: Type.Optional(StringEnum(["global", "project"] as const)),
      old: Type.Optional(Type.String()),
      new: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
      content: Type.Optional(Type.String()),
      force: Type.Optional(Type.Boolean({ description: "create even if a similar skill exists" })),
    }),
    async execute(_id, p, _signal, _onUpdate, ctx) {
      cwd = ctx.cwd;
      const proj = project();
      const done = (text: string, details: Record<string, unknown>) => {
        publish();
        return { content: [{ type: "text" as const, text }], details };
      };
      try {
        switch (p.action) {
          case "create": {
            if (!p.description || !p.body) throw new Error("create necesita description y body");
            if (!p.force) {
              const sim = await similarTo(p.description);
              if (sim) {
                return done(
                  `No lo creé: se parece mucho al skill «${sim.name}» (${sim.score.toFixed(2)}). Léelo y mejóralo con action "patch", o repite con force=true si de verdad es distinto.`,
                  { status: "similar", similar: sim.name },
                );
              }
            }
            const s = store.create({ name: p.name, description: p.description, body: p.body, scope: (p.scope ?? "global") as Scope, project: proj, source: sessionFile });
            ui?.notify(`Nuevo skill: ${s.name}`, "info");
            return done(`Skill «${s.name}» creado en ${s.file}. Queda en la lista de skills desde la próxima sesión; en esta ya conoces su contenido.`, { status: "created", file: s.file });
          }
          case "patch": {
            if (p.old === undefined && !p.description) throw new Error("patch necesita old/new o description");
            const r = store.patch({ name: p.name, project: proj, old: p.old, new: p.new, description: p.description });
            return done(`Skill «${r.skill.name}» actualizado (respaldo: ${r.backup}).`, { status: "patched", file: r.skill.file });
          }
          case "write_file": {
            if (!p.path || p.content === undefined) throw new Error("write_file necesita path y content");
            const r = store.writeFile({ name: p.name, project: proj, path: p.path, content: p.content });
            return done(`Escrito ${r.file}.`, { status: "file", file: r.file });
          }
          case "delete": {
            const backup = store.delete(p.name, proj);
            return done(`Skill «${p.name}» borrado (respaldo en ${backup}).`, { status: "deleted" });
          }
        }
      } catch (err) {
        return { content: [{ type: "text" as const, text: `skill_manage: ${err instanceof Error ? err.message : err}` }], details: { status: "error" }, isError: true } as any;
      }
      return done("acción desconocida", { status: "error" });
    },
  });

  pi.registerCommand("pilas-skills", {
    description: "Pilas: publica la lista de skills para la UI",
    handler: async (_a, ctx: any) => {
      ui = ctx.ui as UI;
      publish();
    },
  });

  // Aplicar un borrador de la retrospectiva (lo pide el usuario con un clic en la UI).
  pi.registerCommand("pilas-skill-apply", {
    description: "Pilas: crea o mejora un skill con el borrador de la retrospectiva (argumento: JSON en base64)",
    handler: async (args, ctx: any) => {
      ui = ctx.ui as UI;
      cwd = ctx.cwd;
      try {
        const c = JSON.parse(Buffer.from((args ?? "").trim(), "base64").toString("utf8"));
        if (!c?.name || !c?.body) throw new Error("borrador incompleto");
        const existing = store.find(c.name, project());
        if (existing) {
          const current = parseSkill(readFileSync(existing.file, "utf8")).body;
          store.patch({ name: c.name, project: project(), old: current, new: c.body, description: c.description || undefined });
          ui.notify(`Skill «${c.name}» mejorado (respaldo en .trash).`, "info");
        } else {
          store.create({ name: c.name, description: c.description ?? "", body: c.body, scope: c.scope === "project" ? "project" : "global", project: project(), source: c.source ?? null });
          ui.notify(`Skill «${c.name}» creado. Estará en la lista desde la próxima sesión.`, "info");
        }
      } catch (err) {
        ui.notify(`No pude aplicar el skill: ${err instanceof Error ? err.message : err}`, "error");
      }
      publish();
    },
  });

  pi.registerCommand("pilas-skill-delete", {
    description: "Pilas: borra un skill (/pilas-skill-delete <nombre>); queda respaldo en .trash",
    handler: async (args, ctx: any) => {
      ui = ctx.ui as UI;
      try {
        store.delete((args ?? "").trim(), project());
      } catch (err) {
        ui.notify(String(err instanceof Error ? err.message : err), "warning");
      }
      publish();
    },
  });
}
