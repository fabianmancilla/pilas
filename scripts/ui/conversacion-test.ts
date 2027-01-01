/**
 * Pruebas sin modelo de la conversación (F5.3): qué dice cada paso, cómo se agrupan y los bloques.
 *   node scripts/ui/conversacion-test.ts
 */
import assert from "node:assert/strict";
import type { Item } from "../../src/pi/store.ts";
import { atTime, dayLabel, hm, span, whenAt, whenRange } from "../../src/ui/work/time.ts";
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

// store.ts y describe.ts importan sin extensión (como Vite): se resuelve con «.ts» solo para esta prueba.
registerHooks({ resolve: resolveTs });
const { commandsOf, describeCommand, describeTool, draftText, groupSummary, leaf, stepLink, partialArgs, testCounts } = await import("../../src/ui/work/describe.ts");
const { routeOf } = await import("../../src/nav.ts");
const { editDiff, groupItems } = await import("../../src/ui/work/group.ts");
const { itemsFromMessages, reducer, initialState } = await import("../../src/pi/store.ts");
const { creationsOf, localApps, officeOutputs, previewUrl, relTo, vistaOrigin } = await import("../../src/ui/work/creations.ts");
const { claudeCall, claudeLine } = await import("../../src/ui/work/claudeCall.ts");
import { BLOCK_TYPES, CATALOG, parseBlock, promptText, splitBlocks, trailingQuestion } from "../../src/ui/blocks/spec.ts";
import { blocksEnabled } from "../../engine/extensions/blocks.ts";

let n = 0;
function caso(nombre: string, fn: () => void) {
  try {
    fn();
    n++;
  } catch (e) {
    console.error(`✗ ${nombre}`);
    throw e;
  }
}
const tool = (name: string, args: Record<string, unknown>, output = "", status: "running" | "done" | "error" = "done") => ({ name, args, output, status });

caso("rutas cortas", () => {
  assert.equal(leaf("C:\\Users\\usuario\\dev\\pilas\\src\\api.ts"), "src/api.ts");
  assert.equal(leaf("api.ts"), "api.ts");
  assert.equal(leaf(""), ".");
});

caso("rutinas, tareas y proyectos: qué hizo y qué se abre", () => {
  const made = "Rutina creada: [Precios](pilas://rutina/rt-1) · todos los días a las 8:00";
  const t = tool("routine_manage", { action: "create", title: "Precios" }, made);
  assert.equal(describeTool(t).title, "Creó la rutina «Precios»");
  assert.equal(stepLink(t), "pilas://rutina/rt-1");
  assert.equal(describeTool(tool("routine_manage", { action: "create", title: "Precios" }, "", "running")).act, "Crea la rutina «Precios»");
  const no = tool("task_manage", { action: "delete", task: "t-0my3vb2agtc1pmiec" }, "El usuario dijo que no a eliminar la tarea «Fotos»", "error");
  assert.equal(describeTool(no).title, "No se hizo: eliminar la tarea", "un id no se enseña");
  assert.equal(stepLink(no), undefined);
  const list = tool("task_manage", { action: "list" }, "Tienda:\n- [Fotos](pilas://tarea/t-1)");
  assert.deepEqual([describeTool(list).title, stepLink(list)], ["Revisó las tareas", undefined]);
  assert.deepEqual(routeOf("pilas://tarea/t-1"), { kind: "task", id: "t-1" });
  for (const bad of ["pilas://otra/1", "pilas://tarea/../x", "https://a.b/pilas://tarea/t-1", undefined]) assert.equal(routeOf(bad), null);
});

caso("un conector se lee igual con Claude Code y con GLM", () => {
  const [cc, pi] = [describeTool(tool("mcp__notas__crear-nota", { texto: "x" })), describeTool(tool("mcp__notas__crear_nota", { texto: "x" }))];
  assert.equal(cc.title, "Notas: crear nota");
  assert.deepEqual(cc, pi);
  assert.deepEqual(describeTool(tool("ToolSearch", { query: "notas" })), describeTool(tool("tool_search", { query: "notas" })));
  assert.equal(describeTool(tool("mcp__escritorio__click", {})).icon, "desk", "el escritorio conserva lo suyo");
});
caso("git fetch con ramas nuevas", () => {
  const out = "From github.com:x/y\n   1a2b3c4..5d6e7f8  main       -> origin/main\n * [new branch]      feat/x     -> origin/feat/x\n";
  const d = describeCommand("cd C:/dev/web && git fetch origin", out, false);
  assert.equal(d.icon, "branch");
  assert.equal(d.title, "Trajo lo nuevo de origin");
  assert.deepEqual(d.tags, ["1 rama nueva", "1 rama avanzó"]);
  assert.equal(describeCommand("git fetch", "", false).title, "Nada nuevo en origin");
});

caso("git pull, log, commit", () => {
  assert.equal(describeCommand("git pull --ff-only", "Updating a..b\nFast-forward\n", false).tags[0], "avance rápido");
  assert.equal(describeCommand("git pull", "Already up to date.", false).title, "Ya estaba al día");
  assert.deepEqual(describeCommand("git log --oneline -3", "a1b2c3d uno\nb2c3d4e dos\nc3d4e5f tres\n", false).tags, ["3 commits"]);
  assert.equal(describeCommand('git commit -m "Arregla el menú"', "", false).title, "Hizo commit «Arregla el menú»");
});

