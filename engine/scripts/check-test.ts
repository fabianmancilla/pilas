// Revisión tras editar (engine/extensions/check.ts) sin modelo ni red.
// Uso: node engine/scripts/check-test.ts
// 1. Lógica pura: qué correr por proyecto (y por sistema), firmas de tsc/cargo/ruff, base, aviso.
// 2. Turno por proyecto: una corrida a la vez, una vuelta más si piden durante, máximo 3.
// 3. Integración con el TypeScript del repo en proyectos temporales: base limpia → error nuevo → se
//    arregla → desaparece; error preexistente que no se avisa; script por npm (npm.cmd en Windows);
//    comando que falla sin errores de tipos; tiempo vencido con el árbol muerto.
// 4. De punta a punta con Pi real y un modelo falso (faux de pi-ai): despertar tras terminar, nota
//    efímera durante la corrida (no queda en la sesión) y nada con errores preexistentes.
import { mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Outcome } from "../lib/check-run.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TMP = join(tmpdir(), `pilas-check-test-${process.pid}`);
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
// Estado aislado: bases y candados en una carpeta temporal; Pi sin tocar ~/.pilas.
process.env.PILAS_HOME = join(TMP, "pilas-home");
process.env.PI_CODING_AGENT_DIR = join(TMP, "agent");
process.env.PILAS_CHECK_DEBOUNCE_MS = "100";
delete process.env.PILAS_CHECK;
delete process.env.PILAS_UNATTENDED;
delete process.env.PILAS_CHECK_CARGO;

const core = await import("../lib/check-core.ts");
const run = await import("../lib/check-run.ts");

