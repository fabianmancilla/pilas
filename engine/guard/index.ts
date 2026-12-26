/**
 * Pilas · guardián. Se carga por `settings.json → extensions` (lo escribe pi.rs al arrancar),
 * así corre en la sesión principal Y dentro de cada subagente (que no reciben las `-e`).
 *
 * 1. Permisos: cada llamada a herramienta pasa por la política (engine/lib/policy.ts);
 *    lo riesgoso se pregunta al usuario a través de la sesión principal.
 * 2. Un solo modelo local a la vez: rechaza lanzar subagentes con otro modelo local y,
 *    como red de seguridad (workflows), hace esperar las peticiones a un segundo modelo local.
 * 3. Turnos (F2.1, con PILAS_TURNS=1): antes de cada llamada al modelo y antes de usar el escritorio
 *    pide turno a Pilas, que reparte entre todos los procesos (src-tauri/src/broker.rs). Sin Pilas,
 *    el punto 2 sigue dentro del proceso como antes.
 *    Al soltarlo dice cómo terminó: un rechazo por ritmo baja el cupo automático de ese modelo.
 * 4. Cola de cambios por archivo (F2.6, ./files.ts): `edit` y `write` toman el turno del archivo y no
 *    pisan versiones que la tarea no vio; los comandos de git que descartarían cambios sin aceptar de
 *    OTRA tarea en el mismo repositorio se frenan (en cualquier modo).
 * 5. Prompt de los subagentes (../lib/subagent-prompt.ts): sin las líneas de herramientas del principal
 *    que no tienen.
 * 6. Scripts: `bash x.sh`, `python x.py`, `powershell -File x.ps1`… se leen y su contenido pasa por las
 *    mismas reglas que un comando (un script guardado en un skill ya no esconde lo que hace).
 * 7. Agentes de «Solo mirar» (Equipo, `pilas_permisos: mirar` en su `.md`): lo que no sea mirar se
 *    niega sin preguntar, sea cual sea el modo de la tarea. Vale en sus subagentes y, cuando el agente
 *    ES quien hace la tarea (`PILAS_AGENT_PERM`, src-tauri/src/worker.rs), en la sesión principal y en
 *    todos los subagentes que lance.
 * 8. Lo que entra de fuera (M7, ../lib/memory-taint.ts): cada resultado que trae contenido de internet,
 *    de un archivo bajado, de la pantalla u otro MCP se anota para la conversación, también desde los
 *    subagentes; lo que se guarde en la memoria desde ahí espera tu visto bueno.
 * 9. Lo suyo (../lib/propio.ts): el código de Pilas solo se cambia desde su proyecto; la app instalada y sus datos,
 *    desde ninguna conversación. En cualquier modo, también en los subagentes.
 * 10. Solo las instrucciones del proyecto (../lib/claude-config.ts): Pi carga el `CLAUDE.md`/`AGENTS.md` de TODAS las
 *    carpetas de arriba, también el de tu carpeta personal; aquí se quedan los del proyecto, como con Claude Code.
 * 11. Conectores de este proyecto (../lib/conectores.ts): los que valen en todos los lee Pi de `mcp.json`; los que solo
 *    valen en algunos se registran aquí, según el proyecto que dice Pilas. También en los subagentes.
 *
 * Reemplaza `edit` y `write` por las mismas herramientas de Pi (mismo texto): 0 tokens de más.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agentPerm, agentTypeOf } from "../lib/agent-file.ts";
import { guardRuntime, isLocalModel, modelKey, type Decision } from "../lib/guard-runtime.ts";
import { limitedTo } from "../lib/conectores.ts";
import { classify, discardTargets } from "../lib/policy.ts";
import { projectContextFiles } from "../lib/claude-config.ts";
import { ownBlock } from "../lib/propio.ts";
import { externalSources, noteExternal } from "../lib/memory-taint.ts";
import { mainPromptTools, rememberMainPrompt, withoutForeignTools } from "../lib/subagent-prompt.ts";
import { projectRoot } from "../lib/project.ts";
import { tooManyAtOnce } from "../lib/provider-error.ts";
import { acquireTurn, modelResource, queryPilas, releaseTurn, setTurnUI, turnsEnabled } from "../lib/turns.ts";
import { fileKey, registerFileTools, resolveLikePi } from "./files.ts";
import { readScripts } from "./scripts.ts";
import { SkillStore } from "../lib/skills-store.ts";
import { guardSkillFile } from "../lib/skills-turn.ts";

export default function (pi: ExtensionAPI) {
  const rt = guardRuntime();
  // Rutinas sin supervisión (F3.3): cada permiso negado le llega a Pilas, que lo guarda en la
  // ejecución y lo muestra en el aviso con «Permitir y repetir».
  if (rt.unattended) {
    rt.onDenied = (req) =>
      void queryPilas({ kind: "permiso-pendiente", key: req.key, reason: req.reason, detail: req.detail, tool: req.tool, who: req.who }).catch(() => undefined);
  }
  // 11. Uno mal escrito no puede dejar la conversación sin guardián.
  for (const { name, config } of limitedTo(getAgentDir(), process.env.PILAS_PROJECT_ID)) {
    try {
      pi.registerMcpServer(name, config as Parameters<typeof pi.registerMcpServer>[1]);
    } catch (e) {
      process.stderr.write(`[pilas] conector «${name}»: ${e instanceof Error ? e.message : e}\n`);
    }
  }
  const instance = randomUUID(); // una instancia por sesión (principal o subagente)
  let release: (() => void) | undefined; // candado local dentro del proceso (sin repartidor)
  let modelLease: string | undefined; // turno de modelo: de `context` a `message_end`
  let desktopLease: string | undefined; // dueño del escritorio: de la primera acción al fin del turno

  const who = (ctx: any) =>
    ctx.hasUI ? "El agente principal" : `El subagente ${ctx.sessionManager?.getSessionName?.() ?? "(sin nombre)"}`;

  /** Resuelve el `model` que el orquestador pide para un subagente ("prov/id" o nombre aproximado). */
  function resolveModel(ctx: any, wanted: string) {
    const reg = ctx.modelRegistry;
    if (!reg || !wanted) return undefined;
    if (wanted.includes("/")) {
      const [p, ...rest] = wanted.split("/");
      const m = reg.find(p, rest.join("/"));
      if (m) return m;
    }
    const s = wanted.toLowerCase();
    return (reg.getAvailable?.() ?? []).find((m: any) => m.id.toLowerCase().includes(s) || String(m.name ?? "").toLowerCase().includes(s));
  }

  // 5. Subagentes: el prompt que heredan del principal, sin las líneas de herramientas que no tienen
  //    (../lib/subagent-prompt.ts). La sesión principal anota las suyas en cada turno.
  pi.on("before_agent_start", async (event: any, ctx: any) => {
    const o = event.systemPromptOptions;
    if (!o) return;
    if (Array.isArray(o.contextFiles)) o.contextFiles = projectContextFiles(o.contextFiles, ctx.cwd, getAgentDir());
    if (ctx.hasUI) {
      rememberMainPrompt(o);
      return;
    }
    const prompt = withoutForeignTools(event.systemPrompt, o.selectedTools ?? [], mainPromptTools(), o.toolGuidelines ?? {});
    if (prompt !== event.systemPrompt) return { systemPrompt: prompt };
  });

  pi.on("session_start", async (_e: any, ctx: any) => {
    // Los subagentes piden turno por la UI de la sesión principal (no tienen la suya).
    if (ctx.hasUI) setTurnUI(ctx.ui);
  });

  registerFileTools(pi, who);

  /** Si el comando descartaría cambios sin aceptar de OTRA tarea en este repositorio, por qué no. */
  async function discardsOthers(command: string, ctx: any): Promise<string | undefined> {
    const targets = discardTargets(command);
    if (!targets) return undefined;
    const others = await queryPilas({ kind: "otros-cambios", cwd: ctx.cwd }, ctx.signal);
    if (!Array.isArray(others) || others.length === 0) return undefined;
    let hit = others as { title: string; files: string[] }[];
    if (targets !== "all") {
      // Solo las rutas que nombra (o carpetas que las contienen).
      const named = await Promise.all(targets.map((t) => fileKey(resolveLikePi(t, ctx.cwd))));
      const sep = process.platform === "win32" ? "\\" : "/";
      const touches = async (f: string) => {
        const k = await fileKey(f);
        return named.some((n) => k === n || k.startsWith(n.endsWith(sep) ? n : n + sep));
      };
      hit = [];
      for (const o of others as { title: string; files: string[] }[]) {
        const files = [];
        for (const f of o.files) if (await touches(f)) files.push(f);
        if (files.length) hit.push({ title: o.title, files });
      }
      if (hit.length === 0) return undefined;
    }
    const list = hit
      .map((o) => `«${o.title}»: ${o.files.slice(0, 4).map((f) => f.split(/[\\/]/).pop()).join(", ")}${o.files.length > 4 ? "…" : ""}`)
      .join("; ");
    return (
      `No: ese comando descartaría cambios sin aceptar de otra tarea de Pilas en este repositorio (${list}). ` +
      "Para deshacer lo tuyo, usa edit sobre tus propios cambios o nombra solo tus archivos."
    );
  }

  pi.on("tool_call", async (event: any, ctx: any) => {
    // --- un solo modelo local a la vez (antes de lanzar el subagente) ---
    if (event.toolName === "Agent" && typeof event.input?.model === "string") {
      const m = resolveModel(ctx, event.input.model);
      const busy = rt.local.inUse();
      if (m && isLocalModel(m) && busy && busy !== modelKey(m)) {
        return {
          block: true,
          reason: `Pilas permite un solo modelo local a la vez y ya está en uso ${busy}. Usa ${busy} o un modelo remoto para este subagente.`,
        };
      }
    }

    // --- lo de Pilas no se cambia desde otra parte (en cualquier modo) ---
    const own = ownBlock(event.toolName, event.input, ctx.cwd, { scripts: () => readScripts(String(event.input?.command ?? ""), event.toolName, ctx.cwd) });
    if (own) return { block: true, reason: own };

    // --- cambios de otras tareas: git no los descarta (en cualquier modo; antes de preguntar) ---
    if (event.toolName === "bash" || event.toolName === "powershell") {
      const why = await discardsOthers(String(event.input?.command ?? ""), ctx);
      if (why) return { block: true, reason: why };
    }

    // --- skills: su SKILL.md se cambia con skill_manage; lo demás, con respaldo antes ---
    if (event.toolName === "edit" || event.toolName === "write") {
      const why = guardSkillFile(new SkillStore(join(getAgentDir(), "skills")), projectRoot(ctx.cwd), resolveLikePi(String(event.input?.path ?? ""), ctx.cwd));
      if (why) return { block: true, reason: why };
    }

    // --- permisos ---
    const hints = (pi as any).getAllTools?.().find((t: any) => t.name === event.toolName)?.annotations;
    const shellTool = event.toolName === "bash" || event.toolName === "powershell";
    // 7. Un agente que solo puede mirar: su permiso manda (sin preguntar). En un subagente, el de su
    //    tipo; y si la tarea la hace un agente de «Solo mirar» (PILAS_AGENT_PERM), también todos sus
    //    subagentes y la sesión principal: gana el más estricto.
    const type = ctx.hasUI ? null : agentTypeOf(ctx.sessionManager?.getSessionName?.());
    const lookOnly = process.env.PILAS_AGENT_PERM === "mirar" || (!!type && agentPerm(type, projectRoot(ctx.cwd), getAgentDir()) === "mirar");
    if (lookOnly) {
      const look = shellTool ? readScripts(String(event.input?.command ?? ""), event.toolName, ctx.cwd) : undefined;
      const r = classify("mirar", event.toolName, event.input ?? {}, ctx.cwd, projectRoot(ctx.cwd), { readOnly: hints?.readOnlyHint, scripts: look });
      if (r) return { block: true, reason: `Este agente solo puede mirar: no puede ${r.reason}. Termina con lo que sí puedas y di qué haría falta.` };
    }
    const scripts = shellTool && rt.mode !== "auto" ? readScripts(String(event.input?.command ?? ""), event.toolName, ctx.cwd) : undefined;
    const risk = classify(rt.mode, event.toolName, event.input ?? {}, ctx.cwd, projectRoot(ctx.cwd), { readOnly: hints?.readOnlyHint, scripts });
    if (risk) {
      const fallback = ctx.hasUI
        ? async (_req: unknown, gone: AbortSignal): Promise<Decision> => ((await ctx.ui.confirm("Permiso", `${risk.reason}\n${risk.detail}`, { signal: gone })) ? "once" : "deny")
        : undefined;
      const decision = await rt.ask({ who: who(ctx), reason: risk.reason, detail: risk.detail, key: risk.key, tool: event.toolName }, fallback, ctx.signal);
      if (decision === "deny") {
        if (rt.unattended) {
          return {
            block: true,
            reason: `Esta rutina corre sin supervisión y no tiene permiso para ${risk.reason}. Quedó pendiente para que el usuario lo apruebe. No lo intentes de otra forma: termina con lo que sí puedas y di qué faltó.`,
          };
        }
        return {
          block: true,
          reason: `El usuario no autorizó esta acción (${risk.reason}). No la repitas ni busques otra forma de hacerla; explica qué necesitabas y continúa sin ella o pregunta.`,
        };
      }
    }

    // --- escritorio: un dueño a la vez entre todas las tareas (después del permiso) ---
    if (event.toolName.startsWith("mcp__escritorio__") && !desktopLease) {
      const turn = await acquireTurn("desktop", who(ctx), ctx.signal);
      if ("aborted" in turn) return { block: true, reason: "Se canceló mientras esperaba el escritorio." };
      if ("lease" in turn) desktopLease = turn.lease;
    }
  });

  // --- modelo local: reclamo por corrida + espera por petición ---
  // 8. Contenido de fuera: se anota al pedirla (Pi revisa una por una las de un mensaje antes de correrlas
  // juntas: un memory_save en paralelo ya lo ve) y al terminar (lo que solo dice el resultado). Lo deja en
  // la sesión la extensión de memoria, en la principal.
  pi.on("tool_call", async (event: any, ctx: any) => {
    try {
      noteExternal(externalSources(event.toolName, event.input, { cwd: ctx.cwd }));
    } catch {
      /* nunca frena una herramienta */
    }
  });
  pi.on("tool_result", async (event: any, ctx: any) => {
    try {
      noteExternal(externalSources(event.toolName, event.input, { cwd: ctx.cwd, details: event.details }));
    } catch {
      /* nunca frena una herramienta */
    }
  });

  pi.on("agent_start", async (_e: any, ctx: any) => {
    if (isLocalModel(ctx.model)) rt.local.claim(instance, modelKey(ctx.model));
  });
  pi.on("context", async (_e: any, ctx: any) => {
    if (turnsEnabled()) {
      // Turno de modelo (remoto por cupo; local, uno a la vez entre todos los procesos).
      if (modelLease || !ctx.model) return;
      const turn = await acquireTurn(modelResource(ctx.model, isLocalModel(ctx.model)), who(ctx), ctx.signal);
      if ("lease" in turn) modelLease = turn.lease;
      return;
    }
    if (!isLocalModel(ctx.model) || release) return;
    release = await rt.local.acquire(modelKey(ctx.model));
  });
  // Fin de la llamada al modelo (bien, con error o abortada): suelta el turno de modelo.
  const done = (why: string) => {
    release?.();
    release = undefined;
    releaseTurn(modelLease, why);
    modelLease = undefined;
  };
  // Fin del turno del agente: también suelta el escritorio.
  const end = (why: string) => {
    done(why);
    releaseTurn(desktopLease, why);
    desktopLease = undefined;
    rt.local.unclaim(instance);
  };
  pi.on("message_end", async (e: any) => {
    const m = e.message;
    if (m?.role !== "assistant") return;
    // Cómo terminó: con eso Pilas sube o baja el cupo del modelo (src-tauri/src/broker.rs › Outcome).
    done(m.stopReason === "error" ? (tooManyAtOnce(m.errorMessage) ? "limite" : "error") : m.stopReason === "aborted" ? "abortado" : "message_end");
  });
  pi.on("agent_end", async () => end("agent_end"));
  pi.on("session_shutdown", async () => end("session_shutdown"));
}
