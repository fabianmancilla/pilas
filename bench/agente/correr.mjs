// Banco del agente: corre las tareas con Pi (extensiones de Pilas) contra un llama-server local por
// configuración y mide si las resuelve (tests ocultos), llamadas a herramientas, errores, tokens y tiempo.
//
//   node bench/agente/correr.mjs --verificar                 -> comprueba tareas + soluciones de referencia (sin modelo)
//   node bench/agente/correr.mjs <configs.json> [--nivel facil|dificil|experto] [--tareas a,b] [--semillas 2] [--configs x,y]
//   (sin --nivel corre todas; tareas.mjs, tareas-dificiles.mjs, tareas-expertas.mjs)
//
// configs.json: [{ "nombre", "exe", "args": [...llama-server], "thinking": "off"|"high", "thinkingFormat": "qwen-chat-template" }]
// o «registro»: los modelos locales de Pilas tal como corren (pi.mjs › delRegistro), p. ej.
//   node bench/agente/correr.mjs registro --configs qwen4-35b-a3b,glm-4.7-flash --nivel dificil
// o «remoto:» con un nivel de razonamiento por modelo (sin servidor; cuentas de ~/.pilas/agent), p. ej.
//   node bench/agente/correr.mjs remoto:zai/glm-5.4@low,zai/glm-5.4@max --nivel experto
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync, appendFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { TAREAS as FACILES } from "./tareas.mjs";
import { SOLUCIONES as SOL_FACILES } from "./soluciones.mjs";
import { TAREAS_DIFICILES, SOLUCIONES_DIFICILES } from "./tareas-dificiles.mjs";
import { TAREAS_EXPERTAS, SOLUCIONES_EXPERTAS } from "./tareas-expertas.mjs";
import { AQUI, SCRATCH, arg, agentDir, servidor, apagar, correrPi, leerConfigs } from "./pi.mjs";

// git desde spawnSync a veces falla con EPERM según el PATH: ruta fija si existe.
const GIT = process.env.GIT || (existsSync("C:/Program Files/Git/cmd/git.exe") ? "C:/Program Files/Git/cmd/git.exe" : "git");
const TAREAS = [
  ...FACILES.map((t) => ({ ...t, nivel: "facil" })),
  ...TAREAS_DIFICILES.map((t) => ({ ...t, nivel: "dificil" })),
  ...TAREAS_EXPERTAS.map((t) => ({ ...t, nivel: "experto" })),
].filter((t) => !arg("--nivel") || t.nivel === arg("--nivel"));
const SOLUCIONES = { ...SOL_FACILES, ...SOLUCIONES_DIFICILES, ...SOLUCIONES_EXPERTAS };