let failed = 0;
const check = (ok: boolean, what: string, extra?: unknown) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}${!ok && extra !== undefined ? `\n      ${JSON.stringify(extra)}` : ""}`);
  if (!ok) failed++;
};
const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 1. lógica pura
{
  const k = core.relevantKinds;
  check(k("/p/src/a.ts").join() === "ts" && k("/p/a.tsx").join() === "ts" && k("/p/tsconfig.app.json").join() === "ts", "relevantKinds: .ts/.tsx/tsconfig → ts");
  check(k("/p/README.md").length === 0 && k("/p/node_modules/x/a.ts").length === 0 && k("C:\\p\\dist\\a.js").length === 0, "relevantKinds: md, node_modules y dist no disparan nada");
  check(k("/p/a.py").join() === "ruff" && k("/p/src/lib.rs").join() === "cargo" && k("C:\\p\\Cargo.toml").join() === "cargo", "relevantKinds: .py → ruff, .rs/Cargo.toml → cargo");

  const jsonc = `{
    // comentario
    "compilerOptions": { "paths": { "@/*": ["./src/*"] }, /* otro */ "strict": true, },
    "include": ["src"],
  }`;
  const parsed = JSON.parse(core.stripJsonComments(jsonc));
  check(parsed.compilerOptions.paths["@/*"][0] === "./src/*" && parsed.include[0] === "src", "stripJsonComments: respeta \"./src/*\" y quita comas finales");

  // tsc: salidas reales (normal, turbo, pretty, Windows, global, ANSI, continuación).
  const msg = "Type 'string' is not assignable to type 'number'.";
  const tsOut = [
    `src/a.ts(3,7): error TS2322: ${msg}`,
    `  The expected type comes from property 'n' which is declared here on type 'X'`,
    `web:typecheck: src/a.ts(3,7): error TS2322: ${msg}`,
    `src/b.ts:10:5 - error TS2304: Cannot find name 'foo'.`,
    `src\\c.ts(1,1): error TS1005: ';' expected.`,
    `error TS5083: Cannot read file '/x/tsconfig.base.json'.`,
    `\u001b[96msrc/d.ts\u001b[0m(2,3): error TS2554: Expected 1 arguments, but got 0.`,
    `Found 5 errors in 4 files.`,
  ].join("\n");
  const ts = core.parseOutput("ts", tsOut, "/p");
  check(ts.length === 6, "tsc: 6 errores (la continuación y el resumen no cuentan)", ts.map((e) => e.sig));
  check(ts[0].sig === `src/a.ts: TS2322: ${msg}` && ts[0].text === `src/a.ts(3,7): error TS2322: ${msg}`, "tsc: firma sin línea/columna, texto con ellas", ts[0]);
  check(ts[1].sig === `web|src/a.ts: TS2322: ${msg}`, "tsc: prefijo de turbo → paquete en la firma (no choca con otro src/a.ts)", ts[1].sig);
  check(ts[2].sig === "src/b.ts: TS2304: Cannot find name 'foo'.", "tsc: formato pretty", ts[2].sig);
  check(ts[3].sig === "src/c.ts: TS1005: ';' expected.", "tsc: ruta de Windows con / en la firma", ts[3].sig);
  check(ts[4].sig === "TS5083: Cannot read file '/x/tsconfig.base.json'." && ts[4].file === "", "tsc: error global (sin archivo)", ts[4]);
  check(ts[5].sig === "src/d.ts: TS2554: Expected 1 arguments, but got 0.", "tsc: sin colores ANSI", ts[5].sig);
  const moved = core.parseOutput("ts", `src/a.ts(40,9): error TS2322: ${msg}`, "/p");
  check(moved[0].sig === ts[0].sig, "tsc: mover el código no cambia la firma");
  const abs = core.parseOutput("ts", `/p/src/a.ts(3,7): error TS2322: ${msg}`, "/p");
  check(abs[0].sig === ts[0].sig, "tsc: ruta absoluta dentro del proyecto → relativa", abs[0].sig);

  // cargo --message-format short
  const cargoOut = [
    "src/main.rs:4:18: error[E0308]: mismatched types",
    "src/main.rs:2:9: warning: unused variable: `x`",
    "src/lib.rs:7:5: error: cannot find macro `foo` in this scope",
    "error: could not compile `demo` (bin \"demo\") due to 2 previous errors",
  ].join("\n");
  const cg = core.parseOutput("cargo", cargoOut, "/p");
  check(cg.length === 2 && cg[0].sig === "src/main.rs: error[E0308]: mismatched types" && cg[1].sig === "src/lib.rs: error: cannot find macro `foo` in this scope", "cargo: errores sí, warnings y resumen no", cg.map((e) => e.sig));

  // ruff --output-format=concise
  const ruffOut = ["app/a.py:1:8: F401 [*] `os` imported but unused", "app/b.py:3:1: SyntaxError: Expected an expression", "Found 2 errors.", "[*] 1 fixable with the `--fix` option."].join("\n");
  const rf = core.parseOutput("ruff", ruffOut, "/p");
  check(rf.length === 2 && rf[0].sig === "app/a.py: F401 `os` imported but unused" && rf[1].sig === "app/b.py: SyntaxError: Expected an expression", "ruff: firma sin [*] ni posición; resúmenes fuera", rf.map((e) => e.sig));

  // base como multiconjunto
  const E = (sig: string) => ({ sig, text: sig, file: "" });
  const first = core.compareWithBase(undefined, [E("A"), E("B")]);
  check(first.created && first.fresh.length === 0 && first.next.A === 1 && first.next.B === 1, "base: la primera corrida es la base y no avisa");
  const second = core.compareWithBase({ A: 1 }, [E("A"), E("A"), E("C")]);
  check(second.fresh.map((e) => e.sig).join() === "A,C" && second.next.A === 1 && !("C" in second.next), "base: un segundo error igual y uno distinto son nuevos; los nuevos no entran a la base", second);
  const shrunk = core.compareWithBase({ A: 1, B: 1 }, [E("A")]);
  check(shrunk.fresh.length === 0 && shrunk.next.A === 1 && !("B" in shrunk.next), "base: al arreglar B, la base se achica");
  const back = core.compareWithBase(shrunk.next, [E("A"), E("B")]);
  check(back.fresh.map((e) => e.sig).join() === "B", "base: B arreglado y vuelto a meter sí avisa");
  check(core.compareWithBase({}, []).fresh.length === 0, "base: proyecto limpio, base vacía (no se borra: el siguiente error sí avisa)");

  // aviso
  const many = Array.from({ length: 12 }, (_, i) => E(`src/a.ts(${i + 1},1): error TS2322: x${i}`));
  const note = core.formatNote([{ kind: "ts", display: "npm run typecheck", where: "", errors: many }]);
  const lines = note.split("\n");
  check(lines[0] === "Type check after your edits (npm run typecheck): 12 new errors (pre-existing ones are ignored):", "aviso: encabezado", lines[0]);
  check(lines.length === 1 + 10 + 1 + 1 && lines[11] === "… and 2 more" && lines[12].startsWith("Fix them"), "aviso: hasta 10 líneas + «… and 2 more» + qué hacer", lines);
  const one = core.formatNote([{ kind: "ruff", display: "ruff check", where: "/p/api", errors: [E("a.py:1:1: F401 x")] }]);
  check(one.startsWith("Lint after your edits (ruff check in /p/api): 1 new error (pre-existing"), "aviso: singular y carpeta cuando no es la de la conversación", one.split("\n")[0]);
  check(core.formatNote([{ kind: "ts", display: "x", where: "", errors: [] }]) === "", "aviso: sin errores nuevos no hay texto (0 tokens)");
  check(core.formatNotice({ kind: "ts", display: "npm run typecheck", errors: [E("a"), E("b")] }) === "Revisión de tipos (npm run typecheck): 2 errores nuevos tras los cambios; se los paso al agente.", "aviso a la ventana en español");

  // comando por sistema
  const win = core.scriptCommand("npm", "typecheck", "win32");
  const mac = core.scriptCommand("pnpm", "check-types", "darwin");
  check(win.bin === "npm" && win.shell === true && win.args.join(" ") === "run typecheck", "Windows: npm run … va por cmd (npm.cmd no se lanza sin shell)", win);
  check(mac.bin === "pnpm" && mac.shell === false && mac.args.join(" ") === "run check-types", "macOS: pnpm run … sin shell", mac);
  const tsc = core.tscCommand("/r/node_modules/typescript/bin/tsc", "/r/tsconfig.json", "/usr/bin/node");
  check(tsc.bin === "/usr/bin/node" && !tsc.shell && tsc.args.join(" ") === "/r/node_modules/typescript/bin/tsc --noEmit --pretty false -p /r/tsconfig.json", "tsc local con Node, sin shell (igual en los dos sistemas)", tsc);
}

// ---------------------------------------------------------------- 1b. detección en carpetas
{
  const D = join(TMP, "detect");
  const pkg = (dir: string, body: object) => write(join(dir, "package.json"), JSON.stringify(body));
  const git = (dir: string) => mkdirSync(join(dir, ".git"), { recursive: true });

  // proyecto simple con script y package-lock
  const simple = join(D, "simple");
  git(simple);
  pkg(simple, { scripts: { "type-check": "tsc --noEmit" } });
  write(join(simple, "package-lock.json"), "{}");
  write(join(simple, "src", "a.ts"), "");
  let cs = core.detectChecks(join(simple, "src", "a.ts"), { kinds: ["ts"] });
  check(cs.length === 1 && cs[0].display === "npm run type-check" && cs[0].root === simple && cs[0].cwd === simple, "detección: script type-check con npm", cs);

  // monorepo pnpm: el paquete editado sube a la raíz con workspaces
  const mono = join(D, "mono");
  git(mono);
  pkg(mono, { scripts: { typecheck: "turbo typecheck" } });
  write(join(mono, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  write(join(mono, "pnpm-lock.yaml"), "");
  pkg(join(mono, "packages", "web"), { name: "web", scripts: { "check-types": "tsc" } });
  write(join(mono, "packages", "web", "src", "a.tsx"), "");
  cs = core.detectChecks(join(mono, "packages", "web", "src", "a.tsx"), { kinds: ["ts"] });
  check(cs.length === 1 && cs[0].root === mono && cs[0].display === "pnpm run typecheck", "detección: monorepo pnpm → script de la raíz con pnpm", cs);

  // packageManager manda sobre el lockfile
  const yarn = join(D, "yarn");
  git(yarn);
  pkg(yarn, { packageManager: "yarn@4.1.0", scripts: { typecheck: "tsc" } });
  write(join(yarn, "package-lock.json"), "{}");
  cs = core.detectChecks(yarn);
  check(cs[0]?.display === "yarn run typecheck", "detección: packageManager yarn", cs[0]?.display);

  // como engine/ de Pilas: paquete con lockfile propio dentro de otro → va solo; sin script ni tsconfig → nada
  const outer = join(D, "outer");
  git(outer);
  pkg(outer, { workspaces: ["x"], scripts: { typecheck: "tsc" } });
  write(join(outer, "package-lock.json"), "{}");
  pkg(join(outer, "engine"), {});
  write(join(outer, "engine", "package-lock.json"), "{}");
  cs = core.detectChecks(join(outer, "engine", "a.ts"), { kinds: ["ts"] });
  check(cs.length === 0, "detección: paquete con lockfile propio no sube a la raíz (y sin nada que correr, nada)", cs);

  // sin script: tsconfig + typescript local → tsc con Node; tsconfig de «solución» → sus references
  const bare = join(D, "bare");
  git(bare);
  pkg(bare, {});
  write(join(bare, "node_modules", "typescript", "bin", "tsc"), "");
  write(join(bare, "tsconfig.json"), `{ "files": [], "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json" }] }`);
  write(join(bare, "tsconfig.app.json"), "{}");
  write(join(bare, "tsconfig.node.json"), "{}");
  cs = core.detectChecks(join(bare, "src", "main.ts"), { kinds: ["ts"] });
  check(
    cs.length === 1 && cs[0].commands.length === 2 && cs[0].commands[0].bin === process.execPath && cs[0].commands[0].args.includes(join(bare, "tsconfig.app.json")) && cs[0].display === "tsc --noEmit -p tsconfig.app.json -p tsconfig.node.json",
    "detección: tsc local; config de solución → una corrida por reference",
    cs,
  );
  write(join(bare, "tsconfig.json"), `{ "include": ["src"] }`);
  cs = core.detectChecks(join(bare, "src", "main.ts"), { kinds: ["ts"] });
  check(cs[0]?.commands.length === 1 && cs[0].display === "tsc --noEmit -p .", "detección: tsconfig normal → tsc -p .", cs[0]?.display);
  rmSync(join(bare, "node_modules"), { recursive: true });
  check(core.detectChecks(join(bare, "src", "main.ts")).length === 0, "detección: sin typescript instalado no corre nada (ni npx ni instalar)");

  // sin git: no sube hasta la carpeta del usuario
  const home = join(D, "home");
  pkg(home, { scripts: { typecheck: "tsc" } });
  write(join(home, "proj", "a.ts"), "");
  check(core.detectChecks(join(home, "proj", "a.ts"), { home }).length === 0, "detección: un package.json en ~ no es un proyecto");

  // apagador por proyecto
  write(join(simple, ".pilas-sin-revision"), "");
  check(core.detectChecks(join(simple, "src", "a.ts")).length === 0, "detección: .pilas-sin-revision apaga el proyecto");

  // ruff: configurado + instalado (el del .venv del proyecto)
  const py = join(D, "py");
  git(py);
  write(join(py, "pyproject.toml"), "[project]\nname='x'\n");
  const venvRuff = join(py, ".venv", process.platform === "win32" ? "Scripts" : "bin", process.platform === "win32" ? "ruff.exe" : "ruff");
  write(venvRuff, "");
  check(core.detectChecks(join(py, "a.py"), { kinds: ["ruff"], env: { PATH: "" } }).length === 0, "detección: ruff sin configurar en el proyecto → nada");
  write(join(py, "pyproject.toml"), "[project]\nname='x'\n\n[tool.ruff]\nline-length = 100\n");
  cs = core.detectChecks(join(py, "a.py"), { kinds: ["ruff"], env: { PATH: "" } });
  check(cs.length === 1 && cs[0].commands[0].bin === venvRuff && cs[0].display === "ruff check", "detección: [tool.ruff] + ruff del .venv", cs);
  rmSync(join(py, ".venv"), { recursive: true });
  check(core.detectChecks(join(py, "a.py"), { kinds: ["ruff"], env: { PATH: "" } }).length === 0, "detección: ruff no instalado → nada");

  // cargo: apagado por defecto; con PILAS_CHECK_CARGO=1, raíz del workspace
  const rs = join(D, "rs");
  git(rs);
  write(join(rs, "Cargo.toml"), "[workspace]\nmembers = [\"app\"]\n");
  write(join(rs, "app", "Cargo.toml"), "[package]\nname = \"app\"\n");
  write(join(rs, "app", "src", "main.rs"), "");
  check(core.detectChecks(join(rs, "app", "src", "main.rs"), { env: {} }).length === 0, "detección: cargo check apagado por defecto");
  cs = core.detectChecks(join(rs, "app", "src", "main.rs"), { env: { PILAS_CHECK_CARGO: "1" } });
  check(cs.length === 1 && cs[0].root === rs && cs[0].commands[0].args.join(" ") === "check --message-format short --quiet", "detección: PILAS_CHECK_CARGO=1 → cargo check en la raíz del workspace", cs);
}

// ---------------------------------------------------------------- 2. turno por proyecto
{
  const c = { kind: "ts", root: join(TMP, "slot"), cwd: join(TMP, "slot"), commands: [], display: "fake", timeoutMs: 5_000 } as any;
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const fake = async () => {
    calls++;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await sleep(150);
    inFlight--;
    return { kind: "ok", fresh: [], total: 0, created: false, ms: 150 } as Outcome;
  };
  const a = run.requestCheck(c, fake);
  await sleep(20);
  const rest = [run.requestCheck(c, fake), run.requestCheck(c, fake), run.requestCheck(c, fake)];
  await Promise.all([a, ...rest]);
  check(calls === 2 && maxInFlight === 1, "turno: una corrida a la vez; tres pedidos durante → UNA vuelta más", { calls, maxInFlight });

  calls = 0;
  let keepAsking = true;
  const greedy = async (): Promise<Outcome> => {
    calls++;
    if (keepAsking && calls < 10) void run.requestCheck(c, greedy); // alguien edita durante cada corrida
    await sleep(30);
    return { kind: "ok", fresh: [], total: 0, created: false, ms: 30 } as Outcome;
  };
  await run.requestCheck(c, greedy);
  await sleep(200);
  keepAsking = false;
  check(calls >= 3 && calls <= 4, "turno: máximo 3 vueltas seguidas (luego una nueva tanda)", { calls });
}

// ---------------------------------------------------------------- 3. integración con tsc real
const tsReal = realpathSync(join(REPO, "node_modules", "typescript"));
/** Enlaces creados: se quitan uno por uno antes de borrar TMP (nunca recorrer el TypeScript compartido). */
const links: string[] = [];
function unlinkAll() {
  for (const l of links) {
    try {
      unlinkSync(l);
    } catch {
      try {
        rmdirSync(l); // junction en Windows
      } catch {
        /* ya no está */
      }
    }
  }
}
/** Proyecto temporal con el TypeScript del repo (enlace: junction en Windows, no pide permisos). */
function tsProject(name: string, files: Record<string, string>, pkgJson?: object): string {
  const dir = join(TMP, name);
  mkdirSync(join(dir, ".git"), { recursive: true });
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  symlinkSync(tsReal, join(dir, "node_modules", "typescript"), "junction");
  links.push(join(dir, "node_modules", "typescript"));
  write(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true, types: [], lib: ["ES2020"], target: "ES2020" }, include: ["src"] }));
  if (pkgJson) write(join(dir, "package.json"), JSON.stringify(pkgJson));
  for (const [f, t] of Object.entries(files)) write(join(dir, f), t);
  return dir;
}
const GOOD = "export const n: number = 1;\n";
const BAD = "export const n: number = 'uno';\n";

{
  const p = tsProject("int-clean", { "src/a.ts": GOOD, "src/b.ts": "export const s = 'b';\n" });
  const [c] = core.detectChecks(join(p, "src", "a.ts"));
  check(!!c && c.display === "tsc --noEmit -p .", "integración: detecta tsc local", c?.display);
  let o = await run.runCheck(c);
  check(o.kind === "ok" && o.created && o.fresh.length === 0 && o.total === 0, "integración: primera corrida limpia = base vacía, sin aviso", o);
  write(join(p, "src", "a.ts"), BAD);
  o = await run.runCheck(c);
  check(o.kind === "ok" && o.fresh.length === 1 && /src\/a\.ts\(1,14\): error TS2322/.test(o.fresh[0].text), "integración: error de tipos introducido → NUEVO", o);
  write(join(p, "src", "a.ts"), `\n\n\n${BAD}`);
  o = await run.runCheck(c);
  check(o.kind === "ok" && o.fresh.length === 1, "integración: el mismo error movido de línea sigue siendo UNO", o);
  write(join(p, "src", "a.ts"), GOOD);
  o = await run.runCheck(c);
  check(o.kind === "ok" && o.fresh.length === 0 && o.total === 0, "integración: arreglado → desaparece", o);
  write(join(p, "src", "a.ts"), BAD);
  o = await run.runCheck(c);
  check(o.kind === "ok" && o.fresh.length === 1, "integración: vuelto a meter → avisa otra vez", o);
}

{
  // Por npm (en Windows, npm.cmd por cmd) con un error preexistente.
  const p = tsProject("int-npm", { "src/old.ts": BAD, "src/a.ts": GOOD }, { scripts: { typecheck: "node node_modules/typescript/bin/tsc --noEmit -p ." } });
  write(join(p, "package-lock.json"), "{}");
  const [c] = core.detectChecks(join(p, "src", "a.ts"));
  check(c?.display === "npm run typecheck", "integración npm: detecta el script", c?.display);
  let o = await run.runCheck(c);
  check(o.kind === "ok" && o.created && o.total === 1 && o.fresh.length === 0, "integración npm: el error preexistente va a la base y NO se avisa", o);
  write(join(p, "src", "a.ts"), "export const m: number = 2;\n");
  o = await run.runCheck(c);
  check(o.kind === "ok" && o.total === 1 && o.fresh.length === 0, "integración npm: editar otro archivo no avisa del preexistente", o);
  write(join(p, "src", "a.ts"), "export const m: string = 2;\n");
  o = await run.runCheck(c);
  check(o.kind === "ok" && o.total === 2 && o.fresh.length === 1 && o.fresh[0].file === "src/a.ts", "integración npm: solo el nuevo se avisa", o);
  const base = run.readBase(c);
  check(!!base && Object.keys(base).length === 1 && Object.keys(base)[0].startsWith("src/old.ts"), "integración npm: la base (fuera del repo, en PILAS_HOME) tiene solo el preexistente", base);
  check(run.baseFile(c).startsWith(join(process.env.PILAS_HOME!, "checks")), "integración npm: base en <PILAS_HOME>/checks/", run.baseFile(c));
}

{
  // Falla sin errores de tipos: no avisa ni crea base; queda en el registro.
  const p = tsProject("int-broken", { "src/a.ts": GOOD }, { scripts: { typecheck: "node no-existe.js" } });
  const [c] = core.detectChecks(join(p, "src", "a.ts"));
  const o = await run.runCheck(c);
  check(o.kind === "failed" && run.readBase(c) === undefined, "integración: script que falla sin errores de tipos → «failed», sin base", o);

  // Tiempo vencido: el árbol muere.
  const pidFile = join(TMP, "slow.pid");
  const r = await run.runCommand({ bin: process.execPath, args: ["-e", "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", pidFile], shell: false }, TMP, 1_500);
  await sleep(3_000);
  const pid = Number(readFileSync(pidFile, "utf8"));
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  check(r.timedOut && !alive, "integración: al vencer el tiempo se mata el proceso", { timedOut: r.timedOut, alive });
}

// ---------------------------------------------------------------- 4. de punta a punta con Pi
{
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } = await import("@earendil-works/pi-ai");
  const checkExt = (await import("../extensions/check.ts")).default;
  const agentDir = process.env.PI_CODING_AGENT_DIR!;
  mkdirSync(agentDir, { recursive: true });

  const lastText = (ctx: any) => {
    const m = ctx.messages[ctx.messages.length - 1];
    return typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b: any) => b.text ?? "").join("\n");
  };
  const diffAt = (x: string, y: string) => {
    let i = 0;
    while (i < x.length && x[i] === y[i]) i++;
    return [x.slice(Math.max(0, i - 80), i + 80), y.slice(Math.max(0, i - 80), i + 80)];
  };
  const waitFor = async (cond: () => boolean, ms: number) => {
    const until = Date.now() + ms;
    while (!cond() && Date.now() < until) await sleep(50);
    return cond();
  };

  async function session(cwd: string, responses: any[], exts: any[] = [checkExt]) {
    const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
    const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } } as any);
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, extensionFactories: exts, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
    await resourceLoader.reload();
    const { session: s } = await createAgentSession({ cwd, agentDir, model: faux.getModel(), thinkingLevel: "off", modelRuntime, resourceLoader, tools: ["read", "write", "edit"], sessionManager: SessionManager.inMemory(cwd), settingsManager } as any);
    const notices: string[] = [];
    // Objeto plano: Pi copia la UI con `{ ...ui }` (un Proxy quedaría vacío).
    const none = async () => undefined;
    const ui = { notify: (m: string) => notices.push(m), setWidget: () => undefined, setStatus: () => undefined, setTitle: () => undefined, select: none, confirm: none, input: none, editor: none, custom: none };
    await s.bindExtensions({ uiContext: ui as any });
    faux.setResponses(responses);
    return { s, faux, notices };
  }

  // 0) Costo fijo: lo que recibe el modelo (prompt de sistema y herramientas, que en la petición van como
  //    mensajes de sistema) es idéntico con y sin la extensión.
  {
    const p = tsProject("e2e-prompt", { "src/a.ts": GOOD });
    const req: string[] = [];
    const capture = (ctx: any) => {
      req.push(JSON.stringify({ system: ctx.messages.filter((m: any) => m.role === "system"), tools: ctx.tools ?? null }).replace(/"timestamp":\d+/g, ""));
      return fauxAssistantMessage([fauxText("hola")]);
    };
    const a = await session(p, [capture]);
    await a.s.prompt("hola");
    const b = await session(p, [capture], []);
    await b.s.prompt("hola");
    check(req.length === 2 && req[0].length > 1000 && req[0] === req[1], "e2e: la extensión no cambia el prompt de sistema ni las herramientas (0 tokens fijos)", req.length === 2 ? diffAt(req[0], req[1]) : req.length);
    a.s.dispose();
    b.s.dispose();
  }

  // a) Base antes de la primera edición; el agente mete un error y termina → lo despierta UNA vez.
  {
    const p = tsProject("e2e-wake", { "src/a.ts": GOOD });
    const [c] = core.detectChecks(join(p, "src", "a.ts"));
    let wakeCtx = "";
    const { s, faux, notices } = await session(p, [
      async () => {
        await waitFor(() => run.readBase(c) !== undefined, 20_000); // la base proactiva (un modelo real tarda segundos)
        return fauxAssistantMessage([fauxToolCall("write", { path: "src/a.ts", content: BAD })], { stopReason: "toolUse" });
      },
      fauxAssistantMessage([fauxText("Listo.")]),
      (ctx: any) => {
        wakeCtx = lastText(ctx);
        return fauxAssistantMessage([fauxToolCall("write", { path: "src/a.ts", content: GOOD })], { stopReason: "toolUse" });
      },
      fauxAssistantMessage([fauxText("Arreglado.")]),
    ]);
    await s.prompt("cambia a.ts");
    check(run.readBase(c) !== undefined && Object.keys(run.readBase(c)!).length === 0, "e2e: base proactiva (limpia) antes de la primera edición");
    const woke = await waitFor(() => faux.state.callCount >= 4, 30_000);
    await s.waitForIdle?.();
    check(woke && wakeCtx.startsWith("Type check after your edits (tsc --noEmit -p .): 1 new error") && wakeCtx.includes("src/a.ts(1,14): error TS2322"), "e2e: terminó con un error nuevo → lo despierta con el aviso", wakeCtx);
    await sleep(2_500); // la revisión del arreglo
    check(faux.state.callCount === 4, "e2e: tras el arreglo no hay otro despertar", faux.state.callCount);
    check(notices.some((n) => n.startsWith("Revisión de tipos (tsc --noEmit -p .): 1 error nuevo")) && notices.some((n) => n.includes("ya no hay errores nuevos")), "e2e: la ventana recibe el aviso y luego «ya no hay errores nuevos»", notices);
    const persisted = s.messages.filter((m: any) => m.role === "custom" && m.customType === "pilas-check").length;
    check(persisted === 1, "e2e: el despertar queda en la sesión como mensaje pilas-check", persisted);
    s.dispose();
  }

  // b) La revisión termina mientras la tarea sigue: nota efímera en la siguiente llamada, sin despertar.
  {
    const p = tsProject("e2e-ephemeral", { "src/a.ts": GOOD });
    const [c] = core.detectChecks(join(p, "src", "a.ts"));
    await run.runCheck(c); // base
    let seenCtx = "";
    let laterCtx = "";
    let notices: string[] = [];
    const sess = await session(p, [
      fauxAssistantMessage([fauxToolCall("write", { path: "src/a.ts", content: BAD })], { stopReason: "toolUse" }),
      async () => {
        await waitFor(() => notices.length > 0, 20_000); // el modelo «piensa» mientras corre la revisión
        return fauxAssistantMessage([fauxToolCall("read", { path: "src/a.ts" })], { stopReason: "toolUse" });
      },
      (ctx: any) => {
        seenCtx = lastText(ctx);
        return fauxAssistantMessage([fauxToolCall("read", { path: "tsconfig.json" })], { stopReason: "toolUse" });
      },
      (ctx: any) => {
        // La nota sigue pegada al mismo mensaje (no al último): el prefijo cacheado no cambia.
        laterCtx = ctx.messages.map((m: any) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join(""))).join("\n");
        return fauxAssistantMessage([fauxText("Hay un error de tipos; lo dejo así porque me lo pediste.")]);
      },
    ]);
    notices = sess.notices;
    await sess.s.prompt("cambia a.ts");
    await sleep(1_500);
    check(seenCtx.includes("Type check after your edits") && seenCtx.includes("TS2322"), "e2e: nota efímera en la siguiente llamada de la misma corrida", seenCtx);
    check((laterCtx.match(/Type check after your edits/g) ?? []).length === 1, "e2e: en la llamada siguiente sigue una sola vez", laterCtx.slice(-300));
    check(sess.faux.state.callCount === 4, "e2e: el modelo ya lo vio → no se despierta al terminar", sess.faux.state.callCount);
    const inSession = JSON.stringify(sess.s.messages).includes("Type check after your edits");
    check(!inSession, "e2e: la nota efímera no queda en la sesión");
    sess.s.dispose();
  }

  // c) Error preexistente: el agente edita otro archivo → nada (0 llamadas extra, sin aviso).
  {
    const p = tsProject("e2e-preexisting", { "src/old.ts": BAD, "src/a.ts": GOOD });
    const [c] = core.detectChecks(join(p, "src", "a.ts"));
    await run.runCheck(c);
    const { s, faux, notices } = await session(p, [
      fauxAssistantMessage([fauxToolCall("write", { path: "src/b.ts", content: "export const b = 2;\n" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Listo.")]),
    ]);
    await s.prompt("agrega b.ts");
    await sleep(3_000);
    check(faux.state.callCount === 2 && notices.length === 0, "e2e: con solo el error preexistente no avisa ni despierta", { calls: faux.state.callCount, notices });
    s.dispose();
  }
}

unlinkAll();
rmSync(TMP, { recursive: true, force: true });
console.log(failed ? `\n${failed} fallas` : "\nTodo bien.");
process.exit(failed ? 1 : 0);