caso("pruebas de cada corredor", () => {
  assert.deepEqual(testCounts("test result: ok. 135 passed; 0 failed; 21 ignored\ntest result: ok. 3 passed; 0 failed;"), { passed: 138, failed: 0 });
  assert.deepEqual(testCounts(" Test Files  14 passed (14)\n      Tests  128 passed (128)\n"), { passed: 128, failed: 0 });
  assert.deepEqual(testCounts("      Tests  2 failed | 126 passed (128)"), { passed: 126, failed: 2 });
  assert.deepEqual(testCounts("Tests:       1 failed, 127 passed, 128 total"), { passed: 127, failed: 1 });
  assert.deepEqual(testCounts("# tests 12\n# pass 12\n# fail 0"), { passed: 12, failed: 0 });
  assert.deepEqual(testCounts("ℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0"), { passed: 2, failed: 0 });
  assert.deepEqual(testCounts("===== 3 passed, 1 failed in 0.52s ====="), { passed: 3, failed: 1 });
  assert.equal(testCounts("nada"), null);
  const d = describeCommand("npm test", "      Tests  128 passed (128)", false);
  assert.equal(d.icon, "test");
  assert.equal(d.title, "128 pruebas pasaron");
  assert.equal(describeCommand("cargo test --lib", "test result: FAILED. 9 passed; 2 failed;", false).title, "2 pruebas fallaron");
  assert.equal(describeCommand("npm test", "", true).act, "Corre las pruebas (npm test)");
});

caso("líneas con varios comandos", () => {
  assert.deepEqual(commandsOf('cd C:/x && npm test 2>&1 | tail -5; git status'), ["cd C:/x", "npm test 2>&1", "git status"]);
  assert.deepEqual(commandsOf('echo "a && b" | wc -l'), ['echo "a && b"']);
  const d = describeCommand("ls -la && cat package.json 2>/dev/null", "", false);
  assert.equal(d.title, "Revisó qué hay en la carpeta del proyecto");
  assert.deepEqual(d.tags, ["y 1 comando más"]);
  assert.equal(describeCommand("cd web && git fetch", "", false).title, "Nada nuevo en origin");
});

caso("compilar, buscar, genérico", () => {
  assert.equal(describeCommand("npx tsc --noEmit", "Found 3 errors in 2 files.", false).title, "Compilar dio 3 errores");
  assert.equal(describeCommand("cargo check", "", false).title, "Compiló");
  assert.deepEqual(describeCommand('rg "TODO" src', "a.ts:1:TODO\nb.ts:2:TODO\n", false).tags, ["2 resultados"]);
  assert.equal(describeCommand("FOO=1 ./algo.sh --x", "", false).title, "Corrió `./algo.sh --x`");
});

caso("herramientas de Pi y de Pilas", () => {
  assert.equal(describeTool(tool("read", { path: "C:/a/src/x.ts" })).title, "Leyó `src/x.ts`");
  assert.deepEqual(describeTool(tool("read", { path: "x.ts", offset: 10, limit: 20 })).tags, ["líneas 10–29"]);
  assert.equal(describeTool(tool("edit", { path: "a/b.ts", edits: [{}, {}] }, "", "running")).act, "Cambia `a/b.ts`");
  assert.deepEqual(describeTool(tool("grep", { pattern: "foo" }, "")).tags, ["sin resultados"]);
  assert.equal(describeTool(tool("task_plan", { steps: ["a", "b"], done: 1 })).quiet, true);
  // Cargar un skill se lee igual con cualquier motor: Pi abre su SKILL.md y el trabajador de Claude Code lo traduce a eso.
  for (const path of ["/u/.pilas/agent/skills/publicar-pagina/SKILL.md", "C:\\u\\agent\\claude-skills\\tienda-1a2b3c4d\\skills\\publicar-pagina\\SKILL.md"])
    assert.equal(describeTool(tool("read", { path })).title, "Usó el skill `publicar-pagina`");
  assert.equal(describeTool(tool("read", { path: "/u/skills/publicar-pagina/references/a.md" })).title, "Leyó `references/a.md`");
  assert.deepEqual(describeTool(tool("skill", { name: "verify" })), { icon: "doc", act: "Abre el skill `verify`", title: "Usó el skill `verify`", tags: ["de Claude Code"] });
  assert.equal(describeTool(tool("skill_manage", { action: "create", name: "x" })).title, "Creó el skill `x`");
  assert.equal(describeTool(tool("skill_manage", { action: "patch", name: "x" })).title, "Mejoró el skill `x`");
  assert.equal(describeTool(tool("mcp__escritorio__click", { x: 1 })).title, "Hizo clic");
  assert.equal(describeTool(tool("Agent", { description: "Revisa la UI" })).title, "Subagente: Revisa la UI");
  assert.equal(describeTool(tool("rara", { query: "x" })).title, "rara · x");
});