function materializar(dir, archivos) {
  for (const [p, c] of Object.entries(archivos)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), c); }
}
function git(dir, ...a) { const r = spawnSync(GIT, a, { cwd: dir, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a[0]}: ${r.error ?? r.stderr}`); return r.stdout ?? ""; }
function prepararRepo(dir, tarea) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  materializar(dir, tarea.archivos);
  git(dir, "init", "-q"); git(dir, "add", "-A");
  git(dir, "-c", "user.name=banco", "-c", "user.email=banco@local", "commit", "-qm", "inicio");
}
/** Los archivos de prueba, uno por uno: `node --test carpeta/` depende de la versión de Node. */
const pruebas = (dir, sub) => readdirSync(join(dir, sub)).filter((f) => /\.test\.m?js$/.test(f)).map((f) => `${sub}/${f}`);
function correrTests(dir, ocultos) {
  const d = join(dir, "test-oculto");
  rmSync(d, { recursive: true, force: true });
  materializar(d, ocultos);
  // --test-timeout: una solución que deja promesas colgadas falla en segundos, no a los 90.
  const r = spawnSync(process.execPath, ["--test", "--test-timeout=10000", "--test-reporter=tap", ...pruebas(dir, "test-oculto")], { cwd: dir, encoding: "utf8", timeout: 90000 });
  const out = (r.stdout ?? "") + (r.stderr ?? "");
  const n = (k) => Number(out.match(new RegExp(`^# ${k} (\\d+)`, "m"))?.[1] ?? 0);
  return { ok: r.status === 0, pass: n("pass"), fail: n("fail"), salida: r.status === 0 ? "" : out.slice(-1500) };
}

if (process.argv.includes("--verificar")) {
  // Cada tarea: el repo inicial debe FALLAR los ocultos y la solución de referencia debe pasarlos (y los visibles).
  let mal = 0;
  for (const t of TAREAS) {
    const dir = join(SCRATCH, "verificar", t.id);
    prepararRepo(dir, t);
    const antes = correrTests(dir, t.ocultos);
    materializar(dir, SOLUCIONES[t.id] ?? {});
    const despues = correrTests(dir, t.ocultos);
    const vis = existsSync(join(dir, "test")) ? spawnSync(process.execPath, ["--test", ...pruebas(dir, "test")], { cwd: dir, encoding: "utf8" }).status === 0 : true;
    const bien = !antes.ok && despues.ok && vis;
    if (!bien) mal++;
    console.log(`${bien ? "ok " : "MAL"} ${t.id}: inicial ${antes.pass}/${antes.pass + antes.fail} · referencia ${despues.pass}/${despues.pass + despues.fail} · visibles ${vis ? "ok" : "fallan"}${despues.ok ? "" : "\n" + despues.salida}`);
  }
  process.exit(mal ? 1 : 0);
}

const configs = leerConfigs(process.argv[2]);
const semillas = Number(arg("--semillas") ?? 1);
const OUT = arg("--salida") ?? join(AQUI, "resultados.jsonl");
const LIMITE = Number(process.env.BANCO_LIMITE_MIN ?? 15) * 60000;
const tareas = TAREAS.filter((t) => !arg("--tareas") || arg("--tareas").split(",").includes(t.id));

mkdirSync(SCRATCH, { recursive: true });
for (const c of configs) {
  const agent = agentDir(c);
  console.log(`\n== ${c.nombre}: arrancando llama-server`);
  const { srv, st, arranque } = await servidor(c);
  console.log(`listo en ${arranque.toFixed(0)} s`);
  try {
    for (let s = 1; s <= semillas; s++) for (const t of tareas) {
      const dir = join(SCRATCH, "trabajo", c.nombre, `${t.id}-s${s}`);
      prepararRepo(dir, t);
      let r;
      try { r = await correrPi(c, agent, t.prompt, dir, st, { limiteMs: LIMITE }); } catch (e) { r = { error: String(e).slice(0, 400) }; }
      delete r.respuestas;
      const tests = correrTests(dir, t.ocultos);
      const diff = (() => { try { return git(dir, "diff", "--stat", "HEAD").trim().split("\n").pop() ?? ""; } catch (e) { return String(e).slice(0, 120); } })();
      const fila = { cuando: new Date().toISOString(), config: c.nombre, tarea: t.id, nivel: t.nivel, semilla: s, resuelta: tests.ok, pass: tests.pass, fail: tests.fail, ...r, diff };
      appendFileSync(OUT, JSON.stringify(fila) + "\n");
      const herr = Object.values(r.herramientas ?? {}).reduce((a, b) => a + b, 0), err = Object.values(r.errores ?? {}).reduce((a, b) => a + b, 0);
      console.log(`${tests.ok ? "✓" : "✗"} ${t.id} s${s}: ${r.segundos ?? "-"} s · ${herr} herramientas (${err} con error) · ${r.llamadasModelo ?? "-"} turnos · salida ${r.tokens?.output ?? "-"} tok${r.abortada ? " · ABORTADA" : ""}${r.error ? " · " + r.error : ""}`);
    }
  } finally {
    await apagar(srv);
  }
}
