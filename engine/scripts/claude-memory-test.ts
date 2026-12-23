// La memoria de Claude Code leída por Pilas (engine/lib/claude-memory.ts; docs/UX-MEMORIA.md §23), sobre carpetas
// de mentira: de dónde sale lo de cada proyecto (propia, repositorio de adentro, worktree, repositorio que se
// movió), qué se busca, qué no se muestra y que nunca se escribe en ella. Sin modelo ni red.
//   node engine/scripts/claude-memory-test.ts
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeEmbedder } from "./fixtures/fake-embedder.ts";

let failed = 0;
const opened: Array<{ db: { close(): void } }> = []; // Windows no deja borrar una base abierta
const check = (ok: unknown, what: string, extra?: unknown) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}${ok || extra === undefined ? "" : `  → ${JSON.stringify(extra).slice(0, 600)}`}`);
  if (!ok) failed++;
};

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pilas-cc-")));
const config = join(dir, "claude");
process.env.CLAUDE_CONFIG_DIR = config;
const { claudeSources, ClaudeMemory, parseClaudeNote } = await import("../lib/claude-memory.ts");

const memoryOf = (path: string) => join(config, "projects", path.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
/** Una nota como las escribe Claude Code. */
function note(path: string, name: string, description: string, body = "Detalle.", modified = "2026-12-08T12:00:00.000Z") {
  mkdirSync(memoryOf(path), { recursive: true });
  const file = join(memoryOf(path), `${name}.md`);
  writeFileSync(file, `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nmetadata:\n  node_type: memory\n  type: feedback\n  modified: ${modified}\n---\n\n${body}\n`);
  return file;
}
const repo = (path: string) => mkdirSync(join(path, ".git"), { recursive: true });
const known = (...paths: string[]) => writeFileSync(join(config, ".claude.json"), JSON.stringify({ projects: Object.fromEntries(paths.map((p) => [p, {}])) }));
const names = (s: ReturnType<typeof claudeSources>) => ({ own: s.own?.name, others: s.others.map((o) => o.name).sort() });

try {
  // ── De dónde sale ──
  const box = join(dir, "Dev", "Tienda"); // junta repositorios; no es uno
  const before = join(dir, "Dev"); // donde estaban antes de moverlos
  for (const r of ["web", "api", "nuevo"]) repo(join(box, r));
  mkdirSync(join(box, "web-arreglo"), { recursive: true });
  writeFileSync(join(box, "web-arreglo", ".git"), `gitdir: ${join(box, "web", ".git", "worktrees", "web-arreglo")}\n`);
  const own = note(box, "clientes", "Los clientes grandes se atienden el mismo día");
  note(join(box, "api"), "puerto", "El API local corre en el puerto 4100");
  const deploy = note(join(before, "web"), "publicar", "Publicar tienda producción: vercel deploy prod desde rama main", "Antes, correr las pruebas.");
  const key = note(join(before, "web"), "llave", "Llave del banco para publicar tienda producción", "password: supersecreta123");
  writeFileSync(join(memoryOf(join(before, "web")), "MEMORY.md"), "- [Publicar](publicar.md)\n");
  writeFileSync(join(memoryOf(box), "MEMORY.md"), "- [Clientes](clientes.md) — mismo día\n- token: abcdefgh12345678\n");
  known(join(before, "web"), box);
  check(JSON.stringify(names(claudeSources(box))) === '{"own":"Tienda","others":["api","web"]}', "una carpeta con repositorios: la suya, la de adentro y la del que se movió", names(claudeSources(box)));
  check(JSON.stringify(names(claudeSources(join(box, "web")))) === '{"others":["web"]}', "dentro del repositorio que se movió: lo que sabía en su ruta de antes", names(claudeSources(join(box, "web"))));
  check(JSON.stringify(names(claudeSources(join(box, "web-arreglo")))) === '{"others":["web"]}', "en un worktree, lo del repositorio principal", names(claudeSources(join(box, "web-arreglo"))));
  check(names(claudeSources(join(box, "nuevo"))).others.length === 0, "un repositorio sin notas no trae las de otro");
  const other = join(dir, "Viejos", "web");
  note(other, "otra", "Otra web distinta");
  known(join(before, "web"), other);
  check(!names(claudeSources(box)).others.includes("web"), "con dos rutas de antes posibles no se adivina: ninguna");
  mkdirSync(other, { recursive: true });
  check(names(claudeSources(box)).others.includes("web"), "si una de las dos sigue existiendo, es otro repositorio: queda la que se movió");

  // ── Qué se encuentra ──
  const db = join(dir, "claude-notes.db");
  const cc = new ClaudeMemory(db, fakeEmbedder());
  opened.push(cc);
  const ask = { query: "publicar tienda producción vercel", words: "publicar tienda producción vercel", cwd: box };
  check((await cc.recall(ask)).length === 0, "sin vectores todavía no entra ninguna sola");
  check((await cc.search(ask.query, box))[0]?.path === deploy, "pero buscándola sí aparece, por palabras");
  check((await cc.backfill(box)) === 3 && (await cc.backfill(box)) === 0, "calcula los vectores una vez; la de la llave no");
  const hits = await cc.recall(ask);
  check(hits.length === 1 && hits[0].path === deploy && hits[0].from === "web", "la que viene al caso entra, con su repositorio", hits);
  const mine = await cc.search("clientes grandes mismo día", box);
  const same = "clientes grandes se atienden el mismo día";
  check(mine[0]?.path === own && !(await cc.recall({ query: same, words: same, cwd: box })).some((h) => h.path === own), "la de la propia carpeta se busca, pero no entra sola: ya va su índice", mine);
  check(![...hits, ...(await cc.search("llave banco password publicar", box, 20))].some((h) => h.path === key), "la que trae una contraseña no sale ni buscándola");
  const again = new ClaudeMemory(db, fakeEmbedder());
  opened.push(again);
  check((await again.backfill(box)) === 0 && (await again.recall(ask)).length === 1, "otro proceso usa los mismos vectores");

  const said = cc.prompt(box, { index: true });
  check(
    /mismo día/.test(said) && !/abcdefgh/.test(said) && said.includes(`web (1): ${join(memoryOf(join(before, "web")), "MEMORY.md")}`) && /llave\.md/.test(said) && !/supersecreta/.test(said),
    "el prompt: su índice sin el renglón de la llave, dónde está lo demás y qué no abrir",
    said,
  );
  const forClaude = cc.prompt(box, { index: false });
  check(!/mismo día/.test(forClaude) && /web \(1\)/.test(forClaude), "a Claude no se le repite el índice que ya carga", forClaude);
  check(cc.prompt(join(box, "nuevo"), { index: true }) === "", "sin nada de Claude Code, el prompt no crece");

  // ── La sección Memoria ──
  const seen = cc.view([{ id: "p1", folder: box }, { id: "p2", folder: join(box, "web") }]);
  const web = seen.folders.find((f) => f.name === "web");
  check(seen.projects[0].dirs.length === 3 && seen.projects[1].dirs.join() === web?.dir && seen.folders.length === 3, "la ventana: las carpetas de cada proyecto, sin repetir las compartidas", seen);
  check(web?.notes.map((n) => n.path).join() === deploy && web.hidden === 1 && !/supersecreta|Llave del banco/.test(JSON.stringify(seen)), "la que trae una contraseña solo se cuenta", web);
  check(cc.read(deploy)?.body === "Antes, correr las pruebas." && cc.read(key) === undefined && cc.read(join(dir, "claude", ".claude.json")) === undefined, "una nota se lee completa; la de la contraseña y lo que no es una nota, no");
  check((await cc.find("publicar tienda producción", [{ id: "p1", folder: box }]))[0] === `cc:${deploy}`, "buscar en la sección encuentra la que se parece");

  // ── Al día ──
  writeFileSync(deploy, readFileSync(deploy, "utf8").replace("vercel deploy prod desde rama main", "ahora con fly deploy"));
  utimesSync(deploy, new Date(), new Date(Date.now() + 5000));
  await cc.backfill(box);
  check(/fly deploy/.test((await cc.search("publicar tienda producción", box))[0]?.text), "si Claude corrige una nota, se lee la nueva");
  unlinkSync(deploy);
  check(!(await cc.search("publicar tienda producción fly", box)).some((h) => h.path === deploy) && cc.get(deploy, "web") === undefined, "si la borra, deja de salir");

  // ── Nunca se escribe ──
  const shot = () => JSON.stringify((readdirSync(config, { recursive: true }) as string[]).sort().map((f) => [f, statSync(join(config, f)).mtimeMs]));
  const was = shot();
  await cc.search("tienda", box);
  cc.count(box);
  cc.prompt(box, { index: true });
  check(shot() === was, "la memoria de Claude Code queda igual: solo se lee");

  // ── La memoria movida a la ruta nueva, con un enlace en la de antes: es una sola ──
  const now = join(dir, "Junta", "app");
  repo(now);
  note(now, "color", "El color de la marca es verde");
  mkdirSync(join(memoryOf(join(dir, "app")), ".."), { recursive: true });
  symlinkSync(memoryOf(now), memoryOf(join(dir, "app")), "junction");
  known(join(dir, "app"));
  check(claudeSources(join(dir, "Junta")).others.length === 1, "con un enlace en la ruta de antes, no sale dos veces en la carpeta", claudeSources(join(dir, "Junta")));
  check(JSON.stringify(names(claudeSources(now))) === '{"own":"app","others":[]}', "ni dentro del repositorio", names(claudeSources(now)));

  // ── Encabezados ──
  check(parseClaudeNote("/x/a_b-c.md", "# Título\n\ntexto").text === "Título" && parseClaudeNote("/x/a_b-c.md", "").title === "a b c", "una nota vieja, sin encabezado, se lee por su primer renglón");
  check(parseClaudeNote("/x/a.md", "---\r\nname: a\r\ndescription: 'dice ''hola'''\r\n---\r\ncuerpo").text === "dice 'hola'", "comillas simples y renglones de Windows");
} catch (e) {
  check(false, `excepción: ${e instanceof Error ? e.stack : e}`);
} finally {
  for (const o of opened) o.db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failed ? `\n${failed} FALLA(S)` : "\ntodo bien");
process.exit(failed ? 1 : 0);