caso("grupos: pasos entre dos textos, cambios aparte", () => {
  let id = 0;
  const T = (name: string, status: "running" | "done" | "error" = "done", args: Record<string, unknown> = {}) => ({ kind: "tool" as const, id: `t${++id}`, callId: `c${id}`, name, args, status, output: "", startedAt: 0 });
  const A = (text: string, thinking = "") => ({ kind: "assistant" as const, id: `a${++id}`, text, thinking, streaming: false });
  const parts = groupItems([
    { kind: "user", id: "u1", text: "hola" },
    A("", "pienso"),
    T("bash"),
    T("read"),
    A("Reviso qué tocan."),
    T("edit", "done", { path: "x.ts", edits: [{ oldText: "a", newText: "b" }] }),
    T("bash", "running"),
    { kind: "notice", id: "n1", text: "Pi se detuvo", tone: "warn" },
  ]);
  assert.deepEqual(
    parts.map((p) => p.kind),
    ["user", "steps", "say", "edit", "steps", "notice"],
  );
  const g = parts[1];
  assert.ok(g.kind === "steps");
  assert.deepEqual(g.steps.map((s) => s.kind), ["thought", "tool", "tool"]);
  // Un edit que aún corre o que falló es un paso, no una tarjeta.
  assert.deepEqual(groupItems([T("edit", "error")]).map((p) => p.kind), ["steps"]);
});

caso("diff de un edit", () => {
  const d = editDiff({ edits: [{ oldText: "uno\ndos\ntres", newText: "uno\nDOS\ntres" }] });
  assert.deepEqual(d.lines, [
    { k: "ctx", text: "uno" },
    { k: "del", text: "dos" },
    { k: "add", text: "DOS" },
    { k: "ctx", text: "tres" },
  ]);
  assert.equal(d.add, 1);
  assert.equal(d.del, 1);
});

caso("bloques: cada ejemplo valida y cada mal escrito no", () => {
  for (const type of BLOCK_TYPES) {
    const ok = splitBlocks(CATALOG[type].example);
    assert.equal(ok.length, 1, type);
    assert.ok(ok[0].kind === "block" && ok[0].closed, type);
    assert.ok(ok[0].kind === "block" && parseBlock(ok[0]), `${type} debería validar`);
    const bad = splitBlocks(CATALOG[type].bad);
    assert.ok(bad[0].kind === "block" && !parseBlock(bad[0]), `${type} mal escrito no debería validar`);
  }
});

caso("bloques: texto alrededor, llegando, código y desconocidos", () => {
  const segs = splitBlocks("Listo.\n\n:::resultado Quedó\n- uno\n:::\nY algo más.");
  assert.deepEqual(segs.map((s) => s.kind), ["md", "block", "md"]);
  const arriving = splitBlocks("Va:\n:::opciones ¿Cuál?\n- A | x");
  assert.ok(arriving[1].kind === "block" && !arriving[1].closed);
  // Dentro de un bloque de código, «:::» es texto; un tipo desconocido también.
  assert.deepEqual(splitBlocks("```\n:::resultado X\n:::\n```").map((s) => s.kind), ["md"]);
  assert.deepEqual(splitBlocks(":::grafica X\n:::").map((s) => s.kind), ["md"]);
  const o = parseBlock(splitBlocks(":::opciones ¿Sigo?\n- **Sí** | sigue (recomendada)\n- No | para\n:::")[0] as never);
  assert.ok(o && o.type === "opciones");
  assert.deepEqual(o.props.opts[0], { label: "Sí", hint: "sigue", rec: true });
});

caso("la pregunta al final de una respuesta", () => {
  assert.equal(trailingQuestion("Hice X.\n" + CATALOG.opciones.example)?.opts.length, 3);
  assert.equal(trailingQuestion(CATALOG.opciones.example + "\nY luego otra cosa."), null);
  assert.equal(trailingQuestion(CATALOG.resultado.example), null);
});

caso("texto del catálogo para el modelo y cuándo va", () => {
  const p = promptText();
  for (const type of BLOCK_TYPES) assert.ok(p.includes(`- ${type}: `), type);
  assert.ok(p.length < 700, `el texto creció: ${p.length} caracteres (medir con smoke)`);
  assert.equal(blocksEnabled({}), false);
  assert.equal(blocksEnabled({ PILAS_RUN_ID: "r-1" }), true);
  assert.equal(blocksEnabled({ PILAS_RUN_ID: "r-1", PILAS_UNATTENDED: "1" }), false);
  assert.equal(blocksEnabled({ PILAS_RUN_ID: "r-1", PILAS_BLOCKS: "0" }), false);
});

caso("lo que escribiste después contesta la respuesta anterior", () => {
  const A = (id: string, text: string) => ({ kind: "assistant" as const, id, text, thinking: "", streaming: false });
  const parts = groupItems([A("a1", "¿Cuál?"), { kind: "user", id: "u1", text: "La A" }, A("a2", "Hecho. ¿Algo más?")]);
  const says = parts.filter((p) => p.kind === "say");
  assert.equal(says[0].kind === "say" && says[0].reply, "La A");
  assert.equal(says[1].kind === "say" && says[1].last, true);
  assert.equal(says[0].kind === "say" && says[0].last, undefined);
});

