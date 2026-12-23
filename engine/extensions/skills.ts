/**
 * Pilas · skills propios. Pilas escribe y mejora sus propios procedimientos (Agent Skills).
 *
 * - Herramienta `skill_manage` (create | patch | write_file | delete), la misma que recibe Claude Code
 *   (engine/lib/skills-turn.ts), sobre engine/lib/skills-store.ts:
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
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { memoryRuntime } from "../lib/memory-runtime.ts";
import { projectRoot } from "../lib/project.ts";
import { SkillStore, parseSkill } from "../lib/skills-store.ts";
import { runSkillTool, SKILL_GUIDELINE, SKILL_SPEC, SKILL_TOOL, skillUsed } from "../lib/skills-turn.ts";

const WIDGET_KEY = "pilas:skills";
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

  // Los del proyecto: Pi no los carga solo, porque Pilas no marca la carpeta como de confianza (con eso Pi
  // también correría extensiones y ajustes del repositorio). Se le dan solo los skills.
  pi.on("resources_discover", async (event: any) => {
    cwd = event.cwd ?? cwd;
    const dir = store.projectDirFor(project());
    return existsSync(dir) ? { skillPaths: [dir] } : undefined;
  });

  // Uso: el modelo "carga" un skill leyendo su SKILL.md.
  // (tool_execution_end no trae los argumentos; tool_result sí trae `input`.)
  pi.on("tool_result", async (event: any, ctx: any) => {
    if (event.toolName !== "read" || event.isError || typeof event.input?.path !== "string") return;
    const name = skillUsed(store, project(), resolve(ctx.cwd, event.input.path));
    if (!name) return;
    pi.appendEntry("pilas-skill-use", { name });
    publish();
  });

  pi.registerTool({
    name: SKILL_TOOL,
    label: "Skills",
    description: SKILL_SPEC.description,
    promptSnippet: "Create or improve reusable skills (procedures) for future sessions",
    promptGuidelines: [SKILL_GUIDELINE],
    parameters: SKILL_SPEC.parameters,
    async execute(_id, p, _signal, _onUpdate, ctx) {
      cwd = ctx.cwd;
      const r = await runSkillTool(p, { store, embedder, project: project(), session: sessionFile });
      if (r.details.status === "created") ui?.notify(`Nuevo skill: ${r.details.name}`, "info");
      publish();
      return { content: [{ type: "text" as const, text: r.text }], details: r.details, ...(r.isError ? { isError: true } : {}) } as any;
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
