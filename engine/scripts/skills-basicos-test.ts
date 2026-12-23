// Los skills que vienen con Pilas (engine/skills): que cumplan las mismas reglas que los tuyos, que no lleven nada de
// nadie, y que la herramienta de «ver-pantalla» funcione de verdad en esta computadora (docs/UX-SKILLS.md §5).
//   node engine/scripts/skills-basicos-test.ts
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanOutgoing } from "../lib/memory-scan.ts";
import { parseSkill, SkillStore, triggerError, validate } from "../lib/skills-store.ts";
import { BUILTIN_SKILLS, safeForClaude, skillSet } from "../lib/skills-turn.ts";

let failed = 0;
const check = (what: string, ok: unknown, extra?: unknown) => {
  console.log(`${ok ? "OK   " : "FALLA"} ${what}${ok || extra === undefined ? "" : `  → ${JSON.stringify(extra).slice(0, 700)}`}`);
  if (!ok) failed++;
};
const root = realpathSync(mkdtempSync(join(tmpdir(), "pilas-básicos-")));
const shipped = skillSet(new SkillStore(join(root, "nada")), null);
check("vienen los básicos", ["limpiar-ramas-git", "office", "pull-request", "ver-pantalla"].every((n) => shipped.some((s) => s.name === n)), shipped.map((s) => s.name));
for (const s of shipped) {
  const text = readFileSync(s.file, "utf8");
  const { meta, body } = parseSkill(text);
  const problem = meta.name !== s.name ? "su nombre no es el de su carpeta" : (validate(s.name, meta.description, body) ?? triggerError(meta.description) ?? (safeForClaude(s.file) ? null : "Claude Code no lo recibiría"));
  check(`${s.name}: cumple las reglas y dice cuándo sí y cuándo no`, !problem, problem);
  check(`${s.name}: no lleva datos de nadie`, !scanOutgoing(text).length && !/\/Users\/|C:\\Users|\/home\//.test(text), scanOutgoing(text));
}

// ── ver-pantalla ──
const tool = join(BUILTIN_SKILLS, "ver-pantalla", "captura.mjs");
const dir = join(root, "con espacio y ñ");
mkdirSync(dir);
const page = join(dir, "bocéto.html");
writeFileSync(page, `<!doctype html><meta charset="utf-8"><style>body{margin:20px}#m{display:none}#m.on{display:block}.ancho{width:700px}</style>
<button id="abrir" onclick="document.getElementById('m').classList.add('on')">Abrir</button><div id="m"><input name="correo"></div><div class="ancho">caja</div><div style="height:1500px"></div>
<script>console.error("algo salió mal"); if (location.search.includes("roto")) nada.de.nada;</script>`);
const temp = join(root, "tmp");
mkdirSync(temp);
const run = (...args: string[]) => {
  const p = spawnSync(process.execPath, [tool, ...args], { cwd: root, encoding: "utf8", timeout: 120_000, env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp } });
  try {
    return { code: p.status, ...JSON.parse(p.stdout) };
  } catch {
    return { code: p.status, out: p.stdout, err: p.stderr };
  }
};
const two = run(page, "--out", join(root, "capturas"), "--size", "1280x800,390x844", "--scale", "1");
if (/no encontré Chrome/.test(two.error ?? "") && !process.env.CI) {
  console.log("—     sin navegador en esta computadora: no se prueba «ver-pantalla»");
} else {
  check("una captura por tamaño, de la medida pedida", two.code === 0 && two.shots?.map((s: any) => `${s.width}x${s.height}`).join() === "1280x800,390x844" && two.shots.every((s: any) => existsSync(s.file)), two);
  check("dice los errores de la consola y qué se sale", two.console?.join() === "algo salió mal" && two.overflow?.length === 1 && /^a 390: div\.ancho se sale \d+ px$/.test(two.overflow[0]), two);
  const plan = join(root, "pasos.json");
  writeFileSync(plan, JSON.stringify([{ click: "#abrir" }, { click: "input[name=correo]" }, { type: "ana@tienda.mx" }, { eval: "document.querySelector('input').value" }, { shot: "menú abierto" }]));
  const steps = run(`${page}?roto=1`, "--out", join(root, "capturas"), "--scale", "1", "--full", "--plan", plan);
  check("llega a un estado con clics y texto, y saca la página completa", steps.code === 0 && steps.values?.[0] === "ana@tienda.mx" && steps.shots?.[0].height > 1500 && /menú-abierto\.png$/.test(steps.shots[0].file) && steps.console?.some((c: string) => /nada is not defined/.test(c)), steps);
  check("lo que no se puede abrir falla en palabras", run("http://127.0.0.1:9/").code === 1 && /no se pudo abrir/.test(run("http://127.0.0.1:9/").error) && /no existe el archivo/.test(run("nada.html").error));
  const left = readdirSync(temp, { recursive: true }).map(String).filter((x) => x.startsWith("pilas-pantalla-"));
  check("no deja perfiles temporales", !left.length || process.platform === "win32", left.slice(0, 12));
}

rmSync(root, { recursive: true, force: true, maxRetries: 5 });
console.log(failed ? `\n${failed} FALLA(S)` : "\ntodo bien");
process.exit(failed ? 1 : 0);