caso("horas: cada parte sabe cuándo empezó y terminó; los subagentes van juntos", () => {
  const H = (h: number, m: number, s = 0) => new Date(2026, 11, 11, h, m, s).getTime();
  const T = (id: string, name: string, at: number, ms?: number, status: "running" | "done" = "done", args: Record<string, unknown> = {}) =>
    ({ kind: "tool" as const, id, callId: id, name, args, status, output: "", startedAt: at, durationMs: ms });
  const parts = groupItems([
    { kind: "user", id: "u1", text: "hola", at: H(11, 2) },
    T("t1", "read", H(11, 2, 10), 3000),
    T("t2", "bash", H(11, 3), 60_000),
    T("ag1", "Agent", H(11, 5), 5000, "done", { description: "uno" }),
    T("ag2", "Agent", H(11, 5, 1), undefined, "running", { description: "dos" }),
    T("t3", "bash", H(12, 10), 115 * 60_000),
  ] as never);
  assert.deepEqual(parts.map((p) => p.kind), ["user", "steps", "agents", "steps"]);
  assert.equal(parts[1].at, H(11, 2, 10));
  assert.equal(parts[1].end, H(11, 4));
  assert.ok(parts[2].kind === "agents" && parts[2].tools.length === 2, "dos subagentes seguidos: una tarjeta");
  assert.equal(parts[3].end! - parts[3].at, 115 * 60_000);
  const running = groupItems([T("t9", "bash", H(9, 0), undefined, "running")] as never);
  assert.equal(running[0].end, undefined, "lo que corre no tiene fin");
  assert.equal(hm(H(9, 5)), "09:05");
  assert.equal(span(115 * 60_000), "1 h 55 min");
  assert.ok(dayLabel(Date.now()).startsWith("Hoy · "));
});

caso("lo que no es de hoy lleva su fecha", () => {
  const at = (mo: number, d: number, h: number, m: number, y = 2026) => new Date(y, mo - 1, d, h, m).getTime();
  const now = at(12, 22, 9, 0);
  assert.equal(whenAt(at(12, 22, 8, 5), now), "08:05");
  assert.equal(whenAt(at(12, 21, 8, 5), now), "21 dic, 08:05");
  assert.equal(whenAt(at(12, 21, 8, 5, 2025), now), "21 dic 2025, 08:05");
  assert.equal(atTime(at(12, 22, 8, 5), now), "a las 08:05");
  assert.equal(atTime(at(9, 1, 8, 5), now), "el 1 sep a las 08:05");
  assert.equal(whenRange(at(12, 22, 8, 5), at(12, 22, 8, 40), now), "08:05–08:40");
  assert.equal(whenRange(at(12, 22, 8, 5), at(12, 22, 8, 5), now), "08:05");
  assert.equal(whenRange(at(12, 21, 8, 5), at(12, 21, 9, 0), now), "21 dic, 08:05–09:00");
  assert.equal(whenRange(at(12, 17, 13, 50), at(12, 21, 15, 48), now), "17 dic, 13:50 → 21 dic, 15:48");
  assert.equal(whenRange(at(12, 21, 23, 50), at(12, 22, 0, 10), now), "21 dic, 23:50 → hoy, 00:10");
  assert.equal(span((97 * 60 + 58) * 60_000), "4 d 1 h");
  assert.equal(span(48 * 3_600_000), "2 d");
});

caso("Claude Code: un comando de fondo es tarjeta (como un subagente); uno normal, paso", () => {
  const T = (id: string, name: string, details?: Record<string, unknown>) => ({ kind: "tool" as const, id, callId: id, name, args: { command: "npm run dev" }, status: "done" as const, output: "", startedAt: 1, details });
  const parts = groupItems([T("b1", "bash", { agentId: "b1_9", background: "command", displayName: "Comando en segundo plano" }), T("b2", "bash"), T("b3", "bash", {})] as never);
  assert.deepEqual(parts.map((p) => p.kind), ["agents", "steps"]);
  assert.ok(parts[0].kind === "agents" && parts[0].tools[0].id === "b1");
  assert.ok(parts[1].kind === "steps" && parts[1].steps.length === 2, "los otros comandos siguen como pasos");
});

caso("pasos leídos del archivo: hora de inicio real y lo que sigue corriendo", () => {
  const ts = (iso: string) => Date.parse(iso);
  const msgs = [
    { role: "assistant", timestamp: ts("2026-12-11T19:13:26.000Z"), content: [{ type: "toolCall", id: "c1", name: "grep", arguments: { pattern: "TODO" } }, { type: "toolCall", id: "c2", name: "ls", arguments: {} }] },
    { role: "toolResult", toolCallId: "c1", toolName: "grep", content: [{ type: "text", text: "nada" }], isError: false, durationMs: 45, timestamp: ts("2026-12-11T19:13:26.806Z"), details: { agentId: "ag-1" } },
  ];
  const done = itemsFromMessages(msgs);
  const grep = done[0];
  assert.ok(grep.kind === "tool" && grep.startedAt === ts("2026-12-11T19:13:26.761Z") && grep.durationMs === 45, "empezó = fin − lo que tardó");
  assert.ok(grep.kind === "tool" && grep.details?.agentId === "ag-1");
  assert.ok(done[1].kind === "tool" && done[1].status === "done", "sin resultado y sin `open`: terminado");
  const live = itemsFromMessages(msgs, { open: true });
  assert.ok(live[1].kind === "tool" && live[1].status === "running", "con `open`: sigue corriendo");
});

