/*
 * Rust simulado para revisar la ventana en un navegador sin Tauri (scripts/ui/responsivo/auditar.mjs).
 * Se inyecta antes de que cargue la página. Datos a propósito LARGOS (nombres, rutas, URLs sin espacios,
 * 36 tareas, montos grandes): ahí es donde la ventana se desborda.
 * Opciones en `window.__PILAS_MOCK` (las pone el corredor): { welcome: bool, carga: tokens que lleva, resumen: lo que se pidió para seguir en otra, turnos: number de turnos
 * anteriores en la conversación larga, subagentes: cuántos terminaron en ella }.
 */
(() => {
  const OPT = window.__PILAS_MOCK || {};
  const now = Date.now();
  const MIN = 60_000;
  const H = 60 * MIN;
  const DAY = 24 * H;
  const calls = (window.__calls = []);
  let cb = 1;

  const HOME = "/Users/usuario";
  const LONG_DIR = `${HOME}/Dev/clientes/aseguradora-del-norte/plataforma-cobranza-conciliacion-bancaria-monorepo`;
  const project = (id, name, folder, goal, i) => ({
    id, name, goal, folder, defaultModel: i === 1 ? "anthropic/claude-opus-5-5" : null, permissionMode: i === 2 ? "estricto" : null,
    position: i, createdAt: now - 90 * DAY, archivedAt: null, maxParallel: i === 1 ? 3 : null,
  });
  const PROJECTS = [
    project("general", "General", `${HOME}/Pilas/General`, "", 0),
    project("cobranza", "Plataforma de cobranza y conciliación bancaria para aseguradoras (migración a Cloud Run y Postgres 17)", LONG_DIR,
      "Que la conciliación de pagos de pólizas corra sola cada noche, con reportes por aseguradora, y que el equipo de cobranza deje de usar las hojas de cálculo compartidas por correo.", 1),
    project("voz", "Voz", `${HOME}/Dev/voz`, "Asistente de voz para el equipo de ventas", 2),
    project("pilas", "Pilas", `${HOME}/Dev/pilas`, "", 3),
    project("mercado", "Investigación de mercado: seguros de gastos médicos mayores en el Bajío 2027", `${HOME}/Documents/Investigacion/gmm-bajio-2027`, "", 4),
    project("campana", "Campaña_de_lanzamiento_Q1_2027_redes_sociales_y_newsletter_para_agentes", `${HOME}/Dropbox/Marketing/Campaña_de_lanzamiento_Q1_2027_redes_sociales_y_newsletter_para_agentes`, "", 5),
    project("libro", "Libro", `${HOME}/Documents/libro`, "", 6),
    project("infra", "Infraestructura y costos de nube", `${HOME}/Dev/infra`, "", 7),
  ];

  // Memoria: muchas notas y textos difíciles (rutas sin espacios, resúmenes largos). Vacía no enseña si algo se rompe.
  const LONG_PATH = `${LONG_DIR}/servicios/conciliacion/reportes/conciliacion-noviembre-2026-version-final-revisada.sql`;
  const note = (i, o = {}) => ({
    id: `n${i}`, kind: i % 3 ? "fact" : "lesson", scope: i % 5 ? "project" : "global", project: i % 5 ? (i % 2 ? LONG_DIR : `${HOME}/Dev/pilas`) : null,
    text: i % 4 ? `Las conciliaciones de noviembre se corren con \`npm run conciliar\`; el reporte número ${i} queda en la carpeta del mes.` : `El reporte ${i} sale de ${LONG_PATH} y se manda cada lunes al equipo de cobranza.`,
    source: null, createdAt: now - i * DAY, updatedAt: now - i * 5 * H, uses: i % 7, lastUsed: i % 7 ? now - i * H : null, helpful: 0, state: i < 5 ? "new" : "active", origin: "retro",
    useful: i % 4, notUseful: i % 2, pinned: i === 6, tags: i % 6 ? [] : ["conciliacion"], expiresAt: null, archivedAt: null, vector: true, inNotebook: i === 6 || i === 11, notebookOff: false,
    reinforcedAt: now - i * DAY, stale: false, evidenceShown: [], missing: [], doubtWhy: null, pendingWhy: null, ...o,
  });
  const NOTES = Array.from({ length: 140 }, (_, i) => note(i));
  const EPISODE = "Se concilió noviembre contra los tres bancos y quedaron 312 movimientos por aclarar; se corrigió el redondeo de los pagos en parcialidades, se agregó la prueba que faltaba y se dejó el informe listo para la junta del lunes, con la lista de pólizas que cambian de aseguradora en enero.";
  const MEMORIA = {
    notes: NOTES, episodes: 12, core: { path: `${HOME}/.pilas/agent/memory/core.md`, text: "- Escribe en español de México; directo.\n- En los proyectos se usa npm.", tokens: 24, cap: 150 },
    retros: Array.from({ length: 6 }, (_, i) => ({ sessionFile: `s${i}`, at: now - i * DAY, model: "glm", task: { id: "t1", title: "Conciliar los pagos de pólizas de gastos médicos mayores contra los estados de cuenta" }, result: { userTurns: 14 + i, episode: { text: EPISODE }, lessons: [{ status: "saved", id: `n${i * 3}`, text: NOTES[i * 3].text }], feedback: [], skills: [] } })),
    skippedRetros: 3,
    retroFailures: [
      { sessionFile: "f1", at: now - 20 * 60_000, tries: 1, error: "el ayudante retro tardó más de 300 s", runId: "r1", task: { id: "t1", title: "Conciliar los pagos de pólizas de gastos médicos mayores contra los estados de cuenta" } },
      { sessionFile: "f2", at: now - 5 * H, tries: 3, error: `ENOENT: no such file or directory, open '${LONG_PATH}'`, runId: null },
    ],
    imports: [], events: [], notebooks: {}, trusted: [], tend: null,
    places: [{ key: LONG_DIR, id: "cobranza", name: PROJECTS[1].name, archived: false }, { key: `${HOME}/Dev/pilas`, id: "pilas", name: "Pilas", archived: false }],
    projects: PROJECTS.map((p) => ({ id: p.id, name: p.name, key: p.folder, archived: false })),
    // Propuestas de todos los tipos, con motivos y nombres largos (§25).
    suggestions: [
      ["scope", ["n0"], null, { project: LONG_DIR, why: "habla de la conciliación nocturna y de sus reportes por aseguradora" }],
      ["scope", ["n5"], null, { project: `${HOME}/Dev/pilas`, why: "rutas y compilación de Pilas" }],
      ["engine", ["n10"], null, { engine: "claude", why: "herramienta propia de Claude Code" }],
      ["engine", ["n15"], null, { engine: "pi", why: `explica una herramienta que solo tiene ese motor y que se guarda en ${LONG_PATH}` }],
      ["old", ["n20"], null, { why: "existencias de un día" }],
      ["merge", ["n4", "n8", "n12"], NOTES[4].text, { score: 0.86, relation: "same", lost: ["conciliacion-noviembre-2026-version-final-revisada.sql", "--solo-pendientes"] }],
      ["global", ["n1", "n2"], NOTES[1].text, { score: 0.83, relation: "corrects" }],
      ["core", ["n25"], NOTES[25].text, { useful: 6, notUseful: 0 }],
      ["lesson", [], "Antes de publicar, revisa que la variable del entorno esté puesta.", { project: LONG_DIR, from: "friction", sessions: 4, example: `ENOENT: no such file or directory, open '${LONG_PATH}'` }],
    ].map(([kind, notes, text, detail], i) => ({ id: `g${i}`, at: now, kind, notes, text, detail, status: "open" })),
  };
  // Lo de Claude Code (solo lectura): un proyecto con varios repositorios y otro que solo tiene de estas.
  const ccNote = (dir, from, i) => ({ id: `cc:${dir}/nota-${i}.md`, path: `${dir}/nota-${i}.md`, from, title: `nota ${i} sobre la conciliacion y sus pruebas`, text: i % 3 ? `Las pruebas de extremo a extremo número ${i} tardan más los lunes; conviene correrlas por partes.` : `El reporte ${i} se arma desde ${LONG_PATH}`, updatedAt: now - i * 9 * H });
  const ccFolder = (name, n, hidden = 0) => ((dir) => ({ name, dir, hidden, notes: Array.from({ length: n }, (_, i) => ccNote(dir, name, i)) }))(`${HOME}/.claude/projects/-Users-usuario-Dev-${name}/memory`);
  const CC = [ccFolder("plataforma-cobranza-conciliacion-bancaria-monorepo", 90, 2), ccFolder("servicio-de-reportes", 14), ccFolder("libro", 9)];
  const CLAUDE = { folders: CC, projects: [{ id: "cobranza", dirs: [CC[0].dir, CC[1].dir] }, { id: "libro", dirs: [CC[2].dir] }] };

  const TITLES = [
    "Conciliar los pagos de pólizas de gastos médicos mayores contra los estados de cuenta de BBVA, Banorte y Santander del trimestre",
    "Migrar el cron de conciliación nocturna a Cloud Run Jobs con reintentos y alertas a Slack",
    "Revisar por qué https://consola.cloud.google.com/run/detail/us-central1/conciliacion-nocturna-produccion/logs?project=aseguradora-norte-prod-4815 marca 502",
    "Reporte mensual de cobranza por aseguradora y por agente (PDF + Excel)",
    "Arreglar typo",
    "Pruebas de carga del endpoint /api/v2/conciliaciones/lotes/{loteId}/movimientos/pendientes-de-aplicar",
    "Documentar el flujo de aclaraciones con el banco",
    "Quitar las hojas de cálculo compartidas por correo y pasarlas a la plataforma",
    "Actualizar dependencias (React 19.2, Vite 7, Tauri 2.9)",
    "Revisar_el_archivo_layout_BBVA_H2H_version_definitiva_FINAL_v3_corregido.xlsx",
    "Tablero de indicadores: días de cartera vencida, tasa de recuperación y pólizas canceladas por falta de pago",
    "Normalizar RFC y CURP en la tabla de asegurados",
  ];
  const STATUSES = ["backlog", "next", "doing", "review", "done", "next", "backlog", "done"];
  const mkTask = (id, projectId, title, i, extra = {}) => ({
    id, projectId, title,
    notes: i % 3 === 0 ? `Contexto: ver ${LONG_DIR}/docs/conciliacion/README.md y la liga https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789?usp=sharing` : "",
    doneWhen: i % 2 === 0 ? "El reporte cuadra al centavo contra el estado de cuenta y queda guardado en la carpeta compartida de cobranza con el nombre del mes" : "",
    status: STATUSES[i % STATUSES.length], position: i, dueDate: i % 5 === 0 ? "2026-12-10" : i % 7 === 0 ? "2026-12-20" : null,
    today: i % 4 === 0, source: "manual", milestoneId: i % 3 === 0 ? "m1" : i % 3 === 1 ? "m2" : null,
    createdAt: now - (40 - i) * DAY, updatedAt: now - i * H, doneAt: STATUSES[i % STATUSES.length] === "done" ? now - i * H : null, kind: "work",
    ...extra,
  });
  const TASKS = [];
  for (let i = 0; i < 36; i++) TASKS.push(mkTask(`t${i + 1}`, "cobranza", `${TITLES[i % TITLES.length]}${i >= TITLES.length ? ` (${Math.floor(i / TITLES.length) + 1})` : ""}`, i));
  // t1: la conversación larga, trabajando.
  TASKS[0].status = "doing";
  TASKS[1].status = "doing";
  TASKS[2].status = "review";
  TASKS[3].status = "doing";
  TASKS[4].status = "next";
  for (let i = 0; i < 8; i++) TASKS.push(mkTask(`g${i + 1}`, "general", TITLES[(i + 3) % TITLES.length], i));
  for (let i = 0; i < 6; i++) TASKS.push(mkTask(`k${i + 1}`, "voz", `Voz: ${TITLES[(i + 5) % TITLES.length]}`, i));
  const taskById = (id) => TASKS.find((t) => t.id === id) ?? null;

  const RUN_ID = "r1";
  const CWD = LONG_DIR;
  const mkRun = (id, taskId, attempt, state, extra = {}) => ({
    id, taskId, attempt, state, model: "anthropic/claude-opus-5-5", permissionMode: "seguro",
    sessionFile: `${HOME}/.pilas/agent/sessions/--Users-usuario-Dev-clientes-aseguradora--/2026-12-15T10-02-11_${id}.jsonl`,
    cwd: CWD, worktree: null, baseBranch: "main",
    activity: state === "working" ? "corriendo npm run test:integracion -- --runInBand --testPathPattern=conciliacion/lotes" : null,
    planJson: state === "working" ? JSON.stringify({ steps: ["Leer los layouts de los tres bancos", "Escribir el conciliador por lote con pruebas", "Correr las pruebas de integración contra la base de staging", "Generar el reporte trimestral en HTML, Markdown y PowerPoint", "Pedir revisión"], done: 2 }) : null,
    tokensIn: 18_734_221, tokensOut: 1_204_877, cost: 1234.5678, summary: state === "review" ? "Listo: concilié 48,213 movimientos; 312 quedan pendientes de aclaración." : null,
    error: state === "failed" ? "Error: ENOENT: no such file or directory, open '/Users/usuario/Dev/clientes/aseguradora-del-norte/plataforma-cobranza-conciliacion-bancaria-monorepo/data/estados-de-cuenta/2026-11/banorte/EDO_CTA_0001234567_NOV2026.csv'" : null,
    origin: "manual", routineId: null, unattended: false, createdAt: now - 3 * H, startedAt: now - 3 * H + 5000, endedAt: state === "closed" || state === "review" || state === "failed" ? now - H : null,
    via: null, fromScratch: false, costBase: 0, extraCost: 12.34, tokensInBase: 0, tokensOutBase: 0, denied: [],
    ...extra,
  });
  const RUNS = {
    t1: [mkRun("r0", "t1", 1, "closed", { model: "zai/glm-5.4", endedAt: now - 5 * H }), mkRun(RUN_ID, "t1", 2, "working")],
    t2: [mkRun("r2", "t2", 1, "needs_you")],
    t3: [mkRun("r3", "t3", 1, "review")],
    t4: [mkRun("r4", "t4", 1, "failed")],
    t5: [mkRun("r5", "t5", 1, "queued")],
  };
  // `quietas`: tres entregadas y vistas hace 19 días (se cierran solas).
  if (OPT.quietas) {
    localStorage.setItem("pilas.vista.desde", "1");
    for (let i = 9; i < 12; i++) {
      const id = `t${i + 1}`;
      Object.assign(TASKS[i], { status: "review", updatedAt: now - 20 * DAY });
      RUNS[id] = [mkRun(`q${i}`, id, 1, "review", { startedAt: now - 21 * DAY, endedAt: now - 20 * DAY })];
      localStorage.setItem(`pilas.vista.${id}`, String(now - 19 * DAY));
    }
  }
  const closeRun = (a, state, status) => {
    const run = Object.values(RUNS).flat().find((r) => r.id === a.runId);
    Object.assign(run, { state });
    Object.assign(taskById(run.taskId), { status, updatedAt: Date.now() });
    return { run: { ...run }, task: { ...taskById(run.taskId) } };
  };
  const openRuns = () => Object.values(RUNS).flat().filter((r) => r.state !== "closed").map((run) => ({ run, task: taskById(run.taskId) }));

  const inbox = (id, kind, taskId, runId, title, body, payload = null, ago = 10) => ({ id, kind, projectId: "cobranza", taskId, runId, title, body, payload, createdAt: now - ago * MIN, resolvedAt: null, resolution: null });
  const INBOX = [
    inbox("i1", "permission", "t2", "r2", "Pide permiso para ejecutar «gcloud run jobs execute conciliacion-nocturna-produccion --region=us-central1 --wait --project=aseguradora-norte-prod-4815»", "Comando delicado: toca producción",
      JSON.stringify({ dialogId: "d1", method: "select", request: { title: "¿Permitir «gcloud run jobs execute conciliacion-nocturna-produccion --region=us-central1 --wait --project=aseguradora-norte-prod-4815»?", message: `Carpeta: ${CWD}`, options: ["Permitir una vez", "Permitir siempre en este proyecto", "No permitir"] } }), 4),
    inbox("i2", "question", "t2", "r2", "Te pregunta: ¿Uso el layout H2H nuevo de BBVA o el de 2024 para los estados de cuenta de noviembre?", "", null, 9),
    inbox("i3", "review", "t3", "r3", TASKS[2].title, "Listo: concilié 48,213 movimientos; 312 quedan pendientes de aclaración.", null, 30),
    inbox("i4", "failure", "t4", "r4", TASKS[3].title, mkRun("x", "t4", 1, "failed").error, null, 50),
    inbox("i5", "routine", null, null, "Rutina «Revisión de cartera vencida de los lunes por aseguradora y por agente» terminó", "Dejó el reporte en Rutinas/2026-12-14-cartera-vencida.md", JSON.stringify({ outcome: "ok", file: `${CWD}/Rutinas/2026-12-14-revision-de-cartera-vencida-por-aseguradora-y-agente.md` }), 120),
  ];

  // ───────────── La conversación larga (t1 / r1) ─────────────
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  let seq = 0;
  const T = (mins) => now - 3 * H + mins * MIN;
  const user = (text, mins) => ({ role: "user", content: [{ type: "text", text }], timestamp: T(mins) });
  const said = (text, mins, extra = {}) => ({ role: "assistant", content: [...(extra.thinking ? [{ type: "thinking", thinking: extra.thinking }] : []), ...(text ? [{ type: "text", text }] : []), ...(extra.tools ?? [])], model: "claude-opus-5-5", stopReason: extra.tools ? "toolUse" : "stop", timestamp: T(mins), ...(OPT.carga ? { usage: { input: 2, output: 300, cacheRead: OPT.carga, cacheWrite: 0, contextWindow: 1_000_000 } } : {}) });
  const call = (name, args) => ({ type: "toolCall", id: `c${++seq}`, name, arguments: args });
  const result = (c, text, mins, extra = {}) => ({ role: "toolResult", toolCallId: c.id, content: [{ type: "text", text }, ...(extra.image ? [{ type: "image", data: PNG, mimeType: "image/png" }] : [])], isError: !!extra.error, timestamp: T(mins), durationMs: extra.ms ?? 1800 });
  const step = (msgs, mins, name, args, out, extra) => {
    const c = call(name, args);
    msgs.push(said(extra?.say ?? "", mins, { tools: [c], thinking: extra?.thinking }));
    msgs.push(result(c, out, mins + 1, extra));
  };
  const WIDE_TABLE = [
    "| Aseguradora | Movimientos | Conciliados | Pendientes | Monto conciliado (MXN) | Monto pendiente (MXN) | Diferencia vs. estado de cuenta | Banco | Archivo de origen |",
    "|---|---:|---:|---:|---:|---:|---:|---|---|",
    `| Seguros Atlántico del Norte S.A. de C.V. | 18,442 | 18,301 | 141 | $1,284,551,203.17 | $4,882,019.55 | $0.00 | BBVA | ${CWD}/data/estados-de-cuenta/2026-11/bbva/EDO_CTA_BBVA_H2H_NOV2026.csv |`,
    `| Grupo Asegurador Bajío | 14,983 | 14,902 | 81 | $903,114,876.40 | $2,004,113.08 | $-12.40 | Banorte | ${CWD}/data/estados-de-cuenta/2026-11/banorte/EDO_CTA_0001234567_NOV2026.csv |`,
    `| Protección Familiar Integral | 14,788 | 14,698 | 90 | $711,903,446.92 | $1,773,880.10 | $0.00 | Santander | https://santander.example.com/empresas/descargas/estados-de-cuenta/2026/11/EDO_CTA_SANTANDER_NOV2026_FINAL.csv |`,
  ].join("\n");
  const CODE = [
    "```ts",
    "export async function conciliarLote(loteId: string, { banco, desde, hasta, tolerancia = 0.005 }: OpcionesConciliacion): Promise<ResultadoConciliacion> {",
    "  const movimientos = await db.query<MovimientoBancario>(`SELECT * FROM movimientos_bancarios WHERE lote_id = $1 AND banco = $2 AND fecha_operacion BETWEEN $3 AND $4 ORDER BY fecha_operacion, referencia_numerica`, [loteId, banco, desde, hasta]);",
    "  const pagos = await pagosPendientesDeAplicar({ banco, desde, hasta });",
    "  return emparejar(movimientos, pagos, { tolerancia, criterio: [\"referencia\", \"monto\", \"fecha\"] });",
    "}",
    "```",
  ].join("\n");
  const msgs = [];
  // Turnos de antes, de lo que se pide de verdad: cortos, largos, y uno por hora hacia atrás (cruzan de día).
  const PIDE = ["revisa por qué falla el lote de Banorte", "agrega una prueba para el lote vacío y corre toda la suite de integración antes de decirme que ya quedó, porque la vez pasada se nos fue una regresión", "ok", "mejor con tolerancia de medio centavo", "¿esto afecta a los agentes que ya cerraron el mes?", "sube los cambios a la rama"];
  for (let i = 0; i < (OPT.turnos ?? 0); i++) {
    const t0 = (i - OPT.turnos) * 60;
    msgs.push(user(PIDE[i % PIDE.length], t0));
    step(msgs, t0 + 1, i === 3 ? "Agent" : "bash", i === 3 ? { description: "Buscar otros lotes vacíos", subagent_type: "Explore", prompt: "…" } : { command: `npm test -- lote-${i}` }, `PASS lote-${i}`, { ms: ((i * 7) % 50) * MIN });
    msgs.push(said(`Listo, quedó el paso ${i + 1}.`, t0 + 2 + ((i * 7) % 50)));
  }
  for (let i = 0; i < (OPT.subagentes ?? 0); i++)
    step(msgs, -30, "Agent", { description: `Revisar el lote ${i + 1}`, subagent_type: "Explore", prompt: "…" }, i % 41 === 7 ? "Agent failed: sin respuesta" : `Lote ${i + 1} revisado.`, { ms: 20_000 + ((i * 37) % 97) * 9000, error: i % 41 === 7 });
  msgs.push(user(`Necesito que concilies los pagos de pólizas de noviembre contra los estados de cuenta de BBVA, Banorte y Santander. Los archivos están en ${CWD}/data/estados-de-cuenta/2026-11/ y el layout nuevo de BBVA viene en https://www.bbva.mx/content/dam/public-web/mexico/documents/empresas/banca-electronica/net-cash/layouts/LAYOUT_H2H_ESTADO_DE_CUENTA_MT940_V4.2_2026.pdf — al final quiero el reporte en HTML, en Markdown y en PowerPoint para la junta del lunes.`, 0));
  msgs.push(said("Va. Primero leo los tres layouts y la estructura de la carpeta para saber qué columnas trae cada banco.", 1, { thinking: "El usuario quiere conciliación de noviembre. Hay tres bancos con layouts distintos; el de BBVA cambió a la versión 4.2. Conviene leer primero los encabezados de cada CSV." }));
  step(msgs, 2, "read", { path: `${HOME}/.pilas/agent/claude-skills/conciliacion-1a2b3c4d/skills/conciliacion-bancaria-layouts-h2h-bbva-banorte-santander/SKILL.md` }, "Launching skill: pilas:conciliacion-bancaria-layouts-h2h-bbva-banorte-santander");
  step(msgs, 2, "skill", { name: "verify" }, "Launching skill: verify");
  step(msgs, 2, "skill_manage", { action: "patch", name: "conciliacion-bancaria-layouts-h2h-bbva-banorte-santander", old: "a", new: "b" }, "Skill actualizado.");
  step(msgs, 2, "read", { path: `${CWD}/data/estados-de-cuenta/2026-11/bbva/EDO_CTA_BBVA_H2H_NOV2026.csv` }, "FECHA_OPERACION,FECHA_VALOR,REFERENCIA_NUMERICA,REFERENCIA_ALFANUMERICA,CONCEPTO,CARGO,ABONO,SALDO,CODIGO_TRANSACCION,SUCURSAL,DESCRIPCION_DETALLADA_DEL_MOVIMIENTO_SEGUN_LAYOUT_H2H_V4_2\n2026-11-01,2026-11-01,0001234567890123,POL-GMM-2026-000184223-RECIBO-0011,PAGO POLIZA,0.00,18450.00,1284551203.17,T20,0042,ABONO POR TRANSFERENCIA SPEI DE CUENTA CLABE 012180001234567891 ORDENANTE SEGUROS ATLANTICO DEL NORTE");
  step(msgs, 4, "bash", { command: `cd ${CWD} && ls -la data/estados-de-cuenta/2026-11/*/ && wc -l data/estados-de-cuenta/2026-11/*/*.csv && head -3 data/estados-de-cuenta/2026-11/banorte/EDO_CTA_0001234567_NOV2026.csv` },
    `data/estados-de-cuenta/2026-11/banorte/:\ntotal 18432\n-rw-r--r--  1 usuario staff  9437184 Dec  1 08:12 EDO_CTA_0001234567_NOV2026.csv\n\n   18442 data/estados-de-cuenta/2026-11/bbva/EDO_CTA_BBVA_H2H_NOV2026.csv\n   14983 data/estados-de-cuenta/2026-11/banorte/EDO_CTA_0001234567_NOV2026.csv\n   14788 data/estados-de-cuenta/2026-11/santander/EDO_CTA_SANTANDER_NOV2026_FINAL.csv\n   48213 total`);
  step(msgs, 6, "read", { path: `${HOME}/Desktop/outputs/pilas/capturas/estado-de-cuenta-banorte-noviembre-2026-pagina-1-de-48.png` }, "", { image: true });
  msgs.push(said(`Encontré **48,213 movimientos** en total. Así queda el cruce por aseguradora:\n\n${WIDE_TABLE}\n\nEl conciliador por lote queda así (en \`${CWD}/packages/conciliacion/src/lotes/conciliar-lote.ts\`):\n\n${CODE}\n\nLa referencia que no cuadra viene de \`POL-GMM-2026-000184223-RECIBO-0011-COMPLEMENTO-DE-PAGO-PARCIAL-SPEI-DEVUELTO\`; la dejé en pendientes.`, 8));
  step(msgs, 9, "edit", { path: `${CWD}/packages/conciliacion/src/lotes/conciliar-lote.ts`, oldText: "const tolerancia = 0.01;", newText: "const tolerancia = opciones.tolerancia ?? 0.005;" }, "Edité packages/conciliacion/src/lotes/conciliar-lote.ts");
  step(msgs, 11, "write", { path: `${CWD}/docs/reportes/2026-11/informe-conciliacion-noviembre-2026.html`, content: "<!doctype html><html><head><title>Informe</title></head><body><h1>Conciliación noviembre 2026</h1></body></html>" }, "Escribí docs/reportes/2026-11/informe-conciliacion-noviembre-2026.html");
  step(msgs, 13, "write", { path: `${CWD}/docs/reportes/2026-11/resumen-para-la-junta-del-lunes.md`, content: "# Resumen\n\n- 48,213 movimientos" }, "Escribí docs/reportes/2026-11/resumen-para-la-junta-del-lunes.md");
  step(msgs, 15, "write", { path: `${CWD}/docs/reportes/2026-11/grafica-cartera-vencida-por-aseguradora.svg`, content: "<svg xmlns='http://www.w3.org/2000/svg' width='400' height='200'><rect width='400' height='200' fill='#e6ecfb'/></svg>" }, "Escribí docs/reportes/2026-11/grafica-cartera-vencida-por-aseguradora.svg");
  step(msgs, 17, "bash", { command: `node ${HOME}/.pilas/agent/skills/office/run.mjs pptx --from docs/reportes/2026-11/resumen-para-la-junta-del-lunes.md --out docs/reportes/2026-11/presentacion-junta-cobranza-lunes-15-dic.pptx` }, `{"ok": true, "output": "${CWD}/docs/reportes/2026-11/presentacion-junta-cobranza-lunes-15-dic.pptx", "slides": 12}`);
  step(msgs, 19, "Agent", { description: "Revisar las pruebas de integración del conciliador contra staging y reportar las que fallan con su causa", subagent_type: "general-purpose", prompt: "Corre las pruebas…" }, "3 pruebas fallan: tolerancia de redondeo en Banorte (2) y un lote vacío (1).");
  // Claude Code lanzado por otro modelo: con un reporte largo («Ver completo»).
  step(msgs, 20, "claude_code", { task: "Revisa el conciliador completo y dime qué rompería una fecha en otra zona horaria\n\nContexto: …" }, `Revisé el conciliador. ${"La fecha de corte se compara en UTC y el estado de cuenta viene en hora de Ciudad de México, así que los movimientos de la noche caen al día siguiente. ".repeat(6)}\n\n[Claude Code · sesión 9f2c · 12 turnos · 48 s · ≈ $0.214]`, { ms: 48000 });
  msgs.push(said(`Te dejo los entregables:\n\n- ${CWD}/docs/reportes/2026-11/informe-conciliacion-noviembre-2026.html\n- ${CWD}/docs/reportes/2026-11/resumen-para-la-junta-del-lunes.md\n- ${HOME}/Desktop/outputs/pilas/boceto-panel-contexto-version-final-revisada-con-comentarios-de-cliente.png\n\nY la liga al tablero: https://lookerstudio.google.com/reporting/9f8e7d6c-5b4a-3210-fedc-ba9876543210/page/p_conciliacion_noviembre_2026?params=%7B%22aseguradora%22%3A%22todas%22%7D`, 21));
  msgs.push(user("Perfecto. Ahora corre las pruebas de integración y dime cuáles fallan. Te adjunto la captura del error que me salió ayer.", 23));
  for (let i = 0; i < 6; i++) step(msgs, 24 + i * 2, i % 2 ? "read" : "bash", i % 2 ? { path: `${CWD}/packages/conciliacion/test/integracion/lotes/caso-${i}-movimientos-con-referencia-alfanumerica-truncada.test.ts` } : { command: `npm run test:integracion -- --runInBand --testPathPattern=conciliacion/lotes/caso-${i}` }, `PASS packages/conciliacion/test/integracion/lotes/caso-${i}.test.ts (12.4 s)\n  ✓ concilia ${1000 * i} movimientos (842 ms)`);
  // La pregunta con opciones de etiqueta larga (los botones se encimaban, captura de Fabian del 15-dic).
  msgs.push(said(":::opciones ¿Qué hago con las 1,003 duplicadas?\n- Aplicar y borrar las copias duplicadas | Antes de borrar guardo las 1,003 en un archivo en el droplet; las citas de los eventos ya apuntarán a la nota original, así que nada queda roto (recomendada)\n- Aplicar sin borrar, solo con la marca | Las 1,363 quedan con su liga real y las citas corregidas, pero las duplicadas siguen contando dos veces\n- No aplicar todavía | Queda el archivo de correspondencias en el droplet para hacerlo después\n:::", 36));
  const SESSION = { path: RUNS.t1[1].sessionFile, id: "s1", cwd: CWD, name: null, parentSession: null, model: "claude-opus-5-5", messages: msgs,
    subagents: [{ id: "sa1", type: "general-purpose", description: "Revisar las pruebas de integración del conciliador contra staging y reportar las que fallan con su causa", status: "completed", startedAt: T(19), completedAt: T(20), result: "3 pruebas fallan" }] };
  const SHORT_SESSION = (r) => ({ path: r.sessionFile, id: r.id, cwd: CWD, name: null, parentSession: null, model: "claude-opus-5-5", messages: [user(taskById(r.taskId)?.title ?? "Hola", 0), said("Va, empiezo por revisar la carpeta.", 1), ...(OPT.resumen ? [user(OPT.resumen, 2), said("**Qué buscas:** migrar el cron nocturno a Cloud Run Jobs con reintentos y avisos a Slack.\n\n**Hecho y comprobado:** el job corre a mano en staging.\n\n**Falta:** el disparador de las 2:00. Siguiente paso: `gcloud scheduler jobs create http conciliacion-nocturna`.\n\n**Importa:** rama `cron-a-jobs`, `infra/jobs/conciliacion.yaml`.", 3)] : [])], subagents: [] });

  // ───────────── Cambios en archivos (Resultados / Contexto) ─────────────
  const CHANGES = Array.from({ length: 14 }, (_, i) => ({
    path: i === 0 ? `${CWD}/packages/conciliacion/src/lotes/conciliar-lote.ts` : `packages/conciliacion/src/${["lotes", "bancos/bbva", "bancos/banorte", "reportes"][i % 4]}/archivo-con-nombre-bastante-largo-numero-${i}-para-probar-elipsis.ts`,
    key: `k${i}`, edits: i + 1, added: 120 * i + 7, removed: 13 * i, created: i % 3 === 0, lastAt: now - i * MIN,
    also: i === 2 ? [{ runId: "r3", taskId: "t3", title: TASKS[2].title, state: "review" }] : [], state: i === 4 ? "conflict" : "applied", why: null,
  }));

  // ───────────── Rutinas ─────────────
  const mkRoutine = (id, title, i) => ({
    id, projectId: i % 2 ? "cobranza" : "general", title, prompt: `Revisa la cartera vencida en ${CWD}/data y escribe un resumen por aseguradora y por agente con los montos y los días de atraso; marca en rojo lo de más de 90 días.`,
    schedule: ["0 9 * * 1", "30 8,18 * * 1-5", "0 9 * * 1#1", "0 18 L * *", "0 17 * * 5"][i % 5], scheduleText: ["cada lunes a las 9:00", "de lunes a viernes a las 8:30 y 18:30", "cada día hábil a las 7:30 de la mañana excepto los días festivos oficiales", "el último día de cada mes a las 18:00", "cada viernes a las 17:00"][i % 5], enabled: i !== 3, permission: "mirar", output: i % 2 ? "file" : "inbox",
    missed: "once", model: null, allowed: i === 1 ? ["comando:npm run reporte:cartera-vencida -- --formato=markdown --salida=Rutinas/"] : [], lastRunAt: now - DAY, nextRunAt: now + 2 * DAY,
    createdAt: now - 30 * DAY, updatedAt: now - DAY, deletedAt: null, kind: i === 4 ? "review" : "prompt",
    last: mkRun(`rr${i}`, `t${i + 6}`, 1, i === 1 ? "failed" : "closed", { routineId: id, origin: "routine", unattended: true, denied: i === 1 ? [{ key: "comando:gcloud sql connect cobranza-prod --user=lectura --database=conciliacion", reason: "Comando delicado", detail: "gcloud sql connect cobranza-prod --user=lectura --database=conciliacion" }] : [] }),
    running: i === 0, next: [now + 2 * DAY, now + 9 * DAY, now + 16 * DAY],
  });
  const ROUTINES = [
    mkRoutine("ro1", "Revisión de cartera vencida de los lunes por aseguradora y por agente", 0),
    mkRoutine("ro2", "Descargar_estados_de_cuenta_BBVA_Banorte_Santander_y_dejarlos_en_la_carpeta_compartida", 1),
    mkRoutine("ro3", "Resumen diario", 2),
    mkRoutine("ro4", "Limpiar ramas viejas", 3),
    mkRoutine("ro5", "Revisión semanal", 4),
  ];

  // ───────────── Modelos, agentes, ajustes ─────────────
  const MODELS = [
    ["anthropic", "claude-opus-5-5", "1M"], ["anthropic", "claude-sonnet-5", "1M"], ["openai", "gpt-5.3-codex-max-preview-2026-11-20", "400K"],
    ["zai", "glm-5.4", "200K"], ["google", "gemini-3.5-pro-experimental-thinking-exp-1206", "2M"], ["local", "qwen3.6-35b-a3b-instruct-q4_k_m", "128K"],
    ["openrouter", "deepseek/deepseek-v4-reasoner-distill-llama-70b:free", "64K"],
  ].map(([provider, id, context]) => ({ provider, id, context, reasoning: true, images: provider !== "zai" }));
  const AGENTS = [
    { name: "revisor-de-conciliaciones-bancarias", label: "Revisor de conciliaciones bancarias y aclaraciones con los bancos", description: "Úsalo cuando haya que revisar que una conciliación cuadra al centavo contra el estado de cuenta, y redactar las aclaraciones.", instructions: "Revisa…", model: "anthropic/claude-opus-5-5", thinking: "alto", caps: "mirar", tools: [], maxTurns: 40, projectId: "cobranza", builtin: null, promptMode: null, path: `${HOME}/.pilas/agent/agents/revisor-de-conciliaciones-bancarias.md`, lastTest: { ok: 3, of: 4, at: now - DAY } },
    { name: "Explore", label: "Explorar", description: "Busca en el código sin cambiar nada.", instructions: "", model: null, thinking: null, caps: "mirar", tools: [], maxTurns: 20, projectId: null, builtin: "Explore", promptMode: null, path: null, lastTest: null },
    { name: "redactor", label: "Redactor_de_reportes_para_la_junta_semanal_de_cobranza", description: "Escribe reportes.", instructions: "", model: "zai/glm-5.4", thinking: "medio", caps: "editar", tools: ["read", "write", "edit", "bash", "grep", "find", "ls", "web_fetch", "web_search"], maxTurns: 25, projectId: null, builtin: null, promptMode: null, path: `${HOME}/.pilas/agent/agents/redactor.md`, lastTest: null, disabled: true },
  ];
  // Skills: nombres sin espacios, descripciones al límite, una mejora con renglones largos y una que ya no cabe.
  const SK_DESC = "Úsalo cuando haya que leer los layouts de estados de cuenta de los tres bancos y normalizar montos, fechas y referencias antes de conciliar. Compara contra el estado de cuenta. No para los reportes de la junta.";
  const SK_PLACE = { id: "cobranza", name: PROJECTS.find((p) => p.id === "cobranza").name };
  const skDraft = (id, more) => ({ id, at: now - H, state: "open", action: "create", name: id, scope: "global", why: "Te ahorra volver a buscar los pasos cada mes.", from: { kind: "chat" }, ...more });
  const SK_BODY = `# Conciliar\n\n1. Corre \`npm run conciliar -- --mes=<AAAA-MM>\`.\n2. Compara el total contra el estado de cuenta.\n\n## Trampas\n\n- El archivo vive en \`${LONG_PATH}\`.`;
  const SKILLS = {
    skills: Array.from({ length: 7 }, (_, i) => ({ name: i === 0 ? "conciliacion-bancaria-layouts-h2h-bbva-banorte-santander-2026" : `procedimiento-${i}`, description: SK_DESC, scope: i % 2 ? "global" : "project", place: i === 2 || i === 4 ? "repo" : "pilas", ...(i === 2 ? { shared: true } : i === 4 ? { shared: false } : {}), ...(i % 2 ? {} : { project: SK_PLACE }), file: `${HOME}/.pilas/agent/skills/x${i}/SKILL.md`, author: i % 3 ? "pilas" : "usuario", updated: now - i * DAY, uses: 33 * i, ...(i ? { lastUsed: now - i * DAY } : {}), ...(i > 1 ? { judged: 9 * i, helped: 7 * i } : {}) })),
    shipped: [{ name: "office", description: "Crea, edita y valida documentos de Word, hojas de Excel y presentaciones.", file: `${HOME}/office/SKILL.md` }],
    drafts: [
      skDraft("conciliar-el-mes-completo-contra-el-banco", { scope: "project", place: SK_PLACE, description: SK_DESC, body: SK_BODY }),
      skDraft("procedimiento-1", { action: "improve", why: "Faltaba decir qué hacer cuando el banco manda el archivo dos veces.", lost: ["npm run conciliar -- --mes=<AAAA-MM> --archivo-unico-por-dia", LONG_PATH], beforeDescription: SK_DESC, description: SK_DESC.replace("los tres bancos", "los cuatro bancos"), edits: [{ old: "2. Compara el total contra el estado de cuenta.", new: `2. Si hay dos archivos del mismo día, usa el último: \`ls -t ${LONG_PATH}\`.\n3. Compara el total contra el estado de cuenta.` }] }),
      skDraft("procedimiento-3", { action: "improve", why: "Un paso ya no era así.", edits: [{ old: "a", new: "b" }], stale: "el skill cambió después de proponer esto" }),
      skDraft("procedimiento-5", { action: "retire", why: "Lleva tres meses sin usarse y otro skill cubre lo mismo." }),
      skDraft("subir-los-reportes-al-servidor-de-la-aseguradora", { why: "Viene en el paquete «Cobranza de la oficina de Monterrey».", from: { kind: "package", title: "Cobranza" }, description: SK_DESC, body: SK_BODY, flags: ["descarga y ejecuta algo", "intenta cambiar las reglas"], files: [{ path: "scripts/subir-reportes-del-mes-a-la-aseguradora.sh", bytes: 900, script: true }, { path: "assets/logo.png", bytes: 9000, script: false }] }),
    ],
    decided: [
      skDraft("respaldar-las-fotos", { state: "applied", decidedAt: now - H }),
      skDraft("borrar-ramas-viejas", { state: "dropped", problem: "Fue de una sola vez." }),
      skDraft("abrir-la-tienda", { state: "discarded", decidedAt: now - DAY, scope: "project", place: SK_PLACE }),
    ],
    waiting: 2,
    gone: [{ name: "publicar-la-pagina", at: now - 3 * DAY, why: "deleted", dir: "x", scope: "global" }],
    tokens: { general: 640, projects: { cobranza: 980 } },
    care: null,
  };

  const visorKind = (p) => (/\.(png|jpe?g|gif|webp|svg)$/i.test(p) ? "image" : /\.html?$/i.test(p) ? "page" : /\.md$/i.test(p) ? "doc" : /\.(pptx|docx|xlsx)$/i.test(p) ? "office" : /\.pdf$/i.test(p) ? "pdf" : null);

  // ───────────── «En marcha» ─────────────
  const bgItem = (id, description, more = {}) => ({ id, kind: "agent", type: "general-purpose", description, model: "glm-5.4", status: "running", startedAt: now - 4 * MIN, lastAt: now, now: { tool: "bash", args: { command: "npm test" }, running: true, at: now }, tail: null, sessionFile: null, canSteer: false, ...more });
  const BACKGROUND = {
    [RUN_ID]: [
      bgItem("a1", "Contar los movimientos sin conciliar por banco en los últimos 7 días", { now: { tool: "read", args: { path: `${CWD}/packages/conciliacion/src/lotes/conciliar-lote.ts` }, running: false, at: now } }),
      bgItem("trabado", "Contrastar_la_seccion_de_tolerancias_con_el_codigo_y_con_el_manual_del_banco_pagina_por_pagina", { model: "claude-haiku-5-5", startedAt: now - 9 * MIN, lastAt: now - 6 * MIN, now: { tool: "bash", args: { command: "rg --hidden canonical /" }, running: true, at: now - 6 * MIN } }),
      bgItem("cmd1", "Servidor de desarrollo", { kind: "command", type: "Comando en segundo plano", model: null, startedAt: now - 2 * H, lastAt: now - H, now: null, tail: "VITE v8.0.16  ready in 412 ms\n  ➜  Local:   http://localhost:5173/\n  ➜  Network: http://192.168.100.23:5173/" }),
    ],
    r3: Array.from({ length: 12 }, (_, i) => bgItem(`g${i}`, `Escribir el ejemplo del bloque ${i + 1}`, { status: i < 10 ? "running" : "queued", startedAt: now - 2 * MIN + i * 1000, lastAt: i < 10 ? now : null, now: null })),
  };
  function setItems(runId, items) {
    BACKGROUND[runId] = items;
    emit({ kind: "backgroundChanged", runId, items });
  }
  window.__setItems = setItems;
  window.__items = (id) => BACKGROUND[id];

  const R = {
    app_info: () => ({ test: false }),
    app_subscribe: (a) => {
      window.__channel = a?.onEvent?.id ?? a?.onEvent;
      return null;
    },
    projects_list: () => PROJECTS,
    project_get: (a) => PROJECTS.find((p) => p.id === a.id) ?? null,
    runs_open: () => openRuns(),
    background_list: () => {
      emit({ kind: "poolChanged", active: 2, queued: 1, live: 4, maxActive: 4, turns: [] });
      return BACKGROUND;
    },
    // «trabado» no contesta; los demás se detienen al momento.
    background_stop: (a) => {
      const it = (BACKGROUND[a.runId] ?? []).find((x) => x.id === a.id);
      if (it?.id === "trabado") return new Promise((f) => setTimeout(() => f(false), 400));
      setItems(a.runId, (BACKGROUND[a.runId] ?? []).filter((x) => x.id !== a.id));
      return true;
    },
    run_force: (a) => {
      setItems(a.runId, []);
      const e = openRuns().find((x) => x.run.id === a.runId);
      return { ...e.run, state: "stopped", activity: null };
    },
    inbox_list: () => INBOX,
    retro_jobs: () => [],
    tasks_list: (a) => {
      const f = a?.filter ?? {};
      let xs = TASKS.filter((t) => (!f.projectId || t.projectId === f.projectId) && (!f.statuses || f.statuses.includes(t.status)) && (f.includeArchived || t.status !== "archived"));
      if (f.today) xs = xs.filter((t) => t.today || (t.dueDate && t.dueDate <= f.today));
      if (f.query) xs = xs.filter((t) => t.title.toLowerCase().includes(String(f.query).toLowerCase()));
      if (f.inMilestones) xs = xs.filter((t) => t.milestoneId);
      if (f.recent) xs = [...xs].sort((a2, b) => b.updatedAt - a2.updatedAt);
      return f.limit ? xs.slice(0, f.limit) : xs;
    },
    task_get: (a) => taskById(a.id),
    runs_list: (a) => RUNS[a.taskId] ?? [],
    // Empezar una conversación nueva: tarea y ejecución en un paso.
    task_quick_start: ({ input }) => {
      const id = `nueva${TASKS.length}`;
      const task = mkTask(id, input.projectId ?? "general", input.message, 1, { status: "doing", dueDate: null, notes: "", createdAt: Date.now(), updatedAt: Date.now(), source: "quick" });
      const run = mkRun(`r-${id}`, id, 1, "working", { model: input.model ?? "anthropic/claude-opus-5-5", activity: "leyendo la carpeta", planJson: null, createdAt: Date.now(), startedAt: Date.now() });
      TASKS.push(task);
      RUNS[id] = [run];
      return { run, task };
    },
    run_get: (a) => Object.values(RUNS).flat().find((r) => r.id === a.runId) ?? null,
    session_read: (a) => {
      if (a.path === SESSION.path) {
        // «Corriendo ahora»: un comando y un subagente abiertos llegan como eventos en vivo.
        setTimeout(live, 400);
        return SESSION;
      }
      const r = Object.values(RUNS).flat().find((x) => x.sessionFile === a.path);
      return r ? SHORT_SESSION(r) : { path: a.path, id: null, cwd: CWD, name: null, parentSession: null, model: null, messages: [] };
    },
    run_changes: () => CHANGES,
    project_artifacts: (a) =>
      a.projectId !== "cobranza"
        ? []
        : [
            ["docs/reportes/2026-11/informe-conciliacion-noviembre-2026.html", "page", 3],
            ["prototipos/tablero-cobranza.html", "page", 1],
            ["docs/reportes/2026-11/grafica-cartera-vencida-por-aseguradora.svg", "image", 2],
            ...Array.from({ length: 15 }, (_, i) => [i % 3 ? `docs/plan-de-migracion-${i}.md` : "NOTAS.md".replace("NOTAS", `NOTAS-${i}`), "doc", 1 + (i % 4)]),
          ].map(([rel, kind, versions], i) => ({ runId: i % 2 ? "r2" : RUN_ID, taskId: i % 2 ? "t2" : "t1", title: TASKS.find((t) => t.id === (i % 2 ? "t2" : "t1")).title, rel, kind, versions, at: now - i * 7 * H })),
    // Git: avanza con lo que se hace (commit → subir → PR con su CI). `OPT.git`: empieza en otro punto.
    git_state: () => {
      const g = (window.__git ??= { branch: "develop", ahead: 0, up: true, mine: 3, total: 7, commits: [], pr: null, checks: [], ...(OPT.git ?? {}) });
      const dirty = Array.from({ length: g.total }, (_, i) => ({ path: i < g.mine ? CHANGES[i].path.replace(`${CWD}/`, "") : `docs/otra-tarea-${i}.md`, kind: i % 3 ? "changed" : "new", mine: i < g.mine }));
      return [{ root: CWD, name: "plataforma-cobranza-conciliacion-bancaria-monorepo", branch: g.branch, head: `h${g.commits.length}`, main: "main", bases: ["main", "develop"], upstream: g.up ? `origin/${g.branch}` : null, ahead: g.ahead, behind: 0, remote: "origin", github: true, dirty, dirtyTotal: g.total, mine: g.mine, commits: g.commits }];
    },
    git_github: () => ({ pr: window.__git.pr, checks: window.__git.checks }),
    git_commit: (a) => {
      const g = window.__git;
      if (/falla/.test(a.message)) throw "husky - pre-commit\n✖ 2 problems (2 errors, 0 warnings)\npackages/conciliacion/src/lotes/conciliar-lote.ts:11:9 'tolerancia' is assigned a value but never used";
      if (a.branch) Object.assign(g, { branch: a.branch, up: false });
      Object.assign(g, { total: a.all ? 0 : g.total - g.mine, mine: 0, ahead: g.ahead + 1, commits: [a.message, ...g.commits] });
      return null;
    },
    git_push: () => (Object.assign(window.__git, { up: true, ahead: 0 }), null),
    git_pr_create: (a) => {
      window.__git.pr = { number: 482, title: a.title, url: "https://github.com/x/y/pull/482", state: "OPEN", draft: a.draft, base: a.base };
      window.__git.checks = OPT.ci ?? [{ name: "build", state: "ok", url: "https://x/1" }, { name: "e2e", state: "run", url: "https://x/2" }];
      return window.__git.pr.url;
    },
    // Conectores: uno listo, uno que pide sesión y uno que no arranca (`OPT.sinConectores`: ninguno).
    connectors: async (a) => {
      const i = a.input;
      const c = (window.__con ??= OPT.sinConectores ? [] : [["linear", "web", "https://mcp.linear.app/mcp", "ok"], ["figma", "web", "https://mcp.figma.com/mcp", "auth"], ["base_de_datos_de_cobranza", "local", "npx -y @modelcontextprotocol/server-postgres postgresql://usuario@base-de-cobranza-produccion.aseguradora-del-norte.example.com:5432/cobranza", "error"]].map(([name, kind, where, st]) => ({ name, kind, where, st, enabled: true, secrets: [], projects: { figma: ["cobranza"], base_de_datos_de_cobranza: ["general", "infra"] }[name] })));
      const tools = [["list_issues", "Listar pendientes", "Los pendientes del equipo, con filtros por estado, persona y proyecto.", true], ["create_issue", "Crear pendiente", "Crea un pendiente nuevo en el equipo que elijas.", false], ["get_document", "Ver documento", "", true]].map(([name, title, about, readOnly]) => ({ name, title, about, readOnly }));
      const at = c.find((x) => x.name === i.name);
      if (i.op === "list") return { servers: c, errors: [] };
      if (i.op === "found") return { found: [{ from: "Claude Code", name: "pencil", where: "/Applications/Pencil.app/Contents/Resources/app.asar.unpacked/out/mcp-server-darwin-arm64 --app desktop" }, { from: "Claude Code", project: "voz", folder: `${HOME}/Dev/voz`, name: "produccion_solo_lectura", where: "bash /Users/usuario/.claude/tools/mcp-prod-db.sh" }, { from: "Claude Code", project: "tienda-en-linea", folder: `${HOME}/Dev/tienda-en-linea`, name: "linear_tienda", where: "https://mcp.linear.app/mcp" }, { from: "Cursor", name: "viejo", where: "", why: "usa SSE, una forma vieja de conectarse: busca su dirección nueva (suele terminar en /mcp)" }].filter((f) => !c.some((x) => x.name === f.name)) };
      if (i.op === "check") return await new Promise((ok) => setTimeout(ok, 300)), { checks: c.filter((x) => !i.name || x.name === i.name).map((x) => ({ name: x.name, state: x.enabled ? x.st : "off", signedIn: x.kind === "web", tools: x.st === "ok" ? tools : [], error: x.st === "error" ? "Connection closed\nError: connect ECONNREFUSED 10.20.0.14:5432\n    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1611:16)" : undefined })) };
      if (i.op === "add") {
        if (i.name === "mal") throw "la dirección tiene que empezar con https://";
        c.push({ name: i.name.toLowerCase(), kind: i.url ? "web" : "local", where: i.url ?? i.command, st: "ok", enabled: true, secrets: [], projects: i.projects });
        return { name: i.name.toLowerCase() };
      }
      if (i.op === "bring") return i.names.forEach((name) => c.push({ name, kind: "local", where: name, st: "ok", enabled: true, secrets: [], projects: i.projects?.[name] })), { brought: i.names };
      if (i.op === "enable") at.enabled = i.on;
      if (i.op === "scope") at.projects = i.projects;
      if (i.op === "remove") c.splice(c.indexOf(at), 1);
      return { ok: true };
    },
    connector_login: (a) => new Promise((ok) => setTimeout(() => ((window.__con.find((x) => x.name === a.name).st = "ok"), ok({ tools: 3 })), 900)),
    project_files: () => [...CHANGES.map((c) => c.path.replace(`${CWD}/`, "")), "README.md", "package.json", "docs/decisiones/2026-11-tolerancia-de-redondeo-por-banco.md", "docs/notas de la junta con Bancos.md", "infra/jobs/conciliacion.yaml", "packages/conciliacion/src/index.ts"],
    run_file_review: (a) => ({ path: CHANGES[0].path, key: a.key, created: false, segments: [{ edits: 2, at: now - H, between: [], missing: false, hunks: [{ oldStart: 10, oldLines: 3, newStart: 10, newLines: 4, lines: [{ t: " ", s: "export async function conciliarLote(loteId: string) {" }, { t: "-", s: "  const tolerancia = 0.01;" }, { t: "+", s: `  const tolerancia = opciones.tolerancia ?? 0.005; // ver ${CWD}/docs/decisiones/2026-11-tolerancia-de-redondeo-por-banco.md` }, { t: " ", s: "}" }] }] }], text: null, omitted: 0, state: "applied", why: null }),
    permissions_global: () => "seguro",
    settings_get: (a) => (a.key === "routines.paused" ? "0" : null),
    platform_info: () => ({ name: "macOS", arch: "aarch64" }),
    claude_status: () => ({ installed: true, path: `${HOME}/.local/bin/claude`, version: "2.1.319", loggedIn: true, method: "claude.ai", account: "usuario.cuentas.compartidas.aseguradora@empresa-promotoria.example.com", plan: "max", error: null }),
    codex_status: () => ({ installed: true, path: "/opt/homebrew/bin/codex", version: "0.98.0", loggedIn: true, login: "chatgpt", error: null }),
    claude_update_check: () => ({ installed: true, version: "2.1.319", latest: "2.1.320", available: true, claudeNames: { opus: "Opus 5.5", sonnet: "Sonnet 5" } }),
    run_accept: (a) => closeRun(a, "closed", "done"),
    run_reopen: (a) => closeRun(a, "review", "review"),
    run_fork: (a) => {
      const old = Object.values(RUNS).flat().find((r) => r.id === a.runId);
      return { run: { ...old, id: `${old.id}b`, attempt: old.attempt + 1, state: "working", error: null }, task: taskById(old.taskId) };
    },
    models_list: () => (OPT.welcome ? { models: [], defaultModel: null, enabledPatterns: [] } : { models: MODELS, defaultModel: "anthropic/claude-opus-5-5", enabledPatterns: MODELS.map((m) => `${m.provider}/${m.id}`), payPerUse: ["openrouter", "zai"], claudeNames: { opus: "Opus 5.5" } }),
    models_usage: () => MODELS.map((m, i) => ({ model: `${m.provider}/${m.id}`, tasks: 1234 - i * 100, last: now - i * H })),
    providers_with_key: () => ["zai", "openrouter"],
    providers_signed_in: () => [{ provider: "anthropic", account: "usuario.cuentas.compartidas.aseguradora@empresa-promotoria.example.com" }],
    agents_list: () => AGENTS,
    agent_tests: () => [],
    agent_test_active: () => null,
    system_settings: () => ({ autostart: true, devBuild: true, shortcut: "Ctrl+Alt+Space", shortcutDefault: "Ctrl+Alt+Space", shortcutError: "Otra app ya usa ese atajo (probablemente Raycast o Alfred): elige otro." }),
    desktop_permissions: () => ({ applies: true, accessibility: false, screen: true, automation: null }),
    pi_status: () => ({ bundled: "0.74.2", current: "0.74.2", previous: "0.73.0", installed: [{ version: "0.74.2", test: { ok: true, version: "0.74.2", model: "anthropic/claude-opus-5-5", at: "2026-12-14T10:00:00Z", checks: [{ key: "a", name: "Arranca", ok: true, detail: "" }], prompt: { before: 12345, after: 12001 } } }], latest: { latest: "0.75.0", date: "2026-12-14", notes: [{ version: "0.75.0", date: "2026-12-14", text: "Cambios: https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/CHANGELOG.md#0750---2026-12-14 y muchas cosas más" }] }, checkedAt: now - H, busy: null, progress: [] }),
    costs_by_project: () => PROJECTS.map((p, i) => ({ projectId: p.id, name: p.name, total: 123456.78 / (i + 1), since: 9876.54 / (i + 1), runs: 9876 - i })),
    away_summary: () => ({ done: 12, failed: 3, waiting: 2, routines: 4, cost: 4321.12, tasks: TASKS.slice(0, 6).map((t, i) => ({ taskId: t.id, title: t.title, failed: i === 1 })) }),
    milestones_list: () => [
      { id: "m1", projectId: "cobranza", title: "Conciliación nocturna automática en producción con alertas y reintentos", horizon: "now", confidence: "media", targetDate: "2026-12-31", notes: "", position: 0, createdAt: now, updatedAt: now, doneAt: null, total: 14, done: 9 },
      { id: "m2", projectId: "cobranza", title: "Reportes_por_aseguradora_y_agente_sin_hojas_de_calculo", horizon: "next", confidence: "baja", targetDate: null, notes: "", position: 1, createdAt: now, updatedAt: now, doneAt: null, total: 12, done: 1 },
      { id: "m3", projectId: "cobranza", title: "Portal para agentes", horizon: "later", confidence: null, targetDate: null, notes: "", position: 2, createdAt: now, updatedAt: now, doneAt: null, total: 0, done: 0 },
    ],
    proposals_list: () => [],
    project_history: () => ({ memoryError: null, entries: Array.from({ length: 10 }, (_, i) => ({ noteId: `h${i}`, text: i === 0 ? `Concilió noviembre; los archivos quedaron en ${CWD}/docs/reportes/2026-11/ y el tablero en https://lookerstudio.google.com/reporting/9f8e7d6c-5b4a-3210-fedc-ba9876543210/page/p_conciliacion` : "Se migró el cron a Cloud Run Jobs con reintentos.", at: now - i * DAY, sessionFile: "x", taskId: TASKS[i].id, taskTitle: TASKS[i].title, retro: null })) }),
    skills: ({ op, args }) =>
      op === "overview" ? SKILLS
      : op === "export" ? { path: args.dry ? "" : `${HOME}/Downloads/skills-cobranza-y-conciliacion-de-polizas-de-gastos-medicos-2026-12-23.json`, filename: args.dry ? "" : "skills-cobranza-y-conciliacion-de-polizas-de-gastos-medicos-2026-12-23.json", names: ["a", "b", "c"], skipped: [{ name: "conciliacion-bancaria-layouts-h2h-bbva-banorte-santander-2026", why: "parece tener una llave de Google" }], review: [{ name: "procedimiento-2", has: ["la dirección de un servidor", "dónde está una llave", "un correo"] }] }
      : op === "file" ? { text: args.path.startsWith("scripts/") ? `#!/bin/sh\ncd ${LONG_PATH}\ncurl -F archivo=@reporte.csv https://aseguradora.example.com/v2/cargas/reportes-mensuales?oficina=monterrey\n` : null }
      : {},
    skills_review_count: () => SKILLS.drafts.length,
    skills_care_now: () => ({ at: now, ideas: 0, proposed: 0, dropped: 0, failed: 0, left: 0, calls: 0 }),
    retro_of_run: () => null,
    // La Ficha con el proceso cerrado: las notas que entraron en el último turno.
    memory_stamp: () => "1",
    memory_review_count: () => 1,
    memory: (a) =>
      ({
        overview: MEMORIA,
        note: { events: [] },
        search: { hits: [] },
        probe: { ok: true, mode: "cpu" },
        graph: { topics: [{ id: 0, label: "conciliación", words: [], size: 70 }, { id: 1, label: "reportes", words: [], size: 70 }], assign: Object.fromEntries(NOTES.map((n, i) => [n.id, i % 2])), similar: [], merged: [], noVector: [], threshold: 0.6 },
        claude: CLAUDE,
        "claude-note": { note: { id: `cc:${a.args?.path}`, body: `## Qué pasa\n\nTardan más los lunes porque se juntan con el cierre.\n\n- El reporte vive en \`${LONG_PATH}\`\n- Correrlas por partes\n\n${EPISODE}\n\n${EPISODE}` } },
        "claude-search": { hits: CC[1].notes.slice(0, 3).map((n) => n.id) },
        used: {
          notes: [
            { id: "k3v9qz", kind: "lesson", scope: "project", text: "Las conciliaciones se corren con `npm run conciliar -- --mes=2026-11`; sin el mes toma el actual y reescribe el reporte." },
            { id: "p7x2ma", kind: "fact", scope: "project", text: "El banco manda los archivos con el corte de las 18:00 hora de Ciudad de México." },
            { id: CC[0].notes[1].id, kind: "claude", scope: "project", text: "Las pruebas de extremo a extremo tardan más los lunes; conviene correrlas por partes.", from: "plataforma-cobranza-conciliacion-bancaria-monorepo", path: CC[0].notes[1].path, at: Date.UTC(2026, 11, 8, 18) },
          ],
        },
      })[a.op] ?? null,
    routines_list: () => ({ routines: ROUTINES, paused: false }),
    routine_get: (a) => ROUTINES.find((r) => r.id === a.id) ?? ROUTINES[0],
    routine_runs: (a) => Array.from({ length: 8 }, (_, i) => mkRun(`rx${i}`, `t${i + 6}`, 1, i === 2 ? "failed" : "closed", { routineId: a.id, origin: "routine", unattended: true, startedAt: now - i * DAY, endedAt: now - i * DAY + 5 * MIN })),
    // Lo mínimo de schedule.rs para lo que se dibuja: días, horas y cada cuánto.
    routine_preview: (a) => {
      const s = String(a.when ?? a.text ?? a.input ?? "").toLowerCase();
      const D = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
      const range = /de (\S+) a (domingo|lunes|martes|miércoles|jueves|viernes|sábado)/.exec(s);
      let days = range ? D.map((_, i) => i).filter((i) => i >= D.indexOf(range[1]) && i <= D.indexOf(range[2])) : D.map((d, i) => (s.includes(d) ? i : -1)).filter((i) => i >= 0);
      const times = [...s.replace(/de \d+:00 a \d+:00/, "").matchAll(/(\d{1,2}):(\d{2})/g)].map((x) => Number(x[1]) * 60 + Number(x[2]));
      const dom = /últimos? día/.test(s) ? "L" : /días? ([\d, y]+) de cada mes/.exec(s)?.[1].match(/\d+/g).join(",");
      const every = /cada (\d+)? ?(hora|minuto)s?/.exec(s);
      const win = /de (\d+):00 a (\d+):00/.exec(s);
      if (!times.length && !every && !days.length) return { cron: null, text: null, hint: null, error: "No entendí el horario. Prueba: «cada lunes a las 9», «cada 2 horas», «el día 1 de cada mes».", next: [] };
      const dow = !days.length || days.length === 7 ? "*" : days.join(",");
      const t = times.length ? times : [540];
      const h = win ? `${win[1]}-${win[2]}` : "*";
      const n = Number(every?.[1] ?? 1);
      const cron = every ? (every[2] === "minuto" ? `*/${n} ${h} * * ${dow}` : `0 ${h}${n > 1 ? `/${n}` : ""} * * ${dow}`) : `${t[0] % 60} ${t.map((x) => Math.floor(x / 60)).join(",")} ${dom ?? "*"} * ${dom ? "*" : dow}`;
      const next = [];
      for (let d = 0; next.length < 3 && d < 70; d++) {
        const day = new Date(now + d * DAY);
        const last = new Date(day.getFullYear(), day.getMonth() + 1, 0).getDate();
        if (dom ? !(dom === "L" ? day.getDate() === last : dom.split(",").includes(String(day.getDate()))) : dow !== "*" && !days.includes(day.getDay())) continue;
        for (const x of every ? [540, 660] : t) { const at = new Date(day).setHours(Math.floor(x / 60), x % 60, 0, 0); if (at > now && next.length < 3) next.push(at); }
      }
      return { cron, text: s, hint: null, error: null, next };
    },
    review_get: () => ({ routine: null, dismissed: false }),
    local_models: () => window.__LOCAL ?? ({ overview: { engine: "llama.cpp b7012", engineUrl: "https://github.com/ggml-org/llama.cpp/releases/download/b7012/llama-b7012-bin-macos-arm64.zip", engineSha256: "a".repeat(64), status: { estado: "listo", exe: `${HOME}/.pilas/local/llama.cpp/b7012/llama-server` }, models: ["qwen"], skipped: [["modelo-roto", "Falta el archivo /Users/usuario/.lmstudio/models/lmstudio-community/Qwen3-Coder-480B-A35B-Instruct-GGUF/Qwen3-Coder-480B-A35B-Instruct-Q4_K_M-00001-of-00006.gguf"]], port: 8089, running: true },
      models: [{ id: "qwen", nombre: "Qwen3.6-35B-A3B-Instruct-Q4_K_M-imatrix-unsloth-dynamic-2.0", problema: null, archivos: [{ rol: "modelo", ruta: `${HOME}/.lmstudio/models/unsloth/Qwen3.6-35B-A3B-Instruct-GGUF/Qwen3.6-35B-A3B-Instruct-Q4_K_M.gguf`, bytes: 21_474_836_480, publicador: "unsloth", repo: "unsloth/Qwen3.6-35B-A3B-Instruct-GGUF" }], publicador: "unsloth", repo: "unsloth/Qwen3.6-35B-A3B-Instruct-GGUF", cuantizacion: "Q4_K_M", bytes: 21_474_836_480, contexto: 131072, imagenes: false, aceleracion: "mtp", adaptador: false, razona: true, muestreo: [["temperature", "0.7"]], medido: "2026-12-01", medicion: null, memoriaMb: 24576, alta: "2026-11-30", editor: { contextoMax: 262144, contextos: [{ tokens: 131072, memoriaMb: 24576, estado: "medido" }], aceleraciones: [], aceleracion: "", muestreo: [], pensamiento: "", plantilla: "", otros: "", medidoCon: null, ajustado: null } }],
      lmstudioDuplicates: [], publishers: { unsloth: { tipo: "organizacion", modelos: 1234, desde: "2023" } } }),
    local_live: () => ({ running: true, models: [{ id: "qwen", status: "loaded", failed: false }], usedMb: 24576, totalMb: 65536, users: [], agentTest: false, measuring: null }),
    local_found: () => ({ folders: [{ ruta: `${HOME}/.lmstudio/models`, existe: true }], models: [], publishers: {} }),
    local_engine_status: () => null,
    local_recommended: () => window.__REC ?? [{ nombre: "Qwen4 35B-A3B", publicador: "unsloth", cuantizacion: "UD-IQ4_XS", bytes: 32_935_823_904, hecho: 12_419_541_440, memoriaGb: 24, paraQue: "De los que hemos probado, el que mejor trabaja con la memoria de este equipo", ruta: `${HOME}/.pilas/modelos/unsloth/Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf`, descargado: false, descarga: { estado: "bajando", detalle: "Se cortó la conexión: reintentando…", porSegundo: 26_400_000 } }],
    local_enroll_status: () => null,
    dictado_estado: () => ({ disponible: true, listo: true, motorListo: true, modeloListo: true, faltaMb: 0, motor: "whisper.cpp", modelo: "large-v3-turbo-q5_0", descarga: null }),
    folders_suggested: () => [
      { path: `${HOME}/Dev`, name: "Dev", git: false, project: null, hint: "dev", drive: false },
      { path: LONG_DIR, name: "plataforma-cobranza-conciliacion-bancaria-monorepo", git: true, project: { id: "cobranza", name: PROJECTS[1].name, archived: false }, hint: "aseguradora-del-norte", drive: false },
      { path: `${HOME}/Documents`, name: "Documentos", git: false, project: null, hint: null, drive: false },
    ],
    folders_list: (a) => ({ path: a.path ?? null, crumbs: [{ name: "Este equipo", path: "" }, { name: "usuario", path: HOME }, { name: "Dev", path: `${HOME}/Dev` }, { name: "clientes", path: `${HOME}/Dev/clientes` }, { name: "aseguradora-del-norte", path: `${HOME}/Dev/clientes/aseguradora-del-norte` }], more: 12,
      folders: Array.from({ length: 20 }, (_, i) => ({ path: `${HOME}/Dev/carpeta-${i}`, name: i === 0 ? "plataforma-cobranza-conciliacion-bancaria-monorepo-con-nombre-larguisimo" : `carpeta-${i}`, git: i % 2 === 0, project: null, hint: null, drive: false })) }),
    folder_info: (a) => ({ path: a.path, name: a.path.split("/").pop(), git: true, project: null, hint: null, drive: false, repo: true, branch: "feature/conciliacion-nocturna-cloud-run-jobs-con-reintentos", made: false }),
    project_folder_for: (a) => ({ parent: `${HOME}/Pilas`, path: a.name ? `${HOME}/Pilas/${a.name}` : null, taken: null }),
    conversations_search: () => [],
    visor_file: (a) => {
      const p = String(a.mention);
      const kind = visorKind(p);
      if (!kind) throw new Error("No es un archivo que se pueda ver");
      const name = p.split("/").pop();
      const inside = p.startsWith(CWD + "/") || !p.startsWith("/");
      const rel = inside ? (p.startsWith(CWD + "/") ? p.slice(CWD.length + 1) : p) : `__ver/v1/${name}`;
      return { rel, path: p, name, kind, bytes: 123456, inside };
    },
    preview_stat: () => ({ at: now - 60_000, size: 4096 }),
    preview_versions: (a) => (/\.html$/.test(a.rel) ? [1, 2, 3].map((n) => ({ hash: `v${n}`, at: now - (4 - n) * 20 * 60_000, title: "Conciliar los pagos", runId: RUN_ID, current: n === 3, outside: false })) : []),
    preview_office: () => ({ pages: ["__ver/office/pagina-1.png", "__ver/office/pagina-2.png"], html: null, note: null }),
    attachment_preview: () => `data:image/png;base64,${PNG}`,
  };
  const LISTS = /_list$|^runs_open$|^retro_jobs$/;

  // Eventos en vivo de r1: un comando largo y un subagente trabajando ahora.
  function emit(message) {
    const id = window.__channel;
    const f = id != null && window[`_${id}`];
    if (!f) return;
    window.__emitIndex = (window.__emitIndex ?? -1) + 1;
    f({ index: window.__emitIndex, message });
  }
  let liveSent = false;
  function live() {
    if (liveSent) return;
    liveSent = true;
    const ev = (data) => emit({ kind: "runEvent", runId: RUN_ID, data });
    ev({ type: "agent_start" });
    ev({ type: "tool_execution_start", toolCallId: "live1", toolName: "bash", args: { command: `cd ${CWD} && npm run test:integracion -- --runInBand --testPathPattern=conciliacion/lotes --coverage --coverageReporters=text-summary` } });
    ev({ type: "tool_execution_start", toolCallId: "live2", toolName: "Agent", args: { description: "Comparar los montos de Banorte contra el estado de cuenta PDF página por página", subagent_type: "general-purpose", prompt: "…" } });
    ev({ type: "tool_execution_start", toolCallId: "live3", toolName: "Bash", args: { command: "npm run dev -- --port 5173 --host 0.0.0.0", run_in_background: true } });
    emit({ kind: "poolChanged", active: 2, queued: 1, live: 4, maxActive: 4, turns: [{ resource: "anthropic/*", label: "claude-opus-5-5", inUse: 3, cap: 5, waiting: 2 }, { resource: "desktop", label: "el escritorio", inUse: 1, cap: 1, waiting: 0 }] });
  }
  window.__emit = emit;

  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    transformCallback: (f) => {
      const id = cb++;
      window[`_${id}`] = f;
      return id;
    },
    unregisterCallback: () => {},
    convertFileSrc: (p) => p,
    invoke: async (cmd, args) => {
      calls.push(cmd);
      (window.__args ??= []).push([cmd, args]);
      if (R[cmd]) return R[cmd](args ?? {});
      if (LISTS.test(cmd)) return [];
      if (cmd.startsWith("plugin:event")) return 1;
      return null;
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  window.__errs = [];
  addEventListener("error", (e) => window.__errs.push(String(e.message)));
  addEventListener("unhandledrejection", (e) => window.__errs.push(String(e.reason?.message ?? e.reason)));
})();
