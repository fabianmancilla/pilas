// Git desde Cambios (src/work/git.ts): qué se dice y qué sigue.
// node scripts/ui/git-test.ts
import { registerHooks } from "node:module";
import { resolveTs } from "./ts-resolve.mjs";

registerHooks({ resolve: resolveTs });
const { ciLine, fixCi, repoLine, slugBranch, steps } = await import("../../src/work/git.ts");
type Repo = import("../../src/work/git.ts").Repo;
type Github = import("../../src/work/git.ts").Github;

let bad = 0;
const check = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) bad++;
  console.log(`${ok ? "✔" : "✘"} ${name}${ok ? "" : `  · ${JSON.stringify(got)}`}`);
};
const repo = (p: Partial<Repo>): Repo => ({ root: "/x", name: "x", branch: "arreglo", head: "a", main: "main", bases: ["main", "develop"], upstream: "origin/arreglo", ahead: 0, behind: 0, remote: "origin", github: true, dirty: [], dirtyTotal: 0, mine: 0, commits: ["uno"], ...p });
const pr = (state: "OPEN" | "MERGED"): Github => ({ pr: { number: 7, title: "t", url: "u", state, draft: false, base: "main" }, checks: [] });

check("con cambios de la tarea, sigue el commit", steps(repo({ dirtyTotal: 3, mine: 2 }), null)[0], "commit");
check("con commits por subir, subir", steps(repo({ ahead: 2 }), null), ["push"]);
check("lo pendiente de otra tarea no se adelanta", steps(repo({ dirtyTotal: 3, mine: 0, ahead: 1 }), null), ["push", "commit"]);
check("arriba y sin PR, abrirlo", steps(repo({}), null), ["pr"]);
check("con PR abierto, nada", steps(repo({}), pr("OPEN")), []);
check("si el anterior ya se mergeó y hay más commits, otro", steps(repo({}), pr("MERGED")), ["pr"]);
check("desde main o develop no se ofrece PR", [steps(repo({ branch: "main" }), null), steps(repo({ branch: "develop" }), null)], [[], []]);
check("sin remoto no se ofrece subir", steps(repo({ remote: null, github: false, upstream: null, ahead: 0 }), null), []);

check("todo arriba", repoLine(repo({})), "todo arriba");
check("solo lo de la tarea", repoLine(repo({ dirtyTotal: 1, mine: 1, ahead: 1 })), "1 archivo sin commit · 1 commit por subir");
check("mezclado con lo de otros", repoLine(repo({ dirtyTotal: 7, mine: 3 })), "3 de 7 archivos sin commit son de esta tarea");
check("nada de esta tarea", repoLine(repo({ dirtyTotal: 2 })), "2 archivos sin commit, ninguno de esta tarea");

const c = (name: string, state: "ok" | "fail" | "run" | "skip") => ({ name, state, url: `https://x/${name}` });
check("CI: sin nada, o solo lo que se saltó", [ciLine([]), ciLine([c("a", "skip")])], [null, null]);
check("CI: corriendo", ciLine([c("a", "ok"), c("b", "run"), c("d", "skip")]), { tone: "run", text: "1 de 2 listas" });
check("CI: falló, aunque falten", ciLine([c("a", "fail"), c("b", "run")]), { tone: "fail", text: "Falló «a» · faltan 1" });
check("CI: pasó", [ciLine([c("a", "ok")])?.text, ciLine([c("a", "ok"), c("b", "ok")])?.text], ["pasó", "pasaron las 2"]);
check("pedir que lo arregle", fixCi([c("a", "ok"), c("b", "fail")], pr("OPEN").pr, "r"), "Falló el CI del PR #7:\n- b: https://x/b\nRevisa por qué y arréglalo.");

check("nombre de rama", slugBranch("Conciliar los pagos de pólizas de gastos médicos (Q4)"), "conciliar-los-pagos-de-polizas-de-gastos");
check("no termina a media frase", slugBranch("Reporte mensual de cobranza por aseguradora y por agente"), "reporte-mensual-de-cobranza");
check("sin letras que sirvan", slugBranch("¿¡…!?"), "cambios");
check("sin ligas", slugBranch("Revisar https://x.com/abc?d=1 hoy"), "revisar-hoy");

if (bad) process.exit(1);