caso("argumentos a medias: se leen mientras el modelo los escribe", () => {
  assert.deepEqual(partialArgs(""), {});
  assert.deepEqual(partialArgs('{"path":"a.html","content":"<html>\\n<bo'), { path: "a.html", content: "<html>\n<bo" });
  assert.deepEqual(partialArgs('{"path":"a.html","con'), { path: "a.html" }, "clave a medias: se ignora");
  assert.deepEqual(partialArgs('{"path":"x.ts","edits":[{"oldText":"a","newText":"b\\'), { path: "x.ts", edits: [{ oldText: "a", newText: "b" }] }, "escape a medias");
  assert.deepEqual(partialArgs('{"command":"cargo build"}'), { command: "cargo build" });
});

caso("una herramienta en escritura: aparece al empezar, crece, y al correr es la misma", () => {
  const ev = (data: unknown) => ({ type: "bridge" as const, ev: { kind: "event" as const, data: data as never } });
  const up = (ame: unknown) => ev({ type: "message_update", assistantMessageEvent: ame });
  let st = reducer(initialState, ev({ type: "agent_start" }));
  st = reducer(st, ev({ type: "message_start", message: { role: "assistant" } }));
  st = reducer(st, up({ type: "toolcall_start", contentIndex: 0, id: "c1", toolName: "write" }));
  let t = st.items.find((x) => x.kind === "tool");
  assert.ok(t && t.kind === "tool" && t.pending && t.status === "running");
  assert.equal(describeTool(t).act, "Empieza a escribir un archivo");
  st = reducer(st, up({ type: "toolcall_delta", contentIndex: 0, delta: '{"path":"C:/p/juego.html","content":"<html>\\n<body>\\n' }));
  st = reducer(st, up({ type: "toolcall_delta", contentIndex: 0, delta: '<h1>Hola' }));
  t = st.items.find((x) => x.kind === "tool")!;
  assert.ok(t.kind === "tool");
  assert.equal(describeTool(t).act, "Escribe `p/juego.html`");
  assert.deepEqual(describeTool(t).tags, ["22 B", "3 líneas"]);
  assert.equal(draftText(t), "<html>\n<body>\n<h1>Hola");
  const sinRuta = { ...t, draft: '{"content":"a\\nb' };
  assert.equal(describeTool(sinRuta).act, "Escribe un archivo", "el contenido llega antes que la ruta (Inkling)");
  st = reducer(st, up({ type: "toolcall_end", contentIndex: 0, toolCall: { id: "c1", name: "write", arguments: { path: "C:/p/juego.html", content: "<html></html>" } } }));
  st = reducer(st, ev({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [] } }));
  st = reducer(st, ev({ type: "tool_execution_start", toolCallId: "c1", toolName: "write", args: { path: "C:/p/juego.html", content: "<html></html>" } }));
  const tools = st.items.filter((x) => x.kind === "tool");
  assert.equal(tools.length, 1, "la misma, no una segunda");
  assert.ok(tools[0].kind === "tool" && !tools[0].pending && tools[0].draft === undefined && tools[0].args.path === "C:/p/juego.html");
  assert.ok(tools[0].kind === "tool" && tools[0].draftAt! <= tools[0].startedAt, "su hora en la conversación es cuando empezó a escribirla");
});

caso("vista previa: las creaciones salen de lo que escribió la tarea, una por archivo, la última primero", () => {
  const cwd = "C:\\Users\\x\\proj";
  assert.equal(relTo("C:/Users/x/proj/docs/a.html", cwd), "docs/a.html");
  assert.equal(relTo("c:\\users\\x\\PROJ\\b.svg", cwd), "b.svg", "sin distinguir mayúsculas");
  assert.equal(relTo("docs/c.md", cwd), "docs/c.md");
  assert.equal(relTo("C:/otra/d.html", cwd), null, "fuera de la carpeta: no se sirve");
  assert.equal(relTo("../e.html", cwd), null);
  const t = (id: string, name: string, path: string, extra: Partial<Item> = {}): Item => ({ kind: "tool", id, callId: id, name, args: { path, content: "<html>" }, status: "done", output: "", startedAt: Number(id.slice(1)) * 1000, durationMs: 5, ...extra }) as Item;
  const items = [t("t1", "write", "C:/Users/x/proj/docs/a.html"), t("t2", "write", "C:/Users/x/proj/notas.txt"), t("t3", "edit", "docs/b.svg"), t("t4", "edit", "C:/Users/x/proj/docs/a.html"), t("t5", "edit", "docs/z.html", { status: "error" } as Partial<Item>)];
  const cs = creationsOf(items, cwd);
  assert.deepEqual(cs.map((c) => c.rel), ["docs/a.html", "docs/b.svg"], "sin .txt ni fallidos; a.html una vez y primero (su último cambio)");
  assert.equal(cs[0].toolId, "t4");
  assert.equal(cs[0].kind, "page");
  const live = creationsOf([t("t6", "write", "", { status: "running", pending: true, draft: '{"path":"C:/Users/x/proj/v.html","content":"<html><body>Ho', draftAt: 6000 } as Partial<Item>)], cwd);
  assert.equal(live[0].rel, "v.html");
  assert.equal(live[0].live, "<html><body>Ho");
  const sinRuta = creationsOf([t("t7", "write", "", { status: "running", pending: true, draft: '{"content":"<!DOCTYPE html><html><body>Hola', draftAt: 7000 } as Partial<Item>)], cwd);
  assert.equal(sinRuta.length, 1, "la ruta llega al final (Inkling): se ve igual, como archivo nuevo");
  assert.equal(sinRuta[0].rel, "");
  assert.equal(sinRuta[0].kind, "page");
  assert.equal(creationsOf([t("t8", "write", "", { status: "running", pending: true, draft: '{"content":"import x from', draftAt: 8000 } as Partial<Item>)], cwd).length, 0, "código que no se ve: nada");
  const V = vistaOrigin(globalThis.navigator?.userAgent ?? "");
  assert.equal(previewUrl("r-1", "docs/mi archivo.html", 12.4), `${V}r-1/docs/mi%20archivo.html?v=12`);
  // La forma del protocolo propio depende del webview: con la de Windows en Mac, el panel quedaba en blanco.
  assert.equal(vistaOrigin("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0"), "http://pilas-vista.localhost/");
  assert.equal(vistaOrigin("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)"), "pilas-vista://localhost/");
});

caso("vista previa (fases 2–3): videos, versiones y apps en localhost", () => {
  const cwd = "C:\\Users\\x\\proj";
  const t = (id: string, name: string, path: string): Item => ({ kind: "tool", id, callId: id, name, args: { path, content: "x" }, status: "done", output: "", startedAt: Number(id.slice(1)) * 1000, durationMs: 5 }) as Item;
  assert.equal(creationsOf([t("t1", "write", "C:/Users/x/proj/demo.mp4")], cwd)[0].kind, "video");
  const V = vistaOrigin(globalThis.navigator?.userAgent ?? "");
  assert.equal(previewUrl("r-1", "a.html", 5, "abc123"), `${V}r-1/a.html?ver=abc123`, "una versión del diario va por su hash");
  // Apps: «Local: http://localhost:5173/» en la salida de un comando o en lo que dijo el agente.
  assert.deepEqual(localApps("  ➜  Local:   http://localhost:5173/\n  ➜  Network: use --host"), [{ rel: "localhost:5173", url: "http://localhost:5173/" }]);
  assert.deepEqual(localApps("Abre http://127.0.0.1:3000/tienda. o http://0.0.0.0:8080"), [
    { rel: "localhost:3000/tienda", url: "http://localhost:3000/tienda" },
    { rel: "localhost:8080", url: "http://localhost:8080/" },
  ], "127.0.0.1 y 0.0.0.0 son localhost; sin el punto final");
  assert.deepEqual(localApps("la API en http://localhost:11434/api/tags y http://localhost:8000/v1/models"), [], "las de API no son algo que se vea");
  assert.deepEqual(localApps("Pilas misma: http://localhost:1420/", "http://localhost:1420"), [], "nunca el origen de la propia ventana");
  assert.deepEqual(localApps("http://localhost:5173/ y otra vez http://localhost:5173/x").length, 1, "una por puerto");
  const say = (id: string, text: string, at: number): Item => ({ kind: "assistant", id, at, text, thinking: "", streaming: false }) as Item;
  const bash = (id: string, output: string): Item => ({ kind: "tool", id, callId: id, name: "bash", args: { command: "npm run dev" }, status: "running", output, startedAt: 9000 }) as Item;
  const cs = creationsOf([t("t1", "write", "C:/Users/x/proj/index.html"), bash("b2", "VITE ready\n  Local: http://localhost:5173/"), say("a3", "Listo, corre en http://localhost:5173/", 10_000)], cwd, "http://tauri.localhost");
  assert.deepEqual(cs.map((c) => [c.rel, c.kind]), [["index.html", "page"], ["localhost:5173", "app"]], "los archivos primero; la app una vez, al final");
  assert.equal(cs[1].url, "http://localhost:5173/");
});

caso("vista previa: los archivos de Office salen de lo que imprimen los helpers del skill office", () => {
  const cmd = 'node "C:/x/engine/skills/office/run.mjs" pptx_create d.spec.json d.pptx';
  assert.deepEqual(officeOutputs(cmd, '{"ok": true, "output": "d.pptx", "slides": 5}'), ["d.pptx"]);
  assert.deepEqual(officeOutputs(cmd, '{"ok": true, "output": "C:\\\\Users\\\\x\\\\proj\\\\v.xlsx"}'), ["C:\\Users\\x\\proj\\v.xlsx"]);
  assert.deepEqual(officeOutputs("python otro.py", '{"output": "d.pptx"}'), [], "solo comandos del lanzador");
  assert.deepEqual(officeOutputs(cmd, '{"output": "d.pdf"}'), []);
  const cwd = "C:\\Users\\x\\proj";
  const bash = (id: string, command: string, output: string, extra: Partial<Item> = {}): Item => ({ kind: "tool", id, callId: id, name: "bash", args: { command }, status: "done", output, startedAt: Number(id.slice(1)) * 1000, durationMs: 5, ...extra }) as Item;
  const cs = creationsOf([
    bash("b1", cmd, '{"ok": true, "output": "d.pptx"}'),
    bash("b2", cmd, '{"ok": true, "output": "C:\\\\otra\\\\e.docx"}'),
    bash("b3", cmd, '{"ok": true, "output": "f.xlsx"}', { status: "error" } as Partial<Item>),
  ], cwd);
  assert.deepEqual(cs.map((c) => [c.rel, c.kind]), [["d.pptx", "office"]], "fuera de la carpeta o fallido: nada");
});

caso("carpetas: dice cuál y cuántas cosas hay (sin «Miró»)", () => {
  const ls = (path: string, output = "") => describeTool({ name: "ls", args: { path }, output, status: "done" });
  assert.equal(ls("").title, "Revisó qué hay en la carpeta del proyecto");
  assert.equal(ls("C:/repo/src/ui/").title, "Revisó qué hay en la carpeta `src/ui/`");
  assert.deepEqual(ls(".", "a.ts\nb.ts\ndocs/\n").tags, ["3 elementos"]);
  assert.equal(describeCommand("ls docs", "", false).title, "Revisó qué hay en la carpeta `docs/`");
});

caso("el resumen de un grupo cuenta por clase; lo que pasa una vez se dice tal cual", () => {
  const t = (name: string, args: Record<string, unknown>) => ({ name, args, output: "", status: "done" as const });
  const s = groupSummary([t("bash", { command: 'W="$TEMP/x"; msedge --headless a.html' }), t("bash", { command: 'W="$TEMP/x"; msedge --headless b.html' }), t("read", { path: "C:/x/v2.png" })]);
  assert.equal(s, "Corrió msedge --headless a.html y msedge --headless b.html · leyó v2.png");
  assert.equal(groupSummary([t("grep", { pattern: "Hitos" }), t("read", { path: "a.html" }), t("read", { path: "b.html" })]), "Buscó «Hitos» · leyó a.html y b.html");
  // De más de tres, dos y cuántos faltan; el mismo archivo no se cuenta dos veces.
  assert.equal(groupSummary(["a", "b", "c", "d", "a"].map((x) => t("read", { path: `src/${x}.ts` }))), "Leyó a.ts, b.ts y 2 más");
  // Lo que no trae nombre se sigue contando.
  assert.equal(groupSummary([t("mcp__escritorio__click", {}), t("mcp__escritorio__scroll", {})]), "2 acciones en el escritorio");
});

caso("la web dice qué buscó y qué página leyó, con su enlace", () => {
  const t = (name: string, args: Record<string, unknown>) => ({ name, args, output: "", status: "done" as const });
  assert.equal(describeTool(t("WebSearch", { query: "hoteles" })).title, "Buscó en la web «hoteles»");
  assert.equal(describeTool(t("web_search", { query: "hoteles" })).title, "Buscó en la web «hoteles»");
  const page = t("WebFetch", { url: "https://www.hostinger.mx/precios" });
  assert.deepEqual([describeTool(page).title, stepLink(page)], ["Leyó hostinger.mx", "https://www.hostinger.mx/precios"]);
  assert.equal(stepLink(t("WebFetch", { url: "javascript:alert(1)" })), undefined, "solo páginas");
  assert.equal(groupSummary([page, t("WebFetch", { url: "https://akky.mx" })]), "Leyó hostinger.mx y akky.mx");
});

caso("guardar en la memoria dice qué guardó, y si no guardó", () => {
  const save = (output: string) => ({ name: "memory_save", args: { text: "El margen mínimo es 15 %" }, output, status: "done" as const });
  const ok = save("Guardada [n-42] (lesson, project); espera el visto bueno del usuario antes de usarse.");
  assert.deepEqual([describeTool(ok).title, describeTool(ok).tags, stepLink(ok)], ["Guardó en la memoria: «El margen mínimo es 15 %»", ["espera tu visto bueno"], "pilas://nota/n-42"]);
  assert.deepEqual(routeOf("pilas://nota/n-42"), { kind: "memory", note: "n-42" });
  const same = save("No guardé: se parece (0.91) a [n-7] El margen es 15 %");
  assert.deepEqual([describeTool(same).title, stepLink(same)], ["No la guardó, ya sabía algo parecido: «El margen mínimo es 15 %»", undefined]);
});

caso("si cambias de modelo a media conversación, se dice dónde", () => {
  const say = (id: string, model: string): Item => ({ kind: "assistant", id, at: 1, text: "x", thinking: "", streaming: false, model });
  const notes = groupItems([say("1", "glm-5.4"), say("2", "glm-5.4"), say("3", "claude-opus-5-6"), say("4", "<synthetic>")]).filter((p) => p.kind === "notice");
  assert.deepEqual(notes.map((n) => n.kind === "notice" && n.text), ["Desde aquí contesta Opus 5.6"]);
});

caso("un cambio que no se aplicó y se rehízo no es un paso en rojo: la tarjeta dice el intento", () => {
  const P = "C:/p/docs/x.html";
  const fail = (id: string): Item => ({ kind: "tool", id, callId: id, name: "edit", args: { path: P, edits: [] }, status: "error", output: "no coincide", startedAt: 1000 });
  const ok: Item = { kind: "tool", id: "ok", callId: "ok", name: "edit", args: { path: P, oldText: "a", newText: "b" }, status: "done", output: "", startedAt: 3000, durationMs: 5 };
  const read: Item = { kind: "tool", id: "r", callId: "r", name: "read", args: { path: P }, status: "done", output: "", startedAt: 2000, durationMs: 5 };
  const parts = groupItems([fail("f1"), read, fail("f2"), ok]);
  const edit = parts.find((p) => p.kind === "edit");
  assert.ok(edit && edit.kind === "edit" && edit.fails === 2);
  const steps = parts.filter((p) => p.kind === "steps").flatMap((p) => (p.kind === "steps" ? p.steps : []));
  assert.deepEqual(steps.map((s) => s.id), ["r"], "los intentos fallidos se van; lo demás se queda");
  // Si nunca se logró, la falla se queda a la vista.
  assert.equal(groupItems([fail("f3")]).filter((p) => p.kind === "steps").length, 1);
});

caso("lo que razonó antes de decir algo va con eso que dijo, no como un paso", () => {
  const a: Item = { kind: "assistant", id: "a1", text: "Listo.", thinking: "Reviso y respondo.", streaming: false, at: 5 } as Item;
  const parts = groupItems([a]);
  assert.equal(parts.length, 1);
  assert.ok(parts[0].kind === "say" && parts[0].thought === "Reviso y respondo.");
  const solo: Item = { kind: "assistant", id: "a2", text: "", thinking: "Leo el archivo.", streaming: false, at: 6 } as Item;
  const p2 = groupItems([solo]);
  assert.ok(p2[0].kind === "steps" && p2[0].steps[0].kind === "thought");
});

caso("al pasar a una herramienta, lo que pensaba deja de decir «Pensando…»", () => {
  const ev = (data: unknown) => ({ type: "bridge" as const, ev: { kind: "event" as const, data: data as never } });
  const up = (ame: unknown) => ev({ type: "message_update", assistantMessageEvent: ame });
  let st = reducer(initialState, ev({ type: "message_start", message: { role: "assistant" } }));
  st = reducer(st, up({ type: "thinking_delta", contentIndex: 0, delta: "Voy a escribir el archivo." }));
  const thought = (items: typeof st.items) => {
    for (const p of groupItems(items)) if (p.kind === "steps") for (const s of p.steps) if (s.kind === "thought") return s.streaming;
    return undefined;
  };
  assert.equal(thought(st.items), true);
  st = reducer(st, up({ type: "toolcall_start", contentIndex: 1, id: "c2", toolName: "write" }));
  assert.equal(thought(st.items), false);
});

caso("Claude Code lanzado por otro modelo: la misma tarjeta que un subagente", () => {
  const T = (o: Record<string, unknown>) => ({ kind: "tool" as const, id: "c", callId: "c", name: "claude_code", args: { task: "# Migra el cron a Cloud Run\n\nDetalles: …" }, output: "", startedAt: 1, ...o });
  const parts = groupItems([T({ status: "done" }), T({ id: "d", name: "Agent", status: "done" })] as never);
  assert.deepEqual(parts.map((p) => p.kind), ["agents"], "junto a los demás, no como paso suelto");
  const run = claudeCall(T({ status: "running", output: "▶ Claude Code iniciado (claude-opus-5-5) en /repo\n🧠 2 lecciones de memoria incluidas (a, b)\n💬 Reviso el cron actual\n→ Read infra/cron.yaml\n→ Bash npm test" }) as never);
  assert.equal(run.desc, "Migra el cron a Cloud Run");
  assert.equal(run.model, "claude-opus-5-5");
  assert.deepEqual(run.lines, ["Reviso el cron actual", "Lee infra/cron.yaml", "Corre npm test"]);
  assert.equal(run.result, undefined, "su avance no es su reporte");
  const done = claudeCall(T({ status: "done", output: "Quedó migrado.\n\n[Claude Code · sesión abc · 12 turnos · 45 s · ≈ $0.120]", details: { numTurns: 12 } }) as never);
  assert.deepEqual([done.result, done.turns, done.lines.length], ["Quedó migrado.", 12, 0]);
  assert.equal(claudeLine("→ mcp__pilas__buscar algo"), "mcp__pilas__buscar algo", "una herramienta que no conoce se dice tal cual");
});

caso("si el mensaje termina sin correrla (límite de salida), la herramienta en escritura queda como fallida", () => {
  const ev = (data: unknown) => ({ type: "bridge" as const, ev: { kind: "event" as const, data: data as never } });
  let st = reducer(initialState, ev({ type: "message_start", message: { role: "assistant" } }));
  st = reducer(st, ev({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "c9", toolName: "write" } }));
  st = reducer(st, ev({ type: "message_end", message: { role: "assistant", stopReason: "length", content: [] } }));
  const t = st.items.find((x) => x.kind === "tool")!;
  assert.ok(t.kind === "tool" && t.status === "error" && !t.pending && /límite de salida/.test(t.output));
});

caso("una respuesta que llega a su límite de salida lo dice, en vivo y al volver a abrirla", () => {
  const ev = (data: unknown) => ({ type: "bridge" as const, ev: { kind: "event" as const, data: data as never } });
  const cut = { role: "assistant", stopReason: "length", content: [{ type: "thinking", thinking: "Reviso los casos…" }] };
  let st = reducer(initialState, ev({ type: "message_start", message: { role: "assistant" } }));
  st = reducer(st, ev({ type: "message_end", message: cut }));
  for (const items of [st.items, itemsFromMessages([cut])]) {
    const e = groupItems(items).find((p) => p.kind === "error");
    assert.ok(e?.kind === "error" && /límite de salida/.test(e.text) && /continúa/.test(e.text));
  }
  // Cortada a media herramienta, o terminada bien: sin aviso.
  const tool = { ...cut, content: [{ type: "toolCall", id: "c1", name: "write", arguments: {} }] };
  for (const m of [tool, { ...cut, stopReason: "stop" }]) assert.ok(!groupItems(itemsFromMessages([m])).some((p) => p.kind === "error"));
});

console.log(`ok: ${n} casos`);
